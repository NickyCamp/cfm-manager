// Two syncs of a tiny league with rating, trait and ability changes, for tests/playerChanges.test.ts.
// Made-up players only.
import { RATING_KEYS } from "../../src/lib/league/ratings";
import type { LeagueData, Player } from "../../src/lib/league/types";

export const ratings = (over: Record<string, number> = {}) => RATING_KEYS.map((k) => over[k] ?? 60);

const contract = { length: 3, yearsLeft: 2, salary: 3_000_000, bonus: 600_000, capHit: 1_800_000, releasePenalty: 100_000, releaseSavings: 1_700_000 };
export const player = (id: number, over: Partial<Player> = {}): Player => ({
  id, team: 1, first: "Test", last: `Player${id}`, pos: "WR", age: 25, ovr: 80, dev: 1, jersey: 10, yearsPro: 3, college: "Nowhere",
  height: 72, weight: 200, draft: { round: 1, pick: 1, year: 2024 }, ps: false, ir: false, injury: 0, contract, abilities: [], ...over,
});

const team = (id: number, abbr: string) => ({ id, abbr, city: abbr, name: abbr, primary: "#000000", secondary: "#ffffff", division: "X", conference: "X", user: "", ovr: 80 });
const league = (pulledAt: string, traitKeys: string[], players: Player[]): LeagueData => ({
  version: 1, builtAt: pulledAt, pulledAt, season: { year: 2027, stage: 1, week: 15, title: "Week 15", secsSinceAdvance: 0 }, weeks: [],
  teams: [team(1, "AAA"), team(2, "BBB")], players, games: [], lines: [], teamGames: [], traitKeys,
}) as unknown as LeagueData;

/** Eleven rating rises (more than the eight Discord lists), a confidence rise, a drop, traits on/off/numeric, and every kind of ability change. */
export const PREV = league("2027-12-21T02:14:00.000Z", ["clutchTrait", "highMotorTrait", "qBStyleTrait", "oldOnlyTrait"], [
  player(1, {
    ovr: 81, dev: 2,
    ratings: ratings({ speedRating: 91, staminaRating: 70, awareRating: 75, confRating: 50, strengthRating: 60 }),
    traits: [0, 1, 2, 1],
    abilities: [{ title: "Pocket Deadeye", tier: "Silver" }, { title: "Bruiser", tier: "Gold" }, { title: "Edge Threat", tier: "Bronze" }],
  }),
  player(2, { ovr: 90, ratings: ratings({ catchRating: 88 }), traits: [1, 1, 1, 1], abilities: [] }),
  player(3, { team: 0, ovr: 70, ratings: ratings({ toughRating: 70 }), traits: [0, 0, 0, 0], abilities: [{ title: "Quick Step", tier: "" }] }),
  player(4, { ovr: 75, ratings: ratings(), traits: [0, 0, 0, 0] }),
  player(5, { ovr: 75, ratings: ratings(), traits: [0, 0, 0, 0] }),
]);

export const NEXT = league("2027-12-22T01:30:00.000Z", ["qBStyleTrait", "clutchTrait", "newTrait", "highMotorTrait"], [
  player(1, {
    ovr: 83, dev: 3,
    ratings: ratings({ speedRating: 89, staminaRating: 77, awareRating: 75, confRating: 58, strengthRating: 61, accelRating: 63, agilityRating: 62, catchRating: 70, carryRating: 64, jumpRating: 66, pressRating: 67, tackleRating: 68, zoneCoverRating: 65, manCoverRating: 61 }),
    traits: [3, 1, 1, 0],
    abilities: [{ title: "Pocket Deadeye", tier: "Gold" }, { title: "Edge Threat", tier: "Bronze" }, { title: "Brand New", tier: "Silver" }, { title: "Mystery", tier: "" }],
  }),
  player(2, { ovr: 87, ratings: ratings({ catchRating: 85 }), traits: [1, 1, 0, 1], abilities: [] }),
  player(3, { team: 0, ovr: 70, ratings: ratings({ toughRating: 72 }), traits: [0, 0, 0, 0], abilities: [] }),
  player(4, { ovr: 76, ratings: ratings({ speedRating: 61 }), traits: [0, 0, 0, 0] }),
  player(5, { ovr: 75, ratings: ratings(), traits: [0, 0, 0, 0], gone: true }),
]);

// ---------- ability tiers (abilityTiers.ts) ----------
const SLOTS = [{ ovr: 0, locked: false, title: "", tier: "" }, { ovr: 70, locked: false, title: "", tier: "" }, { ovr: 80, locked: false, title: "", tier: "" }];
const xfSlots = (title: string, tier: string) => [{ ovr: 0, locked: false, title, tier }, SLOTS[1], SLOTS[2]];
const hold = (id: number, cit: number, release: number) => player(id, {
  pos: "TE", ovr: 86, ratings: ratings({ cITRating: cit, releaseRating: release }), slots: SLOTS, abilities: [{ title: "3rd Down Threat", tier: "Bronze" }],
});
/** Player 6: a tight end holding 3rd Down Threat, which EA calls Bronze on both syncs. Silver needs 87 Catch In Traffic and 86 Release, so his ratings take him past it.
 *  Player 7: a dev 3 quarterback whose X-Factor Bazooka EA reports as Bronze one sync and X-Factor the next, once with the dev trait reading lower (the quirks the corrected tiers must ignore). */
export const TIERS_PREV = league("2027-12-21T02:14:00.000Z", [], [
  hold(6, 80, 80),
  player(7, { pos: "QB", dev: 3, abilities: [{ title: "Bazooka", tier: "Bronze" }], slots: xfSlots("Bazooka", "Bronze"), ratings: ratings() }),
]);
export const TIERS_NEXT = league("2027-12-22T01:30:00.000Z", [], [
  hold(6, 88, 87),
  player(7, { pos: "QB", dev: 2, abilities: [{ title: "Bazooka", tier: "X-Factor" }], slots: xfSlots("Bazooka", "X-Factor"), ratings: ratings() }),
]);
