// Admin → Activity on the site (Nick, 2026-12-02: "how can we edit the Admin panel on the site to account for
// some of these things that come up so that it doesn't have to be manually fixed here"). Commissioners fix
// activity tracking themselves instead of a code change per league:
//  - Change a team's user: a new user from a week on; the old user's games before it stay his (forced included),
//    his numbers freeze; a returning user can bring his past seasons (EML's Duffman, NCL's Lee, EML's Mega).
//  - CPU teams: a team that was a CPU from a week (to a week, or still): its side counts for no one (EML's Bucs Week 6).
//  - Fix one game: each side played, missed, or counts for no one.
//  - Past seasons: the league's sheet, editable (rows, games and misses per season, columns), each row linkable
//    to the user's EA gamertag.
//  - Users (Nick, 2026-12-02: "include username associated with the teams and nicknames or other names like people
//    first names … admins can edit or change those too"): every user's name and gamertag; renaming is display only.
//  - Free misses (Nick, 2026-12-30): prizes that each cancel a miss for the payout and the No Miss streak
//    (activityPayouts/freeMisses.ts). Granted and removed here; what's still held shows here too.
//  - A held free miss put on an old miss (freeMiss.ts), for a member; and undoing one, which only admins can.
//  - Playoffs: how playoff games count for activity (leagues.settings.activityPlayoffs; picked on the panel's Activity tab).
//  - Final season of the cycle: it has no payout, and once it's over the free misses still held clear earlier misses (numbers only).
// Everything is saved in leagues.settings.activity.admin (activity.ts reads it), logged, noted in
// #activity-tracker-week, and the counts and charts are redone right away.
import type { Game, LeagueData, Team } from "@/lib/league/types";
import { getLeagueData } from "@/lib/league/load";
import { weekTitle } from "@/lib/league/derive";
import { leagueBySlug } from "./links";
import { grantsOf, isGrant, isSpend, MAX_FREE, spendsOf, type FreeGrant, type FreeSpend } from "@/lib/activityPayouts/freeMisses";
import { outside, seasonName, spendAdds, spendEffect, spendEnv, spendFreeMiss, type Outside } from "./freeMiss";
import { PAYMENT_BUSY, paidSpends, payoutLock } from "@/lib/activityPayouts/paidOn";
import { activityAdminRun, activityView, chartFree, finalSeasonChoices, freeEntries, PLAYOFF_RULE, readActivity, seasonList, type ActivityAdmin, type ActivityState, type PlayoffChoice, type Sheet, type SheetRow, type Written } from "./activity";
import { LOCK_UNREAD } from "./lock";

const MAX_WEEK = 23; // stage-1 weeks: regular season 0–17, playoffs after

export type ActivityAdminData = {
  year: number;
  current: string;
  weeks: { w: number; label: string }[];
  teams: { abbr: string; name: string; user: string | null; person: string; earlier: string[] }[];
  sheet: Sheet | null;
  sheetFromCode: boolean;
  changes: (NonNullable<ActivityAdmin["changes"]>[number] & { label: string })[];
  cpu: (NonNullable<ActivityAdmin["cpu"]>[number] & { label: string })[];
  fixes: (NonNullable<ActivityAdmin["fixes"]>[number] & { label: string })[];
  users: { key: string; name: string; tag: string | null; team: string; renamed: boolean }[];
  /** Every EA gamertag seen in this league's tracking (for linking sheet rows). */
  tags: string[];
  games: { id: number; w: number; final: boolean; score: string | null; sides: { abbr: string; who: string | null; s: "P" | "M" | null; fix: "P" | "M" | "none" | null }[] }[];
  log: NonNullable<ActivityAdmin["log"]>;
  /** How playoff games count for activity. */
  playoffs: PlayoffChoice;
  free: {
    /** Who can be granted one. */
    people: { key: string; name: string; team: string }[];
    /** over: its playoffs are done, so a grant can be for that season alone. */
    seasons: { year: number; label: string; over: boolean }[];
    /** used, left: null when they couldn't be worked out (`note` says so). bad: a saved entry that can't be read, listed so it
     *  can be removed. */
    grants: { at: string; by: string; name: string; label: string; count: number; applies: string; used: string | null; left: number | null; bad?: boolean }[];
    /** Who's holding one, with the seasons it could be used on. grant, person: what the spend comes out of. */
    holders: { grant: string; person: string; name: string; held: number; /** effect: what using one there does, for the confirm. */ open: { year: number; label: string; misses: number; lowered?: true; effect: string }[] }[];
    /** Free misses put on old misses. state: covering a miss, or held again (nothing left there to cover), or undone; "" when it
     *  couldn't be worked out. */
    spends: { id: string; name: string; season: string; by: string; at: string; state: "covering" | "held" | "released" | "undone" | ""; bad?: boolean }[];
    note: string;
    final: (NonNullable<ActivityAdmin["finalSeason"]> & { label: string }) | null;
    finalChoices: { year: number; label: string }[];
  };
};

const wkLabel = (d: LeagueData, w: number) => weekTitle(d, 1, w);
const teamBy = (d: LeagueData, abbr: string) => d.teams.find((t) => t.abbr === abbr);

/** Everything the Admin → Activity page shows. Null when /activitychannels hasn't been run. */
export async function activityAdminData(slug: string): Promise<ActivityAdminData | null> {
  const [lg, d] = await Promise.all([leagueBySlug(slug), getLeagueData(slug)]);
  const st = lg ? readActivity(lg) : null;
  if (!st || !d) return null;
  const year = d.season.year;
  const stage1 = d.games.filter((g) => g.stage === 1 && g.home && g.away);
  const maxW = Math.max(d.season.stage === 1 ? d.season.week : 0, ...stage1.map((g) => g.week), 17);
  const weeks = Array.from({ length: Math.min(maxW, MAX_WEEK) + 1 }, (_, w) => ({ w, label: wkLabel(d, w) }));
  const curWk = activityView.wkOf(d.season.stage, d.season.week);
  // EA users counted on each team this season (the "earlier user" choices for a user change)
  const seen = new Map<number, Set<string>>();
  for (const r of Object.values(st.games)) for (const [tid, x] of Object.entries(r.by)) {
    if (!seen.has(Number(tid))) seen.set(Number(tid), new Set());
    seen.get(Number(tid))!.add(x.u);
  }
  const teams = [...d.teams].sort((a, b) => a.abbr.localeCompare(b.abbr)).map((t) => ({
    abbr: t.abbr, name: `${t.city} ${t.name}`, user: t.user || null,
    person: t.user || st.admin?.changes?.some((c) => c.team === t.abbr) ? activityView.personOf(st, d, t.id, t.user || "", curWk).name : "CPU",
    earlier: [...(seen.get(t.id) || [])].filter(Boolean),
  }));
  const start = Number(st.start.split(":")[0]) === 1 ? Number(st.start.split(":")[1]) : 0;
  const cur = d.season.stage === 1 ? d.season.week : d.season.stage > 1 ? MAX_WEEK : -1;
  const games = stage1.filter((g) => g.week >= start && g.week <= cur).sort((a, b) => a.week - b.week || a.id - b.id).map((g) => {
    const rec = st.games[String(g.id)];
    return {
      id: g.id, w: g.week, final: Boolean(g.final), score: g.final ? `${g.as}–${g.hs}` : null,
      sides: [g.away, g.home].map((id) => {
        const t = d.teams.find((x) => x.id === id)!;
        const x = rec?.by[String(id)];
        const fix = (st.admin?.fixes || []).find((f) => f.game === String(g.id) && f.year === year && f.team === t.abbr)?.s ?? null;
        return { abbr: t?.abbr ?? "?", who: x ? activityView.personOf(st, d, id, x.u, rec!.wk).name : null, s: x && activityView.countsSide(st, rec!.wk, x.s) ? x.s : null, fix };
      }),
    };
  });
  const free = await freeData(lg!.id, st, d, lg!.settings);
  const gameName = (id: string) => { const g = d.games.find((x) => String(x.id) === id); return g ? `${teamAbbr(d, g.away)} @ ${teamAbbr(d, g.home)} · ${wkLabel(d, g.week)}` : `game ${id}`; };
  return {
    year, current: `${year} ${d.season.title}`, weeks, teams,
    sheet: activityView.sheetOf(st), sheetFromCode: !st.admin?.sheet && Boolean(st.seed),
    changes: (st.admin?.changes || []).map((c) => ({ ...c, label: `${c.team} → ${c.name} from ${c.year} ${wkLabel(d, c.week)}${c.before ? ` (earlier games: ${c.before})` : ""}` })),
    cpu: (st.admin?.cpu || []).map((c) => ({ ...c, label: `${c.team} CPU ${c.year} ${wkLabel(d, c.from)}${c.to == null ? " on" : c.to === c.from ? " only" : ` to ${wkLabel(d, c.to)}`}` })),
    fixes: (st.admin?.fixes || []).map((f) => ({ ...f, label: `${gameName(f.game)} · ${f.team}: ${f.s === "P" ? "played" : f.s === "M" ? "missed" : "doesn't count"}` })),
    games, log: st.admin?.log || [], free, playoffs: st.playoffRule ?? "all",
    users: activityView.cycleRows(d, st).rows.filter((r) => r.key).map((r) => ({ key: r.key!, name: r.user, tag: r.tag ?? null, team: r.teamAbbr, renamed: Boolean(st.admin?.display?.[r.key!]) }))
      .sort((a, b) => a.team.localeCompare(b.team) || a.name.localeCompare(b.name)),
    tags: [...new Set([...d.teams.map((t) => t.user), ...Object.values(st.owners || {}), ...Object.values(st.games).flatMap((r) => Object.values(r.by).map((x) => x.u))]
      .filter((x): x is string => Boolean(x)))].sort((a, b) => a.localeCompare(b)),
  };
}

/** Everyone on the activity charts, and every user on a team now (someone new has no games yet, and can still be granted one). */
function freePeople(st: ActivityState, d: LeagueData): ActivityAdminData["free"]["people"] {
  const out = new Map(activityView.cycleRows(d, st).rows.filter((r) => r.key).map((r) => [r.key!, { key: r.key!, name: r.user, team: r.teamAbbr }]));
  const curWk = activityView.wkOf(d.season.stage, d.season.week);
  for (const t of d.teams) {
    if (!t.user) continue;
    const p = activityView.personOf(st, d, t.id, t.user, curWk);
    if (!out.has(p.key)) out.set(p.key, { key: p.key, name: p.name, team: t.abbr });
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** The EA accounts known to be `key`'s for a grant: the ones listed under it in `year` (none, when it's listed there and whose
 *  account that was can't be told), else its team's user now, else its latest ones. */
function accountsOf(st: ActivityState, d: LeagueData, key: string, year: number): string[] {
  const listed = freeEntries(st, d).filter((e) => e.key === key);
  const there = listed.filter((e) => e.year === year);
  if (there.length) return [...new Set(there.flatMap((e) => e.tags))];
  const under = listed.filter((e) => e.tags.length).sort((a, b) => b.year - a.year);
  const curWk = activityView.wkOf(d.season.stage, d.season.week);
  const team = d.teams.find((t) => t.user && activityView.personOf(st, d, t.id, t.user, curWk).key === key);
  return team?.user ? [team.user.toLowerCase()] : under[0]?.tags ?? [];
}

/** The saved free miss entries as they are, readable or not. */
function savedGrants(A: ActivityAdmin | undefined): unknown[] {
  const raw: unknown = A?.freeMisses;
  return raw == null ? [] : Array.isArray(raw) ? raw : [raw];
}

/** The saved spends as they are, readable or not. */
function savedSpends(A: ActivityAdmin | undefined): unknown[] {
  const raw: unknown = A?.freeSpends;
  return raw == null ? [] : Array.isArray(raw) ? raw : [raw];
}

async function freeData(leagueId: string, st: ActivityState, d: LeagueData, settings: Record<string, unknown> | null | undefined): Promise<ActivityAdminData["free"]> {
  const seasons = seasonList(st), finalChoices = finalSeasonChoices(st);
  const label = (year: number) => [...seasons, ...finalChoices].find((s) => s.year === year)?.label ?? String(year);
  const { ledger, note } = await chartFree(leagueId, st, d);
  const grants = savedGrants(st.admin).map((g, i) => {
    if (!isGrant(g)) return { at: `bad:${i}`, by: "", name: "Unreadable entry", label: "No free misses are counted while it's saved.", count: 0, applies: "—", used: null, left: null, bad: true };
    const use = ledger?.grants.find((x) => x.grant === g);
    const list = (by: Record<number, number>, how: string) => Object.entries(by).map(([y, n]) => `${n} in ${label(Number(y))}${how}`);
    return {
      at: g.at, by: g.by, name: g.name, label: g.label, count: g.count,
      applies: g.onward ? `${label(g.season)} on` : `${label(g.season)} only`,
      used: use ? [...list(use.used, ""), ...list(use.spent, " (old miss)"), ...list(use.end, " (cycle end, no pay)")].join(", ") : null,
      left: use ? use.left : null,
    };
  });
  const final = st.admin?.finalSeason;
  const over = (year: number) => year < d.season.year || (year === d.season.year && d.season.stage >= 2);
  // what each use would add is by the payments made: read once, for whoever holds one
  const held = ledger?.holders() ?? [];
  const read = held.some((h) => h.open.length) ? await outside(leagueId, spendEnv) : null;
  const effect = (grant: string, person: string, year: number) => spendEffect(st, year, read ? spendAdds(st, d, settings, read, { grant, person }, year) : null);
  const holders = held.map((h) => ({
    grant: h.from.at, person: h.from.person, name: h.name, held: h.held, open: h.open.map((x) => ({ ...x, label: label(x.year), effect: effect(h.from.at, h.from.person, x.year) })),
  })).sort((a, b) => a.name.localeCompare(b.name));
  // one entry that can't be read and none are counted, so the others' state can't be told
  const readable = savedSpends(st.admin).every(isSpend);
  const spends = savedSpends(st.admin).map((x, i): ActivityAdminData["free"]["spends"][number] => {
    if (!isSpend(x)) return { id: `bad:${i}`, name: "Unreadable entry", season: "No used free misses are counted while it's saved; grants still are.", by: "", at: "", state: "", bad: true };
    const state = x.undone ? "undone" as const : x.released ? "released" as const : !ledger || !readable ? "" as const : ledger.covering.has(x.id) ? "covering" as const : "held" as const;
    return { id: x.id, name: x.name, season: label(x.season), by: x.by, at: x.at, state };
  }).reverse();
  return { people: freePeople(st, d), seasons: seasons.map((s) => ({ ...s, over: over(s.year) })), grants, holders, spends, note, final: final ? { ...final, label: label(final.year) } : null, finalChoices };
}

const teamAbbr = (d: LeagueData, id: number) => d.teams.find((t) => t.id === id)?.abbr ?? "?";
/** This season's stage-1 games of a team (optionally from/to weeks): recounted after an edit. */
const teamGames = (d: LeagueData, t: Team, from = 0, to = 99) =>
  d.games.filter((g: Game) => g.stage === 1 && (g.home === t.id || g.away === t.id) && g.week >= from && g.week <= to).map((g) => String(g.id));
const dirty = (st: ActivityState, ids: string[]) => { st.admin!.dirty = [...new Set([...(st.admin!.dirty || []), ...ids])]; };
const int = (x: unknown) => (x === "" || x == null ? NaN : Math.floor(Number(x)));
const clean = (x: unknown, max = 40) => String(x ?? "").replace(/[`*_~|<>@#]/g, "").trim().slice(0, max);

/** The old user of a team before a week: the EA user on its latest played (not forced) game before then,
 *  else on any counted game before then, else the last EA user seen on the team. */
function defaultBefore(st: ActivityState, d: LeagueData, t: Team, week: number): string | null {
  const recs = Object.values(st.games).map((r) => ({ r, w: Number(r.wk.split(":")[1]), s: Number(r.wk.split(":")[0]) }))
    .filter((x) => x.s === 1 && x.w < week && x.r.by[String(t.id)]).sort((a, b) => b.w - a.w);
  return recs.find((x) => x.r.how === "played")?.r.by[String(t.id)].u || recs[0]?.r.by[String(t.id)].u || st.owners?.[String(t.id)] || t.user || null;
}

export const UNDO_PAID = "A payment already included the pay or streak bonus this free miss added, so it can't be undone.";
export const GRANT_PAID = "A payment already included the pay or streak bonus a free miss from this grant added, so it can't be removed.";
export const PAID_UNCHECKED = "Couldn't check the payments just now, so nothing was changed. Try again in a minute.";
export const ENTRY_UNREAD = "A saved free miss entry can't be read, so the payments can't be checked and nothing was changed. Remove that entry first.";

/** A playoff choice sent by the panel, or undefined. */
const playoffPick = (x: unknown) => (typeof x === "string" && Object.hasOwn(PLAYOFF_RULE, x) ? (x as PlayoffChoice) : undefined);

/** POST { action: "activity", op, ... } from the admin panel. */
export async function activityAdminAction(slug: string, by: string, b: Record<string, unknown>): Promise<{ ok: boolean; text: string }> {
  const op = String(b.op || "");
  // needs the members and payments as well, so it goes its own way (freeMiss.ts)
  if (op === "spend") return spendFreeMiss(slug, by, { grant: String(b.grant || ""), person: String(b.person || "") }, int(b.season), crypto.randomUUID());
  // taking a used free miss back (or its grant away) is refused once a payment has included what it added: the members and
  // payments are read, and the change saved, under the payment lock, so no bonus top-up is taken meanwhile (a Pay isn't held off)
  const takesBack = op === "unspend" || op === "unfree";
  let read: Outside | null = null, settings: Record<string, unknown> = {};
  /** Why those spends can't be taken back, or "". */
  const whyNot = (st: ActivityState, d: LeagueData, ids: string[], paid: string) => {
    if (!ids.length) return "";
    // trying again won't help with this one
    try { grantsOf(st.admin?.freeMisses); spendsOf(st.admin?.freeSpends); }
    catch { return ENTRY_UNREAD; }
    if (!read) return PAID_UNCHECKED;
    try { return paidSpends({ slug, st, d, settings, ...read, ids }).size ? paid : ""; }
    catch (e) {
      console.error("activity: whether a used free miss was paid for couldn't be told", slug, (e as Error).message);
      return PAID_UNCHECKED;
    }
  };
  return activityAdminRun(slug, by, (st, d) => {
    const A = st.admin!;
    const year = d.season.year;
    const at = new Date().toISOString();
    switch (op) {
      case "change": {
        const t = teamBy(d, String(b.team || ""));
        const week = int(b.week) - 1;
        const name = clean(b.name);
        if (!t) return { error: "Pick the team." };
        if (!(week >= 0 && week <= MAX_WEEK)) return { error: "Pick the new user's first week." };
        if (!name) return { error: "Type the new user's name." };
        const before = clean(b.before, 64) || defaultBefore(st, d, t, week);
        if (before && before.toLowerCase() === name.toLowerCase()) return { error: "That's the same user." };
        const c: NonNullable<ActivityAdmin["changes"]>[number] = { team: t.abbr, year, week, name, before, ea: null, at, by };
        // EA already shows someone other than the old user on the team: that's the new user's account
        if (t.user && (!before || t.user.toLowerCase() !== before.toLowerCase())) { c.ea = t.user; (A.names ||= {})[t.user.toLowerCase()] = name; }
        A.changes = [...(A.changes || []).filter((x) => !(x.team === t.abbr && x.year === year && x.week === week)), c];
        // the team isn't a CPU from the new user's week on
        A.cpu = (A.cpu || []).flatMap((x) => {
          if (x.team !== t.abbr || x.year !== year || (x.to != null && x.to < week)) return [x];
          return x.from < week ? [{ ...x, to: week - 1 }] : [];
        });
        const sheet = (A.sheet ||= activityView.sheetOf(st) ? structuredClone(activityView.sheetOf(st)!) : undefined);
        // the old user's sheet row: he's gone, his numbers stay under his name
        if (sheet && before) for (const r of sheet.rows) if (r.ea && r.ea.toLowerCase() === before.toLowerCase()) r.left = true;
        // a returning user's past seasons
        const past = b.past as { games?: unknown[]; misses?: unknown[] } | undefined;
        let pastText = "";
        if (past && Array.isArray(past.misses) && past.misses.some((m) => String(m ?? "") !== "")) {
          if (!sheet?.seasons.length) return { error: "This league has no past seasons yet: add them under Past seasons first." };
          const misses = sheet.seasons.map((_, k) => Math.max(0, int(past.misses?.[k]) || 0));
          const games = sheet.seasons.map((_, k) => { const g = int(past.games?.[k]); return Number.isFinite(g) ? Math.max(0, g) : 0; });
          if (misses.some((m, k) => m > games[k])) return { error: "Misses can't be more than games in a season." };
          const row: SheetRow = { name, team: t.abbr, ea: c.ea || null, misses, games };
          sheet.rows = [...sheet.rows.filter((r) => r.name.toLowerCase() !== name.toLowerCase()), row];
          pastText = ` Past seasons added: ${sheet.seasons.map((s, k) => `${s} ${games[k]} games, ${misses[k]} missed`).join("; ")}.`;
        }
        dirty(st, teamGames(d, t));
        return `**${t.abbr}**'s user is **${name}** from ${year} ${wkLabel(d, week)} on${before ? `; games before that count for ${before}, whose numbers freeze` : ""}.${pastText}`;
      }
      case "unchange": {
        const c = (A.changes || []).find((x) => x.at === b.at);
        if (!c) return { error: "That change is already gone." };
        A.changes = (A.changes || []).filter((x) => x !== c);
        if (c.ea && !A.changes.some((x) => x.ea === c.ea) && A.names) delete A.names[c.ea.toLowerCase()];
        const t = teamBy(d, c.team);
        if (t && c.year === year) dirty(st, teamGames(d, t));
        return `Removed the user change ${c.team} → ${c.name} (${c.year} ${wkLabel(d, c.week)}).`;
      }
      case "cpu": {
        const t = teamBy(d, String(b.team || ""));
        const from = int(b.from) - 1;
        const to = b.to === "" || b.to == null ? null : int(b.to) - 1;
        if (!t) return { error: "Pick the team." };
        if (!(from >= 0 && from <= MAX_WEEK) || (to != null && !(to >= from && to <= MAX_WEEK))) return { error: "Pick the weeks (the last week can't be before the first)." };
        A.cpu = [...(A.cpu || []), { team: t.abbr, year, from, to, at, by }];
        dirty(st, teamGames(d, t, from, to ?? 99));
        return `**${t.abbr}** was a CPU ${to == null ? `from ${wkLabel(d, from)} on` : to === from ? `in ${wkLabel(d, from)}` : `from ${wkLabel(d, from)} to ${wkLabel(d, to)}`}: its games count for no one on its side.`;
      }
      case "uncpu": {
        const c = (A.cpu || []).find((x) => x.at === b.at);
        if (!c) return { error: "That's already gone." };
        A.cpu = (A.cpu || []).filter((x) => x !== c);
        const t = teamBy(d, c.team);
        if (t && c.year === year) dirty(st, teamGames(d, t, c.from, c.to ?? 99));
        return `${c.team} isn't marked CPU from ${wkLabel(d, c.from)} any more.`;
      }
      case "fix": {
        const g = d.games.find((x) => String(x.id) === String(b.game));
        const t = g ? d.teams.find((x) => x.abbr === b.team && (x.id === g.home || x.id === g.away)) : undefined;
        const s = String(b.s || "");
        if (!g || !t || g.stage !== 1) return { error: "Pick a regular season or playoff game and a team in it." };
        if (!["P", "M", "none", "auto"].includes(s)) return { error: "Pick played, missed, doesn't count or automatic." };
        A.fixes = (A.fixes || []).filter((f) => !(f.game === String(g.id) && f.year === year && f.team === t.abbr));
        if (s !== "auto") A.fixes.push({ game: String(g.id), year, team: t.abbr, s: s as "P" | "M" | "none", at, by });
        dirty(st, [String(g.id)]);
        const name = `${teamAbbr(d, g.away)} @ ${teamAbbr(d, g.home)} (${wkLabel(d, g.week)})`;
        const rule = activityView.ruleFor(st, activityView.wkOf(g.stage, g.week));
        const off = !rule.played && !rule.missed ? " Playoff games don't count for activity right now, so this changes no count."
          : s === "P" && !rule.played ? " Playoff games played don't count for activity right now, so this adds no game played."
            : s === "M" && !rule.missed ? " Playoff misses don't count for activity right now, so this adds no miss." : "";
        return (s === "auto" ? `${name}: ${t.abbr}'s side counts the usual way again.` : `${name}: ${t.abbr}'s side is set to **${s === "P" ? "played" : s === "M" ? "missed" : "doesn't count"}**.`) + off;
      }
      case "sheet": {
        const raw = b.sheet as Partial<Sheet> | undefined;
        const seasons = Array.isArray(raw?.seasons) ? raw!.seasons.map((x) => clean(x, 24)).filter(Boolean) : [];
        const per = int(raw?.gamesPerSeason) || 17;
        if (seasons.length > 12) return { error: "Up to 12 past seasons." };
        if (!(per > 0 && per <= 25)) return { error: "Games per season must be 1–25." };
        const rows: SheetRow[] = [];
        for (const r of Array.isArray(raw?.rows) ? raw!.rows : []) {
          const name = clean(r?.name);
          if (!name) continue;
          const games = seasons.map((_, k) => { const g = int(r.games?.[k]); return Number.isFinite(g) ? Math.max(0, Math.min(g, 25)) : per; });
          const misses = seasons.map((_, k) => Math.max(0, int(r.misses?.[k]) || 0));
          if (misses.some((m, k) => m > games[k])) return { error: `${name}: misses can't be more than games in a season.` };
          rows.push({ name, team: clean(r.team, 4).toUpperCase(), ea: r.ea ? String(r.ea).slice(0, 64) : null, misses, games, ...(r.left ? { left: true } : {}) });
        }
        const dupe = rows.find((r, i) => rows.findIndex((x) => x.name.toLowerCase() === r.name.toLowerCase()) !== i);
        if (dupe) return { error: `${dupe.name} is on the sheet twice.` };
        A.sheet = { seasons, gamesPerSeason: per, rows };
        return `Past seasons saved: ${rows.length} user${rows.length === 1 ? "" : "s"}, ${seasons.length ? seasons.join(", ") : "no seasons"}.`;
      }
      case "rename": {
        // the name shown for a user on the charts and totals (display only)
        const key = String(b.key || "");
        const person = activityView.cycleRows(d, st).rows.find((r) => r.key === key);
        if (!person) return { error: "That user isn't on the activity charts." };
        const name = clean(b.name);
        const was = person.user;
        A.display = { ...(A.display || {}) };
        if (name) A.display[key] = name; else delete A.display[key];
        return name ? `**${was}** now shows as **${name}**${person.tag ? ` (${person.tag})` : ""}.` : `**${was}** goes back to his usual name.`;
      }
      case "free": {
        // not through clean(): it strips the _ a gamertag key can hold
        const who = freePeople(st, d).find((p) => p.key === String(b.person || ""));
        const count = int(b.count);
        const label = clean(b.label);
        const season = seasonList(st).find((s) => s.year === int(b.season));
        const onward = b.onward === true;
        try { grantsOf(A.freeMisses); }
        catch { return { error: "The free miss grants saved now can't be read, so nothing was added. Remove the unreadable entry first." }; }
        if (!who) return { error: "Pick the user." };
        if (!(count >= 1 && count <= MAX_FREE)) return { error: `Free misses must be 1–${MAX_FREE}.` };
        if (!label) return { error: "Say what they're for (e.g. Vibes Wheel)." };
        if (!season) return { error: "Pick the season." };
        A.freeMisses = [...(A.freeMisses || []), { person: who.key, tags: accountsOf(st, d, who.key, season.year), name: who.name, count, label, season: season.year, onward, at, by }];
        return `**${who.name}** gets ${count} free miss${count === 1 ? "" : "es"} (${label}) for ${season.label} ${onward ? "on" : "only"}.`;
      }
      case "unfree": {
        const list = savedGrants(A);
        // an entry that can't be read has no id of its own: its place in the list, and only while it still can't be read
        const i = list.findIndex((x, k) => (isGrant(x) ? x.at === b.at : b.at === `bad:${k}`));
        if (i < 0) return { error: "That's already gone." };
        const g = list[i];
        const stays = isGrant(g) ? whyNot(st, d, savedSpends(A).filter(isSpend).filter((s) => !s.undone && !s.released && s.grant === g.at && s.person === g.person).map((s) => s.id), GRANT_PAID) : "";
        if (stays) return { error: stays };
        A.freeMisses = list.filter((_, k) => k !== i) as FreeGrant[];
        if (!isGrant(g)) return "Removed an unreadable free miss entry.";
        return `Removed ${g.name}'s ${g.count} free miss${g.count === 1 ? "" : "es"} (${g.label}).`;
      }
      case "unspend": {
        const list = savedSpends(A);
        const i = list.findIndex((x, k) => (isSpend(x) ? x.id === b.id && !x.undone : b.id === `bad:${k}`));
        if (i < 0) return { error: "That's already undone or gone." };
        const x = list[i];
        if (!isSpend(x)) { A.freeSpends = list.filter((_, k) => k !== i) as FreeSpend[]; return "Removed an unreadable entry from the used free misses."; }
        const paid = whyNot(st, d, [x.id], UNDO_PAID);
        if (paid) return { error: paid };
        // kept, marked: who did what stays on record
        A.freeSpends = list.map((s, k) => (k === i ? { ...x, undone: { at, by } } : s)) as FreeSpend[];
        return `Undid **${x.name}**'s free miss on ${seasonName(st, x.season)}: it's theirs to use again.`;
      }
      case "final": {
        if (b.season === "" || b.season == null) {
          if (!A.finalSeason) return { error: "No final season is marked." };
          delete A.finalSeason;
          return "No season is marked as the cycle's last now.";
        }
        const season = finalSeasonChoices(st).find((s) => s.year === int(b.season));
        if (!season) return { error: "Pick the season." };
        A.finalSeason = { year: season.year, at, by };
        return `**${season.label}** (${season.year}) is marked as the cycle's final season: it has no payout, and once it's over, free misses still held clear earlier misses (numbers only).`;
      }
      case "playoffs": {
        const choice = playoffPick(b.choice);
        if (!choice) return { error: "Pick how playoff games count." };
        if (choice === (st.playoffRule ?? "all")) return { error: "That's already how playoff games count. Reload the page." };
        if (choice === "all") delete st.playoffRule; else st.playoffRule = choice;
        return PLAYOFF_RULE[choice].saved;
      }
      default:
        return { error: "Unknown activity action." };
    }
  }, undefined, takesBack ? (lg, write) => payoutLock<Written>(lg.id, { error: PAYMENT_BUSY }, async () => {
    settings = lg.settings || {};
    read = await outside(lg.id, spendEnv);
    return write();
  }, { error: LOCK_UNREAD }) : undefined, op === "playoffs" ? { playoffs: playoffPick(b.choice) } : {});
}
