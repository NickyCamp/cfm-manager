// Markets, playoff marks, audit conditions and play-calling grace, and what a failed read leaves out. Fakes only (no
// network, no real Supabase client); every id and name is made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import type { SupabaseClient } from "@supabase/supabase-js";
import { discordWorld, smallLeague } from "./fixtures/discordWorld";
import { makePlayer, makeTeam } from "./fixtures/auditLeague";
import { buildAndSave } from "../worker/save";
import type { WorkerStorage } from "../worker/files";
import { freezeWinLines, marketBook, marketBookKey } from "../src/lib/league/markets";
import { executePick, executeTrade, type BetDeps } from "../src/lib/marketTrade";
import { abilityChips, tilesOf } from "../src/lib/league/rulesView";
import { rulesToText } from "../src/lib/league/rulesText";
import { propMarkets } from "../src/lib/league/props";
import { playoffPicture } from "../src/lib/league/playoffs";
import { auditAbilities, auditGames, bannedReasonForPlayer, describeRules, parseAbilityRules } from "../src/lib/league/audit";
import { DEFAULT_RULES, parseRules, presetRules, type LeagueRules } from "../src/lib/league/rules";
import { fromForm, toForm } from "../src/lib/league/rulesForm";
import { longSnapperPlayers } from "../src/lib/league/longSnapper";
import { powerInputs } from "../src/lib/league/power-load";
import { getRivalries } from "../src/lib/league/rivalry-load";
import { getLeagueData, getLeagueHistory, getLeagueSeasons, getSeasonStats } from "../src/lib/league/load";
import { RATING_KEYS } from "../src/lib/league/ratings";
import type { Game, LeagueData, Player, StatLine, Team } from "../src/lib/league/types";

delete process.env.DISCORD_BOT_TOKEN;

async function logged<T>(fn: () => Promise<T>): Promise<{ result: T; log: string }> {
  const { error, warn } = console;
  const lines: string[] = [];
  console.error = console.warn = (...a: unknown[]) => { lines.push(a.join(" ")); };
  try { return { result: await fn(), log: lines.join("\n") }; }
  finally { console.error = error; console.warn = warn; }
}

// ---------- a four-team league with a whole 17-game schedule ----------

const team = (id: number, conf: string, div: string, over: Partial<Team> = {}): Team =>
  ({ ...makeTeam(id, `T${id}`, `user${id}`), conference: conf, division: `${conf} ${div}`, ...over });
const game = (id: number, week: number, home: number, away: number, over: Partial<Game> = {}): Game =>
  ({ id, stage: 1, week, home, away, hs: 0, as: 0, final: false, simmed: null, gotw: false, ...over });
const won = { hs: 21, as: 14, final: true, simmed: false };

/** The first `played` weeks are final, the home side winning. Team 1 is at home every week. */
function season(played: number, over: Partial<LeagueData> = {}): LeagueData {
  const pairs = [[[1, 2], [3, 4]], [[1, 3], [2, 4]], [[1, 4], [2, 3]]];
  const games = Array.from({ length: 17 }, (_, w) => pairs[w % 3].map(([h, a], k) => game(w * 10 + k + 1, w, h, a, w < played ? won : {}))).flat();
  return {
    ...smallLeague(), season: { year: 2027, stage: 1, week: Math.min(played, 17), title: "Week", secsSinceAdvance: null },
    teams: [team(1, "AFC", "East"), team(2, "AFC", "East"), team(3, "NFC", "East"), team(4, "NFC", "East")],
    players: [], games, lines: [], ...over,
  };
}
let builds = 0;
/** A data file of its own, so no cached book carries over. */
const fresh = (d: LeagueData): LeagueData => ({ ...d, builtAt: `2027-10-01T00:00:00.${String(++builds).padStart(3, "0")}Z` });
const marketOf = (d: LeagueData, key: string) => marketBook(fresh(d)).markets.find((m) => m.key === key)!;
const outcome = (d: LeagueData, key: string, id: number) => marketOf(d, key).outcomes.find((o) => o.id === String(id))!;

// ---------- 1. win-total lines ----------

test("win totals: the saved line is shown and settled on, whatever the teams' overalls are now", () => {
  const d = season(10, { winLines: { "2027": { "1": 9.5, "2": 14.5 } } });
  d.teams[0].ovr = 60;
  d.teams[1].ovr = 99;
  const wm = marketOf(d, "wins-afc-east");
  const by = (id: string) => wm.outcomes.find((o) => o.id === id)!;
  assert.match(by("1").sub!, /^Over 9\.5 wins/);
  assert.match(by("2").sub!, /^Over 14\.5 wins/);
  assert.equal(by("1").state, "won"); // 10 wins: clinched over 9.5
  assert.equal(by("2").state, "lost"); // no wins, 7 left: can't reach 14.5
  assert.equal(wm.closed, undefined);
  assert.notEqual(marketBookKey(d), marketBookKey({ ...d, winLines: { "2027": { "1": 3.5 } } }));
});

test("win totals: with no saved line nothing settles and nobody can bet", () => {
  for (const d of [season(16), season(17), season(10, { winLines: { "2026": { "1": 0.5, "2": 0.5 } } })]) {
    const wm = marketOf(d, "wins-afc-east");
    assert.deepEqual(wm.outcomes.map((o) => o.state), ["open", "open"]);
    assert.equal(wm.settled, false);
    assert.equal(wm.closed, true);
  }
});

test("win totals: a line needs the team's 17 games and every overall, and a later sync only fills the gaps", () => {
  const short = season(0);
  short.games = short.games.filter((g) => g.week < 16);
  assert.equal(freezeWinLines(short), undefined);
  const unrated = season(0);
  unrated.teams[3].ovr = 0;
  assert.equal(freezeWinLines(unrated), undefined);
  const lines = freezeWinLines(season(0), { "2026": { "1": 3.5 }, "2027": { "1": 99.5 } })!;
  assert.deepEqual(lines["2026"], { "1": 3.5 });
  assert.equal(lines["2027"]["1"], 99.5);
  assert.deepEqual(Object.keys(lines["2027"]).sort(), ["1", "2", "3", "4"]);
});

test("win totals: a team without a line keeps its market closed while the other's result stands", () => {
  const wm = marketOf(season(17, { winLines: { "2027": { "1": 9.5 } } }), "wins-afc-east");
  assert.equal(wm.outcomes.find((o) => o.id === "1")!.state, "won");
  assert.equal(wm.outcomes.find((o) => o.id === "2")!.state, "open");
  assert.equal(wm.settled, false);
  assert.equal(wm.closed, true);
  assert.match(wm.status, /no line was saved/);
});

test("win totals: with no line a bet and a pick are refused, and nothing is written", async () => {
  const data = fresh(season(10));
  let placed = 0;
  const deps = {
    shared: async () => true, canBet: async () => ({ ok: true, floater: false }), data: async () => data,
    place: async () => { placed++; return { ok: true }; },
  } as unknown as BetDeps;
  const bet = await executeTrade({ slug: "test", leagueId: "l", userId: "u", market: "wins-afc-east", outcome: "1", side: "yes", kind: "buy", amount: 25 }, deps);
  assert.deepEqual([bet.ok, !bet.ok && bet.status, !bet.ok && bet.error], [false, 409, "That market has closed."]);
  assert.equal(placed, 0);

  // Option B's picks go their own way to the same answer
  const w = discordWorld({ slug: "wave-pick", data, settings: { tickets: { mode: "prize" } } });
  w.db.tables.league_members = [{ league_id: w.id, user_id: "u" }];
  await getLeagueData(w.slug);
  const before = { ...process.env };
  process.env = { ...before, NEXT_PUBLIC_SUPABASE_URL: "http://stand-in.invalid", NEXT_PUBLIC_SUPABASE_ANON_KEY: "stand-in", SUPABASE_SERVICE_ROLE_KEY: "stand-in" };
  delete process.env.LOCAL_LEAGUE_DATA;
  try {
    const pick = await executePick({ slug: w.slug, leagueId: w.id, userId: "u", market: "wins-afc-east", outcome: "1" });
    assert.deepEqual([pick.ok, !pick.ok && pick.status, !pick.ok && pick.error], [false, 409, "That market has closed."]);
    assert.deepEqual(w.db.tables.market_picks ?? [], []);
  } finally { process.env = before; }
});

// ---------- 2. sack props ----------

test("sack props: the matchup is what the opponent's line gives up", () => {
  const d = smallLeague();
  d.games = [game(1, 0, 1, 2, won), game(2, 0, 3, 4, won), game(3, 1, 1, 3)];
  d.players = [1, 2, 3, 4].map((t) => makePlayer(10 + t, t, "LEDG"));
  // sacks made: so team 1's line gave up 6, team 2's 1, team 3's 1, team 4's half
  d.lines = [{ g: 1, p: 12, t: 2, sk: 6 }, { g: 1, p: 11, t: 1, sk: 1 }, { g: 2, p: 14, t: 4, sk: 1 }, { g: 2, p: 13, t: 3, sk: 0.5 }];
  const outs = propMarkets(d, [d.games[2]], "Week 2").flatMap((m) => m.outcomes);
  const sub = (p: number) => outs.find((o) => o.id.startsWith(`${p}:sk:`))!.sub!;
  assert.match(sub(13), /allows more/); // faces team 1's line
  assert.match(sub(11), /allows less/); // faces team 3's line
});

// ---------- 3. clinched a playoff spot ----------

test("playoffs: a division nobody can catch him from still takes a seed with its winner", () => {
  const DIVS = ["East", "North", "South", "West"];
  const afc = Array.from({ length: 16 }, (_, i) => team(i + 1, "AFC", DIVS[Math.floor(i / 4)]));
  const nfc = Array.from({ length: 16 }, (_, i) => team(i + 101, "NFC", DIVS[Math.floor(i / 4)]));
  // record by team: wins, losses, games left (against its own NFC opponent)
  const league = (rec: (id: number) => [number, number, number]): LeagueData => {
    let id = 0;
    const games = afc.flatMap((t) => {
      const [w, l, left] = rec(t.id);
      return Array.from({ length: w + l + left }, (_, n) => game(++id, n, t.id, t.id + 100, n < w ? won : n < w + l ? { hs: 7, as: 14, final: true, simmed: false } : {}));
    });
    return { ...smallLeague(), teams: [...afc, ...nfc], games, players: [], lines: [] };
  };
  const mark = (contenders: number[]) => {
    const rec = (id: number): [number, number, number] => (id === 1 ? [10, 5, 2] : contenders.includes(id) ? [10, 5, 2] : [2, 13, 2]);
    return playoffPicture(league(rec)).conf.AFC.find((s) => s.c.id === 1)!.mark;
  };
  // two more in his division, two in each of two others, none in the West: seven could finish ahead
  assert.equal(mark([2, 3, 5, 6, 9, 10]), "");
  // one fewer: six, so he's in
  assert.equal(mark([2, 3, 5, 6, 9]), "x");
});

// ---------- 4. stat leaders ----------

test("stat leaders settle only once every game that isn't forced has its box score", () => {
  const lines: StatLine[] = season(17).games.map((g) => ({ g: g.id, p: 1, t: g.home, py: 200 }));
  const d = season(17, { players: [makePlayer(1, 1, "QB")], lines: lines.slice(0, -1) });
  const waiting = marketOf(d, "lead-py");
  assert.equal(waiting.settled, false);
  assert.equal(waiting.closed, true);
  assert.equal(waiting.outcomes[0].state, "open");
  assert.equal(waiting.status, "Closed: waiting for the box score of Week 17 T4 @ T2"); // the one left out
  assert.match(marketOf({ ...d, lines: lines.slice(-1) }, "lead-py").status, /box scores of Week 1 T2 @ T1, Week 1 T4 @ T3, .* and 30 more$/);
  assert.equal(marketOf({ ...d, lines }, "lead-py").outcomes[0].state, "won");
  const forced = d.games.map((g) => (g.id === lines[lines.length - 1].g ? { ...g, forced: { kind: "win" as const }, simmed: true } : g));
  assert.equal(marketOf({ ...d, games: forced }, "lead-py").outcomes[0].state, "won");
});

// ---------- 7. a traded player who is hurt ----------

test("a player traded and then hurt adds nothing more", () => {
  for (const hurt of [{ ir: true }, { injury: 20 }] as Partial<Player>[]) {
    const players = [makePlayer(1, 2, "QB", [], hurt), makePlayer(2, 3, "QB")];
    const d = season(1, { players, lines: [{ g: 1, p: 1, t: 1, py: 400 }, { g: 2, p: 2, t: 3, py: 300 }] });
    assert.ok(outcome(d, "lead-py", 1).p < 0.2, `${JSON.stringify(hurt)}: ${outcome(d, "lead-py", 1).p}`);
  }
});

// ---------- 7. Super Bowl and conference elimination ----------

test("nobody is out on seeding until Madden's matchups are in, and a team in one never is", async () => {
  const DIVS = ["East", "North", "South", "West"];
  const teams = ["AFC", "NFC"].flatMap((c, k) => Array.from({ length: 8 }, (_, i) => team(k * 100 + i + 1, c, DIVS[Math.floor(i / 2)])));
  // AFC team i wins 17 - i of its games with NFC team 100 + i: we leave out AFC 8 and NFC 101
  let id = 0;
  const games = Array.from({ length: 8 }, (_, i) => Array.from({ length: 17 }, (_, w) =>
    game(++id, w, i + 1, i + 101, w < 16 - i ? won : { hs: 7, as: 14, final: true, simmed: false }))).flat();
  const d: LeagueData = { ...smallLeague(), season: { year: 2027, stage: 1, week: 18, title: "Wild Card", secsSinceAdvance: null }, teams, games, players: [], lines: [] };
  for (const [key, out] of [["sb", 8], ["sb", 101], ["conf-afc", 8]] as const) assert.equal(outcome(d, key, out).state, "open", `${key} ${out}`);
  // and nobody trades while they're awaited: no buy, no cash-out
  const waiting = fresh(d);
  let placed = 0;
  const deps = {
    shared: async () => true, canBet: async () => ({ ok: true, floater: false }), data: async () => waiting,
    place: async () => { placed++; return { ok: true }; },
  } as unknown as BetDeps;
  for (const key of ["sb", "conf-afc", "conf-nfc"]) {
    const m = marketOf(d, key);
    assert.deepEqual([m.closed, m.status], [true, "Paused until the playoff matchups are in"], key);
    for (const order of [{ kind: "buy", amount: 25 }, { kind: "sell", qty: 1 }] as const) {
      const r = await executeTrade({ slug: "test", leagueId: "l", userId: "u", market: key, outcome: m.outcomes[0].id, side: "yes", ...order }, deps);
      assert.deepEqual([r.ok, !r.ok && r.status, !r.ok && r.error], [false, 409, "That market has closed."], `${key} ${order.kind}`);
    }
  }
  assert.equal(placed, 0);
  // Madden's matchups have AFC 8 in and 6 out
  const wc = { ...d, games: [...games, game(901, 18, 2, 8), game(902, 18, 3, 7), game(903, 18, 4, 5), game(904, 18, 102, 107), game(905, 18, 103, 106), game(906, 18, 104, 105)] };
  assert.equal(outcome(wc, "sb", 101).state, "lost");
  assert.equal(outcome(wc, "conf-nfc", 101).state, "lost");
  for (const key of ["sb", "conf-afc"]) {
    assert.deepEqual([marketOf(wc, key).closed, marketOf(wc, key).status], [undefined, "Open"], key);
    const o = outcome(wc, key, 8);
    assert.equal(o.state, "open", key);
    assert.ok(o.p > 0, `${key}: priced at ${o.p}`);
  }
});

// ---------- 1. the sync saves the lines ----------

function pull(o: { at?: string; ovr?: (n: number) => number; shift?: number; played?: number } = {}) {
  const { at = "2027-01-01T00:00:00.000Z", ovr = (n: number) => 70 + (n % 20), shift = 0, played = 2 } = o;
  const ids = Array.from({ length: 32 }, (_, i) => i + 1);
  const files: Record<string, unknown> = {
    "meta.json": { pulledAt: at, seasonInfo: { calendarYear: 2027, seasonWeekType: 1, seasonWeek: played }, weeks: [] },
    "league-hub.json": {},
    "teams.json": { leagueTeamInfoList: ids.map((n) => ({
      teamId: n + shift, abbrName: `T${n}`, displayName: `Team ${n}`, ovrRating: ovr(n),
      divName: `${n <= 16 ? "AFC" : "NFC"} ${["East", "North", "South", "West"][Math.floor(((n - 1) % 16) / 4)]}`,
    })) },
    "standings.json": { teamStandingInfoList: [] },
    "rosters/freeagents.json": { rosterInfoList: [] },
  };
  for (const t of ids) {
    files[`rosters/${t + shift}.json`] = { rosterInfoList: Array.from({ length: 5 }, (_, n) => ({
      rosterId: t * 100 + n, teamId: t + shift, firstName: "Player", lastName: `N${t * 100 + n}`, position: "WR", yearsPro: 3, contractLength: 3, contractYearsLeft: 2,
    })) };
  }
  for (let w = 0; w < 17; w++) {
    files[`weeks/s1w${w}/schedule.json`] = { gameScheduleInfoList: Array.from({ length: 16 }, (_, k) => ({
      scheduleId: w * 100 + k + 1, stageIndex: 1, weekIndex: w, homeTeamId: k * 2 + 1 + shift, awayTeamId: k * 2 + 2 + shift,
      ...(w < played ? { homeScore: 21, awayScore: 14, status: 2 } : { status: 1 }),
    })) };
  }
  return files;
}

function fakeStorage() {
  const files = new Map<string, Buffer>();
  const storage: WorkerStorage = {
    from: (bucket) => ({
      download: async (p) => {
        const buf = files.get(`${bucket}/${p}`);
        return buf ? { data: new Blob([new Uint8Array(buf)]), error: null } : { data: null, error: { message: "Object not found", status: 400, statusCode: "404" } };
      },
      upload: async (p, body) => { files.set(`${bucket}/${p}`, body); return { error: null }; },
    }),
  };
  const data = () => JSON.parse(gunzipSync(files.get("league-data/tl/data.json.gz")!).toString("utf8")) as LeagueData;
  return { storage, files, data };
}

test("sync: win-total lines are set once, kept through later pulls and follow renumbered teams", async () => {
  const f = fakeStorage();
  const save = async (raw: Record<string, unknown>) => assert.ok(await buildAndSave("tl", raw, { storage: f.storage, log: () => {} }));
  await save(pull());
  const first = f.data().winLines!["2027"];
  assert.equal(Object.keys(first).length, 32);
  assert.ok(Object.values(first).every((x) => x % 1 === 0.5));
  await save(pull({ at: "2027-01-02T00:00:00.000Z", ovr: (n) => 90 - (n % 20), played: 3 }));
  assert.deepEqual(f.data().winLines!["2027"], first);
  await save(pull({ at: "2027-01-03T00:00:00.000Z", shift: 5000, played: 3 }));
  assert.deepEqual(f.data().winLines!["2027"], Object.fromEntries(Object.entries(first).map(([id, x]) => [String(Number(id) + 5000), x])));
});

test("sync: no line is set once the regular season is over", async () => {
  const f = fakeStorage();
  assert.ok(await buildAndSave("tl", pull({ played: 17 }), { storage: f.storage, log: () => {} }));
  assert.equal(f.data().winLines, undefined);
  f.files.clear();
  f.files.set("league-data/tl/data.json.gz", gzipSync(Buffer.from(JSON.stringify({ ...season(0), winLines: { "2026": { "1": 8.5 } }, season: { year: 2026, stage: 2, week: 0, title: "Offseason", secsSinceAdvance: null } }))));
  assert.ok(await buildAndSave("tl", pull(), { storage: f.storage, log: () => {} }));
  assert.deepEqual(f.data().winLines!["2026"], { "1": 8.5 }); // last season's stay
  assert.equal(Object.keys(f.data().winLines!["2027"]).length, 32);
});

test("sync: the saved lines follow the season to its end and settle there", async () => {
  const f = fakeStorage();
  const save = async (raw: Record<string, unknown>) => assert.ok(await buildAndSave("tl", raw, { storage: f.storage, log: () => {} }));
  await save(pull());
  const first = f.data().winLines!["2027"];
  await save(pull({ at: "2027-03-01T00:00:00.000Z", played: 17, ovr: () => 60 }));
  const d = f.data();
  assert.deepEqual(d.winLines!["2027"], first);
  const wins = marketBook(fresh(d)).markets.filter((m) => m.cat === "wins");
  assert.equal(wins.flatMap((m) => m.outcomes).length, 32);
  assert.ok(wins.every((m) => m.settled));
  // the home side won every game: 17 wins beats any line, none beats no line
  for (const o of wins.flatMap((m) => m.outcomes)) assert.equal(o.state, Number(o.id) % 2 ? "won" : "lost", o.id);
});

// ---------- 5 and 7. power rankings and rivalry ----------

/** A league with a 2026 season saved, read once from local files, then left with only its database row. */
async function archived(slug: string) {
  const w = discordWorld({ slug, settings: { forcedGames: { "2026": { "5": { kind: "sim" } }, "2027": { "99": { kind: "sim" } } } } });
  const dir = process.env.LOCAL_LEAGUE_DATA!;
  const teams = w.data.teams.map((t) => ({ id: t.id, abbr: t.abbr, city: t.city, name: t.name, primary: t.primary, user: t.user }));
  const saved = (year: number, id: number, t = teams) => ({ year, savedAt: "", teams: t, weeks: [], games: [game(id, 0, 1, 2, won)] });
  // team 1 had another user in 2026; game 99 is only in this season's saved copy
  const seasons = { "2026": saved(2026, 5, teams.map((t) => (t.id === 1 ? { ...t, user: "before" } : t))), "2027": saved(2027, 99) };
  fs.writeFileSync(path.join(dir, `${slug}.seasons.json`), JSON.stringify({ version: 1, seasons }));
  const d = (await getLeagueData(slug))!;
  await getLeagueHistory(slug);
  await getLeagueSeasons(slug);
  await getSeasonStats(slug, 2026);
  await getSeasonStats(slug, 2027);
  return { w, d };
}
/** Runs with the settings read from the (fake) database, as on the site. */
async function live<T>(fn: () => Promise<T>) {
  const dir = process.env.LOCAL_LEAGUE_DATA;
  delete process.env.LOCAL_LEAGUE_DATA;
  try { return await logged(fn); } finally { process.env.LOCAL_LEAGUE_DATA = dir; }
}

test("power rankings: /set results count on past seasons too", async () => {
  const { d } = await archived("wave-power");
  const { result } = await live(() => powerInputs("wave-power", d));
  assert.equal(result.past[0].games[0].simmed, true);
  assert.equal(result.current.games.find((g) => g.id === 99)!.simmed, true); // and on this season's saved games
  assert.ok(result.owners.size > 0);
});

test("power rankings and rivalry: unreadable settings leave past seasons out, and say so", async () => {
  const { w, d } = await archived("wave-unread");
  w.db.hooks.fail = (op) => (op.table === "leagues" ? { message: "timeout" } : null);
  const power = await live(() => powerInputs("wave-unread", d));
  assert.deepEqual(power.result.past, []);
  assert.equal(power.result.owners.size, 0);
  assert.match(power.log, /power: couldn't read the league's settings.*timeout/);
  const rival = await live(() => getRivalries("wave-unread"));
  assert.ok(!rival.result!.years.includes(2026), String(rival.result!.years));
  assert.match(rival.log, /rivalry: couldn't read the league's settings.*timeout/);
});

// ---------- 7. Long Snapper reads ----------

test("item uses: a failed read of either table is null; a missing table just has none", async () => {
  type Answer = { data?: unknown[]; error?: { message: string; code?: string } };
  const db = (answers: Record<string, Answer>) => ({ from: (table: string) => {
    const q = { select: () => q, eq: () => q, order: () => q, range: () => Promise.resolve({ data: answers[table].data ?? null, error: answers[table].error ?? null }) };
    return q;
  } }) as unknown as SupabaseClient;
  const one = { data: [{ status: "applied", details: { players: [{ id: "7" }] } }] };
  const gone = { error: { message: "no such table", code: "PGRST205" } };
  assert.equal((await logged(() => longSnapperPlayers(db({ store_uses: one, redemption_uses: { error: { message: "timeout" } } }), "lg"))).result, null);
  assert.deepEqual([...(await longSnapperPlayers(db({ store_uses: one, redemption_uses: gone }), "lg"))!], [7]);
  assert.deepEqual([...(await longSnapperPlayers(db({ store_uses: gone, redemption_uses: one }), "lg"))!], [7]);
});

// ---------- 6. "unless" conditions ----------

test("banned unless: every condition has to hold, and one that can't be read leaves a plain ban and says so", () => {
  const rules = presetRules("basic");
  rules.abilities.banned.text = "Bazooka unless THP 96 and OVR 90";
  // every rating the same number, so THP is it
  const qb = (thp: number, ovr: number) => makePlayer(1, 1, "QB", ["Bazooka"], { ovr, ratings: RATING_KEYS.map(() => thp) });
  const held = (thp: number, ovr: number) => auditAbilities({ ...season(0), players: [qb(thp, ovr)] }, rules).findings.filter((f) => f.rule === "Banned ability");
  assert.equal(held(97, 92).length, 0);
  assert.equal(held(90, 92).length, 1);
  assert.match(held(97, 85)[0].text, /with THP 97, OVR 85 \(needs THP >= 96 and OVR >= 90\)/);
  const { banned } = parseAbilityRules({ banned: rules.abilities.banned.text, limited: "" });
  assert.ok(bannedReasonForPlayer(qb(97, 85), "Bazooka", banned));
  assert.equal(bannedReasonForPlayer(qb(97, 90), "Bazooka", banned), null);

  for (const bad of ["Bazooka unless THP 96 or OVR 90", "Bazooka unless THP 96 and grit 5", "Bazooka unless ,"]) {
    const r = parseAbilityRules({ banned: bad, limited: "" });
    assert.ok(r.errors.length, bad);
    assert.deepEqual(r.banned, [{ name: "Bazooka", unread: true }], bad);
    // the recommender's answer
    assert.equal(bannedReasonForPlayer(qb(99, 99), "Bazooka", r.banned), "Banned (Bazooka)", bad);
    rules.abilities.banned.text = bad;
    const a = auditAbilities({ ...season(0), players: [qb(99, 99)] }, rules);
    assert.equal(a.findings.filter((f) => f.rule === "Banned ability").length, 1, bad);
    assert.match(a.notes.join(" "), /couldn't be read/, bad);
    // and the Rules page
    assert.match(abilityChips(rules).banned[0].note!, /couldn't be read/, bad);
    assert.match(rulesToText(rules).flatMap((s) => s.lines).join("\n"), /Bazooka \(banned: its exception couldn't be read\)/, bad);
  }
});

// ---------- play-calling grace ----------

/** Team 1 (home) beats team 2 by `margin`; `lines` are each side's pass plays and runs, out of 100. */
function calls(margin: number, pass1: number, pass2: number, hs = 10 + margin): LeagueData {
  const lines: StatLine[] = [{ g: 1, p: 1, t: 1, pa: pass1, ra: 100 - pass1 }, { g: 1, p: 2, t: 2, pa: pass2, ra: 100 - pass2 }];
  return { ...season(0), games: [game(1, 0, 1, 2, { ...won, hs, as: 10 })], players: [makePlayer(1, 1, "QB"), makePlayer(2, 2, "QB")], lines };
}
const playRules = (change: Partial<LeagueRules["games"]["playCall"]> = {}) => {
  const r = presetRules("standard");
  Object.assign(r.games.playCall, change);
  return r;
};
const flagged = (d: LeagueData, r = playRules()) => auditGames(d, r).findings.filter((f) => f.rule === "Play-calling split");

test("play calling: in a lopsided game the loser may pass and the winner may run up to 90%", () => {
  assert.deepEqual(flagged(calls(14, 50, 88)), []);
  const over = flagged(calls(21, 50, 92));
  assert.deepEqual(over.map((f) => f.team), [2]);
  assert.match(over[0].text, /92% passing .*\(lost by 21: limit 90%\)$/);
  assert.deepEqual(flagged(calls(14, 12, 50)), []); // the winner at 88% run
  assert.match(flagged(calls(14, 8, 50))[0].text, /92% running .*\(won by 14: limit 90%\)$/);
  // the other direction keeps the normal limit
  assert.match(flagged(calls(21, 50, 15))[0].text, /85% running .*; limit 80% either way$/);
  assert.equal(flagged(calls(21, 85, 50)).length, 1);
});

test("play calling: exactly 90% is allowed, and a normal share above the grace one keeps its own", () => {
  assert.deepEqual(flagged(calls(14, 50, 90)), []);
  assert.deepEqual(flagged(calls(14, 10, 50)), []);
  const high = playRules({ share: 0.95 });
  assert.deepEqual(flagged(calls(21, 50, 93), high), []);
  assert.match(flagged(calls(21, 50, 96), high)[0].text, /; limit 95% either way$/);
});

test("play calling: no grace under the margin, in a tie, without a score or with the setting off", () => {
  assert.equal(flagged(calls(13, 50, 88)).length, 1);
  assert.equal(flagged(calls(0, 50, 88)).length, 1);
  assert.equal(flagged(calls(20, 50, 88, NaN)).length, 1);
  assert.equal(flagged(calls(21, 50, 88), playRules({ blowoutMargin: 0 })).length, 1);
});

test("play calling: the grace is a league setting, on by default, and goes through the rules form", () => {
  assert.deepEqual([DEFAULT_RULES.games.playCall.blowoutMargin, DEFAULT_RULES.games.playCall.blowoutShare], [14, 0.9]);
  const old = parseRules({ games: { playCall: { on: true, share: 0.8 } } });
  assert.ok(old.ok && old.rules.games.playCall.blowoutMargin === 14 && old.rules.games.playCall.blowoutShare === 0.9);
  const form = toForm(playRules());
  assert.deepEqual([form.games.playCall.blowoutMargin, form.games.playCall.blowoutShare], ["14", "90"]);
  form.games.playCall.blowoutMargin = "17";
  form.games.playCall.blowoutShare = "85";
  const saved = parseRules(fromForm(form));
  assert.ok(saved.ok);
  assert.deepEqual(saved.rules.games.playCall, { on: true, share: 0.8, blowoutMargin: 17, blowoutShare: 0.85 });
  assert.match(describeRules(saved.rules, "games").join(" "), /decided by 17\+.*85%/);
  const tile = (r: LeagueRules) => tilesOf(r).find((t) => t.key === "playCall")!.sub;
  assert.equal(tile(playRules()), "most pass or run in a game; 90/10 if decided by 14+");
  assert.equal(tile(playRules({ blowoutMargin: 0 })), "most pass or run in a game");
  for (const [bad, what] of [[{ blowoutMargin: -1 }, /points/], [{ blowoutMargin: 14.5 }, /points/], [{ blowoutShare: 0.4 }, /share/]] as const) {
    const r = parseRules({ games: { playCall: bad } });
    assert.match(r.ok ? "" : r.errors.join(" "), what, JSON.stringify(bad));
  }
});
