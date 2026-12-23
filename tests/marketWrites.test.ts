// Markets money writes: weekly prizes fail closed, award corrections are one database step, and a stake or trade with no
// clear answer is never refunded on the spot or dropped. A small in-memory database; UnbelievaBoat and Discord are
// fakes. No network, no real Supabase client; every id and name is made up. (The correction function itself runs against
// a real Postgres in marketCorrectSql.test.ts.)
import { test } from "node:test";
import assert from "node:assert/strict";
import { awardPrizes, prizeWarning, type AwardDeps } from "../src/lib/prizes";
import { correctAwardBets, houseLedger, placeTrade, settleBook, settleFinished, sharedState, ticketsAvailable, verifyKickoff, voidDeltas, type TradeDeps } from "../src/lib/marketStore";
import { weekTrades } from "../src/lib/prizeTrades";
import { correctAndSettle, type Corrected } from "../src/lib/awardFix";
import { cardMoney, payoutButton, postPayoutReport, type PayDeps, type ReportDeps } from "../src/lib/discord/payouts";
import { isUnclear, markFromSite, owedByMember } from "../src/lib/payoutLines";
import { moveTickets, ticketsConfig } from "../src/lib/tickets";
import { prizeBook } from "../src/lib/marketMode";
import type { LeagueData } from "../src/lib/league/types";
import type { Market, MarketBook } from "../src/lib/league/marketTypes";

const LEAGUE = "league-a", USER = "user-a", DISCORD = "111111111111111111";
const CFG = { guildId: "guild", field: "cash" as const };

type Row = Record<string, unknown>;
type Fail = { message: string; code?: string };
type RpcAnswer = { data: unknown; error: Fail | null; status?: number };
type Op = { table: string; kind: "select" | "update" | "insert" | "upsert" };

/** Tables as arrays. `fail` answers an error (or a missing count) instead; `rpc` stands in for the database functions
 *  ("hang" answers only when the call is aborted). At most 1,000 rows a select, like Supabase. */
function fakeDb(tables: Record<string, Row[]> = {}) {
  const hooks: { fail?: (op: Op) => Fail | "nocount" | null | undefined; rpc?: (name: string, args: Row) => RpcAnswer | "hang" } = {};
  const writes: (Op & { rows: Row[] })[] = [];
  const rpcs: { name: string; args: Row }[] = [];
  const ins: number[] = [];
  let nextId = 1000;
  const like = (pattern: string) => new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/[%*]/g, ".*")}$`);
  const match = (r: Row, col: string, op: string, v: string): boolean =>
    op === "is" ? r[col] == null : op === "like" ? r[col] != null && like(v).test(String(r[col])) : r[col] === v;
  const from = (table: string) => {
    const tests: ((r: Row) => boolean)[] = [];
    const op: Op = { table, kind: "select" };
    let payload: Row[] = [], one = false, head = false, cols = "", span: [number, number] | null = null;
    const add = (t: (r: Row) => boolean) => { tests.push(t); return q; };
    // "alias:column->key", as in "economy:settings->economy"
    const shape = (r: Row) => (!cols.includes("->") ? r : Object.fromEntries(cols.split(",").map((c) => {
      const [alias, path] = c.trim().split(":");
      const [col, key] = path.split("->");
      return [alias, (r[col] as Row | undefined)?.[key] ?? null];
    })));
    const run = () => {
      const failed = hooks.fail?.(op);
      if (failed === "nocount") return { data: null, count: null, error: null };
      if (failed) return { data: null, count: null, error: failed };
      const rows = (tables[table] ||= []);
      if (op.kind === "insert") {
        const added = payload.map((p) => ({ id: nextId++, applied_at: null, applied_by: null, created_at: new Date().toISOString(), ...p }));
        rows.push(...added);
        writes.push({ ...op, rows: added });
        return { data: one ? added[0] : added, error: null };
      }
      if (op.kind === "upsert") { writes.push({ ...op, rows: payload }); return { data: null, error: null }; }
      let hit = rows.filter((r) => tests.every((t) => t(r)));
      if (op.kind === "update") { hit.forEach((r) => Object.assign(r, payload[0])); writes.push({ ...op, rows: hit }); }
      if (head) return { data: null, count: hit.length, error: null };
      if (span) hit = hit.slice(span[0], span[1] + 1);
      const out = hit.slice(0, 1000).map(shape);
      return { data: structuredClone(one ? (out[0] ?? null) : out), error: null };
    };
    const q = {
      select: (c?: string, o?: { head?: boolean }) => { cols = c ?? ""; head = Boolean(o?.head); return q; },
      insert: (p: Row | Row[]) => { op.kind = "insert"; payload = Array.isArray(p) ? p : [p]; return q; },
      update: (p: Row) => { op.kind = "update"; payload = [p]; return q; },
      upsert: (p: Row) => { op.kind = "upsert"; payload = [p]; return q; },
      single: () => { one = true; return q; },
      maybeSingle: () => { one = true; return q; },
      order: () => q, limit: () => q,
      range: (f: number, t: number) => { span = [f, t]; return q; },
      eq: (c: string, v: unknown) => add((r) => r[c] === v),
      neq: (c: string, v: unknown) => add((r) => r[c] !== v),
      in: (c: string, v: unknown[]) => { ins.push(v.length); return add((r) => v.includes(r[c])); },
      is: (c: string) => add((r) => r[c] == null),
      not: (c: string) => add((r) => r[c] != null),
      like: (c: string, v: string) => add((r) => match(r, c, "like", v)),
      gt: (c: string, v: number | string) => add((r) => (typeof v === "number" ? Number(r[c]) > v : String(r[c]) > v)),
      gte: (c: string, v: number | string) => add((r) => (typeof v === "number" ? Number(r[c]) >= v : String(r[c]) >= v)),
      lte: (c: string, v: number | string) => add((r) => (typeof v === "number" ? Number(r[c]) <= v : String(r[c]) <= v)),
      or: (s: string) => add((r) => s.split(",").some((part) => { const [c, o, ...v] = part.split("."); return match(r, c, o, v.join(".")); })),
      then: (ok: (v: unknown) => unknown, no?: (e: unknown) => unknown) => Promise.resolve().then(run).then(ok, no),
    };
    return q;
  };
  const rpc = (name: string, args: Row) => {
    rpcs.push({ name, args });
    let signal: AbortSignal | undefined;
    const run = () => {
      const a = hooks.rpc?.(name, args) ?? { data: null, error: null, status: 200 };
      if (a !== "hang") return a;
      return new Promise<RpcAnswer>((done) => signal?.addEventListener("abort", () => done({ data: null, error: { message: "AbortError: aborted", code: "" }, status: 0 })));
    };
    const q = {
      abortSignal: (s: AbortSignal) => { signal = s; return q; },
      then: (ok: (v: unknown) => unknown, no?: (e: unknown) => unknown) => Promise.resolve().then(run).then(ok, no),
    };
    return q;
  };
  return { tables, hooks, writes, rpcs, ins, client: () => ({ from, rpc }) as never };
}

/** Runs `fn` with console.error / warn collected instead of printed. */
async function logged<T>(fn: () => Promise<T>): Promise<{ result: T; log: string }> {
  const { error, warn } = console;
  const lines: string[] = [];
  console.error = console.warn = (...a: unknown[]) => { lines.push(a.join(" ")); };
  try { return { result: await fn(), log: lines.join("\n") }; }
  finally { console.error = error; console.warn = warn; }
}

// ---------------------------------------------------------------- weekly prizes

const BOOK = prizeBook(2027, 0), BOOK2 = prizeBook(2027, 1);
const game = (week: number) => ({ stage: 1, week, home: 1, away: 2, final: true });
const DATA = { season: { year: 2027, stage: 1, week: 2, title: "Week 3" }, weeks: [], games: [game(0), game(1)] } as unknown as LeagueData;

function prizeWorld(books = [BOOK], settings: Row = {}) {
  const db = fakeDb({ market_wallets: books.map((season) => ({ league_id: LEAGUE, season, user_id: USER, cash: 12_000 })), market_positions: [], market_ledger: [] });
  const deps: AwardDeps = { db: db.client, settings: async () => settings };
  return { db, deps, lines: () => db.tables.market_ledger, award: () => awardPrizes(LEAGUE, DATA, deps) };
}

test("a finished week with no open bets pays its prize once", async () => {
  const w = prizeWorld();
  assert.deepEqual(await w.award(), { written: 1, failed: null });
  assert.equal(w.lines().length, 1);
  assert.equal(w.lines()[0].market_key, `prize-${BOOK}`);
  assert.ok(Number(w.lines()[0].amount) > 0);
  assert.deepEqual(await w.award(), { written: 0, failed: null });
});

test("an open bet holds the week's prize", async () => {
  const w = prizeWorld();
  w.db.tables.market_positions.push({ league_id: LEAGUE, season: BOOK, user_id: USER });
  assert.equal((await w.award()).written, 0);
  assert.equal(w.lines().length, 0);
});

test("when counting open bets fails, nothing is awarded that run, not even a week that counted fine", async () => {
  for (const answer of [{ message: "statement timeout" }, "nocount"] as const) {
    const w = prizeWorld([BOOK, BOOK2]);
    let counts = 0;
    w.db.hooks.fail = (op) => (op.table === "market_positions" && ++counts === 2 ? answer : null);
    const { result, log } = await logged(w.award);
    assert.equal(result.written, 0);
    assert.match(result.failed!, /couldn't count open bets/);
    assert.equal(w.lines().length, 0);
    assert.match(log, /prizes not awarded.*couldn't count open bets/);
  }
});

test("when the league's settings can't be read, nothing is awarded on the default rules", async () => {
  for (const settings of [async () => null, async () => { throw new Error("fetch failed"); }]) {
    const w = prizeWorld();
    const { result, log } = await logged(() => awardPrizes(LEAGUE, DATA, { ...w.deps, settings }));
    assert.equal(result.written, 0);
    assert.ok(result.failed);
    assert.equal(w.lines().length, 0);
    assert.match(log, /prizes not awarded/);
  }
});

test("when the wallets or the paid prizes can't be read, nothing is written and nothing throws", async () => {
  for (const table of ["market_wallets", "market_ledger"]) {
    const w = prizeWorld();
    w.db.hooks.fail = (op) => (op.table === table && op.kind === "select" ? { message: "timeout" } : null);
    const { result } = await logged(w.award);
    assert.equal(result.written, 0);
    assert.ok(result.failed);
    assert.equal(w.db.writes.length, 0);
  }
});

test("more than 1,000 wallets are all read and paid", async () => {
  const w = prizeWorld();
  w.db.tables.market_wallets = Array.from({ length: 1001 }, (_, i) => ({ league_id: LEAGUE, season: BOOK, user_id: `user-${i}`, cash: 12_000 }));
  assert.equal((await w.award()).written, 1001);
});

/** A week under "the first 10,000 bet carry no downside": lose 4,000, win 3,000 on 6,000, lose 1,000 past the
 *  allowance, then a correction gives 500 of that back. The wallet alone would say a loss. */
function protectedWeek() {
  const w = prizeWorld([BOOK], { prizeWeekStart: { [BOOK]: 10_000 }, prizeWeekProtect: { [BOOK]: true } });
  w.db.tables.market_wallets = [{ league_id: LEAGUE, season: BOOK, user_id: USER, cash: 8_000 }];
  let id = 0;
  const t = (outcome_id: string, kind: string, amount: number) => ({ id: ++id, league_id: LEAGUE, season: BOOK, user_id: USER, market_key: "game-1", outcome_id, side: "yes", kind, qty: 10, amount });
  w.db.tables.market_trades = [t("a", "buy", 4_000), t("a", "settle", 0), t("b", "buy", 6_000), t("b", "settle", 9_000), t("c", "buy", 1_000), t("c", "settle", 0)];
  w.db.tables.market_trade_voids_live = [{ league_id: LEAGUE, trade_id: 6, delta: 500 }];
  return w;
}

test("a protected week is paid on its prize profit: exact amounts", async () => {
  const w = protectedWeek();
  assert.equal((await w.award()).written, 1);
  const line = w.lines()[0];
  assert.deepEqual([line.amount, line.cost, line.payout], [6500, 10_000, 8_000]);
  assert.match(String(line.note), /\+2,500 chips profit → 6,500 Tickets/);
});

test("a protected week whose trades or corrections can't be read is not paid on less", async () => {
  for (const table of ["market_trades", "market_trade_voids_live"]) {
    const w = protectedWeek();
    w.db.hooks.fail = (op) => (op.table === table ? { message: "timeout" } : null);
    const { result } = await logged(w.award);
    assert.match(result.failed!, /week (trades|voids)/);
    assert.equal(w.db.writes.length, 0);
  }
});

test("a week's corrections are read past 1,000", async () => {
  const db = fakeDb({ market_trades: [], market_trade_voids_live: Array.from({ length: 1001 }, (_, i) => ({ league_id: LEAGUE, trade_id: i + 1, delta: 1 })) });
  assert.equal((await weekTrades(LEAGUE, BOOK, db.client())).voids.size, 1001);
});

// ---------------------------------------------------------------- award corrections

const AWARD = "award-mvp", ABOOK = 20271;

/** One bettor on the old winner (paid 1,000) and one on Madden's (paid 0), in a league with a 10% house cut. `rpc` acts
 *  as migration 0031 does: one void per settle row, and the ledger line with it. */
function awardWorld(tickets = true) {
  const book = tickets ? ABOOK : 2027;
  const trade = (id: number, user_id: string, kind: string, amount: number, outcome_id = "20") => ({ id, league_id: LEAGUE, season: book, market_key: AWARD, user_id, outcome_id, side: "yes", qty: 6, amount, kind });
  const db = fakeDb({
    leagues: [{ id: LEAGUE, settings: { economy: { cut: 0.1 } } }],
    market_trades: [trade(1, "user-a", "settle", 1000, "10"), trade(2, "user-b", "settle", 0), trade(3, "user-b", "buy", 4), trade(4, "user-b", "sell", 1)],
    market_trade_voids: [],
    market_ledger: [{ id: 1, league_id: LEAGUE, book, market_key: AWARD, kind: "result", user_id: "user-b", outcome_id: "20", side: "yes", cost: 300 }],
  });
  const apply = (_name: string, a: Row): RpcAnswer => {
    if (db.tables.market_trade_voids.some((v) => v.trade_id === a.p_trade)) return { data: { r: "done", moved: a.p_delta }, error: null };
    db.tables.market_trade_voids.push({ trade_id: a.p_trade, delta: a.p_delta, requested: a.p_delta });
    db.tables.market_ledger.push({ league_id: LEAGUE, trade_id: a.p_trade, kind: "void", amount: a.p_delta });
    return { data: { r: "ok", moved: a.p_delta }, error: null };
  };
  db.hooks.rpc = apply;
  const run = (winners = ["20"], markets = [AWARD]) => correctAwardBets({ leagueId: LEAGUE, book, corrections: markets.map((market) => ({ market, winners: new Set(winners), title: "MVP" })), tickets, by: "Admin (site)" }, db.client());
  const asked = () => db.rpcs.map((r) => [r.args.p_trade, r.args.p_delta, r.args.p_pay, r.args.p_cost]);
  return { db, run, apply, asked };
}

test("a correction goes through the one database function, never as separate writes", async () => {
  for (const tickets of [true, false]) {
    const w = awardWorld(tickets);
    const out = await w.run();
    assert.equal(out.fixed, 2);
    assert.deepEqual(w.db.rpcs.map((r) => [r.name, r.args.p_tickets]), [["market_correct_award", tickets], ["market_correct_award", tickets]]);
    assert.equal(w.db.writes.length, 0);
  }
});

test("exact correction amounts, from what each bet cost and the league's own house cut", async () => {
  // Tickets: 6 contracts pay 600; 10% of the 300 profit over the ledger's cost stays with the house
  const t = awardWorld(true);
  await t.run();
  assert.deepEqual(t.asked(), [[2, 570, 570, 300], [1, -1000, 0, 0]]);
  // play money: 6 contracts pay $6; the cost is buys less sells ($3)
  const p = awardWorld(false);
  await p.run();
  assert.deepEqual(p.asked(), [[2, 5.7, 5.7, 3], [1, -1000, 0, 0]]);
});

test("retrying after a lost answer pays nothing twice", async () => {
  const w = awardWorld();
  // the database commits, but the answer never arrives
  w.db.hooks.rpc = (name, a) => { w.apply(name, a); return { data: null, error: { message: "fetch failed", code: "" }, status: 0 }; };
  const first = await logged(() => w.run());
  assert.deepEqual([first.result.fixed, first.result.failed, first.result.stuck.length], [0, 2, 0]);
  w.db.hooks.rpc = w.apply;
  const again = await w.run();
  assert.deepEqual([again.fixed, again.failed, again.stuck.length], [0, 0, 0]);
  assert.equal(w.db.rpcs.length, 2);
});

test("a correction another run already made isn't counted as fixed or as stuck", async () => {
  const w = awardWorld(); // the earlier read saw no void, the function finds one
  w.db.hooks.rpc = (_n, a) => ({ data: { r: "done", moved: a.p_delta }, error: null });
  const out = await w.run();
  assert.deepEqual([out.fixed, out.failed, out.stuck.length, out.users.size, out.writtenOff], [0, 0, 0, 0, 0]);
});

test("a bet already corrected by a different amount is stuck, with what's left to do from what actually moved", async () => {
  const w = awardWorld();
  w.db.hooks.rpc = () => ({ data: { r: "other", moved: -40 }, error: null });
  assert.deepEqual((await w.run()).stuck, [{ userId: "user-b", trade: 2, due: 610 }, { userId: "user-a", trade: 1, due: -960 }]);
  const known = awardWorld();
  known.db.tables.market_trade_voids.push({ trade_id: 1, delta: -40, requested: null });
  const out = await known.run();
  assert.deepEqual([out.stuck, out.fixed, known.db.rpcs.length], [[{ userId: "user-a", trade: 1, due: -960 }], 1, 1]);
  // cut short (asked -1,000, moved -200), then the winner changed back: by what moved, $260 too much is still there
  const back = awardWorld(false);
  back.db.tables.market_trade_voids.push({ trade_id: 1, delta: -200, requested: -1000 });
  back.db.tables.market_trades = back.db.tables.market_trades.slice(0, 1);
  assert.deepEqual((await back.run(["10"])).stuck, [{ userId: "user-a", trade: 1, due: -794.6 }]);
});

test("a correction cut short at an empty wallet isn't asked again for the rest, and is said", async () => {
  const w = awardWorld(false);
  w.db.tables.market_trade_voids.push({ trade_id: 1, delta: -200, requested: -1000 });
  const out = await w.run();
  assert.deepEqual([out.stuck.length, out.fixed, out.writtenOff], [0, 1, 800]);
  assert.deepEqual(w.db.rpcs.map((r) => r.args.p_trade), [2]);
});

test("what the database couldn't take back is counted", async () => {
  for (const r of ["ok", "done"]) {
    const w = awardWorld(false);
    w.db.hooks.rpc = (_n, a) => ({ data: { r, moved: Number(a.p_delta) < 0 ? -250 : a.p_delta }, error: null });
    assert.equal((await w.run()).writtenOff, 750, r);
  }
});

test("when a member's payment doesn't go through, nothing is taken from their play wallet that run", async () => {
  const w = awardWorld(false);
  w.db.tables.market_trades.forEach((t) => { t.user_id = "user-a"; });
  w.db.hooks.rpc = () => ({ data: null, error: { code: "", message: "fetch failed" }, status: 0 });
  const { result } = await logged(() => w.run());
  assert.deepEqual([w.db.rpcs.length, result.failed, result.fixed], [1, 2, 0]);
  assert.ok(Number(w.db.rpcs[0].args.p_delta) > 0);
});

test("payments go in first across every market of the save, and nothing moves unless every market could be read", async () => {
  const two = () => {
    const w = awardWorld(false);
    w.db.tables.market_trades[1].market_key = "award-other";
    return w;
  };
  const w = two();
  await w.run(["20"], [AWARD, "award-other"]);
  assert.deepEqual(w.db.rpcs.map((r) => Number(r.args.p_delta) > 0), [true, false]);
  const broken = two();
  let reads = 0;
  broken.db.hooks.fail = (op) => (op.table === "market_trade_voids" && ++reads === 2 ? { message: "timeout" } : null);
  await assert.rejects(broken.run(["20"], [AWARD, "award-other"]), /Couldn't read earlier corrections/);
  assert.equal(broken.db.rpcs.length, 0);
});

test("over 1,000 settled bets: earlier corrections are asked for 500 at a time and every cost is read", async () => {
  const w = awardWorld();
  const users = Array.from({ length: 1001 }, (_, i) => `user-${i}`);
  w.db.tables.market_trades = users.map((u, i) => ({ id: i + 1, league_id: LEAGUE, season: ABOOK, market_key: AWARD, user_id: u, outcome_id: "20", side: "yes", qty: 6, amount: 0, kind: "settle" }));
  w.db.tables.market_ledger = users.map((u, i) => ({ id: i + 1, league_id: LEAGUE, book: ABOOK, market_key: AWARD, kind: "result", user_id: u, outcome_id: "20", side: "yes", cost: 300 }));
  assert.equal((await w.run()).fixed, 1001);
  assert.deepEqual(w.db.ins, [500, 500, 1]);
  assert.equal(w.db.rpcs.at(-1)!.args.p_pay, 570);
});

test("without migration 0031 the correction is refused and nothing is written", async () => {
  for (const code of ["PGRST202", "42883"]) {
    const w = awardWorld();
    w.db.hooks.rpc = () => ({ data: null, error: { code, message: "no such function" }, status: 404 });
    await assert.rejects(w.run(), /need migration 0031/);
    assert.equal(w.db.writes.length, 0);
    assert.equal(w.db.rpcs.length, 1);
  }
});

test("a failed read stops the correction before anything is paid", async () => {
  for (const table of ["leagues", "market_trade_voids", "market_ledger"]) {
    const w = awardWorld();
    w.db.hooks.fail = (op) => (op.table === table ? { message: "timeout" } : null);
    await assert.rejects(w.run(), /Couldn't read/);
    assert.equal(w.db.rpcs.length, 0);
  }
});

// ---------------------------------------------------------------- the admin panel's award save

const NONE: Corrected = { fixed: 0, stuck: [], failed: 0, users: new Set(), writtenOff: 0 };
const save = (over: Partial<Parameters<typeof correctAndSettle>[0]> = {}) => correctAndSettle({
  title: "MVP", tickets: false, correct: async () => NONE, settle: async () => ({ n: 0, unsettled: [] }),
  refresh: async () => {}, names: async () => new Map([[USER, "Member A"]]), ...over,
});

test("a correction that throws still lets open bets settle, and the reply says why", async () => {
  let settled = 0, refreshed = 0;
  const { result, log } = await logged(() => save({
    correct: async () => { throw new Error("Award corrections need migration 0031"); },
    settle: async () => { settled++; return { n: 2, unsettled: [] }; },
    refresh: async () => { refreshed++; },
  }));
  assert.deepEqual([settled, refreshed], [1, 1]);
  assert.match(result, /2 open bets settled\..*weren't all corrected\. Award corrections need migration 0031/);
  assert.doesNotMatch(result, /weren't all settled/);
  assert.match(log, /award correction.*0031/);
});

test("the reply says what was corrected, written off, left to fix by hand, and not confirmed", async () => {
  const text = await save({ correct: async () => ({ fixed: 2, failed: 2, users: new Set([USER]), writtenOff: 800, stuck: [{ userId: USER, trade: 12, due: -370 }, { userId: "user-b", trade: 13, due: 20.5 }] }) });
  assert.match(text, /2 bets that had settled.*\(1 member\)/);
  assert.match(text, /\$800\.00 couldn't be taken back because a wallet stops at 0, and was written off/);
  assert.match(text, /2 bets were already corrected once and need fixing by hand: Member A \(trade #12\): take back \$370\.00; Member \(trade #13\): add \$20\.50\./);
  assert.match(text, /2 corrections couldn't be confirmed/);
});

test("the reply warns when open bets weren't settled", async () => {
  for (const unsettled of [null, ["game-5"]]) {
    assert.match(await save({ settle: async () => ({ n: 0, unsettled }) }), /Open bets weren't all settled/);
  }
  assert.doesNotMatch(await save(), /⚠️/);
});

test("the Tickets setting can be required: an unreadable league is an error, not play money", async () => {
  const before = process.env.UNBELIEVABOAT_TOKEN;
  process.env.UNBELIEVABOAT_TOKEN = "test";
  try {
    const league = async () => null;
    await assert.rejects(ticketsConfig("tst", { strict: true, league }), /couldn't read the league/);
    assert.equal(await ticketsConfig("tst", { league }), null);
  } finally {
    if (before === undefined) delete process.env.UNBELIEVABOAT_TOKEN; else process.env.UNBELIEVABOAT_TOKEN = before;
  }
});

// ---------------------------------------------------------------- settlement

test("nothing settles on the default house cut when the settings can't be read", async () => {
  const world = () => fakeDb({
    leagues: [{ id: LEAGUE, settings: { economy: { cut: 0.1 } } }],
    market_positions: [{ league_id: LEAGUE, season: ABOOK, market_key: "game-5", outcome_id: "1" }],
  });
  const d = { games: [{ id: 5, final: true, hs: 7, as: 3, home: 1, away: 2 }] } as unknown as LeagueData;
  const run = (db: ReturnType<typeof world>) => settleFinished(LEAGUE, ABOOK, d, { markets: [] } as unknown as MarketBook, true, undefined, db.client());
  const down = world();
  down.hooks.fail = (op) => (op.table === "leagues" ? { message: "timeout" } : null);
  const { result, log } = await logged(() => run(down));
  assert.equal(result, 0);
  assert.equal(down.rpcs.length, 0);
  assert.match(log, /settle skipped/);
  const book = { markets: [] } as unknown as MarketBook;
  const pass = (db: ReturnType<typeof world>) => logged(() => settleBook(LEAGUE, ABOOK, d, book, true, undefined, db.client())).then((r) => r.result);
  assert.deepEqual(await pass(down), { n: 0, unsettled: null });
  const blind = world();
  blind.hooks.fail = (op) => (op.table === "market_positions" ? { message: "timeout" } : null);
  assert.deepEqual(await pass(blind), { n: 0, unsettled: null });
  const refused = world();
  refused.hooks.rpc = () => ({ data: null, error: { message: "no" } });
  assert.deepEqual(await pass(refused), { n: 0, unsettled: ["game-5"] });
  const up = world();
  assert.equal(await run(up), 1);
  assert.deepEqual([up.rpcs[0].name, up.rpcs[0].args.p_cut], ["market_settle2", 0.1]);
});

test("more than 1,000 open bets are all read before settling, and a failed page settles nothing", async () => {
  const d = { games: [5, 6].map((id) => ({ id, final: true, hs: 7, as: 3, home: 1, away: 2 })) } as unknown as LeagueData;
  const at = (n: number, market_key: string) => ({ league_id: LEAGUE, season: ABOOK, user_id: `user-${n}`, market_key, outcome_id: "1", side: "yes" });
  // the 1,001st is on a market the first page doesn't have
  const world = () => fakeDb({ leagues: [{ id: LEAGUE, settings: {} }], market_positions: [...Array.from({ length: 1000 }, (_, i) => at(i, "game-5")), at(1000, "game-6")] });
  const pass = (db: ReturnType<typeof world>) => logged(() => settleBook(LEAGUE, ABOOK, d, { markets: [] } as unknown as MarketBook, true, undefined, db.client())).then((r) => r.result);
  const all = world();
  assert.deepEqual(await pass(all), { n: 2, unsettled: [] });
  assert.deepEqual(all.rpcs.map((r) => r.args.p_market), ["game-5", "game-6"]);
  const broken = world();
  let pages = 0;
  broken.hooks.fail = (op) => (op.table === "market_positions" && ++pages === 2 ? { message: "timeout" } : null);
  assert.deepEqual(await pass(broken), { n: 0, unsettled: null });
  assert.equal(broken.rpcs.length, 0);
});

test("a failed leaderboard read drops only the leaderboard: the page stays on Tickets", async () => {
  for (const table of ["market_trade_voids_live", "market_trades"]) {
    const db = fakeDb({
      leagues: [{ id: LEAGUE, settings: {} }],
      market_positions: [{ league_id: LEAGUE, season: ABOOK, user_id: USER, market_key: "game-5", outcome_id: "1", side: "yes", qty: 10, cost: 500 }],
      market_trades: [{ id: 1, league_id: LEAGUE, season: ABOOK, user_id: USER, market_key: "game-5", outcome_id: "1", side: "yes", kind: "buy", qty: 10, amount: 500, created_at: "2027-01-05T12:00:00Z" }],
      market_trade_voids_live: [], league_members: [], profiles: [], ea_connections: [],
    });
    const read = () => sharedState(LEAGUE, ABOOK, USER, true, {}, CFG, db.client(), async () => null);
    const fine = await read();
    assert.deepEqual([fine.leaderboard.length, fine.leaderboardFailed], [1, false]);
    // the leaderboard's trade read is the first one; the viewer's own recent activity is a later one
    let reads = 0;
    db.hooks.fail = (op) => (op.table === table && ++reads === 1 ? { message: "timeout" } : null);
    const { result, log } = await logged(read);
    assert.deepEqual([result.currency, result.unit, result.leaderboard, result.leaderboardFailed], ["tickets", 100, [], true], table);
    assert.deepEqual([result.positions.length, result.fills.length, result.linked], [1, 1, false], table);
    assert.match(log, /leaderboard.*timeout/);
  }
});

test("a verified kickoff voids nothing when the settings can't be read", async () => {
  const db = fakeDb({ market_positions: [], market_trades: [] });
  db.hooks.fail = (op) => (op.table === "leagues" ? { message: "timeout" } : null);
  const d = { games: [{ id: 5, week: 0, final: true }] } as unknown as LeagueData;
  const { result } = await logged(() => verifyKickoff({ leagueId: LEAGUE, season: 2027, d, book: { markets: [] } as unknown as MarketBook, gameId: 5, kickoff: new Date(), tickets: true, by: { kind: "site", id: USER, name: "Admin" } }, db.client()));
  assert.match(result.ok ? "" : result.error, /Couldn't read the league's settings, so nothing was voided/);
  assert.deepEqual([db.writes.length, db.rpcs.length], [0, 0]);
});

test("a verified kickoff voids nothing when the game's bets couldn't be settled, and reads the settings once", async () => {
  const d = { games: [{ id: 5, week: 0, final: true, hs: 7, as: 3, home: 1, away: 2 }] } as unknown as LeagueData;
  const run = async (rpcFails: boolean) => {
    const db = fakeDb({ leagues: [{ id: LEAGUE, settings: {} }], market_positions: [{ league_id: LEAGUE, season: ABOOK, market_key: "game-5", outcome_id: "1" }], market_trades: [], market_game_close: [] });
    if (rpcFails) db.hooks.rpc = () => ({ data: null, error: { message: "timeout" } });
    let reads = 0;
    db.hooks.fail = (op) => { if (op.table === "leagues") reads++; return null; };
    const { result } = await logged(() => verifyKickoff({ leagueId: LEAGUE, season: 2027, d, book: { markets: [] } as unknown as MarketBook, gameId: 5, kickoff: new Date(), tickets: true, by: { kind: "site", id: USER, name: "Admin" } }, db.client()));
    return { db, result, reads };
  };
  const failed = await run(true);
  assert.match(failed.result.ok ? "" : failed.result.error, /Couldn't settle this game's bets just now, so nothing was voided/);
  assert.equal(failed.db.writes.length, 0);
  const fine = await run(false);
  assert.ok(fine.result.ok);
  assert.equal(fine.reads, 1);
});

test("lines that may already be in UnbelievaBoat, or wait to be checked, aren't money to bet with", async () => {
  const line = (amount: number, applied_by: string | null, note = "") => ({ league_id: LEAGUE, user_id: USER, amount, applied_by, note, applied_at: null });
  const db = fakeDb({ market_positions: [], market_ledger: [
    line(100, null), line(-20, null),
    line(900, "check UnbelievaBoat · stake 5"), line(800, "check UnbelievaBoat · move 3"), line(700, "sent move 4 · not recorded"), line(600, null, "check UnbelievaBoat first"),
    line(-50, "check UnbelievaBoat · move 6"), // may still be owed back: it stays counted
  ] });
  const b = await ticketsAvailable(LEAGUE, USER, CFG, DISCORD, db.client(), async () => 1000);
  assert.deepEqual([b.pending, b.available], [30, 1030]);
});

test("the leaderboard's and the house ledger's corrections are read past 1,000, and a failed read says so", async () => {
  const world = () => fakeDb({ market_trades: [], market_ledger: [], market_trade_voids_live: Array.from({ length: 1001 }, (_, i) => ({ league_id: LEAGUE, trade_id: i + 1, delta: 1, created_at: "2027-01-05T12:00:00Z" })) });
  assert.equal((await voidDeltas(LEAGUE, world().client())).size, 1001);
  assert.equal((await houseLedger(LEAGUE, ABOOK, world().client())).total.voids, 1001);
  const down = world();
  down.hooks.fail = (op) => (op.table === "market_trade_voids_live" ? { message: "timeout" } : null);
  await assert.rejects(voidDeltas(LEAGUE, down.client()), /timeout/);
  await assert.rejects(houseLedger(LEAGUE, ABOOK, down.client()), /timeout/);
});

// ---------------------------------------------------------------- Ticket stakes

const market = (key: string, title: string) => ({
  key, cat: "game", title, subtitle: "", kind: "exclusive", settled: false, status: "Open", rules: "",
  outcomes: [["1", "Aces"], ["2", "Bolts"]].map(([id, label]) => ({ id, label, p: 0.5, prev: null, history: [], state: "open" })),
}) as unknown as Market;
const PRICED = { ...market("game-5", "Aces at Bolts"), gameId: 5 } as Market;
const FUTURE = market("award-mvp", "MVP");

type Move = Awaited<ReturnType<typeof moveTickets>>;
/** Tickets trades of 1,000. `moves[n]` answers the n-th Ticket move (default: sent), `rpc` the trade. */
function tradeWorld(o: { moves?: Move[]; rpc?: (name: string, a: Row) => RpcAnswer | "hang" } = {}) {
  const db = fakeDb({ leagues: [{ id: LEAGUE, settings: {} }], market_pools: [], market_positions: [], market_ledger: [] });
  db.hooks.rpc = o.rpc ?? ((_n, a) => ({ data: { r: "ok", amount: a.p_amount, credit: 0 }, error: null, status: 200 }));
  const sent: number[] = [];
  const deps: TradeDeps = {
    db: db.client,
    link: async () => ({ id: DISCORD, name: "Member" }),
    balance: async () => 50_000,
    move: (async (a: { amount: number }) => { sent.push(a.amount); return o.moves?.[sent.length - 1] ?? { ok: true, id: 5, balance: 49_000 }; }) as TradeDeps["move"],
  };
  const trade = (over: Partial<Parameters<typeof placeTrade>[0]> = {}, d: TradeDeps = deps) =>
    placeTrade({ leagueId: LEAGUE, book: ABOOK, userId: USER, market: "game-5", outcome: "1", side: "yes", kind: "buy", priced: PRICED, amount: 1000, tickets: CFG, ...over }, d);
  /** A position of 10 contracts that cost 500, to cancel half of. */
  const holds = (m = PRICED, prepaid = 500) => db.tables.market_positions.push({ league_id: LEAGUE, season: ABOOK, user_id: USER, market_key: m.key, outcome_id: "1", side: "yes", qty: 10, cost: 500, prepaid });
  const sell = (m = PRICED) => trade({ kind: "sell", market: m.key, priced: m, qty: 5, amount: undefined });
  return { db, sent, deps, trade, buy: (d?: TradeDeps) => trade({}, d), sell, holds, lines: () => db.tables.market_ledger };
}
const errorOf = (r: Awaited<ReturnType<typeof placeTrade>>) => (r.ok ? "" : r.error);
const unclearLines = (lines: Row[]) => lines.filter((l) => isUnclear(String(l.note), l.applied_by as string | null));
const NET_DOWN: (name: string, a: Row) => RpcAnswer = () => ({ data: null, error: { code: "", message: "TypeError: fetch failed" }, status: 0 });
const TURNED_DOWN: (name: string, a: Row) => RpcAnswer = () => ({ data: { r: "conflict" }, error: null, status: 200 });

/** The real moveTickets, with UnbelievaBoat's answer faked. */
async function withUnbelievaBoat<T>(answer: () => Promise<Response>, fn: () => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  globalThis.fetch = answer as typeof fetch;
  try { return await fn(); } finally { globalThis.fetch = real; }
}
const timesOut = async () => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); };

test("a stake with no clear answer says it may have gone through, and is flagged for an admin", async () => {
  for (const answer of [timesOut, async () => new Response("bad gateway", { status: 502 }), async () => new Response("request timeout", { status: 408 })]) {
    const w = tradeWorld();
    const r = await withUnbelievaBoat(answer, () => w.buy({ ...w.deps, move: moveTickets }));
    assert.match(errorOf(r), /may have gone through/);
    assert.match(errorOf(r), /Check your UnbelievaBoat balance before trying again\. It's flagged for an admin to check\./);
    assert.equal(w.db.rpcs.length, 0);
    assert.equal(w.db.tables.market_ticket_moves.length, 1);
    const id = w.db.tables.market_ticket_moves[0].id;
    assert.deepEqual(unclearLines(w.lines()).map((l) => [l.amount, l.applied_by]), [[1000, `check UnbelievaBoat · timeout ${id}`]]);
    assert.match(String(w.lines()[0].note), /no bet placed: Yes · Aces, Aces at Bolts \[game-5\] at .+:\d\d:\d\d [AP]M ET \(stake log \d+\)/);
    assert.match(String(w.lines()[0].note), ONLY);
  }
});

test("a stake UnbelievaBoat clearly refused says no bet was placed", async () => {
  const w = tradeWorld();
  const r = await withUnbelievaBoat(async () => new Response('{"message":"Unknown guild"}', { status: 400 }), () => w.buy({ ...w.deps, move: moveTickets }));
  assert.match(errorOf(r), /no bet was placed \(UnbelievaBoat 400/);
  assert.doesNotMatch(errorOf(r), /may have gone through/);
  assert.equal(w.lines().length, 0);
});

test("when the Ticket move can't be logged, nothing is sent and no bet is placed", async () => {
  const w = tradeWorld();
  w.db.hooks.fail = (op) => (op.table === "market_ticket_moves" && op.kind === "insert" ? { message: "insert refused" } : null);
  let called = 0;
  const r = await withUnbelievaBoat(async () => { called++; return new Response("{}"); }, () => w.buy({ ...w.deps, move: moveTickets }));
  assert.match(errorOf(r), /no bet was placed \(Couldn't log the Ticket move/);
  assert.deepEqual([called, w.db.rpcs.length, w.lines().length], [0, 0, 0]);
});

const ONLY = /Only this attempt counts\. If the member retried and the bot paid\/charged the retry itself, that is a different trade\./;
const UNCLEAR: [string, (name: string, a: Row) => RpcAnswer][] = [
  ["a network error", NET_DOWN],
  ["a timeout that throws", () => { throw new DOMException("aborted", "TimeoutError"); }],
  ["a gateway 503", () => ({ data: null, error: { message: "<html>Service Unavailable</html>" }, status: 503 })],
  ["a 500 with a code", () => ({ data: null, error: { code: "57014", message: "canceling statement" }, status: 500 })],
  ["a 408", () => ({ data: null, error: { code: "PGRST000", message: "timeout" }, status: 408 })],
  ["a 4xx with no code", () => ({ data: null, error: { message: "Bad Request" }, status: 400 })],
  ["an empty answer", () => ({ data: null, error: null, status: 200 })],
];

test("a trade with no clear answer is not refunded or retried: the stake waits for an admin's check", async () => {
  for (const [what, rpc] of UNCLEAR) {
    const w = tradeWorld({ rpc });
    const { result, log } = await logged(() => w.buy());
    assert.deepEqual(w.sent, [-1000], what);
    assert.equal(w.db.rpcs.length, 1, what);
    assert.match(errorOf(result), /may have gone through.*hasn't been sent back.*flagged for an admin/, what);
    assert.match(log, /market trade unconfirmed/, what);
    assert.equal(w.lines().reduce((s, l) => s + Number(l.amount), 0), 1000, what);
    const flagged = unclearLines(w.lines());
    assert.deepEqual(flagged.map((l) => l.applied_by), ["check UnbelievaBoat · stake 5"], what);
    // what the bet would have used waits; the unused rest of the 1,000 is an ordinary line
    assert.equal(Number(flagged[0].amount), Number(w.db.rpcs[0].args.p_amount), what);
    assert.match(String(flagged[0].note), /Yes · Aces, Aces at Bolts \[game-5\] at .+:\d\d:\d\d [AP]M ET \(stake log 5\)/, what);
    assert.match(String(flagged[0].note), ONLY, what);
    assert.match(errorOf(result), /Check your open bets before trying again: if it's there, don't retry\./, what);
  }
});

test("a price that moved and then no answer flags the stake once", async () => {
  let n = 0;
  const w = tradeWorld({ rpc: (name, a) => (++n === 1 ? { data: { r: "stale" }, error: null, status: 200 } : NET_DOWN(name, a)) });
  await logged(() => w.buy());
  assert.equal(w.db.rpcs.length, 2);
  assert.equal(unclearLines(w.lines()).length, 1);
  assert.deepEqual(w.sent, [-1000]);
});

test("a database call that hangs is given up on and treated as unconfirmed", { timeout: 5_000 }, async () => {
  const w = tradeWorld({ rpc: () => "hang" });
  const alive = setTimeout(() => {}, 6_000); // AbortSignal.timeout alone doesn't keep the process running
  try {
    const { result } = await logged(() => w.buy({ ...w.deps, rpcMs: 30 }));
    assert.match(errorOf(result), /may have gone through/);
    assert.equal(unclearLines(w.lines()).length, 1);
    clearTimeout(alive);
  } catch (e) { clearTimeout(alive); throw e; }
});

test("an unconfirmed play-money bet moves nothing and writes nothing", async () => {
  const w = tradeWorld({ rpc: NET_DOWN });
  const { result } = await logged(() => w.trade({ tickets: null }));
  assert.match(errorOf(result), /may have gone through\. Check your open bets before trying again: if it's there, don't retry\./);
  assert.deepEqual([w.sent.length, w.lines().length], [0, 0]);
});

test("an unconfirmed Ticket cancel or cash-out is flagged with what it would be owed", async () => {
  for (const [m, expected] of [[PRICED, (amount: number) => Math.min(250, amount)], [FUTURE, (amount: number) => amount]] as const) {
    const w = tradeWorld({ rpc: NET_DOWN });
    w.holds(m);
    const { result } = await logged(() => w.sell(m));
    const about = expected(Number(w.db.rpcs[0].args.p_amount));
    assert.match(errorOf(result), new RegExp(`may have gone through.*About ${about} Tickets are flagged`));
    assert.deepEqual(w.sent, []);
    assert.equal(w.lines().length, 1);
    assert.deepEqual([w.lines()[0].amount, isUnclear(String(w.lines()[0].note), String(w.lines()[0].applied_by))], [about, true]);
    assert.match(String(w.lines()[0].applied_by), /^check UnbelievaBoat · sale s\w+$/);
    const note = String(w.lines()[0].note);
    assert.match(note, new RegExp(`Yes · Aces, ${m.title} \\[${m.key}\\] at .+:\\d\\d:\\d\\d [AP]M ET \\(sale ref s\\w+, 5 contracts`));
    assert.match(note, /Pay only if UnbelievaBoat doesn't already show these Tickets coming back\./);
    assert.match(note, ONLY);
    assert.match(errorOf(result), /if it's gone, don't retry\./);
  }
});

test("an unconfirmed cancel that owes nothing writes no line, and a play-money one never does", async () => {
  const old = tradeWorld({ rpc: NET_DOWN });
  old.holds(PRICED, 0); // a stake that was never taken from UnbelievaBoat
  const a = await logged(() => old.sell());
  assert.match(errorOf(a.result), /If the bet is gone and no Tickets came back, tell an admin/);
  assert.equal(old.lines().length, 0);
  const play = tradeWorld({ rpc: NET_DOWN });
  const b = await logged(() => play.trade({ tickets: null, kind: "sell", qty: 5 }));
  assert.match(errorOf(b.result), /Couldn't confirm that cancel/);
  assert.equal(play.lines().length, 0);
});

test("a Ticket cancel doesn't start when the bet can't be read", async () => {
  const w = tradeWorld();
  w.holds();
  w.db.hooks.fail = (op) => (op.table === "market_positions" ? { message: "timeout" } : null);
  const { result } = await logged(() => w.sell());
  assert.match(errorOf(result), /Couldn't read your bet just now, so nothing was changed/);
  assert.equal(w.db.rpcs.length, 0);
});

test("a trade the database clearly turned down is refunded in full", async () => {
  for (const rpc of [() => ({ data: null, error: { code: "P0001", message: "no" }, status: 400 }), TURNED_DOWN]) {
    const w = tradeWorld({ rpc });
    const r = await w.buy();
    assert.equal(r.ok, false);
    assert.deepEqual(w.sent, [-1000, 1000]);
    assert.equal(w.lines().length, 0);
  }
});

const refundFails: Move = { ok: false, id: 6, error: "UnbelievaBoat 500: oops" };
const ledgerDown = (w: ReturnType<typeof tradeWorld>) => { w.db.hooks.fail = (op) => (op.table === "market_ledger" && op.kind === "insert" ? { message: "insert refused" } : null); };

test("a refund that can't be sent goes on the payouts report, and the member is told", async () => {
  const w = tradeWorld({ moves: [{ ok: true, id: 5 }, refundFails], rpc: TURNED_DOWN });
  const r = await w.buy();
  assert.equal(w.lines().length, 1);
  assert.equal(Number(w.lines()[0].amount), 1000);
  assert.match(errorOf(r), /1,000 Tickets couldn't be sent back to UnbelievaBoat just now: they're on the payouts report/);
  assert.doesNotMatch(errorOf(r), /tell an admin/);
});

test("a stake that pushed the balance below zero is put back, or listed and said", async () => {
  const short = { ok: true, id: 5, balance: -10 };
  const ok = tradeWorld({ moves: [short] });
  assert.match(errorOf(await ok.buy()), /No bet was placed\.$/);
  assert.deepEqual([ok.sent, ok.lines().length, ok.db.rpcs.length], [[-1000, 1000], 0, 0]);
  const failed = tradeWorld({ moves: [short, refundFails] });
  assert.match(errorOf(await failed.buy()), /No bet was placed\. Your stake of 1,000 Tickets couldn't be sent straight back: it's on the payouts report/);
  assert.deepEqual(failed.lines().map((l) => l.amount), [1000]);
});

test("a cash-out that can't be sent is listed; if that fails too, the member is warned", async () => {
  const sold = () => {
    const w = tradeWorld({ moves: [refundFails], rpc: (_n, a) => ({ data: { r: "ok", amount: a.p_amount, credit: 240 }, error: null, status: 200 }) });
    w.holds(FUTURE);
    return w;
  };
  const listed = sold();
  const a = await listed.sell(FUTURE);
  assert.deepEqual(listed.sent, [240]);
  assert.match(String(listed.lines()[0].note), /^Cash-out the bot couldn't send/);
  assert.match(a.ok ? a.warning! : "", /240 Tickets couldn't be sent back.*on the payouts report/);
  const lost = sold();
  ledgerDown(lost);
  const b = await logged(() => lost.sell(FUTURE));
  assert.ok(b.result.ok);
  assert.match(b.result.ok ? b.result.warning! : "", /240 Tickets you're owed couldn't be sent or recorded: tell an admin \(refund log 6\)/);
  assert.match(b.log, /market ledger fallback not written/);
});

test("a fallback line that can't be written is logged and the member is told", async () => {
  // the refund of a refused bet
  const refused = tradeWorld({ moves: [{ ok: true, id: 5 }, refundFails], rpc: TURNED_DOWN });
  ledgerDown(refused);
  const a = await logged(() => refused.buy());
  assert.match(errorOf(a.result), /1,000 Tickets you're owed couldn't be sent or recorded: tell an admin \(refund log 6\)/);
  assert.match(a.log, /market ledger fallback not written.*insert refused/);

  // the unused part of a stake, on a bet that went in
  const placed = tradeWorld({ moves: [{ ok: true, id: 5 }, refundFails], rpc: (_n, p) => ({ data: { r: "ok", amount: Number(p.p_amount) - 7, credit: 0 }, error: null, status: 200 }) });
  ledgerDown(placed);
  const b = await logged(() => placed.buy());
  assert.ok(b.result.ok);
  assert.match(b.result.ok ? b.result.warning ?? "" : "", /couldn't be sent or recorded/);
  assert.match(b.log, /market ledger fallback not written/);

  // the stake of a bet the balance didn't cover
  const short = tradeWorld({ moves: [{ ok: true, id: 5, balance: -10 }, refundFails] });
  ledgerDown(short);
  const c = await logged(() => short.buy());
  assert.match(errorOf(c.result), /couldn't be sent back or recorded: tell an admin \(stake log 5\)/);
  assert.match(c.log, /market ledger fallback not written/);
  assert.equal(short.db.rpcs.length, 0);

  // an unconfirmed bet's flag, and an unconfirmed stake's
  const unsure = tradeWorld({ rpc: NET_DOWN });
  ledgerDown(unsure);
  const d = await logged(() => unsure.buy());
  assert.match(errorOf(d.result), /couldn't be flagged either, so tell an admin \(stake log 5\)/);
  assert.match(d.log, /market ledger fallback not written/);
  const slow = tradeWorld({ moves: [{ ok: false, id: 7, error: "timeout" }] });
  ledgerDown(slow);
  const e = await logged(() => slow.buy());
  assert.match(errorOf(e.result), /couldn't be flagged, so if your balance went down, tell an admin \(stake log 7\)/);
});

test("a bet is refused when the balance's database reads fail, without blaming UnbelievaBoat", async () => {
  for (const table of ["market_positions", "market_ledger"]) {
    const w = tradeWorld();
    w.db.hooks.fail = (op) => (op.table === table && op.kind === "select" ? { message: "timeout" } : null);
    const { result } = await logged(() => w.buy());
    assert.match(errorOf(result), /Couldn't check your Tickets balance just now, so no bet was placed/, table);
    assert.doesNotMatch(errorOf(result), /UnbelievaBoat/);
    assert.deepEqual([w.sent.length, w.db.rpcs.length], [0, 0]);
  }
});

test("a bet is refused when the league's settings can't be read", async () => {
  const w = tradeWorld();
  w.db.hooks.fail = (op) => (op.table === "leagues" ? { message: "timeout" } : null);
  const { result } = await logged(() => w.buy());
  assert.match(errorOf(result), /Couldn't read the league's settings just now, so nothing was traded/);
  assert.deepEqual([w.sent.length, w.db.rpcs.length], [0, 0]);
});

test("a bet is refused when the weekly balance can't be set up", async () => {
  const w = tradeWorld();
  w.db.hooks.fail = (op) => (op.kind === "upsert" ? { message: "timeout" } : null);
  const { result } = await logged(() => w.trade({ tickets: null, startCash: 10_000, unit: 100 }));
  assert.match(errorOf(result), /Couldn't set up your weekly balance just now, so no bet was placed/);
  assert.equal(w.db.rpcs.length, 0);
});

// ---------------------------------------------------------------- the flagged lines on the payout card

type Kind = "stake" | "timeout" | "sale";
const LABELS: Record<Kind, string[]> = {
  stake: ["Bet is there: owe nothing", "No bet: pay it back"],
  timeout: ["Not taken: owe nothing", "Taken: pay it back"],
  sale: ["Still open: owe nothing", "Bet was sold: pay it"],
};
type Reply = Awaited<ReturnType<typeof payoutButton>>;
type Shown = { footer: { text: string }; fields: { name: string; value: string }[] };
const embedOf = (r: Reply) => (r.data.embeds as Shown[])[0];
const buttonsOf = (r: Reply) => (r.data.components as { components: { custom_id: string; label: string }[] }[]).flatMap((x) => x.components);
const labels = (r: Reply) => buttonsOf(r).map((b) => b.label);

/** A trade that got no clear answer, and its lines on a posted card (report key "k"). */
async function flagged(kind: Kind) {
  const w = tradeWorld(kind === "timeout" ? { moves: [{ ok: false, id: 5, error: "timeout" }] } : { rpc: NET_DOWN });
  if (kind === "sale") w.holds(FUTURE);
  await logged(() => (kind === "sale" ? w.sell(FUTURE) : w.buy()));
  w.lines().forEach((l) => { l.report_key = "k"; l.league_id = LEAGUE; });
  const line = unclearLines(w.lines())[0];
  // the stake's Ticket move is "done" (it was taken): that must not read as this line already being sent back
  w.db.tables.market_ticket_moves = [{ id: 5, league_id: LEAGUE, status: "done" }];
  const moved: unknown[] = [];
  const deps: PayDeps = { db: w.db.client, link: async () => null, move: (async (a: unknown) => { moved.push(a); return { ok: true, id: 9 }; }) as never, dc: (async () => ({ ok: true, status: 200, data: [] })) as never, sleep: async () => {}, now: () => Date.now() };
  const tap = (id: string) => payoutButton(LEAGUE, id, "Admin", [{ description: "card" }], CFG, {}, deps);
  const press = (action: "mpx" | "mpr") => tap(`${action}|k|${USER}|${line.id}`);
  const mine = () => w.lines().filter((l) => !l.applied_at).map((l) => ({ id: Number(l.id), amount: Number(l.amount), note: String(l.note), appliedBy: l.applied_by as string | null }));
  return { w, line, tap, press, moved, mine };
}

test("the card names the bet, even with one thing to check, and offers that kind's own two buttons", async () => {
  for (const kind of ["stake", "timeout", "sale"] as const) {
    const f = await flagged(kind);
    const card = cardMoney("k", USER, f.mine().filter((l) => isUnclear(l.note, l.appliedBy)));
    assert.deepEqual([card.net, card.unclearSum, card.footer], [0, Number(f.line.amount), "Something to check: see below"], kind);
    assert.equal(card.fields.length, 1);
    assert.equal(card.fields[0].name, "⚠️ To check");
    const ref = String(f.line.applied_by).split(" ").at(-1)!;
    for (const part of [`${kind === "sale" ? "sale ref" : "stake log"} ${ref}`, `Yes · Aces, ${kind === "sale" ? "MVP [award-mvp]" : "Aces at Bolts [game-5]"}`, "nothing is owed"]) assert.ok(card.fields[0].value.includes(part), `${kind}: ${part}`);
    assert.match(card.fields[0].value, /\d{1,2}:\d{2}/, kind);
    assert.doesNotMatch(card.fields[0].value, /earlier Pay|send/);
    assert.deepEqual(card.rows.flat().map((b) => b.label), LABELS[kind]);
  }
});

test("'owe nothing' marks it applied, sends nothing, and leaves the unused rest payable", async () => {
  const f = await flagged("stake");
  const rest = f.w.lines().filter((l) => l !== f.line);
  assert.equal(rest.length, 1);
  const r = await f.press("mpx");
  assert.ok(f.line.applied_at);
  assert.match(String(f.line.applied_by), /^checked sent · stake 5 · Admin$/);
  assert.equal(f.moved.length, 0);
  assert.equal(rest[0].applied_at, null);
  assert.deepEqual(labels(r), [`Pay ${rest[0].amount} Tickets`]);
  assert.match(embedOf(r).footer.text, /Checked, nothing owed/);
  assert.equal(embedOf(r).fields.length, 0);
});

test("Undo after 'owe nothing', on the card or the site, brings that kind's buttons back and never 'Not paid'", async () => {
  for (const kind of ["stake", "timeout", "sale"] as const) {
    for (const where of ["card", "site"] as const) {
      const f = await flagged(kind);
      const before = f.line.applied_by, id = Number(f.line.id);
      await f.press("mpx");
      assert.ok(f.line.applied_at, kind);
      const onCard = () => f.tap(`mpu|k|${USER}|undo`);
      let reply: Reply | undefined;
      if (where === "card") reply = await onCard();
      else assert.ok((await markFromSite(f.w.db.client(), LEAGUE, "undo", [id], "Admin")).ok);
      assert.deepEqual([f.line.applied_at, f.line.applied_by], [null, before], `${kind} ${where}`);
      const card = cardMoney("k", USER, f.mine().filter((l) => l.id === id));
      assert.deepEqual(card.rows.flat().map((b) => b.label), LABELS[kind], `${kind} ${where}`);
      // and on the card the admin is looking at
      const again = reply ?? (await onCard());
      assert.ok(LABELS[kind].every((l) => labels(again).includes(l)), `${kind} ${where}: ${labels(again)}`);
      assert.ok(!labels(again).some((l) => /Not paid \(try again\)|I ran it/.test(l)), `${kind} ${where}`);
      assert.equal(f.moved.length, 0);
    }
  }
});

test("'No bet' frees the stake to be paid", async () => {
  const f = await flagged("stake");
  const r = await f.press("mpr");
  assert.equal(r.type, 7);
  assert.equal(f.line.applied_by, null);
  assert.equal(isUnclear(String(f.line.note), null), false);
  assert.match(embedOf(r).footer.text, /there's no bet, so the stake is owed/);
  assert.equal(f.moved.length, 0);
});

test("a stake and an earlier send on one card are told apart", () => {
  const lines = [
    { id: 1, amount: 5000, note: "prize", appliedBy: "check UnbelievaBoat · move 12" },
    { id: 2, amount: 900, note: "Stake for an unconfirmed bet: Yes · Aces (stake log 5)", appliedBy: "check UnbelievaBoat · stake 5" },
  ];
  const card = cardMoney("k", USER, lines);
  assert.deepEqual([card.net, card.unclearSum, card.flaggedSum, card.footer], [0, 5900, 900, "Check UnbelievaBoat: see below"]);
  assert.deepEqual(card.fields.map((f) => f.name), ["⚠️ Check UnbelievaBoat", "⚠️ To check · #2"]);
  assert.match(card.fields[0].value, /5,000 Tickets from an earlier Pay.*\(move 12\)\n#1: 5,000 Tickets · move 12$/);
  assert.match(card.fields[1].value, /^900 Tickets · Stake for an unconfirmed bet/);
  assert.deepEqual(card.rows.flat().map((b) => b.label), ["I ran it ✓ · #1, 5,000", "Not paid (try again) · #1, 5,000", "Bet is there: owe nothing · #2, 900", "No bet: pay it back · #2, 900"]);
  const owed = owedByMember(lines.map((l) => ({ ...l, userId: USER, user: "Member", kind: "credit" })), Date.now())[0];
  assert.deepEqual([owed.check!.amount, owed.check!.sends, owed.check!.bets], [5900, 5000, 900]);
});

// ---------------------------------------------------------------- the report

/** Posts the report over `lines`, with Discord faked. */
async function report(lines: Row[], warning?: string, trades: Row[] = []) {
  const before = process.env.DISCORD_BOT_TOKEN, realFetch = globalThis.fetch;
  process.env.DISCORD_BOT_TOKEN = "test";
  const db = fakeDb({ market_trades: trades, market_positions: [], league_members: [], market_ledger: [] });
  const posted: { embeds: ({ title: string; description: string } & Shown)[]; components?: { components: { label: string }[] }[] }[] = [];
  const deps: ReportDeps = {
    db: db.client,
    ledger: (async () => lines) as never,
    settings: async () => null,
    names: async () => new Map([[USER, "Member"]]),
    closes: (async () => new Map()) as ReportDeps["closes"],
    link: async () => ({ id: DISCORD, name: "Member" }),
  };
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).endsWith("/messages")) posted.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ id: "channel" }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const d = { season: { year: 2027, stage: 1, week: 4, title: "Week 4" }, teams: [], games: [] };
    const r = await postPayoutReport({ slug: "tst", leagueId: LEAGUE, guildId: "guild", categoryId: "cat", d: d as never, book: {} as never, tickets: CFG, warning }, deps);
    return { text: r.text, head: posted[0].embeds[0].description, card: posted[1]?.embeds[0], buttons: (posted[1]?.components ?? []).flatMap((x) => x.components.map((b) => b.label)) };
  } finally {
    globalThis.fetch = realFetch;
    if (before === undefined) delete process.env.DISCORD_BOT_TOKEN; else process.env.DISCORD_BOT_TOKEN = before;
  }
}

test("the report says when prizes couldn't be awarded, in the channel and in the reply", async () => {
  const warning = prizeWarning("couldn't count open bets in 2027002: timeout");
  const r = await report([], warning);
  assert.match(r.head, /Weekly prizes weren't all awarded this run \(couldn't count open bets/);
  assert.match(r.text, /Weekly prizes weren't all awarded this run/);
  assert.doesNotMatch((await report([])).head, /prizes weren't/);
});

test("the report doesn't call an unconfirmed stake a send", async () => {
  const r = await report([{ id: 1, userId: USER, kind: "credit", market: null, amount: 900, note: "Stake for an unconfirmed bet", appliedBy: "check UnbelievaBoat · stake 5" }]);
  assert.match(r.head, /\*\*900\*\* Tickets from stakes or sales that weren't confirmed aren't in that total/);
  assert.doesNotMatch(r.head, /earlier sends/);
  assert.match(r.card.title, /needs a check/);
});

// ---------------------------------------------------------------- a retry is its own trade

const trade = (id: number, season: number, created_at: string, outcome_id = "1") => ({ id, league_id: LEAGUE, user_id: USER, season, market_key: "game-5", outcome_id, kind: "buy", created_at });
const FLAGGED_AT = "2027-01-05T17:00:00.000Z";
/** A flagged stake as the report reads it. */
const stakeLine = (id: number, over: Row = {}) => ({ id, userId: USER, kind: "credit", market: "game-5", outcome: "1", amount: 900, note: "Stake for an unconfirmed bet", appliedBy: `check UnbelievaBoat · stake ${id}`, at: FLAGGED_AT, ...over });

test("a later trade on the same bet is shown on the report card; earlier, play-money and other outcomes aren't", async () => {
  const none = [trade(1, ABOOK, "2027-01-05T16:59:00.000Z"), trade(2, 2027, "2027-01-05T17:01:00.000Z"), trade(3, ABOOK, "2027-01-05T17:01:00.000Z", "2")];
  assert.doesNotMatch((await report([stakeLine(5)], undefined, none)).card.fields[0].value, /later trade/);
  const r = await report([stakeLine(5)], undefined, [...none, trade(7, ABOOK, "2027-01-05T17:02:03.000Z"), trade(8, ABOOK, "2027-01-05T17:05:00.000Z")]);
  assert.match(r.card.fields[0].value, /\nA later trade exists \(#7, Jan 5, 12:02:03 PM ET\) and 1 more\.$/);
});

test("a trade from just before the line was written is shown as one around then", async () => {
  const just = trade(4, ABOOK, "2027-01-05T16:59:40.000Z");
  const value = async (trades: Row[]) => (await report([stakeLine(5)], undefined, trades)).card.fields[0].value;
  assert.match(await value([just]), /\nThere's another trade around then \(#4, Jan 5, 11:59:40 AM ET\): check whether it's this attempt or a retry\.$/);
  assert.doesNotMatch(await value([just]), /later trade/);
  assert.match(await value([just, trade(7, ABOOK, "2027-01-05T17:02:03.000Z")]), /another trade around then \(#4, .*A later trade exists \(#7, Jan 5, 12:02:03 PM ET\)\.$/);
});

test("a later trade is still shown after a button, and after Undo", async () => {
  const f = await flagged("stake");
  f.w.db.tables.market_trades = [trade(77, ABOOK, "2999-01-01T00:00:00.000Z")];
  await f.press("mpx");
  const again = await f.tap(`mpu|k|${USER}|undo`);
  assert.match(embedOf(again).fields.find((x) => x.name === "⚠️ To check")!.value, /A later trade exists \(#77, /);
});

test("when later trades can't be looked for, the card says so", async () => {
  const f = await flagged("stake");
  await f.press("mpx");
  f.w.db.hooks.fail = (op) => (op.table === "market_trades" ? { message: "timeout" } : null);
  const { result } = await logged(() => f.tap(`mpu|k|${USER}|undo`));
  assert.match(embedOf(result).fields.find((x) => x.name === "⚠️ To check")!.value, /Couldn't look for a later trade: check the trade log\./);
});

// ---------------------------------------------------------------- the card's size

const size = (e: { title?: string; description?: string } & Shown) => (e.title?.length ?? 0) + (e.description?.length ?? 0) + e.footer.text.length + e.fields.reduce((s, x) => s + x.name.length + x.value.length, 0);
const long = (what: string) => `${what} ${"x".repeat(900)}`;
/** Enough long bet lines to fill the description. */
const many = Array.from({ length: 60 }, (_, i) => ({ id: 100 + i, userId: USER, kind: "credit", market: null, amount: 10, note: `bet ${i} ${"y".repeat(90)}`, appliedBy: null }));

test("five big flagged stakes and a full description stay inside Discord's limit, the rest pointed to the site", async () => {
  const flaggedFive = [1, 2, 3, 4, 5].map((n) => stakeLine(n, { note: long(`stake ${n}`) }));
  const r = await report([...many, ...flaggedFive]);
  assert.ok(size(r.card) <= 6000, String(size(r.card)));
  const fields = r.card.fields.filter((x) => x.name.startsWith("⚠️ To check"));
  const shown = fields.length - 1;
  assert.ok(shown >= 1 && shown < 5);
  assert.equal(fields.at(-1)!.value, `+${5 - shown} more, see the site's Payouts tab. Settle these and post the report again for the rest.`);
  // a button only for what the card says something about
  assert.equal(r.buttons.filter((l) => /owe nothing|pay it back/.test(l)).length, shown * 2);
  // the warnings are what's cut to fit: the bet lines the card was posted with stay
  assert.doesNotMatch(r.card.description, /…\nMore on the site\./);
  assert.match(r.card.description, /\*\*Net: \+600 Tickets\*\*\n```/);
});

test("when even one doesn't fit, bet lines give way, not the Net, the command or the warnings", async () => {
  const sends = Array.from({ length: 40 }, (_, i) => ({ id: 200 + i, userId: USER, kind: "credit", market: null, amount: 1000, note: "", appliedBy: `check UnbelievaBoat · move ${5000 + i}` }));
  // and a full kickoff check
  const games = many.map((l, i) => ({ ...l, market: `game-${1000 + i}` }));
  const r = await report([...games, ...sends, stakeLine(1, { note: long("stake 1") })]);
  assert.ok(size(r.card) <= 6000, String(size(r.card)));
  assert.match(r.card.description, /More on the site\.\n\n\*\*Net: \+600 Tickets\*\*\n```\n\/add-money/);
});

test("the card stays inside the limit after a button, and shows the next one", async () => {
  const lines = [1, 2, 3, 4, 5].map((id) => ({ id, league_id: LEAGUE, user_id: USER, report_key: "k", amount: 900, note: long(`stake ${id}`), applied_at: null, applied_by: `check UnbelievaBoat · stake ${id}`, market_key: "game-5", outcome_id: "1", created_at: FLAGGED_AT }));
  const w = tradeWorld();
  w.db.tables.market_ledger = lines;
  const deps: PayDeps = { db: w.db.client, link: async () => null, move: (async () => ({ ok: true, id: 9 })) as never, dc: (async () => ({ ok: true, status: 200, data: [] })) as never, sleep: async () => {}, now: () => Date.now() };
  const r = await payoutButton(LEAGUE, `mpx|k|${USER}|1`, "Admin", [{ description: "d".repeat(3600) }], CFG, {}, deps);
  const card = embedOf(r) as Shown & { description: string };
  assert.ok(size(card) <= 6000, String(size(card)));
  assert.match(card.fields[0].value, /stake 2 /);
  assert.match(card.fields.at(-1)!.value, /^\+\d more, see the site's Payouts tab/);
});
