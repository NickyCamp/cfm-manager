// Markets money writes: weekly prizes fail closed, award corrections are one database step, and a stake or trade with no
// clear answer is never refunded on the spot or dropped. A small in-memory database; UnbelievaBoat is a fake. No network,
// no real Supabase client; every id and name is made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { awardPrizes, type AwardDeps } from "../src/lib/prizes";
import { correctAwardBets, placeTrade, type TradeDeps } from "../src/lib/marketStore";
import { cardMoney, payoutButton, type PayDeps } from "../src/lib/discord/payouts";
import { isUnclear, owedByMember } from "../src/lib/payoutLines";
import { moveTickets } from "../src/lib/tickets";
import { prizeBook } from "../src/lib/marketMode";
import type { LeagueData } from "../src/lib/league/types";
import type { Market } from "../src/lib/league/marketTypes";

const LEAGUE = "league-a", USER = "user-a", DISCORD = "111111111111111111";
const CFG = { guildId: "guild", field: "cash" as const };

type Row = Record<string, unknown>;
type Fail = { message: string; code?: string };
type RpcAnswer = { data: unknown; error: Fail | null; status?: number };
type Op = { table: string; kind: "select" | "update" | "insert" | "upsert" };

/** Tables as arrays. `fail` answers an error (or a missing count) instead; `rpc` stands in for the database functions. */
function fakeDb(tables: Record<string, Row[]> = {}) {
  const hooks: { fail?: (op: Op) => Fail | "nocount" | null | undefined; rpc?: (name: string, args: Row) => RpcAnswer } = {};
  const writes: (Op & { rows: Row[] })[] = [];
  const rpcs: { name: string; args: Row }[] = [];
  let nextId = 1000;
  const like = (pattern: string) => new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*")}$`);
  const match = (r: Row, col: string, op: string, v: string): boolean =>
    op === "is" ? r[col] == null : op === "like" ? r[col] != null && like(v).test(String(r[col])) : r[col] === v;
  const from = (table: string) => {
    const tests: ((r: Row) => boolean)[] = [];
    const op: Op = { table, kind: "select" };
    let payload: Row[] = [], one = false, head = false;
    const add = (t: (r: Row) => boolean) => { tests.push(t); return q; };
    const run = () => {
      const failed = hooks.fail?.(op);
      if (failed === "nocount") return { data: null, count: null, error: null };
      if (failed) return { data: null, count: null, error: failed };
      const rows = (tables[table] ||= []);
      if (op.kind === "insert") {
        const added = payload.map((p) => ({ id: nextId++, applied_at: null, applied_by: null, ...p }));
        rows.push(...added);
        writes.push({ ...op, rows: added });
        return { data: one ? added[0] : added, error: null };
      }
      if (op.kind === "upsert") { writes.push({ ...op, rows: payload }); return { data: null, error: null }; }
      const hit = rows.filter((r) => tests.every((t) => t(r)));
      if (op.kind === "update") { hit.forEach((r) => Object.assign(r, payload[0])); writes.push({ ...op, rows: hit }); }
      if (head) return { data: null, count: hit.length, error: null };
      return { data: structuredClone(one ? (hit[0] ?? null) : hit.slice(0, 1000)), error: null };
    };
    const q = {
      select: (_cols?: string, o?: { head?: boolean }) => { head = Boolean(o?.head); return q; },
      insert: (p: Row | Row[]) => { op.kind = "insert"; payload = Array.isArray(p) ? p : [p]; return q; },
      update: (p: Row) => { op.kind = "update"; payload = [p]; return q; },
      upsert: (p: Row) => { op.kind = "upsert"; payload = [p]; return q; },
      single: () => { one = true; return q; },
      maybeSingle: () => { one = true; return q; },
      order: () => q, range: () => q, limit: () => q,
      eq: (c: string, v: unknown) => add((r) => r[c] === v),
      neq: (c: string, v: unknown) => add((r) => r[c] !== v),
      in: (c: string, v: unknown[]) => add((r) => v.includes(r[c])),
      is: (c: string) => add((r) => r[c] == null),
      not: (c: string) => add((r) => r[c] != null),
      like: (c: string, v: string) => add((r) => match(r, c, "like", v)),
      gte: (c: string, v: number | string) => add((r) => (typeof v === "number" ? Number(r[c]) >= v : String(r[c]) >= v)),
      lte: (c: string, v: number | string) => add((r) => (typeof v === "number" ? Number(r[c]) <= v : String(r[c]) <= v)),
      or: (s: string) => add((r) => s.split(",").some((part) => { const [c, o, ...v] = part.split("."); return match(r, c, o, v.join(".")); })),
      then: (ok: (v: unknown) => unknown, no?: (e: unknown) => unknown) => Promise.resolve().then(run).then(ok, no),
    };
    return q;
  };
  const rpc = async (name: string, args: Row) => {
    rpcs.push({ name, args });
    return hooks.rpc?.(name, args) ?? { data: null, error: null, status: 200 };
  };
  return { tables, hooks, writes, rpcs, client: () => ({ from, rpc }) as never };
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

function prizeWorld(books = [BOOK]) {
  const db = fakeDb({ market_wallets: books.map((season) => ({ league_id: LEAGUE, season, user_id: USER, cash: 12_000 })), market_positions: [], market_ledger: [] });
  const deps: AwardDeps = { db: db.client, settings: async () => ({}) };
  return { db, deps, lines: () => db.tables.market_ledger };
}

test("a finished week with no open bets pays its prize once", async () => {
  const w = prizeWorld();
  assert.equal(await awardPrizes(LEAGUE, DATA, w.deps), 1);
  assert.equal(w.lines().length, 1);
  assert.equal(w.lines()[0].market_key, `prize-${BOOK}`);
  assert.ok(Number(w.lines()[0].amount) > 0);
  assert.equal(await awardPrizes(LEAGUE, DATA, w.deps), 0);
});

test("an open bet holds the week's prize", async () => {
  const w = prizeWorld();
  w.db.tables.market_positions.push({ league_id: LEAGUE, season: BOOK, user_id: USER });
  assert.equal(await awardPrizes(LEAGUE, DATA, w.deps), 0);
  assert.equal(w.lines().length, 0);
});

test("when counting open bets fails, nothing is awarded that run, not even a week that counted fine", async () => {
  for (const answer of [{ message: "statement timeout" }, "nocount"] as const) {
    const w = prizeWorld([BOOK, BOOK2]);
    let counts = 0;
    w.db.hooks.fail = (op) => (op.table === "market_positions" && ++counts === 2 ? answer : null);
    const { result, log } = await logged(() => awardPrizes(LEAGUE, DATA, w.deps));
    assert.equal(result, 0);
    assert.equal(w.lines().length, 0);
    assert.match(log, /prizes not awarded.*couldn't count open bets/);
  }
});

test("when the league's settings can't be read, nothing is awarded on the default rules", async () => {
  for (const settings of [async () => null, async () => { throw new Error("fetch failed"); }]) {
    const w = prizeWorld();
    const { result, log } = await logged(() => awardPrizes(LEAGUE, DATA, { ...w.deps, settings }));
    assert.equal(result, 0);
    assert.equal(w.lines().length, 0);
    assert.match(log, /prizes not awarded/);
  }
});

test("when the wallets or the paid prizes can't be read, nothing is written and nothing throws", async () => {
  for (const table of ["market_wallets", "market_ledger"]) {
    const w = prizeWorld();
    w.db.hooks.fail = (op) => (op.table === table && op.kind === "select" ? { message: "timeout" } : null);
    const { result } = await logged(() => awardPrizes(LEAGUE, DATA, w.deps));
    assert.equal(result, 0);
    assert.equal(w.db.writes.length, 0);
  }
});

// ---------------------------------------------------------------- award corrections

const AWARD = "award-mvp", ABOOK = 20271;

/** One Tickets bettor on the old winner (paid 1,000 on 400) and one on Madden's (paid 0 on 300). `rpc` acts as migration
 *  0031 does: one void per settle row, and the ledger line with it. */
function awardWorld(tickets = true) {
  const book = tickets ? ABOOK : 2027;
  const db = fakeDb({
    leagues: [{ id: LEAGUE }],
    market_trades: [
      { id: 1, league_id: LEAGUE, season: book, market_key: AWARD, user_id: "user-a", outcome_id: "10", side: "yes", qty: 10, amount: 1000, kind: "settle" },
      { id: 2, league_id: LEAGUE, season: book, market_key: AWARD, user_id: "user-b", outcome_id: "20", side: "yes", qty: 6, amount: 0, kind: "settle" },
    ],
    market_trade_voids: [], market_ledger: [], market_wallets: [],
  });
  const apply = (_name: string, a: Row): RpcAnswer => {
    if (db.tables.market_trade_voids.some((v) => v.trade_id === a.p_trade)) return { data: "done", error: null };
    db.tables.market_trade_voids.push({ trade_id: a.p_trade, delta: a.p_delta });
    db.tables.market_ledger.push({ trade_id: a.p_trade, kind: "void", amount: a.p_delta });
    return { data: "ok", error: null };
  };
  db.hooks.rpc = apply;
  const run = () => correctAwardBets({ leagueId: LEAGUE, book, market: AWARD, winners: new Set(["20"]), tickets, title: "MVP", by: "Admin (site)" }, db.client());
  return { db, run, apply };
}

test("a correction goes through the one database function, never as separate writes", async () => {
  for (const tickets of [true, false]) {
    const w = awardWorld(tickets);
    const out = await w.run();
    assert.equal(out.fixed, 2);
    assert.deepEqual(w.db.rpcs.map((r) => [r.name, r.args.p_trade, r.args.p_tickets]), [["market_correct_award", 1, tickets], ["market_correct_award", 2, tickets]]);
    assert.equal(Number(w.db.rpcs[0].args.p_delta), -1000);
    assert.ok(Number(w.db.rpcs[1].args.p_delta) > 0);
    assert.equal(w.db.writes.length, 0);
  }
});

test("retrying after a lost answer pays nothing twice", async () => {
  const w = awardWorld();
  // the database commits, but the answer never arrives
  w.db.hooks.rpc = (name, a) => { w.apply(name, a); return { data: null, error: { message: "fetch failed", code: "" }, status: 0 }; };
  const first = await logged(w.run);
  assert.deepEqual([first.result.fixed, first.result.failed, first.result.stuck], [0, 2, 0]);
  w.db.hooks.rpc = w.apply;
  const again = await w.run();
  assert.deepEqual([again.fixed, again.failed, again.stuck], [0, 0, 0]);
  assert.equal(w.db.tables.market_ledger.length, 2);
});

test("a correction another run already made isn't counted as fixed or as stuck", async () => {
  const w = awardWorld();
  w.db.hooks.rpc = () => ({ data: "done", error: null });
  const out = await w.run();
  assert.deepEqual([out.fixed, out.failed, out.stuck, out.users.size], [0, 0, 0, 0]);
});

test("the function pays only when its void row is new", () => {
  const sql = readFileSync("supabase/migrations/0031_award_correction.sql", "utf8");
  const [insert, pay] = [sql.indexOf("on conflict (trade_id) do nothing"), sql.indexOf("insert into public.market_ledger")];
  const stop = sql.indexOf("if not found then");
  assert.ok(insert > 0 && stop > insert && pay > stop);
  assert.match(sql, /security definer set search_path = ''/);
  assert.match(sql, /revoke execute on function public\.market_correct_award\([^)]*\) from public, anon, authenticated;/);
  assert.match(sql, /grant execute on function public\.market_correct_award\([^)]*\) to service_role;/);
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

// ---------------------------------------------------------------- Ticket stakes

const PRICED = {
  key: "game-5", cat: "game", title: "A @ B", subtitle: "", kind: "exclusive", settled: false, status: "Open", rules: "", gameId: 5,
  outcomes: ["1", "2"].map((id) => ({ id, label: id, p: 0.5, prev: null, history: [], state: "open" })),
} as unknown as Market;

type Move = Awaited<ReturnType<typeof moveTickets>>;
/** A Tickets buy of 1,000. `moves[n]` answers the n-th Ticket move (default: sent), `rpc` the trade. */
function tradeWorld(o: { moves?: Move[]; rpc?: (name: string, a: Row) => RpcAnswer } = {}) {
  const db = fakeDb({ market_pools: [], market_positions: [], market_ledger: [] });
  db.hooks.rpc = o.rpc ?? ((_n, a) => ({ data: { r: "ok", amount: a.p_amount, credit: 0 }, error: null, status: 200 }));
  const sent: number[] = [];
  const deps: TradeDeps = {
    db: db.client,
    link: async () => ({ id: DISCORD, name: "Member" }),
    balance: async () => 50_000,
    move: (async (a: { amount: number }) => { sent.push(a.amount); return o.moves?.[sent.length - 1] ?? { ok: true, id: 5, balance: 49_000 }; }) as TradeDeps["move"],
  };
  const buy = (d: TradeDeps = deps) => placeTrade({ leagueId: LEAGUE, book: ABOOK, userId: USER, market: "game-5", outcome: "1", side: "yes", kind: "buy", priced: PRICED, amount: 1000, tickets: CFG }, d);
  return { db, sent, deps, buy, lines: () => db.tables.market_ledger };
}
const errorOf = (r: Awaited<ReturnType<typeof placeTrade>>) => (r.ok ? "" : r.error);

/** The real moveTickets, with UnbelievaBoat's answer faked. */
async function withUnbelievaBoat<T>(answer: () => Promise<Response>, fn: () => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  globalThis.fetch = answer as typeof fetch;
  try { return await fn(); } finally { globalThis.fetch = real; }
}

test("a stake with no clear answer says it may have gone through, and nothing else moves", async () => {
  for (const answer of [
    async () => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); },
    async () => new Response("bad gateway", { status: 502 }),
    async () => new Response("request timeout", { status: 408 }),
  ]) {
    const w = tradeWorld();
    const r = await withUnbelievaBoat(answer, () => w.buy({ ...w.deps, move: moveTickets }));
    assert.match(errorOf(r), /may have gone through/);
    assert.match(errorOf(r), /Check your UnbelievaBoat balance before trying again/);
    assert.equal(w.db.rpcs.length, 0);
    assert.equal(w.db.tables.market_ticket_moves.length, 1);
  }
});

test("a stake UnbelievaBoat clearly refused says no bet was placed", async () => {
  const w = tradeWorld();
  const r = await withUnbelievaBoat(async () => new Response('{"message":"Unknown guild"}', { status: 400 }), () => w.buy({ ...w.deps, move: moveTickets }));
  assert.match(errorOf(r), /no bet was placed \(UnbelievaBoat 400/);
  assert.doesNotMatch(errorOf(r), /may have gone through/);
});

const UNCLEAR: [string, (name: string, a: Row) => RpcAnswer][] = [
  ["a network error", () => ({ data: null, error: { code: "", message: "TypeError: fetch failed" }, status: 0 })],
  ["a timeout that throws", () => { throw new DOMException("aborted", "TimeoutError"); }],
  ["a gateway 503", () => ({ data: null, error: { message: "<html>Service Unavailable</html>" }, status: 503 })],
  ["a 500 with a code", () => ({ data: null, error: { code: "57014", message: "canceling statement" }, status: 500 })],
  ["a 408", () => ({ data: null, error: { code: "PGRST000", message: "timeout" }, status: 408 })],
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
    const lines = w.lines();
    assert.equal(lines.reduce((s, l) => s + Number(l.amount), 0), 1000, what);
    const flagged = lines.filter((l) => isUnclear(String(l.note), l.applied_by as string | null));
    assert.deepEqual(flagged.map((l) => l.applied_by), ["check UnbelievaBoat · stake 5"], what);
    // what the bet would have used waits; the unused rest of the 1,000 is an ordinary line
    assert.equal(Number(flagged[0].amount), Number(w.db.rpcs[0].args.p_amount), what);
  }
});

test("a trade the database clearly turned down is refunded in full", async () => {
  for (const rpc of [
    () => ({ data: null, error: { code: "P0001", message: "no" }, status: 400 }),
    () => ({ data: { r: "conflict" }, error: null, status: 200 }),
  ]) {
    const w = tradeWorld({ rpc });
    const r = await w.buy();
    assert.equal(r.ok, false);
    assert.deepEqual(w.sent, [-1000, 1000]);
    assert.equal(w.lines().length, 0);
  }
});

test("the card shows an unconfirmed stake apart, and 'No bet' frees it to be paid", async () => {
  const w = tradeWorld({ rpc: UNCLEAR[0][1] });
  await logged(() => w.buy());
  const mine = w.lines().filter((l) => l.applied_by);
  mine.forEach((l) => { l.report_key = "k"; });
  const amount = Number(mine[0].amount);

  const card = cardMoney("k", USER, mine.map((l) => ({ id: Number(l.id), amount, note: String(l.note), appliedBy: String(l.applied_by) })));
  assert.equal(card.net, 0);
  assert.equal(card.unclearSum, amount);
  assert.match(card.fields[0].value, /bet the bot couldn't confirm: check the trade log/);
  assert.doesNotMatch(card.fields[0].value, /earlier Pay/);
  assert.deepEqual(card.rows.flat().map((b) => b.label), ["Bet is there: owe nothing", "No bet: pay it back"]);
  // the site's admin panel shows it apart too, with what to check
  const owed = owedByMember(mine.map((l) => ({ id: Number(l.id), userId: USER, user: "Member", amount, kind: "credit", note: String(l.note), appliedBy: String(l.applied_by) })), Date.now());
  assert.match(owed[0].check!.lines[0], /if the bet is there, nothing is owed/);

  // the stake's Ticket move is "done" (it was taken): that must not read as this line already being sent back
  w.db.tables.market_ticket_moves = [{ id: 5, league_id: LEAGUE, status: "done" }];
  const deps: PayDeps = { db: w.db.client, link: async () => null, move: moveTickets, dc: (async () => ({ ok: true, status: 200, data: [] })) as never, sleep: async () => {}, now: () => Date.now() };
  const r = await payoutButton(LEAGUE, `mpr|k|${USER}|${mine[0].id}`, "Admin", [{ description: "card" }], CFG, {}, deps);
  assert.equal(r.type, 7);
  assert.equal(mine[0].applied_by, null);
  assert.equal(isUnclear(String(mine[0].note), null), false);
});

const refundFails: Move = { ok: false, id: 6, error: "UnbelievaBoat 500: oops" };
const ledgerDown = (w: ReturnType<typeof tradeWorld>) => { w.db.hooks.fail = (op) => (op.table === "market_ledger" && op.kind === "insert" ? { message: "insert refused" } : null); };

test("a refund that can't be sent goes on the payouts report", async () => {
  const w = tradeWorld({ moves: [{ ok: true, id: 5 }, refundFails], rpc: () => ({ data: { r: "conflict" }, error: null, status: 200 }) });
  const r = await w.buy();
  assert.equal(w.lines().length, 1);
  assert.equal(Number(w.lines()[0].amount), 1000);
  assert.doesNotMatch(errorOf(r), /tell an admin/);
});

test("a fallback line that can't be written is logged and the member is told", async () => {
  // the refund of a refused bet
  const refused = tradeWorld({ moves: [{ ok: true, id: 5 }, refundFails], rpc: () => ({ data: { r: "conflict" }, error: null, status: 200 }) });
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

  // an unconfirmed bet's flag
  const unsure = tradeWorld({ rpc: UNCLEAR[0][1] });
  ledgerDown(unsure);
  const d = await logged(() => unsure.buy());
  assert.match(errorOf(d.result), /couldn't be flagged either, so tell an admin \(stake log 5\)/);
  assert.match(d.log, /market ledger fallback not written/);
});
