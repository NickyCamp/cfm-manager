// Madden zeroes a player's bonus when it trades him. Such a move is a trade, not a cut and a signing, and the ones the
// log already took for that are repaired on the next sync. No real storage, EA or Discord.
import { test } from "node:test";
import assert from "node:assert/strict";
import { gunzipSync, gzipSync } from "node:zlib";
import type { WorkerStorage } from "../worker/files";
import { buildAndSave } from "../worker/save";
import { postTransactionChannels, type TxDeps, type TxLeague } from "../worker/backlog";
import { tradeTransactionPosts } from "../src/lib/discord/tradeTransactions";
import { transactionPosts } from "../src/lib/discord/txPosts";
import { diffLeague, repairBonusResetTrades, tradeKey, type C, type LeagueHistory, type TxEvent } from "../src/lib/league/history";
import type { LeagueData, Player } from "../src/lib/league/types";

delete process.env.DISCORD_BOT_TOKEN; // nothing here may look Discord's emojis up

const BEFORE = "2027-01-01T00:00:00.000Z", AT = "2027-01-02T00:00:00.000Z", LATER = "2027-01-03T00:00:00.000Z";
const M = 1_000_000;

/** A deal: length, years left, total salary, total bonus. */
type Deal = [number, number, number, number];
/** A player on `team` with `deal`. */
type Spot = { id: number; team: number; deal: Deal };

function league(at: string, spots: Spot[], season = 2027): LeagueData {
  return {
    pulledAt: at,
    season: { year: season, capYear: season, stage: 1, week: 3, title: "Week 4" },
    players: spots.map((s) => ({
      id: s.id, team: s.team, first: "Player", last: `N${s.id}`, pos: "WR", age: 25, ovr: 80, dev: 0, yearsPro: 3,
      weight: 200, height: 72, ps: false, gone: false,
      contract: { length: s.deal[0], yearsLeft: s.deal[1], salary: s.deal[2], bonus: s.deal[3], capHit: s.deal[2] / s.deal[0], releasePenalty: 0, releaseSavings: 0 },
    }) as unknown as Player),
  } as unknown as LeagueData;
}

/** Player `id` goes from team `from` to `to`, his deal going from `was` to `now`. */
type Move = { id: number; from: number; to: number; was: Deal; now: Deal };
const sides = (moves: Move[], season = 2027) => [
  league(BEFORE, moves.map((m) => ({ id: m.id, team: m.from, deal: m.was }))),
  league(AT, moves.map((m) => ({ id: m.id, team: m.to, deal: m.now })), season),
] as const;
const diff = (moves: Move[], season = 2027) => diffLeague(...sides(moves, season), AT);
const kinds = (events: TxEvent[]) => events.map((e) => `${e.kind}:${e.p}`).sort();

/** A traded player: the same deal with the bonus gone. */
const reset = (id: number, from: number, to: number, deal: Deal = [4, 4, 4 * M, M]): Move => ({ id, from, to, was: deal, now: [deal[0], deal[1], deal[2], 0] });
/** Two players each way, fresh deals and deals in their last year. */
const SWAP = [reset(1, 1, 2, [5, 1, 5 * M, 50 * M]), reset(2, 1, 2, [4, 1, 4 * M, 2 * M]), reset(3, 2, 1), reset(4, 2, 1, [4, 4, 4 * M, 200_000])];

/** The pair of events the log wrote for a move before 2026-12-31. */
function cutAndSigned(moves: Move[], { at = AT, season = 2027, tick = 0 } = {}): TxEvent[] {
  return moves.flatMap((m) => {
    const c = (d: Deal): C => [d[0], d[1], d[2], d[3], d[2] / d[0]];
    const base = { at, wk: { year: season, stage: 1, week: 3, title: "Week 4" }, p: m.id, name: `Player N${m.id}`, pos: "WR", age: 25, ovr: 80, dev: 0 };
    return [
      { id: `${at}:released:${m.id}`, kind: "released" as const, ...base, from: m.from, to: 0, before: c(m.was) },
      { id: `${at}:signed:${m.id}`, kind: "signed" as const, ...base, from: 0, to: m.to, before: c(m.was), after: c(m.now), caps: [season - tick, season] as [number, number] },
    ];
  });
}
const log = (events: TxEvent[]): LeagueHistory => ({ version: 1, trackedSince: BEFORE, events });
const repair = (events: TxEvent[]) => repairBonusResetTrades(log(events));
const untouched = (events: TxEvent[]) => {
  const r = repair(events);
  assert.equal(r.repaired, 0);
  assert.deepEqual(r.hist.events, events);
};

// ---------- the rule ----------

test("bonus reset both ways between two teams: trades, not cuts and signings", () => {
  const events = diff(SWAP);
  assert.deepEqual(kinds(events), ["trade:1", "trade:2", "trade:3", "trade:4"]);
  assert.equal(new Set(events.map(tradeKey)).size, 1);
});

test("a one-way move on a fresh deal with the bonus zeroed is a trade without an approved proposal", () => {
  assert.deepEqual(kinds(diff([reset(1, 1, 2)])), ["trade:1"]);
});

test("another player on an untouched deal moving with a bonus reset one is part of the trade", () => {
  const same: Deal = [1, 1, M, 0];
  assert.deepEqual(kinds(diff([reset(1, 1, 2), { id: 2, from: 1, to: 2, was: same, now: same }])), ["trade:1", "trade:2"]);
});

test("a different deal on a team-to-team move stays cut and signed, bonus or not", () => {
  const was: Deal = [4, 2, 4 * M, M];
  for (const now of [[4, 2, 5 * M, 0], [3, 2, 4 * M, 0], [4, 4, 4 * M, 0], [4, 1, 4 * M, 0], [4, 2, 4 * M, M / 2], [4, 2, 4 * M, 2 * M]] as Deal[]) {
    assert.deepEqual(kinds(diff([{ id: 1, from: 1, to: 2, was, now }])), ["released:1", "signed:1"], JSON.stringify(now));
  }
  // and doesn't become one because it moved the other way from a real trade
  const mixed = diff([reset(1, 1, 2), { id: 2, from: 2, to: 1, was, now: [1, 1, M, 0] }]);
  assert.deepEqual(kinds(mixed), ["released:2", "signed:2", "trade:1"]);
});

test("an untouched fresh deal with no bonus to zero still reads as cut and signed one way", () => {
  const same: Deal = [1, 1, M, 0];
  assert.deepEqual(kinds(diff([{ id: 1, from: 1, to: 2, was: same, now: same }])), ["released:1", "signed:1"]);
});

test("across the season rollover the years left tick down by one in a trade", () => {
  const was: Deal = [4, 3, 4 * M, M];
  // the other players, whose ticked contracts show the rollover happened
  const stay = [10, 11].map((id) => ({ id, from: 3, to: 3, was: [3, 3, M, 0] as Deal, now: [3, 2, M, 0] as Deal }));
  const traded = diff([...stay, { id: 1, from: 1, to: 2, was, now: [4, 2, 4 * M, 0] }], 2028);
  assert.deepEqual(kinds(traded), ["trade:1"]);
});

test("cut, then signed by another team weeks later, stays that way: in the diffs and after the repair", () => {
  const deal: Deal = [4, 4, 4 * M, M];
  const cut = diffLeague(league(BEFORE, [{ id: 1, team: 1, deal }]), league(AT, [{ id: 1, team: 0, deal }]), AT);
  const signed = diffLeague(league(AT, [{ id: 1, team: 0, deal }]), league(LATER, [{ id: 1, team: 2, deal: [4, 4, 4 * M, 0] }]), LATER);
  assert.deepEqual(kinds([...cut, ...signed]), ["released:1", "signed:1"]);
  untouched([...cut, ...signed]);
  // the same, had the signing carried both deals
  const [a] = cutAndSigned([reset(1, 1, 2)]), [, b] = cutAndSigned([reset(1, 1, 2)], { at: LATER });
  untouched([a, b]);
});

// ---------- the repair ----------

test("the repair turns logged pairs into exactly the trade events a sync writes now, once", () => {
  const rating: TxEvent = { ...cutAndSigned(SWAP)[0], id: `${AT}:rating:9`, kind: "rating", p: 9, change: [70, 71] };
  const r = repair([rating, ...cutAndSigned(SWAP)]);
  assert.equal(r.repaired, 4);
  assert.deepEqual(r.hist.events, [rating, ...diff(SWAP)]);
  assert.equal(JSON.stringify(r.hist.events.slice(1)), JSON.stringify(diff(SWAP)), "the same fields in the same order");
  const again = repairBonusResetTrades(r.hist);
  assert.equal(again.repaired, 0);
  assert.equal(again.hist, r.hist);
});

test("the repair allows for the season rollover", () => {
  const moved: Move = { id: 1, from: 1, to: 2, was: [4, 3, 4 * M, M], now: [4, 2, 4 * M, 0] };
  assert.equal(repair(cutAndSigned([moved], { season: 2028, tick: 1 })).repaired, 1);
  untouched(cutAndSigned([moved]));
});

test("the repair takes the others that moved between those teams on an untouched deal, and only those", () => {
  const same: Deal = [1, 1, M, 0];
  const r = repair(cutAndSigned([
    reset(1, 1, 2),
    { id: 2, from: 2, to: 1, was: same, now: same },
    { id: 3, from: 1, to: 2, was: same, now: [1, 1, 2 * M, 0] }, // a different deal
    { id: 4, from: 3, to: 2, was: same, now: same }, // another pair of teams
    { id: 5, from: 1, to: 2, was: [1, 1, M, M / 2], now: [1, 1, M, M / 4] }, // bonus changed, not gone
  ]));
  assert.equal(r.repaired, 2);
  assert.deepEqual(kinds(r.hist.events), ["released:3", "released:4", "released:5", "signed:3", "signed:4", "signed:5", "trade:1", "trade:2"]);
});

test("the repair leaves everything that isn't a bonus reset pair from one sync", () => {
  const was: Deal = [4, 2, 4 * M, M];
  const move = (now: Deal, over: Partial<Move> = {}) => cutAndSigned([{ id: 1, from: 1, to: 2, was, now, ...over }]);
  untouched(move([4, 2, 5 * M, 0])); // salary
  untouched(move([3, 2, 4 * M, 0])); // length
  untouched(move([4, 4, 4 * M, 0])); // years left
  untouched(move([4, 2, 4 * M, M / 2])); // bonus lowered, not gone
  untouched(move(was)); // nothing zeroed
  untouched(cutAndSigned([{ id: 1, from: 1, to: 2, was: [1, 1, M, 0], now: [1, 1, M, 0] }])); // never had a bonus
  untouched(move([4, 2, 4 * M, 0], { to: 1 })); // back to the team that cut him
  const [cut, signed] = move([4, 2, 4 * M, 0]);
  untouched([{ ...cut, p: 7, id: `${AT}:released:7` }, signed]); // two different players
  untouched([cut]);
  untouched([signed]);
  untouched([{ ...cut, p: 0 }, { ...signed, p: 0 }]); // a player the import couldn't name
  untouched([{ ...cut, at: null }, { ...signed, at: null }]); // no sync time
  untouched([{ ...cut, src: "ncl-site" }, signed]); // imported moves
  untouched([cut, { ...signed, src: "ncl-site" }]);
  untouched([cut, { ...signed, from: 3 }]); // off a practice squad
});

// ---------- in the sync ----------

type Roster = { team?: number; deal?: Deal };
/** A raw pull of 32 teams, team ids shifted by `shift`; `moved` overrides where a player is and on what deal. */
function pull(at: string, moved: Record<number, Roster> = {}, shift = 0) {
  const ids = Array.from({ length: 32 }, (_, i) => i + 1);
  const player = (rosterId: number, teamId: number) => {
    const d = moved[rosterId]?.deal ?? [4, 4, 4 * M, M];
    return {
      rosterId, teamId: teamId && teamId + shift, isFreeAgent: teamId === 0, firstName: "Player", lastName: `N${rosterId}`, position: "WR", yearsPro: 3,
      playerBestOvr: 70, contractLength: d[0], contractYearsLeft: d[1], contractSalary: d[2], contractBonus: d[3],
    };
  };
  const all = ids.flatMap((t) => Array.from({ length: 10 }, (_, n) => t * 100 + n)).map((id) => ({ id, team: moved[id]?.team ?? Math.floor(id / 100) }));
  const files: Record<string, unknown> = {
    "meta.json": { pulledAt: at, seasonInfo: { calendarYear: 2027, seasonWeekType: 1, seasonWeek: 3 }, weeks: [] },
    "league-hub.json": {},
    "teams.json": { leagueTeamInfoList: ids.map((n) => ({ teamId: n + shift, abbrName: `T${n}`, displayName: `Team ${n}` })) },
    "standings.json": { teamStandingInfoList: [] },
    "rosters/freeagents.json": { rosterInfoList: Array.from({ length: 40 }, (_, n) => player(9000 + n, 0)) },
  };
  for (const t of ids) files[`rosters/${t + shift}.json`] = { rosterInfoList: all.filter((p) => p.team === t).map((p) => player(p.id, t)) };
  return files;
}

function fakeStorage() {
  const files = new Map<string, Buffer>();
  const storage: WorkerStorage = {
    from: (bucket) => ({
      download: async (path) => {
        const buf = files.get(`${bucket}/${path}`);
        return buf ? { data: new Blob([new Uint8Array(buf)]), error: null } : { data: null, error: { message: "Object not found", status: 400, statusCode: "404" } };
      },
      upload: async (path, body) => { files.set(`${bucket}/${path}`, body); return { error: null }; },
    }),
  };
  const HIST = "league-data/tl/history.json.gz";
  const history = () => JSON.parse(gunzipSync(files.get(HIST)!).toString("utf8")) as LeagueHistory;
  const add = (events: TxEvent[]) => { const h = history(); files.set(HIST, gzipSync(Buffer.from(JSON.stringify({ ...h, events: [...h.events, ...events] })))); };
  return { storage, history, add };
}

async function save(f: ReturnType<typeof fakeStorage>, raw: Record<string, unknown>) {
  const logs: string[] = [];
  const built = await buildAndSave("tl", raw, { storage: f.storage, log: (s) => logs.push(s) });
  assert.ok(built, logs.join("\n"));
  return { built: built!, logs: logs.join("\n") };
}

/** Players 100 and 200 swapped with the bonus zeroed, as the old code logged it. */
const SWAPPED = { 100: { team: 2, deal: [4, 4, 4 * M, 0] as Deal }, 200: { team: 1, deal: [4, 4, 4 * M, 0] as Deal } };
const OLD = [reset(100, 1, 2), reset(200, 2, 1)];

/** A league whose saved data has the swap and whose saved log has it as two cuts and signings. */
async function logged() {
  const f = fakeStorage();
  await save(f, pull(AT, SWAPPED));
  f.add(cutAndSigned(OLD));
  return f;
}

test("the next sync repairs the saved log, says so, and posts nothing about the repaired trade", async () => {
  const f = await logged();
  const r = await save(f, pull(LATER, SWAPPED));
  assert.deepEqual(kinds(f.history().events), ["trade:100", "trade:200"]);
  assert.deepEqual(r.built.history, f.history());
  assert.match(r.logs, /2 player moves logged as cut and signed now read as traded/);

  const { prev, data } = r.built;
  const trade = { categoryId: "cat", channelId: "c-trade", proposals: {} };
  assert.deepEqual(tradeTransactionPosts(prev, data, trade, "g", "https://x.test", "tl"), []);
  const opts = { appUrl: "https://x.test", slug: "tl", leagueName: "Test League", trade, guildId: "g" };
  assert.equal(transactionPosts(prev, data, opts).trades, undefined);
  const posts: string[] = [];
  const lg: TxLeague = { slug: "tl", name: "Test League", settings: { txChannels: { channels: { trades: "c-trades", cuts: "c-cuts", signings: "c-signings" }, historyPostedAt: AT } as never } };
  const deps: TxDeps = { storage: f.storage, appUrl: "https://x.test", post: async (channel) => { posts.push(channel); return null; }, update: async () => { throw new Error("nothing to claim"); } };
  await postTransactionChannels(lg, prev, data, () => {}, deps);
  assert.deepEqual(posts, []);

  // and the sync after that has nothing left to repair
  const again = await save(f, pull("2027-01-04T00:00:00.000Z", SWAPPED));
  assert.doesNotMatch(again.logs, /now read/);
  assert.deepEqual(kinds(f.history().events), ["trade:100", "trade:200"]);
});

test("after EA renumbers the teams, the repaired trade is on the new ids", async () => {
  const f = await logged();
  await save(f, pull(LATER, SWAPPED, 1000));
  const events = f.history().events;
  assert.deepEqual(kinds(events), ["trade:100", "trade:200"]);
  assert.deepEqual(events.map((e) => [e.p, e.from, e.to]), [[100, 1001, 1002], [200, 1002, 1001]]);
  assert.equal(tradeKey(events[0]), `${AT}:1001-1002`);
});

test("a swap logged the old way by a sync whose data didn't save is listed once", async () => {
  const f = fakeStorage();
  await save(f, pull(BEFORE));
  f.add(cutAndSigned(OLD)); // the log saved, the data didn't
  await save(f, pull(LATER, SWAPPED));
  const events = f.history().events;
  assert.deepEqual(kinds(events), ["trade:100", "trade:200"]);
  assert.ok(events.every((e) => e.at === LATER));
});
