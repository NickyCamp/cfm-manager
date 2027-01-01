// What the bot posts about special redemptions, in the channels /redemptionchannels set up (redemptionChannels.ts):
//   #redemption-info       one post per published event: a picture of what can be picked and when (redemptionInfoImage.tsx), and the link
//   #redemption-tracker    one post per published event, edited on every change: who picked what, used and left
//   #redemption-log        a line per pick, per use and per admin cancel
//   #admin-redemptions     each use with Applied and Cancel buttons (the admins' own channel; the store queue's code, storeQueue.ts)
//   #redemption-completed  a post tagging the member once a use is applied
// A wheel (redemptions/wheel.ts) has no info post: its tracker post says who got which reward, the coin flip and whether it was used,
// and the log has a line per reward given, per flip and per cancel.
// Events are surprises: nothing is ever posted about a draft. A league without the channels gets nothing, silently.
//
// Everything runs after the answer has gone out (the site) or inside the admin's own command, and nothing here throws into the caller: a
// failure is logged, and /redemptionupdate puts the info and tracker posts right again and posts any use the admins haven't been sent.
// One league's info and tracker posts are written one run at a time, and every run reads the database again, so the last one to run shows
// the latest state. Log lines and the admins' posts don't wait for that turn.
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Mutate, SettingsResult } from "@/lib/leagueSettingsCore";
import { dc, dcWithFiles, sleep, withMaxWait } from "./rest";
import { redrawOtherPosts, redrawQueuePost, refreshCompletedMessage, refreshQueueMessage, type QueueIds, type QueueMsgDeps } from "./storeQueue";
import { discordOf } from "./links";
import { drawPng } from "./pictures";
import { itemEffect, renderRedemptionInfo, type RedemptionPictureOptions } from "./redemptionInfoImage";
import type { FileUpload } from "./api";
import { oneAtATime } from "@/lib/store/actions";
import { noUnfurl } from "@/lib/store/announce";
import { isStacked, othersFor } from "@/lib/store/boostText";
import type { QueueRow } from "@/lib/store/queueText";
import { redemptionPostDb, type PostDb, type PostPick } from "@/lib/redemptions/db";
import { advanceWords, closeTime, countsAsGrantUse, eventPhase, holdings, isExpired, isPublished } from "@/lib/redemptions/holdings";
import { rollText, wheelUseByText } from "@/lib/redemptions/wheel";
import { grantViewOf } from "@/lib/redemptions/queue";
import type { Catalog } from "@/lib/store/catalogDoc/types";
import { DEFAULT_REDEMPTION_CATALOG, grantDescription, isManualGrant } from "@/lib/redemptions/inventory";
import { inventoryOrDefault } from "@/lib/redemptions/inventoryDb";
import { grantUseKeys } from "@/lib/redemptions/grantCheck";
import { DEV_STEP_KEY, MINI_OR_BULK_KEY } from "@/lib/redemptions/specials";
import { loadManagers, within } from "@/lib/redemptions/managers";
import { redemptionStatus, type Manager } from "@/lib/redemptions/status";
import type { EventPosts, GrantUse, Leftover, Leftovers, Redemption, RedemptionChannels, RedemptionEvent } from "@/lib/redemptions/types";

/** The redemption queue's buttons and reason box (the store's are sqa| sqc| sqm|). */
export const GRANT_QUEUE_IDS: QueueIds = { apply: "rqa|", cancel: "rqc|", modal: "rqm|" };

export const APP_URL = (process.env.APP_URL || "https://cfm-manager-delta.vercel.app").replace(/\/$/, "");

type Reply = { ok: boolean; status: number; data: Record<string, unknown> };
export type ChannelsFor = { slug: string; name: string; cfg: RedemptionChannels };

/** What posting needs from outside (a fake stands in for it in the tests). */
export type PostDeps = {
  /** The league's channels, or null when /redemptionchannels hasn't been run (or in another server than the league's now). Throws when
   *  that couldn't be read, which is not the same as having none. */
  channels(leagueId: string): Promise<ChannelsFor | null>;
  db(leagueId: string): PostDb;
  dc(method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body?: unknown, files?: FileUpload[]): Promise<Reply>;
  /** The info picture of an event, or undefined when it can't be drawn (the post is then the text). */
  draw(event: RedemptionEvent, o: RedemptionPictureOptions): Promise<FileUpload | undefined>;
  /** The league's redemption inventory, for what items do (the built-in one when it can't be read; never throws). Left out (tests): the built-in one. */
  catalog?(leagueId: string): Promise<Catalog>;
  /** One run at a time per league. */
  serial<T>(leagueId: string, work: () => Promise<T>): Promise<T>;
  /** The posts of deleted events that are still up (leagues.settings.redemptionLeftovers): once an event's row is gone, its post ids are
   *  nowhere else. Returns the list, after `change` when there is one. Throws when it can't be read or saved. */
  leftovers(leagueId: string, change?: (had: Leftovers) => Leftovers): Promise<Leftovers>;
  /** The site's address, for links. */
  base: string;
  now(): Date;
  log(message: string): void;
  /** Draws a store use's post for the admins again (after a redeemed use was applied or cancelled). Left out: the store's own. */
  storePost?(leagueId: string, messageId: string): Promise<unknown>;
  /** The wait between a redraw's Discord calls. Left out: a real one. */
  pause?(ms: number): Promise<unknown>;
  /** Draws the waiting refund posts on these players again. Left out (tests): none are. */
  refundPosts?(leagueId: string, playerIds: string[]): Promise<unknown>;
  /** Who runs each team now, for the tracker's "Not redeemed yet" line. Throws when it can't be read. Left out (tests): no line. */
  managers?(leagueId: string, slug: string): Promise<Manager[]>;
  /** How long the tracker waits for them. Left out: 8 s (the site's routes have 60 s). */
  managersMs?: number;
};

const BUSY = Symbol("busy"), UNREAD = Symbol("unread");
/** Exported for tests, which pass their own database and don't wait. */
export async function leagueSerial<T>(leagueId: string, work: () => Promise<T>, db?: () => SupabaseClient, wait: (ms: number) => Promise<unknown> = sleep): Promise<T> {
  const { LOCK_UNREAD, withLeagueLock } = await import("./lock");
  return oneAtATime(`redemption-posts:${leagueId}`, async () => {
    let unread = false;
    for (let n = 0; n < 12; n++) {
      const r = await withLeagueLock<T | typeof BUSY | typeof UNREAD>(leagueId, "redemption", BUSY, work, { unread: UNREAD, db });
      if (r !== BUSY && r !== UNREAD) return r as T;
      unread ||= r === UNREAD;
      await wait(1500);
    }
    // a lock that couldn't be checked is not one left behind: nothing is posted without it (the caller logs this; /redemptionupdate repairs)
    if (unread) throw new Error(LOCK_UNREAD);
    // a run that was cut off leaves its lock behind for a few minutes: posting late or twice beats not posting
    console.error("redemptions: another run still holds the posting lock; going ahead");
    return work();
  });
}

/** The settings of a league linked to the server the channels are in, or null. */
export function channelsOf(lg: { slug: string; name: string; settings: Record<string, unknown> }): ChannelsFor | null {
  const cfg = lg.settings?.redemption as RedemptionChannels | undefined;
  if (!cfg?.guildId || !cfg.infoChannelId || discordOf(lg as never)?.guildId !== cfg.guildId) return null;
  return { slug: lg.slug, name: lg.name, cfg };
}

/** PostDeps.leftovers, over the league's settings. Tests pass their own `update`. */
export async function leftoverPosts(leagueId: string, change: ((had: Leftovers) => Leftovers) | undefined,
  update: (leagueId: string, mutate: Mutate) => Promise<SettingsResult>): Promise<Leftovers> {
  let out: Leftovers = { info: [], tracker: [] };
  const r = await update(leagueId, (s) => {
    const had = (s.redemptionLeftovers ?? {}) as Partial<Leftovers>;
    out = { info: had.info ?? [], tracker: had.tracker ?? [] };
    if (!change) return null;
    out = change(out);
    if (out.info.length || out.tracker.length) s.redemptionLeftovers = out;
    else if (s.redemptionLeftovers === undefined) return null;
    else delete s.redemptionLeftovers;
    return s;
  });
  if (!r.ok) throw new Error(r.error || "couldn't save the posts still to remove");
  return out;
}

/** channelsOf for a league id. The row cache answers null both for a league that isn't there and for a read that failed, so a null is read
 *  once more, with its error: a failure throws. */
export async function readChannels(db: SupabaseClient, leagueId: string): Promise<ChannelsFor | null> {
  const { cachedLeagueRow } = await import("@/lib/leagueRowCache");
  const held = await cachedLeagueRow(db, "id", leagueId);
  if (held) return channelsOf(held);
  const { data, error } = await db.from("leagues").select("slug, name, settings").eq("id", leagueId).maybeSingle();
  if (error) throw new Error(`couldn't read the league: ${error.message}`);
  return data ? channelsOf(data as { slug: string; name: string; settings: Record<string, unknown> }) : null;
}

export const realPostDeps = (): PostDeps => ({
  channels: async (leagueId) => readChannels((await import("@/lib/supabase/server")).supabaseAdmin(), leagueId),
  db: redemptionPostDb,
  // a long rate limit isn't waited out (the site's routes have 60 s): that post is skipped and logged
  // pictures go through dcWithFiles: it never throws (status 0: no answer). It resends nothing here; upsertMessages looks for the post first
  dc: (method, path, body, files) => withMaxWait(10_000, () => (files?.length ? dcWithFiles(method, path, body as object, files, null) : dc(method, path, body))),
  draw: (event, o) => drawPng(() => renderRedemptionInfo(event, o), "redemption.png"),
  serial: leagueSerial,
  leftovers: async (leagueId, change) => leftoverPosts(leagueId, change, (await import("@/lib/leagueSettings")).updateLeagueSettings),
  catalog: (leagueId) => inventoryOrDefault(leagueId),
  base: APP_URL,
  now: () => new Date(),
  log: (m) => console.error(m),
  refundPosts: async (leagueId, players) => (await import("./refundQueue")).redrawRefundPosts(leagueId, players),
  managers: async (leagueId, slug) => (await loadManagers(leagueId, slug)).managers,
});

// ---------- the words ----------

const secs = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const at = (iso: string) => `<t:${secs(iso)}:f>`;
const plain = (s: string) => noUnfurl(s.replace(/\s+/g, " ").trim());
const byWhom = (by: string | null) => (/^\d{15,22}$/.test(by || "") ? `<@${by}>` : "An admin");

/** Discord's limit is 2,000; a little room is left. */
const MESSAGE_MAX = 1990;

/** Lines packed into as few messages as fit. A line longer than a message is cut at a separator. */
export function splitMessages(lines: readonly string[], max = MESSAGE_MAX): string[] {
  const pieces: string[] = [];
  for (let line of lines) {
    while (line.length > max) {
      const head = line.slice(0, max);
      const sep = Math.max(head.lastIndexOf(" · "), head.lastIndexOf(" "));
      const cut = sep > max / 2 ? sep : max;
      pieces.push(line.slice(0, cut));
      line = line.slice(cut).trimStart();
    }
    pieces.push(line);
  }
  const out: string[] = [];
  let cur = "";
  for (const p of pieces) {
    if (cur && cur.length + 1 + p.length > max) { out.push(cur); cur = p; }
    else cur = cur ? `${cur}\n${p}` : p;
  }
  out.push(cur);
  return out.map((m) => m.trim()).filter(Boolean);
}

/** The #redemption-info post of one event in words: what goes out when the picture can't be drawn or attached. */
export function infoLines(event: RedemptionEvent, o: { link: string; /** Picking has closed. */ closed?: boolean; /** The use-by date has passed. */ expired?: boolean; /** The redemption inventory (the built-in one when left out). */ catalog?: Catalog }): string[] {
  const catalog = o.catalog ?? DEFAULT_REDEMPTION_CATALOG;
  const explain = (key: string) => (isManualGrant(key, catalog) ? " (an admin does this one as written)"
    : (key === DEV_STEP_KEY || key === MINI_OR_BULK_KEY) && grantDescription(key, catalog) ? `: ${grantDescription(key, catalog)}`
    // one that can be used as another item too says so, in the picture's words
    : grantUseKeys(key, catalog).length > 1 ? `: ${itemEffect(key, catalog)}` : "");
  const close = closeTime(event), advance = advanceWords(event);
  return [
    `🎁 **${plain(event.title)}**`,
    `Picking: ${at(event.opensAt)} to ${close ? at(close) : advance}.`,
    !event.useBy && advance ? `Use your items before ${advance}. Anything unused expires then.`
      : !event.useBy ? "There is no use-by date: your items don't expire." : o.expired ? expiredNote(event.useBy) : `Use your items by ${at(event.useBy)}. Anything unused expires then.`,
    o.closed ? "Picking has closed." : "Each member picks one option, and the pick is final.",
    ...event.options.flatMap((opt) => ["", `**${plain(opt.label)}**`, ...opt.items.map((i) => `• ${i.qty} × ${plain(i.label)}${explain(i.grantKey)}`)]),
    "",
    linkLine(o),
  ];
}

const expiredNote = (useBy: string) => `The use-by date (${at(useBy)}) has passed: unused items have expired.`;
/** The line with the link, which only asks for a pick while one can still be made. */
const linkLine = (o: { link: string; closed?: boolean; expired?: boolean }) => (o.expired ? `See what you used on the site: <${o.link}>`
  : o.closed ? `See your items on the site: <${o.link}>` : `Pick on the site: <${o.link}> or use /redeem pick in Discord`);

/** A gamertag or item name as it is written, not as Discord's markdown. */
export const literal = (s: string) => plain(s).replace(/([\\_*~`|])/g, "\\$1");

/** The managers who haven't picked, by team and gamertag, never tagged; then the teams it can't be told of. null: couldn't be read. */
function notRedeemedLines(event: RedemptionEvent, picks: readonly Redemption[], managers: readonly Manager[] | null, now: Date): string[] {
  const over = eventPhase(event, now) === "closed" || isExpired(event.useBy, now);
  if (!managers) return [`**Not redeemed${over ? "" : " yet"}:** couldn't be checked just now.`];
  const { notRedeemed: missing, unmatched } = redemptionStatus(event, picks, [], managers, now);
  const heading = `**Not redeemed${over ? "" : " yet"} (${missing.length})${over ? ", picking has closed" : ""}:**`;
  return [
    `${heading} ${missing.length ? missing.map((m) => `${m.teams.map((t) => t.abbr).join("/")} ${literal(m.user)}`).join(" · ")
      : unmatched.length ? "everyone who could be checked has redeemed." : "every manager has redeemed."}`,
    ...(unmatched.length ? [`Can't check: ${unmatched.flatMap((m) => m.teams.map((t) => t.abbr)).join(", ")}`] : []),
  ];
}

/** The #redemption-tracker post of one event: each member who picked, their option, and used and left per item; then who hasn't
 *  (`managers` left out: no such line; null: they couldn't be read). */
export function trackerLines(event: RedemptionEvent, picks: readonly Redemption[], uses: readonly GrantUse[], now: Date, managers?: readonly Manager[] | null): string[] {
  const rows = picks.flatMap((p) => {
    const option = p.status === "active" ? event.options.find((o) => o.id === p.optionId) : undefined;
    if (!option) return [];
    const held = holdings(p, option.items, uses, event.useBy, now).map((h) => `${plain(h.label)}: ${h.used} used, ${h.left} ${h.expired && h.left ? "expired" : "left"}`);
    return [`• <@${p.discordUserId}> · **${plain(option.label)}** · ${held.join(" · ")}`];
  });
  return [
    `📋 **${plain(event.title)}** · who has redeemed (${rows.length})`,
    ...(advanceWords(event) && !event.useBy ? [`Picking closes and unused items expire at ${advanceWords(event)}.`] : []),
    ...(isExpired(event.useBy, now) ? ["The use-by date has passed: what's left can't be used any more, except items an admin unlocked or a refund brought back."] : []),
    ...(rows.length ? rows : ["Nobody has picked yet."]),
    ...(managers === undefined ? [] : ["", ...notRedeemedLines(event, picks, managers, now)]),
  ];
}

/** The #redemption-tracker post of one wheel: who got which reward, the coin flip, and whether it was used. */
export function wheelTrackerLines(event: RedemptionEvent, picks: readonly Redemption[], uses: readonly GrantUse[], now: Date): string[] {
  const rows = picks.flatMap((p) => {
    const option = p.status === "active" ? event.options.find((o) => o.id === p.optionId) : undefined;
    if (!option) return [];
    const who = `• <@${p.discordUserId}> · **${plain(option.label)}**${option.roll ? ` (roll ${rollText(option.roll)})` : ""}`;
    if (p.flip === "busted") return [`${who} · busted: wiped`];
    const own = uses.filter((u) => u.redemptionId === p.id);
    const used = own.some((u) => countsAsGrantUse(u.status)) ? "used" : own.length ? "not used (a use was cancelled or refunded)" : "not used";
    const held = holdings(p, option.items, uses, event.useBy, now).map((h) => `${plain(h.label)}: ${h.used} used, ${h.left} ${h.expired && h.left ? "expired" : "left"}`);
    return [`${who} · ${p.flip === "doubled" ? "doubled" : "not flipped"} · ${used} · ${held.join(" · ")}`];
  });
  return [
    `🎡 **${plain(event.title)}** · wheel rewards (${rows.length})`,
    isExpired(event.useBy, now) ? `The use-by (the advance out of Week ${event.useByWeek}) has passed: what's left can't be used any more, except items an admin unlocked or a refund brought back.`
      : `${wheelUseByText(event.useByWeek!)}${event.useBySeason ? ` (${event.useBySeason} season)` : ""}.`,
    ...(rows.length ? rows : ["Nobody has a reward yet."]),
  ];
}

const NO_PINGS = { parse: [] as string[] };

// ---------- posting and editing ----------

/** Deletes the bot's posts. Returns the ids that couldn't be deleted (kept, so a later run tries again). */
async function removeMessages(deps: PostDeps, channel: string, ids: readonly string[], failed?: (id: string, status: number) => void): Promise<string[]> {
  const left: string[] = [];
  for (const id of ids) {
    const r = await deps.dc("DELETE", `/channels/${channel}/messages/${id}`).catch(() => ({ ok: false, status: 0 }));
    if (!r.ok && r.status !== 404) { left.push(id); failed?.(id, r.status); deps.log(`redemptions: couldn't delete a post (Discord said ${r.status})`); }
  }
  return left;
}

type Post = {
  content: string;
  files?: FileUpload[];
  /** After an upload Discord never answered: the post's id when it did arrive, null when it didn't, undefined when that can't be told. */
  arrived?(): Promise<string | null | undefined>;
};

/** Where one event's list of post ids is kept. */
type Store = { read(): Promise<string[]>; /** false: not written, the list is no longer `was`. */ write(ids: string[], was: readonly string[]): Promise<boolean> };
const storeFor = (db: PostDb, eventId: string, key: keyof EventPosts): Store => ({
  read: async () => (await db.posts(eventId))[key],
  write: (ids, was) => db.savePosts(eventId, key, ids, was),
});

/** Discord didn't say yes or no to a picture: what is there stays, and no words are sent over it or beside it. */
class LeftAsItIs extends Error {}
const temporary = (status: number) => status === 0 || status === 429 || status >= 500;

/**
 * Makes the channel's saved posts (in order) show `messages`: edits them, posts what is missing and deletes what is left over. A post that
 * was deleted by hand is posted again, and so are the ones after it, to keep the order. The ids are saved after every change, and only over
 * the list this run knows: when another run saved one meanwhile, ours comes down and theirs is edited.
 */
async function upsertMessages(deps: PostDeps, channel: string, store: Store, messages: readonly Post[]): Promise<void> {
  let was = await store.read();
  let out = [...was];
  let swaps = 0;
  const save = async () => {
    if (!(await store.write(out, was))) return false;
    was = [...out];
    return true;
  };
  /** Starts over from what another run saved. false: it keeps happening, so this run stops. */
  const theirs = async () => {
    was = await store.read();
    out = [...was];
    return ++swaps <= 3;
  };
  const refused = (what: string, status: number) => new Error(`couldn't ${what} (Discord said ${status})${status === 404 ? ": if the channel is gone, run /redemptionchannels" : ""}`);
  for (let i = 0; i < messages.length; i++) {
    const { content, files, arrived } = messages[i];
    const body = { content, allowed_mentions: NO_PINGS };
    if (out[i]) {
      // an edit sends its picture again, or clears the one it had (attachments: []) when it has none now
      const r = await deps.dc("PATCH", `/channels/${channel}/messages/${out[i]}`, files ? body : { ...body, attachments: [] }, files);
      if (r.ok) continue;
      if (files && temporary(r.status)) throw new LeftAsItIs(`couldn't update the picture (Discord said ${r.status}), so the post was left as it was`);
      if (r.status !== 404) throw refused("edit a post", r.status);
      const later = out.slice(i + 1);
      out.length = i;
      if (!(await save())) { if (!(await theirs())) return; i--; continue; }
      await removeMessages(deps, channel, later);
    }
    // a plain call throws when Discord doesn't answer: with a way to look for the post, that counts as no answer (status 0)
    let r = await deps.dc("POST", `/channels/${channel}/messages`, body, files).catch((e: Error) => {
      if (!arrived) throw e;
      return { ok: false, status: 0, data: {} } as Reply;
    });
    if (arrived && (r.status === 0 || r.status >= 500)) {
      const id = await arrived();
      if (id === undefined) throw new LeftAsItIs(`couldn't tell whether the ${files ? "picture" : "post"} arrived (Discord said ${r.status})`);
      if (id) r = { ok: true, status: 200, data: { id } };
    }
    if (!r.ok || !r.data?.id) throw refused("post", r.status);
    const mine = String(r.data.id);
    out[i] = mine;
    let saved = false;
    try { saved = await save(); } finally {
      // a post nobody remembers would be posted a second time: take it down
      if (!saved) await removeMessages(deps, channel, [mine]);
    }
    if (!saved) { if (!(await theirs())) return; i--; }
  }
  if (out.length > messages.length) {
    const extra = out.splice(messages.length);
    out.push(...(await removeMessages(deps, channel, extra)));
    await save(); // not saved: the next run finds them gone and drops them
  }
}

type Ctx = ChannelsFor & { db: PostDb };

/** One step: its failure is logged and reported, and the next step still runs. */
async function step(deps: PostDeps, what: string, problems: string[], work: () => Promise<unknown>): Promise<void> {
  try { await work(); } catch (e) {
    const m = `${what}: ${(e as Error).message}`;
    problems.push(m);
    try { deps.log(`redemptions: ${m}`); } catch { /* logging must not throw either */ }
  }
}

/** Runs `work` for a league that has the channels. null: no channels. Never throws. It doesn't wait its turn: log lines and the admins'
 *  queue posts go out at once (the site's routes have 60 s), and only the posts that are edited in place go through inTurn (a wheel's log
 *  lines too, so two runs don't both post one). */
async function posting(leagueId: string, deps: PostDeps, what: string, work: (ctx: Ctx, problems: string[]) => Promise<void>): Promise<string[] | null> {
  const problems: string[] = [];
  try {
    const ch = await deps.channels(leagueId);
    if (!ch) return null;
    await work({ ...ch, db: deps.db(leagueId) }, problems);
  } catch (e) {
    const m = `${what}: ${(e as Error).message}`;
    problems.push(m);
    try { deps.log(`redemptions: ${m}`); } catch { /* logging must not throw either */ }
  }
  return problems;
}

/** The info and tracker posts: one run at a time per league. */
async function inTurn(leagueId: string, deps: PostDeps, work: (ctx: Ctx) => Promise<void>): Promise<void> {
  await deps.serial(leagueId, async () => {
    // read again: /redemptionchannels may have run while this waited
    const ch = await deps.channels(leagueId);
    if (ch) await work({ ...ch, db: deps.db(leagueId) });
  });
}

/** The managers for the "Not redeemed yet" line. Only that line depends on them: a failure is logged and the rest still posts.
 *  `unread` is told too, by a caller that wants another try. */
async function trackerManagers(deps: PostDeps, leagueId: string, slug: string, unread?: (why: string) => void): Promise<Manager[] | null | undefined> {
  if (!deps.managers) return undefined;
  try {
    return await within(deps.managersMs ?? 8_000, "reading the managers", deps.managers(leagueId, slug));
  } catch (e) {
    try { deps.log(`redemptions: the tracker couldn't list who hasn't redeemed: ${(e as Error).message}`); } catch { /* logging must not throw either */ }
    unread?.((e as Error).message);
    return null;
  }
}

async function syncTracker(deps: PostDeps, ctx: Ctx, leagueId: string, event: RedemptionEvent, unread?: (why: string) => void): Promise<void> {
  const channel = ctx.cfg.trackerChannelId, wheel = event.kind === "wheel";
  const [picks, uses, managers] = await Promise.all([ctx.db.picks(event.id), ctx.db.uses(event.id), wheel ? undefined : trackerManagers(deps, leagueId, ctx.slug, unread)]);
  const lines = wheel ? wheelTrackerLines(event, picks, uses, deps.now()) : trackerLines(event, picks, uses, deps.now(), managers);
  const messages = splitMessages(lines).map((content): Post => ({ content, ...(wheel ? { arrived: () => findText(deps, ctx, channel, content) } : {}) }));
  await upsertMessages(deps, channel, storeFor(ctx.db, event.id, "tracker"), messages);
}

/** The bot's own recent post with these words that no event has saved as its tracker: a post that arrived though Discord never said so.
 *  null: it isn't there. undefined: the channel couldn't be read, so there's no telling. */
async function findText(deps: PostDeps, ctx: Ctx, channel: string, content: string): Promise<string | null | undefined> {
  try {
    const [me, list] = await Promise.all([deps.dc("GET", "/users/@me"), deps.dc("GET", `/channels/${channel}/messages?limit=20`)]);
    if (!me.ok || !list.ok || !Array.isArray(list.data)) return undefined;
    const saved = new Set<string>();
    for (const e of await ctx.db.events()) for (const id of (await ctx.db.posts(e.id)).tracker) saved.add(id);
    const found = (list.data as { id: string; content?: string; author?: { id?: string } }[])
      .find((m) => m.author?.id === me.data.id && m.content === content && !saved.has(m.id));
    return found?.id ?? null;
  } catch (e) {
    deps.log(`redemptions: couldn't look in the tracker channel for a post that may have arrived: ${(e as Error).message}`);
    return undefined;
  }
}

/** The tracker post of one event, when it is published. */
async function refreshTracker(deps: PostDeps, leagueId: string, eventId: string, problems: string[]): Promise<void> {
  await step(deps, "#redemption-tracker", problems, () => inTurn(leagueId, deps, async (ctx) => {
    const event = await ctx.db.event(eventId);
    if (event && isPublished(event)) await syncTracker(deps, ctx, leagueId, event);
  }));
}

/** Takes down both posts, keeping the ids of any that wouldn't delete. */
async function takeDown(deps: PostDeps, cfg: RedemptionChannels, posts: EventPosts): Promise<EventPosts> {
  return { info: await removeMessages(deps, cfg.infoChannelId, posts.info), tracker: await removeMessages(deps, cfg.trackerChannelId, posts.tracker) };
}

/** The bot's own recent post with these words and this picture that no event has saved: an upload that arrived though Discord never said so.
 *  undefined: the channel couldn't be read, so there's no telling. */
async function findPost(deps: PostDeps, ctx: Ctx, channel: string, content: string, filename: string): Promise<string | null | undefined> {
  try {
    const [me, list] = await Promise.all([deps.dc("GET", "/users/@me"), deps.dc("GET", `/channels/${channel}/messages?limit=20`)]);
    if (!me.ok || !list.ok || !Array.isArray(list.data)) return undefined;
    const saved = new Set<string>();
    for (const e of await ctx.db.events()) for (const id of (await ctx.db.posts(e.id)).info) saved.add(id);
    const found = (list.data as { id: string; content?: string; author?: { id?: string }; attachments?: { filename?: string }[] }[])
      .find((m) => m.author?.id === me.data.id && m.content === content && m.attachments?.some((a) => a.filename === filename) && !saved.has(m.id));
    return found?.id ?? null;
  } catch { return undefined; }
}

/** The info post: the picture with the link in the text (so it can be tapped); when the picture can't be drawn or is refused, all of it in
 *  words. */
async function syncInfo(deps: PostDeps, ctx: Ctx, leagueId: string, event: RedemptionEvent): Promise<void> {
  const link = `${deps.base}/l/${ctx.slug}/redeem`;
  const channel = ctx.cfg.infoChannelId, store = storeFor(ctx.db, event.id, "info");
  const expired = isExpired(event.useBy, deps.now()), closed = eventPhase(event, deps.now()) === "closed";
  const catalog = await deps.catalog?.(leagueId);
  const picture = await deps.draw(event, { leagueName: ctx.name, ...(closed ? { closed } : {}), ...(expired ? { expired } : {}), ...(catalog ? { catalog } : {}) }).catch(() => undefined);
  if (picture) {
    const content = [`🎁 **${plain(event.title)}**`, ...(expired ? [expiredNote(event.useBy!)] : closed ? ["Picking has closed."] : []), linkLine({ link, closed, expired })].join("\n");
    try {
      await upsertMessages(deps, channel, store, [{ content, files: [picture], arrived: () => findPost(deps, ctx, channel, content, picture.filename) }]);
      return;
    } catch (e) {
      // Discord not answering says nothing against the picture: the next change or /redemptionupdate brings the post up to date
      if (e instanceof LeftAsItIs) throw e;
      deps.log(`redemptions: the info picture didn't go up (${(e as Error).message}); posting it as text`);
    }
  }
  const words = splitMessages(infoLines(event, { link, closed, expired, ...(catalog ? { catalog } : {}) })).map((text) => ({ content: text }));
  await upsertMessages(deps, channel, store, words);
}

/** One event's info and tracker posts, brought in line with the database: posted or edited while it is published, removed when it isn't. */
async function syncEvent(deps: PostDeps, ctx: Ctx, leagueId: string, eventId: string, problems: string[], unread?: (why: string) => void): Promise<void> {
  const event = await ctx.db.event(eventId);
  if (!event || !isPublished(event)) {
    const posts = await ctx.db.posts(eventId);
    if (!posts.info.length && !posts.tracker.length) return;
    await step(deps, "removing the posts", problems, async () => {
      const left = await takeDown(deps, ctx.cfg, posts);
      for (const key of ["info", "tracker"] as const) {
        const now = (await ctx.db.posts(eventId))[key];
        await ctx.db.savePosts(eventId, key, now.filter((id) => !posts[key].includes(id) || left[key].includes(id)), now);
      }
    });
    return;
  }
  const name = plain(event.title);
  // a wheel has nothing to pick, so no info post
  if (event.kind !== "wheel") await step(deps, `#redemption-info (${name})`, problems, () => syncInfo(deps, ctx, leagueId, event));
  await step(deps, `#redemption-tracker (${name})`, problems, () => syncTracker(deps, ctx, leagueId, event, unread));
}

/** After an event was published, edited or put back to draft. */
export async function postEvent(leagueId: string, eventId: string, deps: PostDeps = realPostDeps()): Promise<void> {
  await posting(leagueId, deps, "posting the event", (_ctx, problems) => inTurn(leagueId, deps, (ctx) => syncEvent(deps, ctx, leagueId, eventId, problems)));
}

/** After picking closed or the use-by date passed (the cron): the event's posts are redrawn to say so. An event with no posts gets none now.
 *  false: something couldn't be read or posted, so it is worth another try. */
export async function postDatePassed(leagueId: string, eventId: string, deps: PostDeps = realPostDeps()): Promise<boolean> {
  const problems = await posting(leagueId, deps, "posting a passed date", (_ctx, found) => inTurn(leagueId, deps, async (ctx) => {
    const posts = await ctx.db.posts(eventId);
    // this redraw is recorded as done (cron.ts), so a tracker that went up without its list counts as a problem and is tried again
    if (posts.info.length || posts.tracker.length) await syncEvent(deps, ctx, leagueId, eventId, found, (why) => found.push(`who hasn't redeemed: ${why}`));
  }));
  return !problems?.length;
}

export type LiveResult = {
  /** false: /redemptionchannels hasn't been run here. */
  channels: boolean;
  /** Titles of the live events whose posts are up to date. */
  posted: string[];
  /** Posts for the admins that were missing and are up now; null: there is no admins' channel. */
  queued: number | null;
  problems: string[];
};

/** /redemptionupdate: a post for the admins for every waiting use of a live event that has none (it was lost, or the use is older than the
 *  channels), then every published event's posts, and any post left behind for an event that is a draft again. */
export async function refreshLiveEvents(leagueId: string, deps: PostDeps = realPostDeps()): Promise<LiveResult> {
  const posted: string[] = [];
  let queued: number | null = null;
  const problems = await posting(leagueId, deps, "refreshing the posts", async (first, found) => {
    // oldest first, so new posts land in the order the events opened
    const events = [...(await first.db.events())].reverse();
    if (first.cfg.queueChannelId) {
      let sent = 0;
      for (const e of events.filter(isPublished)) {
        await step(deps, `the admins' queue (${plain(e.title)})`, found, async () => {
          let failed = 0;
          for (const messageId of await first.db.unqueued(e.id)) {
            if (await queueUse(deps, first, leagueId, messageId)) sent++;
            else failed++;
          }
          if (failed) throw new Error(`${failed} of the waiting uses couldn't be posted`);
        });
      }
      queued = sent;
    }
    await inTurn(leagueId, deps, async (ctx) => {
      await step(deps, "the posts of deleted events", found, () => takeDownLeftovers(deps, ctx, leagueId));
      for (const e of events) {
        const before = found.length;
        await step(deps, plain(e.title), found, () => syncEvent(deps, ctx, leagueId, e.id, found));
        if (isPublished(e) && found.length === before) posted.push(e.title);
      }
    });
  });
  return { channels: problems != null, posted, queued, problems: problems ?? [] };
}

const NO_POSTS: EventPosts = { info: [], tracker: [] };
const NO_LEFTOVERS: Leftovers = { info: [], tracker: [] };
/** A leftover post is given up on after this long, or after this many failed tries: the cron would try it for ever. */
const GIVE_UP_MS = 3 * 86_400_000, GIVE_UP_TRIES = 20;
const tooOld = (p: Leftover, now: Date) => now.getTime() - Date.parse(p.since) >= GIVE_UP_MS;
const idsOf = (l: Leftovers): EventPosts => ({ info: l.info.map((p) => p.id), tracker: l.tracker.map((p) => p.id) });
const count = (l: { info: unknown[]; tracker: unknown[] }) => l.info.length + l.tracker.length;

/** `posts` added to the list; one already there keeps when it was first seen and how often it failed. */
function noteLeftovers(had: Leftovers, posts: EventPosts, now: Date): Leftovers {
  const add = (list: Leftover[], ids: string[]) => [...list, ...[...new Set(ids)].filter((id) => !list.some((p) => p.id === id)).map((id) => ({ id, since: now.toISOString(), tries: 0 }))];
  return { info: add(had.info, posts.info), tracker: add(had.tracker, posts.tracker) };
}

/** Saves the list: the `tried` ids come off it, and the ones `still` to remove go back on. Then says which were given up on: once, since
 *  they are on the list no more. */
async function keepLeftovers(deps: PostDeps, leagueId: string, tried: EventPosts, still: Leftovers, gaveUp: EventPosts): Promise<void> {
  const next = (now: Leftover[], done: string[], again: Leftover[]) => [...now.filter((p) => !done.includes(p.id)), ...again];
  await deps.leftovers(leagueId, (now) => ({ info: next(now.info, tried.info, still.info), tracker: next(now.tracker, tried.tracker, still.tracker) }));
  if (count(gaveUp)) deps.log(`redemptions: gave up on a deleted event's posts, delete by hand: info ${gaveUp.info.join(" ") || "none"}, tracker ${gaveUp.tracker.join(" ") || "none"}`);
}

/** Takes down the posts of deleted events: the ones written down, and `more`. One Discord won't let the bot delete (403), or that has
 *  failed too often or too long, is given up on; one that is already gone (404) counts as down. */
async function takeDownLeftovers(deps: PostDeps, ctx: Ctx, leagueId: string, more: EventPosts = NO_POSTS): Promise<void> {
  // a list that can't be read still leaves the ids in hand to take down
  const had = await deps.leftovers(leagueId).catch((e: Error) => { if (!count(more)) throw e; return NO_LEFTOVERS; });
  const now = deps.now();
  const all = noteLeftovers(had, more, now);
  if (!count(all)) return;
  const still: Leftovers = { info: [], tracker: [] }, gaveUp: EventPosts = { info: [], tracker: [] };
  for (const [kind, channel] of [["info", ctx.cfg.infoChannelId], ["tracker", ctx.cfg.trackerChannelId]] as const) {
    const refused = new Set<string>();
    const left = new Set(await removeMessages(deps, channel, idsOf(all)[kind], (id, status) => { if (status === 403) refused.add(id); }));
    for (const p of all[kind].filter((x) => left.has(x.id))) {
      const tries = p.tries + 1;
      if (refused.has(p.id) || tries >= GIVE_UP_TRIES || tooOld(p, now)) gaveUp[kind].push(p.id);
      else still[kind].push({ ...p, tries });
    }
  }
  await keepLeftovers(deps, leagueId, idsOf(all), still, gaveUp);
  const n = count(still);
  if (n) throw new Error(`${n} post${n === 1 ? " is" : "s are"} still up; tried again later`);
}

/** A league with no redemption channels any more can't have its posts removed: after three days they are left to the admins. */
async function expireLeftovers(deps: PostDeps, leagueId: string): Promise<void> {
  const had = await deps.leftovers(leagueId), now = deps.now();
  const old = idsOf({ info: had.info.filter((p) => tooOld(p, now)), tracker: had.tracker.filter((p) => tooOld(p, now)) });
  if (count(old)) await keepLeftovers(deps, leagueId, old, NO_LEFTOVERS, old);
}

/** After a draft was deleted: its row (and the post ids) are gone, so the caller read them first. They are written down before anything
 *  else, so whatever can't be removed now is tried again by the cron and by /redemptionupdate. */
export async function removeEventPosts(leagueId: string, posts: EventPosts, deps: PostDeps = realPostDeps()): Promise<void> {
  if (!posts.info.length && !posts.tracker.length) return;
  const noted = await deps.leftovers(leagueId, (had) => noteLeftovers(had, posts, deps.now())).then(() => true,
    (e: Error) => { deps.log(`redemptions: couldn't write down a deleted event's posts: ${e.message}`); return false; });
  const problems = await removeLeftoverPosts(leagueId, deps, posts);
  // the last place they're known
  if (!noted && problems?.length) deps.log(`redemptions: delete by hand what is left of these posts: info ${posts.info.join(" ") || "none"}, tracker ${posts.tracker.join(" ") || "none"}`);
}

/** The removal again (the cron). Returns what went wrong; null: no channels. */
export async function removeLeftoverPosts(leagueId: string, deps: PostDeps = realPostDeps(), more?: EventPosts): Promise<string[] | null> {
  const problems = await posting(leagueId, deps, "removing a deleted event's posts", () => inTurn(leagueId, deps, (ctx) => takeDownLeftovers(deps, ctx, leagueId, more)));
  if (problems === null) await expireLeftovers(deps, leagueId).catch((e: Error) => deps.log(`redemptions: ${e.message}`));
  return problems;
}

/** A line in #redemption-log. Returns the message's id. */
async function logLine(deps: PostDeps, ctx: Ctx, content: string): Promise<string> {
  const r = await deps.dc("POST", `/channels/${ctx.cfg.logChannelId}/messages`, { content: splitMessages([content])[0], allowed_mentions: NO_PINGS });
  if (!r.ok || !r.data?.id) throw new Error(`couldn't post (Discord said ${r.status})`);
  return String(r.data.id);
}

/** How far the database's clock and Discord's may differ. */
const CLOCK_SLACK_MS = 60_000;

/** A wheel's line in #redemption-log, posted once. An identical line of the bot's that no pick of the member has saved, no older than the
 *  reward, is taken for it: one that was sent but not saved, or delivered though Discord never said so. Returns the message's id. */
async function wheelLogLine(deps: PostDeps, ctx: Ctx, pick: PostPick, content: string): Promise<string> {
  const text = splitMessages([content])[0];
  const [me, list] = await Promise.all([deps.dc("GET", "/users/@me"), deps.dc("GET", `/channels/${ctx.cfg.logChannelId}/messages?limit=50`)]);
  // a channel the bot may not read (or that is gone) can't be looked in: the post says what is wrong with it
  if (list.status === 403 || list.status === 404) return logLine(deps, ctx, content);
  if (!me.ok || !list.ok || !Array.isArray(list.data)) throw new Error(`couldn't check for the line already there (Discord said ${list.ok ? me.status : list.status})`);
  const saved = await ctx.db.memberLogs(pick.discordUserId), since = Date.parse(pick.redeemedAt) - CLOCK_SLACK_MS;
  const there = (list.data as { id: string; content?: string; timestamp?: string; author?: { id?: string } }[])
    .find((m) => m.author?.id === me.data.id && m.content === text && !saved.has(m.id) && !(Date.parse(m.timestamp ?? "") < since));
  return there?.id ?? logLine(deps, ctx, content);
}

/** After a member picked: a log line and the tracker. */
export async function postPick(leagueId: string, eventId: string, discordId: string, deps: PostDeps = realPostDeps()): Promise<void> {
  await posting(leagueId, deps, "posting a pick", async (ctx, problems) => {
    await step(deps, "#redemption-log", problems, async () => {
      const [event, pick] = await Promise.all([ctx.db.event(eventId), ctx.db.activePick(eventId, discordId)]);
      const option = pick && event?.options.find((o) => o.id === pick.optionId);
      if (!event || !isPublished(event) || !pick || !option || pick.logMessageId) return;
      await ctx.db.savePickLog(pick.id, await logLine(deps, ctx, `🎁 <@${discordId}> picked **${plain(option.label)}** in **${plain(event.title)}**.`));
    });
    await refreshTracker(deps, leagueId, eventId, problems);
  });
}

/** After an admin cancelled a pick. `by`: their Discord id (or site user id). */
export async function postPickCancelled(leagueId: string, redemptionId: string, by: string, deps: PostDeps = realPostDeps()): Promise<void> {
  await posting(leagueId, deps, "posting a cancelled pick", async (ctx, problems) => {
    const pick = await ctx.db.pick(redemptionId);
    if (!pick) return;
    await step(deps, "#redemption-log", problems, async () => {
      const event = await ctx.db.event(pick.eventId);
      if (!event || !isPublished(event)) return;
      const option = event.options.find((o) => o.id === pick.optionId);
      await logLine(deps, ctx, event.kind === "wheel"
        ? `↩️ ${byWhom(by)} cancelled <@${pick.discordUserId}>'s wheel reward **${plain(option?.label ?? "a reward")}** from **${plain(event.title)}**.`
        : `↩️ ${byWhom(by)} cancelled <@${pick.discordUserId}>'s pick of **${plain(option?.label ?? "an option")}** in **${plain(event.title)}**.`);
    });
    await refreshTracker(deps, leagueId, pick.eventId, problems);
  });
}

/** After an admin gave a member a wheel reward (`by`: their Discord id): a log line and the tracker. Returns what didn't go out (null: the
 *  league has no redemption channels). Never throws. */
export async function postWheelReward(leagueId: string, eventId: string, discordId: string, by: string, deps: PostDeps = realPostDeps()): Promise<string[] | null> {
  return posting(leagueId, deps, "posting a wheel reward", async (ctx, problems) => {
    // in the league's turn, with the pick read there: a second run waits, then finds the line saved
    await step(deps, "#redemption-log", problems, () => inTurn(leagueId, deps, async (turn) => {
      const [event, pick] = await Promise.all([turn.db.event(eventId), turn.db.activePick(eventId, discordId)]);
      const option = pick && event?.options.find((o) => o.id === pick.optionId);
      if (!event || !isPublished(event) || !pick || !option || pick.logMessageId) return;
      const roll = option.roll ? ` (roll ${rollText(option.roll)})` : "";
      await turn.db.savePickLog(pick.id, await wheelLogLine(deps, turn, pick, `🎡 ${byWhom(pick.assignedBy ?? by)} gave <@${discordId}> **${plain(option.label)}**${roll} from **${plain(event.title)}**.`));
    }));
    await refreshTracker(deps, leagueId, eventId, problems);
  });
}

/** After a coin flip was recorded: a log line (once) and the tracker. Returns what didn't go out, as postWheelReward. Never throws. */
export async function postWheelFlip(leagueId: string, redemptionId: string, by: string, deps: PostDeps = realPostDeps()): Promise<string[] | null> {
  return posting(leagueId, deps, "posting a coin flip", async (ctx, problems) => {
    const found = await ctx.db.pick(redemptionId);
    if (!found?.flip) return;
    await step(deps, "#redemption-log", problems, () => inTurn(leagueId, deps, async (turn) => {
      const pick = await turn.db.pick(redemptionId); // read in the league's turn, as a reward's is
      if (!pick?.flip) return;
      const event = await turn.db.event(pick.eventId);
      if (!event || !isPublished(event) || pick.flipLogMessageId) return;
      const label = plain(event.options.find((o) => o.id === pick.optionId)?.label ?? "a reward"), who = byWhom(pick.flippedBy ?? by);
      await turn.db.saveFlipLog(pick.id, await wheelLogLine(deps, turn, pick, pick.flip === "doubled"
        ? `🪙 <@${pick.discordUserId}>'s **${label}** from **${plain(event.title)}** was doubled (recorded by ${who}).`
        : `💥 <@${pick.discordUserId}>'s **${label}** from **${plain(event.title)}** was wiped: bust (recorded by ${who}).`));
    }));
    await refreshTracker(deps, leagueId, found.eventId, problems);
  });
}

/** A line in the admins' channel: an applied use never showed up in the synced ratings (the cron). Never throws. */
export async function postVerifyFlag(leagueId: string, n: { discordId: string; requestId: string; note: string }, deps: PostDeps = realPostDeps()): Promise<void> {
  await posting(leagueId, deps, "posting a use that isn't showing in Madden", async (ctx) => {
    if (!ctx.cfg.queueChannelId) return;
    const content = `⚠️ <@${n.discordId}>'s redeemed item (request id \`${n.requestId}\`) was applied but isn't showing in Madden: ${plain(n.note)}\nCheck it was applied to the right player and the league has synced; the site's Redemption queue page lists it under "Applied but not seen in Madden".`;
    const r = await deps.dc("POST", `/channels/${ctx.cfg.queueChannelId}/messages`, { content: splitMessages([content])[0], allowed_mentions: NO_PINGS });
    if (!r.ok) throw new Error(`couldn't post (Discord said ${r.status})`);
  });
}

/** A use as its posts show it, an OTA or a fixed boost with the exact numbers (the plain effect when the earlier uses can't be read). */
async function exactView(deps: PostDeps, ctx: Ctx, leagueId: string, row: QueueRow): Promise<ReturnType<typeof grantViewOf>> {
  const catalog = await deps.catalog?.(leagueId);
  return grantViewOf(row, { catalog, others: await othersFor([row], catalog ?? DEFAULT_REDEMPTION_CATALOG, () => ctx.db.others()) });
}

/** exactView, but a stacked use whose other uses can't be read throws: its post is left as it is, never worded without them. */
function strictView(deps: PostDeps, ctx: Ctx): QueueMsgDeps["view"] {
  return async (l, r) => {
    const catalog = (await deps.catalog?.(l)) ?? DEFAULT_REDEMPTION_CATALOG;
    return grantViewOf(r, { catalog, others: isStacked(r, catalog) ? await ctx.db.others() : undefined });
  };
}

/** The store queue's posting (storeQueue.ts) over redemption_uses, in the redemption channels. */
function queueDeps(deps: PostDeps, ctx: Ctx): QueueMsgDeps {
  return {
    channelId: async (_l, which = "queue") => (which === "completed" ? ctx.cfg.completedChannelId : ctx.cfg.queueChannelId) || null,
    row: async (_l, messageId) => (await ctx.db.use(messageId))?.row ?? null,
    view: (leagueId, row) => exactView(deps, ctx, leagueId, row),
    cancelReady: async () => true,
    post: async (channel, body) => {
      const r = await deps.dc("POST", `/channels/${channel}/messages`, body);
      return { ok: r.ok, status: r.status, id: typeof r.data?.id === "string" ? r.data.id : undefined };
    },
    edit: (channel, id, body) => deps.dc("PATCH", `/channels/${channel}/messages/${id}`, body),
    remove: async (channel, id) => { await deps.dc("DELETE", `/channels/${channel}/messages/${id}`); },
    saveId: (_l, messageId, id, which = "queue") => ctx.db.saveUseId(messageId, which, id),
    log: deps.log,
    ids: GRANT_QUEUE_IDS,
    what: "redemption queue",
    completedName: "#redemption-completed",
    postFlagged: true,
  };
}

/** Posts the use for the admins (or edits its post). Posts don't take turns, so it can be applied or cancelled while its post goes up:
 *  then the post is drawn again. false: it has no post and should have one. */
async function queueUse(deps: PostDeps, ctx: Ctx, leagueId: string, messageId: string): Promise<boolean> {
  const q = queueDeps(deps, ctx);
  const sent = await refreshQueueMessage(leagueId, messageId, q);
  const now = (await ctx.db.use(messageId))?.row;
  if (sent && now?.queueMessageId && now.status !== "pending") await refreshQueueMessage(leagueId, messageId, q);
  return sent || !now || Boolean(now.queueMessageId) || now.status !== "pending";
}

/** "**Item** on **Name** (QB): what was asked; ..." as the log says it. */
function useWords(view: ReturnType<typeof grantViewOf>, todo: boolean): string {
  const players = view.players.map((p) => `**${p.name}** (${p.position})${todo && p.todo ? `: ${p.todo}` : ""}`).join("; ");
  return `**${plain(view.item)}**${players ? ` on ${players}` : ""}`;
}

/** After a member used an item: the admins' queue post, a log line and the tracker. */
export async function postUse(leagueId: string, messageId: string, deps: PostDeps = realPostDeps()): Promise<void> {
  await posting(leagueId, deps, "posting a use", async (ctx, problems) => {
    // never throws; logs its own failures
    await queueUse(deps, ctx, leagueId, messageId);
    const use = await ctx.db.use(messageId);
    if (!use) return;
    await step(deps, "#redemption-log", problems, async () => {
      if (use.logMessageId) return;
      const v = await exactView(deps, ctx, leagueId, use.row);
      const note = v.note ? `\n> ${plain(v.note)}` : "";
      const line = await logLine(deps, ctx, `🧾 <@${v.discordUserId}> used ${useWords(v, true)}${note}`);
      // the use already has a line (two runs at once): one is enough
      if ((await ctx.db.saveUseId(messageId, "log", line)) === "taken") await removeMessages(deps, ctx.cfg.logChannelId, [line]);
    });
    await refreshTracker(deps, leagueId, use.eventId, problems);
  });
}

/** After an admin marked a use applied: the queue post shows it, and #redemption-completed tags the member. */
export async function postUseApplied(leagueId: string, messageId: string, deps: PostDeps = realPostDeps()): Promise<void> {
  await refreshAppliedPosts(leagueId, messageId, deps);
  await redrawOthersOf(leagueId, messageId, deps);
}

/** An applied use's own two posts, drawn again (also after its check against Madden). */
export async function refreshAppliedPosts(leagueId: string, messageId: string, deps: PostDeps = realPostDeps()): Promise<void> {
  await posting(leagueId, deps, "posting an applied use", async (ctx) => {
    const q = queueDeps(deps, ctx);
    await refreshQueueMessage(leagueId, messageId, q);
    await refreshCompletedMessage(leagueId, messageId, q);
  });
}

/** After an admin cancelled a use: the queue post shows it, a log line, and the tracker gives the item back. */
export async function postUseCancelled(leagueId: string, messageId: string, deps: PostDeps = realPostDeps()): Promise<void> {
  await posting(leagueId, deps, "posting a cancelled use", async (ctx, problems) => {
    await refreshQueueMessage(leagueId, messageId, queueDeps(deps, ctx));
    const use = await ctx.db.use(messageId);
    if (!use || use.row.status !== "cancelled") return;
    await step(deps, "#redemption-log", problems, async () => {
      const v = grantViewOf(use.row, { catalog: await deps.catalog?.(leagueId) });
      await logLine(deps, ctx, `↩️ ${byWhom(v.by)} cancelled <@${v.discordUserId}>'s use of ${useWords(v, false)}${v.reason ? `: ${plain(v.reason)}` : ""}. The item is theirs again.`);
    });
    await refreshTracker(deps, leagueId, use.eventId, problems);
  });
  // after the tracker, so it comes first within the route's time
  await redrawOthersOf(leagueId, messageId, deps);
}

/** After a redeemed use was applied or cancelled, or its check moved: the other waiting posts on its players, store and redeemed. Outside posting(), so the store's
 *  are drawn where the redemption channels aren't there or can't be read too. Never throws. */
export async function redrawOthersOf(leagueId: string, messageId: string, deps: PostDeps): Promise<void> {
  try {
    const db = deps.db(leagueId);
    const use = await db.use(messageId);
    if (!use || (use.row.status !== "applied" && use.row.status !== "cancelled" && use.row.status !== "refunded")) return;
    await redrawOtherPosts(use.row, {
      uses: () => db.others(),
      store: (id) => (deps.storePost ?? redrawQueuePost)(leagueId, id),
      grant: (id) => refreshGrantPost(leagueId, id, deps),
      log: deps.log,
      refunds: deps.refundPosts && ((players) => deps.refundPosts!(leagueId, players)),
    });
  } catch (e) {
    try { deps.log(`redemptions: couldn't redraw the other posts after use ${messageId}: ${(e as Error).message}`); } catch { /* logging must not throw either */ }
  }
}

/** An admin unlocked an expired item: a log line, and the tracker shows it as left again. Never throws. */
export async function postUnlock(leagueId: string, u: { eventId: string; event: string; discordId: string; by: string; item: string; left: number }, deps: PostDeps = realPostDeps()): Promise<void> {
  await posting(leagueId, deps, "posting an unlocked item", async (ctx, problems) => {
    await step(deps, "#redemption-log", problems, () => logLine(deps, ctx, `🔓 ${byWhom(u.by)} unlocked <@${u.discordId}>'s **${plain(u.item)}** from **${plain(u.event)}** (${u.left} left). It can be used again.`));
    await refreshTracker(deps, leagueId, u.eventId, problems);
  });
}

/** The event's tracker post on its own (a refunded use gives the item back). Never throws. */
export async function refreshEventTracker(leagueId: string, eventId: string, deps: PostDeps = realPostDeps()): Promise<void> {
  await posting(leagueId, deps, "redrawing the tracker", (_ctx, problems) => refreshTracker(deps, leagueId, eventId, problems));
}

/** Draws one redeemed use's post for the admins again (after another use on the player, or his ratings, changed). False: it couldn't be
 *  drawn (true where there are no redemption channels: there is no post). `strict`: nor when the uses its numbers depend on can't be read
 *  (otherwise it shows the plain effect). Never throws. */
export async function refreshGrantPost(leagueId: string, messageId: string, deps: PostDeps = realPostDeps(), o: { strict?: boolean } = {}): Promise<boolean> {
  let drawn = true;
  const problems = await posting(leagueId, deps, "redrawing another use's post", async (ctx) => {
    drawn = await redrawQueuePost(leagueId, messageId, { ...queueDeps(deps, ctx), ...(o.strict ? { view: strictView(deps, ctx) } : {}) });
  });
  return problems === null || (!problems.length && drawn);
}

// ---------- redrawing the posts of uses already made ----------

export type RedrawResult = {
  /** Posts changed, already saying what they should, and deleted by hand. */
  edited: number; same: number; gone: number;
  /** Still to do, for another run: not reached (out of time, or a channel stopped), and ones that failed. */
  left: number; failed: number;
  /** Discord's limit on edits of older messages stopped a channel. */
  limited: boolean;
  /** Why a channel was stopped, one line each. */
  stops: string[];
  /** Something couldn't be read, so there may be posts it never looked at. */
  incomplete: boolean;
  problems: string[];
};

/** Discord's "too many edits to messages older than an hour", "unknown channel" and "unknown message". */
const OLD_EDIT_LIMIT = 30046, UNKNOWN_CHANNEL = 10003, UNKNOWN_MESSAGE = 10008;
/** A post as Discord holds it says what `body` would. */
function sameAsPosted(had: Record<string, unknown>, body: { content: string; components: unknown[] }): boolean {
  const ids = (rows: unknown) => (Array.isArray(rows) ? rows as { components?: { custom_id?: string }[] }[] : []).flatMap((r) => (r.components ?? []).map((c) => c.custom_id)).join();
  return had.content === body.content && ids(had.components) === ids(body.components);
}

/** What became of one post. */
type Drawn = "edited" | "same" | "gone" | "left" | "failed";

/**
 * /redemptionupdate redraw: edits the admins' post and the completed post of every use of the live events (`eventId`: of that one), so they say
 * what the posts would say today. It only edits: nothing is posted, and log lines are left alone. A post that already says it is skipped, so
 * running it again carries on where it stopped. Nothing further is started after `deadline`. null: no channels. Never throws.
 */
export async function redrawUsePosts(leagueId: string, o: { eventId?: string; deadline: number }, deps: PostDeps = realPostDeps()): Promise<RedrawResult | null> {
  const out: Omit<RedrawResult, "incomplete" | "problems"> = { edited: 0, same: 0, gone: 0, left: 0, failed: 0, limited: false, stops: [] };
  const pause = deps.pause ?? sleep;
  const problems = await posting(leagueId, deps, "redrawing the posts", async (ctx, found) => {
    const events = (await ctx.db.events()).filter((e) => isPublished(e) && (!o.eventId || e.id === o.eventId)).reverse();
    /** Channels nothing more is tried in this run. */
    const stopped = new Set<string>();
    const stop = (channel: string, why?: string) => {
      if (!stopped.has(channel) && why) out.stops.push(why);
      stopped.add(channel);
    };
    /** A call Discord refused. */
    const refused = (channel: string, r: Reply): Drawn => {
      if (r.status === 429 || r.data?.code === OLD_EDIT_LIMIT) { out.limited = true; stop(channel); return "left"; }
      if (r.status === 403) { stop(channel, `The bot can't read <#${channel}> history (it needs Read Message History there), so its posts weren't redrawn.`); return "left"; }
      if (r.data?.code === UNKNOWN_CHANNEL) { stop(channel, `<#${channel}> is gone, so its posts weren't redrawn: run /redemptionchannels.`); return "left"; }
      return r.data?.code === UNKNOWN_MESSAGE ? "gone" : "failed";
    };
    /** Draws one post from the use as it stands, editing it only when it says something else. */
    const drawPost = async (draw: typeof refreshQueueMessage, messageId: string): Promise<Drawn> => {
      let did: Drawn = "failed";
      const q: QueueMsgDeps = {
        ...queueDeps(deps, ctx),
        view: strictView(deps, ctx),
        post: async () => ({ ok: false, status: 0 }),
        edit: async (channel, post, body) => {
          const path = `/channels/${channel}/messages/${post}`;
          await pause(200);
          const had = await deps.dc("GET", path);
          if (!had.ok) { did = refused(channel, had); return had; }
          if (sameAsPosted(had.data, body)) { did = "same"; return had; }
          await pause(1000);
          const r = await deps.dc("PATCH", path, body);
          did = r.ok ? "edited" : refused(channel, r);
          return r;
        },
      };
      await draw(leagueId, messageId, q);
      return did;
    };
    /** One post, drawn again while the use changes under the edit (as queueUse does). */
    const settle = async (draw: typeof refreshQueueMessage, messageId: string): Promise<Drawn> => {
      let patched = false;
      for (let tries = 0; ; tries++) {
        const was = (await ctx.db.use(messageId))?.row;
        const did = await drawPost(draw, messageId);
        patched ||= did === "edited";
        const now = did === "edited" ? (await ctx.db.use(messageId))?.row : undefined;
        if (!was || !now || tries >= 2 || (now.status === was.status && now.needsReview === was.needsReview)) return did === "same" && patched ? "edited" : did;
      }
    };
    for (const e of events) {
      await step(deps, `redrawing ${plain(e.title)}`, found, async () => {
        for (const messageId of await ctx.db.posted(e.id)) {
          const before = found.length;
          await step(deps, `redrawing use ${messageId}`, found, async () => {
            const row = (await ctx.db.use(messageId))?.row;
            if (!row) return;
            const posts = [
              { id: row.queueMessageId, channel: ctx.cfg.queueChannelId, draw: refreshQueueMessage },
              { id: row.status === "applied" ? row.completedMessageId : null, channel: ctx.cfg.completedChannelId, draw: refreshCompletedMessage },
            ];
            for (const { id, channel, draw } of posts) {
              if (!id || !channel) continue;
              if (stopped.has(channel) || deps.now().getTime() >= o.deadline) { out.left++; continue; }
              out[await settle(draw, messageId)]++;
            }
          });
          if (found.length > before) out.failed++;
        }
      });
    }
  });
  if (problems === null) return null;
  return { ...out, incomplete: problems.length > 0, problems };
}
