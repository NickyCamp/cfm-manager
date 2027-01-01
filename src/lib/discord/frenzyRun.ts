// The Frenzy channels' Discord side (frenzy.ts has what they show). /frenzychannels makes them ahead of time, empty
// (setUpFrenzy); /frenzysync makes or fills them (startFrenzy); after each sync the worker's call brings them up to date
// (runFrenzy). Display only: nothing here pays or grants, and a failure stops only Frenzy.
//
// Nothing is sent twice: a message is claimed in the settings before it goes out, and when Discord's answer isn't known
// it is looked for in the channel before it is ever sent again. A run that is out of time leaves the rest to the next one.
import { hashOf, hasRoster, readDraft } from "../draft/state";
import type { TxEvent } from "../league/history";
import { confirmedLeagueData, freshLeagueHistory } from "../league/load";
import type { LeagueData, Player } from "../league/types";
import { updateLeagueSettings } from "../leagueSettings";
import type { FileUpload } from "./api";
import { loadDevEmojis } from "./devEmoji";
import type { DcReply } from "./draftRun";
import {
  agentLine, BOARD_SIZE, emptyLine, freeAgents, frenzyClosed, frenzyOver, frenzyStart, openSignings, rankMark, readFrenzy, signingChunk,
  type FrenzyState,
} from "./frenzy";
import { discordOf, leagueBySlugStrict, type LinkedLeague } from "./links";
import { LOCK_UNREAD, withLeagueLock } from "./lock";
import { cardPicture, drawPng } from "./pictures";
import { dc, withMaxWait } from "./rest";
import { publicReadOnly, type Chan, type StoreChannelDeps } from "./storeTracker";
import { botOnly, botUserId } from "./tradeChannels";

const APP_URL = (process.env.APP_URL || "https://cfm-manager-delta.vercel.app").replace(/\/$/, "");
/** A card that takes longer than this (a slow portrait) is left for the next run. */
const DRAW_MS = 20_000;
const SUPPRESS_EMBEDS = 1 << 2;
const NO_CARD = "Couldn't draw some of the cards; they are tried again on the next sync.";
/** What /frenzychannels posts in each channel. The note is found again by these exact words. */
export const SETUP_NOTE = "Nothing here yet: this channel fills when an admin runs `/frenzysync` as free agency starts.";
/** How long a /frenzysync's hold lasts if the command never lets go (the route allows it 10 minutes). */
const HOLD_MS = 11 * 60_000;
const held = (st: FrenzyState, now: number) => now - Date.parse(st.starting ?? "") < HOLD_MS;

/** Everything the Frenzy reaches outside itself for (the tests swap all of it). */
export type FrenzyDeps = {
  dc(method: string, path: string, body?: unknown, files?: FileUpload[]): Promise<DcReply>;
  overwrites: StoreChannelDeps["lock"];
  botId(): Promise<string | null>;
  /** Throws when the league can't be read; null: no such league. */
  league(slug: string): Promise<LinkedLeague | null>;
  update(leagueId: string, mutate: (s: Record<string, unknown>) => Record<string, unknown> | null): Promise<{ ok: boolean; error?: string }>;
  /** The league's data as storage has it now; null: it can't be read. */
  data(slug: string): Promise<LeagueData | null>;
  /** The transaction log as storage has it now; null: it can't be read. */
  history(slug: string): Promise<TxEvent[] | null>;
  lock<T>(leagueId: string, busy: T, fn: () => Promise<T>, unread: T): Promise<T>;
  /** A player's card front; undefined when it can't be drawn. */
  draw(slug: string, d: LeagueData, p: Player): Promise<FileUpload | undefined>;
  emojis(): Promise<void>;
  wait(ms: number): Promise<void>;
  now(): number;
  appUrl: string;
};

export const realFrenzyDeps = (): FrenzyDeps => ({
  // never waits out a long rate limit (Discord limits edits to old messages hard): the next run does what's left
  dc: (method, path, body, files) => withMaxWait(5_000, () => dc(method, path, body, files)),
  overwrites: async (guildId) => withMaxWait(10_000, () => botOnly(guildId)),
  botId: () => withMaxWait(5_000, botUserId),
  league: leagueBySlugStrict,
  update: updateLeagueSettings,
  data: confirmedLeagueData,
  history: async (slug) => (await freshLeagueHistory(slug))?.events ?? null,
  lock: (leagueId, busy, fn, unread) => withLeagueLock(leagueId, "frenzy", busy, fn, { unread }),
  draw: (slug, d, p) => drawPng(() => cardPicture(slug, d, p, "front"), `fa-${p.id}.png`),
  emojis: () => loadDevEmojis(),
  wait: (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => Date.now(),
  appUrl: APP_URL,
});

export type FrenzyRun = { notes: string[]; failed: boolean; busy?: boolean };

type Msg = { id: string; content?: string; timestamp?: string; author?: { id: string } };

/** Discord said no, so nothing happened. No answer, a 408 or a 5xx may have gone through. */
const refused = (r: DcReply) => r.status >= 400 && r.status < 500 && r.status !== 408;
const why = (r: DcReply) => (r.status === 403 ? "the bot doesn't have permission there" : r.status === 404 ? "it isn't there any more" : r.status === 429 ? "Discord is rate limiting the bot" : r.status ? `Discord said ${r.status}` : "Discord didn't answer");
const idOf = (r: DcReply) => String((r.data as { id?: unknown } | null)?.id ?? "");
const quiet = { allowed_mentions: { parse: [] as string[] } };
const GONE = "isn't there any more (`/frenzysync` makes the Frenzy channels again)";

const caller = (deps: FrenzyDeps) => (method: string, path: string, body?: unknown, files?: FileUpload[]): Promise<DcReply> =>
  deps.dc(method, path, body, files).catch((e: Error) => {
    console.error(`frenzy: ${method} ${path} failed`, e.message);
    return { ok: false, status: 0, data: null };
  });

/** Changes the Frenzy state on a fresh read of the settings. `fn` returning false leaves them alone. */
async function patchFrenzy(deps: FrenzyDeps, leagueId: string, fn: (st: FrenzyState) => boolean | void): Promise<{ saved: boolean; st: FrenzyState | null }> {
  let st: FrenzyState | null = null;
  const r = await deps.update(leagueId, (s) => {
    const was = readFrenzy(s);
    st = was ? structuredClone(was) : null;
    if (!st || fn(st) === false) return null;
    s.frenzy = st;
    return s;
  }).catch((e: Error) => ({ ok: false, error: e.message }));
  if (!r.ok) console.error("frenzy: settings not saved", leagueId, r.error);
  return { saved: r.ok, st: r.ok ? st : null };
}

type Ctx = {
  deps: FrenzyDeps;
  lg: LinkedLeague;
  data: LeagueData;
  st: FrenzyState;
  notes: string[];
  failed: boolean;
  /** Something is left for the next run. */
  more: boolean;
  over(): boolean;
  call(method: string, path: string, body?: unknown, files?: FileUpload[]): Promise<DcReply>;
  fail(note: string): void;
  /** Saves a change; false (with a note) when it couldn't be, and then nothing that depends on it may be sent. */
  save(fn: (st: FrenzyState) => boolean | void): Promise<boolean>;
};

/** The bot's own message sent since `since` that `isIt` recognises; undefined: couldn't look; null: not there. */
async function lookFor(ctx: Ctx, channel: string, since: string, what: string, isIt: (m: Msg) => boolean): Promise<Msg | null | undefined> {
  const [list, me] = await Promise.all([ctx.call("GET", `/channels/${channel}/messages?limit=100`), ctx.deps.botId().catch(() => null)]);
  if (!list.ok || !Array.isArray(list.data) || !me) {
    ctx.fail(list.status === 404 ? `${what} ${GONE}.` : `Couldn't check what was already posted in ${what}: ${why(list)}.`);
    return undefined;
  }
  const after = Date.parse(since) - 60_000;
  return (list.data as Msg[]).find((m) => m.author?.id === me && !(m.timestamp && Date.parse(m.timestamp) < after) && isIt(m)) ?? null;
}

// ---------- #fa-signings ----------

async function syncSigned(ctx: Ctx, events: TxEvent[]): Promise<void> {
  const channel = ctx.st.signedId;
  const url = (path: string) => `${ctx.deps.appUrl}/l/${ctx.lg.slug}${path}`;
  // oldest sync first; within one, the best player first
  const open = openSignings(events, ctx.st, ctx.data)
    .sort((a, b) => Date.parse(a.at!) - Date.parse(b.at!) || b.ovr - a.ovr || a.p - b.p);
  const syncs = [...new Set(open.map((e) => e.at!))];
  for (const at of syncs) {
    const group = open.filter((e) => e.at === at);
    for (;;) {
      const posted = new Set(ctx.st.signed.at === at ? ctx.st.signed.ids : []);
      const pending = ctx.st.signed.pending?.at === at ? ctx.st.signed.pending : undefined;
      if (pending) {
        const found = await lookFor(ctx, channel, pending.since, "#fa-signings",
          (m) => pending.ids.every((id) => m.content?.includes(`/players/${id})`)));
        if (found === undefined) return;
        if (found) {
          if (!(await ctx.save((s) => { s.signed.at = at; s.signed.ids = [...posted, ...pending.ids]; delete s.signed.pending; }))) return;
          continue;
        }
      }
      const left = group.filter((e) => !posted.has(e.p));
      if (!left.length) break;
      if (ctx.over()) { ctx.more = true; return; }
      const chunk = signingChunk(left, ctx.data, url);
      const since = pending?.since ?? new Date(ctx.deps.now()).toISOString();
      if (!(await ctx.save((s) => { s.signed.pending = { at, ids: chunk.ids, since }; }))) return;
      // the nonce makes Discord itself drop a repeat sent within a few minutes
      const nonce = `fs${hashOf(`${channel}|${at}|${chunk.ids.join(",")}`)}`.slice(0, 25);
      const r = await ctx.call("POST", `/channels/${channel}/messages`, { content: chunk.content, flags: SUPPRESS_EMBEDS, ...quiet, nonce, enforce_nonce: true });
      if (!r.ok) {
        if (refused(r)) await ctx.save((s) => { delete s.signed.pending; });
        return ctx.fail(r.status === 404 ? `#fa-signings ${GONE}.` : `Couldn't post the signings: ${why(r)}.`);
      }
      if (!(await ctx.save((s) => { s.signed.at = at; s.signed.ids = [...posted, ...chunk.ids]; delete s.signed.pending; }))) return;
    }
    if (!(await ctx.save((s) => { s.signed = { done: at }; }))) return;
  }
}

// ---------- the setup note ----------

/** Takes down /frenzychannels' note, before anything is posted. Looked up rather than remembered, so one whose post was
 *  never answered goes too. */
async function clearNotes(ctx: Ctx): Promise<void> {
  let left = false;
  for (const [channel, what] of [[ctx.st.agentsId, "#free-agents"], [ctx.st.signedId, "#fa-signings"]]) {
    const found = await lookFor(ctx, channel, new Date(0).toISOString(), what, (m) => m.content === SETUP_NOTE);
    if (found === null) continue; // already gone
    if (found) {
      const r = await ctx.call("DELETE", `/channels/${channel}/messages/${found.id}`);
      if (r.ok || r.status === 404) continue;
      ctx.fail(`Couldn't delete the setup note in ${what}: ${why(r)}.`);
    }
    left = true;
  }
  if (!left) await ctx.save((s) => { delete s.note; });
}

// ---------- #free-agents ----------

/** The card, or undefined when it can't be drawn in time. */
async function card(ctx: Ctx, p: Player): Promise<FileUpload | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      ctx.deps.draw(ctx.lg.slug, ctx.data, p),
      new Promise<undefined>((r) => { timer = setTimeout(() => r(undefined), DRAW_MS); }),
    ]);
  } catch (e) {
    console.error("frenzy card", ctx.lg.slug, p.id, e);
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** Someone deleted a slot's message: posting it again would put it at the bottom, so everything below it is taken down
 *  (bottom first) and posted again in order. False: couldn't, try next run. (A deleted channel ends up here too: the
 *  post that follows then says it is gone.) */
async function takeDownFrom(ctx: Ctx, rank: number): Promise<boolean> {
  const channel = ctx.st.agentsId;
  for (let r = BOARD_SIZE; r >= rank; r--) {
    const slot = ctx.st.slots[r];
    if (!slot) continue;
    if (ctx.over()) { ctx.more = true; return false; }
    if (slot.id && r > rank) {
      const d = await ctx.call("DELETE", `/channels/${channel}/messages/${slot.id}`);
      if (!d.ok && d.status !== 404) { ctx.fail(`Couldn't tidy #free-agents: ${why(d)}.`); return false; }
    }
    if (!(await ctx.save((s) => { delete s.slots[r]; }))) return false;
  }
  return true;
}

async function syncBoard(ctx: Ctx): Promise<void> {
  const channel = ctx.st.agentsId;
  const list = freeAgents(ctx.data);
  let misses = 0;
  for (let rank = 1; rank <= BOARD_SIZE; rank++) {
    const slot = ctx.st.slots[rank];
    const p: Player | undefined = list[rank - 1];
    if (!p && !slot?.id && !slot?.pending) continue;
    const line = p ? agentLine(rank, p) : emptyLine(rank);
    const want = hashOf(`${p?.id ?? 0}|${line}`);
    if (slot?.id && slot.h === want) continue;
    if (ctx.over()) { ctx.more = true; return; }

    // sent before, or about to be: the answer never came back, so look for it
    if (slot?.pending && !slot.id) {
      const found = await lookFor(ctx, channel, slot.pending, "#free-agents", (m) => Boolean(m.content?.startsWith(rankMark(rank))));
      if (found === undefined) return;
      if (found) {
        if (!(await ctx.save((s) => { s.slots[rank] = { id: found.id, h: slot.h }; }))) return;
        rank--; // it may show someone who has moved since
        continue;
      }
      // never arrived, and nobody is left for this spot
      if (!p) { if (!(await ctx.save((s) => { delete s.slots[rank]; }))) return; continue; }
    }

    const file = p ? await card(ctx, p) : undefined;
    const drawn = Boolean(file) || !p;
    const shows = drawn ? want : `${want}!`;
    const content = drawn ? line : agentLine(rank, p!, true);
    if (!drawn) {
      ctx.more = true;
      if (!ctx.notes.includes(NO_CARD)) ctx.notes.push(NO_CARD);
    }

    if (slot?.id) {
      // nothing new to say: still the same player, still no picture
      if (slot.h === shows) continue;
      const path = `/channels/${channel}/messages/${slot.id}`;
      // without a new picture the old one (maybe someone else's) is cleared
      const r = await ctx.call("PATCH", path, { content, ...quiet, ...(file ? {} : { attachments: [] }) }, file ? [file] : undefined);
      if (r.ok) {
        misses = 0;
        if (!(await ctx.save((s) => { s.slots[rank] = { id: slot.id, h: shows }; }))) return;
        continue;
      }
      if (r.status === 404) {
        if (!(await takeDownFrom(ctx, rank))) return;
        rank--; // posted anew
        continue;
      }
      ctx.fail(`Couldn't edit #${rank} on the board: ${why(r)}.`);
      // the whole channel, or every edit after it: the rest would fail the same way
      if (r.status === 403 || r.status === 429 || ++misses >= 3) return;
      continue;
    }

    const pending = slot?.pending ?? new Date(ctx.deps.now()).toISOString();
    if (!(await ctx.save((s) => { s.slots[rank] = { pending, h: shows }; }))) return;
    const nonce = `fa${hashOf(`${channel}|${rank}|${pending}`)}`.slice(0, 25);
    const r = await ctx.call("POST", `/channels/${channel}/messages`, { content, ...quiet, nonce, enforce_nonce: true }, file ? [file] : undefined);
    // ranks are posted in order, so one that fails stops the ones below it
    if (!r.ok) {
      if (refused(r)) await ctx.save((s) => { delete s.slots[rank]; });
      return ctx.fail(r.status === 404 ? `#free-agents ${GONE}.` : `Couldn't post #${rank} on the board: ${why(r)}.`);
    }
    if (!(await ctx.save((s) => { s.slots[rank] = { id: idOf(r), h: shows }; }))) return;
  }
}

// ---------- the run ----------

/** The run without the lock (the caller holds it). Never throws. */
async function runLocked(slug: string, endsAt: number, deps: FrenzyDeps): Promise<FrenzyRun> {
  const notes: string[] = [];
  const stop = (note: string, failed = true): FrenzyRun => ({ notes: [note], failed });
  try {
    const lg = await deps.league(slug);
    const st = lg ? readFrenzy(lg.settings) : null;
    // ids from another server mean nothing here (/frenzysync sets this one up)
    if (!lg || !st || st.closed || st.waiting || discordOf(lg)?.guildId !== st.guildId) return { notes, failed: false };
    const data = await deps.data(slug).catch((e: Error) => { console.error("frenzy data", slug, e.message); return null; });
    // no teams or no players in the export: nothing is worked out from it
    if (!data || !hasRoster(data)) return stop("Couldn't read the league's data, so the Frenzy channels weren't updated.");
    const over = st.until ? "draft" : frenzyOver(data, st, readDraft(lg.settings));
    const shutNow = (s: FrenzyState) => { s.closed = new Date(deps.now()).toISOString(); };
    if (over === "season") {
      const shut = await patchFrenzy(deps, lg.id, shutNow);
      if (!shut.saved) return stop("Couldn't save that the Frenzy is over.");
      return stop("The offseason is over: the Frenzy channels have stopped updating.", false);
    }
    // the class is in: the signings up to this pull still go out, and only then do the channels stop
    let cur = st;
    if (over === "draft" && !st.until) {
      const kept = await patchFrenzy(deps, lg.id, (s) => { s.until = data.pulledAt; });
      if (!kept.st) return stop("Couldn't save that the draft class is in, so the last signings aren't posted yet.");
      cur = kept.st;
    }
    const ctx: Ctx = {
      deps, lg, data, st: cur, notes, failed: false, more: false,
      over: () => deps.now() >= endsAt || held(ctx.st, deps.now()),
      call: caller(deps),
      fail: (note) => { ctx.failed = true; ctx.more = true; if (!notes.includes(note)) notes.push(note); },
      save: async (fn) => {
        const r = await patchFrenzy(deps, lg.id, fn);
        if (r.saved && r.st) { ctx.st = r.st; return true; }
        ctx.fail("Couldn't save the league's settings, so the Frenzy channels aren't all updated.");
        return false;
      },
    };
    // each channel on its own: one that fails doesn't hold back the other
    const step = async (what: string, work: () => Promise<void>) => {
      try { await work(); }
      catch (e) { console.error(`frenzy: ${what} failed`, slug, e); ctx.fail(`Something went wrong with ${what}.`); }
    };
    if (cur.note) await step("the setup note", () => clearNotes(ctx));
    // the signings first: they are quick, and drawing 50 cards may run out of time
    await step("#fa-signings", async () => {
      const events = await deps.history(slug);
      if (!events) return ctx.fail("Couldn't read the transaction log, so no signings were posted yet.");
      await deps.emojis().catch(() => {});
      await syncSigned(ctx, events);
    });
    if (!cur.until) await step("#free-agents", () => syncBoard(ctx));
    else if (!ctx.more && await ctx.save(shutNow)) notes.push("The draft class is in: the Frenzy channels have stopped updating.");
    if (Boolean(ctx.st.more) !== ctx.more) await patchFrenzy(deps, lg.id, (s) => { if (ctx.more) s.more = true; else delete s.more; });
    return { notes, failed: ctx.failed };
  } catch (e) {
    console.error("frenzy run failed", slug, e);
    return stop("Something went wrong with the Frenzy channels.");
  }
}

const BUSY = "The Frenzy channels are being updated right now.";

/** Brings the Frenzy channels up to date for one league. One run at a time. Never throws. */
export async function runFrenzy(slug: string, o: { endsAt: number }, deps: FrenzyDeps): Promise<FrenzyRun> {
  try {
    const lg = await deps.league(slug);
    const st = lg ? readFrenzy(lg.settings) : null;
    if (!lg || !st || st.closed || st.waiting) return { notes: [], failed: false };
    // the worker's call for /frenzysync's own pull lands here: drawing the old board would keep the new one waiting
    if (held(st, deps.now())) return { notes: ["`/frenzysync` is about to replace the Frenzy channels."], failed: false, busy: true };
    return await deps.lock<FrenzyRun>(lg.id, { notes: [BUSY], failed: false, busy: true }, () => runLocked(slug, o.endsAt, deps), { notes: [LOCK_UNREAD], failed: true });
  } catch (e) {
    console.error("frenzy run failed", slug, e);
    return { notes: ["Couldn't read the league just now."], failed: true };
  }
}

// ---------- /frenzysync: new channels ----------

/** /frenzysync is pulling: the channels there now are left alone (a run drawing them stops after its slot). */
export async function holdFrenzy(leagueId: string, deps: FrenzyDeps): Promise<void> {
  await patchFrenzy(deps, leagueId, (s) => { s.starting = new Date(deps.now()).toISOString(); });
}

/** It didn't replace them after all: they are brought up to date on the next check. */
export async function releaseFrenzy(leagueId: string, deps: FrenzyDeps): Promise<void> {
  await patchFrenzy(deps, leagueId, (s) => { delete s.starting; if (!s.waiting) s.more = true; });
}

const CATEGORY = "Free Agency Frenzy";
const CHANNELS = [
  { key: "agentsId", name: "free-agents", topic: "The top 50 free agents by overall, with what each wants in Madden. Kept up to date by the bot." },
  { key: "signedId", name: "fa-signings", topic: "Free agent signings and their contracts, posted by the bot after each sync." },
] as const;

/** 404: already gone. */
const drop = async (call: ReturnType<typeof caller>, path: string) => { const r = await call("DELETE", path); return r.ok || r.status === 404; };

type Place = Pick<FrenzyState, "categoryId" | "ownCategory" | "agentsId" | "signedId">;

/** The category (found or made) and two new bot-only channels in it. A failure leaves nothing half made behind.
 *  `made`: what was created, oldest first, for the caller to delete if it can't save them. */
async function makeChannels(
  deps: FrenzyDeps, call: ReturnType<typeof caller>, guildId: string, chans: Chan[], old: FrenzyState | null, command: string,
): Promise<{ ok: true; place: Place; made: string[] } | { ok: false; message: string }> {
  const cats = chans.filter((c) => c.type === 4);
  const known = cats.find((c) => c.id === old?.categoryId);
  let categoryId = (known || cats.find((c) => c.name.toLowerCase() === CATEGORY.toLowerCase()))?.id;
  let ownCategory = Boolean(known && old?.ownCategory);
  const made: string[] = [];
  const give = async (what: string, r: DcReply) => {
    // nothing half made is left behind, and the channels from before stay as they were
    for (const id of made) await drop(call, `/channels/${id}`);
    const message = (r.data as { message?: unknown } | null)?.message;
    return { ok: false as const, message: `I couldn't ${what}: ${r.status === 403 ? "the bot needs the Manage Channels permission in this server" : `${why(r)}${message ? ` (${String(message)})` : ""}`}. Run \`${command}\` again once it's fixed.` };
  };
  if (!categoryId) {
    const r = await call("POST", `/guilds/${guildId}/channels`, { name: CATEGORY, type: 4 });
    if (!r.ok) return give(`make the ${CATEGORY} category`, r);
    categoryId = idOf(r);
    ownCategory = true;
    made.push(categoryId);
  }
  const lock = await deps.overwrites(guildId).catch(() => null);
  if (!lock) return give("read the bot's permissions", { ok: false, status: 0, data: null });
  const ids = { agentsId: "", signedId: "" };
  for (const ch of CHANNELS) {
    const body = { name: ch.name, type: 0, parent_id: categoryId, topic: ch.topic };
    let r = await call("POST", `/guilds/${guildId}/channels`, { ...body, permission_overwrites: publicReadOnly(lock, guildId) });
    // never a create without overwrites: it would take the category's permissions, which may let anyone post
    if (!r.ok && r.status === 403) r = await call("POST", `/guilds/${guildId}/channels`, { ...body, permission_overwrites: publicReadOnly(lock, guildId, true) });
    if (!r.ok) return give(`make #${ch.name}`, r);
    ids[ch.key] = idOf(r);
    made.push(ids[ch.key]);
  }
  return { ok: true, place: { categoryId, ...(ownCategory ? { ownCategory } : {}), ...ids }, made };
}

/** `over`: refused because this offseason's free agency is over. */
export type Started = { ok: true; message: string } | { ok: false; message: string; over?: boolean };

/**
 * Makes the Frenzy channels for this offseason and fills them: new channels every time (Discord can't bulk delete old
 * messages), then the old ones are deleted. Empty ones from /frenzychannels that are still there are filled instead.
 * `since`: when the pull was asked for; older data means it didn't save.
 */
export async function startFrenzy(slug: string, o: { since: number; endsAt: number }, deps: FrenzyDeps): Promise<Started> {
  const no = (message: string): Started => ({ ok: false, message });
  try {
    const lg = await deps.league(slug);
    if (!lg) return no("Couldn't read the league just now.");
    const guildId = discordOf(lg)?.guildId;
    if (!guildId) return no("This league isn't linked to a Discord server yet (an admin runs /link there).");
    const go = () => deps.lock<Started | null>(lg.id, null, () => startLocked(slug, guildId, o, deps), no(LOCK_UNREAD));
    let r = await go();
    // the sync's own update of the channels may still be going
    for (let n = 0; !r && n < 6; n++) {
      await deps.wait(5_000);
      r = await go();
    }
    return r ?? no(`${BUSY} Run \`/frenzysync\` again in a few minutes.`);
  } catch (e) {
    console.error("frenzy start failed", slug, e);
    return no("Something went wrong setting up the Frenzy channels. Run `/frenzysync` again in a few minutes.");
  }
}

async function startLocked(slug: string, guildId: string, o: { since: number; endsAt: number }, deps: FrenzyDeps): Promise<Started> {
  const no = (message: string): Started => ({ ok: false, message });
  const call = caller(deps);
  const lg = await deps.league(slug);
  if (!lg) return no("Couldn't read the league just now.");
  const data = await deps.data(slug).catch(() => null);
  // the worker's clock and the site's can be a little apart
  if (!data || !hasRoster(data) || !(Date.parse(data.pulledAt) >= o.since - 2 * 60_000)) {
    return no("The new data from this sync couldn't be read, so the Frenzy channels weren't changed. Run `/frenzysync` again in a few minutes.");
  }
  const draft = readDraft(lg.settings);
  const closed = frenzyClosed(data, draft);
  if (closed) return { ok: false, message: closed, over: true };

  const saved = readFrenzy(lg.settings);
  const old = saved?.guildId === guildId ? saved : null;
  const list = await call("GET", `/guilds/${guildId}/channels`);
  if (!list.ok || !Array.isArray(list.data)) return no(`I couldn't list the server's channels (${why(list)}). Run \`/frenzysync\` again.`);
  const chans = list.data as Chan[];
  // empty ones from /frenzychannels, both still there: filled where they are
  const empty = old?.waiting && [old.agentsId, old.signedId].every((id) => chans.some((c) => c.id === id)) ? old : null;
  let place: Place, made: string[] = [];
  if (empty) {
    const { categoryId, ownCategory, agentsId, signedId } = empty;
    place = { categoryId, ...(ownCategory ? { ownCategory } : {}), agentsId, signedId };
  } else {
    const r = await makeChannels(deps, call, guildId, chans, old, "/frenzysync");
    if (!r.ok) return no(r.message);
    ({ place, made } = r);
  }
  const next: FrenzyState = {
    guildId, ...place, ...(empty ? { note: true } : {}),
    from: data.pulledAt, ...frenzyStart(data, draft), slots: {}, signed: {}, more: true,
  };
  const done = await deps.update(lg.id, (s) => { s.frenzy = next; return s; }).catch((e: Error) => ({ ok: false, error: e.message }));
  if (!done.ok) {
    console.error("frenzy: settings not saved", slug, done.error);
    for (const id of [...made].reverse()) await drop(call, `/channels/${id}`);
    return no("Couldn't save the league's settings, so the Frenzy channels weren't changed. Run `/frenzysync` again.");
  }
  const left: string[] = [];
  for (const id of old && !empty ? [old.agentsId, old.signedId] : []) if (!(await drop(call, `/channels/${id}`))) left.push(`<#${id}>`);

  const run = await runLocked(slug, o.endsAt, deps);
  // the channels are made and saved: a failed read here mustn't send the admin back to /frenzysync, which would wipe them
  const after = await deps.league(slug).then((l) => readFrenzy(l?.settings), (e: Error) => { console.error("frenzy: posted count not read", slug, e.message); return null; });
  const posted = Object.values(after?.slots ?? {}).filter((s) => s.id).length;
  const total = freeAgents(data).length;
  const later = "the next sync (`/sync`). Don't run `/frenzysync` again for that: it starts over.";
  const count = !after ? `How many free agents are posted couldn't be read; anything left goes up with ${later}`
    : posted < total || after.more ? `${posted} of ${total} free agents are posted so far; the rest go up with ${later}`
    : `${posted} free agents posted.`;
  return {
    ok: true,
    message: [
      `Free Agency Frenzy is on: <#${place.agentsId}> (top free agents) and <#${place.signedId}> (signings from this sync on). They update after each sync until the draft class is in.`,
      count,
      left.length ? `The bot couldn't delete the old ${left.join(", ")}: delete by hand.` : "",
      ...run.notes,
    ].filter(Boolean).join("\n"),
  };
}

// ---------- /frenzychannels: empty channels ahead of time ----------

/** Makes the channels now, with a note in each, and marks them as waiting for /frenzysync. Channels already there (empty
 *  or filled) are left as they are. Never throws. */
export async function setUpFrenzy(slug: string, deps: FrenzyDeps): Promise<string> {
  try {
    const lg = await deps.league(slug);
    if (!lg) return "Couldn't read the league just now. Try again in a minute.";
    const guildId = discordOf(lg)?.guildId;
    if (!guildId) return "This league isn't linked to a Discord server yet (an admin runs /link there).";
    return await deps.lock(lg.id, `${BUSY} Try again in a minute.`, () => setUpLocked(slug, guildId, deps), LOCK_UNREAD);
  } catch (e) {
    console.error("frenzy setup failed", slug, e);
    return "Something went wrong setting up the Frenzy channels. Try again in a minute.";
  }
}

async function setUpLocked(slug: string, guildId: string, deps: FrenzyDeps): Promise<string> {
  const call = caller(deps);
  const lg = await deps.league(slug);
  if (!lg) return "Couldn't read the league just now. Try again in a minute.";
  const saved = readFrenzy(lg.settings);
  const old = saved?.guildId === guildId ? saved : null;
  const list = await call("GET", `/guilds/${guildId}/channels`);
  if (!list.ok || !Array.isArray(list.data)) return `I couldn't list the server's channels (${why(list)}), so nothing was changed. Run \`/frenzychannels\` again.`;
  const chans = list.data as Chan[];
  const there = (old ? [old.agentsId, old.signedId] : []).filter((id) => chans.some((c) => c.id === id));
  if (there.length === 2) {
    return `The Frenzy channels already exist: <#${there[0]}> and <#${there[1]}>. Nothing was changed. ${old!.waiting ? "\`/frenzysync\` fills them when free agency starts." : old!.closed ? "\`/frenzysync\` wipes them and fills them again when free agency starts." : "Free agency is on: they update after each sync until the draft class is in. Don't run \`/frenzysync\` now: it would wipe them and start over."}`;
  }
  if (there.length) {
    return `Only <#${there[0]}> of the two Frenzy channels is still there. Nothing was changed. \`/frenzysync\` makes both again when free agency starts; to set up empty ones now, run \`/frenzychannels action:Remove\`, then \`/frenzychannels\`.`;
  }
  const r = await makeChannels(deps, call, guildId, chans, old, "/frenzychannels");
  if (!r.ok) return r.message;
  const next: FrenzyState = { guildId, ...r.place, waiting: true, from: "", season: 0, base: 0, slots: {}, signed: {} };
  const done = await deps.update(lg.id, (s) => { s.frenzy = next; return s; }).catch((e: Error) => ({ ok: false, error: e.message }));
  if (!done.ok) {
    console.error("frenzy: settings not saved", slug, done.error);
    for (const id of [...r.made].reverse()) await drop(call, `/channels/${id}`);
    return "Couldn't save the league's settings, so the Frenzy channels weren't made. Run `/frenzychannels` again.";
  }
  const unposted: string[] = [];
  for (const id of [next.agentsId, next.signedId]) {
    // never sent again: /frenzysync looks it up, so one that went through unanswered is still taken down
    if (!(await call("POST", `/channels/${id}/messages`, { content: SETUP_NOTE, ...quiet })).ok) unposted.push(`<#${id}>`);
  }
  return [
    `Free Agency Frenzy is set up: <#${next.agentsId}> and <#${next.signedId}>, where only the bot posts. They stay empty until an admin runs \`/frenzysync\` as free agency starts.`,
    unposted.length ? `The note saying so may not have been posted in ${unposted.join(" and ")}.` : "",
  ].filter(Boolean).join("\n");
}

// ---------- action:Remove (both commands) ----------

export async function removeFrenzy(slug: string, deps: FrenzyDeps): Promise<string> {
  try {
    const lg = await deps.league(slug);
    if (!lg) return "This league isn't linked to a Discord server (/link).";
    return await deps.lock(lg.id, `${BUSY} Try again in a minute.`, () => removeLocked(slug, deps), LOCK_UNREAD);
  } catch (e) {
    console.error("frenzy remove failed", slug, e);
    return "Something went wrong removing the Frenzy channels. Try again in a minute.";
  }
}

async function removeLocked(slug: string, deps: FrenzyDeps): Promise<string> {
  const call = caller(deps);
  const lg = await deps.league(slug);
  const st = lg ? readFrenzy(lg.settings) : null;
  if (!lg || !st || discordOf(lg)?.guildId !== st.guildId) return "The Frenzy channels aren't set up.";
  const left: string[] = [];
  for (const id of [st.agentsId, st.signedId]) if (!(await drop(call, `/channels/${id}`))) left.push(`<#${id}>`);
  if (st.ownCategory && !left.length) {
    // not while someone's own channel sits in it
    const list = await call("GET", `/guilds/${st.guildId}/channels`);
    const empty = list.ok && Array.isArray(list.data) && !(list.data as Chan[]).some((c) => c.parent_id === st.categoryId);
    if (empty && !(await drop(call, `/channels/${st.categoryId}`))) left.push(`the ${CATEGORY} category`);
  }
  const done = await deps.update(lg.id, (s) => { delete s.frenzy; return s; }).catch((e: Error) => ({ ok: false, error: e.message }));
  return [
    done.ok ? "The Frenzy channels are removed." : "The channels were deleted, but that couldn't be saved. Run Remove again.",
    left.length ? `The bot couldn't delete ${left.join(", ")}: delete by hand.` : "",
  ].filter(Boolean).join(" ");
}
