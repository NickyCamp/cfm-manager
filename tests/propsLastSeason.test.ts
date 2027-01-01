// Player props lean on last season all year (Nick, 2027-01-01), and preseason has no game markets. All made up.
//
// The blended average is read back from the "throws a TD" line: with normal width and no opponent history its
// chance is exactly 1 - e^-average.
import { test } from "node:test";
import assert from "node:assert/strict";
import { discordWorld, smallLeague } from "./fixtures/discordWorld";
import { makePlayer, makeTeam } from "./fixtures/auditLeague";
import { marketBook, marketWeekGames } from "../src/lib/league/markets";
import { propMarkets } from "../src/lib/league/props";
import { syncMarketChannels } from "../src/lib/discord/marketChannels";
import { getLeagueData } from "../src/lib/league/load";
import { standInSupabaseUser } from "../src/lib/supabase/server";
import type { PrevPlayer } from "../src/lib/league/prevSeason";
import type { Game, LeagueData, Player, StatLine } from "../src/lib/league/types";

const game = (id: number, week: number, home: number, away: number, over: Partial<Game> = {}): Game =>
  ({ id, stage: 1, week, home, away, hs: 0, as: 0, final: false, simmed: null, gotw: false, ...over });

/** A last season at these per-game numbers, the same every game. */
function lastSeason(n: number, per: Record<string, number>, t = 1): PrevPlayer {
  const s: Record<string, number> = {}, q: Record<string, number> = {};
  for (const [k, v] of Object.entries(per)) { s[k] = v * n; q[k] = v * v * n; }
  return { n, t, s, q };
}
const QB_LAST = { pa: 33, pc: 21, py: 300, ptd: 3 };
const QB_NOW = { pa: 33, pc: 21, py: 200, ptd: 1 };

/** A finished game of team 1 against team 3. */
const gameAt = (w: number) => game(w + 1, w, 1, 3, { final: true, hs: 21, as: 14 });
/** A count's chance with widened odds: averaged over the average being lower, as is and higher. */
const wide = (mu: number, unsure: number, k: number) => [1 - unsure, 1, 1 + unsure].reduce((s, f) => {
  let term = Math.exp(-mu * f), below = 0;
  for (let i = 0; i < k; i++) { below += term; term *= (mu * f) / (i + 1); }
  return s + 1 - below;
}, 0) / 3;

/** The lines for one player of team 1 after `played` games at `now` each, against a team with no games yet. */
function linesFor(played: number, prev?: PrevPlayer, o: { pos?: string; now?: Partial<StatLine>; each?: (w: number) => Partial<StatLine>; player?: Partial<Player> } = {}) {
  const player = makePlayer(1, 1, o.pos ?? "QB", [], o.player);
  const past = Array.from({ length: played }, (_, w) => gameAt(w));
  const next = game(100, played, 1, 2);
  const d = {
    ...smallLeague(), season: { year: 2028, stage: 1, week: played, title: "Week", secsSinceAdvance: null },
    teams: [1, 2, 3].map((id) => makeTeam(id, `T${id}`, `user${id}`)), players: [player], games: [...past, next],
    lines: past.map((g) => ({ g: g.id, p: 1, t: 1, ...(o.each?.(g.week) ?? o.now ?? QB_NOW) })),
    prevSeason: prev ? { year: 2027, players: { "1": prev } } : undefined,
  } as LeagueData;
  const outs = propMarkets(d, [next], "Week").flatMap((m) => m.outcomes);
  const stats = new Set(outs.map((x) => x.id.split(":")[1]));
  const chance = (id: string) => outs.find((x) => x.id === `1:${id}`)?.p;
  const mean = () => -Math.log(1 - chance("ptd:1")!);
  return { outs, stats, chance, mean };
}
const near = (got: number, want: number, what = "") => assert.ok(Math.abs(got - want) < 1e-4, `${what} got ${got}, want ${want}`);

test("a full last season leads early, is even at mid-season, and this season leads by the end", () => {
  const prev = lastSeason(16, QB_LAST);
  near(linesFor(0, prev).mean(), 3, "week 1");
  near(linesFor(1, prev).mean(), (1 + 8 * 3) / 9, "after 1");
  near(linesFor(8, prev).mean(), 2, "after 8: halfway between 1 and 3");
  near(linesFor(14, prev).mean(), (14 + 8 * 3) / 22, "after 14");
  assert.ok(linesFor(14, prev).mean() < 2);
});

test("last season counts as half its games, never more than 8", () => {
  near(linesFor(4, lastSeason(10, QB_LAST)).mean(), (4 + 5 * 3) / 9, "10 games");
  near(linesFor(4, lastSeason(20, QB_LAST)).mean(), (4 + 8 * 3) / 12, "20 games");
});

test("no cliff at game 4: last season is still there", () => {
  const prev = lastSeason(16, QB_LAST);
  const three = linesFor(3, prev).mean(), four = linesFor(4, prev).mean();
  near(three, 27 / 11);
  near(four, 28 / 12);
  assert.ok(three - four < 0.2);
  // a thin last season too: its lines turn normal at game 4, its average doesn't drop what he did before
  near(linesFor(4, lastSeason(5, QB_LAST)).mean(), (4 + 2.5 * 3) / 6.5, "5 games");
});

test("a team change counts last season less", () => {
  const moved = linesFor(8, lastSeason(16, QB_LAST, 9)).mean();
  near(moved, (8 + 8 * 0.67 * 3) / (8 + 8 * 0.67));
  assert.ok(moved < linesFor(8, lastSeason(16, QB_LAST)).mean());
});

test("a full last season gets normal-width lines from Week 1", () => {
  const full = linesFor(0, lastSeason(8, QB_LAST));
  for (const k of ["py", "pa", "pc", "ptd"]) assert.ok(full.stats.has(k), k);
  near(full.chance("ptd:1")!, 1 - Math.exp(-3), "no widened odds");
  assert.ok(full.outs.some((x) => x.p > 0.45), "the easier rungs are offered");
});

test("a thin or backup last season, or none, keeps the wide early lines", () => {
  const cases = {
    thin: linesFor(0, lastSeason(7, QB_LAST)),
    backup: linesFor(0, lastSeason(16, { ...QB_LAST, pa: 15.9 })),
    rookie: linesFor(0, undefined),
  };
  for (const [name, l] of Object.entries(cases)) {
    assert.ok(l.outs.length, name);
    assert.ok(!l.stats.has("pa") && !l.stats.has("pc"), `${name}: no attempts or completions`);
    assert.ok(l.outs.every((x) => x.p < 0.5), `${name}: harder rungs only`);
  }
  assert.ok(linesFor(4, lastSeason(7, QB_LAST)).stats.has("pa"), "normal from game 4");
});

test("a backup quarterback turned starter is priced from this season alone from game 4", () => {
  // 16 mop-up games at 50 yards last year, 260 a game as the starter now
  const prev = lastSeason(16, { pa: 6, pc: 4, py: 50, ptd: 0.5 });
  const now = { pa: 33, pc: 21, py: 260, ptd: 2 };
  // two games in, last season is still mixed in (as 3 games' worth) with wide lines
  const two = linesFor(2, prev, { now });
  const mu = (2 * 2 + 3 * 0.5) / 5, unsure = (0.3 * 3) / 5;
  const atLeast2 = (lam: number) => 1 - Math.exp(-lam) * (1 + lam);
  near(two.chance("ptd:2")!, [1 - unsure, 1, 1 + unsure].reduce((s, f) => s + atLeast2(mu * f), 0) / 3);
  assert.ok(!two.stats.has("pa"));
  for (const played of [4, 7, 13]) {
    const l = linesFor(played, prev, { now });
    near(l.mean(), 2, `${played} played`);
    assert.ok(l.stats.has("pa"));
    assert.ok(l.outs.every((x) => !x.sub!.includes("2027:")), "last season is gone");
  }
});

test("a receiver's or runner's backup season drops at game 4 too", () => {
  const cases: [string, Record<string, number>][] = [
    ["WR", { rc: 1, rcy: 12, td: 0.1 }], ["TE", { rc: 1.9, rcy: 20, td: 0.1 }], ["HB", { ra: 6.9, ry: 25, td: 0.1 }], ["FB", { ra: 2, ry: 6, td: 0.1 }],
  ];
  for (const [pos, per] of cases) {
    const o = { pos, now: { ra: 15, ry: 70, rc: 6, rcy: 90, rctd: 1 } };
    const prev = lastSeason(16, per);
    assert.ok(!linesFor(0, prev, o).stats.has(pos === "HB" || pos === "FB" ? "ra" : "rc"), `${pos}: wide lines in Week 1`);
    near(-Math.log(1 - linesFor(4, prev, o).chance("td:1")!), 1, `${pos}: this season alone`);
  }
});

test("a starter's season is unaffected: it counts all year, with normal lines from Week 1", () => {
  const cases: [string, Record<string, number>, string][] = [
    ["WR", { rc: 2, rcy: 20, td: 0.5 }, "rc"], ["TE", { rc: 4, rcy: 40, td: 0.5 }, "rc"], ["HB", { ra: 7, ry: 30, td: 0.5 }, "ra"],
  ];
  for (const [pos, per, volume] of cases) {
    const o = { pos, now: { ra: 15, ry: 70, rc: 6, rcy: 90, rctd: 1 } };
    const prev = lastSeason(16, per);
    assert.ok(linesFor(0, prev, o).stats.has(volume), pos);
    near(-Math.log(1 - linesFor(8, prev, o).chance("td:1")!), 0.75, `${pos}: halfway between 0.5 and 1`);
  }
  near(linesFor(8, lastSeason(16, { ...QB_LAST, pa: 16 })).mean(), 2, "QB at 16 attempts");
});

test("a pass rusher has no volume test", () => {
  const o = { pos: "LEDG", now: { sk: 1 } };
  const prev = lastSeason(16, { sk: 0.1 });
  near(-Math.log(1 - linesFor(8, prev, o).chance("sk:1")!), 0.55, "halfway between 0.1 and 1");
});

test("rookies are priced as before: the ratings estimate until game 4, then this season alone", () => {
  // two games in: (2 x 1 + 1.5 x 1.6) / 3.5 TD a game, odds widened by 0.3 x 1.5 / 3.5
  const two = linesFor(2);
  const mu = (2 + 1.5 * 1.6) / 3.5, unsure = (0.3 * 1.5) / 3.5;
  const atLeast2 = (lam: number) => 1 - Math.exp(-lam) * (1 + lam);
  near(two.chance("ptd:2")!, [1 - unsure, 1, 1 + unsure].reduce((s, f) => s + atLeast2(mu * f), 0) / 3);
  assert.match(two.outs[0].sub!, /no 2027 stats: ratings estimate/);
  const four = linesFor(4);
  near(four.mean(), 1, "game 4");
  assert.doesNotMatch(four.outs[0].sub!, /ratings estimate/);
});

test("EA's renumbered team ids are not a team change", () => {
  // one team, 2^18 apart between last season's summary and today's roster
  const now = 776732672, before = now + 2 ** 18;
  const game = (t: number) => {
    const player = makePlayer(1, now, "QB");
    const past = Array.from({ length: 8 }, (_, w) => ({ ...gameAt(w), home: now }));
    const next = { ...gameAt(8), id: 100, home: now, away: 2, final: false };
    const d = {
      ...smallLeague(), season: { year: 2028, stage: 1, week: 8, title: "Week", secsSinceAdvance: null },
      teams: [now, 2, 3].map((id) => makeTeam(id, `T${id}`, `user${id}`)), players: [player], games: [...past, next],
      lines: past.map((g) => ({ g: g.id, p: 1, t: now, ...QB_NOW })),
      prevSeason: { year: 2027, players: { "1": lastSeason(16, QB_LAST, t) } },
    } as LeagueData;
    const o = propMarkets(d, [next], "Week").flatMap((m) => m.outcomes).find((x) => x.id === "1:ptd:1")!;
    return -Math.log(1 - o.p);
  };
  near(game(now), 2, "same id");
  near(game(before), 2, "2^18 above");
  near(game(now - 2 * 2 ** 18), 2, "two renumberings below");
  near(game(now + 1), (8 + 8 * 0.67 * 3) / (8 + 8 * 0.67), "another team");
});

// ---------- yards prices ----------

/** Eight 200s and eight 400s: 300 a game, spread about 103. */
const SWINGY: PrevPlayer = { n: 16, t: 1, s: { pa: 528, py: 4800 }, q: { pa: 17424, py: 1_600_000 } };
const price = (got: number | undefined, want: number, what: string) => assert.ok(got !== undefined && Math.abs(got - want) < 0.002, `${what} got ${got}, want ${want}`);

test("yards: a full last season sets the price and the spread in Week 1", () => {
  const l = linesFor(0, SWINGY);
  price(l.chance("py:250"), 0.687, "250+");
  price(l.chance("py:300"), 0.502, "300+");
  price(l.chance("py:350"), 0.317, "350+");
});

test("yards: after 8 games at 200 the average and the spread are half last season's", () => {
  const l = linesFor(8, SWINGY, { now: { pa: 33, py: 200 } });
  price(l.chance("py:250"), 0.503, "250+");
  price(l.chance("py:300"), 0.256, "300+");
});

test("yards: this season's own game-to-game spread counts too", () => {
  // 150, 250, 150, 250: average 266.7, spread about 90
  const l = linesFor(4, SWINGY, { each: (w) => ({ pa: 33, py: w % 2 ? 250 : 150 }) });
  price(l.chance("py:250"), 0.576, "250+");
  price(l.chance("py:300"), 0.358, "300+");
});

test("yards: with a backup season dropped, the spread is this season's sample spread", () => {
  // 200, 300, 200, 300 and no prior: sum of squares over 3, not 4
  const l = linesFor(4, lastSeason(16, { pa: 6, py: 50 }), { each: (w) => ({ pa: 33, py: w % 2 ? 300 : 200 }) });
  price(l.chance("py:250"), 0.503, "250+");
  price(l.chance("py:300"), 0.246, "300+");
});

// ---------- filling in for a suspended quarterback ----------

test("a quarterback filling in for a suspended starter is priced from the ratings estimate, whatever his last season was", () => {
  const fill = (prev: PrevPlayer) => {
    const starter = makePlayer(1, 1, "QB", [], { ovr: 90 }), backup = makePlayer(2, 1, "QB", [], { ovr: 70 });
    const past = [gameAt(0), gameAt(1)], next = { ...gameAt(2), id: 100, away: 2, final: false };
    const d = {
      ...smallLeague(), season: { year: 2028, stage: 1, week: 2, title: "Week", secsSinceAdvance: null },
      teams: [1, 2, 3].map((id) => makeTeam(id, `T${id}`, `user${id}`)), players: [starter, backup], games: [...past, next],
      lines: past.flatMap((g) => [{ g: g.id, p: 1, t: 1, ...QB_NOW }, { g: g.id, p: 2, t: 1, pa: 5, py: 40, ptd: 1 }]),
      prevSeason: { year: 2027, players: { "2": prev } }, suspended: { "2": [1] },
    } as LeagueData;
    return propMarkets(d, [next], "Week").flatMap((m) => m.outcomes).filter((x) => x.player === 2);
  };
  const mopUp = fill(lastSeason(16, { pa: 6, py: 50, ptd: 0.5 })), full = fill(lastSeason(16, QB_LAST));
  for (const outs of [mopUp, full]) {
    assert.match(outs[0].sub!, /starting for suspended Player No1 · no 2027 stats: ratings estimate/);
    assert.ok(!outs.some((x) => /^2:p[ac]:/.test(x.id)), "no attempts or completions");
    // 1.6 TD at 80 OVR, x0.75 at 70, x0.76 for the passing game without its starter
    near(outs.find((x) => x.id === "2:ptd:2")!.p, wide(1.6 * 0.75 * 0.76, 0.3, 2), "2+ TD");
  }
  assert.deepEqual(mopUp.map((x) => [x.id, x.p]), full.map((x) => [x.id, x.p]));
});

// ---------- weight below the cap ----------

test("a backup season counts a quarter of its games, at most 3, less after a team change, never under .75", () => {
  // what the "2+ TD" line says after 2 games at 1 TD, with last season at 1.5 TD counted as w games
  const want = (w: number) => wide((2 * 1 + w * 1.5) / (2 + w), (0.3 * w) / (2 + w), 2);
  const at = (n: number, t = 1) => linesFor(2, lastSeason(n, { pa: 6, ptd: 1.5 }, t), { now: { pa: 33, ptd: 1 } }).chance("ptd:2")!;
  near(at(8), want(2), "8 games");
  near(at(16), want(3), "16 games");
  near(at(16, 9), want(3 * 0.67), "changed teams");
  near(at(2), want(0.75), "2 games");
});

test("one game last season is no last season, and a thin one that changed teams still counts .75", () => {
  assert.match(linesFor(0, lastSeason(1, QB_LAST)).outs[0].sub!, /no 2027 stats: ratings estimate/);
  // 2 games x 0.67 is under the floor
  near(linesFor(4, lastSeason(2, QB_LAST, 9)).mean(), (4 + 0.75 * 3) / 4.75, "2 games, new team");
});

// ---------- preseason ----------

const PREVIEW = [1, 2, 3, 4];
/** Four preseason weeks, then a three-week regular season, every team with a quarterback who played last year. */
function calendar(stage: number, week: number): LeagueData {
  const pre = [0, 1, 2, 3].map((w) => game(900 + w, w, 1, 2, { stage: 0 }));
  const reg = [0, 1, 2].flatMap((w) => [game(w * 10 + 1, w, 1, 2), game(w * 10 + 2, w, 3, 4)]);
  return {
    ...smallLeague(), builtAt: `2028-08-01T00:00:0${stage}.00${week}Z`,
    season: { year: 2028, stage, week, title: stage === 0 ? "Preseason" : "Week 1", secsSinceAdvance: null },
    players: PREVIEW.map((t) => makePlayer(100 + t, t, "QB")), games: [...pre, ...reg], lines: [],
    prevSeason: { year: 2027, players: Object.fromEntries(PREVIEW.map((t) => [String(100 + t), lastSeason(16, QB_LAST, t)])) },
  } as LeagueData;
}
const gameMarkets = (d: LeagueData) => marketBook(d).markets.filter((m) => m.cat === "games" || m.cat === "props");

test("preseason has no game markets or props; Weeks 1 and 2 open at the advance to Week 1", () => {
  for (const week of [0, 1, 2, 3]) {
    const d = calendar(0, week);
    assert.deepEqual(marketWeekGames(d), [], `preseason week ${week}`);
    assert.deepEqual(gameMarkets(d).map((m) => m.key), [], `preseason week ${week}`);
  }
  const open = gameMarkets(calendar(1, 0));
  assert.deepEqual([...new Set(open.map((m) => m.gameId))].sort((a, b) => a! - b!), [1, 2, 11, 12]);
  assert.deepEqual([...new Set(open.filter((m) => m.cat === "props").map((m) => m.gameId))].sort((a, b) => a! - b!), [1, 2, 11, 12]);
});

test("preseason makes no game channels; the advance to Week 1 makes Week 1's and Week 2's", async () => {
  const channels = async (d: LeagueData) => {
    const w = discordWorld({ data: d });
    await getLeagueData(w.slug); // cached, so the database stand-in can take over below
    const env = { ...process.env }, log = console.log, error = console.error;
    Object.assign(process.env, { NEXT_PUBLIC_SUPABASE_URL: "http://stand-in.invalid", NEXT_PUBLIC_SUPABASE_ANON_KEY: "stand-in", SUPABASE_SERVICE_ROLE_KEY: "stand-in" });
    delete process.env.LOCAL_LEAGUE_DATA;
    console.log = console.error = () => {};
    standInSupabaseUser(w.db.client);
    try { await syncMarketChannels(w.slug); } finally { console.log = log; console.error = error; process.env = env; standInSupabaseUser(null); }
    // the game channels it asked Discord to make, by the game each one's topic links to
    const ids = w.discord.calls.map((c) => /markets\/game-(\d+)$/.exec(String((c.body as { topic?: string } | undefined)?.topic ?? ""))?.[1]);
    return ids.filter(Boolean).map(Number).sort((a, b) => a - b);
  };
  assert.deepEqual(await channels(calendar(0, 2)), []);
  assert.deepEqual(await channels(calendar(1, 0)), [1, 2, 11, 12]);
});
