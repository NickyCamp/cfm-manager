// Turns a pull into the league's saved files. The order is what keeps good data safe:
//   1. read every saved file this will replace (one that can't be read stops it);
//   2. check the pull is whole (check.ts);
//   3. save the transaction log, then the league data: the log holds what the data can't say again, so the data is
//      only replaced once the log has it (a failed run compares with the same old data next time and finds it again);
//   4. the past-season files.

import fs from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import { readJsonGz, type WorkerStorage } from "./files";
import { incompletePull } from "./check";
import { buildLeagueData, mergeHistory, recordGameUsers } from "../src/lib/league/build";
import { healRenumberedLog, remapHistoryTeams, remapLeagueTeams, teamIdMap } from "../src/lib/league/teamIds";
import { appendEvents, diffLeague, diffNames, dropRefound, repairBonusResetTrades, seedHistory, type LeagueHistory, type Rename } from "../src/lib/league/history";
import { withCorrectedAbilityTiers } from "../src/lib/league/abilityTiers";
import { archiveSeason, mergeArchived, type SeasonArchive } from "../src/lib/league/seasons";
import { mergeSeasonStats, mergeStatsFiles, seedSeason, type SeasonSeed, type SeasonStats } from "../src/lib/league/seasonStats";
import { resolvePortraits } from "../src/lib/league/portraits";
import { freezeWinLines } from "../src/lib/league/markets";
import { logError, stackFrames } from "../src/lib/ea/syncReport";
import { SafeError } from "../src/lib/safeError";
import type { LeagueData } from "../src/lib/league/types";

export type SaveDeps = {
  storage: WorkerStorage;
  log: (s: string) => void;
  /** Trade proposals an admin approved: their players' moves are trades. */
  approved?: Set<number>;
  /** Save even if the pull looks incomplete (MODE=force). */
  force?: boolean;
  /** Runs once the pull has passed every check, before anything of the league's is replaced. False: stop there. */
  beforeSave?: () => Promise<boolean>;
  /** After an EA team-id renumbering, runs before anything of the league's is replaced, to move what the league keeps
   *  elsewhere under team ids onto the new ones. False: stop there (the next sync sees the same renumbering and tries
   *  again; it must be safe to run twice). */
  onRenumber?: (m: Map<number, number>) => Promise<boolean>;
};

export type Built = {
  prev: LeagueData | null;
  data: LeagueData;
  /** prev and data with corrected ability tiers, for comparing them the way the site shows them. */
  fixed: { prev: LeagueData | null; data: LeagueData };
  history: LeagueHistory;
  /** EA's team-id renumbering this sync found (old id → new id); empty when none. */
  renum: Map<number, number>;
};

const gz = (value: unknown) => gzipSync(Buffer.from(JSON.stringify(value)));
const put = (storage: WorkerStorage, path: string, body: Buffer) =>
  storage.from("league-data").upload(path, body, { contentType: "application/gzip", upsert: true, cacheControl: "60" });

/** Null: nothing was saved (the reason is in the log). After the league data is saved, nothing returns null. */
export async function buildAndSave(slug: string, files: Record<string, unknown>, deps: SaveDeps): Promise<Built | null> {
  const { storage, log } = deps;
  let built: Built;
  let seasons: SavedSeasons | null;
  try {
    let prev = await readJsonGz<LeagueData>(storage, `${slug}/data.json.gz`);
    const savedHistory = await readJsonGz<LeagueHistory>(storage, `${slug}/history.json.gz`);
    const fresh = buildLeagueData(files);
    // EA can renumber every team id (NCL, 2027 offseason). Move the last sync onto the new ids first, or every
    // player looks traded and old games/posts can't find their teams. (Before the check: it compares rosters by team.)
    const renum = teamIdMap(prev, fresh);
    if (prev && renum.size) prev = remapLeagueTeams(prev, renum);
    const missing = incompletePull(prev, fresh);
    if (missing && !deps.force) {
      log(`- **EA's reply was incomplete (${missing}); nothing was replaced. The next sync tries again.**`);
      return null;
    }
    // said once the data is saved: a save that then fails must show its own reason, not this
    const forced = deps.force ? `- **Forced save:** the completeness check was skipped for this run${missing ? ` (it would have refused: ${missing})` : ""}.` : null;
    const data = mergeHistory(prev, fresh);
    // Who had a user in each game just played, for the stat limits against the CPU. Never costs the sync.
    try { recordGameUsers(prev, data); } catch (e) { log(`- Couldn't record who had a user in the games just played: ${logError(e)}`); }
    // Markets' win-total lines: the saved ones carried over, plus any this sync can set for the first time.
    if (prev?.winLines) data.winLines = prev.winLines;
    try { data.winLines = freezeWinLines(data); } catch (e) { log(`- Couldn't set the win-total lines: ${logError(e)}`); }
    seasons = await readSeasons(storage, slug, data.season.year, log);
    await resolvePortraits(prev, data, log);
    const history = updateHistory(slug, renum.size && savedHistory ? remapHistoryTeams(savedHistory, renum) : savedHistory, prev, data, log, deps.approved);
    const historyGz = gz(history), dataGz = gz(data);

    if (deps.beforeSave && !(await deps.beforeSave())) return null;
    if (renum.size && deps.onRenumber && !(await deps.onRenumber(renum))) return null;
    const hup = await put(storage, `${slug}/history.json.gz`, historyGz);
    if (hup.error) { log(`- **Couldn't save the transaction log:** ${hup.error.message}. The league data wasn't replaced, so the next sync records these moves.`); return null; }
    const up = await put(storage, `${slug}/data.json.gz`, dataGz);
    if (up.error) { log(`- **Couldn't save the league data:** ${up.error.message}`); return null; }
    if (forced) log(forced);
    if (renum.size) log(`- EA renumbered ${renum.size} team ids; the last sync's data and the transaction log were moved onto the new ids.`);
    log(`- Built league data: ${data.teams.length} teams, ${data.players.length} players, ${data.games.length} games, ${data.lines.length} stat lines (${(dataGz.length / 1024).toFixed(0)} KB).${data.season.capYear ? ` Contracts are on ${data.season.capYear}.` : ""}`);
    built = { prev, data, fixed: { prev, data }, history, renum };
  } catch (e) {
    // never the error as it came: the report and log are public
    log(`- **Couldn't build the league data:** ${logError(e)}`);
    console.error(stackFrames(e));
    return null;
  }

  // Saved. A throw from here must not cost the sync its posts (returning null skips them all).
  const { prev, data } = built;
  try {
    const rk = data.players.filter((p) => !p.gone && p.yearsPro === 0);
    const cls = [...new Set(rk.map((p) => `${p.draft.year} (EA ${p.draft.ea ?? "?"})`))].slice(0, 4).join(", ");
    log(`- Draft classes: season ${JSON.stringify(data.season.year)}, ${rk.length} at 0 years pro → ${cls || "none"}.`);
  } catch (e) { log(`- Couldn't list the draft classes: ${logError(e)}`); }
  // The saved file keeps EA's ability tiers (the site corrects them on read, load.ts). Ability changes are judged on the
  // corrected tiers the Abilities tab shows, so they're compared on copies of the last two builds: nothing above is touched.
  if (prev && prev.pulledAt !== data.pulledAt) {
    try { built.fixed = { prev: withCorrectedAbilityTiers(prev), data: withCorrectedAbilityTiers(data) }; }
    catch (e) { log(`- Ability tier correction failed, comparing EA's tiers: ${logError(e)}`); }
  }
  if (seasons) await writeSeasons(storage, slug, data, seasons, log);
  return built;
}

/** This sync's moves added to the transaction log (the Transactions tab). `saved` is the log as read, or null if the
 *  league has none yet. Throws rather than lose moves: the caller then saves nothing. */
function updateHistory(slug: string, saved: LeagueHistory | null, prev: LeagueData | null, data: LeagueData, log: (s: string) => void, approved?: Set<number>): LeagueHistory {
  let hist = saved;
  if (!hist) {
    // A league with an imported log (NCL: the old NCL site's) starts from it.
    const seedFile = `scripts/history/seed-${slug}.json`;
    if (fs.existsSync(seedFile)) {
      hist = seedHistory(JSON.parse(fs.readFileSync(seedFile, "utf8")), data);
      log(`- Transaction log started from ${seedFile}: ${hist.events.length} moves, ${hist.events.filter((e) => !e.p && e.kind !== "trade").length} players not matched.`);
    } else hist = { version: 1, trackedSince: new Date().toISOString(), events: [] };
  }
  const healed = healRenumberedLog(hist, data);
  if (healed.dropped) { hist = healed.hist; log(`- Transaction log: dropped ${healed.dropped} fake trades from a team-id renumbering and moved ${healed.fixed} older moves onto the new team ids.`); }
  // Before dropRefound, which then also takes out a repaired copy left by a save that failed. Never costs the sync.
  try {
    const fixed = repairBonusResetTrades(hist);
    hist = fixed.hist;
    if (fixed.repaired) log(`- Transaction log: ${fixed.repaired} player move${fixed.repaired === 1 ? "" : "s"} logged as cut and signed now read${fixed.repaired === 1 ? "s" : ""} as traded (Madden zeroes the bonus in a trade).`);
  } catch (e) { log(`- Couldn't repair old trades in the transaction log: ${logError(e)}`); }
  const at = data.pulledAt || new Date().toISOString();
  const events = diffLeague(prev, data, at, { approved });
  // name changes, for the rule audits: a failure here mustn't cost the sync its transaction log
  let renames: Rename[] = [];
  try { renames = diffNames(prev, data, at); } catch (e) { log(`- Name changes not recorded: ${logError(e)}`); }
  hist = appendEvents(dropRefound(hist, prev?.pulledAt, events, renames), events);
  const known = new Set((hist.renames || []).map((r) => r.id));
  const added = renames.filter((r) => !known.has(r.id));
  if (added.length) {
    hist = { ...hist, renames: [...(hist.renames || []), ...added] };
    log(`- Name changes: ${added.length}.`);
  }
  if (events.length) {
    const n: Record<string, number> = {};
    for (const e of events) n[e.kind] = (n[e.kind] || 0) + 1;
    log(`- Transactions: ${Object.entries(n).map(([k, v]) => `${v} ${k}`).join(", ")}.`);
  }
  return hist;
}

// ---------- past seasons ----------
// Scores in league-data/<slug>/seasons.json.gz and player stats in stats-<year>.json.gz (EA only returns this
// season's). Also applies a league's one-time seeds (scripts/season-seeds/<slug>-<year>.json.gz: seasons played
// before CFM Manager kept them).

const SEED_DIR = "scripts/season-seeds";
type SavedSeasons = { arc: SeasonArchive; seeds: { year: number; file: string }[]; stats: Map<number, SeasonStats | null> };

/** The saved season files, read before anything is written. Null: one couldn't be read, so none is touched this time. */
async function readSeasons(storage: WorkerStorage, slug: string, year: number, log: (s: string) => void): Promise<SavedSeasons | null> {
  try {
    const arc = (await readJsonGz<SeasonArchive>(storage, `${slug}/seasons.json.gz`)) ?? { version: 1 as const, seasons: {} };
    const seeds = (fs.existsSync(SEED_DIR) ? fs.readdirSync(SEED_DIR) : [])
      .filter((f) => f.startsWith(`${slug}-`) && f.endsWith(".json.gz"))
      .map((file) => ({ file, year: Number(file.slice(slug.length + 1, -".json.gz".length)) }))
      .filter((s) => s.year && s.year !== year && !arc.seeded?.includes(s.year));
    const stats = new Map<number, SeasonStats | null>();
    for (const y of [...seeds.map((s) => s.year), year]) stats.set(y, await readJsonGz<SeasonStats>(storage, `${slug}/stats-${y}.json.gz`));
    return { arc, seeds, stats };
  } catch (e) {
    log(`- Past seasons not updated this time: ${logError(e)} What's saved was left as it is.`);
    return null;
  }
}

/** Never fails the sync. */
async function writeSeasons(storage: WorkerStorage, slug: string, data: LeagueData, saved: SavedSeasons, log: (s: string) => void) {
  const save = async (file: string, value: unknown) => {
    const up = await put(storage, `${slug}/${file}`, gz(value));
    if (up.error) throw new SafeError(`${file}: ${up.error.message}`);
  };
  try {
    let { arc } = saved;
    for (const s of saved.seeds) {
      const seed = JSON.parse(gunzipSync(fs.readFileSync(`${SEED_DIR}/${s.file}`)).toString("utf8")) as SeasonSeed;
      const { season, stats, matched, total } = seedSeason(seed, data, data.pulledAt);
      // The seed is the whole season, checked against the old site: it goes on top of what was saved.
      arc.seasons[String(s.year)] = mergeArchived(arc.seasons[String(s.year)], season);
      await save(`stats-${s.year}.json.gz`, mergeStatsFiles(stats, saved.stats.get(s.year) ?? null));
      arc.seeded = [...(arc.seeded ?? []), s.year];
      log(`- Past season ${s.year} loaded from ${s.file}: ${season.games.length} games, ${stats.lines.length} player lines; ${matched} of ${total} players matched to this league's rosters.`);
    }
    arc = archiveSeason(arc, data);
    await save("seasons.json.gz", arc);
    if (data.lines.length) await save(`stats-${data.season.year}.json.gz`, mergeSeasonStats(saved.stats.get(data.season.year) ?? null, data));
  } catch (e) {
    log(`- Past seasons update failed: ${logError(e)}`);
  }
}
