// What a bet is checked against: when a read or a write behind a check fails, the bet is refused and said to be, never let
// through on a default. A small fake database and fakes for the rest; no network, no real Supabase client; every id is made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { betChecks, executeTrade, type BetDeps, type TradeArgs } from "../src/lib/marketTrade";
import { primeMarketBook } from "../src/lib/league/markets";
import type { MarketBook } from "../src/lib/league/marketTypes";
import type { LeagueData } from "../src/lib/league/types";
import { logged } from "./fakeLeagues";

delete process.env.UNBELIEVABOAT_TOKEN;

const outcome = (id: string, player?: number) => ({ id, label: id, p: 0.5, state: "open", ...(player ? { player } : {}) });
const market = (key: string, outcomes: ReturnType<typeof outcome>[]) => ({ key, title: key, kind: "exclusive", gameId: 5, outcomes });

// next week's game, so EA isn't asked whether it has been played
const DATA = {
  builtAt: "made-up", season: { year: 2027, stage: 1, week: 2 }, teams: [], weeks: [],
  players: [{ id: 77, first: "Alex", last: "Example" }], games: [{ id: 5, stage: 1, week: 3, home: 1, away: 2 }],
} as unknown as LeagueData;
const BOOK = { markets: [market("game-5", [outcome("1"), outcome("2")]), market("props-5-pass", [outcome("77:pass:250", 77)])] } as unknown as MarketBook;
primeMarketBook(DATA, BOOK);
// the same league when its forced and disconnected games couldn't be read
const UNREAD = { ...DATA, overlaysUnread: true } as LeagueData;
primeMarketBook(UNREAD, BOOK);

type Fail = "suspensions" | "betCaps" | "market_game_close" | "market_trades" | "marketWeek" | "prizeWeekStart" | "league";

function world(o: { prize?: boolean; close?: string; suspended?: boolean; unread?: boolean } = {}) {
  const down = new Set<Fail>();
  const placed: Parameters<BetDeps["place"]>[0][] = [];
  let settings: Record<string, unknown> = {};
  const from = (table: string) => {
    let cols = "";
    const run = (one: boolean) => {
      const what = (table === "leagues" ? cols.split(":")[0] : table) as Fail;
      if (down.has(what)) return { data: null, error: { message: "timeout" } };
      if (table === "market_game_close") return { data: o.close ? [{ id: 1, game_id: 5, close_at: o.close, set_by_kind: "site", set_by_name: "A", created_at: o.close }] : [], error: null };
      if (table === "market_trades") return { data: [], error: null };
      const row = { betCaps: { perUserWeek: 1000 }, suspensions: o.suspended ? { 2027: { 3: { 77: { by: "A" } } } } : null };
      return { data: one ? row : [row], error: null };
    };
    const q = {
      select: (c: string) => { cols = c; return q; },
      eq: () => q, in: () => q, gte: () => q, order: () => q, limit: () => q, range: () => q,
      maybeSingle: async () => run(true),
      then: (done: (x: ReturnType<typeof run>) => unknown, no?: (e: unknown) => unknown) => Promise.resolve(run(false)).then(done, no),
    };
    return q;
  };
  const checks = betChecks(() => ({ from }) as never, async (_l, mutate) => {
    const next = mutate(structuredClone(settings));
    // a write that fails: nothing is saved, and the settings come back as they were
    if (next && (down.has("marketWeek") && next.marketWeek || down.has("prizeWeekStart") && next.prizeWeekStart)) return { ok: false, changed: false, settings, error: "timeout" };
    if (next) settings = next;
    return { ok: true, changed: Boolean(next), settings };
  });
  const deps: BetDeps = {
    ...checks,
    shared: async () => true,
    canBet: async () => ({ ok: true, floater: false }),
    data: async () => (o.unread ? UNREAD : DATA),
    league: async () => (down.has("league") ? null : { id: "league-a", slug: "test", name: "Test", is_public: true, settings: o.prize ? { tickets: { mode: "prize" } } : {} }),
    liveForBet: async () => null,
    live: async () => null,
    teams: async () => [],
    stakes: async () => ({ game: 0, props: new Map() }),
    place: async (args) => { placed.push(args); return { ok: true, qty: 2, amount: 100, before: 0.5, after: 0.51, cashout: false }; },
    later: () => {},
  };
  const trade = (over: Partial<TradeArgs> = {}) => logged(() => executeTrade({ slug: "test", leagueId: "league-a", userId: "user-a", market: "game-5", outcome: "1", side: "yes", kind: "buy", amount: o.prize ? 100 : 25, ...over }, deps));
  return { down, placed, trade };
}

const PROP = { market: "props-5-pass", outcome: "77:pass:250" };

test("with everything readable a bet goes in, under the league's caps", async () => {
  const w = world();
  assert.equal((await w.trade()).result.ok, true);
  assert.equal((await w.trade(PROP)).result.ok, true);
  assert.equal(w.placed[0].weekCap!.cap, 1000);
  const b = world({ prize: true });
  assert.equal((await b.trade()).result.ok, true);
  assert.equal(b.placed[0].startCash, 10_000);
});

test("a suspension and a passed kickoff are still refused as what they are", async () => {
  const s = (await world({ suspended: true }).trade(PROP)).result;
  assert.match(s.ok ? "" : s.error, /suspended this week/);
  const c = (await world({ close: "2026-01-01T00:00:00.000Z" }).trade()).result;
  assert.match(c.ok ? "" : c.error, /closed at kickoff/);
});

const CASES: { fail: Fail; says: RegExp; trade?: Partial<TradeArgs>; prize?: boolean }[] = [
  { fail: "suspensions", says: /whether he's suspended/, trade: PROP },
  { fail: "market_game_close", says: /when betting on this game closes/ },
  { fail: "market_game_close", says: /when betting on this game closes/, trade: { kind: "sell", qty: 1 } },
  { fail: "league", says: /the league's settings/ },
  { fail: "betCaps", says: /the league's bet limits/ },
  { fail: "marketWeek", says: /what you've bet this week/ },
  { fail: "market_trades", says: /what you've bet this week/ },
  { fail: "prizeWeekStart", says: /your weekly balance/, prize: true },
];

test("a failed read or write behind a check refuses the bet, says to try again, and is logged", async () => {
  for (const c of CASES) {
    const w = world({ prize: c.prize });
    w.down.add(c.fail);
    const { result, log } = await w.trade(c.trade);
    const label = `${c.fail} ${c.trade?.kind ?? "buy"}`;
    assert.ok(!result.ok, label);
    assert.equal(result.status, 503, label);
    assert.match(result.error, c.says, label);
    assert.match(result.error, /nothing was traded\. Try again in a minute\./, label);
    assert.equal(w.placed.length, 0, label);
    assert.match(log, /trade refused, couldn't check .* league-a/, label);
  }
});

test("while the forced and disconnected games can't be read, nothing is bought or sold", async () => {
  const w = world({ unread: true });
  for (const over of [{}, PROP, { kind: "sell" as const, qty: 1 }]) {
    assert.deepEqual((await w.trade(over)).result, { ok: false, status: 503, error: "Couldn't check this game's status. Try again in a minute." });
  }
  assert.equal(w.placed.length, 0);
});
