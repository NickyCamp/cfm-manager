// #activity-payouts (Nick, 2026-12-22): a bot-only channel in the Activity category, readable by everyone, that shows the season's
// payout table as a picture. Until the season can be paid it says "Projected" and has no button. After the Super Bowl, with the counts
// final, it has an admin-only "Pay all unpaid" button that goes through the site's pay path (lib/activityPayouts) and each user's status.
//  - Redrawn (edited in place) after every activity update: each sync and advance, /activitychannels, /set, site activity fixes, and
//    after the button. This also makes the channel in leagues that ran /activitychannels before it existed.
//  - When the league year moves on, the new season's post waits for its first counted game. Then it replaces the finished season's post
//    if everyone there is paid; otherwise that one stays (with its button) and the new one goes below it. A kept post is left alone
//    once everyone on it is paid.
// State: leagues.settings.activityPayoutPost, its own key so an activity run's save can't overwrite it (settings are public: ids only).
// Everything here is apart from activity tracking: a failure costs this channel only.
import { depsForAdmin, postPayouts, seasonView, type PayoutDeps, type PayoutView } from "@/lib/activityPayouts/api";
import { oneAtATime, type PayoutRow } from "@/lib/activityPayouts/rules";
import { updateLeagueSettings } from "@/lib/leagueSettings";
import { getLeagueData } from "@/lib/league/load";
import type { Team } from "@/lib/league/types";
import { isLeagueAdmin, type AdminCheckable } from "./admin";
import type { FileUpload } from "./api";
import { renderPayouts, type PayoutPicture } from "./activityPayoutImage";
import { discordOf, leagueBySlug, type LinkedLeague } from "./links";
import { withLeagueLock } from "./lock";
import { drawPng } from "./pictures";
import { dc, dcWithFiles, sleep, withMaxWait } from "./rest";
import { botAndAdmins, makeChannel } from "./tradeChannels";

export const PAYOUT_CHANNEL = "activity-payouts";
const TOPIC = "Season activity payouts per user. Projected until the season is over; redrawn after each sync.";
export const PAY_ALL_PREFIX = "actpay|";
export const ONLY_ADMINS = "Only admins can pay.";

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
  /** Makes a channel with the Activity channels' permissions; `repair` sets them again on one that's there. */
  create(guildId: string, body: Record<string, unknown>): Promise<Reply>;
  repair(guildId: string, channelId: string, body: Record<string, unknown>): Promise<void>;
  save(leagueId: string, state: PayoutChannel | null): Promise<void>;
  lock<T>(leagueId: string, busy: T, fn: () => Promise<T>): Promise<T>;
  wait(ms: number): Promise<unknown>;
};

const realDeps: ChannelDeps = {
  league: leagueBySlug,
  view: (slug, leagueId, season) => seasonView(slug, leagueId, season),
  teams: async (slug) => (await getLeagueData(slug))?.teams ?? [],
  draw: (picture, teams) => drawPng(() => renderPayouts(picture, teams), "activity-payouts.png"),
  // a long rate limit is left for the next redraw rather than holding the sync's call
  dc: (method, path, body, files) => withMaxWait(10_000, () => (files?.length ? dcWithFiles(method, path, body as object, files, null) : dc(method, path, body))),
  create: async (guildId, body) => makeChannel(guildId, body, (await botAndAdmins(guildId)).lock),
  repair: async (guildId, channelId, body) => { await dc("PATCH", `/channels/${channelId}`, { ...body, permission_overwrites: (await botAndAdmins(guildId)).lock }); },
  save: async (leagueId, state) => {
    const r = await updateLeagueSettings(leagueId, (s) => { if (state) s.activityPayoutPost = state; else delete s.activityPayoutPost; return s; });
    if (!r.ok) throw new Error(r.error || "Couldn't save the payout post.");
  },
  lock: (leagueId, busy, fn) => withLeagueLock(leagueId, "activityPayoutPost", busy, fn),
  wait: sleep,
};

// ---------- the post ----------

const n0 = (x: number) => Math.round(x).toLocaleString("en-US");

/** A user's status on the post; "" while the season is only projected. No admin's name: the channel is public. */
export function statusLabel(r: PayoutRow): string {
  switch (r.status) {
    case "paid": return `${r.byHand ? "Paid by hand" : "Paid"}${r.paid !== r.payout ? ` ${n0(r.paid)}` : ""}`;
    case "unpaid": case "failed": return "Unpaid";
    case "unlinked": return "Not linked";
    case "paying": return "Waiting (check UnbelievaBoat)";
    case "nothing": return "Nothing to pay";
    default: return "";
  }
}

/** Nobody on a finished season's table is still owed. */
const settled = (v: PayoutView) => v.payable && v.rows.every((r) => r.status === "paid" || r.status === "nothing");

export type PostModel = { picture: PayoutPicture; content: string; components: unknown[] };

export function postModel(v: PayoutView, o: { slug: string; leagueName: string }): PostModel {
  const rates = `${n0(v.rates.base)} − ${n0(v.rates.perMiss)} per miss`;
  const label = `${v.season} activity payouts${v.payable ? "" : " · Projected"}`;
  const rows = [...v.rows].sort((a, b) => a.misses - b.misses || a.name.localeCompare(b.name))
    .map((r) => ({ name: r.name, teams: r.teams, misses: r.misses, payout: r.payout, status: statusLabel(r) }));
  const total = v.rows.reduce((s, r) => s + r.payout, 0);
  const paid = v.rows.reduce((s, r) => s + r.paid, 0);
  const owed = v.rows.filter((r) => r.status === "unpaid" || r.status === "failed" || r.status === "unlinked").reduce((s, r) => s + r.payout, 0);
  const content = [
    `**${label}**`,
    `${rates}. Total: ${n0(total)} Tickets.`,
    v.payable ? `Paid ${n0(paid)} · still unpaid ${n0(owed)}.` : v.why,
    v.payable && v.blocked ? "Tickets can't be sent from here right now." : "",
  ].filter(Boolean).join("\n");
  const button = v.payable && v.rows.some((r) => r.canPay);
  return {
    picture: { title: label, subtitle: `${o.leagueName} · ${rates}`, rows, total },
    content,
    components: button ? [{ type: 1, components: [{ type: 2, style: 3, label: "Pay all unpaid", custom_id: `${PAY_ALL_PREFIX}${v.season}|${o.slug}` }] }] : [],
  };
}

// ---------- drawing it ----------

export type RedrawResult = { channelId?: string; problem?: string };
const BUSY: RedrawResult = { problem: "busy" };

/** Makes the channel if it's missing and brings its posts up to date. Never throws; `problem` says why it couldn't. */
export async function redrawPayoutPost(slug: string, o: { repair?: boolean } = {}, deps: ChannelDeps = realDeps): Promise<RedrawResult> {
  try {
    const lg = await deps.league(slug);
    if (!lg?.settings?.activity) return {};
    // another redraw may have read the records before a payment just made: wait for it, then draw again
    for (let attempt = 0; attempt < 10; attempt++) {
      if (attempt) await deps.wait(3000);
      const r = await deps.lock(lg.id, BUSY, () => redraw(slug, Boolean(o.repair), deps));
      if (r !== BUSY) return r;
    }
    return { problem: "It's already being redrawn; it updates again at the next sync." };
  } catch (e) {
    console.error("activity payouts post", slug, (e as Error).message);
    return { problem: (e as Error).message };
  }
}

async function redraw(slug: string, repair: boolean, deps: ChannelDeps): Promise<RedrawResult> {
  const lg = await deps.league(slug);
  const categoryId = (lg?.settings?.activity as { categoryId?: string } | undefined)?.categoryId;
  const guildId = lg ? discordOf(lg)?.guildId : null;
  if (!lg || !categoryId || !guildId) return {};
  const cur = await deps.view(slug, lg.id, null);
  if (!cur.setup) return {};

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

  const state: PayoutChannel = { channelId, posts: old?.channelId === channelId ? [...old.posts] : [] };
  const problems: string[] = [];
  const teams = await deps.teams(slug).catch(() => [] as Team[]);
  /** Draws a table into `messageId`, or as a new message. "gone": that message isn't there any more. */
  const put = async (v: PayoutView, messageId: string | null): Promise<{ id: string } | "gone" | "failed"> => {
    // a finished season whose records can't be read keeps the post it has: "unknown" would wipe the statuses and the button
    if (v.payable && v.rows.some((r) => r.status === "unknown")) { problems.push("couldn't read the payout records"); return "failed"; }
    const m = postModel(v, { slug, leagueName: lg.name });
    const file = await deps.draw(m.picture, teams);
    if (!file) { problems.push("couldn't draw the table"); return "failed"; }
    const r = await deps.dc(messageId ? "PATCH" : "POST", `/channels/${channelId}/messages${messageId ? `/${messageId}` : ""}`,
      { content: m.content, components: m.components, allowed_mentions: { parse: [] } }, [file]);
    if (r.ok) return { id: messageId ?? String(r.data.id) };
    if (messageId && r.status === 404) return "gone";
    problems.push(`Discord said ${r.status || "nothing"} ${messageId ? "editing" : "posting"} the table`);
    return "failed";
  };

  try {
    state.posts = state.posts.filter((p) => p.season <= cur.season).sort((a, b) => a.season - b.season);
    const current = state.posts.find((p) => p.season === cur.season);
    const older = state.posts.filter((p) => p.season < cur.season);
    const opening = !current && (!older.length || cur.rows.length > 0);
    let reuse: string | null = null;
    for (const p of older) {
      const v = await deps.view(slug, lg.id, p.season);
      const there = v.season === p.season; // false: nothing was counted that season
      const done = !there || settled(v);
      if (done && opening && p === older[older.length - 1]) {
        reuse = p.messageId;
        state.posts = state.posts.filter((x) => x !== p);
        continue;
      }
      const res = there ? await put(v, p.messageId) : null;
      // once a newer post is below it, a paid-up one stays as it is
      if (res === "gone" || (done && res !== "failed" && (current || opening))) state.posts = state.posts.filter((x) => x !== p);
    }
    if (current) {
      if ((await put(cur, current.messageId)) === "gone") {
        const made = await put(cur, null);
        if (typeof made === "object") current.messageId = made.id;
        else state.posts = state.posts.filter((x) => x !== current);
      }
    } else if (opening) {
      let made = await put(cur, reuse);
      if (made === "gone") made = await put(cur, null);
      // the replaced message is kept under the new season even if this edit failed: the next redraw edits it
      const id = typeof made === "object" ? made.id : made === "failed" ? reuse : null;
      if (id) state.posts.push({ season: cur.season, messageId: id });
    }
  } finally {
    await deps.save(lg.id, state);
  }
  return { channelId, ...(problems.length ? { problem: [...new Set(problems)].join("; ") } : {}) };
}

/** /activitychannels Remove: deletes the channel and forgets its posts. */
export async function removePayoutChannel(slug: string, deps: ChannelDeps = realDeps): Promise<void> {
  const lg = await deps.league(slug);
  const st = lg ? readPayoutChannel(lg) : null;
  if (!lg || !st) return;
  await deps.dc("DELETE", `/channels/${st.channelId}`);
  await deps.save(lg.id, null);
}

// ---------- the button ----------

export type PayAllEnv = {
  isAdmin(i: AdminCheckable): Promise<boolean>;
  league(slug: string): Promise<LinkedLeague | null>;
  pay(leagueId: string, discordUserId: string, by: string): PayoutDeps;
};
export const realPayAllEnv = (): PayAllEnv => ({ isAdmin: isLeagueAdmin, league: leagueBySlug, pay: depsForAdmin });

export type PayAllTap = AdminCheckable & { data?: { custom_id?: string }; member?: { user?: { id: string; username: string; global_name?: string | null } } };

/**
 * "Pay all unpaid": the site's Pay all, one user at a time through the same claim, so nobody is paid twice however it's pressed.
 * The custom_id is "actpay|<season>|<slug>". Returns the private reply, and `slug` when the post should be redrawn. Never throws.
 */
export async function payAllTap(i: PayAllTap, env: PayAllEnv = realPayAllEnv()): Promise<{ reply: string; slug?: string }> {
  const [, seasonText, slug] = String(i.data?.custom_id || "").split("|");
  const season = Number(seasonText);
  let tried = false;
  try {
    const user = i.member?.user;
    if (!user || !i.guild_id || !(await env.isAdmin(i))) return { reply: ONLY_ADMINS };
    const lg = slug && Number.isInteger(season) ? await env.league(slug) : null;
    // the admin role checked is this server's, so the league has to be this server's too
    if (!lg || discordOf(lg)?.guildId !== i.guild_id) return { reply: "That button isn't valid any more." };
    const deps = env.pay(lg.id, user.id, user.global_name || user.username || "Admin");
    const before = await seasonView(slug, lg.id, season, deps);
    if (before.season !== season) return { reply: "There's no activity for that season.", slug };
    if (!before.payable) return { reply: before.why, slug };
    if (before.blocked) return { reply: before.blocked, slug };
    const due = before.rows.filter((r) => r.canPay);

    let paid = 0, sent = 0, skipped = 0;
    let stopped = "";
    tried = true;
    const left = await oneAtATime(due, async (r) => {
      const a = (await postPayouts(slug, { op: "pay", season, key: r.key, kind: "pay", expect: r.payout }, deps)).body as { result?: string; error?: string };
      if (a.result === "paid") { paid++; sent += r.payout; }
      else if (a.result === "skipped" || a.result === "taken") skipped++;
      else if (a.result !== "failed") stopped = a.error || "No clear answer.";
      return a;
    });
    // what the table says now; without it, the counts from this run still go out
    const after = await seasonView(slug, lg.id, season, deps).catch(() => null);
    const count = (status: PayoutRow["status"]) => after?.rows.filter((r) => r.status === status).length;
    const rest = after ? ` · failed ${count("failed")} · waiting ${count("paying")} (check UnbelievaBoat) · not linked ${count("unlinked")}` : "";
    return {
      slug,
      reply: [
        `**${season} payouts**: paid ${paid} (${n0(sent)} Tickets)${rest}.`,
        skipped ? `Skipped ${skipped}: already paid or being paid, or the figure changed.` : "",
        stopped ? `${stopped}${left ? ` Stopped there: ${left} not tried.` : ""}` : "",
        !due.length ? "Nobody was left to pay." : "",
      ].filter(Boolean).join("\n"),
    };
  } catch (e) {
    console.error("activity payouts: the Pay all button failed", e);
    return { reply: `Something went wrong.${tried ? " Some payments may have gone through: check Admin → Activity on the site before pressing again." : " Try again shortly."}`, slug };
  }
}
