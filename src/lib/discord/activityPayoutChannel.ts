// #activity-payouts (Nick, 2026-12-22): a bot-only channel in the Activity category, readable by everyone, that shows the season's
// payout table as a picture. Only for a league that uses Tickets (tickets.ts usesTickets) and has switched it on in Admin → Activity (off by default):
// otherwise nothing is made, posted or paid from here. Switching it off deletes the channel. Until the season can be paid it says "Projected" and has no button. After the Super Bowl, with the counts
// final, it has an admin-only "Pay all unpaid" button that goes through the site's pay path (lib/activityPayouts) and each user's status.
// Where the league has the No Miss streak bonus on, the table has a column for it and the payout includes it. A bonus that can't be
// told yet shows "Pending" and is left out, the rest being paid as usual; it's topped up per user from the site, never by Pay all.
// Only users who run a team right now are paid: the rest show "Not on a team now" (left, or renamed: the site's tab can mark them), or
// "Left the league" when an admin marked them so, and don't hold a finished season's post open.
//  - Redrawn (edited in place) after every activity update: each sync and advance, /activitychannels, /set, site activity fixes, and
//    after the button. This also makes the channel in leagues that ran /activitychannels before it existed.
//  - When the league year moves on, the new season's post waits for its first counted game. Then it replaces the finished season's post
//    if everyone there is paid in full; otherwise that one stays (with its button) and the new one goes below it. While someone on it
//    is owed, it's posted again if it goes missing. Once everyone is paid it's left alone.
//  - A redraw has a time limit and never waits for another one: it's skipped and done at the next update. Before posting a new table it
//    looks for one already in the channel, so a post Discord took but never answered isn't doubled.
// State: leagues.settings.activityPayoutPost, its own key so an activity run's save can't overwrite it (settings are public: ids only).
// Everything here is apart from activity tracking: a failure costs this channel only.
import { createHash } from "node:crypto";
import { depsForAdmin, NO_TICKETS, postPayouts, seasonView, type PayoutDeps, type PayoutView } from "@/lib/activityPayouts/api";
import { PAYMENT_BUSY } from "@/lib/activityPayouts/paidOn";
import { inPayAll, oneAtATime, postingOn, remaining, type PayoutRow } from "@/lib/activityPayouts/rules";
import { updateLeagueSettings } from "@/lib/leagueSettings";
import { getLeagueData } from "@/lib/league/load";
import type { Team } from "@/lib/league/types";
import { usesTickets } from "@/lib/tickets";
import { isLeagueAdmin, notAdmin, type AdminCheckable } from "./admin";
import type { FileUpload } from "./api";
import { renderPayouts, type PayoutPicture } from "./activityPayoutImage";
import { discordOf, leagueBySlug, type LinkedLeague } from "./links";
import { LOCK_UNCHECKED, LOCK_UNREAD, namedLock } from "./lock";
import { drawPng } from "./pictures";
import { dc, dcWithFiles, sleep, withMaxWait } from "./rest";
import { botOnly, botUserId, makeChannel } from "./tradeChannels";

export const PAYOUT_CHANNEL = "activity-payouts";
const TOPIC = "Season activity payouts per user. Projected until the season is over; redrawn after each sync.";
export const PAY_ALL_PREFIX = "actpay|";
export const ONLY_ADMINS = "Only admins can pay.";
export const POSTING_OFF = "Posting payouts in Discord is turned off for this league. Admins can still pay from Admin → Activity on the site.";
export const FIGURES_CHANGED = "The figures changed; the table was refreshed, check it and press again";

/** messageId "": this season should have a post and has none (it's posted at the next redraw). */
export type PayoutPost = { season: number; messageId: string };
export type PayoutChannel = { channelId: string; posts: PayoutPost[] };
export const readPayoutChannel = (lg: Pick<LinkedLeague, "settings">) => (lg.settings?.activityPayoutPost as PayoutChannel | undefined) || null;

type Reply = { ok: boolean; status: number; data: Record<string, unknown> };
export type ChannelDeps = {
  league(slug: string): Promise<LinkedLeague | null>;
  view(slug: string, leagueId: string, season: number | null): Promise<PayoutView>;
  teams(slug: string): Promise<Team[]>;
  draw(picture: PayoutPicture, teams: Team[]): Promise<FileUpload | undefined>;
  dc(method: string, path: string, body?: unknown, files?: FileUpload[]): Promise<Reply>;
  /** Makes a channel only the bot posts in; `repair` sets that again on one that's there. */
  create(guildId: string, body: Record<string, unknown>): Promise<Reply>;
  repair(guildId: string, channelId: string, body: Record<string, unknown>): Promise<void>;
  save(leagueId: string, state: PayoutChannel | null): Promise<void>;
  /** One redraw or removal at a time: `busy` while another holds it, `unread` when that couldn't be checked. */
  lock<T>(leagueId: string, busy: T, fn: () => Promise<T>, unread: T): Promise<T>;
  /** The bot's own user id, to tell its posts apart; null when Discord won't say. */
  botId(): Promise<string | null>;
  /** Whether the league uses Tickets. */
  usesTickets(slug: string): Promise<boolean>;
  wait(ms: number): Promise<unknown>;
};

export const realChannelDeps: ChannelDeps = {
  league: leagueBySlug,
  view: (slug, leagueId, season) => seasonView(slug, leagueId, season),
  teams: async (slug) => (await getLeagueData(slug))?.teams ?? [],
  draw: (picture, teams) => drawPng(() => renderPayouts(picture, teams), "activity-payouts.png"),
  // a long rate limit is left for the next redraw rather than holding the sync's call
  dc: (method, path, body, files) => withMaxWait(10_000, () => (files?.length ? dcWithFiles(method, path, body as object, files, null) : dc(method, path, body))),
  create: (guildId, body) => withMaxWait(10_000, async () => makeChannel(guildId, body, await botOnly(guildId))),
  repair: (guildId, channelId, body) => withMaxWait(10_000, async () => { await dc("PATCH", `/channels/${channelId}`, { ...body, permission_overwrites: await botOnly(guildId) }); }),
  save: async (leagueId, state) => {
    const r = await updateLeagueSettings(leagueId, (s) => { if (state) s.activityPayoutPost = state; else delete s.activityPayoutPost; return s; });
    if (!r.ok) throw new Error(r.error || "Couldn't save the payout post.");
  },
  lock: namedLock("activityPayoutPost"),
  botId: () => withMaxWait(10_000, botUserId),
  usesTickets: (slug) => usesTickets(slug),
  wait: sleep,
};

// ---------- the post ----------

const n0 = (x: number) => Math.round(x).toLocaleString("en-US");

/** A user's status on the post; "" while the season is only projected. No admin's name: the channel is public. */
export function statusLabel(r: PayoutRow): string {
  switch (r.status) {
    case "paid": return `${r.byHand ? "Paid by hand" : "Paid"}${r.paid !== r.payout ? ` ${n0(r.paid)}` : ""}${notSent(r) ? (r.markedLeft ? " · left the league" : " · not on a team") : r.difference > 0 ? ` · ${n0(r.difference)} owed` : ""}`;
    case "final": return "";
    case "left": return r.markedLeft ? "Left the league" : "Not on a team now";
    case "unpaid": case "failed": return "Unpaid";
    case "unlinked": return "Not linked";
    case "paying": return "Waiting (check UnbelievaBoat)";
    case "nothing": return "Nothing to pay";
    default: return "";
  }
}

/** A user on no team now or marked as left, with money on their row that would otherwise be sent. */
const notSent = (r: PayoutRow) => r.status === "left" || (r.status === "paid" && r.left && (r.difference > 0 || r.topUp > 0));

/** The picture's streak column. */
const streakLabel = (r: PayoutRow) => (r.topUp && !r.left ? `+${n0(r.topUp)} not sent` : r.bonus ? `${r.streak != null && r.streak >= 2 ? `${r.streak}${r.streak >= 4 ? "+" : ""} in a row · ` : ""}+${n0(r.bonus)}` : r.bonusPending ? "Pending" : "—");

/** Nobody on a finished season's table can still be paid, a paid user whose season turned out to be worth more included, or who
 *  has a streak bonus still to be sent. Never while the free misses can't be worked out: the figures may be off. */
const settled = (v: PayoutView) => !v.freeNote && (v.final || v.payable && v.rows.every((r) => (r.status === "paid" && r.difference <= 0 && !(r.topUp > 0 && !r.left)) || r.status === "nothing" || notSent(r)));

/** A short fingerprint of the figures a table shows: each user's payout, who's left out as on no team, and the two amounts. It goes in the
 *  button's id, so someone who is back since the table was drawn isn't paid by a press that didn't show them. */
const figures = (v: PayoutView) => createHash("sha256")
  .update(JSON.stringify([v.rates.base, v.rates.perMiss, v.rows.map((r) => `${r.key || r.name}:${r.payout}${notSent(r) ? ":left" : ""}`).sort()])).digest("hex").slice(0, 12);

export type PostModel = { picture: PayoutPicture; content: string; components: unknown[] };

export function postModel(v: PayoutView, o: { slug: string; leagueName: string }): PostModel {
  const rates = `${n0(v.rates.base)} − ${n0(v.rates.perMiss)} per miss`;
  const label = `${v.season} activity payouts${v.final ? " · No payout" : v.payable ? "" : " · Projected"}`;
  const { streak } = v;
  const bonuses = streak.on ? `No Miss streak bonus: 2 in a row ${n0(streak.two)} · 3 in a row ${n0(streak.three)} · 4+ ${n0(streak.four)} (highest only)` : "";
  const rows = [...v.rows].sort((a, b) => remaining(a).misses - remaining(b).misses || a.name.localeCompare(b.name))
    .map((r) => ({ name: r.name, teams: r.teams, misses: remaining(r).misses, ...(remaining(r).used ? { used: true } : {}), payout: r.payout, status: statusLabel(r), ...(streak.on ? { streak: streakLabel(r) } : {}) }));
  if (v.final) {
    return { picture: { title: label, subtitle: `${o.leagueName} · final season`, rows, total: 0, noPayout: true }, content: [`**${label}**`, v.why, v.freeNote].filter(Boolean).join("\n"), components: [] };
  }
  const total = v.rows.reduce((s, r) => s + r.payout, 0);
  const paid = v.rows.reduce((s, r) => s + r.paid, 0);
  const owed = v.rows.reduce((s, r) => s + (r.status === "unpaid" || r.status === "failed" || r.status === "unlinked" ? r.payout : notSent(r) ? 0 : Math.max(0, r.difference) + r.topUp), 0);
  const content = [
    `**${label}**`,
    `${rates}. Total: ${n0(total)} Tickets.`,
    bonuses ? `${bonuses}.` : "",
    v.freeNote,
    v.rows.some((r) => r.bonusPending) ? "Pending: that bonus can't be worked out yet. The rest of the payout isn't held." : "",
    v.payable ? `Paid ${n0(paid)} · still unpaid ${n0(owed)}.` : v.why,
    v.payable && v.blocked ? "Tickets can't be sent from here right now." : "",
  ].filter(Boolean).join("\n");
  const button = v.payable && v.rows.some(inPayAll);
  return {
    picture: { title: label, subtitle: `${o.leagueName} · ${rates}${streak.on ? " + No Miss streak bonus" : ""}`, rows, total },
    content,
    components: button ? [{ type: 1, components: [{ type: 2, style: 3, label: "Pay all unpaid", custom_id: `${PAY_ALL_PREFIX}${v.season}|${o.slug}|${figures(v)}` }] }] : [],
  };
}

// ---------- drawing it ----------

export type RedrawResult = { channelId?: string; problem?: string };
/** The most a redraw takes, and the little longer it may need to let its lock go. */
export const PAYOUT_STEP_MS = 20_000;
const RELEASE_MS = 3_000;
const BUSY: RedrawResult = { problem: "It's already being redrawn; it updates again at the next sync." };
const LATE: RedrawResult = { problem: "Ran out of time; it's redrawn at the next update." };
const UNCHECKED: RedrawResult = { problem: LOCK_UNCHECKED };
/** removePayoutChannel's answer for a lock that couldn't be checked: never taken for one that's held. */
const UNREAD = Symbol("unread");

/** `deps` that start nothing once the time is up, so work left behind can't post or save after its lock is gone. */
function untilLate(deps: ChannelDeps, over: () => boolean): ChannelDeps {
  const stop = <A extends unknown[], R>(f: (...a: A) => Promise<R>) => (...a: A): Promise<R> => (over() ? Promise.reject(new Error("out of time")) : f(...a));
  return {
    ...deps, league: stop(deps.league), view: stop(deps.view), teams: stop(deps.teams), draw: stop(deps.draw), botId: stop(deps.botId), usesTickets: stop(deps.usesTickets),
    dc: stop(deps.dc), create: stop(deps.create), repair: stop(deps.repair), save: stop(deps.save),
  };
}

/**
 * Makes the channel if it's missing and brings its posts up to date, within `ms`. Never throws; `problem` says why it couldn't.
 * Another redraw already running isn't waited for.
 */
export async function redrawPayoutPost(slug: string, o: { repair?: boolean; ms?: number } = {}, deps: ChannelDeps = realChannelDeps): Promise<RedrawResult> {
  const ms = o.ms ?? PAYOUT_STEP_MS;
  let over = false;
  const timers: ReturnType<typeof setTimeout>[] = [];
  const limit = new Promise<RedrawResult>((resolve) => { timers.push(setTimeout(() => { over = true; resolve(LATE); }, ms)); });
  // for what `limit` can't cut short: reading the league or claiming the lock
  const last = new Promise<RedrawResult>((resolve) => { timers.push(setTimeout(() => resolve(LATE), ms + RELEASE_MS)); });
  const bounded = untilLate(deps, () => over);
  const run = async () => {
    const lg = await bounded.league(slug);
    // off: not even the lock is written
    if (!lg?.settings?.activity || !postingOn(lg.settings)) return {};
    // the limit is inside the lock, so the lock is let go when it's reached
    return deps.lock(lg.id, BUSY, () => (over ? Promise.resolve(LATE) : Promise.race([redraw(slug, Boolean(o.repair), bounded), limit])), UNCHECKED);
  };
  try {
    const r = await Promise.race([run(), last]);
    if (r.problem) console.error("activity payouts post", slug, r.problem);
    return r;
  } catch (e) {
    console.error("activity payouts post", slug, (e as Error).message);
    return { problem: over ? LATE.problem : (e as Error).message };
  } finally {
    timers.forEach(clearTimeout);
  }
}

/** The season a post in the channel is for, from its first line. */
const postSeason = (content: string) => Number(/^\*\*(\d{4}) activity payouts/.exec(content)?.[1] ?? NaN);

/** The bot's post for a season already in the channel. null: there's none. undefined: it couldn't be checked. */
async function findPost(deps: ChannelDeps, channelId: string, season: number): Promise<string | null | undefined> {
  const [me, r] = await Promise.all([deps.botId(), deps.dc("GET", `/channels/${channelId}/messages?limit=50`)]);
  if (!me || !r.ok || !Array.isArray(r.data)) return undefined;
  const posts = r.data as unknown as { id: string; content?: string; author?: { id: string } }[];
  return posts.find((m) => m.author?.id === me && postSeason(m.content || "") === season)?.id ?? null;
}

async function redraw(slug: string, repair: boolean, deps: ChannelDeps): Promise<RedrawResult> {
  const lg = await deps.league(slug);
  const categoryId = (lg?.settings?.activity as { categoryId?: string } | undefined)?.categoryId;
  const guildId = lg ? discordOf(lg)?.guildId : null;
  // read again under the lock: the switch may have just been turned off
  if (!lg || !categoryId || !guildId || !postingOn(lg.settings) || !(await deps.usesTickets(slug))) return {};
  const cur = await deps.view(slug, lg.id, null);
  if (!cur.setup) return cur.blocked ? { problem: cur.blocked } : {};

  const list = await deps.dc("GET", `/guilds/${guildId}/channels`);
  if (!list.ok) return { problem: `Discord said ${list.status} listing the server's channels.` };
  const chans = (Array.isArray(list.data) ? list.data : []) as unknown as { id: string; name: string; type: number; parent_id?: string }[];
  if (!chans.some((c) => c.id === categoryId)) return { problem: "The Activity category isn't there (run /activitychannels)." };
  const old = readPayoutChannel(lg);
  const body = { name: PAYOUT_CHANNEL, type: 0, parent_id: categoryId, topic: TOPIC };
  let channelId = (old && chans.find((c) => c.id === old.channelId)?.id) || chans.find((c) => c.type === 0 && c.parent_id === categoryId && c.name === PAYOUT_CHANNEL)?.id;
  if (channelId && repair) await deps.repair(guildId, channelId, { parent_id: categoryId, topic: TOPIC });
  if (!channelId) {
    const r = await deps.create(guildId, body);
    if (!r.ok) return { problem: r.status === 403 ? `The bot couldn't make #${PAYOUT_CHANNEL}: it needs Manage Channels.` : `Discord said ${r.status} making #${PAYOUT_CHANNEL}.` };
    channelId = String(r.data.id);
  }

  // in another channel the old messages are gone, but which seasons still need a post isn't
  const sameChannel = old?.channelId === channelId;
  const state: PayoutChannel = { channelId, posts: (old?.posts ?? []).map((p) => ({ season: p.season, messageId: sameChannel ? p.messageId : "" })) };
  const problems: string[] = [];
  const teams = await deps.teams(slug).catch(() => [] as Team[]);
  /** Draws a table into `messageId`, or with none into the season's post if the channel has one, else a new message.
   *  "gone": `messageId` isn't there any more. */
  const put = async (v: PayoutView, messageId: string | null): Promise<{ id: string } | "gone" | "failed"> => {
    // a finished season whose records can't be read keeps the post it has: "unknown" would wipe the statuses and the button
    if (v.payable && v.rows.some((r) => r.status === "unknown")) { problems.push("couldn't read the payout records"); return "failed"; }
    // the same when who runs the teams can't be read: everyone who left would go back to "Unpaid"
    if (v.payable && !v.current) { problems.push("couldn't read who runs each team"); return "failed"; }
    const m = postModel(v, { slug, leagueName: lg.name });
    const file = await deps.draw(m.picture, teams);
    if (!file) { problems.push("couldn't draw the table"); return "failed"; }
    const id = messageId || (await findPost(deps, channelId, v.season));
    if (id === undefined) { problems.push("couldn't check the channel's posts"); return "failed"; }
    const r = await deps.dc(id ? "PATCH" : "POST", `/channels/${channelId}/messages${id ? `/${id}` : ""}`,
      { content: m.content, components: m.components, allowed_mentions: { parse: [] } }, [file]);
    if (r.ok) return { id: id ?? String(r.data.id) };
    if (messageId && r.status === 404) return "gone";
    problems.push(`Discord said ${r.status || "nothing"} ${id ? "editing" : "posting"} the table`);
    return "failed";
  };
  /** Edits the season's message, posting it again if it isn't there. */
  const update = async (v: PayoutView, messageId: string | null) => {
    const res = await put(v, messageId);
    return res === "gone" ? put(v, null) : res;
  };

  try {
    state.posts = state.posts.filter((p) => p.season <= cur.season).sort((a, b) => a.season - b.season);
    const drop = (p: PayoutPost) => { state.posts = state.posts.filter((x) => x !== p); };
    const current = state.posts.find((p) => p.season === cur.season);
    const older = state.posts.filter((p) => p.season < cur.season);
    const opening = !current && (!older.length || cur.rows.length > 0);
    // The current season is drawn first, so earlier posts can't use up its time. Only the newest earlier one is looked at before
    // it: a finished, paid-up one is what a new season's post takes over.
    const newest = opening ? older[older.length - 1] : undefined;
    const newestView = newest ? await deps.view(slug, lg.id, newest.season) : null;
    const reuse = newest && newestView!.setup && (newestView!.season !== newest.season || settled(newestView!)) ? newest : null;
    if (current) {
      const made = await update(cur, current.messageId || null);
      if (typeof made === "object") current.messageId = made.id;
    } else if (opening) {
      const made = await update(cur, reuse?.messageId || null);
      if (reuse) drop(reuse);
      // listed even if it failed, so it's tried again; a replaced message is kept under the new season to be edited then
      state.posts.push({ season: cur.season, messageId: typeof made === "object" ? made.id : (reuse?.messageId ?? "") });
    }
    // on record before the earlier posts take any time; a failure here is met again by the save at the end
    if (older.length) await deps.save(lg.id, structuredClone(state)).catch(() => {});
    for (const p of older) {
      if (p === reuse) continue;
      const v = p === newest ? newestView! : await deps.view(slug, lg.id, p.season);
      // no league data: nothing is known about that season, so its post is neither replaced nor dropped
      if (!v.setup) { problems.push("couldn't read the league's data"); continue; }
      const there = v.season === p.season; // false: nothing was counted that season
      const done = !there || settled(v);
      // kept while someone on it is owed, or while there's no newer post
      const keep = !done || !(current || opening);
      if (!there) { if (!keep) drop(p); continue; }
      let res = p.messageId ? await put(v, p.messageId) : "gone";
      if (res === "gone") {
        if (!keep) { drop(p); continue; }
        p.messageId = "";
        res = await put(v, null);
      }
      if (typeof res === "object") p.messageId = res.id;
      // once a newer post is below it, a paid-up one stays as it is
      if (!keep && res !== "failed") drop(p);
    }
  } finally {
    await deps.save(lg.id, state);
  }
  return { channelId, ...(problems.length ? { problem: [...new Set(problems)].join("; ") } : {}) };
}

/** Deletes the channel and forgets its posts: the switch turned off, or /activitychannels Remove. */
export async function removePayoutChannel(slug: string, deps: ChannelDeps = realChannelDeps): Promise<{ problem?: string }> {
  const lg = await deps.league(slug);
  /** Nothing was deleted, and the caller must not take it for removed. With no channel known (none saved, or the league
   *  unread) it doesn't say there is one to delete. */
  const kept = (why: string) => ({ problem: lg && readPayoutChannel(lg)
    ? `${why}, so #${PAYOUT_CHANNEL} wasn't deleted: delete it by hand.`
    : `${why}, so #${PAYOUT_CHANNEL} wasn't checked. If that channel is there, delete it by hand.` });
  if (!lg) return kept("Couldn't read the league");
  const remove = async (): Promise<{ problem?: string }> => {
    const now = await deps.league(slug);
    if (!now) return kept("Couldn't read the league");
    const st = readPayoutChannel(now);
    if (!st) return {};
    const r = await deps.dc("DELETE", `/channels/${st.channelId}`).catch(() => ({ ok: false, status: 0 }));
    await deps.save(lg.id, null);
    return r.ok || r.status === 404 ? {} : { problem: `The bot couldn't delete #${PAYOUT_CHANNEL} (Discord said ${r.status || "nothing"}): delete it by hand.` };
  };
  // a redraw that's running could make the channel again, so it finishes first (it takes PAYOUT_STEP_MS and RELEASE_MS at most)
  let unread = false;
  for (let attempt = 0; attempt < 9; attempt++) {
    if (attempt) await deps.wait(3000);
    const done = await deps.lock<{ problem?: string } | null | typeof UNREAD>(lg.id, null, remove, UNREAD);
    if (done === UNREAD) unread = true;
    else if (done) return done;
  }
  // a redraw could be running: once the lock couldn't be checked, nothing is deleted without it
  if (unread) return kept("Couldn't check the lock");
  return remove(); // the lock was never let go: a run that was cut off
}

// ---------- the button ----------

export type PayAllEnv = {
  isAdmin(i: AdminCheckable): Promise<boolean>;
  league(slug: string): Promise<LinkedLeague | null>;
  usesTickets(slug: string): Promise<boolean>;
  pay(leagueId: string, discordUserId: string, by: string): PayoutDeps;
  /** The clock (tests). */
  now?(): number;
};
/** Left of the interaction's 10 minutes, the rest is for the reply and the post's redraw (as bonusNews.ts TAP_MS). */
const TAP_MS = 8 * 60_000;
export const realPayAllEnv = (): PayAllEnv => ({ isAdmin: isLeagueAdmin, league: leagueBySlug, usesTickets: (slug) => usesTickets(slug), pay: depsForAdmin });

export type PayAllTap = AdminCheckable & { data?: { custom_id?: string }; member?: { user?: { id: string; username: string; global_name?: string | null } } };

/**
 * "Pay all unpaid": the site's Pay all, and any difference still owed to someone already paid (not one from a free miss used on an
 * old miss: spendDue), one user at a time through the same
 * claim, so nobody is paid twice however it's pressed. Nothing is paid if the figures aren't the ones on the post any more.
 * The custom_id is "actpay|<season>|<slug>|<figures>". Returns the private reply, and `slug` when the post should be redrawn.
 * Never throws.
 */
export async function payAllTap(i: PayAllTap, env: PayAllEnv = realPayAllEnv()): Promise<{ reply: string; slug?: string }> {
  const [, seasonText, slug, shown] = String(i.data?.custom_id || "").split("|");
  const season = Number(seasonText);
  let tried = false;
  const now = env.now ?? Date.now;
  const started = now();
  try {
    const user = i.member?.user;
    if (!user || !i.guild_id || !(await env.isAdmin(i))) return { reply: notAdmin(i, ONLY_ADMINS) };
    const lg = slug && Number.isInteger(season) ? await env.league(slug) : null;
    // the admin role checked is this server's, so the league has to be this server's too
    if (!lg || discordOf(lg)?.guildId !== i.guild_id) return { reply: "That button isn't valid any more." };
    if (!postingOn(lg.settings)) return { reply: POSTING_OFF };
    if (!(await env.usesTickets(slug))) return { reply: NO_TICKETS };
    const deps = env.pay(lg.id, user.id, user.global_name || user.username || "Admin");
    const before = await seasonView(slug, lg.id, season, deps);
    if (!before.setup && before.blocked) return { reply: before.blocked, slug };
    if (before.season !== season) return { reply: "There's no activity for that season.", slug };
    if (!before.payable) return { reply: before.why, slug };
    if (before.blocked) return { reply: before.blocked, slug };
    if (figures(before) !== shown) return { reply: FIGURES_CHANGED, slug };
    const due = before.rows.filter(inPayAll);

    let paid = 0, sent = 0, skipped = 0;
    // the ones the lock kept waiting, by why
    const waiting = new Map<string, number>();
    let stopped = "", outOfTime = false;
    tried = true;
    const left = await oneAtATime(due, async (r) => {
      if (now() - started > TAP_MS) { outOfTime = true; return {}; }
      const kind = r.canPay ? "pay" : "difference", amount = r.canPay ? r.payout : r.difference;
      const a = (await postPayouts(slug, { op: "pay", season, key: r.key, kind, expect: amount }, deps)).body as { result?: string; error?: string };
      if (a.result === "paid") { paid++; sent += amount; }
      else if (a.error === PAYMENT_BUSY || a.error === LOCK_UNREAD) waiting.set(a.error, (waiting.get(a.error) ?? 0) + 1);
      else if (a.result === "skipped" || a.result === "taken") skipped++;
      else if (a.result !== "failed") stopped = a.error || "No clear answer.";
      return a;
    });
    // what the table says now; without it, the counts from this run still go out
    const after = await seasonView(slug, lg.id, season, deps).catch(() => null);
    const count = (status: PayoutRow["status"]) => after?.rows.filter((r) => r.status === status).length;
    const rest = after ? ` · failed ${count("failed")} · waiting ${count("paying")} (check UnbelievaBoat) · not linked ${count("unlinked")}` : "";
    const gone = after?.rows.filter(notSent).length;
    const pending = after?.rows.filter((r) => r.bonusPending && !notSent(r)).length;
    const held = (after ?? before).rows.filter((r) => r.heldBack).length;
    return {
      slug,
      reply: [
        `**${season} payouts**: paid ${paid} (${n0(sent)} Tickets)${rest}${gone ? ` · left or not on a team ${gone} (not paid)` : ""}${pending ? ` · streak bonus pending ${pending} (not included: see Admin → Activity)` : ""}.`,
        skipped ? `Skipped ${skipped}: already paid or being paid, the figure changed, or they're no longer counted as in the league.` : "",
        ...[...waiting].map(([why, n]) => `Not paid ${n}: ${why}`),
        stopped ? `${stopped}${left ? ` Stopped there: ${left} not tried.` : ""}` : "",
        // oneAtATime's count leaves out the one it stopped on
        outOfTime ? `Out of time: ${left + 1} not tried. Tap Pay all unpaid again for the rest.` : "",
        held ? `${held} held back: check ${held === 1 ? "it" : "them"} in the payouts tab.` : "",
        !due.length && !held ? "Nobody was left to pay." : "",
      ].filter(Boolean).join("\n"),
    };
  } catch (e) {
    console.error("activity payouts: the Pay all button failed", e);
    return { reply: `Something went wrong.${tried ? " Some payments may have gone through: check Admin → Activity on the site before pressing again." : " Try again shortly."}`, slug };
  }
}
