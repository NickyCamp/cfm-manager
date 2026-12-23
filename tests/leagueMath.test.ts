// League cap math and league data reads: dead money for cuts, amnesties and trades, an extension's bonus years, what
// happens when the /set flags or the pick moves can't be read, and the book cache key. Fakes only (no network, no real
// Supabase client); every id and name is made up.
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
import { settleBook } from "../src/lib/marketStore";
import { awardPrizes } from "../src/lib/prizes";
import { settleSnapshots } from "../src/lib/marketLines";
import { activityChannelsCmd, type ActivityState } from "../src/lib/discord/activity";
import { tradeBuilderStart } from "../src/lib/discord/tradeBuilder";
import { sources } from "../src/lib/discord/pictures";
import { standInSupabaseAdmin } from "../src/lib/supabase/server";
import type { LeagueData, Player } from "../src/lib/league/types";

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

test("trade data: an extension's bonus runs from its first new year (L=5, k=1, 20M is 5M a season)", () => {
  // read from the penalty alone (20M still uncharged a season in), and from the league's log of the extension
  for (const d of [league(), league({}, { extension: { k: 1 } })]) {
    const p = built(d);
    assert.deepEqual(p.bonus, [5 * M, 5 * M, 5 * M, 5 * M, 0]);
    assert.equal(p.ub, 20 * M);
    assert.deepEqual(deadSplit(p), [5 * M, 15 * M]);
    assert.deepEqual(buildAmnestyData(d).players.find((x) => x.id === 101)!.bonus, p.bonus);
  }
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
function stored(settings: Row = {}) {
  const w = discordWorld({ settings });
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

test("overlays: a later failure reuses the last flags read, unless the settings were just changed", async () => {
  const x = stored(FORCED);
  await getLeagueData(x.slug);
  x.state.down = true;
  forgetLeagueData(x.slug);
  const kept = (await logged(() => getLeagueData(x.slug))).result!;
  assert.equal(kept.overlaysUnread, undefined);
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

// ---------- 6. the book cache ----------

test("markets: forced and disconnected games change the book's cache key", () => {
  const d = league();
  const with3 = (o: object) => ({ ...d, games: d.games.map((g) => (g.id === 3 ? { ...g, ...o } : g)) });
  const forced = with3({ forced: { kind: "sim" }, simmed: true }), dc = with3({ disconnect: true });
  assert.equal(new Set([d, forced, dc].map(marketBookKey)).size, 3);
  assert.equal(marketBook(d).markets.find((m) => m.key === "game-3")!.forced, undefined);
  assert.equal(marketBook(forced).markets.find((m) => m.key === "game-3")!.forced, true);
});
