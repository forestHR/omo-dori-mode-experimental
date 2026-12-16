#!/usr/bin/env bun
// Slack watcher for a Dori with its own Slack app (a bot, never a member's account). Off unless DORI_SLACK_APP_TOKEN is
// set. Socket Mode: no public port, one outgoing WebSocket. Each human message the bot can see becomes one inbox row
// (scope "slack"); a DM, a mention of the bot or a reply in a thread the Dori posted in also prints one SLACK_MSG line for
// the lead's monitor. Another bot's channel post is taken in only when it mentions the bot or holds one of the names,
// and is never answered from here. In a channel on DORI_SLACK_WATCH_CHANNELS every post, a bot's too, prints that line
// as well, as "watched", with no eyes and no answer from here. Replies go out with dori send slack --to <channel> [--thread <ts>] under the bot's name.
// --wait waits for the tokens instead of exiting; --set-tokens asks for them on the terminal and writes them to dori.env.
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { configPath, envFilePath, loadConfig, loadEnvFile, resolveInstance } from "../../scripts/src/config.ts";
import { newAttempt, noteUneyed, readUneyed } from "../../scripts/src/messenger/slack.ts";
import type { LedgerThread } from "../../scripts/src/messenger/thread-ledger.ts";

export type SlackWatchOptions = {
  readonly appToken: string;
  readonly botToken: string;
  readonly owner: readonly string[];
  // the Dori's names, as DORI_KAKAO_MENTION is for KakaoTalk: a person's message holding one wakes the lead like a mention
  readonly mention: RegExp | null;
  // channels whose every post wakes the lead, call word or not (DORI_SLACK_WATCH_CHANNELS, comma separated ids)
  readonly watched: ReadonlySet<string>;
  readonly api: string;
  readonly inbox: string;
  readonly threads: string;
  // the record of messages dori send slack answered and took the eyes off (noteUneyed in messenger/slack.ts)
  readonly uneyed: string;
};

export const slackWatchOptions = (env: Record<string, string | undefined>, stateDir: string): SlackWatchOptions => ({
  appToken: env.DORI_SLACK_APP_TOKEN?.trim() ?? "",
  botToken: env.DORI_SLACK_TOKEN?.trim() ?? "",
  owner: (env.DORI_SLACK_OWNER_ID ?? "").split(",").map((x) => x.trim()).filter(Boolean),
  mention: env.DORI_SLACK_MENTION?.trim() ? new RegExp(env.DORI_SLACK_MENTION.trim(), "i") : null,
  watched: new Set((env.DORI_SLACK_WATCH_CHANNELS ?? "").split(",").map((x) => x.trim()).filter(Boolean)),
  api: env.DORI_SLACK_API?.trim() || "https://slack.com/api",
  inbox: env.DORI_DISCORD_INBOX?.trim() || join(stateDir, "discord", "inbox.jsonl"),
  threads: join(stateDir, "slack-threads.json"),
  uneyed: join(stateDir, "slack-uneyed.log"),
});

// Why the watcher cannot run yet, or "" when both tokens are there. Only the prefix is checked, never printed whole.
export const missingTokens = (o: Pick<SlackWatchOptions, "appToken" | "botToken">): string =>
  !o.appToken
    ? "DORI_SLACK_APP_TOKEN is not set"
    : !o.appToken.startsWith("xapp-")
      ? "DORI_SLACK_APP_TOKEN is not an app-level token (xapp-)"
      : !o.botToken
        ? "DORI_SLACK_TOKEN is not set"
        : !o.botToken.startsWith("xoxb-")
          ? "DORI_SLACK_TOKEN is not a bot token (xoxb-): this watcher never uses a member's token"
          : "";

export type SlackEvent = {
  readonly type?: string;
  readonly subtype?: string;
  readonly channel?: string;
  readonly channel_type?: string;
  readonly user?: string;
  readonly bot_id?: string;
  readonly username?: string;
  readonly bot_profile?: { readonly name?: string };
  readonly text?: string;
  readonly ts?: string;
  readonly thread_ts?: string;
  readonly files?: readonly { readonly name?: string }[];
};
export type Self = { readonly userId: string; readonly botId: string };
export type Addressed = "dm" | "mention" | "own-thread" | "name" | "watched" | null;

// Subtypes that are someone writing. Edits, deletes and joins are not taken in. An app's post has bot_id, with a user
// (chat.postMessage) or as subtype bot_message without one.
const POST_SUBTYPES: ReadonlySet<string | undefined> = new Set([undefined, "thread_broadcast", "file_share", "bot_message"]);
const SEEN_MAX = 2000;
const CAUGHT_KEEP_MS = 10 * 60_000;

export type WatchDeps = {
  readonly call: (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>;
  readonly threads: () => Promise<readonly LedgerThread[]>;
  readonly append: (row: Record<string, unknown>) => void;
  readonly log: (line: string) => void;
  readonly now: () => number;
  // the record dori send slack shares (noteUneyed): whether a message was answered, and the watcher's own attempts
  readonly answered?: (channel: string, ts: string) => boolean;
  readonly note?: (fact: "answered" | "done", channel: string, ts: string, attempt: string) => void;
  // how long the eyes reaction may take before the message goes on without waiting for it
  readonly reactMs?: number;
  // how long one channel's conversations.history may take in a catch-up before it is given up and the queue goes on
  readonly historyMs?: number;
};

// One event in, at most one inbox row out. The same message reaches the app twice when it mentions the bot in a channel
// (app_mention and message.channels) and again when Slack retries an envelope; it is taken in once.
export class SlackWatch {
  private readonly seen = new Set<string>();
  private readonly names = new Map<string, string | null>();
  // the newest message seen in each channel, any post (the Dori's own too): where a catch-up after an unplanned close
  // starts reading
  private readonly last = new Map<string, string>();
  // what catch-ups took in and when, kept apart from the bounded seen cache for CAUGHT_KEEP_MS: a live copy Slack sends of
  // a gap message later (its resends come within 5 minutes) is dropped however many messages catch-ups read, a second
  // catch-up queued right behind the first included
  private readonly caught = new Map<string, number>();
  private reactOff = false;
  constructor(
    private readonly o: SlackWatchOptions,
    private readonly self: Self,
    private readonly deps: WatchDeps,
  ) {}

  private async name(user: string): Promise<string | null> {
    if (this.names.has(user)) return this.names.get(user) ?? null;
    let name: string | null = null;
    try {
      const u = (await this.deps.call("users.info", { user })).user as { name?: string; real_name?: string; profile?: { display_name?: string; real_name?: string } } | undefined;
      name = u?.profile?.display_name || u?.profile?.real_name || u?.real_name || u?.name || null;
    } catch {
      // users:read not granted or the user is gone: the row keeps the id, and the lookup is not repeated
    }
    this.names.set(user, name);
    return name;
  }

  // The eyes read receipt goes on from here, at once and before the lead is woken, not on the agent's next turn (as the
  // Discord listener does): dori-superagent issue #9 (https://github.com/sisyphuslabs/dori-superagent/issues/9, MIT).
  // An app without reactions:write says so once and is not asked again; a failure never holds the message back.
  private async react(channel: string, ts: string): Promise<void> {
    if (this.reactOff) return;
    const ms = this.deps.reactMs ?? 3000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // a stalled reactions.add must not hold this message's SLACK_MSG or the events queued behind it (review of #251)
      const call = this.deps.call("reactions.add", { channel, timestamp: ts, name: "eyes" });
      // eyes that land after the answer already cleared them (a slow reactions.add past the deadline) come off again
      // (the answer notes the message answered before it asks for the removal, so eyes landing after that removal always
      // find the note)
      call.then(() => (this.deps.answered?.(channel, ts) ? this.uneye(channel, ts, ms) : undefined), () => {}); // a late failure of reactions.add after the deadline has nobody to tell
      await Promise.race([call, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`slack reactions.add: no answer within ${ms / 1000}s`)), ms); })]);
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      if (why.endsWith(": already_reacted")) return;
      if (/: (?:missing_scope|not_allowed_token_type|no_permission)$/.test(why)) {
        this.reactOff = true;
        this.deps.log(`SLACK_REACT_SKIPPED ${why}: the app has no reactions:write, so messages arrive without eyes until it is added and the app reinstalled`);
        return;
      }
      this.deps.log(`SLACK_REACT_FAIL ${channel} ${ts} ${why}`);
    } finally {
      clearTimeout(timer);
    }
  }

  // One removal attempt of its own in the shared record, opened before the request and closed only on Slack's answer:
  // one that fails, stalls past ms or dies with this process stays open, so the next answer there asks again.
  private async uneye(channel: string, ts: string, ms: number): Promise<void> {
    const attempt = newAttempt();
    this.deps.note?.("answered", channel, ts, attempt);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const call = this.deps.call("reactions.remove", { channel, timestamp: ts, name: "eyes" });
      call.catch(() => {});
      await Promise.race([call, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`slack reactions.remove: no answer within ${ms / 1000}s`)), ms); })]);
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      if (!why.endsWith(": no_reaction")) {
        this.deps.log(`SLACK_UNEYE_FAIL ${channel} ${ts} ${why}`);
        return;
      }
    } finally {
      clearTimeout(timer);
    }
    this.deps.note?.("done", channel, ts, attempt);
  }

  // a mention by the bot id (<@B...>, as a client writes when the app is picked rather than its bot user) comes as a
  // plain message, not app_mention
  private mentioned(ev: SlackEvent): boolean {
    const text = ev.text ?? "";
    return ev.type === "app_mention" || text.includes(`<@${this.self.userId}>`) || (!!this.self.botId && text.includes(`<@${this.self.botId}>`));
  }

  private isDm(ev: SlackEvent): boolean {
    return ev.channel_type === "im" || (ev.channel?.startsWith("D") ?? false);
  }

  private isWatched(ev: SlackEvent): boolean {
    return this.o.watched.has(ev.channel ?? "");
  }

  // Another bot's post counts only for a mention, a name or a watched channel: not a DM, and not a reply in the Dori's
  // own thread as such, which would let two bots keep each other awake.
  private botAddressed(ev: SlackEvent): Addressed {
    if (this.isDm(ev)) return null;
    if (this.mentioned(ev)) return "mention";
    if (this.o.mention?.test(ev.text ?? "")) return "name";
    return this.isWatched(ev) ? "watched" : null;
  }

  async addressed(ev: SlackEvent): Promise<Addressed> {
    if (this.isDm(ev)) return "dm";
    if (this.mentioned(ev)) return "mention";
    if (ev.thread_ts && (await this.deps.threads()).some((t) => t.channel === ev.channel && t.rootTs === ev.thread_ts)) return "own-thread";
    // "옥돌아 들리면 대답해봐" in a channel, no @: only reaches the app when it reads the whole channel (channels:history)
    if (this.o.mention?.test(ev.text ?? "")) return "name";
    return this.isWatched(ev) ? "watched" : null;
  }

  // After an unplanned close (SLACK_WATCH_CLOSED, SLACK_WATCH_STALE) nothing says Slack sent again what came in the gap
  // (2026-12-16: four 1006 closes in 20 hours, no SLACK_EVENT_RETRY): every channel a message was seen in and every
  // watched channel is read back with conversations.history after its newest seen message (a watched channel with none
  // yet, from a minute before the close) and up to the moment the new connection said hello, after which live events
  // carry on. All channels' messages go through handle oldest first across channels, and handle drops what it already
  // took in. One SLACK_CATCHUP line per channel says what was read and added. A channel whose history does not answer
  // within historyMs is given up (SLACK_CATCHUP_FAIL), so it cannot hold the live events queued behind it. Thread replies
  // are not in conversations.history and are not read back; Slack's own resend still covers those.
  async catchUp(closedAt: number, reopenedAt: number, queuedBehind: () => number = () => 0): Promise<void> {
    const ts = (ms: number) => (ms / 1000).toFixed(6);
    const before = ts(closedAt - 60_000);
    const latest = ts(reopenedAt);
    const ms = this.deps.historyMs ?? 15_000;
    // an old entry goes only while nothing waits in the queue behind this catch-up: a live copy already received waits there,
    // however long the catch-ups ahead of it take, and must still find its message taken
    if (queuedBehind() === 0) for (const [key, at] of this.caught) if (this.deps.now() - at > CAUGHT_KEEP_MS) this.caught.delete(key);
    const found: { channel: string; m: SlackEvent }[] = [];
    const counts = new Map<string, { since: string; read: number; added: number; more: boolean }>();
    for (const channel of new Set([...this.last.keys(), ...this.o.watched])) {
      const since = this.last.get(channel) ?? before;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const call = this.deps.call("conversations.history", { channel, oldest: since, latest, inclusive: false, limit: 200 });
        call.catch(() => {});
        const r = await Promise.race([call, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`slack conversations.history: no answer within ${ms / 1000}s`)), ms); })]);
        const read = (r.messages as SlackEvent[] | undefined) ?? [];
        for (const m of read) found.push({ channel, m });
        counts.set(channel, { since, read: read.length, added: 0, more: r.has_more === true });
      } catch (e) {
        this.deps.log(`SLACK_CATCHUP_FAIL ${channel} since ${since} ${e instanceof Error ? e.message : String(e)}`.replace(/[\r\n]+/g, " "));
      } finally {
        clearTimeout(timer);
      }
    }
    // oldest first across every channel; a parent with replies carries its own ts as thread_ts, which a live event does not
    found.sort((x, y) => Number(x.m.ts) - Number(y.m.ts));
    for (const { channel, m } of found) {
      if (!(await this.handle({ ...m, type: "message", channel, thread_ts: m.thread_ts === m.ts ? undefined : m.thread_ts }))) continue;
      this.caught.set(`${channel}:${m.ts}`, this.deps.now());
      const c = counts.get(channel);
      if (c) c.added++;
    }
    for (const [channel, c] of counts) this.deps.log(`SLACK_CATCHUP ${channel} since ${c.since} read ${c.read} added ${c.added}${c.more ? " (more left: only the newest 200 in the gap were read)" : ""}`);
  }

  async handle(ev: SlackEvent): Promise<Record<string, unknown> | null> {
    if (ev.type !== "message" && ev.type !== "app_mention") return null;
    if (ev.channel && ev.ts && Number(ev.ts) > Number(this.last.get(ev.channel) ?? 0)) this.last.set(ev.channel, ev.ts);
    if (!ev.channel || !ev.ts || !POST_SUBTYPES.has(ev.subtype) || ev.user === this.self.userId || ev.bot_id === this.self.botId) return null;
    const bot = Boolean(ev.bot_id) || ev.subtype === "bot_message";
    // A bot's row carries its bot id, never its user: an app posting with a person's token has that person as user, and
    // every reader that knows the owner by id must not take the post for the owner's.
    const authorId = bot ? ev.bot_id : ev.user;
    if (!authorId || (bot && !this.botAddressed(ev))) return null;
    const key = `${ev.channel}:${ev.ts}`;
    if (this.seen.has(key) || this.caught.has(key)) return null;
    this.seen.add(key);
    if (this.seen.size > SEEN_MAX) this.seen.delete(this.seen.values().next().value ?? "");
    const addressed = bot ? this.botAddressed(ev) : await this.addressed(ev);
    const files = (ev.files ?? []).map((f) => f.name ?? "file");
    const content = [ev.text ?? "", ...files.map((f) => `[file: ${f}]`)].filter(Boolean).join("\n");
    const author = (ev.user ? await this.name(ev.user) : null) ?? ev.username ?? ev.bot_profile?.name ?? null;
    // where a reply goes: the thread the message is in; a channel message starts a thread under itself; a plain DM is
    // answered in the DM itself
    const replyThread = ev.thread_ts ?? (addressed === "dm" ? null : ev.ts);
    const row = {
      ts: new Date(this.deps.now()).toISOString(),
      id: ev.ts,
      channel_id: ev.channel,
      thread_ts: ev.thread_ts ?? null,
      reply_thread: replyThread,
      scope: "slack",
      author_id: authorId,
      author_name: author,
      author_kind: bot ? "bot" : this.o.owner.includes(authorId) ? "owner" : "member",
      addressed,
      mentions_self: addressed === "mention" || addressed === "name",
      content,
    };
    // the eyes go on before the row is written, so dori send slack, which reads the rows, never clears a message whose
    // eyes are still on their way (only a reactions.add past the deadline can, and that one is taken off again above).
    // A bot's post gets none: nobody waits on the receipt, and it would stay on a post the lead does not answer. A post
    // caught only by the watch list gets none either: it did not ask the Dori for anything.
    if (addressed && addressed !== "watched" && !bot) await this.react(ev.channel, ev.ts);
    this.deps.append(row);
    // one line whatever a bot chose as its name: a line break in it could otherwise pass for a SLACK_MSG of its own
    if (addressed) this.deps.log(`SLACK_MSG ${ev.channel} ${replyThread ?? "-"} ${addressed} ${author ?? authorId}${row.author_kind === "owner" ? " (owner)" : bot ? " (bot)" : ""}: ${content.slice(0, 160)}`.replace(/\n/g, " "));
    return row;
  }
}

export type Sock = { send: (data: string) => void; close: () => void; ping: () => void };
export type SocketDeps = {
  readonly open: (url: string, on: { message: (data: string) => void; close: (code?: number, reason?: string) => void; pong: () => void }) => Sock;
  readonly connect: () => Promise<string>;
  readonly handle: (ev: SlackEvent) => Promise<unknown>;
  readonly log: (line: string) => void;
  readonly sleep: (ms: number) => Promise<void>;
  readonly pingMs: number;
  readonly now?: () => number;
  // after the connection that follows an unplanned close says hello: read back what may have come in the gap, queued
  // behind the events already received so the inbox keeps Slack's order
  readonly catchUp?: (closedAt: number, reopenedAt: number, queuedBehind: () => number) => Promise<unknown>;
};

// Socket Mode until stopped: open a connection URL, ack every envelope at once, hand events_api payloads on, and on a
// disconnect message or a closed socket open a fresh URL (Slack refreshes connections every few hours). A connection
// that dies without a close (sleep, a dropped route) is found by a ping every pingMs: no frame and no pong since the
// last one closes it and opens a fresh URL. A socket that closes or errors without either (no disconnect message, no
// stale ping) prints SLACK_WATCH_CLOSED with the close code, its reason and how long it was open, so an unplanned
// reconnect can be told apart from Slack's refresh (2026-12-01: MetDori's watcher reconnected with nothing logged
// before it). Failures to connect back off from 1 s to 60 s. Resolves only when stop.stopped is set (tests).
export const runSocket = async (deps: SocketDeps, stop: { stopped: boolean } = { stopped: false }): Promise<void> => {
  let ready = false;
  let wait = 1000;
  // one event at a time, in the order Slack sent them, so the inbox keeps that order
  let queue: Promise<unknown> = Promise.resolve();
  // how many queued jobs (events, catch-ups) have not finished, the running one included
  let pending = 0;
  const enqueue = (job: () => Promise<unknown>, fail: (e: unknown) => void): void => {
    pending++;
    queue = queue.then(job).catch(fail).finally(() => pending--);
  };
  // when the first unplanned close since the last catch-up happened; a planned refresh leaves it unset
  let gapSince: number | undefined;
  while (!stop.stopped) {
    let url: string;
    try {
      url = await deps.connect();
    } catch (e) {
      deps.log(`SLACK_CONNECT_FAIL ${e instanceof Error ? e.message : String(e)}, retry in ${wait / 1000}s`);
      await deps.sleep(wait);
      wait = Math.min(wait * 2, 60_000);
      continue;
    }
    const now = deps.now ?? Date.now;
    const openedAt = now();
    await new Promise<void>((done) => {
      let finished = false;
      let heard = true;
      let health: ReturnType<typeof setInterval> | undefined;
      const end = () => {
        if (finished) return;
        finished = true;
        clearInterval(health);
        done();
      };
      const sock = deps.open(url, {
        close: (code, reason) => {
          // a close after our own (disconnect message, stale ping) is the one we asked for: nothing new to say
          if (!finished && !stop.stopped) {
            const why = (reason ?? "").replace(/\s+/g, " ").trim() || "-";
            deps.log(`SLACK_WATCH_CLOSED code ${code ?? "-"} reason ${why} after ${Math.round((now() - openedAt) / 1000)}s, opening a new connection`);
            gapSince ??= now();
          }
          end();
        },
        pong: () => {
          heard = true;
        },
        message: (data) => {
          heard = true;
          let env: { envelope_id?: string; type?: string; reason?: string; retry_attempt?: number; retry_reason?: string; payload?: { event?: SlackEvent } };
          try {
            env = JSON.parse(data);
          } catch {
            deps.log("SLACK_PARSE_FAIL a frame that is not JSON");
            return;
          }
          if (env.envelope_id) sock.send(JSON.stringify({ envelope_id: env.envelope_id }));
          if (env.type === "hello") {
            wait = 1000;
            deps.log(ready ? "SLACK_WATCH_RECONNECTED" : "SLACK_WATCH_READY");
            ready = true;
            const gap = gapSince;
            const reopened = now();
            gapSince = undefined;
            if (gap !== undefined && deps.catchUp) enqueue(async () => deps.catchUp?.(gap, reopened, () => pending - 1), (e: unknown) => deps.log(`SLACK_CATCHUP_FAIL ${e instanceof Error ? e.message : String(e)}`.replace(/[\r\n]+/g, " ")));
          } else if (env.type === "disconnect") {
            deps.log(`SLACK_WATCH_REFRESH ${env.reason ?? "disconnect"}`);
            sock.close();
            end();
          } else if (env.type === "events_api" && env.payload?.event) {
            const ev = env.payload.event;
            // Slack sends an event again when an earlier delivery was not acked, a socket closed in between included: the
            // line shows whether a gap after SLACK_WATCH_CLOSED was filled (handle drops an event it already took); one
            // line whatever the envelope holds, so a field cannot pass for a line of its own
            if ((env.retry_attempt ?? 0) > 0) deps.log(`SLACK_EVENT_RETRY attempt ${env.retry_attempt} reason ${env.retry_reason || "-"} ${ev.type ?? "-"} ${ev.channel ?? "-"} ${ev.ts ?? "-"}`.replace(/[\r\n]+/g, " "));
            enqueue(() => deps.handle(ev), (e: unknown) => deps.log(`SLACK_EVENT_FAIL ${e instanceof Error ? e.message : String(e)}`));
          }
        },
      });
      health = setInterval(() => {
        if (stop.stopped || !heard) {
          if (!stop.stopped) {
            deps.log(`SLACK_WATCH_STALE no frame or pong for ${deps.pingMs / 1000}s, opening a new connection`);
            gapSince ??= now();
          }
          sock.close();
          end();
          return;
        }
        heard = false;
        try {
          sock.ping();
        } catch {
          // a socket that cannot even send a ping is dead: the next tick finds it silent and replaces it
        }
      }, deps.pingMs);
    });
    if (!stop.stopped) await deps.sleep(1000);
  }
};

const slackCall = (api: string, token: string) => async (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => {
  const res = await fetch(`${api}/${method}`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json; charset=utf-8" }, body: JSON.stringify(params) });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || body.ok !== true) throw new Error(`slack ${method}: ${String(body.error ?? res.status)}`);
  return body;
};

const readThreads = (file: string) => async (): Promise<readonly LedgerThread[]> => (existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as LedgerThread[]) : []);

export const startWatch = async (o: SlackWatchOptions, log: (line: string) => void, stop: { stopped: boolean } = { stopped: false }, pingMs = 30_000, reactMs = 3000, historyMs = 15_000): Promise<void> => {
  const bot = slackCall(o.api, o.botToken);
  // a network error or a Slack outage at start is waited out like a failed connect, never an exit the monitor misses
  let me: Record<string, unknown> | undefined;
  for (let wait = 1000; !me; wait = Math.min(wait * 2, 60_000)) {
    try {
      me = await bot("auth.test", {});
    } catch (e) {
      log(`SLACK_AUTH_FAIL ${e instanceof Error ? e.message : String(e)}, retry in ${wait / 1000}s`);
      if (stop.stopped) return;
      await Bun.sleep(wait);
    }
  }
  const self = { userId: String(me.user_id ?? ""), botId: String(me.bot_id ?? "") };
  mkdirSync(dirname(o.inbox), { recursive: true, mode: 0o700 });
  const watch = new SlackWatch(o, self, { call: bot, threads: readThreads(o.threads), append: (row) => appendFileSync(o.inbox, `${JSON.stringify(row)}\n`), log, now: Date.now, reactMs, historyMs, answered: (channel, ts) => readUneyed(o.uneyed).answered.has(`${channel}:${ts}`), note: (fact, channel, ts, attempt) => noteUneyed(o.uneyed, fact, `${channel}:${ts}`, attempt) });
  log(`SLACK_WATCH_START team ${String(me.team ?? "?")} bot ${String(me.user ?? self.userId)}`);
  await runSocket(
    {
      connect: async () => String((await slackCall(o.api, o.appToken)("apps.connections.open", {})).url),
      open: (url, on) => {
        const ws = new WebSocket(url);
        ws.addEventListener("message", (e) => on.message(String(e.data)));
        ws.addEventListener("close", (e) => on.close(e.code, e.reason));
        ws.addEventListener("error", (e) => on.close(undefined, `error ${(e as ErrorEvent).message ?? ""}`));
        ws.addEventListener("pong", () => on.pong());
        return { send: (d) => ws.send(d), close: () => ws.close(), ping: () => ws.ping() };
      },
      handle: (ev) => watch.handle(ev),
      catchUp: (closedAt, reopenedAt, queuedBehind) => watch.catchUp(closedAt, reopenedAt, queuedBehind),
      log,
      sleep: (ms) => Bun.sleep(ms),
      pingMs,
    },
    stop,
  );
};

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

// One watcher per state dir. Slack hands each envelope to only one of an app's Socket Mode connections, so a second
// watcher takes messages away from the one the lead's monitor reads (2026-11-03: three DMs went to a watcher started in
// a terminal nobody read). Returns why this one may not run, or undefined once the lock is its own; a lock left by a
// dead process is taken over.
export const takeWatchLock = (file: string, isAlive: (pid: number) => boolean = alive): string | undefined => {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(file, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), { flag: "wx" });
      return undefined;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    let held: { pid?: number; at?: string } = {};
    try {
      held = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      // a half-written or foreign file: treated as stale below
    }
    if (held.pid && held.pid !== process.pid && isAlive(held.pid)) return `another slack watcher is running (pid ${held.pid}, started ${held.at ?? "?"}; ${file})`;
    rmSync(file, { force: true });
  }
  return `could not take the slack watcher lock ${file}`;
};

const releaseWatchLock = (file: string): void => {
  try {
    if ((JSON.parse(readFileSync(file, "utf8")) as { pid?: number }).pid === process.pid) rmSync(file, { force: true });
  } catch {
    // already gone or replaced: nothing of ours to remove
  }
};

// Replaces (or adds) the given KEY=VALUE lines in an env file and leaves it mode 0600; other lines stay as they were.
export const writeEnvValues = (path: string, values: Record<string, string>): void => {
  const lines = existsSync(path) ? readFileSync(path, "utf8").replace(/\n$/, "").split("\n") : [];
  const kept = lines.filter((l) => !Object.keys(values).some((k) => new RegExp(`^\\s*${k}=`).test(l)));
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${[...kept, ...Object.entries(values).map(([k, v]) => `${k}=${v}`)].join("\n")}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
};

const ask = async (prompt: string, hidden: boolean): Promise<string> => {
  process.stdout.write(prompt);
  const tty = hidden && process.stdin.isTTY;
  if (tty) Bun.spawnSync(["stty", "-echo"], { stdin: "inherit" });
  try {
    for await (const line of console) return line.trim();
    return "";
  } finally {
    if (tty) {
      Bun.spawnSync(["stty", "echo"], { stdin: "inherit" });
      process.stdout.write("\n");
    }
  }
};

// --set-tokens: the owner pastes the two tokens (hidden) and, optionally, his member id. Both tokens are checked against
// Slack before anything is written; nothing but the team and bot names is printed.
const setTokens = async (api: string): Promise<number> => {
  const botToken = await ask("Bot User OAuth Token (xoxb-...): ", true);
  const appToken = await ask("App-Level Token (xapp-...): ", true);
  const owner = await ask("Your Slack member ID (U..., Enter to skip): ", false);
  const why = missingTokens({ appToken, botToken });
  if (why) {
    console.log(`SLACK_TOKENS_REFUSED ${why}; nothing was written`);
    return 2;
  }
  if (owner && !/^[UW][A-Z0-9]+$/.test(owner)) {
    console.log("SLACK_TOKENS_REFUSED the member ID looks like U0123ABCD; nothing was written");
    return 2;
  }
  try {
    const me = await slackCall(api, botToken)("auth.test", {});
    await slackCall(api, appToken)("apps.connections.open", {});
    writeEnvValues(envFilePath(), { DORI_SLACK_TOKEN: botToken, DORI_SLACK_APP_TOKEN: appToken, ...(owner ? { DORI_SLACK_OWNER_ID: owner } : {}) });
    console.log(`SLACK_TOKENS_SET team ${String(me.team ?? "?")} bot ${String(me.user ?? "?")}${owner ? " owner set" : ""} -> ${envFilePath()} (0600)`);
    return 0;
  } catch (e) {
    console.log(`SLACK_TOKENS_REFUSED ${e instanceof Error ? e.message : String(e)}; nothing was written`);
    return 1;
  }
};

if (import.meta.main) {
  await resolveInstance(process.cwd());
  await loadEnvFile(envFilePath());
  const config = await loadConfig(configPath());
  const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);
  if (process.argv.includes("--set-tokens")) process.exit(await setTokens(slackWatchOptions(process.env, config.stateDir).api));
  let options = slackWatchOptions(process.env, config.stateDir);
  let why = missingTokens(options);
  if (why && !process.argv.includes("--wait")) {
    console.log(`SLACK_WATCH_OFF ${why}`);
    process.exit(0);
  }
  // taken before --wait too: two waiting watchers would otherwise both connect once the tokens appear
  const lock = join(config.stateDir, "slack-watch.lock");
  const busy = takeWatchLock(lock);
  if (busy) {
    log(`SLACK_WATCH_LOCK_FAIL ${busy}: Slack would split messages between the two, so this one exits`);
    process.exit(1);
  }
  process.on("exit", () => releaseWatchLock(lock));
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => process.exit(0));
  if (why) {
    const every = Number(process.env.DORI_SLACK_WAIT_MS) > 0 ? Number(process.env.DORI_SLACK_WAIT_MS) : 30_000;
    log(`SLACK_WATCH_WAIT ${why}; reading ${envFilePath()} every ${every / 1000}s`);
    while (why) {
      await Bun.sleep(every);
      const env = { ...process.env };
      await loadEnvFile(envFilePath(), env);
      options = slackWatchOptions(env, config.stateDir);
      why = missingTokens(options);
    }
  }
  await startWatch(options, log);
}
