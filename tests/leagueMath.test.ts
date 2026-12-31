// League cap math and league data reads: dead money for cuts, amnesties and trades, an extension's bonus years, what
// happens when the /set flags or the pick moves can't be read (nothing settles, pays or counts on them), and the book
// cache key. Fakes only (no network, no real Supabase client); every id and name is made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { discordWorld, fakeSupabase, smallLeague, type Row } from "./fixtures/discordWorld";
import { amnestyPlan } from "../src/lib/league/amnesty";
import { amnestyInput, buildAmnestyData } from "../src/lib/league/amnestyData";
import { buildTradeData } from "../src/lib/league/tradeData";
import { capRows, cutDead, deadSplit, type TradePlayer, type TradeTeam } from "../src/lib/league/tradeMath";
import { forgetLeagueData, getLeagueData, leagueAuditRules, leagueAwardsByYear } from "../src/lib/league/load";
import { loadPickLedger } from "../src/lib/league/pickLedgerLoad";
import { cachedLeagueRow } from "../src/lib/leagueRowCache";
import { marketBook, marketBookKey } from "../src/lib/league/markets";
import { outcomeResult, settleBook, verifyKickoff } from "../src/lib/marketStore";
import { getPayouts, realDeps } from "../src/lib/activityPayouts/api";
import { setForce } from "../src/lib/discord/forceResult";
import { runCommand, type Interaction } from "../src/lib/discord/handlers";
import { awardPrizes } from "../src/lib/prizes";
import { prizeBook } from "../src/lib/marketMode";
import { settleSnapshots } from "../src/lib/marketLines";
import { activityAfterForce, activityChannelsCmd, syncActivity, type ActivityState } from "../src/lib/discord/activity";
import { tradeBuilderStart } from "../src/lib/discord/tradeBuilder";
import { sources } from "../src/lib/discord/pictures";
import { standInSupabaseAdmin } from "../src/lib/supabase/server";
import type { LeagueData, Player } from "../src/lib/league/types";
import { league as payoutLeague, member, SLUG as PAYOUT_SLUG, season2027, team as payoutTeam, world as payoutWorld } from "./fixtures/payoutWorld";

(globalThis as { React?: unknown }).React = React; // the pages and pictures are .tsx
sources.rivalries = async () => null as never;

const M = 1_000_000;
const LOCAL = process.env.LOCAL_LEAGUE_DATA!; // the fixture's temp folder of league files

/** Runs `fn` with console.error / warn collected instead of printed. */
async function logged<T>(fn: () => Promise<T>): Promise<{ result: T; log: string }> {
  const { error, warn } = console;
  const lines: string[] = [];
  console.error = console.warn = (...a: unknown[]) => { lines.push(a.join(" ")); };
  try { return { result: await fn(), log: lines.join("\n") }; }
  finally { console.error = error; console.warn = warn; }
}

const tradePlayer = (o: Partial<TradePlayer>): TradePlayer => ({
  id: 1, n: "Test Player", pos: "WR", t: 1, age: 26, ovr: 80, dev: 1, ps: false, yl: 4,
  hits: [20 * M, 22 * M, 24 * M, 26 * M, 0], bonus: [4 * M, 4 * M, 4 * M, 4 * M, 0], dead: [0, 0, 0, 0, 0], pen: 30 * M, ub: 16 * M,
  g: "WR", ur: 80, v: 0, spd: 90, acc: 90, h: 72, w: 200, ...o,
});

// ---------- a league for the builders ----------

/** Player 101's deal: 5 years, 4 left, $20M bonus. `over` changes the player, `deal` the contract. */
function league(deal: Partial<Player["contract"]> = {}, over: Partial<Player> = {}): LeagueData {
  const d = smallLeague();
  for (const t of d.teams) t.cap = { room: 300 * M, spent: 200 * M, available: 100 * M };
  Object.assign(d.players[0], { yearsPro: 6, ...over });
  d.players[0].contract = { length: 5, yearsLeft: 4, salary: 70 * M, bonus: 20 * M, capHit: 12 * M, releasePenalty: 20 * M, releaseSavings: 7 * M, ...deal };
  return d;
}
const built = (d: LeagueData) => buildTradeData(d).players.find((p) => p.id === 101)!;

// ---------- 1. amnesty "normal cut" ----------

test("amnesty: a normal cut charges cap hit minus Madden's savings now, the rest of the penalty next season", () => {
  // cap hit 20M, savings 4M, penalty 30M, bonus share 4M: 16M now (share + guaranteed salary), 14M next
  const plan = amnestyPlan({ capHit: 20 * M, saves: 4 * M, pen: 30 * M, bonus: [4 * M, 4 * M], hits: [20 * M, 22 * M], dead: [0, 0], ps: false });
  assert.deepEqual(plan.normal, [16 * M, 14 * M]);
  assert.deepEqual(plan.cutDelta, [20 * M - 16 * M, 22 * M - 14 * M]);
  assert.equal(plan.target, 15 * M);
  // the same numbers the Cap planner gets
  assert.deepEqual(cutDead(tradePlayer({ sav: 4 * M })), [16 * M, 14 * M]);
  const cut = capRows({ cap: [0, 0], committed: [0, 0] } as unknown as TradeTeam, [tradePlayer({ sav: 4 * M })], [], [2027, 2028], { cut: true });
  assert.deepEqual(cut.map((r) => r.dead), plan.normal);
  // the target costs less this season than the normal cut here, so no "more now" warning
  assert.ok(!plan.flags.some((f) => f.kind === "moreNow"));
  // a savings figure missing from the export (0) with a penalty under the cap hit: the bonus-share rule
  assert.deepEqual(amnestyPlan({ capHit: 20 * M, saves: 0, pen: 6 * M, bonus: [4 * M], hits: [20 * M], dead: [0], ps: false }).normal, [4 * M, 2 * M]);
});

test("amnesty: the views' data carries Madden's savings through to the plan", () => {
  const d = league({ capHit: 20 * M, releaseSavings: 4 * M, releasePenalty: 30 * M });
  const ap = buildAmnestyData(d).players.find((p) => p.id === 101)!;
  assert.deepEqual(amnestyPlan(amnestyInput(ap)).normal, [16 * M, 14 * M]);
  assert.deepEqual(cutDead(built(d)), [16 * M, 14 * M]);
});

// ---------- 2. a trade's dead money ----------

test("trade: the sender is charged the uncharged bonus only; guaranteed salary moves with the player", () => {
  // penalty 30M = 16M of bonus not yet charged (4 seasons of 4M) + 14M guaranteed: 4M now, 12M next (not 26M)
  const p = tradePlayer({});
  assert.deepEqual(deadSplit(p), [4 * M, 12 * M]);
  // a penalty that's all bonus is unchanged
  assert.deepEqual(deadSplit(tradePlayer({ pen: 16 * M })), [4 * M, 12 * M]);
  // no bonus left at all (a fully guaranteed year): nothing stays behind
  assert.deepEqual(deadSplit(tradePlayer({ bonus: [0, 0, 0, 0, 0], ub: 0 })), [0, 0]);
  // a cut still charges the whole penalty
  assert.deepEqual(cutDead(tradePlayer({ sav: 4 * M })), [16 * M, 14 * M]);
  const team = { cap: [100 * M, 100 * M], committed: [0, 0] } as unknown as TradeTeam;
  assert.deepEqual(capRows(team, [p], [], [2027, 2028]).map((r) => r.dead), [4 * M, 12 * M]);
  // the team getting him pays his salary, guarantees included
  assert.deepEqual(capRows(team, [], [p], [2027, 2028]).map((r) => r.arriving), [16 * M, 18 * M]);
});

test("trade: built from a league, a guarantee isn't left with the sender", () => {
  // 20M bonus over 5 seasons from signing, 16M uncharged; the 30M penalty has 14M of guaranteed salary in it
  const p = built(league({ releasePenalty: 30 * M }));
  assert.deepEqual(p.bonus, [4 * M, 4 * M, 4 * M, 4 * M, 0]);
  assert.equal(p.ub, 16 * M);
  assert.deepEqual(deadSplit(p), [4 * M, 12 * M]);
});

// ---------- 3. an extension's bonus years ----------

test("trade data: a logged extension's bonus runs from its first new year (L=5, k=1, 20M is 5M a season)", () => {
  const d = league({}, { extension: { k: 1 } }), p = built(d);
  assert.deepEqual(p.bonus, [5 * M, 5 * M, 5 * M, 5 * M, 0]);
  assert.equal(p.ub, 20 * M);
  assert.deepEqual(deadSplit(p), [5 * M, 15 * M]);
  assert.deepEqual(buildAmnestyData(d).players.find((x) => x.id === 101)!.bonus, p.bonus);
});

test("trade data: an extension only guessed from the penalty keeps the spread from signing", () => {
  // the same numbers with nothing in the log and no recording: 20M still uncharged a season in could be an extension
  const p = built(league());
  assert.deepEqual(p.bonus, [4 * M, 4 * M, 4 * M, 4 * M, 0]);
  assert.equal(p.ub, 16 * M);
});

/** The deal as a recorded Madden cap screen shows it, `hits` from 2027 on, in $M. */
const screen = (...hits: number[]): Partial<Player> =>
  ({ screen: { year: 2027, on: "now", hits: hits.map((h) => h * M), deal: { length: 5, yearsLeft: 4, salary: 70 * M, bonus: 20 * M } } });
const tenths = (p: TradePlayer) => p.bonus.map((b) => Math.round(b / 100_000) / 10);

test("trade data: a recorded screen's extension is used, and wins over the log when the numbers say otherwise", () => {
  // an old season at 3M, then a straight salary line under 20M spread over 3: only two old seasons fit
  const hits = [3, 16.666667, 18.666667, 20.666667];
  for (const over of [screen(...hits), { ...screen(...hits), extension: { k: 1 } }]) {
    const d = league({}, over);
    assert.deepEqual(tenths(built(d)), [0, 6.7, 6.7, 6.7, 0]);
    assert.deepEqual(buildAmnestyData(d).players.find((x) => x.id === 101)!.bonus, built(d).bonus);
  }
});

test("trade data: a screen that can't tell (a straight line) leaves the log's extension, or the spread from signing", () => {
  assert.deepEqual(tenths(built(league({}, { ...screen(12, 14, 16, 18), extension: { k: 1 } }))), [5, 5, 5, 5, 0]);
  assert.deepEqual(tenths(built(league({}, screen(12, 14, 16, 18)))), [4, 4, 4, 4, 0]);
});

test("trade data: void-year bonus stays with the sender and isn't called guaranteed salary", () => {
  // a 3M void-year charge after the deal: 16M of shares + 3M are bonus, the last 1M of the 20M penalty is guaranteed
  const d = league({}, screen(12, 14, 16, 18, 3));
  const p = built(d);
  assert.deepEqual(p.dead, [0, 0, 0, 0, 3 * M]);
  assert.equal(p.ub, 19 * M);
  assert.deepEqual(deadSplit(p), [4 * M, 15 * M]);
  const ap = buildAmnestyData(d).players.find((x) => x.id === 101)!;
  assert.deepEqual(amnestyPlan(amnestyInput(ap)).breakdown, { bonusLeft: 16 * M, voidBonus: 3 * M, other: 1 * M });
});

test("trade data: an old year carries no new bonus, and shares past the seasons shown still count", () => {
  // 7 years with 2 of the old deal to run: the 20M is charged in seasons 2 to 6, of which 2 to 4 are shown
  const p = built(league({ length: 7, yearsLeft: 7 }, { extension: { k: 2 } }));
  assert.deepEqual(p.bonus, [0, 0, 4 * M, 4 * M, 4 * M]);
  assert.equal(p.ub, 20 * M);
  assert.deepEqual(deadSplit(p), [0, 20 * M]);
  // and the amnesty breakdown calls all of it bonus, not guaranteed salary
  const ap = buildAmnestyData(league({ length: 7, yearsLeft: 7 }, { extension: { k: 2 } })).players.find((x) => x.id === 101)!;
  assert.deepEqual(amnestyPlan(amnestyInput(ap)).breakdown, { bonusLeft: 20 * M, voidBonus: 0, other: 0 });
});

test("trade data: a restructured deal keeps the spread from signing and an uncapped split", () => {
  const d = league({ releasePenalty: 30 * M });
  d.players[0].restructure = { before: { ...d.players[0].contract, salary: 75 * M, bonus: 15 * M, releasePenalty: 0 }, fromYear: 2027, year: 2027 };
  const p = built(d);
  assert.deepEqual(p.bonus, [4 * M, 4 * M, 4 * M, 4 * M, 0]);
  assert.equal(p.ub, undefined);
  assert.deepEqual(deadSplit(p), [4 * M, 26 * M]);
});

// ---------- 4. the /set flags ----------

const STORE = "https://storage.test";

/** The league as the site reads it: the data file from (fake) storage, the flags from the (fake) database, which
 *  `down` makes fail for that one read. */
function stored(settings: Row = {}, o: { slug?: string; data?: LeagueData } = {}) {
  const w = discordWorld({ settings, ...o });
  delete process.env.LOCAL_LEAGUE_DATA;
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test";
  process.env.NEXT_PUBLIC_SUPABASE_URL = STORE;
  const state = { down: false, history: null as unknown };
  standInSupabaseAdmin({
    ...w.db.client,
    from: (table: string) => {
      const q = w.db.client.from(table);
      const select = q.select;
      q.select = (cols?: string, o?: { head?: boolean }) => {
        if (!state.down || !/forcedGames:|rules:|awards:/.test(cols ?? "")) return select(cols, o);
        const bad = { eq: () => bad, maybeSingle: () => bad, then: (ok: (v: unknown) => unknown) => Promise.resolve({ data: null, error: { message: "timeout" } }).then(ok) };
        return bad as never;
      };
      return q;
    },
  });
  const discord = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    if (!url.startsWith(STORE)) return discord(input, init);
    const file = url.includes("/data.json.gz") ? w.data : url.includes("/history.json.gz") ? state.history : null;
    return file ? new Response(JSON.stringify(file)) : new Response("", { status: 404 });
  }) as typeof fetch;
  return { ...w, state };
}
/** What the next load gives once the minute's copy is gone, with the flags' read failing or not. */
async function reload(x: ReturnType<typeof stored>, down: boolean) {
  x.state.down = down;
  forgetLeagueData(x.slug);
  return (await logged(() => getLeagueData(x.slug))).result!;
}
/** The calls settlement made. */
function settlements(x: ReturnType<typeof stored>) {
  const calls: Row[] = [];
  x.db.hooks.rpc = (name, args) => { if (name === "market_settle2") calls.push(args); return { data: null, error: null }; };
  return calls;
}
const position = (x: ReturnType<typeof stored>, season: number, market = "game-1") =>
  ({ league_id: x.id, season, user_id: "u", market_key: market, outcome_id: "1", side: "yes", cost: 100 });
const NO_ECONOMY_CUT = { cut: 0, floor: 0, cashoutFee: 0 };
const FORCED = { forcedGames: { "2027": { "3": { kind: "sim", by: "admin", at: "2027-09-10T00:00:00Z" } } } };
const game3 = (d: LeagueData) => d.games.find((g) => g.id === 3)!;

test("overlays: a failed read keeps the data for pages, isn't remembered, and nothing settles or pays on it", async () => {
  const x = stored(FORCED);
  x.state.down = true;
  const { result: d, log } = await logged(() => getLeagueData(x.slug));
  assert.ok(d && d.games.length === 4);
  assert.equal(d.overlaysUnread, true);
  assert.equal(game3(d).forced, undefined);
  assert.match(log, /league overlays load failed.*timeout/);

  const rpcs: string[] = [];
  x.db.hooks.rpc = (name) => { rpcs.push(name); return { data: null, error: null }; };
  x.db.tables.market_positions = [{ league_id: x.id, season: 2027, user_id: "u", market_key: "game-1", outcome_id: "1", side: "yes" }];
  const settled = await logged(() => settleBook(x.id, 2027, d, marketBook(d), false, undefined, undefined, { cut: 0, floor: 0, cashoutFee: 0 }));
  assert.deepEqual(settled.result, { n: 0, unsettled: null });
  assert.deepEqual(rpcs, []);
  const prizes = await logged(() => awardPrizes(x.id, d));
  assert.equal(prizes.result.written, 0);
  assert.match(prizes.result.failed!, /forced results/);
  assert.equal(await settleSnapshots(x.id, d), 0);

  // the next load asks again rather than serving the flagless copy for a minute
  x.state.down = false;
  const again = await getLeagueData(x.slug);
  assert.equal(again!.overlaysUnread, undefined);
  assert.equal(game3(again!).forced?.kind, "sim");
});

test("overlays: a later failure shows pages the last flags read, unless the settings were just changed", async () => {
  const x = stored(FORCED);
  await getLeagueData(x.slug);
  x.state.down = true;
  forgetLeagueData(x.slug);
  const kept = (await logged(() => getLeagueData(x.slug))).result!;
  // the pages still show them; nothing may bet, settle or pay on them
  assert.equal(kept.overlaysUnread, true);
  assert.equal(game3(kept).forced?.kind, "sim");

  forgetLeagueData(x.slug, { changed: true });
  const unknown = (await logged(() => getLeagueData(x.slug))).result!;
  assert.equal(unknown.overlaysUnread, true);
});

test("overlays: the activity wrap-up skips the run instead of counting a forced game wrong", async () => {
  const x = stored(FORCED);
  const ids = ["activity-tracker-week", "activity-tracker-season", "activity-tracker-cycle"].map((name) => x.discord.add({ name }));
  x.settings().activity = { lock: 2, categoryId: "cat", channelId: ids[0], seasonChannelId: ids[1], cycleChannelId: ids[2], totalsMessageId: "totals", season: 2027, start: "1:0", games: {}, wrapped: [] } satisfies ActivityState;
  x.state.down = true;
  const out = (await logged(() => activityChannelsCmd(x.slug, false))).result;
  assert.match(out, /Activity failed: Couldn't read the league's forced and disconnected games/);
  const st = x.settings().activity as ActivityState;
  assert.deepEqual([st.wrapped, st.games], [[], {}]);
  assert.ok(!x.discord.calls.some((c) => JSON.stringify(c.body).includes("activity wrap-up")));
});

test("audit rules and awards: a failed read is logged", async () => {
  const x = stored();
  x.state.down = true;
  const { log } = await logged(() => Promise.all([leagueAuditRules(x.slug), leagueAwardsByYear(x.slug)]));
  assert.match(log, /league audit rules load failed.*timeout/);
  assert.match(log, /league awards load failed.*timeout/);
});

// ---------- money paths while the flags can't be read ----------

test("activity payouts: nothing is sent while the flags can't be read, even with the last ones still shown", async () => {
  const data = { ...smallLeague(), season: payoutLeague().season, games: [], teams: [payoutTeam(1, "AAA", "Alpha"), payoutTeam(2, "BBB", "Bravo")] } as unknown as LeagueData;
  const x = stored({ activity: season2027() }, { slug: PAYOUT_SLUG, data });
  const pw = payoutWorld({ members: [member(1, "alpha"), member(2, "bravo")] });
  pw.deps.league = realDeps.league;
  assert.equal((await realDeps.league(x.slug)).confirmed, true);
  const owed = (await pw.row("Alpha")).payout;
  assert.ok(owed > 0);

  x.state.down = true;
  assert.equal((await logged(() => realDeps.league(x.slug))).result.confirmed, false);
  const refused = (await logged(() => pw.pay("alpha", owed))).result;
  assert.equal(refused.status, 503);
  assert.equal(pw.w.calls.length, 0);
  assert.equal((await logged(() => getPayouts(x.slug, null, pw.deps))).result.body.current, false);

  x.state.down = false;
  assert.equal((await realDeps.league(x.slug)).confirmed, true);
  assert.equal((await pw.pay("alpha", owed)).body.result, "paid");
  assert.equal(pw.w.calls.length, 1);
});

test("outcomeResult: no result for any bet while the flags can't be read", () => {
  const data = smallLeague() as LeagueData;
  const g = data.games.find((x) => x.final)!;
  const book = marketBook(data);
  assert.ok(outcomeResult(data, book, `game-${g.id}`, String(g.home)) !== null);
  assert.equal(outcomeResult({ ...data, overlaysUnread: true }, book, `game-${g.id}`, String(g.home)), null);
});

test("/set while the flags can't be read: the old flags are dropped, and the game's bets are voided at the next good read", async () => {
  const x = stored(FORCED);
  const ch = x.discord.add({ name: "rams-at-panthers" });
  x.settings().gameChannels = { weeks: { "2027:1:0": { categoryId: "cat", name: "2027 - Week 1", games: { 1: { channelId: ch, messageId: "m" } } } } };
  const calls = settlements(x);
  x.db.tables.market_positions = [position(x, 2027)];
  const d = (await getLeagueData(x.slug))!;
  x.state.down = true;
  const said = (await logged(() => setForce(x.lg(), d, { game: 1, kind: "sim", team: null, by: "an admin" }))).result;
  assert.match(said, /Force Sim/);
  assert.equal(calls.length, 0);
  // what was read before the change isn't shown again
  const after = await reload(x, true);
  assert.equal(game3(after).forced, undefined);

  const good = await reload(x, false);
  await settleBook(x.id, 2027, good, marketBook(good), false, undefined, undefined, NO_ECONOMY_CUT);
  assert.deepEqual(calls.map((c) => [c.p_market, c.p_winner]), [["game-1", "void"]]);
});

test("line snapshots: graded only once the flags are read, then the old calibration isn't kept", async () => {
  const x = stored(FORCED);
  const data = x.data;
  Object.assign(data.games[2], { final: true, hs: 30, as: 3 }); // game 3 was forced and has a score
  const line = (id: number, week: number) => ({ league_id: x.id, season: 2027, week, game_id: id, market_key: `game-${id}`, outcome_id: "1", kind: "game", model_p: 0.5, shown_p: 0.5, hit: null });
  x.db.tables.market_line_snapshots = [line(1, 0), line(3, 1)];
  const rows = () => x.db.tables.market_line_snapshots.map((r) => [r.game_id, r.hit]);
  await getLeagueData(x.slug);
  const stale = await reload(x, true);
  assert.equal(await settleSnapshots(x.id, stale), 0);
  assert.deepEqual(rows(), [[1, null], [3, null]]);

  const good = await reload(x, false);
  assert.equal(await settleSnapshots(x.id, good, undefined, undefined, x.slug), 1);
  // the forced game's line is deleted; game 1's is graded (the fake's upsert adds a row instead of replacing it)
  const after = x.db.tables.market_line_snapshots;
  assert.ok(!after.some((r) => r.game_id === 3));
  assert.ok(after.some((r) => r.game_id === 1 && typeof r.hit === "boolean"));
  // the calibration was just written: the copy read before it is dropped
  x.state.down = true;
  assert.equal(game3((await logged(() => getLeagueData(x.slug))).result!).forced, undefined);
});

test("after a good read the bets settle and the week's prize is paid once", async () => {
  const x = stored({ forcedGames: { "2027": { "2": { kind: "sim", by: "admin", at: "" } } } });
  const calls = settlements(x);
  const prizeWeek = prizeBook(2027, 0);
  x.db.tables.market_positions = [position(x, 2027)];
  x.db.tables.market_wallets = [{ league_id: x.id, season: prizeWeek, user_id: "u", cash: 15_000 }];
  x.db.tables.market_ledger = [];
  await getLeagueData(x.slug);
  const stale = await reload(x, true);
  await logged(() => settleBook(x.id, 2027, stale, marketBook(stale), false, undefined, undefined, NO_ECONOMY_CUT));
  assert.equal((await logged(() => awardPrizes(x.id, stale))).result.written, 0);
  assert.deepEqual([calls.length, x.db.tables.market_ledger.length], [0, 0]);

  const good = await reload(x, false);
  await settleBook(x.id, 2027, good, marketBook(good), false, undefined, undefined, NO_ECONOMY_CUT);
  assert.equal(calls.length, 1);
  assert.deepEqual(await awardPrizes(x.id, good), { written: 1, failed: null });
  assert.deepEqual(await awardPrizes(x.id, good), { written: 0, failed: null });
  assert.equal(x.db.tables.market_ledger.length, 1);
});

test("verifykickoff while the flags can't be read: nothing recorded, nothing voided", async () => {
  const x = stored(FORCED);
  const calls: string[] = [];
  x.db.hooks.rpc = (name) => { calls.push(name); return { data: "ok", error: null }; };
  x.db.tables.market_positions = [position(x, 2027)];
  x.db.tables.market_game_close = [];
  x.db.tables.market_trades = [{ id: 1, league_id: x.id, season: 2027, user_id: "u", market_key: "game-1", outcome_id: "1", side: "yes", kind: "buy", qty: 2, amount: 100, created_at: "2027-09-09T00:00:00Z" }];
  await getLeagueData(x.slug);
  const stale = await reload(x, true);
  for (const gameId of [1, 3]) { // final and not yet played
    const r = (await logged(() => verifyKickoff({ leagueId: x.id, season: 2027, d: stale, book: marketBook(stale), gameId, kickoff: new Date("2027-09-01T00:00:00Z"), tickets: false, by: { kind: "site", id: "a", name: "admin" } }))).result;
    assert.deepEqual(r, { ok: false, error: "Couldn't check this game's status. Try again in a minute." }, `game ${gameId}`);
  }
  assert.deepEqual([calls, x.db.tables.market_game_close], [[], []]);
});

/** The activity tracker on a league a week further on: weeks 1 and 2 are both over. */
function trackedWeeks(settings: Row) {
  const data = smallLeague();
  data.season.week = 2;
  const x = stored(settings, { data });
  const ids = ["activity-tracker-week", "activity-tracker-season", "activity-tracker-cycle"].map((name) => x.discord.add({ name }));
  x.settings().activity = { lock: 2, categoryId: "cat", channelId: ids[0], seasonChannelId: ids[1], cycleChannelId: ids[2], totalsMessageId: "totals", season: 2027, start: "1:0", games: {}, wrapped: [] } satisfies ActivityState;
  const st = () => x.settings().activity as ActivityState;
  return { ...x, st };
}

test("activity: the wrap-up waits for a good read and counts the forced game once; a /set while unread is recounted", async () => {
  const x = trackedWeeks({ forcedGames: { "2027": { ...FORCED.forcedGames["2027"], "1": { kind: "sim", by: "admin", at: "" } } } });
  x.settings().gameChannels = { weeks: { "2027:1:0": { categoryId: "cat", name: "2027 - Week 1", games: { 1: { channelId: x.discord.add({ name: "g1" }), messageId: "m" } } } } };
  const run = async (down: boolean) => { x.state.down = down; return (await logged(() => syncActivity(x.slug))).result; };
  await getLeagueData(x.slug); // the flags are on hand, and still not to be counted on
  assert.match(await run(true), /Couldn't read the league's forced and disconnected games/);
  assert.deepEqual([x.st().wrapped, x.st().games], [[], {}]);

  await run(false);
  await run(false);
  assert.deepEqual(x.st().wrapped, ["1:0", "1:1"]);
  assert.equal(x.st().games["3"].how, "forced");
  assert.equal(x.discord.sent("POST", /messages$/).filter((c) => JSON.stringify(c.body).includes("Week 2: activity wrap-up")).length, 1);
  assert.equal(x.discord.sent("POST", /messages$/).filter((c) => JSON.stringify(c.body).includes("Recounted")).length, 0);

  // /set played replaces game 1's force, and the force comes off game 3, while the flags can't be read
  const d = (await getLeagueData(x.slug))!;
  x.state.down = true;
  const said = (await logged(() => setForce(x.lg(), d, { game: 1, kind: "played", team: null, by: "an admin" }))).result;
  assert.match(said, /this game is recounted at the next sync/);
  delete (x.settings().forcedGames as Record<string, Record<string, unknown>>)["2027"]["3"];
  x.row().settings_rev = Number(x.row().settings_rev) + 1; // as a real settings write does (migration 0011)
  forgetLeagueData(x.slug, { changed: true });
  assert.match((await logged(() => activityAfterForce(x.slug, 3))).result, /this game is recounted at the next sync/);
  assert.deepEqual(x.st().admin?.dirty, ["1", "3"]);
  assert.deepEqual([x.st().games["1"].how, x.st().games["3"].how], ["forced", "forced"]);

  await run(false);
  assert.deepEqual([x.st().games["1"].how, x.st().games["3"].how], ["played", "missed"]);
  assert.equal(x.st().admin?.dirty, undefined);
});

test("/suspendbet: the flags from before it aren't shown again", async () => {
  const x = stored(FORCED);
  await getLeagueData(x.slug);
  x.state.down = true;
  // a week with no game for him, so the command doesn't go on to reload or repost anything
  const i = { type: 2, application_id: "app", token: "t", guild_id: x.guild, data: { name: "suspendbet", options: [{ name: "player", value: "101" }, { name: "week", value: 10 }] }, member: { roles: ["role-admin"], user: { id: "d1", username: "admin" } } } as unknown as Interaction;
  const said = (await logged(() => runCommand(i, "https://example.test"))).result.content!;
  assert.ok(x.settings().suspensions, said);
  const d = (await logged(() => getLeagueData(x.slug))).result!;
  assert.equal(d.overlaysUnread, true);
  assert.equal(game3(d).forced, undefined);
});

test("activity backfill: the flags from before it aren't shown again, and no week is wrapped on them", async () => {
  // a league with a sheet backfill: its results are saved as forces, then everything is read again
  const data = smallLeague();
  data.season.week = 2;
  const x = stored(FORCED, { slug: "eml-math", data });
  const ids = ["activity-tracker-week", "activity-tracker-season", "activity-tracker-cycle"].map((name) => x.discord.add({ name }));
  x.settings().activity = { lock: 2, categoryId: "cat", channelId: ids[0], seasonChannelId: ids[1], cycleChannelId: ids[2], totalsMessageId: "totals", season: 2027, start: "1:1", games: {}, wrapped: [] } satisfies ActivityState;
  await getLeagueData(x.slug);
  x.state.down = true;
  const out = (await logged(() => syncActivity(x.slug))).result;
  assert.match(out, /Couldn't read the league's forced and disconnected games/);
  assert.ok((x.settings().forcedGames as Record<string, Row>)["2027"]["2"], "the backfill was saved");
  assert.deepEqual((x.settings().activity as ActivityState).wrapped, []);
  const d = (await logged(() => getLeagueData(x.slug))).result!;
  assert.equal(d.overlaysUnread, true);
  assert.equal(game3(d).forced, undefined);
});

// ---------- 5. pick trades ----------

test("league row: a failed read is logged, and only the strict read tells it from no such league", async () => {
  const db = fakeSupabase({ leagues: [{ id: "row-1", slug: "rowtest", name: "Row", is_public: true, settings: {}, settings_rev: 1 }] });
  assert.equal(await cachedLeagueRow(db.client as never, "slug", "nobody", { strict: true }), null);
  db.hooks.fail = () => ({ message: "timeout" });
  const soft = await logged(() => cachedLeagueRow(db.client as never, "slug", "rowtest"));
  assert.equal(soft.result, null);
  assert.match(soft.log, /league row read failed \(by slug\): timeout/);
  await logged(() => assert.rejects(cachedLeagueRow(db.client as never, "slug", "rowtest", { strict: true }), /timeout/));
});

test("pick ledger: null when the recorded pick moves can't be read", async () => {
  const x = stored();
  x.state.history = { version: 1, trackedSince: "", events: [] };
  const d = await getLeagueData(x.slug);
  assert.ok(await loadPickLedger(x.slug, d));
  x.db.hooks.fail = (op) => (op.table === "leagues" ? { message: "timeout" } : null);
  const { result, log } = await logged(() => loadPickLedger(x.slug, d));
  assert.equal(result, null);
  assert.match(log, /pick ledger settings.*timeout/);
});

test("pick trades: the Draft and Trade pages and the trade builder say when they couldn't load", async () => {
  process.env.LOCAL_LEAGUE_DATA = LOCAL;
  const x = discordWorld();
  // no transaction log: there is no ledger
  const note = /Couldn(&#x27;|')t load pick trades/;
  const { default: Draft } = await import("../src/app/l/[slug]/draft/page");
  const { default: Trades } = await import("../src/app/l/[slug]/trades/page");
  const draft = async () => renderToStaticMarkup(await Draft({ params: Promise.resolve({ slug: x.slug }), searchParams: Promise.resolve({}) }));
  assert.match(await draft(), note);
  assert.match((await tradeBuilderStart(x.lg())).embeds![0].description!, note);
  // a team picked on both sides: the page doesn't go looking for the visitor's own team (cookies)
  const trades = renderToStaticMarkup(await Trades({ params: Promise.resolve({ slug: x.slug }), searchParams: Promise.resolve({ a: "CAR", b: "LA" }) }));
  assert.match(trades, note);
  // with a log, no note
  const y = discordWorld();
  fs.writeFileSync(path.join(LOCAL, `${y.slug}.history.json`), JSON.stringify({ version: 1, trackedSince: "", events: [] }));
  assert.doesNotMatch((await tradeBuilderStart(y.lg())).embeds![0].description!, note);
});

test("pick trades: the Draft page says so when the league's settings can't be read", async () => {
  const x = stored();
  x.state.history = { version: 1, trackedSince: "", events: [] };
  const { default: Draft } = await import("../src/app/l/[slug]/draft/page");
  const page = async () => renderToStaticMarkup(await Draft({ params: Promise.resolve({ slug: x.slug }), searchParams: Promise.resolve({}) }));
  const note = /Couldn(&#x27;|')t load pick trades/;
  assert.doesNotMatch((await logged(page)).result, note);
  x.db.hooks.fail = (op) => (op.table === "leagues" ? { message: "timeout" } : null);
  assert.match((await logged(page)).result, note);
});

test("the Draft page shows each team's picks and nothing else; ?team= shows one team, and old picks links land there", async () => {
  process.env.LOCAL_LEAGUE_DATA = LOCAL;
  const x = discordWorld();
  fs.writeFileSync(path.join(LOCAL, `${x.slug}.history.json`), JSON.stringify({ version: 1, trackedSince: "", events: [] }));
  const { default: Draft } = await import("../src/app/l/[slug]/draft/page");
  const draft = async (sp: { team?: string; year?: string } = {}) => renderToStaticMarkup(await Draft({ params: Promise.resolve({ slug: x.slug }), searchParams: Promise.resolve(sp) }));
  const d = (await getLeagueData(x.slug))!;
  const rows = (html: string) => html.split("<tbody>")[1].split("</tbody>")[0].split("<tr").length - 1;
  const all = await draft();
  assert.equal(rows(all), d.teams.length);
  assert.match(all, /<th>Team<\/th><th>Picks<\/th>/);
  assert.match(all, /<b>R1<\/b> #\d/);
  assert.match(all, /<p class="muted small">(Projected: |Final order\.)/);
  for (const gone of ["SOS", "Check these", "Record a pick move", "Pick trades", "Why here", "Held by"]) assert.equal(all.includes(gone), false, gone);
  const t = d.teams[1];
  const one = await draft({ team: t.abbr.toLowerCase() });
  assert.equal(rows(one), 1);
  assert.match(one, /All teams/);
  // a later draft has no pick numbers yet
  const later = await draft({ year: String(d.season.year + 2) });
  assert.match(later, new RegExp(`<h2>${d.season.year + 2} Draft</h2>`));
  assert.match(later, /<b>R1<\/b>/);
  assert.doesNotMatch(later, /<b>R1<\/b> #\d/);
  assert.doesNotMatch(later, /Projected|Final order/);
  const { default: Picks } = await import("../src/app/l/[slug]/picks/page");
  for (const [team, to] of [[undefined, `/l/${x.slug}/draft`], ["car", `/l/${x.slug}/draft?team=car`]] as const) {
    await assert.rejects(async () => Picks({ params: Promise.resolve({ slug: x.slug }), searchParams: Promise.resolve({ team }) }),
      (e: { digest?: string }) => String(e.digest).startsWith("NEXT_REDIRECT") && String(e.digest).split(";")[2] === to);
  }
});

test("after a saved order the Draft page and team tab show a later trade, and keep a pick fixed with no trade", async () => {
  const x = stored();
  const d = x.data;
  const [a, b, c] = d.teams, year = d.season.year + 1;
  // saved while every team held its own, but for the admin's fix: the first team's 3rd is the third's
  const verified = { year, by: "u", name: "Commish", at: "2029-04-01T00:00:00Z", owners: { [`3-${a.id}`]: c.id }, skips: {}, fixed: { [`3-${a.id}`]: c.id } };
  (x.row().settings as Row).draft = { verified };
  // synced since the save: the first team got the second's 1st
  const deal = { teams: [a.id, b.id], got: { [a.id]: [{ pick: `${year} 1st round pick (via ${b.abbr})` }], [b.id]: [] } };
  const ev = { id: "later", kind: "trade", at: null, wk: { year: d.season.year, stage: 1, week: 1, title: "Week 2" }, p: 0, name: "", pos: "", age: 0, ovr: 0, dev: 0, deal };
  x.state.history = { version: 1, trackedSince: "", events: [ev] };
  const { default: Draft } = await import("../src/app/l/[slug]/draft/page");
  const html = renderToStaticMarkup(await Draft({ params: Promise.resolve({ slug: x.slug }), searchParams: Promise.resolve({}) }));
  const rowOf = (abbr: string) => html.split("<tr").find((r) => r.includes(`/teams/${abbr.toLowerCase()}?tab=draft`))!;
  assert.match(rowOf(a.abbr), new RegExp(`<b>R1</b> #\\d+ via ${b.abbr}`));
  assert.match(rowOf(c.abbr), new RegExp(`<b>R3</b> #\\d+ via ${a.abbr}`));
  assert.doesNotMatch(rowOf(a.abbr), /<b>R3<\/b> #\d+<\/li>/);
  assert.match(html.replaceAll("<!-- -->", ""), /<p class="muted small">(Projected: |Final order\.)/);
});

test("a team's Draft tab: what it holds by draft, what it got (via) and its own picks now with another team", async () => {
  process.env.LOCAL_LEAGUE_DATA = LOCAL;
  const x = discordWorld({ slug: "team-draft-tab" });
  const d = x.data;
  const [a, b] = d.teams, year = d.season.year + 1;
  // a logged deal: the first team gets the second's 1st, the second gets the first's 2nd
  const deal = { teams: [a.id, b.id], got: { [a.id]: [{ pick: `${year} 1st round pick (via ${b.abbr})` }], [b.id]: [{ pick: `${year} 2nd round pick (via ${a.abbr})` }] } };
  const ev = { id: "deal", kind: "trade", at: null, wk: { year: d.season.year, stage: 1, week: 1, title: "Week 2" }, p: 0, name: "", pos: "", age: 0, ovr: 0, dev: 0, deal };
  fs.writeFileSync(path.join(LOCAL, `${x.slug}.history.json`), JSON.stringify({ version: 1, trackedSince: "", events: [ev] }));
  const { default: TeamPage } = await import("../src/app/l/[slug]/teams/[abbr]/page");
  // the tab itself is async: render by stream, which waits for it
  const { renderToReadableStream } = await import("react-dom/server.edge");
  const stream = await renderToReadableStream(await TeamPage({ params: Promise.resolve({ slug: x.slug, abbr: a.abbr.toLowerCase() }), searchParams: Promise.resolve({ tab: "draft" }) }));
  await stream.allReady;
  const html = (await new Response(stream).text()).replaceAll("<!-- -->", "");
  assert.match(html, /aria-current="page"[^>]*>Draft</);
  const first = html.split(`<h3>${year} draft</h3>`)[1].split("</section>")[0];
  assert.match(first, new RegExp(`<li class="traded"><b>R1</b> #\\d+ via ${b.abbr}</li>`));
  assert.match(first, new RegExp(`Its own picks now with another team.*<b>R2</b> #\\d+ with ${b.abbr}`));
  // the next draft along is there too, without numbers
  const later = html.split(`<h3>${year + 1} draft</h3>`)[1].split("</section>")[0];
  assert.match(later, /<b>R1<\/b><\/li>/);
  assert.doesNotMatch(later, /#\d/);
});

// ---------- 6. the book cache ----------

test("markets: forced and disconnected games change the book's cache key", () => {
  const d = league();
  const with3 = (o: object) => ({ ...d, games: d.games.map((g) => (g.id === 3 ? { ...g, ...o } : g)) });
  const forced = with3({ forced: { kind: "sim" }, simmed: true }), dc = with3({ disconnect: true });
  assert.equal(new Set([d, forced, dc].map(marketBookKey)).size, 3);
  assert.equal(marketBook(d).markets.find((m) => m.key === "game-3")!.forced, undefined);
  assert.equal(marketBook(forced).markets.find((m) => m.key === "game-3")!.forced, true);
});

test("load: an old copy kept through a damaged or failed data-file read is marked unread, so nothing settles or pays on it", async () => {
  const x = stored(FORCED, { slug: "outage-copy" });
  const first = await reload(x, false);
  assert.equal(first.overlaysUnread, undefined);
  const now = Date.now;
  const before = globalThis.fetch;
  Date.now = () => now() + 61_000;
  globalThis.fetch = (async () => new Response("{damaged", { status: 200, headers: { "last-modified": new Date(Date.now()).toUTCString() } })) as typeof fetch;
  try {
    const kept = (await logged(() => getLeagueData(x.slug))).result!;
    assert.ok(kept, "pages still get the old copy");
    assert.equal(kept.overlaysUnread, true);
  } finally {
    Date.now = now;
    globalThis.fetch = before;
  }
});
