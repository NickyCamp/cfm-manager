// A markets page says "couldn't load" for what it couldn't read: never a starting balance, "not linked", or the
// simulation's prices passed off as the league's. Fakes only (tests/fixtures/discordWorld.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { discordWorld } from "./fixtures/discordWorld";
import { logged } from "./fakeLeagues";
import { standInSupabaseUser } from "../src/lib/supabase/server";
import { bookPools, marketsForPage, readPoolsMany, sharedState, userPicks } from "../src/lib/marketStore";
import { getLeagueData } from "../src/lib/league/load";
import { marketBook, priceIndex } from "../src/lib/league/markets";
import { PortfolioPanel } from "../src/components/league/markets/PortfolioPanel";

(globalThis as { React?: unknown }).React = React;
const CFG = { guildId: "guild", field: "cash" as const };
type World = ReturnType<typeof discordWorld>;
const fail = (w: World, ...tables: string[]) => { w.db.hooks.fail = (op) => (tables.includes(op.table) && op.kind === "select" ? { message: "read failed" } : null); };

test("play money: an unread wallet isn't the starting balance", async () => {
  const w = discordWorld();
  const read = () => sharedState(w.id, 2027, "u1", true, {}, null);
  assert.equal((await read()).cash, 1000);
  fail(w, "market_wallets");
  const r = await logged(read);
  assert.deepEqual([r.result.cash, r.result.holdingsFailed], [0, true]);
});

test("Tickets: a link that can't be checked isn't \"not linked\"", async () => {
  const w = discordWorld();
  w.db.hooks.user = () => ({ data: { user: null }, error: { message: "auth is down" } });
  const r = await logged(() => sharedState(w.id, 20271, "u1", true, {}, CFG));
  assert.deepEqual([r.result.linked, r.result.balanceError, r.result.cash], [undefined, "Couldn't check your Tickets balance right now.", 0]);
  assert.match(r.log, /auth is down/);
});

test("reads that only feed a list are logged when they fail", async () => {
  const w = discordWorld();
  fail(w, "market_picks", "league_members");
  const picks = await logged(() => userPicks(w.id, 2027, "u1"));
  assert.deepEqual(picks.result, []);
  assert.match(picks.log, /market picks.*read failed/);
  const page = await logged(() => sharedState(w.id, 2027, "u1", true, {}, null));
  assert.match(page.log, /markets teams.*read failed/);
});

test("unread pools are said, for one book or several", async () => {
  const w = discordWorld();
  assert.equal((await readPoolsMany(w.id, [1, 2])).unread, false);
  assert.equal((await bookPools(w.id, 1)).unread, false);
  fail(w, "market_pools");
  assert.equal((await logged(() => readPoolsMany(w.id, [1, 2]))).result.unread, true);
  assert.equal((await logged(() => bookPools(w.id, 1))).result.unread, true);
});

test("the markets page says when it shows the simulation's prices", async (t) => {
  // the weekly prize league: its page records no price history, so it can run outside a request
  const w = discordWorld({ settings: { tickets: { mode: "prize" } } });
  const d = (await getLeagueData(w.slug))!;
  const before = { ...process.env };
  process.env = { ...before, NEXT_PUBLIC_SUPABASE_URL: "http://stand-in.invalid", NEXT_PUBLIC_SUPABASE_ANON_KEY: "stand-in", SUPABASE_SERVICE_ROLE_KEY: "stand-in" };
  delete process.env.LOCAL_LEAGUE_DATA;
  standInSupabaseUser({ from: w.db.client.from, auth: { getUser: async () => ({ data: { user: null } }) } });
  t.after(() => { process.env = before; standInSupabaseUser(null); });
  const page = () => marketsForPage(w.slug, marketBook(d), 2027, priceIndex, d.season, d);
  assert.equal((await page()).shared!.pricesError, undefined);
  fail(w, "market_pools");
  const r = await logged(page);
  assert.match(r.result.shared!.pricesError!, /Couldn't load the league's current prices/);
});

test("the portfolio shows a dash, not 0, for a balance that couldn't be checked, and both notices", () => {
  const port = {
    wallet: { v: 1, cash: 0, positions: [], fills: [], started: 0 }, value: 0, total: 0, unit: 100, currency: "tickets", shared: true, canTrade: true, why: "",
    needsLink: false, leaderboard: [], leaderboardFailed: false, holdingsFailed: false, fmt: (x: number) => `${x} Tickets`,
    balanceError: "Couldn't check your Tickets balance right now.", pricesError: "Couldn't load the league's current prices.",
  } as unknown as Parameters<typeof PortfolioPanel>[0]["port"];
  const html = renderToStaticMarkup(React.createElement(PortfolioPanel, { slug: "x", index: {}, port }));
  assert.match(html, /Free to bet<\/span><strong>—<\/strong>/);
  assert.match(html, /Tickets balance right now/);
  assert.match(html, /current prices/);
});
