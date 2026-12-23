// The congratulations post for a bonus week (Nick, 2026-12-22): in the league's news channel (/notify, where the advance alert
// goes), mentioning the LeagueMember role, with an admin-only "Pay bonus" button. Only for a league that uses Tickets and has
// switched it on in Admin → Activity (off by default).
//  - A week is announced once it can be paid: clean and Canadian after its wrap-up, an early advance once an admin confirms it.
//    Only weeks that end after the switch was turned on, and only this season's.
//  - Once per season, week and kind: that is noted in the activity state BEFORE the post is sent. A note with no message id is one
//    whose post isn't known to have arrived: the next run looks for it in the channel by its button and adopts it, or sends it.
//    A deleted post isn't sent again.
//  - A post is edited only when what it shows changes, newest first. One run at a time (the "bonuspost" lock), reading inside it,
//    so an older picture can't land last. Last season's posts are left as they are.
//  - The button pays through the site's bonus pay path (lib/activityPayouts/bonusApi.ts), then the post is edited to say who is
//    paid; it keeps the button while anyone isn't.
// Everything here is apart from activity tracking and the advance alert: a failure costs this post only.
import { leagueMemberRoleOf } from "./changes";
import { createHash } from "node:crypto";
import { bonusView, postBonuses, realBonusDeps, type BonusDeps, type BonusView } from "@/lib/activityPayouts/bonusApi";
import { endsAfter, newsFromOf, toSend, type BonusEvent, type BonusKind } from "@/lib/activityPayouts/bonusRules";
import { oneAtATime } from "@/lib/activityPayouts/rules";
import { updateLeagueSettings } from "@/lib/leagueSettings";
import { usesTickets } from "@/lib/tickets";
import type { ActivityState } from "./activity";
import { isLeagueAdmin, notAdmin, type AdminCheckable } from "./admin";
import { discordOf, leagueBySlug, type LinkedLeague } from "./links";
import { LOCK_UNCHECKED, namedLock, withLeagueLock } from "./lock";
import { dc, withMaxWait } from "./rest";
import { botUserId } from "./tradeChannels";

export const BONUS_PAY_PREFIX = "actbon|";
export const ONLY_ADMINS = "Only admins can pay.";
export const NEWS_OFF = "Congratulating bonus weeks is turned off for this league. Admins can still pay from Admin → Activity on the site.";
export const NEWS_NO_TICKETS = "Tickets aren't set up for this league, so bonuses can't be paid from Discord.";
export const FIGURES_CHANGED = "The figures changed; the post was refreshed, check it and press again";

/** An announced week. messageId "": the post isn't known to have arrived. shown: a fingerprint of what it last said. done: it is
 *  left as it is. */
export type BonusPost = { channelId: string; messageId: string; roleId: string | null; title: string; amount: number; shown?: string; done?: boolean };
export type BonusPosts = Record<string, BonusPost>;
/** The Activity tab's switch, off unless turned on. */
export const newsOn = (settings: Record<string, unknown> | null | undefined) => Boolean(newsFromOf(settings));
const keyOf = (season: number, week: number, kind: BonusKind) => `${season}:${week}:${kind}`;

type Reply = { ok: boolean; status: number; data: Record<string, unknown> };
export type NewsDeps = {
  league(slug: string): Promise<LinkedLeague | null>;
  view(slug: string, leagueId: string, season: number | null): Promise<BonusView>;
  usesTickets(slug: string): Promise<boolean>;
  dc(method: string, path: string, body?: unknown): Promise<Reply>;
  botId(): Promise<string | null>;
  wait(ms: number): Promise<unknown>;
  /** Runs `fn` as the only run working on the league's bonus posts: `busy` if another is, `unread` if that couldn't be checked. */
  lock<T>(leagueId: string, busy: T, fn: () => Promise<T>, unread: T): Promise<T>;
  /** Changes the announced weeks in the activity state, under the activity lock. `edit` returns false to change nothing.
   *  True: a change was saved. False: there was nothing to change. Null: it couldn't be saved (the lock was held, say). */
  posts(leagueId: string, edit: (posts: BonusPosts) => boolean): Promise<boolean | null>;
};

export const realNewsDeps: NewsDeps = {
  league: leagueBySlug,
  view: (slug, leagueId, season) => bonusView(slug, leagueId, season),
  usesTickets: (slug) => usesTickets(slug),
  // a long rate limit is left for the next update rather than holding the sync's call
  dc: (method, path, body) => withMaxWait(5_000, () => dc(method, path, body)),
  botId: () => withMaxWait(5_000, botUserId),
  wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  lock: namedLock("bonuspost"),
  posts: (leagueId, edit) => withLeagueLock<boolean | null>(leagueId, "activity", null, async () => {
    const r = await updateLeagueSettings(leagueId, (s) => {
      const st = s.activity as (ActivityState & { bonusPosts?: BonusPosts }) | undefined;
      return st && edit((st.bonusPosts ||= {})) ? s : null;
    });
    return r.ok ? r.changed : null;
  }),
};

const SAVE_TRIES = 10, SAVE_WAIT_MS = 500;
/** Saves a change to the announced weeks, waiting for the lock rather than skipping. True: saved. */
async function save(deps: NewsDeps, leagueId: string, edit: (posts: BonusPosts) => boolean): Promise<boolean> {
  for (let i = 0; i < SAVE_TRIES; i++) {
    const r = await deps.posts(leagueId, edit);
    if (r !== null) return r;
    await deps.wait(SAVE_WAIT_MS);
  }
  return false;
}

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
  return leagueMemberRoleOf(r.data as unknown as { id: string; name: string }[], guildId);
}

/** Discord said no, so nothing was posted. Anything else (no answer, its own error) may have gone through. */
const refused = (r: Reply) => r.status >= 400 && r.status < 500 && r.status !== 408;

/** The bot's post for a week among the channel's latest messages: its Pay button says which it is. Null: not there. undefined:
 *  it couldn't be checked. */
async function findPost(deps: NewsDeps, channelId: string, mark: string): Promise<string | null | undefined> {
  const [me, r] = await Promise.all([deps.botId(), deps.dc("GET", `/channels/${channelId}/messages?limit=100`)]);
  // the channel itself is gone
  if (r.status === 404) return null;
  if (!me || !r.ok || !Array.isArray(r.data)) return undefined;
  type Message = { id: string; author?: { id: string }; components?: { components?: { custom_id?: string }[] }[] };
  return (r.data as unknown as Message[]).find((m) => m.author?.id === me && m.components?.some((row) => row.components?.some((c) => c.custom_id?.startsWith(mark))))?.id ?? null;
}

const fingerprint = (m: PostModel) => createHash("sha256").update(JSON.stringify([m.content, m.components])).digest("hex").slice(0, 12);

type Only = { season: number; week: number };
const OUT_OF_TIME = "Ran out of time; the rest is done at the next update.";

/** One run's work, inside the bonus post lock. `only`: that week's post and no other. */
async function update(slug: string, deps: NewsDeps, over: () => boolean, only: Only | undefined): Promise<{ problem?: string }> {
  // read here, under the lock: what is drawn is never older than what another run drew
  const lg = await deps.league(slug);
  const from = newsFromOf(lg?.settings);
  const guildId = lg ? discordOf(lg)?.guildId : null;
  if (!lg?.settings?.activity || !from || !guildId) return {};
  const channelId = discordOf(lg)?.channelId;
  const view = await deps.view(slug, lg.id, null);
  if (!view.setup) return {};
  // without the payment records nothing can be said about who is paid
  if (!view.ready) return { problem: view.blocked };
  // with the teams' users unread the lists are empty, not paid up
  if (!view.current) return {};
  const posts = { ...postsOf(lg) };
  const problems: string[] = [];
  const asked = (week: number) => !only || (only.season === view.season && only.week === week);

  // posts not known to have arrived (whether or not the week still earns that bonus), and weeks to announce
  const events = new Map(view.events.map((e) => [keyOf(view.season, e.week, e.kind), e]));
  const announceable = (e: BonusEvent) => owed(e) && endsAfter(from, view.season, e.week);
  const pending = Object.keys(posts).filter((k) => !posts[k].messageId && !posts[k].done);
  const fresh = [...events].filter(([k, e]) => !posts[k] && announceable(e)).map(([k]) => k);
  const todo = [...pending, ...fresh].map((key) => {
    const [season, week, kind] = key.split(":");
    return { key, season: Number(season), week: Number(week), kind: kind as BonusKind };
  }).filter((x) => x.season === view.season && asked(x.week)).sort((a, b) => a.week - b.week);
  let role: string | null | undefined;
  for (const { key, week, kind } of todo) {
    if (over()) return { problem: OUT_OF_TIME };
    const had = posts[key], e = events.get(key);
    if (had) {
      const found = await findPost(deps, had.channelId, `${BONUS_PAY_PREFIX}${view.season}|${week}|${kind}|${slug}|`);
      if (found === undefined) { problems.push("couldn't check the news channel for an earlier bonus message"); continue; }
      if (found) {
        // redrawn below, in this run
        if (await save(deps, lg.id, (p) => Boolean(p[key] && (p[key].messageId = found)))) posts[key] = { ...had, messageId: found };
        continue;
      }
    }
    // it never arrived, and there's nothing to say any more
    if (!e || !announceable(e)) { await save(deps, lg.id, (p) => delete p[key]); continue; }
    if (!channelId) { problems.push("there's no news channel (/notify)"); break; }
    if (role === undefined) role = await memberRole(guildId, deps);
    if (role === undefined) { problems.push("couldn't read the server's roles"); break; }
    const post: BonusPost = { channelId, messageId: "", roleId: role, title: e.title, amount: e.amount };
    // noted first, so a post is never sent that nothing remembers
    if (!(await save(deps, lg.id, (p) => Boolean((p[key] = post))))) { problems.push("couldn't note the bonus message"); continue; }
    const model = postModel({ slug, season: view.season, kind, post, event: e })!;
    const r = await deps.dc("POST", `/channels/${channelId}/messages`, { content: model.content, components: model.components, allowed_mentions: { parse: [], roles: role ? [role] : [] } });
    if (r.ok) await save(deps, lg.id, (p) => Boolean(p[key] && Object.assign(p[key], { messageId: String(r.data.id), shown: fingerprint(model) })));
    else {
      problems.push(`Discord said ${r.status || "nothing"} posting the bonus message`);
      if (refused(r)) await save(deps, lg.id, (p) => delete p[key]);
    }
  }

  // this season's posts whose picture changed, newest week first
  const open = Object.entries(posts).map(([key, post]) => {
    const [season, week, kind] = key.split(":");
    return { key, post, season: Number(season), week: Number(week), kind: kind as BonusKind };
  }).filter((x) => x.post.messageId && !x.post.done && x.season === view.season && asked(x.week)).sort((a, b) => b.week - a.week);
  for (const { key, post, season, week, kind } of open) {
    if (over()) return { problem: OUT_OF_TIME };
    const model = postModel({ slug, season, kind, post, event: view.events.find((e) => e.week === week) });
    if (!model) continue;
    const shown = fingerprint(model);
    if (shown === post.shown) continue;
    const r = await deps.dc("PATCH", `/channels/${post.channelId}/messages/${post.messageId}`, { content: model.content, components: model.components, allowed_mentions: { parse: [] } });
    // deleted: it isn't sent again
    if (r.status === 404) await save(deps, lg.id, (p) => Boolean(p[key] && (p[key].done = true)));
    else if (r.ok) await save(deps, lg.id, (p) => Boolean(p[key] && Object.assign(p[key], { shown, done: model.done })));
    else problems.push(`Discord said ${r.status || "nothing"} editing the bonus message`);
  }
  return problems.length ? { problem: [...new Set(problems)].join("; ") } : {};
}

/** How long past the time budget a run that's stuck on something other than Discord is waited for. */
const GRACE_MS = 1_000;

/** Announces the weeks that can now be paid and redraws the posts that changed (`only`: one week's), within `ms`. Never throws. */
export async function announceBonuses(slug: string, o: { ms?: number; only?: Only } = {}, deps: NewsDeps = realNewsDeps): Promise<{ problem?: string }> {
  const ms = o.ms ?? 15_000;
  let over = false;
  const timers: ReturnType<typeof setTimeout>[] = [];
  const after = <T,>(wait: number, value: () => T) => new Promise<T>((resolve) => { timers.push(setTimeout(() => resolve(value()), wait)); });
  const expired = after(ms, () => { over = true; return { ok: false, status: 0, data: {} } as Reply; });
  // a Discord call still unanswered when the time is up counts as no answer, so the run ends and lets its lock go
  const timed: NewsDeps = { ...deps, dc: (method, path, body) => Promise.race([deps.dc(method, path, body), expired]) };
  try {
    const run = async () => {
      // looked at before taking the lock: most leagues have this off
      const lg = await deps.league(slug);
      if (!lg?.settings?.activity || !newsOn(lg.settings) || !(await deps.usesTickets(slug))) return {};
      const r = await deps.lock<{ problem?: string }>(lg.id, { problem: "The bonus posts are already being updated." }, () => update(slug, timed, () => over, o.only), { problem: LOCK_UNCHECKED });
      return over ? { problem: OUT_OF_TIME } : r;
    };
    const r = await Promise.race([run(), after(ms + GRACE_MS, () => ({ problem: OUT_OF_TIME }))]);
    if (r.problem) console.error("activity bonus post", slug, r.problem);
    return r;
  } catch (e) {
    console.error("activity bonus post", slug, (e as Error).message);
    return { problem: (e as Error).message };
  } finally {
    timers.forEach(clearTimeout);
  }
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
 * "actbon|<season>|<week>|<kind>|<slug>|<figures>". Returns the private reply, and `slug` and `week` when that week's post should
 * be redrawn. Never throws.
 */
export async function bonusTap(i: BonusTap, env: BonusTapEnv = realBonusTapEnv()): Promise<{ reply: string; slug?: string; week?: Only }> {
  const [, seasonText, weekText, kind, slug, shown] = String(i.data?.custom_id || "").split("|");
  const season = Number(seasonText), week = Number(weekText);
  const redraw = { slug, week: { season, week } };
  let tried = false;
  try {
    const user = i.member?.user;
    if (!user || !i.guild_id || !(await env.isAdmin(i))) return { reply: notAdmin(i, ONLY_ADMINS) };
    const lg = slug && Number.isInteger(season) && Number.isInteger(week) ? await env.league(slug) : null;
    // the admin role checked is this server's, so the league has to be this server's too
    if (!lg || discordOf(lg)?.guildId !== i.guild_id) return { reply: "That button isn't valid any more." };
    if (!newsOn(lg.settings)) return { reply: NEWS_OFF };
    if (!(await env.usesTickets(slug))) return { reply: NEWS_NO_TICKETS };
    const deps = env.pay(lg.id, user.id, user.global_name || user.username || "Admin");
    const before = await bonusView(slug, lg.id, season, deps);
    const event = before.season === season ? before.events.find((e) => e.week === week && e.kind === kind) : undefined;
    if (!event?.payable) return { reply: before.blocked || "That bonus can't be paid any more.", ...redraw };
    if (before.blocked) return { reply: before.blocked, ...redraw };
    if (figures(season, event) !== shown) return { reply: FIGURES_CHANGED, ...redraw };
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
      ...redraw,
      reply: [
        `**${season} ${event.title} bonus**: paid ${paid} (${n0(sent)} Tickets)${rest}.`,
        skipped ? `Skipped ${skipped}: already paid or being paid, or the list changed.` : "",
        stopped ? `${stopped}${left ? ` Stopped there: ${left} not tried.` : ""}` : "",
        !due.length ? "Nobody was left to pay." : "",
      ].filter(Boolean).join("\n"),
    };
  } catch (e) {
    console.error("activity bonuses: the Pay button failed", e);
    return { reply: `Something went wrong.${tried ? " Some payments may have gone through: check Admin → Activity on the site before pressing again." : " Try again shortly."}`, ...(slug ? redraw : {}) };
  }
}
