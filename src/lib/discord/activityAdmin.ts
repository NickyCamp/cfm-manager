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
// Everything is saved in leagues.settings.activity.admin (activity.ts reads it), logged, noted in
// #activity-tracker-week, and the counts and charts are redone right away.
import type { Game, LeagueData, Team } from "@/lib/league/types";
import { getLeagueData } from "@/lib/league/load";
import { weekTitle } from "@/lib/league/derive";
import { leagueBySlug } from "./links";
import { activityAdminRun, activityView, readActivity, type ActivityAdmin, type ActivityState, type Sheet, type SheetRow } from "./activity";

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
        return { abbr: t?.abbr ?? "?", who: x ? activityView.personOf(st, d, id, x.u, rec!.wk).name : null, s: x?.s ?? null, fix };
      }),
    };
  });
  const gameName = (id: string) => { const g = d.games.find((x) => String(x.id) === id); return g ? `${teamAbbr(d, g.away)} @ ${teamAbbr(d, g.home)} · ${wkLabel(d, g.week)}` : `game ${id}`; };
  return {
    year, current: `${year} ${d.season.title}`, weeks, teams,
    sheet: activityView.sheetOf(st), sheetFromCode: !st.admin?.sheet && Boolean(st.seed),
    changes: (st.admin?.changes || []).map((c) => ({ ...c, label: `${c.team} → ${c.name} from ${c.year} ${wkLabel(d, c.week)}${c.before ? ` (earlier games: ${c.before})` : ""}` })),
    cpu: (st.admin?.cpu || []).map((c) => ({ ...c, label: `${c.team} CPU ${c.year} ${wkLabel(d, c.from)}${c.to == null ? " on" : c.to === c.from ? " only" : ` to ${wkLabel(d, c.to)}`}` })),
    fixes: (st.admin?.fixes || []).map((f) => ({ ...f, label: `${gameName(f.game)} · ${f.team}: ${f.s === "P" ? "played" : f.s === "M" ? "missed" : "doesn't count"}` })),
    games, log: st.admin?.log || [],
    users: activityView.cycleRows(d, st).rows.filter((r) => r.key).map((r) => ({ key: r.key!, name: r.user, tag: r.tag ?? null, team: r.teamAbbr, renamed: Boolean(st.admin?.display?.[r.key!]) }))
      .sort((a, b) => a.team.localeCompare(b.team) || a.name.localeCompare(b.name)),
    tags: [...new Set([...d.teams.map((t) => t.user), ...Object.values(st.owners || {}), ...Object.values(st.games).flatMap((r) => Object.values(r.by).map((x) => x.u))]
      .filter((x): x is string => Boolean(x)))].sort((a, b) => a.localeCompare(b)),
  };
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

/** POST { action: "activity", op, ... } from the admin panel. */
export async function activityAdminAction(slug: string, by: string, b: Record<string, unknown>): Promise<{ ok: boolean; text: string }> {
  const op = String(b.op || "");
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
        return s === "auto" ? `${name}: ${t.abbr}'s side counts the usual way again.` : `${name}: ${t.abbr}'s side is set to **${s === "P" ? "played" : s === "M" ? "missed" : "doesn't count"}**.`;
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
      default:
        return { error: "Unknown activity action." };
    }
  });
}
