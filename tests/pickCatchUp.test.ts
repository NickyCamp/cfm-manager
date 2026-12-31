// Catching up approved proposals' picks (picks.ts planPickCatchUp, worker/tradePicks.ts): every sync looks at all
// approved proposals, not only the trades it just found. Made-up teams and player ids only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPickLedger, pickId, planPickCatchUp, type PickMove, type ProposalPicks } from "../src/lib/league/picks";
import { tradeKey, type TradePicks, type TxEvent } from "../src/lib/league/history";
import type { TradeProposal } from "../src/lib/discord/tradeChannels";
import type { Mutate, SettingsResult } from "../src/lib/leagueSettingsCore";
import { recordTradePicks } from "../worker/tradePicks";
import { standingsLeague } from "./fixtures/standingsLeague";

const d = standingsLeague(5); // season 2028: the next draft is 2029
const [A, B, C] = d.teams.slice(0, 3);
const wk = { year: 2027, stage: 2, week: 3, title: "Offseason" };

const T0 = "2027-11-01T00:00:00.000Z"; // proposals are made
const T1 = "2027-11-10T00:00:00.000Z"; // a sync sees the trade
const T2 = "2027-11-20T00:00:00.000Z"; // a later one

/** A player moving in a synced trade. */
const moved = (p: number, from: number, to: number, at = T1): TxEvent =>
  ({ id: `${at}:trade:${p}`, kind: "trade", at, wk, p, name: "A Player", pos: "WR", age: 25, ovr: 80, dev: 0, from, to });
/** A trades player 1 to B for player 2. */
const swap = (at = T1, one = 1, two = 2) => [moved(one, A.id, B.id, at), moved(two, B.id, A.id, at)];
const keyAt = (at = T1) => tradeKey({ at, from: A.id, to: B.id });

/** An approved proposal: A sends player 1 and its 2029 1st; B sends player 2. */
const prop = (id: string, o: Partial<TradeProposal> & { ka?: string; kb?: string } = {}): TradeProposal => ({
  id, at: T0, decidedAt: "2027-11-02T00:00:00.000Z", a: A.abbr, b: B.abbr, pa: [1], pb: [2], by: "m",
  query: { ka: o.ka ?? "2029-1", kb: o.kb ?? "" }, messageId: null, yes: [], no: [], status: "approved", ...o,
});
const byId = (...ps: TradeProposal[]) => Object.fromEntries(ps.map((p) => [p.id, p]));
const firstOf = (team: { id: number; abbr: string }, r = 1, y = 2029) => `${y} ${["", "1st", "2nd", "3rd", "4th"][r]} round pick (via ${team.abbr})`;

type Settings = { tradeChannels?: unknown; tradePicks?: TradePicks; pickMoves?: PickMove[]; proposalPicks?: ProposalPicks };
/** The worker's step over settings held here (updateSettings' contract: a null mutate writes nothing). */
function league(proposals: Record<string, TradeProposal>, s: Settings = {}) {
  const x = { settings: { tradeChannels: { proposals }, ...s } as Settings, writes: 0, lines: [] as string[] };
  const update = async (mutate: Mutate): Promise<SettingsResult> => {
    const next = mutate(structuredClone(x.settings) as Record<string, unknown>);
    if (!next) return { ok: true, changed: false, settings: x.settings as Record<string, unknown> };
    x.settings = next as Settings;
    x.writes++;
    return { ok: true, changed: true, settings: next };
  };
  const sync = async (events: TxEvent[], pulledAt = "2027-12-01T00:00:00.000Z") => {
    x.lines.length = 0;
    return recordTradePicks({ ...d, pulledAt }, events, (l) => x.lines.push(l), update);
  };
  return Object.assign(x, { sync });
}

test("an approved proposal whose trade synced long ago is recorded on the next sync, once", async () => {
  const x = league(byId(prop("p")));
  assert.ok(await x.sync(swap()));
  assert.deepEqual(x.settings.tradePicks, { [keyAt()]: { [B.id]: [firstOf(A)] } });
  assert.deepEqual(x.settings.proposalPicks, { p: keyAt() });
  assert.equal(x.settings.pickMoves, undefined);
  assert.deepEqual(x.lines, ["- Pick tracker: picks from 1 approved trade recorded (1 backfilled from earlier)."]);

  const before = structuredClone(x.settings);
  assert.equal(await x.sync(swap()), null);
  assert.deepEqual(x.settings, before);
  assert.equal(x.writes, 1);
  assert.deepEqual(x.lines, []);
});

test("a trade this sync found isn't called backfilled", async () => {
  const x = league(byId(prop("p")));
  await x.sync(swap(), T1);
  assert.deepEqual(x.lines, ["- Pick tracker: picks from 1 approved trade recorded."]);
});

test("picks already on the trade (a commissioner's) are never replaced", async () => {
  const set = { [keyAt()]: { [B.id]: ["2030 2nd round pick"] } };
  const x = league(byId(prop("p")), { tradePicks: structuredClone(set) });
  await x.sync(swap());
  assert.deepEqual(x.settings.tradePicks, set);
  assert.deepEqual(x.settings.proposalPicks, { p: keyAt() });
  assert.deepEqual(x.lines, []);
});

test("picks a commissioner removes after they were recorded stay removed", async () => {
  const x = league(byId(prop("p"), prop("only", { pa: [], pb: [], ka: "2029-2", a: C.abbr })));
  await x.sync(swap());
  assert.equal(x.settings.pickMoves!.length, 1);
  x.settings.tradePicks = {};
  x.settings.pickMoves = [];
  assert.equal(await x.sync(swap()), null);
  assert.deepEqual(x.settings.tradePicks, {});
  assert.deepEqual(x.settings.pickMoves, []);
});

test("two trades between the same teams: each proposal gets its own, by its players", async () => {
  const first = prop("first"), second = prop("second", { pa: [3], pb: [4], ka: "2029-2", decidedAt: "2027-11-02T01:00:00.000Z" });
  const x = league(byId(first, second));
  await x.sync([...swap(T1), ...swap(T2, 3, 4)]);
  assert.deepEqual(x.settings.tradePicks, { [keyAt(T1)]: { [B.id]: [firstOf(A)] }, [keyAt(T2)]: { [B.id]: [firstOf(A, 2)] } });
  assert.deepEqual(x.settings.proposalPicks, { first: keyAt(T1), second: keyAt(T2) });
});

test("the same players both times: the newer proposal gets the later trade, the older the earlier", async () => {
  // made and traded, sent back, then proposed again and traded again
  const later = "2027-11-15T00:00:00.000Z";
  const older = prop("older"), newer = prop("newer", { at: later, decidedAt: later, ka: "2029-2" });
  const back = [moved(1, B.id, A.id, "2027-11-12T00:00:00.000Z"), moved(2, A.id, B.id, "2027-11-12T00:00:00.000Z")];
  const x = league(byId(older, newer));
  await x.sync([...swap(T1), ...back, ...swap(T2)]);
  assert.deepEqual(x.settings.tradePicks, { [keyAt(T1)]: { [B.id]: [firstOf(A)] }, [keyAt(T2)]: { [B.id]: [firstOf(A, 2)] } });
});

test("two approvals the same day for the same players, one trade: the last decided one is recorded, once", async () => {
  const first = prop("first", { ka: "", kb: "2029-1" });
  const revised = prop("revised", { ka: "", kb: "2029-1,2029-4", decidedAt: "2027-11-02T03:00:00.000Z" });
  const x = league(byId(first, revised));
  await x.sync(swap());
  assert.deepEqual(x.settings.tradePicks, { [keyAt()]: { [A.id]: [firstOf(B), firstOf(B, 4)] } });
  assert.deepEqual(x.settings.proposalPicks, { revised: keyAt(), first: "unmatched" });
  assert.equal(x.lines.length, 2);
  assert.match(x.lines[1], new RegExp(`approved ${A.abbr} ⇄ ${B.abbr} trade matches only a trade that another approved proposal`));

  await x.sync(swap());
  assert.deepEqual(x.lines, []);
  assert.equal(x.writes, 1);
});

test("two approvals the same day for different players, two trades in the same syncs: both recorded", async () => {
  const one = prop("one", { pb: [], ka: "", kb: "2029-1" });
  const two = prop("two", { pa: [3], pb: [], ka: "", kb: "2029-1,2029-4", decidedAt: "2027-11-02T03:00:00.000Z" });
  const x = league(byId(one, two));
  await x.sync([moved(1, A.id, B.id, T1), moved(3, A.id, B.id, T2)]);
  assert.deepEqual(x.settings.tradePicks, { [keyAt(T1)]: { [A.id]: [firstOf(B)] }, [keyAt(T2)]: { [A.id]: [firstOf(B), firstOf(B, 4)] } });
});

test("a newer approved proposal with no picks owns its trade: an older one's picks aren't added to it", async () => {
  const older = prop("older"), newer = prop("newer", { ka: "", decidedAt: "2027-11-03T00:00:00.000Z" });
  const x = league(byId(older, newer));
  await x.sync(swap());
  assert.equal(x.settings.tradePicks, undefined);
  assert.deepEqual(x.settings.proposalPicks, { newer: keyAt(), older: "unmatched" });
});

test("a trade already recorded for one proposal isn't given to another, even with its picks removed", async () => {
  const x = league(byId(prop("p")));
  await x.sync(swap());
  x.settings.tradePicks = {};
  (x.settings.tradeChannels as { proposals: Record<string, TradeProposal> }).proposals.q = prop("q", { ka: "2029-3" });
  await x.sync(swap());
  assert.deepEqual(x.settings.tradePicks, {});
  assert.equal(x.settings.proposalPicks!.q, "unmatched");
});

test("a trade sent the other way, or seen before the proposal was made, isn't it", async () => {
  const back = [moved(1, B.id, A.id), moved(2, A.id, B.id)];
  for (const events of [back, swap("2027-10-01T00:00:00.000Z")]) {
    const x = league(byId(prop("p")));
    await x.sync(events);
    assert.equal(x.settings.tradePicks, undefined);
    assert.deepEqual(x.settings.proposalPicks, { p: "unmatched" });
  }
  // each side is checked on its own
  for (const [o, e] of [[{ pa: [], pb: [2] }, moved(2, A.id, B.id)], [{ pa: [1], pb: [] }, moved(1, B.id, A.id)]] as const) {
    const x = league(byId(prop("p", { pa: [...o.pa], pb: [...o.pb] })));
    await x.sync([e]);
    assert.equal(x.settings.tradePicks, undefined);
  }
});

test("a trade that isn't in the log yet is said once, then recorded when it shows up", async () => {
  const x = league(byId(prop("p")));
  await x.sync([]);
  assert.equal(x.lines.length, 1);
  assert.match(x.lines[0], /no matching trade in the transaction log after the proposal yet.*record the picks under Admin, Draft/);
  assert.equal(await x.sync([]), null);
  assert.deepEqual(x.lines, []);
  assert.equal(x.writes, 1);
  await x.sync(swap());
  assert.deepEqual(x.settings.proposalPicks, { p: keyAt() });
  assert.ok(x.settings.tradePicks![keyAt()]);
});

test("picks only: recorded as pick moves, unless the approval already did", async () => {
  const p = prop("p", { pa: [], pb: [], ka: "2029-1", kb: "2029-2" });
  const x = league(byId(p));
  await x.sync([]);
  assert.deepEqual(x.settings.pickMoves!.map((m) => [m.y, m.r, m.o, m.from, m.to, m.ref]), [[2029, 1, A.id, A.id, B.id, "p"], [2029, 2, B.id, B.id, A.id, "p"]]);
  assert.equal(x.settings.tradePicks, undefined);
  assert.deepEqual(x.lines, ["- Pick tracker: picks from 1 approved trade recorded (1 backfilled from earlier)."]);
  assert.equal(await x.sync([]), null);

  const already = league(byId(p), { pickMoves: structuredClone(x.settings.pickMoves) });
  await already.sync([]);
  assert.equal(already.settings.pickMoves!.length, 2);
  assert.deepEqual(already.settings.proposalPicks, { p: "moves" });
  assert.deepEqual(already.lines, []);
});

test("rejected and open proposals, and ones with no picks and no trade, are ignored", async () => {
  const x = league(byId(prop("no", { status: "rejected" }), prop("open", { status: "open" }), prop("plain", { ka: "" }), prop("empty", { ka: "", pa: [], pb: [] })));
  assert.equal(await x.sync([]), null);
  await x.sync(swap());
  assert.equal(x.settings.tradePicks, undefined);
  assert.equal(x.settings.pickMoves, undefined);
  // the one with no picks only takes note of its trade
  assert.deepEqual(x.settings.proposalPicks, { plain: keyAt() });
  assert.deepEqual(x.lines, []);
});

test("a pick that can't be read any more records none of the trade", async () => {
  for (const p of [prop("p", { ka: "2029-1,2029-2-a-GONE" }), prop("p", { ka: "2029-1,2029-2-a-GONE", pa: [], pb: [] })]) {
    const x = league(byId(p));
    await x.sync(swap());
    assert.equal(x.settings.tradePicks, undefined);
    assert.equal(x.settings.pickMoves, undefined);
    assert.equal(x.lines.length, 1);
    assert.match(x.lines[0], /picks that can't be read/);
  }
});

test("a malformed proposal doesn't stop the others", () => {
  const broken = { id: "x", status: "approved", a: A.abbr, b: B.abbr } as unknown as TradeProposal;
  const plan = planPickCatchUp(byId(broken, prop("p")), d.teams, swap());
  assert.equal(plan.recorded.length, 1);
});

test("a save that fails or throws never fails the sync", async () => {
  const lines: string[] = [];
  const log = (l: string) => { lines.push(l); };
  assert.equal(await recordTradePicks(d, [], log, async () => ({ ok: false, changed: false, settings: null, error: "write failed" })), null);
  assert.equal(await recordTradePicks(d, [], log, async () => { throw new Error("boom"); }), null);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /couldn't be saved; the next sync tries again/);
  assert.match(lines[1], /Pick tracker update failed/);
});

test("picks for a draft already held are kept as history: no notes, nothing about the next draft moves", async () => {
  const rookies = d.teams.map((t, i) => ({ ...d.players[0], id: 9000 + i, team: t.id, yearsPro: 0, gone: false, draft: { year: 2028, round: 1, pick: i + 1 } }));
  const drafted = { ...d, players: [...d.players, ...rookies] };
  const plan = planPickCatchUp(byId(prop("p", { ka: "2028-1", kb: "2028-3" }), prop("only", { pa: [], pb: [], a: C.abbr, ka: "2028-2" })), d.teams, swap());
  assert.equal(plan.recorded.length, 2);
  const l = buildPickLedger({ d: drafted, events: swap(), tradePicks: plan.tradePicks, moves: plan.pickMoves });
  assert.deepEqual(l.notes, []);
  assert.equal(l.picks.get(pickId(2028, 1, A.id))!.owner, B.id);
  assert.deepEqual([...l.picks.values()].filter((q) => q.y >= 2029 && q.owner !== q.o), []);
});
