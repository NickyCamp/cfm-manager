// What a card's back lists: the default ratings per position, picked ratings and swapped season stats (saved with
// the card's layout), on the site, in Discord and through the save route. Made-up names and numbers only.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { RATING_PICK_GROUPS, backRatingMax, cardStats, defaultBackRatings, defaultSeasonSlots, seasonCardStats, seasonStatChoices, shownRatings, shownSeason, isSeasonStat, uniqueSlotPicks, SEASON_STAT_GROUPS } from "../src/lib/league/cardStats";
import { readFileSync } from "node:fs";
import { RATING_KEYS, RATING_SHORT, type RatingKey } from "../src/lib/league/ratings";
import { DEFAULT_LAYOUT, backPicksError, isDefaultLayout, layoutDiff, normalizeLayout, type CardLayout } from "../src/lib/league/cardLayout";
import { zeroTotals, type Totals } from "../src/lib/league/derive";
import { cardBackProps } from "../src/lib/league/cardProps";
import { CardBackInner, backScale, type PlayerCardProps } from "../src/components/league/CardFront";
import { CardBackPicker, movePick, swapSlot } from "../src/components/league/CardBackPicker";
import { cardBackNode, og } from "../src/lib/discord/cardImage";
import { cardPicture, sources } from "../src/lib/discord/pictures";
import { PUT as saveLayout } from "../src/app/api/leagues/[slug]/card-art/[playerId]/layout/route";
import { standInSupabaseUser } from "../src/lib/supabase/server";
import { getLeagueData } from "../src/lib/league/load";
import type { LeagueData, Player } from "../src/lib/league/types";
import { discordWorld, type Row } from "./fixtures/discordWorld";
import { standingsLeague } from "./fixtures/standingsLeague";

// The components and picture files have no JSX pragma: tsx compiles them with the classic runtime, which needs React in scope.
(globalThis as { React?: unknown }).React = React;
afterEach(() => standInSupabaseUser(null));

/** Each rating's value is its place in RATING_KEYS plus 20, so a shown number says which rating it came from. */
const RATINGS = RATING_KEYS.map((_, i) => i + 20);
const value = (k: RatingKey) => RATING_KEYS.indexOf(k) + 20;
const shorts = (keys: RatingKey[]) => keys.map((k) => RATING_SHORT[k]).join(" ");
const player = (over: Partial<Player> = {}) => ({
  id: 1, first: "Made", last: "Up", pos: "WR", ovr: 88, dev: 2, team: 1, jersey: 81, yearsPro: 3, age: 26, height: 74, weight: 210, college: "State",
  draft: { round: 1, pick: 12, year: 2023 }, abilities: [], contract: { length: 4, yearsLeft: 2, capHit: 4e6, salary: 1e7, bonus: 1e6 }, ratings: RATINGS,
  ...over,
}) as unknown as Player;

// ---------- the default list ----------

const OL = "PBK PBP PBF RBK RBP RBF IBL LBK AWR";
const DEFAULTS: Record<string, string> = {
  QB: "THP SAC MAC DAC TOR TUP PAC BSK",
  HB: "CAR BCV BTK TRK SFA JKM SPM COD CTH",
  FB: "LBK IBL RBK PBK CAR TRK BTK CTH",
  WR: "CTH CIT SPC SRR MRR DRR RLS JMP COD",
  TE: "CTH CIT SPC SRR MRR DRR RLS RBK PBK",
  LT: OL, LG: OL, C: OL, RG: OL, RT: OL,
  LEDG: "PMV FMV BSH TAK POW PUR PRC", REDG: "PMV FMV BSH TAK POW PUR PRC",
  DT: "PMV BSH FMV TAK POW PUR PRC",
  SAM: "TAK POW PUR PRC BSH ZCV MCV PMV FMV", MIKE: "TAK POW PUR PRC BSH ZCV MCV PMV FMV", WILL: "TAK POW PUR PRC BSH ZCV MCV PMV FMV",
  CB: "MCV ZCV PRS PRC COD CTH JMP TAK",
  FS: "ZCV MCV PRS PRC TAK POW PUR BSH CTH", SS: "ZCV MCV PRS PRC TAK POW PUR BSH CTH",
  K: "KPW KAC AWR",
  P: "KPW KAC AWR TAK",
  LS: "LS PBK RBK IBL TAK PUR AWR",
};

test("every position has its own default list after speed, acceleration and strength, at most nine of them", () => {
  for (const [pos, list] of Object.entries(DEFAULTS)) {
    const keys = defaultBackRatings(pos);
    assert.equal(shorts(keys), `SPD ACC STR ${list}`, pos);
    assert.ok(keys.length <= 12, pos);
    // a tall card's own list holds the whole default, so "Pick my own" never drops a rating
    assert.ok(keys.length <= backRatingMax(false), pos);
    assert.equal(new Set(keys).size, keys.length, pos);
    const stats = cardStats(player({ pos }));
    assert.deepEqual(stats.map((s) => s.value), keys.map(value), pos);
    assert.deepEqual(stats.map((s) => s.core), keys.map((_, i) => i < 3), pos);
  }
  // Madden's older position codes still read as their group
  for (const [old, now] of [["LE", "LEDG"], ["RE", "REDG"], ["LOLB", "SAM"], ["MLB", "MIKE"], ["ROLB", "WILL"]]) assert.deepEqual(defaultBackRatings(old), defaultBackRatings(now), old);
  assert.deepEqual(cardStats(player({ ratings: undefined })), []);
});

test("the picker's groups hold every rating exactly once", () => {
  const keys = RATING_PICK_GROUPS.flatMap((g) => g.keys);
  assert.deepEqual([...keys].sort(), [...RATING_KEYS].sort());
});

// ---------- the saved picks ----------

const FIFTEEN = RATING_KEYS.slice(0, 15) as RatingKey[];

test("saved picks: unknown and repeated keys are dropped, extra ones trimmed, order kept", () => {
  const l = normalizeLayout({ backRatings: ["toughRating", "nope", "speedRating", "toughRating", 7, null, "awareRating"] });
  assert.deepEqual(l.backRatings, ["toughRating", "speedRating", "awareRating"]);
  assert.deepEqual(normalizeLayout({ backRatings: [...RATING_KEYS] }).backRatings, RATING_KEYS.slice(0, 15));
  for (const bad of ["speedRating", 3, {}, null, undefined]) {
    assert.deepEqual(normalizeLayout({ backRatings: bad }).backRatings, []);
    assert.deepEqual(normalizeLayout({ backStats: bad }).backStats, []);
  }
  assert.deepEqual(normalizeLayout({ backStats: ["", "yac", "nope", "", "drops"] }).backStats, ["", "yac"]); // four slots, empties at the end dropped
  assert.deepEqual(normalizeLayout({ backStats: ["gp", "yac", "drops", "rec", "tkl"] }).backStats, ["gp", "yac", "drops", "rec"]);
  assert.deepEqual(normalizeLayout({ backStats: ["", ""] }).backStats, []);
});

test("only picks that were made are stored, and they survive a round trip", () => {
  assert.deepEqual(layoutDiff(normalizeLayout({})), {});
  assert.equal(isDefaultLayout(normalizeLayout({ backRatings: [], backStats: [""] })), true);
  const l = normalizeLayout({ backRatings: ["awareRating", "speedRating"], backStats: ["", "yac"] });
  assert.deepEqual(layoutDiff(l), { backRatings: ["awareRating", "speedRating"], backStats: ["", "yac"] });
  assert.deepEqual(normalizeLayout(JSON.parse(JSON.stringify(layoutDiff(l)))), l);
});

test("the route's check names what's wrong with sent picks", () => {
  assert.equal(backPicksError({}), null);
  assert.equal(backPicksError({ backRatings: FIFTEEN, backStats: ["", "yac", "", "gp"] }), null);
  for (const r of ["speedRating", ["nope"], ["speedRating", "speedRating"], [1], null]) assert.match(backPicksError({ backRatings: r })!, /ratings/);
  assert.match(backPicksError({ backRatings: RATING_KEYS.slice(0, 16) })!, /at most 15/);
  for (const s of ["yac", ["nope"], [1], ["", "", "", "", ""], null]) assert.match(backPicksError({ backStats: s })!, /season stats/);
});

// ---------- which ratings show ----------

test("a tall card shows the first twelve picks and a horizontal card fifteen, in the picked order", () => {
  const p = player(), stats = cardStats(p), picks = [...FIFTEEN].reverse();
  const shown = (horizontal: boolean, backRatings = picks) => shownRatings({ stats, ratings: p.ratings, layout: { horizontal, backRatings } });
  assert.deepEqual([backRatingMax(false), backRatingMax(true)], [12, 15]);
  assert.deepEqual(shown(false).map((s) => s.value), picks.slice(0, 12).map(value));
  assert.deepEqual(shown(true).map((s) => s.value), picks.map(value));
  // speed, acceleration and strength show only when picked
  assert.equal(shown(false, ["awareRating"]).map((s) => s.abbr).join(), "AWR");
  assert.equal(shown(false, ["awareRating"])[0].core, false);
  assert.equal(shown(false, ["speedRating"])[0].core, true);
  // nothing picked, or no ratings to read: the default list
  assert.equal(shown(false, []), stats);
  assert.equal(shownRatings({ stats, ratings: undefined, layout: { horizontal: false, backRatings: picks } }), stats);
  assert.equal(shownRatings({ stats, ratings: p.ratings }), stats);
});

// ---------- season stats ----------

function league(rows: [number, string, Partial<Totals>][]) {
  const all = new Map(rows.map(([id, , t]) => [id, { ...zeroTotals(), gp: 10, ...t }]));
  return { all, posOf: new Map(rows.map(([id, pos]) => [id, pos])) };
}

test("the default season slots per position are unchanged", () => {
  const t: Partial<Totals> = { pa: 100, pc: 60, py: 1234, ptd: 9, pint: 4, ra: 60, ry: 300, rtd: 2, rc: 30, rcy: 400, rctd: 3, tk: 40, sk: 5, int: 2, ff: 1, pd: 6, fgm: 20, fga: 24, fglng: 52, xpm: 30, xpa: 31, pnt: 40, pnty: 1800, pnt20: 12 };
  const line = (pos: string) => { const { all, posOf } = league([[1, pos, t]]); return seasonCardStats(player({ pos }), all, posOf).map((i) => `${i.label}=${i.value}${i.rank ? `:${i.rank}` : ""}`).join(" "); };
  assert.equal(line("QB"), "GP=10 Pass yds=1,234:1st TD=9:1st INT=4"); // throwing the most isn't a "1st"
  assert.equal(line("HB"), "GP=10 Rush yds=300:1st YPC=5.0:1st TD=5:1st");
  assert.equal(line("FB"), line("HB"));
  assert.equal(line("WR"), "GP=10 Rec=30:1st Rec yds=400:1st TD=3:1st");
  assert.equal(line("TE"), line("WR"));
  assert.equal(line("CB"), "GP=10 Tkl=40:1st INT=2:1st PD=6:1st");
  assert.equal(line("SS"), line("CB"));
  for (const pos of ["LEDG", "DT", "MIKE"]) assert.equal(line(pos), "GP=10 Tkl=40:1st Sacks=5:1st FF=1:1st", pos);
  assert.equal(line("K"), "GP=10 FG=20/24:1st Long=52:1st XP=30/31:1st");
  assert.equal(line("P"), "GP=10 Punts=40:1st Avg=45.0:1st In 20=12:1st");
  for (const pos of ["LT", "C", "RG", "LS"]) assert.equal(line(pos), "GP=10", pos);
  assert.deepEqual(defaultSeasonSlots("LS").map((s) => s.key), ["gp"]);
  assert.deepEqual(defaultSeasonSlots("WR").map((s) => s.key), ["gp", "rec", "recYds", "recTd"]);
});

test("a swapped slot shows the picked stat with his rank at his position, and the others stay", () => {
  const { all, posOf } = league([
    [1, "WR", { rc: 30, rcy: 400, rctd: 3, rcyac: 90, rcdrop: 2 }],
    [2, "TE", { rcyac: 500 }], [3, "WR", { rcyac: 200 }], [4, "WR", { rcyac: 90 }], [5, "QB", { rcyac: 999 }],
  ]);
  const p = player(), season = { items: seasonCardStats(p, all, posOf), choices: seasonStatChoices(p, all, posOf) };
  // receivers rank among receivers only: WR and TE are separate groups
  assert.deepEqual(season.choices.yac, { label: "YAC", value: "90", rank: "T-2nd" });
  assert.deepEqual(shownSeason(season, ["", "yac", "", "drops"]).map((i) => `${i.label}=${i.value}`), ["GP=10", "YAC=90", "Rec yds=400", "Drops=2"]);
  assert.deepEqual(shownSeason(season, []), season.items);
  assert.deepEqual(shownSeason(season), season.items);
  assert.deepEqual(shownSeason(season, ["tkl"])[0], { label: "Tkl", value: "0" }); // a zero is never ranked
  assert.deepEqual(season.choices.gp, { label: "GP", value: "10" });
});

test("stats where less is better show the number with no rank", () => {
  const { all, posOf } = league([
    [1, "QB", { pint: 20, psk: 40, rfum: 5, rcdrop: 9, pnttb: 6, pntblk: 2, int: 3 }],
    [2, "QB", { pint: 2, psk: 4, rfum: 1, rcdrop: 1, pnttb: 1, pntblk: 1, int: 1 }],
  ]);
  const bad = ["passInt", "sacked", "fumbles", "drops", "touchbacks", "puntsBlocked"];
  for (const id of [1, 2]) {
    const choices = seasonStatChoices(player({ id, pos: "QB" }), all, posOf);
    for (const key of bad) assert.equal(choices[key].rank, undefined, `${key} ${id}`);
    assert.ok(Number(choices.passInt.value) > 0);
  }
  // interceptions made are still ranked, and so is the default QB slot's neighbor
  assert.equal(seasonStatChoices(player({ id: 1, pos: "QB" }), all, posOf).int.rank, "1st");
  assert.deepEqual(seasonCardStats(player({ id: 1, pos: "QB" }), all, posOf)[3], { label: "INT", value: "20" });
});

test("rate stats rank only players with enough attempts", () => {
  const { all, posOf } = league([
    [1, "QB", { pa: 100, pc: 60, py: 700, ptd: 5, pint: 2 }],
    [2, "QB", { pa: 10, pc: 10, py: 300, ptd: 3 }], // perfect, but 10 throws
    [3, "QB", { pa: 60, pc: 30, py: 300 }],
    [4, "QB", { pa: 49, pc: 20, py: 100 }],
  ]);
  const of = (id: number) => seasonStatChoices(player({ id, pos: "QB" }), all, posOf);
  assert.deepEqual(of(1).compPct, { label: "Comp%", value: "60.0%", rank: "1st" });
  assert.deepEqual(of(1).ypa, { label: "Yds/att", value: "7.0", rank: "1st" });
  assert.equal(of(1).passerRating.rank, "1st");
  assert.deepEqual(of(2).compPct, { label: "Comp%", value: "100.0%" });
  assert.equal(of(4).compPct.rank, undefined);
  const carry = league([[1, "HB", { ra: 49, ry: 490 }], [2, "HB", { ra: 50, ry: 200 }]]);
  assert.equal(seasonStatChoices(player({ id: 1, pos: "HB" }), carry.all, carry.posOf).ypc.rank, undefined);
  assert.equal(seasonStatChoices(player({ id: 2, pos: "HB" }), carry.all, carry.posOf).ypc.rank, "1st");
  const other = league([[1, "WR", { rc: 19, rcy: 400 }], [2, "K", { fga: 9, fgm: 9 }], [3, "P", { pnt: 14, pntnet: 600 }]]);
  assert.equal(seasonStatChoices(player({ id: 1 }), other.all, other.posOf).ypr.rank, undefined);
  assert.equal(seasonStatChoices(player({ id: 2, pos: "K" }), other.all, other.posOf).fgPct.rank, undefined);
  assert.equal(seasonStatChoices(player({ id: 3, pos: "P" }), other.all, other.posOf).netAvg.rank, undefined);
});

test("before he has played there is only GP 0, whatever was picked", () => {
  const { all, posOf } = league([[2, "WR", { rc: 3 }]]);
  const p = player(), season = { items: seasonCardStats(p, all, posOf), choices: seasonStatChoices(p, all, posOf) };
  assert.deepEqual(season.items, [{ label: "GP", value: "0" }]);
  assert.deepEqual(season.choices, {});
  assert.deepEqual(shownSeason(season, ["yac", "drops"]), [{ label: "GP", value: "0" }]);
});

test("an offensive lineman's one slot can be any stat", () => {
  const { all, posOf } = league([[1, "LT", { tk: 2 }]]);
  const p = player({ pos: "LT" });
  assert.deepEqual(shownSeason({ items: seasonCardStats(p, all, posOf), choices: seasonStatChoices(p, all, posOf) }, ["tkl"]), [{ label: "Tkl", value: "2", rank: "1st" }]);
  assert.equal(isSeasonStat("tkl"), true);
  assert.equal(isSeasonStat("toString"), false);
});

test("the card back's props carry every rating and stat choice", () => {
  const d = standingsLeague(14);
  const p = player({ team: d.teams[0].id });
  d.players = [p];
  d.lines = [{ g: d.games[0].id, p: 1, t: d.teams[0].id, rc: 5, rcyac: 33 }];
  d.games[0].stage = 1;
  const back = cardBackProps(d, p);
  assert.equal(back.ratings, RATINGS);
  assert.equal(back.season!.choices!.yac.value, "33");
});

// ---------- the site ----------

const card = (over: Partial<PlayerCardProps> = {}): PlayerCardProps => ({
  first: "Made", last: "Up", pos: "WR", jersey: 81, ovr: 94, dev: 3, rookie: false, teamAbbr: "SEA", primary: "#002244", secondary: "#69be28",
  setLabel: "2027 TEST", exp: "5th yr", age: 26, height: "6'2\"", weight: 212, college: "State", draft: "R1 #12, 2023",
  abilities: [], stats: cardStats(player()), ratings: RATINGS,
  season: { year: 2027, items: [{ label: "GP", value: "14" }, { label: "Rec", value: "88" }], choices: { yac: { label: "YAC", value: "412", rank: "2nd" } } },
  deal: null,
  ...over,
});
const picked = (over: Partial<CardLayout> = {}): CardLayout => ({ ...DEFAULT_LAYOUT, backRatings: ["toughRating", "kickRetRating"], backStats: ["", "yac"], ...over });
const html = (el: React.ReactElement) => renderToStaticMarkup(el);
const back = (p: PlayerCardProps) => html(React.createElement(CardBackInner, p));
const cells = (s: string) => [...s.matchAll(/<span>([A-Z]+)<\/span><b>/g)].map((m) => m[1]);

test("the site's back lists the picked ratings after HT, WT and AGE, and the swapped stat", () => {
  assert.deepEqual(cells(back(card({ layout: picked() }))), ["HT", "WT", "AGE", "TGH", "KR"]);
  const s = back(card({ layout: picked() }));
  assert.match(s, /<b>412<\/b><span>YAC<\/span><em class="top">2nd<\/em>/);
  assert.doesNotMatch(s, /<span>Rec<\/span>/);
  assert.deepEqual(cells(back(card())), ["HT", "WT", "AGE", ...shorts(defaultBackRatings("WR")).split(" ")]);
  assert.match(back(card()), /<b>88<\/b><span>Rec<\/span>/);
});

test("the back's size follows the ratings actually shown", () => {
  const many = [...RATING_KEYS].slice(0, 15) as RatingKey[];
  // one pick needs far fewer rows than the default twelve ratings
  const abilities = Array.from({ length: 6 }, (_, i) => ({ title: `Route Technician ${i}`, tier: "Gold" }));
  assert.equal(backScale(card({ abilities })), 0.8);
  assert.equal(backScale(card({ abilities, layout: picked({ backRatings: ["awareRating"] }) })), 1);
  const wideK = (backRatings: RatingKey[]) => backScale(card({ abilities: abilities.slice(0, 1), layout: picked({ backRatings, horizontal: true }) }), true);
  assert.equal(wideK(many), 0.83); // three rows of seven
  assert.equal(wideK(["awareRating"]), 0.9);
});

test("a deep border shrinks a tall back too, and the densest horizontal back takes one step more", () => {
  const p = card({ stats: cardStats(player({ pos: "CB" })) }), deep = { stockFrame: "golden-amber", frameInset: 10 };
  assert.equal(backScale(p), 1);
  assert.equal(backScale({ ...p, layout: { ...DEFAULT_LAYOUT, ...deep } }), 0.858); // 80 of 93.2 left
  assert.equal(backScale({ ...p, layout: { ...DEFAULT_LAYOUT, ...deep, frame: false } }), 1);
  assert.equal(backScale(card({ abilities: [{ title: "Route Technician", tier: "Gold" }], layout: { ...DEFAULT_LAYOUT, horizontal: true, backRatings: FIFTEEN } }), true), 0.83);
  assert.equal(backScale(card({ abilities: Array.from({ length: 4 }, (_, i) => ({ title: `Route Technician ${i}`, tier: "Gold" })), layout: { ...DEFAULT_LAYOUT, horizontal: true, backRatings: FIFTEEN } }), true), 0.77);
});

test("the picker counts against the card's shape, dims the picks a tall card doesn't show, and stops adding at the limit", () => {
  const picker = (layout: Partial<CardLayout>, played = true) =>
    html(React.createElement(CardBackPicker, { layout: { ...DEFAULT_LAYOUT, ...layout }, pos: "WR", ratings: RATINGS, played, onChange: () => {} }));
  const none = picker({});
  assert.match(none, /Showing the default WR list: SPD, ACC, STR, CTH/);
  assert.match(none, /Pick my own/);
  assert.doesNotMatch(none, /cb-picks/);
  const seven = picker({ backRatings: RATING_KEYS.slice(0, 7) as RatingKey[] });
  assert.match(seven, /7 of 12</);
  const addButtons = (s: string) => [...s.matchAll(/<button type="button" class="chip"( disabled="")?>\+ /g)].map((m) => !!m[1]);
  assert.equal(addButtons(seven).length, RATING_KEYS.length - 7);
  assert.ok(addButtons(seven).every((d) => !d));
  assert.match(picker({ horizontal: true, backRatings: RATING_KEYS.slice(0, 7) as RatingKey[] }), /7 of 15</);
  const full = picker({ backRatings: RATING_KEYS.slice(0, 12) as RatingKey[] });
  assert.match(full, /12 of 12</);
  assert.ok(addButtons(full).every(Boolean));
  const over = picker({ backRatings: FIFTEEN });
  assert.match(over, /12 of 12\. 3 more saved for the horizontal card\./);
  assert.equal(over.match(/<li class="off">/g)!.length, 3);
  assert.ok(addButtons(over).every(Boolean));
  assert.ok(addButtons(picker({ horizontal: true, backRatings: FIFTEEN })).every(Boolean));
  assert.match(picker({}, false), /back shows only GP 0/);
  assert.doesNotMatch(none, /back shows only GP 0/);
});

test("a stat another slot already shows can't be picked again, and moving and swapping keep the order", () => {
  const s = html(React.createElement(CardBackPicker, { layout: { ...DEFAULT_LAYOUT, backStats: ["", "yac"] }, pos: "WR", ratings: RATINGS, played: true, onChange: () => {} }));
  const slots = s.split('<label class="cb-slot">').slice(1);
  assert.equal(slots.length, 4);
  const option = (slot: number, key: string) => new RegExp(`<option value="${key}"[^>]*>`).exec(slots[slot])?.[0] ?? "";
  assert.match(option(2, "yac"), /disabled/); // slot 2 shows it
  assert.doesNotMatch(option(2, "rec"), /disabled/); // slot 2 was swapped away from Rec
  assert.match(option(0, "recYds"), /disabled/);
  assert.equal(option(1, "rec"), ""); // its own default is the "Default" choice
  assert.match(slots[1], /Default \(Rec\)/);
  assert.deepEqual(movePick([1, 2, 3], 1, -1), [2, 1, 3]);
  assert.deepEqual(movePick([1, 2, 3], 1, 1), [1, 3, 2]);
  assert.deepEqual(movePick([1, 2, 3], 0, -1), [1, 2, 3]);
  assert.deepEqual(movePick([1, 2, 3], 2, 1), [1, 2, 3]);
  assert.deepEqual(swapSlot([], 2, "yac", 4), ["", "", "yac"]);
  assert.deepEqual(swapSlot(["", "", "yac"], 2, "", 4), []);
  assert.deepEqual(swapSlot(["drops"], 1, "yac", 4), ["drops", "yac"]);
});

// ---------- one stat, one slot ----------

const slotsOf = (backStats: string[]) => html(React.createElement(CardBackPicker, { layout: { ...DEFAULT_LAYOUT, backStats }, pos: "WR", ratings: RATINGS, played: true, onChange: () => {} }))
  .split('<label class="cb-slot">').slice(1).map((s) => /<option value=""( disabled="")?/.exec(s)![1] !== undefined);

test("a slot can't go back to its default while another slot shows that stat", () => {
  // slot 3 was swapped to YAC and slot 2 took Rec yds: slot 3's Default (Rec yds) would list it twice
  assert.deepEqual(slotsOf(["", "recYds", "yac"]), [false, false, true, false]);
  assert.deepEqual(slotsOf(["", "yac"]), [false, false, false, false]);
  assert.deepEqual(slotsOf([]), [false, false, false, false]);
});

test("saved slot picks never list a stat twice", () => {
  assert.deepEqual(normalizeLayout({ backStats: ["yac", "drops", "yac", "drops"] }).backStats, ["yac", "drops"]);
  assert.deepEqual(uniqueSlotPicks("WR", ["", "recYds"]), []); // slot 3 already shows Rec yds by default
  assert.deepEqual(uniqueSlotPicks("WR", ["", "recYds", "yac"]), ["", "recYds", "yac"]); // not once slot 3 moved
  assert.deepEqual(uniqueSlotPicks("WR", ["", "recYds", "rec"]), ["", "recYds", "rec"]); // two slots traded places
  assert.deepEqual(uniqueSlotPicks("WR", ["", "yac", "yac"]), ["", "yac"]);
  // dropping one pick brings back a default that another pick was showing
  assert.deepEqual(uniqueSlotPicks("WR", ["", "recTd", "rec"]), []);
  assert.deepEqual(uniqueSlotPicks("LT", ["tkl"]), ["tkl"]);
});

test("the route drops a pick that another slot already shows", async () => {
  const w = await world();
  w.signIn("me");
  assert.equal((await w.put({ layout: { backStats: ["", "recYds", "", "yac"] } })).status, 200);
  assert.deepEqual(w.saved(), { 101: { backStats: ["", "", "", "yac"] } });
});

test("no two stats on a card read the same", () => {
  const all = SEASON_STAT_GROUPS.flatMap((g) => g.stats);
  assert.equal(new Set(all.map((s) => s.label)).size, all.length);
  // a position's short labels ("TD", "INT") are never another stat's label either
  for (const pos of Object.keys(DEFAULTS)) {
    const slots = defaultSeasonSlots(pos);
    for (const slot of slots) for (const s of all) if (s.key !== slot.key) assert.notEqual(s.label, slot.label, `${pos} ${slot.key} ${s.key}`);
  }
  const { all: totals, posOf } = league([[1, "WR", { rctd: 3, rtd: 1, int: 1 }], [2, "QB", { pint: 4, int: 1 }]]);
  const shown = (id: number, pos: string, picks: string[]) => {
    const p = player({ id, pos });
    return shownSeason({ items: seasonCardStats(p, totals, posOf), choices: seasonStatChoices(p, totals, posOf) }, picks).map((i) => i.label);
  };
  assert.deepEqual(shown(1, "WR", ["scrimTd", "int"]), ["Tot TD", "Def INT", "Rec yds", "TD"]);
  assert.deepEqual(shown(2, "QB", ["int"]), ["Def INT", "Pass yds", "TD", "INT"]);
});

// ---------- the browser bundle ----------

test("nothing the card back loads in the browser reaches the server-only contract data", () => {
  const seen = new Set<string>();
  const walk = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    // runtime imports only: "import type" is erased
    for (const [, type, from] of readFileSync(file, "utf8").matchAll(/^(?:import|export)\s+(type\s+)?[^;]*?from\s+"(\.[^"]+)"/gm)) {
      if (!type) walk(new URL(`${from}.ts`, new URL(file, "file:///")).pathname.slice(1));
    }
  };
  for (const f of ["src/lib/league/cardStats.ts", "src/lib/league/cardLayout.ts"]) walk(f);
  assert.ok(seen.has("src/lib/league/passer.ts"), [...seen].join());
  assert.ok(![...seen].some((f) => /derive|projection|realContracts/.test(f)), [...seen].join());
});

// ---------- Discord ----------

type El = React.ReactElement<{ children?: React.ReactNode }>;
const text = (n: React.ReactNode): string[] => (Array.isArray(n) ? n.flatMap(text) : React.isValidElement(n) ? text((n as El).props.children) : typeof n === "string" || typeof n === "number" ? [String(n)] : []);

test("Discord's back draws the same picks", () => {
  const drawn = text(cardBackNode(card({ layout: picked() })));
  for (const want of ["TGH", String(value("toughRating")), "KR", "YAC", "412"]) assert.ok(drawn.includes(want), want);
  for (const not of ["SPD", "CTH", "Rec"]) assert.ok(!drawn.includes(not), not);
  // tall: twelve of fifteen; horizontal: all of them
  const tags = FIFTEEN.map((k) => RATING_SHORT[k]);
  const count = (horizontal: boolean) => text(cardBackNode(card({ layout: picked({ backRatings: FIFTEEN, horizontal }) }))).filter((t) => tags.includes(t)).length;
  assert.equal(count(false), 12);
  assert.equal(count(true), 15);
});

test("/card draws the saved picks on the back", async (t) => {
  const d: LeagueData = standingsLeague(14);
  const p = player({ team: d.teams[0].id });
  d.players = [p];
  d.lines = [{ g: d.games[0].id, p: 1, t: d.teams[0].id, rc: 5, rcyac: 33 }];
  t.mock.method(globalThis, "fetch", async () => { throw new Error("offline in tests"); });
  t.mock.method(sources, "cardArt", async () => ({ art: undefined, cutout: false }));
  t.mock.method(sources, "cardLayouts", async () => new Map([[1, picked()]]));
  const drawn: React.ReactElement[] = [];
  t.mock.method(og, "image", (el: React.ReactElement) => { drawn.push(el); return new Response("x".repeat(2000)); });
  await cardPicture("ncl", d, p, "both");
  // the back is the second of the pair
  const pair = React.Children.toArray((drawn[0] as El).props.children) as El[];
  const backEl = (pair[1].props.children) as El;
  const words = text(backEl);
  for (const want of ["TGH", "KR", "YAC", "33"]) assert.ok(words.includes(want), want);
  assert.ok(!words.includes("SPD"));
});

// ---------- saving ----------

async function world() {
  const w = discordWorld();
  await getLeagueData(w.slug);
  w.row().owner_id = "me";
  const files = new Map<string, string>();
  Object.assign(w.db.client, { storage: {
    getBucket: async () => ({ data: {}, error: null }),
    from: (bucket: string) => ({
      list: async (_dir: string, o: { search: string }) => ({ data: files.has(`${bucket}/${o.search}`) ? [{ name: o.search }] : [], error: null }),
      download: async (p: string) => (files.has(`${bucket}/${p}`) ? { data: new Blob([files.get(`${bucket}/${p}`)!]), error: null } : { data: null, error: { message: "not found" } }),
      upload: async (p: string, body: Blob) => { files.set(`${bucket}/${p}`, await body.text()); return { error: null }; },
    }),
  } });
  const signIn = (id: string | null) => standInSupabaseUser({ auth: { getUser: async () => ({ data: { user: id ? { id } : null } }) } });
  const ctx = { params: Promise.resolve({ slug: w.slug, playerId: "101" }) };
  const saved = () => (files.has(`card-layouts/${w.slug}.json`) ? (JSON.parse(files.get(`card-layouts/${w.slug}.json`)!) as Record<string, Row>) : {});
  const put = (body: unknown) => saveLayout(new Request("https://example.test/x", { method: "PUT", body: JSON.stringify(body) }), ctx);
  return { ...w, signIn, saved, put };
}

const GOOD = { layout: { backRatings: ["awareRating", "speedRating"], backStats: ["", "yac"] } };

test("only someone who can edit the card can save picks", async () => {
  const w = await world();
  for (const who of [null, "stranger"]) {
    w.signIn(who);
    assert.equal((await w.put(GOOD)).status, 403);
    assert.deepEqual(w.saved(), {});
  }
  w.signIn("me");
  assert.equal((await w.put(GOOD)).status, 200);
  assert.deepEqual(w.saved(), { 101: GOOD.layout });
});

test("a bad payload is refused and nothing saved over what's there", async () => {
  const w = await world();
  w.signIn("me");
  await w.put(GOOD);
  const bad: unknown[] = [
    { layout: { backRatings: ["nope"] } }, { layout: { backRatings: RATING_KEYS.slice(0, 16) } }, { layout: { backRatings: ["speedRating", "speedRating"] } },
    { layout: { backRatings: "speedRating" } }, { layout: { backStats: ["nope"] } }, { layout: { backStats: ["gp", "yac", "drops", "rec", "tkl"] } },
    {}, { layout: null }, { layout: "x" }, { layout: [] }, null,
  ];
  for (const body of bad) {
    const res = await w.put(body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.ok(((await res.json()) as { error: string }).error);
    assert.deepEqual(w.saved(), { 101: GOOD.layout }, JSON.stringify(body));
  }
  assert.equal((await w.put({ reset: true })).status, 200);
  assert.deepEqual(w.saved(), {});
});
