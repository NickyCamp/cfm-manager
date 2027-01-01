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
import { correctAbilityTiers } from "./abilityTiers";
import { KNOWN_LEAGUE_CAPS, leagueCap, projectedLeagueCap, CAP_GROWTH_PER_YEAR } from "./cap";
import { askCalibration, loggedExtensions } from "./recommend";
import { attachExtensions, attachRestructures, type LeagueHistory } from "./history";
import { attachScreens } from "./screens";
import type { SeasonArchive } from "./seasons";
import { mapSeedPlayers, pastSeasonData, type SeasonSeed, type SeasonStats } from "./seasonStats";
import type { CycleLeagueSource, CycleSeasonSnapshot } from "./abilityRecommenderData";
import { PREV_SEEDS } from "./prev-seasons";
import { auditRulesOf, type AuditRules } from "./rules";
import { applyForced, applySimSeen, type ForcedGames } from "./simSeen";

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
  const { data, error } = await sb
    .from("leagues")
    .select("id, slug, name, console, last_sync_status, last_synced_at")
    .eq("slug", slug)
    .maybeSingle();
  // the page reads as "no such league" either way: say in the log which it was (a column the visitor may not read, an outage)
  if (error) console.error(`league row ${slug}: ${error.message}`);
  return data;
});

const memo = new Map<string, { at: number; data: LeagueData | null }>();
/** The last overlays read for each league season ("slug:year"), for when the next read fails (leagueOverlays). */
const lastOverlays = new Map<string, Overlays>();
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

/** The transaction log as storage has it now, for work that posts what is new in it. null: it couldn't be read. */
export async function freshLeagueHistory(slug: string): Promise<LeagueHistory | null> {
  try {
    if (!process.env.LOCAL_LEAGUE_DATA && !(await storageObject("league-data", `${slug}/history.json.gz`, { public: true, now: true }))) return null;
    return await fetchJson<LeagueHistory>(slug, "history");
  } catch (e) {
    console.error("league history couldn't be read", slug, (e as Error).message);
    return null;
  }
}

export const getLeagueData = cache(async (slug: string): Promise<LeagueData | null> => {
  const hit = memo.get(slug);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.data;
  try {
    let readFailed = false;
    const [data, hist] = await Promise.all([fetchJson<LeagueData>(slug, "data"), getLeagueHistory(slug)]);
    if (data) {
      correctAbilityTiers(data.players);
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
      const { awards, forced, simSeen, suspended, propCal, failed } = await leagueOverlays(slug, data.season.year);
      readFailed = Boolean(failed);
      // after any failed read pages may show the last flags read, but nothing that pays or grants goes by them
      if (failed) data.overlaysUnread = true;
      if (awards) data.awardResults = awards;
      if (propCal) data.propCal = propCal;
      if (suspended) data.suspended = suspended;
      // played vs simmed EA said live for games the data file has as unknown (simSeen.ts)
      applySimSeen(data.games, simSeen);
      // /set (Nick, 2026-11-19): a forced result counts as simmed everywhere (site, audits, bets).
      applyForced(data.games, forced);
    }
    // flags that couldn't be read this time aren't kept for the minute: the next load asks again
    if (!readFailed) memo.set(slug, { at: Date.now(), data });
    return data;
  } catch (e) {
    console.error("league data load failed", slug, e);
    // an old copy through an outage: pages may show it, but nothing settles, grades or pays on it
    return hit?.data ? { ...hit.data, overlaysUnread: true } : null;
  }
});

/** Whether storage confirms the league's data file right now. False: it couldn't be asked, so what getLeagueData returns may be an old
 *  copy kept through an outage. For work that mustn't act on one (activity payouts). Call it before forgetLeagueData + getLeagueData. */
export async function confirmLeagueData(slug: string): Promise<boolean> {
  if (process.env.LOCAL_LEAGUE_DATA) return true;
  try {
    return Boolean(await storageObject("league-data", `${slug}/data.json.gz`, { public: true, now: true }));
  } catch (e) {
    console.error("league data couldn't be confirmed", slug, (e as Error).message);
    return false;
  }
}

/** The league's data as storage has it now, for work that places something in time (a wheel's use-by week). null: storage couldn't be
 *  asked (or has no file), and the good copy the pages use is kept. */
export async function confirmedLeagueData(slug: string): Promise<LeagueData | null> {
  if (!(await confirmLeagueData(slug))) return null;
  forgetLeagueData(slug);
  return getLeagueData(slug);
}

/** True only when storage says there's no data file for this league (nothing synced yet). False: there is one, or it couldn't be asked. */
export async function leagueHasNoData(slug: string): Promise<boolean> {
  const local = process.env.LOCAL_LEAGUE_DATA;
  if (local) return !fs.existsSync(`${local}/${slug}.json`);
  try {
    return !(await storageObject("league-data", `${slug}/data.json.gz`, { public: true, now: true }));
  } catch (e) {
    console.error("league data couldn't be looked up", slug, (e as Error).message);
    return false;
  }
}

/** Drops the cached data file so the next load picks up a change (e.g. an award winner entered).
 *  `changed`: something in the league's settings was just written, so the last flags read (leagueOverlays) are out of date too. */
export function forgetLeagueData(slug: string, o: { changed?: boolean } = {}) {
  memo.delete(slug);
  if (o.changed) for (const k of lastOverlays.keys()) if (k.startsWith(`${slug}:`)) lastOverlays.delete(k);
}

/** The league's rules in the ability recommender's shape (rules.ts: settings.rules, else settings.audit, else the default). */
export const leagueAuditRules = cache(async (slug: string): Promise<AuditRules> => {
  if (process.env.LOCAL_LEAGUE_DATA || !process.env.SUPABASE_SERVICE_ROLE_KEY) return auditRulesOf(null);
  try {
    const { data, error } = await supabaseAdmin().from("leagues").select("rules:settings->rules,audit:settings->audit").eq("slug", slug).maybeSingle();
    if (error) console.error("league audit rules load failed", slug, error.message);
    return auditRulesOf(data as Record<string, unknown> | null);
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
    const { data, error } = await supabaseAdmin().from("leagues").select("awards:settings->awards").eq("slug", slug).maybeSingle();
    if (error) console.error("league awards load failed", slug, error.message);
    return ((data as { awards?: Record<string, Record<string, string>> | null } | null)?.awards) ?? {};
  } catch (e) {
    console.error("league awards load failed", slug, (e as Error).message);
    return {};
  }
});

/** settings.suspensions (/suspendbet): season → stage-1 week index → player id → who and when. */
type Suspensions = Record<string, Record<string, Record<string, { by: string; at: string }>>>;
/** From leagues.settings for this season: Madden's award winners a commissioner entered (awards[year]),
 *  the results admins forced with /set (forcedGames[year]) and the rest a load lays over the data file. */
type Overlays = { awards: Record<string, string> | null; forced: ForcedGames | null; simSeen?: unknown; suspended?: Record<string, number[]>; propCal?: PropCalibration | null };
/** `failed`: the read didn't work. "stale": these are the last ones read, for pages only. "unread": there are none. Either way
 *  the data is marked LeagueData.overlaysUnread. */
async function leagueOverlays(slug: string, year: number): Promise<Overlays & { failed?: "stale" | "unread" }> {
  if (process.env.LOCAL_LEAGUE_DATA || !process.env.SUPABASE_SERVICE_ROLE_KEY) return { awards: null, forced: null };
  const key = `${slug}:${year}`;
  try {
    // only the keys used here, not the whole settings blob (egress, 2026-12-07)
    const { data, error } = await supabaseAdmin().from("leagues").select("awards:settings->awards, forcedGames:settings->forcedGames, simSeen:settings->simSeen, suspensions:settings->suspensions, propCal:settings->propCalibration").eq("slug", slug).maybeSingle();
    if (error) throw new Error(error.message);
    const s = data as { awards?: Record<string, Record<string, string>> | null; forcedGames?: Record<string, ForcedGames> | null; simSeen?: unknown; suspensions?: Suspensions | null; propCal?: PropCalibration | null } | null;
    const r = s?.awards?.[String(year)];
    const f = s?.forcedGames?.[String(year)];
    const sus = Object.fromEntries(Object.entries(s?.suspensions?.[String(year)] || {}).map(([w, ps]) => [w, Object.keys(ps).map(Number)]).filter(([, ps]) => (ps as number[]).length));
    const out: Overlays = { awards: r && Object.keys(r).length ? r : null, forced: f && Object.keys(f).length ? f : null, simSeen: s?.simSeen, suspended: Object.keys(sus).length ? sus : undefined, propCal: s?.propCal ?? null };
    lastOverlays.set(key, out);
    return out;
  } catch (e) {
    console.error("league overlays load failed", slug, (e as Error).message);
    const last = lastOverlays.get(key);
    return last ? { ...last, failed: "stale" } : { awards: null, forced: null, failed: "unread" };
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
