// A held free miss put on an old miss (Nick, 2026-12-30): a member who's holding one can use it on a missed game of any season of
// the cycle instead of waiting for the next miss, from /freemiss; an admin can do it for them on Admin -> Activity, and only an admin
// can undo it (activityAdmin.ts). It counts for that season's base pay (the difference is an admin's to send where the season was
// already paid), the No Miss streak and the charts (activityPayouts/freeMisses.ts). Left unused, a held one still covers the next
// regular season miss by itself.
//
// Who is asking: the Discord user of the interaction, never an id from a button; their EA accounts from the site, as the payouts match
// them. Everything is worked out again when a button is tapped, and the spend itself inside the activity lock.
import { forgetLeagueData, getLeagueData } from "@/lib/league/load";
import type { LeagueData } from "@/lib/league/types";
import { freeLedger, type FreeLedger, type FreeSpend, type Holding } from "@/lib/activityPayouts/freeMisses";
import { payoutFor, payUsers, ratesOf, recordsOf, type Member, type PayoutRecord } from "@/lib/activityPayouts/rules";
import { EPHEMERAL, type Message } from "./api";
import type { Interaction } from "./handlers";
import type { ComponentInteraction } from "./marketButtons";
import { activityAdminRun, MEMBERS_MS, readActivity, releaseIdle, safeFreeLedger, seasonList, seasonUsers, sheetUsers, sheetYears, siteMembers, siteRecords, type ActivityState } from "./activity";
import { leagueBySlug } from "./links";

/** What a spend needs from outside the activity state. */
export type SpendEnv = { members(leagueId: string): Promise<Member[]>; records(leagueId: string): Promise<PayoutRecord[]> };
export const spendEnv: SpendEnv = { members: siteMembers, records: siteRecords };

/** A member by their Discord account, or (for an admin) the person a grant is for. */
export type SpendWho = { discordId: string } | { grant: string; person: string };

export const NOT_SET_UP = "Activity tracking isn't set up for this league.";
export const SPEND_UNREAD = "Free misses couldn't be worked out just now, so none can be used. Try again in a minute.";
export const SPEND_UNLINKED = "Link your Discord with `/connect` and connect your EA account on the site first: that's how your free misses are found.";
export const SPEND_SHARED = "Another Discord account is linked to your gamertag too, so your free misses can't be told apart. Ask an admin.";
export const NONE_HELD = "No free miss is being held, so there's nothing to use.";
export const NO_MISS_LEFT = "There's no missed game left to use it on in that season.";
export const ALREADY_USED = "That one is already used.";
const UNDO_UNTIL = "and not once a payment has included what it added";
/** What using one on `season` does. `adds`: what it adds to that season's pay (spendAdds); null before a season is picked, or when
 *  it can't be told, and then no amount is said. */
export function spendEffect(st: ActivityState, season: number | null, adds: number | null = null): string {
  if (season != null && st.admin?.finalSeason?.year === season) return "The final season has no payout, so it counts for the numbers and the No Miss streak only.";
  const streak = "the No Miss streak, which can raise a streak bonus.";
  if (adds === 0) return `That season's pay is already at 0, so it adds none back. It counts for ${streak}`;
  return `It adds back that season's pay for the miss (${adds == null ? "" : `${adds.toLocaleString("en-US")} Tickets; `}an admin pays it if the season was already paid) and counts for ${streak}`;
}

/** "Season 1 (2026)". */
export const seasonName = (st: ActivityState, year: number) => {
  const label = seasonList(st).find((s) => s.year === year)?.label;
  return label ? `${label} (${year})` : String(year);
};

export type Outside = { members: Member[]; records: PayoutRecord[] };
/** The members and every payment, or null when they can't be read in time: then nothing can be used or taken back. */
export async function outside(leagueId: string, env: SpendEnv): Promise<Outside | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const late = new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error("out of time")), MEMBERS_MS); });
    const [members, records] = await Promise.race([Promise.all([env.members(leagueId), env.records(leagueId)]), late]);
    return { members, records };
  } catch (e) {
    console.error("free miss: the members or payments weren't read", (e as Error).message);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** What `who` holds and where it can go, or why that can't be said. Never throws. */
export function holdingFor(st: ActivityState, d: LeagueData, o: Outside, who: SpendWho): { holding: Holding; ledger: FreeLedger | null } | { error: string } {
  try {
    let accounts: string[] = [];
    if ("discordId" in who) {
      accounts = o.members.filter((m) => m.discordId === who.discordId).flatMap((m) => m.tags);
      if (!accounts.length) return { error: SPEND_UNLINKED };
      if (o.members.some((m) => m.discordId && m.discordId !== who.discordId && m.tags.some((t) => accounts.includes(t)))) return { error: SPEND_SHARED };
    }
    const { ledger, note } = safeFreeLedger(st, d, o.members, o.records);
    if (note) return { error: SPEND_UNREAD };
    // nothing has ever been granted
    return { holding: (ledger ?? freeLedger([], [])).holding("discordId" in who ? { accounts } : who), ledger };
  } catch (e) {
    console.error("free miss: what's held couldn't be worked out", e instanceof Error ? e.stack : e);
    return { error: SPEND_UNREAD };
  }
}

/** Adds the spend to `st`, or says why not. `id`: the request's own, so asking twice uses one. */
export function addSpend(st: ActivityState, d: LeagueData, read: Outside, who: SpendWho, season: number, id: string, by: string): { spend: FreeSpend; where: string } | { error: string } {
  const A = (st.admin ||= {});
  if (Array.isArray(A.freeSpends) && A.freeSpends.some((s) => s?.id === id)) return { error: ALREADY_USED };
  const h = holdingFor(st, d, read, who);
  if ("error" in h) return h;
  const { from, open } = h.holding;
  if (!from) return { error: NONE_HELD };
  if (!open.some((x) => x.year === season)) return { error: NO_MISS_LEFT };
  // one left with nothing to cover is over, so it can't take back the free miss this one is about to use
  releaseIdle(st, h.ledger);
  const spend: FreeSpend = { id, person: from.person, grant: from.at, name: from.name, season, at: new Date().toISOString(), by };
  A.freeSpends = [...(A.freeSpends || []), spend];
  return { spend, where: seasonName(st, season) };
}

/** What using one on `season` adds to that season's pay for `who`, worked out by using it on a copy: at the amounts the season was
 *  paid with, else the league's, so less than a miss's where the pay is down at 0. A past-seasons sheet year has no base pay to be
 *  down at 0. null: it can't be told. Never throws. */
export function spendAdds(st: ActivityState, d: LeagueData, settings: Record<string, unknown> | null | undefined, read: Outside, who: SpendWho, season: number): number | null {
  try {
    const after: ActivityState = { ...st, admin: structuredClone(st.admin) };
    if ("error" in addSpend(after, d, read, who, season, "preview", "")) return null;
    const sheet = sheetYears(st, d).includes(season);
    const users = payUsers(sheet ? sheetUsers(st, d, season) : seasonUsers(st, d, season), read.members, null, { playsAs: st.stillHere?.[String(season)], left: st.leftLeague?.[String(season)] });
    const records = read.records.filter((r) => r.season === season);
    const worth = (state: ActivityState) => {
      const { ledger, note } = safeFreeLedger(state, d, read.members, read.records);
      if (!ledger || note) throw new Error(note || "no free misses");
      return users.reduce((sum, u) => {
        const paid = recordsOf(u, records).find((r) => r.amount > 0);
        const rates = paid ? { base: paid.base, perMiss: paid.per_miss } : ratesOf(settings);
        const spent = ledger.spentFor(season, u.keys);
        return sum + (sheet ? spent * rates.perMiss : payoutFor(u.misses - ledger.freeFor(season, u.keys) - spent, rates));
      }, 0);
    };
    return Math.max(0, worth(after) - worth(st));
  } catch (e) {
    console.error("free miss: what it adds couldn't be worked out", e instanceof Error ? e.message : e);
    return null;
  }
}

/** addSpend for the live league: under the activity lock, noted in the tracker channel, the charts redrawn. `where`: the season's
 *  name, once it's done. */
export async function spendFreeMiss(slug: string, by: string, who: SpendWho, season: number, id: string, env: SpendEnv = spendEnv): Promise<{ ok: boolean; text: string; where?: string; effect?: string; late?: true }> {
  const lg = await leagueBySlug(slug);
  if (!lg || !readActivity(lg)) return { ok: false, text: NOT_SET_UP };
  const read = await outside(lg.id, env);
  if (!read) return { ok: false, text: SPEND_UNREAD };
  let where = "";
  let effect = "";
  // under the activity lock, on the state as it is then: two spends of one held free miss can't both get it
  const r = await activityAdminRun(slug, by, (st, d) => {
    // worked out before it's in
    const adds = spendAdds(st, d, lg.settings, read, who, season);
    const done = addSpend(st, d, read, who, season, id, by);
    if ("error" in done) return done;
    where = done.where;
    effect = spendEffect(st, season, adds);
    return `**${done.spend.name}** used a free miss on a missed game in ${where}. ${effect}`;
  }, "discordId" in who ? (res) => `🎟️ ${res}` : undefined);
  // late: it's in, but the recount after it failed
  return r.saved ? { ok: true, text: r.text, where, effect, ...(r.ok ? {} : { late: true as const }) } : { ok: false, text: r.text };
}

// ---------- /freemiss ----------
// custom_id: "fmp|<discord id>|<year>" (a season picked), "fmy|<discord id>|<year>|<request id>" (confirm), "fmx|<discord id>" (cancel).

export type FreeMissEnv = SpendEnv & { slugFor: (guildId: string | undefined) => Promise<string | null>; newId: () => string };
export const freeMissEnv: FreeMissEnv = {
  ...spendEnv,
  slugFor: async (guildId) => (guildId ? (await (await import("./links")).leagueForGuild(guildId).catch(() => null))?.slug ?? null : null),
  newId: () => crypto.randomUUID().replace(/-/g, ""),
};

export const isFreeMissTap = (customId: string) => /^fm[pyx]\|/.test(customId);
/** The answer sent at once. Their own confirmation loses its buttons then and there, so Cancel can't be tapped while it's being used. */
export function freeMissAck(i: ComponentInteraction): { type: number; data?: { content: string; components: never[] } } {
  const [kind, owner, , requestId] = String(i.data?.custom_id || "").split("|");
  return kind === "fmy" && requestId && owner === userOf(i) ? { type: 7, data: { content: "Working on it...", components: [] } } : { type: 6 };
}
const button = (style: number, label: string, customId: string) => ({ type: 2, style, label, custom_id: customId });
const row = (...components: unknown[]) => ({ type: 1, components });
/** Always sends components, so an edit after a tap leaves no old buttons behind. */
const say = (content: string, components: unknown[] = []): Message => ({ content, components, embeds: [], flags: EPHEMERAL, allowed_mentions: { parse: [] } });
const userOf = (i: Interaction) => i.member?.user.id || i.user?.id || "";
const count = (n: number) => `**${n}** free miss${n === 1 ? "" : "es"}`;

/** The member's own holding, read now. */
async function look(slug: string, discordId: string, env: SpendEnv): Promise<{ st: ActivityState; d: LeagueData; read: Outside; settings: Record<string, unknown> | null | undefined; holding: Holding } | { error: string }> {
  const lg = await leagueBySlug(slug);
  const st = lg ? readActivity(lg) : null;
  if (!lg || !st) return { error: NOT_SET_UP };
  forgetLeagueData(slug);
  const d = await getLeagueData(slug);
  if (!d) return { error: "No league data yet." };
  const read = await outside(lg.id, env);
  if (!read) return { error: SPEND_UNREAD };
  const h = holdingFor(st, d, read, { discordId });
  return "error" in h ? h : { st, d, read, settings: lg.settings, holding: h.holding };
}

/** /freemiss: what you hold, and a button for each season with a missed game it could go on. */
export async function freeMissCmd(i: Interaction, slug: string, env: FreeMissEnv = freeMissEnv): Promise<Message> {
  const uid = userOf(i);
  const now = await look(slug, uid, env);
  if ("error" in now) return say(now.error);
  const { held, open } = now.holding;
  if (!held) return say("You're not holding a free miss.");
  const holding = `You're holding ${count(held)}.`;
  if (!open.length) return say(`${holding} You have no old missed game to use one on, so it's used by itself on your next regular season miss.`);
  const buttons = open.slice(-25).map((x) => button(1, `${seasonName(now.st, x.year)} · ${x.misses} missed`, `fmp|${uid}|${x.year}`));
  const rows = Array.from({ length: Math.ceil(buttons.length / 5) }, (_, k) => row(...buttons.slice(k * 5, k * 5 + 5)));
  return say(`${holding} Left alone, it's used by itself on your next regular season miss. Or use one now on an old missed game. ${spendEffect(now.st, null)}\nPick the season:`, rows);
}

/** A tap under /freemiss. */
export async function freeMissTap(i: ComponentInteraction, env: FreeMissEnv = freeMissEnv): Promise<{ message?: Message; reply?: string }> {
  const [kind, owner, year, requestId] = String(i.data?.custom_id || "").split("|");
  const uid = userOf(i);
  if (!uid || owner !== uid) return { reply: "Those buttons are someone else's. Run `/freemiss` yourself." };
  if (kind === "fmx") return { message: say("Cancelled. Nothing was used.") };
  const slug = await env.slugFor(i.guild_id);
  if (!slug) return { message: say(NOT_SET_UP) };
  const season = Number(year);
  if (kind === "fmp") {
    const now = await look(slug, uid, env);
    if ("error" in now) return { message: say(now.error) };
    if (!now.holding.held) return { message: say("You're not holding a free miss.") };
    if (!now.holding.open.some((x) => x.year === season)) return { message: say(NO_MISS_LEFT) };
    return { message: say(`Use 1 free miss on a missed game in **${seasonName(now.st, season)}**?\n${spendEffect(now.st, season, spendAdds(now.st, now.d, now.settings, now.read, { discordId: uid }, season))} Only an admin can undo this, ${UNDO_UNTIL}.`,
      [row(button(3, "Use it", `fmy|${uid}|${season}|${env.newId()}`), button(2, "Cancel", `fmx|${uid}`))]) };
  }
  if (kind !== "fmy" || !requestId) return { reply: "That button isn't one of /freemiss's." };
  const who = i.member?.user || i.user;
  const r = await spendFreeMiss(slug, who?.global_name || who?.username || "a member", { discordId: uid }, season, requestId, env);
  return { message: say(r.ok ? `Done. You used a free miss on a missed game in ${r.where}. ${r.effect} Only an admin can undo it, ${UNDO_UNTIL}.${r.late ? " The payouts are already right; the charts catch up after the next advance or an admin edit." : ""}` : r.text) };
}
