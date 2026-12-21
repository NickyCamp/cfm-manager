import { test } from "node:test";
import assert from "node:assert/strict";
import { RATING_KEYS } from "../src/lib/league/ratings";
import { changeRows, diffPlayer, missingByCode, playerTimeline, syncTime, type ChangeRow } from "../src/lib/league/playerChanges";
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
