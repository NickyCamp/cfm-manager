import { test } from "node:test";
import assert from "node:assert/strict";
import { RATING_KEYS } from "../src/lib/league/ratings";
import { changeRows, diffPlayer, missingByCode, pickYear, playerTimeline, playerYears, syncTime, weeksInYear, yearSummary, type ChangeRow } from "../src/lib/league/playerChanges";
import { transactionPosts } from "../src/lib/discord/txPosts";
import type { TxEvent } from "../src/lib/league/history";
import { withCorrectedAbilityTiers } from "../src/lib/league/abilityTiers";
import { NEXT, PREV, TIERS_NEXT, TIERS_PREV, player, ratings } from "./fixtures/playerChangesFixture";

const diff = (a: Parameters<typeof player>[1], b: Parameters<typeof player>[1], pk: string[] = [], nk: string[] = []) => diffPlayer(player(1, a), player(1, b), pk, nk);

test("ratings that go up and down come with from, to and EA's key, in RATING_KEYS order", () => {
  const c = diff({ ratings: ratings({ speedRating: 91, staminaRating: 70 }) }, { ratings: ratings({ speedRating: 89, staminaRating: 77 }) });
  assert.deepEqual(c.ratings, [{ k: "speedRating", from: 91, to: 89 }, { k: "staminaRating", from: 70, to: 77 }]);
  assert.ok(RATING_KEYS.indexOf("speedRating") < RATING_KEYS.indexOf("staminaRating"));
});

test("confidence is left out, like Discord leaves it out", () => {
  assert.deepEqual(diff({ ratings: ratings({ confRating: 50 }) }, { ratings: ratings({ confRating: 58 }) }).ratings, []);
});

test("no ratings on either side, or nothing moved: no rating changes", () => {
  assert.deepEqual(diff({}, { ratings: ratings() }).ratings, []);
  assert.deepEqual(diff({ ratings: ratings() }, { ratings: ratings() }).ratings, []);
});

test("traits are matched by key across a reorder; on/off and numeric ones both come through; new keys are skipped", () => {
  const c = diff({ traits: [0, 1, 2, 1] }, { traits: [3, 1, 1, 0] }, ["clutchTrait", "highMotorTrait", "qBStyleTrait", "oldOnlyTrait"], ["qBStyleTrait", "clutchTrait", "newTrait", "highMotorTrait"]);
  assert.deepEqual(c.traits, [{ k: "qBStyleTrait", from: 2, to: 3 }, { k: "clutchTrait", from: 0, to: 1 }, { k: "highMotorTrait", from: 1, to: 0 }]);
});

test("no trait key lists: no trait changes", () => {
  assert.deepEqual(diff({ traits: [0] }, { traits: [1] }).traits, []);
});

test("abilities: gained, lost and a new tier", () => {
  const c = diff(
    { abilities: [{ title: "A", tier: "Silver" }, { title: "B", tier: "Gold" }, { title: "C", tier: "Bronze" }] },
    { abilities: [{ title: "A", tier: "Gold" }, { title: "C", tier: "Bronze" }, { title: "D", tier: "" }] },
  );
  assert.deepEqual(c.abilities, [{ title: "A", from: "Silver", to: "Gold" }, { title: "D", from: null, to: "" }, { title: "B", from: "Gold", to: null }]);
});

test("changeRows: every player in both syncs with a change, rostered or not, none for the gone or new, none without an earlier sync", () => {
  const rows = changeRows(PREV, NEXT);
  assert.deepEqual(rows.map((r) => r.player_id), [1, 2, 3, 4]);
  const one = rows[0];
  assert.equal(one.at, NEXT.pulledAt);
  assert.deepEqual([one.wk_year, one.wk_stage, one.wk_week, one.wk_title], [2027, 1, 15, "Week 15"]);
  assert.equal(one.ratings.length, 12); // the confidence rise is left out of the thirteen that moved
  assert.deepEqual(rows[2].abilities, [{ title: "Quick Step", from: "", to: null }]); // unrostered player 3 still has his
  assert.deepEqual(changeRows(null, NEXT), []);
  assert.deepEqual(changeRows(NEXT, NEXT), []);
});

test("missing-table codes", () => {
  assert.ok(missingByCode({ code: "42P01" }) && missingByCode({ code: "PGRST205" }));
  assert.ok(!missingByCode({ code: "42703" }) && !missingByCode(null));
});

// ---------- the timeline ----------

const wk = (week: number, stage = 1, year = 2027) => ({ year, stage, week, title: `Week ${week}` });
const row = (week: number, at = "2027-12-20T02:14:00.000Z", over: Partial<ChangeRow> = {}): ChangeRow => ({
  player_id: 7, at, wk_year: 2027, wk_stage: 1, wk_week: week, wk_title: `Week ${week}`, ratings: [], traits: [], abilities: [], ...over,
});
const ev = (kind: TxEvent["kind"], week: number, at: string | null, over: Partial<TxEvent> = {}): TxEvent => ({
  id: `${at}:${kind}:7`, kind, at, wk: wk(week), p: 7, name: "T P", pos: "WR", age: 25, ovr: 80, dev: 1, ...over,
});

test("weeks newest first, syncs newest first inside a week, history entries sit under their sync, a sync time the log lacks goes last", () => {
  const rows = [
    row(14, "2027-12-18T02:00:00+00:00", { ratings: [{ k: "speedRating", from: 80, to: 81 }] }), // how Supabase writes a time
    row(15, "2027-12-20T02:14:00+00:00", { ratings: [{ k: "staminaRating", from: 70, to: 77 }, { k: "speedRating", from: 91, to: 89 }, { k: "agilityRating", from: 70, to: 70 + 9 }] }),
    row(15, "2027-12-21T02:14:00+00:00", { abilities: [{ title: "Edge Threat", from: null, to: "Gold" }], traits: [{ k: "clutchTrait", from: 0, to: 1 }] }),
    { ...row(15, "2027-12-21T02:14:00+00:00"), player_id: 99, ratings: [{ k: "awareRating", from: 1, to: 2 }] }, // someone else's
  ];
  const events = [
    ev("rating", 15, "2027-12-20T02:14:00.000Z", { change: [81, 83] }), // the log's own time format, same instant as the first row
    ev("dev", 15, "2027-12-20T02:14:00.000Z", { change: [2, 3] }),
    ev("rating", 15, null, { change: [83, 84] }), // imported: no time
    ev("position", 14, "2027-12-18T02:00:00.000Z", { move: ["WR", "TE"] }),
    ev("rating", 16, "2027-12-23T02:00:00.000Z", { change: [84, 80] }),
    ev("rating", 15, "2027-12-20T02:14:00.000Z", { change: [1, 2], p: 8 }), // another player
    ev("signed", 15, "2027-12-20T02:14:00.000Z"), // not a change we show
  ];
  const t = playerTimeline(7, rows, events);
  assert.deepEqual(t.map((w) => w.wk.week), [16, 15, 14]);
  assert.deepEqual(t[1].groups.map((g) => g.at), ["2027-12-21T02:14:00.000Z", "2027-12-20T02:14:00.000Z", null]);
  assert.deepEqual(t[1].groups[0].items, [
    { type: "trait", k: "clutchTrait", from: 0, to: 1 },
    { type: "ability", title: "Edge Threat", from: null, to: "Gold" },
  ]);
  // the 20th: ratings biggest move first, then overall, then development
  assert.deepEqual(t[1].groups[1].items.map((i) => i.type === "rating" ? i.k : i.type), ["agilityRating", "staminaRating", "speedRating", "ovr", "dev"]);
  assert.deepEqual(t[1].groups[1].items.slice(3), [{ type: "ovr", from: 81, to: 83 }, { type: "dev", from: 2, to: 3 }]);
  assert.deepEqual(t[1].groups[2].items, [{ type: "ovr", from: 83, to: 84 }]);
  assert.deepEqual(t[2].groups.map((g) => g.items.map((i) => i.type)), [["rating", "position"]]);
  assert.deepEqual(t[0].groups, [{ at: "2027-12-23T02:00:00.000Z", items: [{ type: "ovr", from: 84, to: 80 }] }]);
});

test("an offseason week sorts after the same year's season weeks; nothing saved gives an empty timeline", () => {
  const t = playerTimeline(7, [row(3), { ...row(1), wk_stage: 2, wk_title: "Offseason" }, row(22)], []);
  assert.deepEqual(t.map((w) => w.wk.title), ["Offseason", "Week 22", "Week 3"]);
  assert.deepEqual(playerTimeline(7, [], []), []);
});

// ---------- by league year ----------

const yrow = (year: number, week: number, at: string | null, over: Partial<ChangeRow> = {}): ChangeRow => ({ ...row(week, at as string, over), wk_year: year });
const yev = (kind: TxEvent["kind"], year: number, week: number, at: string | null, over: Partial<TxEvent> = {}): TxEvent => ({ ...ev(kind, week, at, over), wk: wk(week, 1, year) });

test("years: the ones he has changes in, newest first; the default is the newest; a bad or unknown year falls back to it", () => {
  const t = playerTimeline(7, [yrow(2028, 2, "2028-01-02T00:00:00Z", { ratings: [{ k: "speedRating", from: 80, to: 81 }] })], [
    yev("rating", 2027, 20, "2027-12-02T00:00:00.000Z", { change: [80, 82] }), yev("dev", 2029, 1, "2029-01-02T00:00:00.000Z", { change: [0, 1] }),
    yev("rating", 2027, 3, "2027-09-02T00:00:00.000Z", { change: [78, 80] }),
  ]);
  const years = playerYears(t);
  assert.deepEqual(years, [2029, 2028, 2027]);
  assert.equal(pickYear(years), 2029);
  assert.equal(pickYear(years, "2027"), 2027);
  assert.equal(pickYear(years, "2031"), 2029);
  assert.equal(pickYear(years, "abc"), 2029);
  assert.equal(pickYear(years, ""), 2029);
  assert.equal(pickYear([], "2027"), null);
  assert.deepEqual(playerYears([]), []);
});

test("filtering to a year keeps only that year's weeks, in the same order", () => {
  const t = playerTimeline(7, [yrow(2027, 3, "2027-09-02T00:00:00Z"), yrow(2028, 3, "2028-09-02T00:00:00Z"), yrow(2028, 9, "2028-10-02T00:00:00Z")].map((r) => ({ ...r, ratings: [{ k: "speedRating", from: 1, to: 2 }] })), []);
  assert.deepEqual(weeksInYear(t, 2028).map((w) => [w.wk.year, w.wk.week]), [[2028, 9], [2028, 3]]);
  assert.deepEqual(weeksInYear(t, 2027).map((w) => w.wk.year), [2027]);
  assert.deepEqual(weeksInYear(t, 2030), []);
});

test("year summary: first from to last to over the year; a rating that ends where it began is left out; biggest net move first", () => {
  const rows = [
    yrow(2028, 1, "2028-01-02T00:00:00Z", { ratings: [{ k: "speedRating", from: 80, to: 82 }, { k: "staminaRating", from: 70, to: 75 }, { k: "awareRating", from: 60, to: 61 }], traits: [{ k: "clutchTrait", from: 0, to: 1 }] }),
    yrow(2028, 5, "2028-02-02T00:00:00Z", { ratings: [{ k: "speedRating", from: 82, to: 85 }, { k: "staminaRating", from: 75, to: 70 }, { k: "strengthRating", from: 50, to: 58 }] }),
    yrow(2028, 12, "2028-04-02T00:00:00Z", { ratings: [{ k: "speedRating", from: 85, to: 86 }, { k: "awareRating", from: 61, to: 63 }], traits: [{ k: "clutchTrait", from: 1, to: 0 }, { k: "qBStyleTrait", from: 1, to: 2 }] }),
    yrow(2029, 1, "2029-01-02T00:00:00Z", { ratings: [{ k: "speedRating", from: 86, to: 60 }] }), // next year: not in this one
  ];
  const t = weeksInYear(playerTimeline(7, rows, []), 2028);
  assert.deepEqual(yearSummary(t), [
    { type: "rating", k: "strengthRating", from: 50, to: 58 },
    { type: "rating", k: "speedRating", from: 80, to: 86 },
    { type: "rating", k: "awareRating", from: 60, to: 63 },
    { type: "trait", k: "qBStyleTrait", from: 1, to: 2 },
  ]); // stamina went up and back (net zero) and the clutch trait came and went: both left out
});

test("year summary: an ability gained then lost in the same year is left out; one gained and kept, a tier move and a loss stay", () => {
  const rows = [
    yrow(2028, 1, "2028-01-02T00:00:00Z", { abilities: [{ title: "Gone Again", from: null, to: "Bronze" }, { title: "Kept", from: null, to: "Silver" }, { title: "Climbs", from: "Bronze", to: "Silver" }, { title: "Dropped", from: "Gold", to: null }] }),
    yrow(2028, 8, "2028-03-02T00:00:00Z", { abilities: [{ title: "Gone Again", from: "Bronze", to: null }, { title: "Climbs", from: "Silver", to: "Gold" }, { title: "Kept", from: "Silver", to: "Gold" }] }),
    yrow(2028, 9, "2028-03-09T00:00:00Z", { abilities: [{ title: "Climbs", from: "Gold", to: "Silver" }] }), // back down to Silver: still a net rise from Bronze
  ];
  assert.deepEqual(yearSummary(playerTimeline(7, rows, [])), [
    { type: "ability", title: "Kept", from: null, to: "Gold" },
    { type: "ability", title: "Climbs", from: "Bronze", to: "Silver" },
    { type: "ability", title: "Dropped", from: "Gold", to: null },
  ]);
  assert.deepEqual(yearSummary(playerTimeline(7, [yrow(2028, 1, "2028-01-02T00:00:00Z", { abilities: [{ title: "A", from: "Gold", to: "Silver" }] }), yrow(2028, 2, "2028-01-09T00:00:00Z", { abilities: [{ title: "A", from: "Silver", to: "Gold" }] })], [])), []);
});

test("year summary with log events only (no saved rows): overall, development and position still read, in time order, and a missing time keeps week order", () => {
  const events = [
    yev("rating", 2027, 12, "2027-11-02T00:00:00.000Z", { change: [84, 88] }),
    yev("rating", 2027, 2, "2027-09-05T00:00:00.000Z", { change: [80, 84] }),
    yev("rating", 2027, 1, null, { change: [79, 80] }), // imported, no time, earliest week
    yev("dev", 2027, 12, "2027-11-02T00:00:00.000Z", { change: [1, 2] }),
    yev("position", 2027, 2, "2027-09-05T00:00:00.000Z", { move: ["WR", "TE"] }),
    yev("rating", 2028, 1, "2028-09-05T00:00:00.000Z", { change: [88, 70] }), // another year
  ];
  const t = playerTimeline(7, [], events);
  assert.deepEqual(yearSummary(weeksInYear(t, 2027)), [
    { type: "ovr", from: 79, to: 88 },
    { type: "dev", from: 1, to: 2 },
    { type: "position", from: "WR", to: "TE" },
  ]);
  // overall that came back to where it started is left out
  assert.deepEqual(yearSummary(weeksInYear(playerTimeline(7, [], [yev("rating", 2027, 2, "2027-09-05T00:00:00.000Z", { change: [80, 84] }), yev("rating", 2027, 9, "2027-10-05T00:00:00.000Z", { change: [84, 80] })]), 2027)), []);
});

test("year summary: saved rows and the log are read on their own, so a year with overall but no rating detail still has its overall", () => {
  const t = weeksInYear(playerTimeline(7, [yrow(2028, 4, "2028-02-02T00:00:00Z", { ratings: [{ k: "speedRating", from: 80, to: 83 }] })], [yev("rating", 2028, 9, "2028-03-02T00:00:00.000Z", { change: [80, 85] })]), 2028);
  assert.deepEqual(yearSummary(t).map((i) => i.type), ["ovr", "rating"]);
});

test("sync times print in Eastern time like the Discord footers", () => {
  assert.equal(syncTime("2027-12-21T02:14:00.000Z").replace(/\u202f/g, " "), "Dec 20, 9:14 PM ET"); // some ICU builds put a narrow no-break space before PM
});

// ---------- Discord stays the same ----------

// ---------- corrected ability tiers ----------

test("a rating crossing a tier line is an ability tier change even though EA still says the old tier", () => {
  const raw = changeRows(TIERS_PREV, TIERS_NEXT).find((r) => r.player_id === 6);
  assert.ok(raw); // only ratings moved on the raw tiers
  assert.deepEqual(raw?.abilities, []);
  const fixed = changeRows(withCorrectedAbilityTiers(TIERS_PREV), withCorrectedAbilityTiers(TIERS_NEXT)).find((r) => r.player_id === 6);
  assert.deepEqual(fixed?.abilities, [{ title: "3rd Down Threat", from: "Bronze", to: "Silver" }]);
});

test("an X-Factor ability stays X-Factor across two syncs however EA reports its tier or the dev trait", () => {
  const prev = withCorrectedAbilityTiers(TIERS_PREV), next = withCorrectedAbilityTiers(TIERS_NEXT);
  const tier = (d: typeof prev) => d.players.find((p) => p.id === 7)!.abilities[0].tier;
  assert.equal(tier(prev), "X-Factor");
  assert.equal(tier(next), "X-Factor");
  assert.equal(changeRows(prev, next).find((r) => r.player_id === 7), undefined);
  // what the raw diff would have said
  assert.deepEqual(changeRows(TIERS_PREV, TIERS_NEXT).find((r) => r.player_id === 7)?.abilities, [{ title: "Bazooka", from: "Bronze", to: "X-Factor" }]);
});

test("correcting tiers works on copies: the build that gets saved keeps EA's tiers", () => {
  const before = JSON.stringify(TIERS_NEXT);
  const fixed = withCorrectedAbilityTiers(TIERS_NEXT);
  assert.equal(JSON.stringify(TIERS_NEXT), before);
  assert.equal(fixed.players.find((p) => p.id === 6)!.abilities[0].tier, "Silver");
  assert.equal(TIERS_NEXT.players.find((p) => p.id === 6)!.abilities[0].tier, "Bronze");
});

test("Discord's ability lines use the corrected tiers", () => {
  const o = { appUrl: "https://x.test", slug: "t", leagueName: "Test League", trade: null };
  const raw = transactionPosts(TIERS_PREV, TIERS_NEXT, o).abilities;
  assert.equal(raw?.map((m) => m.embeds![0].description).join("\n").includes("3rd Down Threat"), false);
  const fixed = transactionPosts(withCorrectedAbilityTiers(TIERS_PREV), withCorrectedAbilityTiers(TIERS_NEXT), o).abilities;
  assert.deepEqual(fixed?.map((m) => m.embeds![0].description), ["[**Test Player6**](https://x.test/l/t/players/6) (TE, AAA, 86): 🔁 3rd Down Threat: Bronze → Silver"]);
});

test("the Discord Transactions posts print exactly what they did before the diff was shared", () => {
  // run the way the worker runs it (corrected tiers); this fixture has no slots, so nothing changes
  const out = transactionPosts(withCorrectedAbilityTiers(PREV), withCorrectedAbilityTiers(NEXT), { appUrl: "https://x.test", slug: "t", leagueName: "Test League", trade: null });
  const text = (k: "abilities" | "ratingsUp" | "ratingsDown") => (out[k] || []).map((m) => m.embeds![0].description);
  const footerOf = (ms: { embeds?: { footer?: { text: string } }[] }[] | undefined) => ms?.map((m) => ({ text: m.embeds![0].footer!.text.replace(/\u202f/g, " ") }));
  const footer = { text: "Test League · 2027 Week 15 · sync of Dec 21, 8:30 PM ET" };
  assert.deepEqual(footerOf(out.abilities), [footer]);
  assert.deepEqual(text("abilities"), [
    "[**Test Player1**](https://x.test/l/t/players/1) (WR, AAA, 83): 🔁 Pocket Deadeye: Silver → Gold · ➕ Brand New (Silver) · ➕ Mystery · ➖ Bruiser (Gold)",
  ]);
  assert.deepEqual(text("ratingsUp"), [
    "⬆️ [**Test Player1**](https://x.test/l/t/players/1) (WR, AAA, 83) **81→83 OVR**\n  CTH 60→70, TAK 60→68, PRS 60→67, STA 70→77, JMP 60→66, ZCV 60→65, CAR 60→64, ACC 60→63, +3 more · traits: QB Style 2→3, ➕ Clutch\n⬆️ [**Test Player4**](https://x.test/l/t/players/4) (WR, AAA, 76) **75→76 OVR**\n  SPD 60→61",
  ]);
  assert.deepEqual(text("ratingsDown"), [
    "⬇️ [**Test Player2**](https://x.test/l/t/players/2) (WR, AAA, 87) **90→87 OVR**\n  CTH 88→85\n↘️ [**Test Player1**](https://x.test/l/t/players/1) (WR, AAA, 83)\n  SPD 91→89 · traits: ➖ High Motor",
  ]);
  assert.equal(out.ratingsUp?.[0].embeds![0].title, "📈 Ratings & traits up");
  assert.deepEqual(footerOf(out.ratingsUp), [footer]);
});
