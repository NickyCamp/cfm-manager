// The admin and dashboard pages don't report success, or an empty list, for something that failed. Fakes only
// (tests/fixtures/discordWorld.ts).
import { test, afterEach, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { SearchParamsContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { discordWorld, json } from "./fixtures/discordWorld";
import { logged } from "./fakeLeagues";
import { standInSupabaseUser } from "../src/lib/supabase/server";
import { getLeagueData, getLeagueHistory } from "../src/lib/league/load";
import { tradeKey, type TxEvent } from "../src/lib/league/history";
import { LOCK_UNREAD } from "../src/lib/discord/lock";
import { actionStatus } from "../src/lib/discord/actionText";
import { loadQueueLists, resetQueueReady } from "../src/lib/store/queueDb";
import { POST as admin } from "../src/app/api/leagues/[slug]/admin/route";
import { POST as tradePicks } from "../src/app/api/leagues/[slug]/trade-picks/route";
import Dashboard from "../src/app/dashboard/page";
import { AdminPanel, type AdminData } from "../src/components/league/AdminPanel";

(globalThis as { React?: unknown }).React = React;
afterEach(() => standInSupabaseUser(null));
type World = ReturnType<typeof discordWorld>;

/** A signed-in commissioner, with the league's data cached and local mode off (the admin routes read the database). */
async function commissioner(t: TestContext, w: World) {
  await getLeagueData(w.slug);
  await getLeagueHistory(w.slug);
  w.row().owner_id = "me";
  const before = { ...process.env };
  process.env = { ...before, NEXT_PUBLIC_SUPABASE_URL: "http://stand-in.invalid", NEXT_PUBLIC_SUPABASE_ANON_KEY: "stand-in", SUPABASE_SERVICE_ROLE_KEY: "stand-in" };
  delete process.env.LOCAL_LEAGUE_DATA;
  standInSupabaseUser({ from: w.db.client.from, auth: { getUser: async () => ({ data: { user: { id: "me" } } }) } });
  t.after(() => { process.env = before; });
}
const act = (w: World, body: Record<string, unknown>) =>
  admin(new Request("https://example.test/x", { method: "POST", body: JSON.stringify(body) }), { params: Promise.resolve({ slug: w.slug }) });

test("actionStatus: done, not now, failed", () => {
  for (const done of ["Made **2027 - Week 2**: 2 channels.", "Markets category up to date: 2 game channels.", "⚠️ Couldn't make the Markets channels bot-only.\nMarkets category up to date.", "Payouts report posted: 1 member.", "Every Week 2 game is final, and its channels were closed."]) assert.equal(actionStatus(done), 200, done);
  for (const notNow of ["The game channels are already being updated (someone else's command). Give it a minute, then try again.", "This league isn't linked to a Discord server (/link).", "Set up the Markets category first with /marketchannels."]) assert.equal(actionStatus(notNow), 409, notNow);
  const rebuilt = "Deleted the old Markets category (3 channels; #previous-week-payouts kept) and rebuilt it. ";
  for (const failed of ["Stopped: boom", "Discord said 500 creating a game channel.", "The bot needs the Manage Channels permission in this server.", LOCK_UNREAD, "Couldn't save that. Nothing was changed. Try again.", "Deleted the channels, but couldn't save that. Run `action:Remove` again.", `${rebuilt}Discord said 500: nope`]) assert.equal(actionStatus(failed), 500, failed);
  assert.equal(actionStatus(`${rebuilt}Markets category up to date.`), 200);
});

test("admin: a Discord action that failed or couldn't run isn't a 200", async (t) => {
  const w = discordWorld();
  await commissioner(t, w);
  w.discord.on = (m, p) => (m === "POST" && p === `/guilds/${w.guild}/channels` ? json({ message: "no" }, 500) : undefined);
  const failed = await logged(() => act(w, { action: "gamechannels" }));
  assert.equal(failed.result.status, 500);
  assert.match((await failed.result.json()).error, /^Discord said 500/);
  w.settings().lock_gameChannels = new Date().toISOString();
  w.row().settings_rev = Number(w.row().settings_rev) + 1;
  const busy = await act(w, { action: "gamechannels" });
  assert.equal(busy.status, 409);
});

test("admin: a market guide that couldn't be refreshed is logged, and the save still counts", async (t) => {
  const w = discordWorld({ settings: { marketChannels: { categoryId: "cat", guideChannelId: "g" } } });
  await commissioner(t, w);
  w.db.hooks.fail = (op) => (op.table === "market_game_channels" ? { message: "read failed" } : null);
  const r = await logged(() => act(w, { action: "betcaps", perBet: 100 }));
  assert.equal(r.result.status, 200);
  assert.match(r.log, /market guide not refreshed.*read failed/);
});

test("trade picks: a Discord note that didn't post is logged", async (t) => {
  const trade = { kind: "trade", wk: { year: 2027, stage: 1, week: 0, title: "Week 1" }, from: 1, to: 2, name: "Pat Player1", pos: "WR" } as unknown as TxEvent;
  const w = discordWorld({ settings: { txChannels: { channels: { trades: "trades" } } } });
  fs.writeFileSync(path.join(process.env.LOCAL_LEAGUE_DATA!, `${w.slug}.history.json`), JSON.stringify({ events: [trade] }));
  await commissioner(t, w);
  w.discord.on = (_m, p) => (p === "/channels/trades/messages" ? json({ message: "Missing Access" }, 403) : undefined);
  const r = await logged(() => tradePicks(new Request("https://example.test/x", { method: "POST", body: JSON.stringify({ key: tradeKey(trade), picks: { 1: ["2028 1st round pick"] } }) }), { params: Promise.resolve({ slug: w.slug }) }));
  assert.equal(r.result.status, 200);
  assert.match(r.log, /trade picks note not posted.*403.*Missing Access/);
});

test("dashboard: leagues that can't be read aren't \"add your first league\"", async () => {
  const w = discordWorld();
  standInSupabaseUser({ auth: { getUser: async () => ({ data: { user: { id: "me" } } }) } });
  const page = async () => renderToStaticMarkup(await Dashboard());
  assert.match(await page(), /Add your first league/);
  w.db.hooks.fail = (op) => (op.table === "league_members" ? { message: "read failed" } : null);
  const r = await logged(page);
  assert.match(r.result, /Couldn&#x27;t load your leagues/);
  assert.doesNotMatch(r.result, /Add your first league/);
});

test("admin panel: unread caps and house rules are said, and can't be saved over", () => {
  const data: AdminData = {
    slug: "x", tickets: false, field: "cash", caps: { perBet: 50, perUserWeek: null }, eco: { cut: 0, floor: 0.03, cashoutFee: 0 }, owed: [], week: [], finals: [],
    discord: { linked: false, markets: false, games: false, gameWeeks: [] }, seasonTitle: "2027", awards: [], awardsOpen: false, prize: null,
    redemptions: {} as AdminData["redemptions"], wheels: null, rules: null,
  };
  const render = (unread?: AdminData["unread"]) => renderToStaticMarkup(
    React.createElement(AppRouterContext.Provider, { value: { refresh() {} } as never },
      React.createElement(SearchParamsContext.Provider, { value: new URLSearchParams("tab=markets") },
        React.createElement(AdminPanel, { data: { ...data, unread } }))));
  const fine = render();
  assert.doesNotMatch(fine, /Couldn&#x27;t read|disabled="">Save (caps|house)/);
  const bad = render({ caps: true, eco: true });
  assert.match(bad, /Couldn&#x27;t read the league&#x27;s bet caps, house rules just now/);
  assert.match(bad, /disabled="">Save caps/);
  assert.match(bad, /disabled="">Save house rules/);
});

test("store queue: the not-seen list that can't be read is unknown, not empty", async () => {
  const w = discordWorld();
  resetQueueReady();
  assert.deepEqual((await loadQueueLists(w.id)).notMatched, []);
  let reads = 0;
  w.db.hooks.fail = (op) => (op.table === "store_uses" && ++reads === 3 ? { message: "timeout" } : null);
  const r = await logged(() => loadQueueLists(w.id));
  assert.equal(r.result.notMatched, null);
});
