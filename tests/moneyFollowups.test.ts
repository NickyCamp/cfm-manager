// Money paths that can't read something: an account lookup, the league, a member's earlier uses, the ledger, the voids
// already made. Each says so or refuses; none passes for "not linked", "play money" or "nothing there". Fakes only
// (tests/fixtures/discordWorld.ts); every id and name is made up.
import { test, afterEach, type TestContext } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { SearchParamsContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { discordWorld } from "./fixtures/discordWorld";
import { logged } from "./fakeLeagues";
import { standInSupabaseUser } from "../src/lib/supabase/server";
import { getLeagueData, getLeagueHistory } from "../src/lib/league/load";
import { ledgerRows, placeTrade, ticketsAvailable, voidGameBets } from "../src/lib/marketStore";
import { booksOf, prizeBook } from "../src/lib/marketMode";
import { loadAppliedUses } from "../src/lib/store/queueDb";
import { POST as admin } from "../src/app/api/leagues/[slug]/admin/route";
import AdminPage from "../src/app/l/[slug]/admin/page";
import { AdminPanel, type AdminData } from "../src/components/league/AdminPanel";
import type { Market } from "../src/lib/league/marketTypes";

(globalThis as { React?: unknown }).React = React;
type World = ReturnType<typeof discordWorld>;
const CFG = { guildId: "guild", field: "cash" as const };
const env = { ...process.env };
afterEach(() => { standInSupabaseUser(null); process.env = { ...env, LOCAL_LEAGUE_DATA: process.env.LOCAL_LEAGUE_DATA, DISCORD_BOT_TOKEN: "test", EA_TOKEN_KEY: "test-key" }; });
const authDown = () => ({ data: { user: null }, error: { message: "auth is down" } });

/** A signed-in commissioner with UnbelievaBoat set up, and local mode off (the route and page read the database).
 *  Returns what puts local mode back, which the next world needs. */
async function commissioner(w: World) {
  await getLeagueData(w.slug);
  await getLeagueHistory(w.slug);
  w.row().owner_id = "me";
  const before = { ...process.env };
  process.env = { ...before, NEXT_PUBLIC_SUPABASE_URL: "http://stand-in.invalid", NEXT_PUBLIC_SUPABASE_ANON_KEY: "stand-in", SUPABASE_SERVICE_ROLE_KEY: "stand-in", UNBELIEVABOAT_TOKEN: "test" };
  delete process.env.LOCAL_LEAGUE_DATA;
  standInSupabaseUser({ from: w.db.client.from, auth: { getUser: async () => ({ data: { user: { id: "me" } } }) } });
  return () => { process.env = before; };
}

// ---------------------------------------------------------------- the account lookup

test("a trade whose account lookup fails says it couldn't check, not to run /connect", async () => {
  const w = discordWorld();
  w.db.hooks.user = authDown;
  const priced = { key: "game-3", title: "Panthers at Steelers", gameId: 3, outcomes: [] } as unknown as Market;
  const r = await logged(() => placeTrade({ leagueId: w.id, book: 20271, userId: "u1", market: "game-3", outcome: "1", side: "yes", kind: "buy", priced, amount: 100, tickets: CFG }));
  assert.equal(r.result.ok, false);
  assert.match(r.result.ok ? "" : r.result.error, /Couldn't check your Discord link just now, so nothing was traded/);
});

test("the admin page says it couldn't check a member's Discord link", async (t: TestContext) => {
  const line = { id: 1, user_id: "u1", book: 20271, kind: "credit", amount: 500, note: "prize", applied_at: null, applied_by: null, created_at: "2027-09-09T00:00:00Z" };
  const w = discordWorld({ settings: { tickets: { enabled: true } } });
  w.db.tables.market_ledger = [{ ...line, league_id: w.id }];
  t.after(await commissioner(w));
  w.db.hooks.user = authDown;
  const page = await logged(() => AdminPage({ params: Promise.resolve({ slug: w.slug }) }));
  const data = findData(page.result)!;
  assert.deepEqual([data.owed.length, data.owed[0].discord, data.owed[0].discordUnread], [1, null, true]);
  const html = renderToStaticMarkup(
    React.createElement(AppRouterContext.Provider, { value: { refresh() {} } as never },
      React.createElement(SearchParamsContext.Provider, { value: new URLSearchParams("tab=payouts") }, React.createElement(AdminPanel, { data }))));
  assert.match(html, /couldn&#x27;t check their Discord link/);
  assert.doesNotMatch(html, /no Discord linked/);
});
/** The data the page handed its panel. */
function findData(node: unknown): AdminData | null {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) return node.map(findData).find(Boolean) ?? null;
  const props = (node as { props?: { data?: AdminData; children?: unknown } }).props;
  return (node as { type?: unknown }).type === AdminPanel ? props!.data! : findData(props?.children);
}

// ---------------------------------------------------------------- a verified kickoff and the league's mode

test("the books a kickoff voids in come from one read, and an unreadable league is an error", async () => {
  const prize = { id: "l", slug: "tst", name: "L", is_public: true, settings: { tickets: { mode: "prize" }, discord: { guildId: "g" } } };
  let reads = 0;
  assert.deepEqual(await booksOf("tst", async () => (reads++ ? null : prize)), { tickets: false, prize: true });
  await assert.rejects(booksOf("tst", async () => null), /couldn't read the league/);
});

test("admin verify: whenever the league read blips, an Option B league is never treated as play money", async () => {
  let recorded = 0;
  for (let failAt = 1; failAt <= 12; failAt++) {
    const w = discordWorld({ settings: { tickets: { mode: "prize" } } });
    // one bet on a finished game, after its real kickoff, in that week's Option B book
    w.db.tables.market_trades = [{ id: 7, league_id: w.id, season: prizeBook(2027, 0), user_id: "u1", market_key: "game-1", outcome_id: "1", side: "yes", kind: "buy", qty: 1, amount: 100, created_at: new Date().toISOString() }];
    const voided: unknown[] = [];
    w.db.hooks.rpc = (name, args) => { if (name === "market_void_trade") voided.push(args.p_trade); return { data: "ok", error: null }; };
    const restore = await commissioner(w);
    let reads = 0;
    w.db.hooks.fail = (op) => (op.table === "leagues" && op.kind === "select" && (++reads === failAt || reads === failAt + 1) ? { message: "timeout" } : null);
    const body = JSON.stringify({ action: "verify", gameId: 1, at: new Date(Date.now() - 3_600_000).toISOString() });
    // outside a request the route's after() throws once the work is done: what was written is what's checked
    await logged(() => admin(new Request("https://example.test/x", { method: "POST", body }), { params: Promise.resolve({ slug: w.slug }) }).catch(() => null));
    restore();
    if (!w.db.tables.market_game_close?.length) continue; // refused: nothing was written
    recorded++;
    assert.deepEqual(voided, [7], `league read ${failAt} failing`);
  }
  assert.ok(recorded > 0, "no run got as far as recording the kickoff");
});

// ---------------------------------------------------------------- reads past 1,000 rows

test("every applied use of a member is read, past 1,000", async () => {
  const w = discordWorld();
  const use = (table: string, i: number) => ({ league_id: w.id, discord_user_id: "d1", message_id: `${table}:${i}`, item_key: "ota", raw_name: "OTA", used_at: "2027-09-01T00:00:00Z", status: "applied", source: "site", verify_state: "confirmed", details: { players: [] } });
  for (const table of ["store_uses", "redemption_uses"] as const) {
    w.db.tables[table] = Array.from({ length: 1001 }, (_, i) => use(table, i));
    assert.equal((await loadAppliedUses(w.id, "d1", table)).length, 1001, table);
  }
  w.db.hooks.fail = () => ({ message: "no table", code: "PGRST205" });
  assert.deepEqual(await loadAppliedUses(w.id, "d1", "redemption_uses"), []);
  await logged(() => assert.rejects(loadAppliedUses(w.id, "d1", "store_uses"), /isn't ready yet/));
});

test("every unapplied ledger line is read for the payouts report, past 5,000", async () => {
  const w = discordWorld();
  w.db.tables.market_ledger = Array.from({ length: 5001 }, (_, i) => ({ id: i + 1, league_id: w.id, user_id: "u1", kind: "credit", amount: 1, note: "prize", applied_at: null }));
  assert.equal((await ledgerRows(w.id, { unapplied: true })).length, 5001);
});

test("voiding a game stops when the bets already voided can't be read", async () => {
  const w = discordWorld();
  const t = (id: number, kind: string, amount: number) => ({ id, league_id: w.id, season: 2027, user_id: "u1", market_key: "game-1", outcome_id: "1", side: "yes", kind, qty: 10, amount });
  w.db.tables.market_trades = [t(1, "buy", 5), t(2, "settle", 10)];
  w.db.hooks.fail = (op) => (op.table === "market_trade_voids" ? { message: "timeout" } : null);
  const rpcs: string[] = [];
  w.db.hooks.rpc = (name) => { rpcs.push(name); return { data: "ok", error: null }; };
  await assert.rejects(voidGameBets({ leagueId: w.id, season: 2027, gameId: 1, by: { kind: "site", id: "a", name: "admin" } }), /Couldn't read the bets already voided/);
  assert.ok(!rpcs.includes("market_void_trade"));
});

// ---------------------------------------------------------------- what may be bet with

test("a credit whose command is out isn't money to bet with yet; a debit still is counted", async () => {
  const w = discordWorld();
  const line = (amount: number, applied_by: string) => ({ league_id: w.id, user_id: "u1", amount, applied_by, note: "prize", applied_at: null });
  const now = `waiting 1 ${Date.now().toString(36)}`;
  w.db.tables.market_ledger = [line(700, now), line(-40, now), line(100, "confirmed not sent · Admin")];
  const b = await ticketsAvailable(w.id, "u1", CFG, "d1", undefined, async () => 1000);
  assert.deepEqual([b.pending, b.available], [60, 1060]);
});

test("voiding a game pages the positions in the order of their whole key", async () => {
  const w = discordWorld();
  const ordered: string[] = [];
  const real = w.db.client.from;
  w.db.client.from = ((table: string) => {
    const q = (real as (t: string) => Record<string, unknown>)(table);
    if (table === "market_positions") {
      const order = q.order as (c: string) => unknown;
      q.order = (c: string) => { ordered.push(c); return order.call(q, c); };
    }
    return q;
  }) as typeof real;
  w.db.hooks.rpc = () => ({ data: "ok", error: null });
  await voidGameBets({ leagueId: w.id, season: 2027, gameId: 1, by: { kind: "site", id: "a", name: "admin" } });
  assert.deepEqual(ordered, ["season", "user_id", "market_key", "outcome_id", "side"]);
});
