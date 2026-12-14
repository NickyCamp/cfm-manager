import { test } from "node:test";
import assert from "node:assert/strict";
import { contractLayout, projectContract, type ContractLike } from "../src/lib/league/cap";
import { projectPlayer } from "../src/lib/league/projection";
import { projectFromScreen } from "../src/lib/league/screenLine";
import { attachScreenFile, attachScreens, type ScreenFile } from "../src/lib/league/screens";
import { attachExtensions, extensionInfo, isRestructure, type LeagueHistory, type TxEvent } from "../src/lib/league/history";
import type { Contract, LeagueData, Player } from "../src/lib/league/types";

const M = 1_000_000;
const near = (a: number, b: number, tol = 0.03 * M) => Math.abs(a - b) <= tol;

// Tyler Smith's deal before his 2028 restructure: the straight line put $133M
// of cap hits into 2029-30 on a contract with $39.7M of total salary.
test("later salary never exceeds what the contract has left", () => {
  const c = { length: 6, yearsLeft: 3, salary: 39_700_000, bonus: 53_200_000, capHit: 29_800_000 };
  const hits = projectContract(c, 2028);
  const bonus = c.bonus / 5;
  const salary = hits[2028] - bonus + (hits[2029] - bonus) + hits[2030];
  assert.ok(salary <= c.salary + 1, `${salary}`);
  assert.ok(Math.abs(hits[2029] - 20_910_000) < 10_000);
  assert.ok(Math.abs(hits[2030] - 10_270_000) < 10_000);
});

// ---- fixtures ----
const contract = (length: number, yearsLeft: number, salary: number, bonus: number, capHit: number, releasePenalty = 0): Contract =>
  ({ length, yearsLeft, salary, bonus, capHit, releasePenalty, releaseSavings: 0 });

let nextId = 1;
const player = (first: string, last: string, c: Contract, extra: Partial<Player> = {}): Player => ({
  id: nextId++, team: 1, first, last, pos: "WR", age: 25, ovr: 80, dev: 0, jersey: 1, yearsPro: 4, college: "", height: 72, weight: 200,
  draft: { round: 1, pick: 1, year: 2022 }, ps: false, ir: false, injury: 0, contract: c, abilities: [], ...extra,
});
const league = (players: Player[]) => ({ season: { year: 2027, capYear: 2028, stage: 1, week: 1, title: "", secsSinceAdvance: null }, players, teams: [] }) as unknown as LeagueData;

// One NCL-style recording (2027 season): rows are [name, length, years left, salary, bonus, hits...] in $10K.
const SCREEN: ScreenFile = {
  year: 2027, unit: 10_000,
  rows: [
    ["George Pickens", 5, 5, 10319, 4203, [4440, 1720, 2250, 2790, 3330]],
    ["D.Witherspoon", 9, 9, 6000, 4000, [500, 800, 900, 1000, 1100]],       // runs past 2031
    ["DeVonta Smith", 5, 5, 4952, 3657, [126, 139, 1920, 2780, 3640]],
  ],
};

// George Pickens, NCL 2028: restructured $5.26M of salary into bonus after the screens were read.
const pickensBefore = contract(5, 4, 103_190_000, 42_030_000, 17_160_000, 42_030_000);
const pickensNow = contract(5, 4, 97_930_000, 47_270_000, 13_210_000, 48_670_000);
const pickens = (extra: Partial<Player> = {}) => player("George", "Pickens", pickensNow, { restructure: { before: pickensBefore, fromYear: 2028, year: 2028 }, ...extra });

test("recorded screen with a restructure on top: Pickens", () => {
  const p = pickens();
  attachScreenFile(league([p]), SCREEN);
  assert.equal(p.screen?.on, "before");
  const pr = projectPlayer(p, 2028);
  assert.equal(pr.source, "restructured");
  assert.equal(pr.estimated, false);
  // recorded 17.2 / 22.5 / 27.9 / 33.3 plus the 5.26M spread over four seasons (1.315M each from 2029)
  assert.ok(near(pr.hits[2028], 13.21 * M), `${pr.hits[2028]}`);
  assert.ok(near(pr.hits[2029], 23.8 * M, 0.05 * M), `${pr.hits[2029]}`);
  assert.ok(near(pr.hits[2030], 29.2 * M, 0.05 * M), `${pr.hits[2030]}`);
  assert.ok(near(pr.hits[2031], 34.6 * M, 0.05 * M), `${pr.hits[2031]}`);
});

test("recorded screen on an unchanged deal is the madden source", () => {
  const p = player("George", "Pickens", pickensBefore);
  attachScreenFile(league([p]), SCREEN);
  const pr = projectPlayer(p, 2028);
  assert.equal(pr.source, "madden");
  assert.equal(pr.estimated, false);
  assert.ok(near(pr.hits[2029], 22.5 * M) && near(pr.hits[2031], 33.3 * M));
});

test("Pickens by formula alone: extension laid out from the penalty, within the contract total", () => {
  const c: ContractLike = { ...pickensBefore, releasePenalty: pickensBefore.bonus };
  const lay = contractLayout(c, 2028);
  assert.equal(lay.k, 1);                       // bonus all uncharged one season in: the first new year
  const hits = projectContract(c, 2028);
  assert.equal(hits[2028], c.capHit);
  // the recorded 22.5 / 27.9 / 33.3: within about 12% each, not the flat 41M the old fallback gave
  for (const [y, rec] of [[2029, 22.5], [2030, 27.9], [2031, 33.3]] as const) assert.ok(Math.abs(hits[y] / M - rec) / rec < 0.12, `${y}: ${hits[y] / M}`);
  const total = hits[2028] + hits[2029] + hits[2030] + hits[2031];
  assert.ok(total <= c.salary + c.bonus);
  // and it's flagged as an estimate, with or without a restructure on top
  const p = player("Some", "Body", pickensBefore);
  p.contract = { ...pickensBefore, releasePenalty: pickensBefore.bonus };
  assert.equal(projectPlayer(p, 2028).estimated, true);
  const r = player("Some", "Body", pickensNow, { restructure: { before: { ...pickensBefore, releasePenalty: 0 }, fromYear: 2028, year: 2028 }, extension: { k: 1, first: 44_400_000 } });
  const pr = projectPlayer(r, 2028);
  assert.equal(pr.source, "restructured");
  assert.equal(pr.estimated, true);
});

test("an extension the log saw: old years and the old hit fix the new line", () => {
  // Tyler Owens, NCL: a 1-year deal ($16.2M cap hit) became a 6-year deal that counts that year inside its salary total.
  const c: ContractLike = { length: 6, yearsLeft: 5, salary: 22_320_000, bonus: 13_620_000, capHit: 2_950_000, releasePenalty: 8_810_000 };
  const e: TxEvent = { id: "x", kind: "extended", at: null, wk: { year: 2027, stage: 1, week: 10, title: "" }, p: 1, name: "", pos: "FS", age: 26, ovr: 74, dev: 1,
    before: [1, 1, 9_900_000, 6_300_000, 16_200_000], after: [6, 6, 22_320_000, 13_620_000, 16_200_000], caps: [2027, 2027] };
  const info = extensionInfo(e)!;
  assert.deepEqual(info, { k: 1, first: 16_200_000 });
  const hits = projectContract({ ...c, ext: info }, 2028);
  assert.equal(hits[2028], 2_950_000);
  // new salary = 22.32 - 16.2 = 6.12M over five years on top of $2.72M of bonus each: nowhere near the 17.8M a guess from years pro gave
  for (let y = 2029; y <= 2032; y++) assert.ok(hits[y] > hits[y - 1] && hits[y] < 8 * M, `${y}: ${hits[y]}`);
  const salary = [2028, 2029, 2030, 2031, 2032].reduce((a, y) => a + hits[y] - 13_620_000 / 5, 0);
  assert.ok(Math.abs(salary - (22_320_000 - 16_200_000)) < 50_000, `${salary}`);
  // the log attaches only while the deal is still the logged one
  const p = player("Tyler", "Owens", contract(6, 5, 22_320_000, 13_620_000, 2_950_000, 8_810_000));
  const h = { version: 1, trackedSince: "", events: [{ ...e, p: p.id }] } as LeagueHistory;
  attachExtensions(league([p]), h);
  assert.deepEqual(p.extension, { k: 1, first: 16_200_000 });
  const q = player("Tyler", "Owens", contract(6, 5, 22_320_000, 15_000_000, 2_950_000, 8_810_000));
  attachExtensions(league([q]), { ...h, events: [{ ...e, p: q.id }] });
  assert.equal(q.extension, undefined);
});

test("still in the old deal's years: a cap hit below one new-bonus share", () => {
  // DeVonta Smith, NCL 2028: $1.39M this season, Madden's own 2029-31 hits were 19.2 / 27.8 / 36.4M (k = 2).
  const c: ContractLike = { length: 5, yearsLeft: 4, salary: 49_520_000, bonus: 36_570_000, capHit: 1_390_000, releasePenalty: 37_960_000 };
  const lay = contractLayout(c, 2028);
  assert.equal(lay.kind, "extension-pending");
  assert.equal(lay.k, 2);
  const hits = projectContract(c, 2028);
  // this season stays the old deal's; the new deal's first season is 2029
  for (const [y, rec] of [[2029, 19.2], [2030, 27.8], [2031, 36.4]] as const) assert.ok(Math.abs(hits[y] / M - rec) / rec < 0.15, `${y}: ${hits[y] / M}`);
  assert.ok(hits[2028] + hits[2029] + hits[2030] + hits[2031] <= c.salary + c.bonus);
  const pr = projectPlayer(player("Some", "Body", { ...c, releaseSavings: 0 } as Contract), 2028);
  assert.equal(pr.estimated, true);
});

test("a changed deal, a wrong hit or an ambiguous name drops the recording", () => {
  const changed = player("George", "Pickens", contract(5, 4, 103_190_000, 42_030_000, 17_160_000));
  const salaryMoved = player("George", "Pickens", contract(5, 4, 99_000_000, 42_030_000, 17_160_000));
  const lengthMoved = player("George", "Pickens", contract(6, 5, 103_190_000, 42_030_000, 17_160_000));
  const hitOff = player("George", "Pickens", contract(5, 4, 103_190_000, 42_030_000, 15_000_000)); // 12% off the recorded 17.2M
  attachScreenFile(league([changed, salaryMoved, lengthMoved, hitOff]), SCREEN);
  assert.ok(changed.screen);
  assert.equal(salaryMoved.screen, undefined);
  assert.equal(lengthMoved.screen, undefined);
  assert.equal(hitOff.screen, undefined);
  // two players that both fit the one recorded row: neither gets it
  const twin1 = player("George", "Pickens", pickensBefore), twin2 = player("George", "Pickens", pickensBefore);
  attachScreenFile(league([twin1, twin2]), SCREEN);
  assert.equal(twin1.screen, undefined);
  assert.equal(twin2.screen, undefined);
});

test("a recording is only for its own league", () => {
  // the registered NCL recording has this very deal; another slug must not use it
  const other = player("George", "Pickens", pickensBefore);
  const reg = { ncl: [SCREEN] };
  attachScreens(league([other]), "eml27", reg);
  assert.equal(other.screen, undefined);
  assert.equal(projectPlayer(other, 2028).source, "formula");
  const mine = player("George", "Pickens", pickensBefore);
  attachScreens(league([mine]), "ncl", reg);
  assert.ok(mine.screen);
  // and the registry itself: a real NCL deal under another slug gets nothing
  const real = player("George", "Pickens", pickensBefore);
  attachScreens(league([real]), "eml27");
  assert.equal(real.screen, undefined);
  const ncl = player("George", "Pickens", pickensBefore);
  attachScreens(league([ncl]), "ncl");
  assert.equal(ncl.screen?.on, "now");
});

test("a deal running past the recorded seasons carries on from the line, within its total", () => {
  const p = player("D.", "Witherspoon", contract(9, 8, 60_000_000, 40_000_000, 8_000_000));
  attachScreenFile(league([p]), SCREEN);
  assert.ok(p.screen);
  const sc = projectFromScreen(p.screen!, p.contract, 2028);
  assert.deepEqual(Object.keys(sc.hits).map(Number), [2028, 2029, 2030, 2031, 2032, 2033, 2034, 2035]);
  for (const v of Object.values(sc.hits)) assert.ok(Number.isFinite(v) && v >= 0);
  assert.ok(near(sc.hits[2030], 10 * M, 1) && near(sc.hits[2031], 11 * M, 1)); // the recorded years are Madden's
  // the bonus ($8M a year over five) has ended by 2032 (a plain deal's window is the first five seasons), salary keeps climbing
  assert.ok(sc.hits[2033] > sc.hits[2032] - 8 * M * 1.01);
  const all = Object.values(sc.hits).reduce((a, v) => a + v, 0) + p.screen!.hits[0];
  assert.ok(all <= 100_000_000 + 1, `${all}`);
});

test("projections are never negative or NaN, and never beyond the contract", () => {
  const cases: ContractLike[] = [
    { length: 6, yearsLeft: 3, salary: 39_700_000, bonus: 53_200_000, capHit: 29_800_000, releasePenalty: 30_000_000 },
    { length: 5, yearsLeft: 4, salary: 5_000_000, bonus: 40_000_000, capHit: 1_000_000, releasePenalty: 40_000_000 },
    { length: 4, yearsLeft: 2, salary: 5_200_000, bonus: 58_100_000, capHit: 13_900_000, releasePenalty: 48_300_000 },
    { length: 7, yearsLeft: 7, salary: 90_000_000, bonus: 0, capHit: 12_000_000, releasePenalty: 0 },
    { length: 3, yearsLeft: 3, salary: 0, bonus: 0, capHit: 0, releasePenalty: 0 },
  ];
  for (const c of cases) {
    const hits = projectContract(c, 2028);
    let total = 0;
    for (let m = 0; m < c.yearsLeft; m++) {
      const v = hits[2028 + m];
      assert.ok(Number.isFinite(v) && v >= 0, `${JSON.stringify(c)} ${2028 + m}: ${v}`);
      total += v;
    }
    assert.ok(total <= c.salary + c.bonus + c.capHit + 1, `${JSON.stringify(c)} total ${total}`);
  }
});

test("log: only a restarted contract is an extension; a same-total bonus bump is a restructure; a trade is neither", () => {
  const e = (before: number[], after: number[], kind = "extended") => ({ id: "x", kind, at: "", wk: { year: 2028, stage: 0, week: 0, title: "" }, p: 1, before, after, caps: [2028, 2028] }) as unknown as TxEvent;
  const extended = e([1, 1, 15_990_000, 0, 15_990_000], [7, 7, 45_850_000, 48_240_000, 15_990_000]);
  const restructured = e([6, 5, 67_140_000, 55_980_000, 25_480_000], [6, 5, 51_140_000, 71_980_000, 12_680_000]);
  const traded = e([5, 3, 97_590_000, 40_040_000, 29_800_000], [5, 3, 97_590_000, 0, 26_320_000]);
  const option = e([4, 1, 4_190_000, 13_860_000, 5_740_000], [5, 2, 25_330_000, 13_860_000, 5_740_000]);
  assert.deepEqual(extensionInfo(extended), { k: 1, first: 15_990_000 });
  for (const x of [restructured, traded, option]) assert.equal(extensionInfo(x), null);
  assert.equal(isRestructure(restructured), true);
  for (const x of [extended, traded, option]) assert.equal(isRestructure(x), false);
});
