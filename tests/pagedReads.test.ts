// Markets reads that have to see past the API's 1,000-row limit, and reads whose failure may only drop their own part.
// A small in-memory database; no network, no real Supabase client; every id and name is made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { bookPools, loadPools, memberNames, priceHistory, recordAfterTrade, prizeState, settleBook, settlePrizeBooks, sharedState, teamBets, ticketsAvailable } from "../src/lib/marketStore";
import { settledLines, settleSnapshots } from "../src/lib/marketLines";
import { weekRecap } from "../src/lib/marketRecap";
import { repostVoids } from "../src/lib/discord/voidPosts";
import { prizeBook } from "../src/lib/marketMode";
import type { LeagueData } from "../src/lib/league/types";
import type { MarketBook } from "../src/lib/league/marketTypes";

const LEAGUE = "league-a", USER = "user-a";
const CFG = { guildId: "guild", field: "cash" as const };

type Row = Record<string, unknown>;

/** Tables as arrays, answering at most 1,000 rows a select, like Supabase. A paged read has to be ordered by columns that
 *  no two of its rows share (else pages can repeat or skip rows). `fail` answers an error instead. */
function fakeDb(tables: Record<string, Row[]>) {
  const hooks: { fail?: (table: string, op: string) => boolean } = {};
  const ins: number[] = [], rpcs: Row[] = [], deletes: Row[] = [], inserts: Row[] = [];
  const asked = { deletes: 0 };
  const like = (pattern: string) => new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/[%*]/g, ".*")}$`);
  const from = (table: string) => {
    const tests: ((r: Row) => boolean)[] = [], sort: { col: string; up: boolean }[] = [];
    let span: [number, number] | null = null, cap = Infinity, one = false, head = false, del = false, up = false;
    const add = (t: (r: Row) => boolean) => { tests.push(t); return q; };
    const run = () => {
      if (del) asked.deletes++;
      if (hooks.fail?.(table, del ? "delete" : up ? "upsert" : "select")) return { data: null, count: null, error: { message: "timeout" } };
      const rows = tables[table] || [];
      const hit = rows.filter((r) => tests.every((t) => t(r)));
      if (del) { deletes.push(...hit); return { data: null, error: null }; }
      if (head) return { data: null, count: hit.length, error: null };
      const by = (a: Row, b: Row) => {
        for (const { col, up } of sort) {
          const x = a[col] as number | string, y = b[col] as number | string;
          if (x !== y) return (x < y ? -1 : 1) * (up ? 1 : -1);
        }
        return 0;
      };
      if (sort.length) hit.sort(by);
      if (span && hit.length > 1000) assert.ok(sort.length && hit.every((r, i) => !i || by(hit[i - 1], r) !== 0), `${table}: pages need a unique order`);
      const out = (span ? hit.slice(span[0], span[1] + 1) : hit).slice(0, Math.min(1000, cap));
      return { data: structuredClone(one ? (out[0] ?? null) : out), error: null };
    };
    const q = {
      select: (_c?: string, o?: { head?: boolean }) => { head = Boolean(o?.head); return q; },
      order: (col: string, o?: { ascending?: boolean }) => { sort.push({ col, up: o?.ascending !== false }); return q; },
      limit: (n: number) => { cap = n; return q; },
      range: (f: number, t: number) => { span = [f, t]; return q; },
      maybeSingle: () => { one = true; return q; },
      delete: () => { del = true; return q; },
      upsert: () => { up = true; return q; },
      insert: (rows: Row[]) => { inserts.push(...rows); return q; },
      eq: (c: string, v: unknown) => add((r) => r[c] === v),
      neq: (c: string, v: unknown) => add((r) => r[c] !== v),
      in: (c: string, v: unknown[]) => { ins.push(v.length); const set = new Set(v); return add((r) => set.has(r[c])); },
      is: (c: string) => add((r) => r[c] == null),
      not: (c: string) => add((r) => r[c] != null),
      like: (c: string, v: string) => add((r) => like(v).test(String(r[c]))),
      gte: (c: string, v: number | string) => add((r) => (r[c] as number | string) >= v),
      lte: (c: string, v: number | string) => add((r) => (r[c] as number | string) <= v),
      or: (s: string) => add((r) => s.split(",").some((part) => { const [c, o, ...v] = part.split("."); return o === "like" ? like(v.join(".")).test(String(r[c])) : String(r[c]) === v.join("."); })),
      then: (ok: (v: unknown) => unknown, no?: (e: unknown) => unknown) => Promise.resolve().then(run).then(ok, no),
    };
    return q;
  };
  const rpc = async (_name: string, args: Row) => { rpcs.push(args); return { data: null, error: null }; };
  return { tables, hooks, ins, rpcs, deletes, inserts, asked, db: { from, rpc } as never };
}

/** Runs `fn` with console.error / warn collected instead of printed. */
async function logged<T>(fn: () => Promise<T>): Promise<{ result: T; log: string }> {
  const { error, warn } = console;
  const lines: string[] = [];
  console.error = console.warn = (...a: unknown[]) => { lines.push(a.join(" ")); };
  try { return { result: await fn(), log: lines.join("\n") }; }
  finally { console.error = error; console.warn = warn; }
}

const many = <T>(n: number, row: (i: number) => T) => Array.from({ length: n }, (_, i) => row(i));
const pad = (i: number) => String(i).padStart(5, "0");
const NO_BOOK = { markets: [] } as unknown as MarketBook;

test("every pool of a season's book is read; a failed read leaves none, and is logged", async () => {
  const w = fakeDb({ market_pools: many(1500, (i) => ({ league_id: LEAGUE, season: 2027, market_key: `props-${pad(i)}`, outcome_id: "1", net: 1, volume: 1 })) });
  assert.equal((await loadPools(LEAGUE, 2027, w.db)).size, 1500);
  w.hooks.fail = () => true;
  const { result, log } = await logged(() => loadPools(LEAGUE, 2027, w.db));
  assert.equal(result.size, 0);
  assert.match(log, /market pools.*timeout/);
});

test("every open bet of an earlier season is found and voided", async () => {
  const w = fakeDb({
    leagues: [{ id: LEAGUE, settings: {} }],
    market_positions: many(1500, (i) => ({ league_id: LEAGUE, season: 2026, user_id: USER, market_key: `award-${pad(i)}`, outcome_id: "1", side: "yes" })),
  });
  const d = { games: [] } as unknown as LeagueData;
  await settleBook(LEAGUE, 2027, d, NO_BOOK, false, undefined, w.db, { cut: 0, floor: 0, cashoutFee: 0 });
  assert.equal(w.rpcs.length, 1500);
});

const DONE = { season: { year: 2027, stage: 1, week: 2 }, games: [{ id: 5, final: true, hs: 7, as: 3, home: 1, away: 2 }] } as unknown as LeagueData;

test("a weekly book past the first 1,000 open bets is still settled, and a failed read throws nothing", async () => {
  const at = (i: number, book: number, market_key: string) => ({ league_id: LEAGUE, season: book, user_id: `user-${pad(i)}`, market_key, outcome_id: "1", side: "yes" });
  const w = fakeDb({
    leagues: [{ id: LEAGUE, settings: {} }],
    market_positions: [...many(1000, (i) => at(i, prizeBook(2027, 0), "game-99")), at(1000, prizeBook(2027, 1), "game-5")],
  });
  await settlePrizeBooks(LEAGUE, DONE, NO_BOOK, w.db);
  assert.deepEqual(w.rpcs.map((r) => [r.p_book, r.p_market]), [[prizeBook(2027, 1), "game-5"]]);
  w.hooks.fail = (table) => table === "market_positions";
  const { result, log } = await logged(() => settlePrizeBooks(LEAGUE, DONE, NO_BOOK, w.db));
  assert.equal(result, 0);
  assert.match(log, /settle prize books skipped.*timeout/);
});

const position = (i: number, season: number, cost = 1) => ({ league_id: LEAGUE, season, user_id: USER, market_key: `game-${pad(i)}`, outcome_id: "1", side: "yes", qty: 1, cost });

test("the season page counts every open bet, and says so when the bets or wallets can't be read", async () => {
  const w = fakeDb({ leagues: [{ id: LEAGUE, settings: {} }], market_wallets: [{ league_id: LEAGUE, season: 2027, user_id: USER, cash: 100 }], market_positions: many(1500, (i) => position(i, 2027)) });
  const read = () => sharedState(LEAGUE, 2027, USER, true, {}, null, w.db, async () => null);
  const fine = await read();
  assert.deepEqual([fine.positions.length, fine.leaderboard[0].total, fine.leaderboardFailed, fine.holdingsFailed], [1500, 1600, false, false]);
  for (const table of ["market_positions", "market_wallets"]) {
    w.hooks.fail = (t) => t === table;
    const { result, log } = await logged(read);
    assert.deepEqual([result.currency, result.leaderboard, result.leaderboardFailed, result.holdingsFailed], ["usd", [], true, true], table);
    assert.match(log, /timeout/);
  }
});

test("the Tickets balance counts every unapplied line, and a failed read is never 'nothing'", async () => {
  const w = fakeDb({
    market_positions: many(1500, (i) => ({ ...position(i, 20271), prepaid: 0 })),
    market_ledger: many(1500, (i) => ({ id: i, league_id: LEAGUE, user_id: USER, amount: 2, note: "", applied_by: null, applied_at: null })),
  });
  const read = () => ticketsAvailable(LEAGUE, USER, CFG, "1", w.db, async () => 10_000);
  assert.deepEqual(await read(), { ub: 10_000, open: 1500, pending: 3000, available: 11_500 });
  for (const table of ["market_positions", "market_ledger"]) {
    w.hooks.fail = (t) => t === table;
    await assert.rejects(read(), /Couldn't read open bets and results: timeout/);
  }
});

test("a price chart keeps the newest points past 1,000, oldest first", async () => {
  const points = (n: number) => fakeDb({ market_price_points: many(n, (i) => ({ id: i, league_id: LEAGUE, book: 2027, market_key: "award-mvp", prices: { a: i }, cause: "bet", created_at: String(i) })) });
  const get = (w: ReturnType<typeof points>) => priceHistory(LEAGUE, 2027, "award-mvp", w.db);
  const some = await get(points(1500));
  assert.deepEqual([some.length, some[0].prices.a, some.at(-1)!.prices.a], [1500, 0, 1499]);
  const lots = await get(points(6000));
  assert.deepEqual([lots.length, lots[0].prices.a, lots.at(-1)!.prices.a], [5000, 1000, 5999]);
});

test("a team's bets are built from every trade, and a failed read isn't an empty tab", async () => {
  const trade = (i: number, user_id: string) => ({ id: i, league_id: LEAGUE, season: 2027, user_id, market_key: `game-${pad(i)}`, outcome_id: "1", side: "yes", kind: "buy", qty: 1, amount: 1, created_at: "2027-01-05T12:00:00Z" });
  const w = fakeDb({
    league_members: [{ league_id: LEAGUE, user_id: USER, team_abbr: "AAA" }, { league_id: LEAGUE, user_id: "user-b", team_abbr: "AAA" }],
    // user-b's only trade is past the first page
    market_trades: [...many(1500, (i) => trade(i, USER)), trade(1500, "user-b")],
  });
  const r = await teamBets(LEAGUE, 2027, "AAA", undefined, w.db);
  assert.equal(r.open.length, 1501);
  for (const table of ["market_trades", "league_members"]) {
    w.hooks.fail = (t) => t === table;
    await assert.rejects(teamBets(LEAGUE, 2027, "AAA", undefined, w.db), /timeout/);
  }
});

test("every snapshotted line waiting for a result is graded, past 1,000", async () => {
  const d = { season: { year: 2027 }, games: [{ id: 5, final: true, forced: true }], players: [], teams: [] } as unknown as LeagueData;
  const w = fakeDb({ market_line_snapshots: many(1500, (i) => ({ league_id: LEAGUE, season: 2027, game_id: 5, market_key: "game-5", outcome_id: pad(i), kind: "game", hit: null })) });
  await settleSnapshots(LEAGUE, d, NO_BOOK, w.db);
  // the void lines go 500 to a request
  assert.deepEqual([w.deletes.length, w.asked.deletes, w.ins], [1500, 3, [500, 500, 500]]);
  w.hooks.fail = (_t, op) => op === "delete";
  assert.match((await logged(() => settleSnapshots(LEAGUE, d, NO_BOOK, w.db))).log, /couldn't delete void lines league-a timeout/);
  w.hooks.fail = () => true;
  const { result, log } = await logged(() => settleSnapshots(LEAGUE, d, NO_BOOK, w.db));
  assert.equal(result, 0);
  assert.match(log, /settle snapshots.*timeout/);
});

test("results that can't be saved are logged and not counted", async () => {
  const d = { season: { year: 2027 }, games: [{ id: 5, stage: 1, week: 0, home: 1, away: 2, final: true, hs: 7, as: 3 }], players: [], teams: [] } as unknown as LeagueData;
  const mb = { markets: [{ key: "game-5", gameId: 5, outcomes: [{ id: "1" }, { id: "2" }] }] } as unknown as MarketBook;
  const w = fakeDb({ market_line_snapshots: [{ league_id: LEAGUE, season: 2027, game_id: 5, market_key: "game-5", outcome_id: "1", kind: "game", hit: null }] });
  w.hooks.fail = (_t, op) => op === "upsert";
  const { result, log } = await logged(() => settleSnapshots(LEAGUE, d, mb, w.db));
  assert.equal(result, 0);
  assert.match(log, /couldn't save results league-a timeout/);
});

test("settled lines are paged in a unique order, and a failed read isn't no results", async () => {
  const w = fakeDb({ market_line_snapshots: many(1500, (i) => ({ league_id: LEAGUE, season: 2027, week: 1, market_key: `props-${i % 3}`, outcome_id: pad(i), kind: "prop", hit: true })) });
  assert.equal((await settledLines(LEAGUE, "prop", w.db)).length, 1500);
  w.hooks.fail = () => true;
  await assert.rejects(settledLines(LEAGUE, "prop", w.db), /timeout/);
});

const BOARD = { markets: [{ key: "champion", outcomes: [{ id: "1", p: 0.5, state: "open" }, { id: "2", p: 0.5, state: "open" }], kind: "exclusive" }] } as unknown as MarketBook;

test("prices made without the pools never go into the price history", async () => {
  const w = fakeDb({ market_pools: [], market_price_points: [] });
  w.hooks.fail = (t) => t === "market_pools";
  const { result: unread } = await logged(() => bookPools("league-b", 2027, w.db));
  assert.deepEqual([unread.pools.size, unread.record], [0, null]);
  await logged(() => recordAfterTrade("league-b", 2027, BOARD.markets[0], w.db));
  assert.equal(w.inserts.length, 0);
  w.hooks.fail = undefined;
  await (await bookPools("league-b", 2027, w.db)).record!(BOARD);
  await recordAfterTrade("league-b", 2027, BOARD.markets[0], w.db);
  assert.deepEqual(w.inserts.map((r) => r.cause), ["sync", "bet"]);
});

test("names that can't be read empty a team's tab, not the member off it; elsewhere they are only left out", async () => {
  for (const table of ["ea_connections", "profiles"]) {
    const w = fakeDb({ league_members: [{ league_id: LEAGUE, user_id: USER, team_abbr: null }], market_trades: [], profiles: [], ea_connections: [{ user_id: USER, persona_name: "Made Up Name" }] });
    w.hooks.fail = (t) => t === table;
    await assert.rejects(teamBets(LEAGUE, 2027, "AAA", "Made Up Name", w.db), /Couldn't read members' names: timeout/, table);
    const { result, log } = await logged(() => memberNames([USER], w.db));
    assert.equal(result.get(USER), table === "profiles" ? "Made Up Name" : undefined, table);
    assert.match(log, /member names timeout/, table);
  }
});

test("reposting voids reads all of them, and fails rather than posting part", async () => {
  const now = new Date().toISOString();
  const w = fakeDb({
    market_trade_voids: many(1500, (i) => ({ trade_id: i, league_id: LEAGUE, delta: 1, reason: "r", voided_by: "a", created_at: now })),
    market_trades: many(1500, (i) => ({ id: i, season: 2027, user_id: USER, market_key: "game-5", outcome_id: "1", side: "yes" })),
  });
  let posted = 0;
  const run = () => repostVoids(LEAGUE, 1, undefined, w.db, async (_l, bets) => { posted += bets.length; });
  assert.equal(await run(), 1500);
  assert.equal(posted, 1500);
  assert.ok(Math.max(...w.ins) <= 500);
  for (const table of ["market_trade_voids", "market_trades"]) {
    w.hooks.fail = (t) => t === table;
    await assert.rejects(run(), /timeout/);
  }
  assert.equal(posted, 1500);
});

test("the week's recap leaves out every voided bet, however many, and isn't written on a failed read", async () => {
  const d = { season: { year: 2027 }, games: [{ id: 5, stage: 1, week: 0, home: 1, away: 2, final: true, hs: 7, as: 3 }], teams: [], players: [], weeks: [] } as unknown as LeagueData;
  const w = fakeDb({
    market_trades: many(1500, (i) => ({ id: i, league_id: LEAGUE, season: 2027, user_id: USER, market_key: "game-5", outcome_id: "1", side: "yes", kind: "buy", qty: 1, amount: 1, price_before: 0.5 })),
    market_trade_voids: many(1500, (i) => ({ trade_id: i })),
  });
  const recap = () => weekRecap(LEAGUE, d, NO_BOOK, "play", 0, "https://example.invalid", w.db);
  await recap();
  // the three batches of voids (what comes after is the members' names)
  assert.deepEqual(w.ins.slice(0, 3), [500, 500, 500]);
  w.hooks.fail = (t) => t === "market_trade_voids";
  await assert.rejects(recap(), /recap voids: timeout/);
});

test("the recap's names and week trades come from the database it was given", async () => {
  const d = { season: { year: 2027 }, games: [{ id: 5, stage: 1, week: 0, home: 1, away: 2, final: true, hs: 7, as: 3 }], teams: [], players: [], weeks: [] } as unknown as LeagueData;
  const book = prizeBook(2027, 0);
  const trade = (season: number) => ({ id: 1, league_id: LEAGUE, season, user_id: USER, market_key: "game-5", outcome_id: "1", side: "yes", kind: "buy", qty: 200, amount: 100, price_before: 0.5 });
  for (const mode of ["play", "prize"] as const) {
    const w = fakeDb({
      leagues: [{ id: LEAGUE, prizeWeekProtect: { [book]: true } }], market_trade_voids: [], market_trade_voids_live: [],
      // a bet, and what it paid: enough to make a top week
      market_trades: [trade(mode === "play" ? 2027 : book), { ...trade(mode === "play" ? 2027 : book), id: 2, kind: "settle", amount: 20000 }],
      market_wallets: [{ league_id: LEAGUE, season: book, user_id: USER, cash: 99999 }], market_ledger: [], market_line_snapshots: [], market_positions: [],
      profiles: [], ea_connections: [{ user_id: USER, persona_name: "Made Up Name" }],
    });
    const read: string[] = [];
    w.hooks.fail = (t) => { read.push(t); return false; };
    const out = JSON.stringify(await weekRecap(LEAGUE, d, NO_BOOK, mode, 0, "https://example.invalid", w.db));
    assert.match(out, /Made Up Name/, mode);
    // Option B reads the names again for its top weeks, and works their profit out from the week's trades
    if (mode === "prize") assert.deepEqual(["ea_connections", "market_trade_voids_live"].map((table) => read.filter((t) => t === table).length), [2, 1]);
  }
});

// ---------------------------------------------------------------- Option B page state

const BOOK = prizeBook(2027, 2);
const OPEN = { season: { year: 2027, stage: 1, week: 2 }, weeks: [], games: [{ id: 9, stage: 1, week: 2, home: 1, away: 2 }] } as unknown as LeagueData;

function prize(bets = 1) {
  const w = fakeDb({
    leagues: [{ id: LEAGUE, settings: {} }],
    market_wallets: [{ league_id: LEAGUE, season: BOOK, user_id: USER, cash: 9000 }],
    market_positions: many(bets, (i) => position(i, BOOK, 1)),
    market_trades: [], market_trade_voids_live: [], market_ledger: [], league_members: [], profiles: [], ea_connections: [],
    market_picks: [{ id: 1, league_id: LEAGUE, season: 2027, user_id: USER, market_key: "champion", outcome_id: "1", price: 0.25, created_at: "2027-01-01T00:00:00.000Z" }],
  });
  const read = () => prizeState(LEAGUE, OPEN, USER, true, {}, w.db, async () => ({ prizeWeekProtect: { [BOOK]: true } }));
  return { w, read };
}

test("Option B picks come from the database it was given; unread rules are said, with the standard ones shown", async () => {
  const { w, read } = prize();
  assert.deepEqual((await read()).prize!.picks.map((p) => [p.m, p.o, p.price]), [["champion", "1", 0.25]]);
  assert.equal((await read()).balanceError, undefined);
  const { result: s, log } = await logged(() => prizeState(LEAGUE, OPEN, USER, true, {}, w.db, async () => null));
  assert.match(s.balanceError!, /Couldn't read the league's weekly rules/);
  assert.match(log, /prize rules not read/);
});

test("Option B counts every open bet past 1,000", async () => {
  const { read } = prize(1500);
  const s = await read();
  assert.deepEqual([s.positions.length, s.prize!.weeks[0].inBets, s.prize!.weeks[0].unknown, s.holdingsFailed], [1500, 1500, undefined, false]);
});

test("failed week trades drop the prize numbers only: the page stays on chips with the balance and bets", async () => {
  for (const table of ["market_trades", "market_trade_voids_live"]) {
    const { w, read } = prize();
    let reads = 0;
    // the first read of market_trades is the week's; the viewer's recent activity is a later one
    w.hooks.fail = (t) => t === table && ++reads === 1;
    const { result: s, log } = await logged(read);
    const week = s.prize!.weeks[0];
    assert.deepEqual([s.currency, week.cash, week.inBets, week.unknown, week.prize, week.next], ["chips", 9000, 1, "profit", 0, null], table);
    assert.deepEqual([s.positions.length, s.leaderboard, s.leaderboardFailed, s.holdingsFailed], [1, [], true, false], table);
    assert.match(log, /prize week trades.*timeout/);
  }
});

test("failed Option B wallets or open bets keep the page on chips and show no made-up balance", async () => {
  for (const table of ["market_wallets", "market_positions"]) {
    const { w, read } = prize();
    w.hooks.fail = (t) => t === table;
    const { result: s } = await logged(read);
    assert.deepEqual([s.currency, s.prize!.weeks[0].unknown, s.prize!.weeks[0].cash, s.holdingsFailed, s.leaderboard], ["chips", "balance", 0, true, []], table);
    assert.match(s.balanceError!, /Couldn't read your weekly balance/);
  }
});
