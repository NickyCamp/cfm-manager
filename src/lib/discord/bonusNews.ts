// The congratulations post for a bonus week (Nick, 2026-12-22): in the league's news channel (/notify, where the advance alert
// goes), mentioning the LeagueMember role, with an admin-only "Pay bonus" button. Only for a league that uses Tickets and has
// switched it on in Admin → Activity (off by default).
//  - A week is announced once it can be paid: clean and Canadian after its wrap-up, an early advance once an admin confirms it.
//    Once per season, week and kind: that is noted in the activity state BEFORE the post is sent, so a re-sync, a redraw or a post
//    Discord never answered can't send it twice. A deleted post isn't sent again. Turning the switch on announces nothing old.
//  - The button pays through the site's bonus pay path (lib/activityPayouts/bonusApi.ts), then the post is edited to say who is
//    paid; it keeps the button while anyone isn't.
// Everything here is apart from activity tracking and the advance alert: a failure costs this post only.
import { createHash } from "node:crypto";
import { bonusView, postBonuses, realBonusDeps, type BonusDeps, type BonusView } from "@/lib/activityPayouts/bonusApi";
import { toSend, type BonusEvent, type BonusKind } from "@/lib/activityPayouts/bonusRules";
import { oneAtATime } from "@/lib/activityPayouts/rules";
import { updateLeagueSettings } from "@/lib/leagueSettings";
import { usesTickets } from "@/lib/tickets";
import type { ActivityState } from "./activity";
import { isLeagueAdmin, type AdminCheckable } from "./admin";
import { discordOf, leagueBySlug, type LinkedLeague } from "./links";
import { withLeagueLock } from "./lock";
import { dc, withMaxWait } from "./rest";

export const BONUS_PAY_PREFIX = "actbon|";
export const ONLY_ADMINS = "Only admins can pay.";
export const NEWS_OFF = "Congratulating bonus weeks is turned off for this league. Admins can still pay from Admin → Activity on the site.";
export const NEWS_NO_TICKETS = "Tickets aren't set up for this league, so bonuses can't be paid from Discord.";
export const FIGURES_CHANGED = "The figures changed; the post was refreshed, check it and press again";

/** A week that has been announced (or passed over). messageId "": nothing to edit. done: the post is left as it is. */
export type BonusPost = { channelId: string; messageId: string; roleId: string | null; title: string; amount: number; done?: boolean };
export type BonusPosts = Record<string, BonusPost>;
/** leagues.settings.activityBonusNews: the Activity tab's switch, off unless turned on. */
export const newsOn = (settings: Record<string, unknown> | null | undefined) => settings?.activityBonusNews === true;
const keyOf = (season: number, week: number, kind: BonusKind) => `${season}:${week}:${kind}`;

type Reply = { ok: boolean; status: number; data: Record<string, unknown> };
export type NewsDeps = {
  league(slug: string): Promise<LinkedLeague | null>;
  view(slug: string, leagueId: string, season: number | null): Promise<BonusView>;
  usesTickets(slug: string): Promise<boolean>;
  dc(method: string, path: string, body?: unknown): Promise<Reply>;
  /** Changes the announced weeks in the activity state, under the activity lock. `edit` returns false to change nothing.
   *  Resolves true only when a change was saved. */
  posts(leagueId: string, edit: (posts: BonusPosts) => boolean): Promise<boolean>;
};

export const realNewsDeps: NewsDeps = {
  league: leagueBySlug,
  view: (slug, leagueId, season) => bonusView(slug, leagueId, season),
  usesTickets: (slug) => usesTickets(slug),
  // a long rate limit is left for the next update rather than holding the sync's call
  dc: (method, path, body) => withMaxWait(5_000, () => dc(method, path, body)),
  posts: (leagueId, edit) => withLeagueLock(leagueId, "activity", false, async () => {
    const r = await updateLeagueSettings(leagueId, (s) => {
      const st = s.activity as (ActivityState & { bonusPosts?: BonusPosts }) | undefined;
      return st && edit((st.bonusPosts ||= {})) ? s : null;
    });
    return r.ok && r.changed;
  }),
};

const postsOf = (lg: LinkedLeague) => (lg.settings.activity as ActivityState | undefined)?.bonusPosts ?? {};

// ---------- the post ----------

const n0 = (x: number) => Math.round(x).toLocaleString("en-US");
const users = (n: number) => `${n} user${n === 1 ? "" : "s"}`;

/** The congratulations line itself. */
export function congratulations(kind: BonusKind, title: string, amount: number, roleId: string | null): string {
  const what = {
    clean: `Clean week! Every user game in ${title} was played.`,
    canadian: `Canadian clean week! Only one user game in ${title} was forced or simmed.`,
    early: `Extreme early advance! ${title} was done a day ahead of schedule.`,
  }[kind];
  return `🎉 ${roleId ? `<@&${roleId}> ` : ""}${what} Everyone earns ${n0(amount)} Tickets.`;
}

/** A short fingerprint of what the post shows: the bonus, its amount and who it's for. It goes in the button's id, so someone who
 *  joined since the post was drawn isn't paid by a press that didn't count them. */
const figures = (season: number, e: BonusEvent) => createHash("sha256")
  .update(JSON.stringify([season, e.week, e.kind, e.amount, e.rows.map((r) => r.key).filter(Boolean).sort()])).digest("hex").slice(0, 12);

export type PostModel = { content: string; components: unknown[]; done: boolean };

/** What an announced week's post should say now; null when that can't be told, so it's left as it is. `event`: the week's. */
export function postModel(o: { slug: string; season: number; kind: BonusKind; post: BonusPost; event: BonusEvent | undefined }): PostModel | null {
  const { event: e, post, kind } = o;
  const same = Boolean(e && e.kind === kind && e.payable);
  const text = congratulations(kind, post.title, same ? e!.amount : post.amount, post.roleId);
  const lines = (...more: (string | false)[]) => [text, ...more].filter(Boolean).join("\n");
  if (!e) return { content: lines("This week no longer earns this bonus."), components: [], done: false };
  if (e.rows.some((r) => r.status === "unknown")) return null;
  if (!same) {
    const paid = e.rows.filter((r) => r.status === "paid").length;
    const replaced = e.kind === "early" && e.payable && kind !== "early";
    const why = e.early === "check" ? "On hold: an early advance is waiting for an admin." : replaced ? "The early advance bonus replaces this one." : "This week no longer earns this bonus.";
    return { content: lines(paid > 0 && `✅ Paid to ${users(paid)}.`, why), components: [], done: replaced };
  }
  if (!e.rows.length) return null;
  const paid = e.rows.filter((r) => r.status === "paid" && !r.difference).length;
  const left = e.rows.filter((r) => !(r.status === "paid" && !r.difference));
  const count = (s: string) => left.filter((r) => r.status === s).length;
  const rest = [
    [count("unpaid") + count("paid"), "unpaid"], [count("unlinked"), "not linked to Discord"],
    [count("paying"), "waiting (check UnbelievaBoat)"], [count("failed"), "failed"],
  ].filter(([n]) => n).map(([n, what]) => `${n} ${what}`).join(", ");
  // nothing is said about payment until something has happened
  const started = e.rows.some((r) => r.status === "paid" || r.status === "paying" || r.status === "failed");
  return {
    content: lines(started && paid > 0 && `✅ Paid to ${users(paid)}.`, started && rest !== "" && `Not paid yet: ${rest}.`),
    components: left.length ? [{ type: 1, components: [{ type: 2, style: 3, label: "Pay bonus", custom_id: `${BONUS_PAY_PREFIX}${o.season}|${e.week}|${kind}|${o.slug}|${figures(o.season, e)}` }] }] : [],
    done: !left.length,
  };
}

// ---------- posting ----------

/** Someone is still owed this week's bonus. */
const owed = (e: BonusEvent) => e.payable && e.amount > 0 && e.rows.some((r) => r.status !== "unknown" && !(r.status === "paid" && !r.difference));

/** The server's LeagueMember role; null when it has none. undefined: Discord couldn't say. */
async function memberRole(guildId: string, deps: NewsDeps): Promise<string | null | undefined> {
  const r = await deps.dc("GET", `/guilds/${guildId}/roles`);
  if (!r.ok || !Array.isArray(r.data)) return undefined;
  return (r.data as unknown as { id: string; name: string }[]).find((x) => x.id !== guildId && /^league ?member$/i.test(x.name.trim()))?.id ?? null;
}

/** Discord said no, so nothing was posted. Anything else (no answer, its own error) may have gone through. */
const refused = (r: Reply) => r.status >= 400 && r.status < 500 && r.status !== 408;

async function announce(slug: string, deps: NewsDeps, over: () => boolean): Promise<{ problem?: string }> {
  const lg = await deps.league(slug);
  if (!lg?.settings?.activity || !newsOn(lg.settings) || !(await deps.usesTickets(slug))) return {};
  const guildId = discordOf(lg)?.guildId, channelId = discordOf(lg)?.channelId;
  if (!guildId) return {};
  const view = await deps.view(slug, lg.id, null);
  if (!view.setup) return {};
  const posts = postsOf(lg);
  const problems: string[] = [];

  // weeks to announce
  const fresh = view.events.filter((e) => owed(e) && !posts[keyOf(view.season, e.week, e.kind)]);
  const roleId = fresh.length && channelId ? await memberRole(guildId, deps) : undefined;
  if (fresh.length && !channelId) problems.push("there's no news channel (/notify)");
  else if (fresh.length && roleId === undefined) problems.push("couldn't read the server's roles");
  else {
    for (const e of fresh) {
      if (over()) return { problem: "Ran out of time; the rest is posted at the next update." };
      const key = keyOf(view.season, e.week, e.kind);
      const post: BonusPost = { channelId: channelId!, messageId: "", roleId: roleId!, title: e.title, amount: e.amount };
      // noted first: whoever saves the note is the only one who sends it
      if (!(await deps.posts(lg.id, (p) => (p[key] ? false : Boolean((p[key] = post)))))) continue;
      const model = postModel({ slug, season: view.season, kind: e.kind, post, event: e })!;
      const r = await deps.dc("POST", `/channels/${channelId}/messages`, { content: model.content, components: model.components, allowed_mentions: { parse: [], roles: roleId ? [roleId] : [] } });
      if (r.ok) await deps.posts(lg.id, (p) => Boolean(p[key] && (p[key].messageId = String(r.data.id))));
      else {
        problems.push(`Discord said ${r.status || "nothing"} posting the bonus message`);
        if (refused(r)) await deps.posts(lg.id, (p) => delete p[key]);
      }
    }
  }

  // posts that can still change
  const views = new Map([[view.season, view]]);
  for (const [key, post] of Object.entries(posts)) {
    if (over()) return { problem: "Ran out of time; the rest is updated at the next update." };
    if (!post.messageId || post.done) continue;
    const [season, week, kind] = [Number(key.split(":")[0]), Number(key.split(":")[1]), key.split(":")[2] as BonusKind];
    if (!views.has(season)) views.set(season, await deps.view(slug, lg.id, season));
    const v = views.get(season)!;
    // with the teams' users unread the list is empty, not paid up
    if (!v.setup || v.season !== season || !v.current) continue;
    const model = postModel({ slug, season, kind, post, event: v.events.find((e) => e.week === week) });
    if (!model) continue;
    const r = await deps.dc("PATCH", `/channels/${post.channelId}/messages/${post.messageId}`, { content: model.content, components: model.components, allowed_mentions: { parse: [] } });
    // deleted: it isn't sent again
    const done = r.status === 404 || (r.ok && model.done);
    if (done) await deps.posts(lg.id, (p) => Boolean(p[key] && (p[key].done = true)));
    else if (!r.ok) problems.push(`Discord said ${r.status || "nothing"} editing the bonus message`);
  }
  return problems.length ? { problem: [...new Set(problems)].join("; ") } : {};
}

/** Announces the weeks that can now be paid and brings the open posts up to date, within `ms`. Never throws. */
export async function announceBonuses(slug: string, o: { ms?: number } = {}, deps: NewsDeps = realNewsDeps): Promise<{ problem?: string }> {
  const ms = o.ms ?? 15_000;
  let over = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<{ problem: string }>((resolve) => { timer = setTimeout(() => { over = true; resolve({ problem: "Ran out of time; it's done at the next update." }); }, ms); });
  try {
    const r = await Promise.race([announce(slug, deps, () => over), limit]);
    if (r.problem) console.error("activity bonus post", slug, r.problem);
    return r;
  } catch (e) {
    console.error("activity bonus post", slug, (e as Error).message);
    return { problem: (e as Error).message };
  } finally {
    clearTimeout(timer);
  }
}

/** The switch being turned on: the weeks that can already be paid are passed over, so old weeks don't ping everyone at once.
 *  Says why it couldn't, else null. */
export async function seedNews(slug: string, leagueId: string, deps: NewsDeps = realNewsDeps): Promise<string | null> {
  const view = await deps.view(slug, leagueId, null);
  if (!view.setup) return "Activity tracking isn't set up yet.";
  const old = view.events.filter((e) => e.payable);
  // nothing to add is fine; anything else has to be saved (false also means the activity lock was held)
  let needed = false;
  let ran = false;
  const saved = await deps.posts(leagueId, (p) => {
    ran = true;
    needed = false;
    for (const e of old) {
      const key = keyOf(view.season, e.week, e.kind);
      if (!p[key]) { p[key] = { channelId: "", messageId: "", roleId: null, title: e.title, amount: e.amount, done: true }; needed = true; }
    }
    return needed;
  });
  return saved || (ran && !needed) ? null : "Activity tracking is updating. Try again in a minute.";
}

// ---------- the button ----------

export type BonusTapEnv = {
  isAdmin(i: AdminCheckable): Promise<boolean>;
  league(slug: string): Promise<LinkedLeague | null>;
  usesTickets(slug: string): Promise<boolean>;
  /** The site's pay path, as this admin of the server. */
  pay(leagueId: string, discordUserId: string, by: string): BonusDeps;
};
export const realBonusTapEnv = (): BonusTapEnv => ({
  isAdmin: isLeagueAdmin, league: leagueBySlug, usesTickets: (slug) => usesTickets(slug),
  // the button has already checked that the presser holds the server's admin role (the site asks for the commissioner)
  pay: (leagueId, userId, by) => ({ ...realBonusDeps, viewer: async () => ({ userId: `discord:${userId}`, leagueId }), isAdmin: async () => true, adminName: async () => by }),
});

export type BonusTap = AdminCheckable & { data?: { custom_id?: string }; member?: { user?: { id: string; username: string; global_name?: string | null } } };
/** Left of the interaction's 10 minutes, the rest is for the post's edit. */
const TAP_MS = 8 * 60_000;

/**
 * "Pay bonus": every user the week's bonus is still owed to, one at a time through the site's claim, so nobody is paid twice
 * however it's pressed. Nothing is paid if the figures aren't the ones on the post any more. The custom_id is
 * "actbon|<season>|<week>|<kind>|<slug>|<figures>". Returns the private reply, and `slug` when the post should be redrawn.
 * Never throws.
 */
export async function bonusTap(i: BonusTap, env: BonusTapEnv = realBonusTapEnv()): Promise<{ reply: string; slug?: string }> {
  const [, seasonText, weekText, kind, slug, shown] = String(i.data?.custom_id || "").split("|");
  const season = Number(seasonText), week = Number(weekText);
  let tried = false;
  try {
    const user = i.member?.user;
    if (!user || !i.guild_id || !(await env.isAdmin(i))) return { reply: ONLY_ADMINS };
    const lg = slug && Number.isInteger(season) && Number.isInteger(week) ? await env.league(slug) : null;
    // the admin role checked is this server's, so the league has to be this server's too
    if (!lg || discordOf(lg)?.guildId !== i.guild_id) return { reply: "That button isn't valid any more." };
    if (!newsOn(lg.settings)) return { reply: NEWS_OFF };
    if (!(await env.usesTickets(slug))) return { reply: NEWS_NO_TICKETS };
    const deps = env.pay(lg.id, user.id, user.global_name || user.username || "Admin");
    const before = await bonusView(slug, lg.id, season, deps);
    const event = before.season === season ? before.events.find((e) => e.week === week && e.kind === kind) : undefined;
    if (!event?.payable) return { reply: before.blocked || "That bonus can't be paid any more.", slug };
    if (before.blocked) return { reply: before.blocked, slug };
    if (figures(season, event) !== shown) return { reply: FIGURES_CHANGED, slug };
    const due = event.rows.filter((r) => toSend(r) > 0);

    let paid = 0, sent = 0, skipped = 0;
    let stopped = "";
    const started = Date.now();
    tried = true;
    const left = await oneAtATime(due, async (r) => {
      if (Date.now() - started > TAP_MS) { stopped = "Out of time: press again for the rest."; return {}; }
      const amount = toSend(r);
      const a = (await postBonuses(slug, { op: "pay", season, week, kind, key: r.key, expect: amount }, deps)).body as { result?: string; error?: string };
      if (a.result === "paid") { paid++; sent += amount; }
      else if (a.result === "skipped" || a.result === "taken") skipped++;
      else if (a.result !== "failed") stopped = a.error || "No clear answer.";
      return a;
    });
    // what the week says now; without it, the counts from this run still go out
    const after = (await bonusView(slug, lg.id, season, deps).catch(() => null))?.events.find((e) => e.week === week);
    const count = (status: string) => after?.rows.filter((r) => r.status === status).length;
    const rest = after ? ` · failed ${count("failed")} · waiting ${count("paying")} (check UnbelievaBoat) · not linked ${count("unlinked")}` : "";
    return {
      slug,
      reply: [
        `**${season} ${event.title} bonus**: paid ${paid} (${n0(sent)} Tickets)${rest}.`,
        skipped ? `Skipped ${skipped}: already paid or being paid, or the list changed.` : "",
        stopped ? `${stopped}${left ? ` Stopped there: ${left} not tried.` : ""}` : "",
        !due.length ? "Nobody was left to pay." : "",
      ].filter(Boolean).join("\n"),
    };
  } catch (e) {
    console.error("activity bonuses: the Pay button failed", e);
    return { reply: `Something went wrong.${tried ? " Some payments may have gone through: check Admin → Activity on the site before pressing again." : " Try again shortly."}`, slug };
  }
}
