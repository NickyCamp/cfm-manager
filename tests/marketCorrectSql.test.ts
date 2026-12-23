// Migration 0031 (market_correct_award) run for real, on an in-process Postgres (PGlite) with the Markets migrations it
// sits on. No network, no Supabase; every id and name is made up.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { correctAwardBets } from "../src/lib/marketStore";

const LEAGUE = "00000000-0000-4000-8000-00000000000a";
const user = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const MIGRATIONS = ["0003_markets", "0004_market_tickets", "0006_market_ledger", "0007_futures_cashout", "0008_stakes_from_unbelievaboat", "0015_void_reversals_no_negative", "0031_award_correction"];
/** The parts of Supabase those migrations expect to already be there. */
const SUPABASE = `
  create role anon; create role authenticated; create role service_role bypassrls;
  create schema auth;
  create table auth.users (id uuid primary key, raw_app_meta_data jsonb, raw_user_meta_data jsonb);
  create table public.leagues (id uuid primary key, settings jsonb);
`;

async function setup() {
  const db = new PGlite();
  await db.exec(SUPABASE);
  const sql = (name: string) => readFileSync(`supabase/migrations/${name}.sql`, "utf8");
  for (const name of MIGRATIONS) await db.exec(sql(name));
  await db.exec(sql("0031_award_correction")); // safe to re-run
  await db.query("insert into public.leagues (id, settings) values ($1, '{}')", [LEAGUE]);
  return db;
}
const ready = setup();
after(async () => (await ready).close());

const rows = async <T>(q: string, p: unknown[] = []) => (await (await ready).query<T>(q, p)).rows;

/** A member with one settled award bet (and a wallet, unless `cash` is null). Returns the settle row's id. */
async function bet(n: number, cash: number | null, o: { kind?: string; season?: number } = {}) {
  const season = o.season ?? 2027;
  await rows("insert into auth.users (id) values ($1) on conflict do nothing", [user(n)]);
  if (cash != null) await rows("insert into public.market_wallets (league_id, season, user_id, cash) values ($1, $2, $3, $4)", [LEAGUE, season, user(n), cash]);
  const [t] = await rows<{ id: number }>("insert into public.market_trades (league_id, season, user_id, market_key, outcome_id, side, kind, qty, amount) values ($1, $2, $3, 'award-mvp', '10', 'yes', $4, 6, 0) returning id", [LEAGUE, season, user(n), o.kind ?? "settle"]);
  return Number(t.id);
}
const answer = async (trade: number, delta: number, tickets: boolean) =>
  (await rows<{ r: { r: string; moved?: number } }>("select public.market_correct_award($1, $2, 0, 0, $3, 'Admin (site)', 'MVP corrected') as r", [trade, delta, tickets]))[0].r;
const correct = async (trade: number, delta: number, tickets: boolean) => (await answer(trade, delta, tickets)).r;
/** Everything a correction of this member could have written. */
async function state(n: number, trade: number) {
  const wallet = await rows<{ cash: string }>("select cash from public.market_wallets where user_id = $1", [user(n)]);
  const ledger = await rows<{ kind: string; amount: string; note: string }>("select kind, amount, note from public.market_ledger where trade_id = $1 order by id", [trade]);
  const voids = await rows<{ delta: string; requested: string | null; reason: string }>("select delta, requested, reason from public.market_trade_voids where trade_id = $1", [trade]);
  return {
    cash: wallet.length ? Number(wallet[0].cash) : null,
    ledger: ledger.map((l) => [l.kind, Number(l.amount)]),
    voids: voids.map((v) => [Number(v.delta), Number(v.requested)]),
    reason: voids[0]?.reason ?? "",
  };
}
const written = async (n: number, trade: number) => { const s: Partial<Awaited<ReturnType<typeof state>>> = await state(n, trade); delete s.reason; return s; };

test("Tickets: ok writes one void and one line, then 'done', then 'other'; no wallet is touched and there's no floor", async () => {
  const id = await bet(1, 100);
  assert.equal(await correct(id, -1000, true), "ok");
  const once = { cash: 100, ledger: [["void", -1000]], voids: [[-1000, -1000]] };
  assert.deepEqual(await written(1, id), once);
  assert.equal(await correct(id, -1000, true), "done");
  assert.equal(await correct(id, 500, true), "other");
  assert.deepEqual(await written(1, id), once);
});

test("play money: ok moves the wallet once, then 'done', then 'other'", async () => {
  const id = await bet(2, 100);
  assert.equal(await correct(id, 5.7, false), "ok");
  const once = { cash: 105.7, ledger: [], voids: [[5.7, 5.7]] };
  assert.deepEqual(await written(2, id), once);
  assert.equal(await correct(id, 5.7, false), "done");
  assert.equal(await correct(id, 6, false), "other");
  assert.deepEqual(await written(2, id), once);
});

test("only a settle row can be corrected, by a real amount", async () => {
  const buy = await bet(3, 100, { kind: "buy" });
  assert.equal(await correct(buy, 5, false), "bad");
  assert.equal(await correct(999_999, 5, false), "bad");
  const id = await bet(4, 100);
  assert.equal(await correct(id, 0.001, false), "bad");
  assert.deepEqual(await written(3, buy), { cash: 100, ledger: [], voids: [] });
  assert.deepEqual(await written(4, id), { cash: 100, ledger: [], voids: [] });
});

test("a play wallet stops at 0: what moved and what was asked are both kept, and the reason says what was written off", async () => {
  const id = await bet(5, 200);
  assert.deepEqual(await answer(id, -1000, false), { r: "ok", moved: -200 });
  const s = await state(5, id);
  assert.deepEqual([s.cash, s.voids], [0, [[-200, -1000]]]);
  assert.equal(s.reason, "MVP corrected · $800.00 written off (a wallet stops at 0)");
  // the retry is judged by what was asked, so the rest is never taken later
  await rows("update public.market_wallets set cash = 900 where user_id = $1", [user(5)]);
  assert.deepEqual(await answer(id, -1000, false), { r: "done", moved: -200 });
  assert.deepEqual(await answer(id, -200, false), { r: "other", moved: -200 });
  assert.equal((await state(5, id)).cash, 900);
});

test("a wallet already below 0 loses nothing more, and can still be paid", async () => {
  const taken = await bet(6, -50);
  assert.equal(await correct(taken, -10, false), "ok");
  assert.deepEqual(await written(6, taken), { cash: -50, ledger: [], voids: [[0, -10]] });
  const paid = await bet(7, -50);
  assert.equal(await correct(paid, 20, false), "ok");
  const s = await state(7, paid);
  assert.deepEqual([s.cash, s.voids, s.reason], [-30, [[20, 20]], "MVP corrected"]);
});

test("a play correction with no wallet raises and leaves nothing behind", async () => {
  for (const [n, delta] of [[8, 25], [9, -25]]) {
    const id = await bet(n, null);
    await assert.rejects(correct(id, delta, false), /no play-money wallet to correct/);
    assert.deepEqual(await written(n, id), { cash: null, ledger: [], voids: [] });
  }
});

test("only the service role can call it", async () => {
  const id = await bet(10, 100);
  const db = await ready;
  for (const role of ["anon", "authenticated"]) {
    await db.exec(`set role ${role}`);
    try { await assert.rejects(correct(id, 5, false), /permission denied/); } finally { await db.exec("reset role"); }
  }
  await db.exec("set role service_role");
  try { assert.equal(await correct(id, 5, false), "ok"); } finally { await db.exec("reset role"); }
});

/** The site's correctAwardBets with its reads canned; the function call goes to Postgres by name, as PostgREST does it. */
function site(reads: Record<string, unknown>) {
  const calls: Record<string, unknown>[] = [];
  const client = {
    from: (table: string) => {
      const q: unknown = new Proxy({}, { get: (_, k) => (k === "then" ? (ok: (v: unknown) => unknown) => Promise.resolve({ data: reads[table] ?? (table === "leagues" ? null : []), error: null }).then(ok) : () => q) });
      return q;
    },
    rpc: async (name: string, args: Record<string, unknown>) => {
      calls.push(args);
      const keys = Object.keys(args);
      const [r] = await rows<{ r: unknown }>(`select public.${name}(${keys.map((k, i) => `${k} => $${i + 1}`).join(", ")}) as r`, keys.map((k) => args[k]));
      return { data: r.r, error: null };
    },
  };
  const run = (book: number, tickets: boolean) => correctAwardBets({ leagueId: LEAGUE, book, corrections: [{ market: "award-mvp", winners: new Set(["10"]), title: "MVP" }], tickets, by: "Admin (site)" }, client as never);
  return { calls, run };
}

test("what's owed goes in before what's taken back, whichever settle row is older", async () => {
  for (const [n, takenFirst] of [[20, true], [21, false]] as const) {
    const first = await bet(n, 0);
    const [second] = await rows<{ id: number }>("insert into public.market_trades (league_id, season, user_id, market_key, outcome_id, side, kind, qty, amount) values ($1, 2027, $2, 'award-mvp', '20', 'yes', 'settle', 6, 0) returning id", [LEAGUE, user(n)]);
    const taken = takenFirst ? first : Number(second.id), owed = takenFirst ? Number(second.id) : first;
    // paid $1,000 as the old winner, and owed $570 as Madden's
    const w = site({
      leagues: { economy: { cut: 0 } },
      market_trades: [{ id: taken, user_id: user(n), outcome_id: "20", side: "yes", qty: 1000, amount: 1000 }, { id: owed, user_id: user(n), outcome_id: "10", side: "yes", qty: 570, amount: 0 }].sort((x, y) => x.id - y.id),
    });
    const out = await w.run(2027, false);
    assert.deepEqual(w.calls.map((c) => c.p_trade), [owed, taken]);
    assert.deepEqual([out.fixed, out.writtenOff], [2, 430]);
    assert.equal((await state(n, taken)).cash, 0);
    assert.deepEqual((await state(n, taken)).voids, [[-570, -1000]]);
  }
});

test("the site calls it with exactly the function's parameter names", async () => {
  const id = await bet(11, null, { season: 20271 });
  const w = site({ market_trades: [{ id, user_id: user(11), outcome_id: "10", side: "yes", qty: 6, amount: 0 }] });
  const out = await w.run(20271, true);
  assert.deepEqual([out.fixed, out.failed, out.stuck.length], [1, 0, 0]);
  const calls = w.calls;
  const [{ names }] = await rows<{ names: string[] }>("select proargnames as names from pg_proc where proname = 'market_correct_award'");
  assert.deepEqual(Object.keys(calls[0]).sort(), [...names].sort());
});
