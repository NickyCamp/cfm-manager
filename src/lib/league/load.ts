// Loads a league's row and its data file for the league pages.
// The data file lives in public storage (league-data/<slug>/data.json.gz) and
// is kept in memory and re-checked at most once a minute (storageCache.ts).

import type { PropCalibration } from "./propCal";
import { dropCopiedLines, fixLineTeams } from "./lineTeams";
import { cache } from "react";
import { gunzipSync } from "node:zlib";
import fs from "node:fs";
import path from "node:path";
import { storageObject } from "@/lib/storageCache";
import { supabaseAdmin, supabaseUser } from "@/lib/supabase/server";
import type { LeagueData } from "./types";
import { abilityKey, eligibleAbilities, findAbility } from "./abilities";
import { KNOWN_LEAGUE_CAPS, leagueCap, projectedLeagueCap, CAP_GROWTH_PER_YEAR } from "./cap";
import { askCalibration, loggedExtensions } from "./recommend";
import { attachExtensions, attachRestructures, type LeagueHistory } from "./history";
import { attachScreens } from "./screens";
import type { SeasonArchive } from "./seasons";
import { mapSeedPlayers, pastSeasonData, type SeasonSeed, type SeasonStats } from "./seasonStats";
import type { CycleLeagueSource, CycleSeasonSnapshot } from "./abilityRecommenderData";
import { PREV_SEEDS } from "./prev-seasons";
import { auditRulesOf, type AuditRules } from "./audit";
import { applySimSeen } from "./simSeen";

export type LeagueRow = {
  id: string; slug: string; name: string; console: string;
  last_sync_status: string | null; last_synced_at: string | null;
};

export const getLeagueRow = cache(async (slug: string): Promise<LeagueRow | null> => {
  if (process.env.LOCAL_LEAGUE_DATA) {
    const f = `${process.env.LOCAL_LEAGUE_DATA}/${slug}.json`;
    const mtime = fs.existsSync(f) ? fs.statSync(f).mtime.toISOString() : new Date().toISOString();
    return { id: "local", slug, name: slug.toUpperCase(), console: "ps5", last_sync_status: "synced", last_synced_at: mtime };
  }
  const sb = await supabaseUser();
  const { data } = await sb
    .from("leagues")
    .select("id, slug, name, console, last_sync_status, last_synced_at")
    .eq("slug", slug)
    .maybeSingle();
  return data;
});

const memo = new Map<string, { at: number; data: LeagueData | null }>();
const TTL_MS = 60_000;

async function fetchJson<T>(slug: string, file: string): Promise<T | null> {
  // Local development: LOCAL_LEAGUE_DATA=/path/to/dir with <slug>.json (and <slug>.history.json) files.
  const local = process.env.LOCAL_LEAGUE_DATA;
  if (local) {
    const f = `${local}/${slug}${file === "data" ? "" : `.${file}`}.json`;
    return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : null;
  }
  // Kept in memory and re-checked once a minute with If-Modified-Since (storageCache.ts), so an
  // unchanged file isn't downloaded again: these re-downloads used up Supabase's free egress.
  const obj = await storageObject("league-data", `${slug}/${file}.json.gz`, { public: true });
  if (!obj) return null;
  const buf = obj.buf;
  // Storage may already have undone the gzip on the way out; handle both.
  const text = buf[0] === 0x1f && buf[1] === 0x8b ? gunzipSync(buf).toString("utf8") : buf.toString("utf8");
  return JSON.parse(text) as T;
}

const seasonsMemo = new Map<string, { at: number; data: SeasonArchive | null }>();

/** Every season's scores the worker has kept (league-data/<slug>/seasons.json.gz). */
export const getLeagueSeasons = cache(async (slug: string): Promise<SeasonArchive | null> => {
  const hit = seasonsMemo.get(slug);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.data;
  try {
    const data = await fetchJson<SeasonArchive>(slug, "seasons");
    seasonsMemo.set(slug, { at: Date.now(), data });
    return data;
  } catch (e) {
    console.error("league seasons load failed", slug, e);
    return hit?.data ?? null;
  }
});

const statsMemo = new Map<string, { at: number; data: SeasonStats | null }>();

/** One season's player stats (league-data/<slug>/stats-<year>.json.gz, seasonStats.ts), cached a minute. */
export const getSeasonStats = cache(async (slug: string, year: number): Promise<SeasonStats | null> => {
  const k = `${slug}:${year}`;
  const hit = statsMemo.get(k);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.data;
  try {
    const data = await fetchJson<SeasonStats>(slug, `stats-${year}`);
    statsMemo.set(k, { at: Date.now(), data });
    return data;
  } catch (e) {
    console.error("league season stats load failed", slug, year, e);
    return hit?.data ?? null;
  }
});

/** The years with saved scores or stats other than the current season, newest first. */
export async function pastYears(slug: string, d: LeagueData): Promise<number[]> {
  const arc = await getLeagueSeasons(slug);
  return Object.keys(arc?.seasons ?? {}).map(Number).filter((y) => y && y !== d.season.year).sort((a, b) => b - a);
}

/** A past season shaped like the current one (box scores, game logs, totals), or null if nothing was kept. */
export const getPastSeason = cache(async (slug: string, year: number): Promise<LeagueData | null> => {
  const [d, arc, stats] = await Promise.all([getLeagueData(slug), getLeagueSeasons(slug), getSeasonStats(slug, year)]);
  const season = arc?.seasons[String(year)];
  if (!d || !season || year === d.season.year) return null;
  const past = pastSeasonData(d, season, stats);
  if (stats?.partial) past.partialStats = stats.partial;
  return past;
});

const histMemo = new Map<string, { at: number; data: LeagueHistory | null }>();

/** The league's transaction log (league-data/<slug>/history.json.gz), cached a minute like the data. */
export const getLeagueHistory = cache(async (slug: string): Promise<LeagueHistory | null> => {
  const hit = histMemo.get(slug);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.data;
  try {
    const data = await fetchJson<LeagueHistory>(slug, "history");
    histMemo.set(slug, { at: Date.now(), data });
    return data;
  } catch (e) {
    console.error("league history load failed", slug, e);
    return hit?.data ?? null;
  }
});

export const getLeagueData = cache(async (slug: string): Promise<LeagueData | null> => {
  const hit = memo.get(slug);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.data;
  try {
    const [data, hist] = await Promise.all([fetchJson<LeagueData>(slug, "data"), getLeagueHistory(slug)]);
    if (data) {
      markXFactorAbilities(data);
      attachRestructures(data, hist);
      attachExtensions(data, hist);
      attachScreens(data, slug); // after the restructures: a recording can sit under one
      // Last season's per-game numbers for early-season props: the worker keeps them from now on; leagues
      // that rolled over before that use a recovered copy (prev-seasons/).
      if (!data.prevSeason) { const seed = PREV_SEEDS[`${slug}-${data.season.year - 1}`]; if (seed) data.prevSeason = seed; }
      // A traded player's earlier weeks, sent again under his new team (lineTeams.ts).
      data.lines = dropCopiedLines(data.lines, data.games);
      // Stat lines EA re-tagged with a player's new team go back to the team he played for (lineTeams.ts).
      const lt = fixLineTeams(data, hist);
      if (lt.fixed || lt.unresolved) data.lineTeamFix = lt;
      const known = Object.fromEntries(Object.entries(KNOWN_LEAGUE_CAPS[slug] || {}).filter(([y]) => Number(y) > (data.season.capYear ?? data.season.year)));
      if (Object.keys(known).length) data.knownCaps = known;
      // Contract asks follow what this league's players were actually extended at (recommend.ts, 2026-11-24).
      try {
        const cy = data.season.capYear ?? data.season.year, base = leagueCap(data.teams);
        const capAt = (y: number) => (y >= cy ? projectedLeagueCap(base, cy, y, data.knownCaps) : base - CAP_GROWTH_PER_YEAR * (cy - y));
        data.askCal = askCalibration(loggedExtensions(hist?.events), capAt);
      } catch (e) { console.error("ask calibration failed", slug, e); }
      const { awards, forced, simSeen, suspended, propCal } = await leagueOverlays(slug, data.season.year);
      if (awards) data.awardResults = awards;
      if (propCal) data.propCal = propCal;
      if (suspended) data.suspended = suspended;
      // played vs simmed EA said live for games the data file has as unknown (simSeen.ts)
      applySimSeen(data.games, simSeen);
      // /set (Nick, 2026-11-19): a forced result counts as simmed everywhere (site, audits, bets).
      for (const g of data.games) {
        const f = forced?.[String(g.id)];
        // /set disconnect: both users get a game played (activity) and its bets are voided; EA's result is kept as is
        if (f && g.stage === 1 && f.kind === "dc") { g.disconnect = true; if (f.team != null) g.disconnectWinner = f.team; }
        // /set played (Nick, 2026-11-22): EA never said, but both users played it; bets and audits treat it as played
        else if (f && g.stage === 1 && f.kind === "played") g.simmed = false;
        else if (f && g.stage === 1) { g.forced = { kind: f.kind as "win" | "loss" | "sim", team: f.team, ...(f.activity != null ? { activity: f.activity } : {}) }; g.simmed = true; }
      }
    }
    memo.set(slug, { at: Date.now(), data });
    return data;
  } catch (e) {
    console.error("league data load failed", slug, e);
    return hit?.data ?? null;
  }
});

/** Drops the cached data file so the next load picks up a change (e.g. an award winner entered). */
export function forgetLeagueData(slug: string) {
  memo.delete(slug);
}

type Forced = Record<string, { kind: "win" | "loss" | "sim" | "dc" | "played"; team?: number; activity?: number | number[] }>;
/** From leagues.settings for this season: Madden's award winners a commissioner entered (awards[year])
 *  and the results admins forced with /set (forcedGames[year]). */
/** The league's configured audit rules (leagues.settings.audit), falling back to DEFAULT_AUDIT_RULES. */
export const leagueAuditRules = cache(async (slug: string): Promise<AuditRules> => {
  if (process.env.LOCAL_LEAGUE_DATA || !process.env.SUPABASE_SERVICE_ROLE_KEY) return auditRulesOf(null);
  try {
    const { data } = await supabaseAdmin().from("leagues").select("audit:settings->audit").eq("slug", slug).maybeSingle();
    const audit = (data as { audit?: unknown } | null)?.audit;
    return auditRulesOf(audit ? { audit } : null);
  } catch (e) {
    console.error("league audit rules load failed", slug, (e as Error).message);
    return auditRulesOf(null);
  }
});

/** Madden's award winners for every season a commissioner entered them: year → market key → player id. */
export const leagueAwardsByYear = cache(async (slug: string): Promise<Record<string, Record<string, string>>> => {
  if (process.env.LOCAL_LEAGUE_DATA || !process.env.SUPABASE_SERVICE_ROLE_KEY) return {};
  try {
    // just the one key: the whole settings blob is large and this runs on every page (egress, 2026-12-07)
    const { data } = await supabaseAdmin().from("leagues").select("awards:settings->awards").eq("slug", slug).maybeSingle();
    return ((data as { awards?: Record<string, Record<string, string>> | null } | null)?.awards) ?? {};
  } catch (e) {
    console.error("league awards load failed", slug, (e as Error).message);
    return {};
  }
});

/** settings.suspensions (/suspendbet): season → stage-1 week index → player id → who and when. */
export type Suspensions = Record<string, Record<string, Record<string, { by: string; at: string }>>>;
async function leagueOverlays(slug: string, year: number): Promise<{ awards: Record<string, string> | null; forced: Forced | null; simSeen?: unknown; suspended?: Record<string, number[]>; propCal?: PropCalibration | null }> {
  if (process.env.LOCAL_LEAGUE_DATA || !process.env.SUPABASE_SERVICE_ROLE_KEY) return { awards: null, forced: null };
  try {
    // only the keys used here, not the whole settings blob (egress, 2026-12-07)
    const { data } = await supabaseAdmin().from("leagues").select("awards:settings->awards, forcedGames:settings->forcedGames, simSeen:settings->simSeen, suspensions:settings->suspensions, propCal:settings->propCalibration").eq("slug", slug).maybeSingle();
    const s = data as { awards?: Record<string, Record<string, string>> | null; forcedGames?: Record<string, Forced> | null; simSeen?: unknown; suspensions?: Suspensions | null; propCal?: PropCalibration | null } | null;
    const r = s?.awards?.[String(year)];
    const f = s?.forcedGames?.[String(year)];
    const sus = Object.fromEntries(Object.entries(s?.suspensions?.[String(year)] || {}).map(([w, ps]) => [w, Object.keys(ps).map(Number)]).filter(([, ps]) => (ps as number[]).length));
    return { awards: r && Object.keys(r).length ? r : null, forced: f && Object.keys(f).length ? f : null, simSeen: s?.simSeen, suspended: Object.keys(sus).length ? sus : undefined, propCal: s?.propCal ?? null };
  } catch (e) {
    console.error("league overlays load failed", slug, (e as Error).message);
    return { awards: null, forced: null };
  }
}

/** The two production leagues pooled together for cycle-long ability meta benchmarks. */
const CYCLE_BENCHMARK_SLUGS = ["ncl", "eml27"] as const;
const seedSnapMemo = new Map<string, CycleSeasonSnapshot[]>();

function loadLocalSeedSnapshots(slug: string, d: LeagueData): CycleSeasonSnapshot[] {
  const key = `${slug}:${d.season.year}:${d.players.length}`;
  const hit = seedSnapMemo.get(key);
  if (hit) return hit;
  const out: CycleSeasonSnapshot[] = [];
  const dir = path.join(process.cwd(), "scripts", "season-seeds");
  try {
    if (fs.existsSync(dir)) {
      const prefix = `${slug}-`;
      for (const f of fs.readdirSync(dir)) {
        if (!f.startsWith(prefix) || !f.endsWith(".json.gz")) continue;
        const seed = JSON.parse(gunzipSync(fs.readFileSync(path.join(dir, f))).toString("utf8")) as SeasonSeed;
        if (!seed.year || seed.year === d.season.year || !seed.lines?.length) continue;
        const { map } = mapSeedPlayers(seed, d.players);
        const regGames = new Set(seed.games.filter((g) => g.stage === 1 && g.week <= 17 && !g.forced && !g.disconnect).map((g) => g.id));
        const lines = seed.lines
          .filter((l) => regGames.size === 0 || regGames.has(l.g))
          .map((l) => ({ ...l, p: map.get(l.p) ?? Number(l.p) }));
        out.push({ year: seed.year, lines });
      }
    }
  } catch (e) {
    console.error("season seed load failed", slug, (e as Error).message);
  }
  seedSnapMemo.set(key, out);
  return out;
}

/** Loads cycle-long data across both production leagues (NCL + EML27) and all archived seasons. */
export const loadCycleLeagueSources = cache(async (primarySlug: string, primaryData: LeagueData): Promise<CycleLeagueSource[]> => {
  const poolSlugs: string[] = (CYCLE_BENCHMARK_SLUGS as readonly string[]).includes(primarySlug)
    ? [...CYCLE_BENCHMARK_SLUGS]
    : [primarySlug];

  const loaded = await Promise.all(poolSlugs.map(async (s): Promise<CycleLeagueSource | null> => {
    const lgData = s === primarySlug ? primaryData : await getLeagueData(s).catch(() => null);
    if (!lgData) return null;

    const years = await pastYears(s, lgData).catch(() => []);
    const pastStats = (await Promise.all(years.map((y) => getSeasonStats(s, y).catch(() => null))))
      .filter((x): x is SeasonStats => Boolean(x && x.lines?.length));

    const pastSeasons: CycleSeasonSnapshot[] = pastStats.map((st) => ({
      year: st.year,
      lines: st.lines,
      abilities: st.abilities,
      names: st.names,
    }));

    // In local dev (or if a seed year wasn't archived to storage yet), include scripts/season-seeds/<slug>-*.json.gz
    const haveYears = new Set(pastSeasons.map((x) => x.year));
    for (const snap of loadLocalSeedSnapshots(s, lgData)) {
      if (!haveYears.has(snap.year)) pastSeasons.push(snap);
    }

    return { slug: s, label: s.toUpperCase(), data: lgData, pastSeasons };
  }));

  return loaded.filter((x): x is CycleLeagueSource => Boolean(x));
});

/** EA's rank on an X-Factor ability isn't reliable (Escape Artist came through as
 *  Bronze), so an ability counts as X-Factor when it is an X-Factor ability by
 *  definition (the reference data's kind).
 *
 *  A slot's unlock overall of 0 is NOT enough on its own (2026-12-10: Sergio Hail's Nasty Streak and
 *  Run Protector, both ordinary Bronze abilities, showed as X-Factor because their slots came through
 *  with an overall of 0). It only counts for a title the reference data doesn't know, and only for
 *  an X-Factor dev player, the only kind with an X-Factor slot.
 *
 *  Bronze/Silver/Gold: EA doesn't export a usable tier (Nick, 2026-12-10: every non-X-Factor ability showed
 *  as bronze, Jalen Milroe's included), and Madden sets an ability's tier from the player's ratings anyway.
 *  So a held ability's tier is the best tier he meets the requirements for, the same check the Abilities
 *  pages use (eligibleAbilities). Where that can't say (no ratings, no slot data), EA's value or Bronze stays. */
function markXFactorAbilities(d: LeagueData) {
  for (const p of d.players) {
    const isXF = (title: string, inXFSlot: boolean) => {
      const ref = findAbility(title);
      return ref ? ref.kind === "X-Factor" : inXFSlot && p.dev === 3;
    };
    for (const a of p.abilities) {
      const slot = p.slots?.find((s) => s.title === a.title);
      if (isXF(a.title, slot?.ovr === 0 || a.tier === "X-Factor")) { a.tier = "X-Factor"; continue; }
      if (a.tier === "X-Factor") a.tier = slot?.tier && slot.tier !== "X-Factor" ? slot.tier : "Bronze";
    }
    for (const s of p.slots || []) {
      if (!s.title) continue;
      if (isXF(s.title, s.ovr === 0)) s.tier = "X-Factor";
      else if (s.tier === "X-Factor") s.tier = "Bronze";
    }
    if (p.ratings && p.slots?.length && p.abilities.some((a) => a.tier !== "X-Factor")) {
      const best = new Map(eligibleAbilities(p).filter((e) => e.tier !== "Single").map((e) => [e.ability.key, e.tier as string]));
      for (const a of p.abilities) { const t = a.tier !== "X-Factor" && best.get(abilityKey(a.title)); if (t) a.tier = t; }
      for (const s of p.slots) { const t = s.title && s.tier !== "X-Factor" && best.get(abilityKey(s.title)); if (t) s.tier = t; }
    }
  }
}
