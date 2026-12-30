// Who an item can be used on, and with what details (pure: no Discord, no database, no UnbelievaBoat).
// The site's store checks every use here before anything is taken from a member's inventory (src/lib/store/actions.ts), and the
// page runs the same checks in the browser for quick feedback. The limits per season (how many) are in limits.ts; the OTA
// arithmetic is rules.ts checkOtaUse. What an item is and does comes from a catalog document (the built-in one unless passed).
import { checkOtaUse, isOffensiveLine, OTA_ATTRIBUTES, OTA_MAX_PLAYERS, type CapOpts, type OtaAllocation } from "./rules";
import { MAX_RATING, DEV_STEPS, normPosition } from "./catalogDoc/codes";
import { MINI_OR_BULK_KEY, MINI_STEROID, SPECIAL_BULK } from "../redemptions/specials";
import { DEFAULT_CATALOG } from "./catalogDoc/defaults";
import { byKey, choicePhrase, choiceShort, chosen, devEffect, excludesLine, fixedEffect, isLineOnly, positionAllows, pointsEffect } from "./catalogDoc/lookup";
import type { Catalog, CatalogItem, DevEffect, ItemEffect } from "./catalogDoc/types";

/** One player on the member's team, as the checks need him. Ratings are keyed by the store's rating codes (AWR, PBK, SPD, ...). */
export type PlayerInfo = { id: number; name: string; pos: string; dev: number; ratings: Record<string, number>; /** A dev upgrade from a redemption is waiting for an admin (applyPending): no other dev upgrade goes on him until then. */ grantDevWaiting?: boolean };

/** Rating code -> the EA rating key the league data stores it under (src/lib/league/ratings.ts RATING_KEYS): every code a catalog may name. */
export const RATING_KEY: Record<string, string> = {
  THP: "throwPowerRating", SPD: "speedRating", ACC: "accelRating", AGI: "agilityRating", COD: "changeOfDirectionRating", STR: "strengthRating", JMP: "jumpRating",
  AWR: "awareRating", BRK: "breakTackleRating", BSH: "blockShedRating", BSK: "breakSackRating", CAR: "carryRating", CAT: "catchRating",
  CIT: "cITRating", DAC: "throwAccDeepRating", DRR: "routeRunDeepRating", FMV: "finesseMovesRating", IBK: "impactBlockRating",
  JUK: "jukeMoveRating", LBK: "leadBlockRating", MAC: "throwAccMidRating", MCV: "manCoverRating", MRR: "routeRunMedRating",
  PAC: "playActionRating", PBF: "passBlockFinesseRating", PBK: "passBlockRating", PBP: "passBlockPowerRating", PMV: "powerMovesRating",
  POW: "hitPowerRating", PRS: "pressRating", PUR: "pursuitRating", RBF: "runBlockFinesseRating", RBK: "runBlockRating",
  RBP: "runBlockPowerRating", REC: "playRecRating", REL: "releaseRating", SAC: "throwAccShortRating", SFA: "stiffArmRating",
  SPC: "specCatchRating", SPN: "spinMoveRating", SRR: "routeRunShortRating", STA: "staminaRating", TAK: "tackleRating",
  TOR: "throwOnRunRating", TRK: "truckRating", TUP: "throwUnderPressureRating", ZCV: "zoneCoverRating",
};

export const DEV_NAMES = ["Normal", "Star", "Superstar", "X-Factor"] as const;

/** What kind of form an item needs. */
export type UseKind = "ota" | "dev" | "physical" | "amnesty" | "custom" | null;
export const kindOfUse = (key: string, catalog: Catalog = DEFAULT_CATALOG): UseKind => {
  const effect = byKey(catalog, key)?.effect;
  if (!effect) return null;
  if (effect.kind === "points") return "ota";
  if (effect.kind === "dev") return "dev";
  if (effect.kind === "fixed") return "physical";
  return effect.note ? "custom" : "amnesty"; // "amnesty": done as written on one player, with nothing to say
};

/** A dev upgrade: needs `from`, makes `to`; ol: true = offensive linemen only, false = not for them; qb: true = QBs only, false = not QBs, undefined = any. */
export type DevRule = { from: number; to: number; ol: boolean; qb?: boolean };
const devRule = (e: DevEffect): DevRule => {
  const qb = e.positions?.length === 1 && e.positions[0] === "QB" ? true : e.excludePositions?.includes("QB") ? false : undefined;
  const from = DEV_STEPS.indexOf(e.from[0]);
  return { from, to: from + 1, ol: isLineOnly(e.positions), ...(qb === undefined ? {} : { qb }) };
};
/** The built-in dev upgrades. A catalog's own are read with devTarget and eligiblePlayers. */
export const DEV_RULES: Record<string, DevRule> = Object.fromEntries(DEFAULT_CATALOG.items.flatMap((i) => (i.effect.kind === "dev" ? [[i.key, devRule(i.effect)]] : [])));

/** The trait a player at `dev` goes to with this upgrade, or null when it can't start from there. */
export const devTarget = (effect: DevEffect, dev: number): number | null => (DEV_STEPS[dev] !== undefined && effect.from.includes(DEV_STEPS[dev]) ? dev + 1 : null);

const steroid = fixedEffect(DEFAULT_CATALOG, "steroid")!.choices;
/** The Steroid's two ways to spend it. */
export const STEROID_CHOICES: Record<string, string> = Object.fromEntries(steroid.map((c) => [c.key, c.label]));

/** The same two choices, short (the store guide's catalog). */
export const STEROID_SHORT: Record<string, string> = Object.fromEntries(steroid.map((c) => [c.key, choiceShort(c)]));
/** What the Bulking Diet does. */
export const BULKING_EFFECT = choiceShort(fixedEffect(DEFAULT_CATALOG, "bulking")!.choices[0]);

/** Is this one of the Steroid's choices? Own keys only: "constructor", "__proto__" and "toString" are not choices. */
export const isSteroidChoice = (c: unknown): c is string => typeof c === "string" && Object.hasOwn(STEROID_CHOICES, c);
/** What a Steroid choice does, or undefined for anything else. */
export const steroidText = (c: unknown): string | undefined => (isSteroidChoice(c) ? STEROID_CHOICES[c] : undefined);

/** The longest note on a customization item. */
export const NOTE_MAX = 300;

/** What the calculator showed a stat upgrade adding, sent back with its buy and its use. */
export type BoostExpect = { add: Record<string, number>; weight: number };

export type UseRequest = {
  /** Player ids; for an OTA also the points per attribute for each. */
  players: { id: number; add?: Record<string, number> }[];
  choice?: string;
  note?: string;
  expect?: BoostExpect;
};

export const BOOST_MOVED_TEXT = "That stat upgrade was changed in the store since the plan was made, so this step wasn't done. Plan again to see what it does.";

/** A stat upgrade that no longer does what the plan showed: the choice the request names (the only one, when it has one) adds other
 *  ratings or pounds, or isn't there any more. */
export function boostMoved(item: CatalogItem | undefined, choice: string | undefined, expect: BoostExpect): boolean {
  if (item?.effect.kind !== "fixed") return true;
  const { choices } = item.effect;
  const now = choices.length > 1 ? choices.find((c) => c.key === choice) : choices[0];
  if (!now) return true;
  const same = (add: Record<string, number>) => JSON.stringify(Object.entries(cleanAdd(add)).sort());
  return same(now.add) !== same(expect.add) || (now.weight ?? 0) !== expect.weight;
}

/** What is recorded with a use (store_uses.details), for the admin who applies it in Madden. */
export type UseDetails = {
  players: { id: string; name: string; position: string }[];
  /** OTA: player id -> attribute code -> points. */
  add?: Record<string, Record<string, number>>;
  choice?: string;
  note?: string;
  /** OTA: player id -> attribute code -> the rating before this use (waiting uses already applied), so the admin queue can show "78 → 82". Absent on older rows. */
  from?: Record<string, Record<string, number>>;
  /** The member's team (abbreviation) when the use was made. Absent on older rows. */
  team?: string;
  /** A redemption's Mini Steroid / Special Bulk: how many of each went on the player. */
  units?: { mini: number; bulk: number };
  /** A wheel reward's use (redemptions/wheel.ts): it counts toward no redemption limit. */
  wheel?: boolean;
  /** What the item did when it was used (effectSnapshot). The checks go by this, so a later catalog edit or delete doesn't change an
   *  earlier use. Absent on older rows: see effectOfUse. */
  effect?: ItemEffect;
};

/** The effect to store on a use of `key` (UseDetails.effect), a copy of the item's now. Undefined for a key that isn't in the catalog. */
export function effectSnapshot(key: string, catalog: Catalog = DEFAULT_CATALOG): ItemEffect | undefined {
  const effect = byKey(catalog, key)?.effect;
  return effect ? structuredClone(effect) : undefined;
}

/** What a use of `key` does: as stored with it. A use with nothing stored was made under the built-in rules, so an original item goes by
 *  those whatever the catalog says now; only an item that was never built in is read from the catalog. */
export const effectOfUse = (key: string, details: Pick<UseDetails, "effect"> | null | undefined, catalog: Catalog = DEFAULT_CATALOG): ItemEffect | undefined =>
  details?.effect ?? byKey(DEFAULT_CATALOG, key)?.effect ?? byKey(catalog, key)?.effect;

/** The ratings a fixed boost changes for its player, by code: the stored choice's, or a redemption's Mini Steroid / Special Bulk units
 *  (as the item was when used; the built-in ones for a use with nothing stored). */
export function boostOf(key: string, details: UseDetails, effect: ItemEffect | undefined): Record<string, number> {
  const units = details.units;
  if (!units) return effect?.kind === "fixed" ? chosen(effect, details.choice)?.add ?? {} : {};
  if (effect?.kind !== "fixed" && key !== MINI_OR_BULK_KEY) return {};
  const parts = effect?.kind === "fixed" ? effect.choices : [{ key: "mini", add: MINI_STEROID.add }, { key: "bulk", add: SPECIAL_BULK.add }];
  const want: Record<string, number> = {};
  for (const part of parts) {
    const times = units[part.key as keyof typeof units] ?? 0;
    if (times > 0) for (const [code, n] of Object.entries(part.add)) want[code] = (want[code] ?? 0) + n * times;
  }
  return want;
}

export type UseCheck = { ok: true; details: UseDetails } | { ok: false; errors: string[] };

/** Why a dev upgrade can't go on a player at this position (empty: it can). */
function devPositionErrors(who: string, position: string, item: CatalogItem, e: DevEffect): string[] {
  const name = item.label, p = normPosition(position), line = isOffensiveLine(position), errors: string[] = [];
  const lineOnly = isLineOnly(e.positions), qbOnly = e.positions?.length === 1 && e.positions[0] === "QB";
  const noLine = excludesLine(e.excludePositions), noQb = Boolean(e.excludePositions?.includes("QB"));
  // the built-in upgrades come in versions; a custom item has none to point to
  if (lineOnly && !line) errors.push(`${who} isn't an offensive lineman; ${name} is only for offensive linemen.`);
  if (noLine && line) errors.push(item.builtin ? `${who} is an offensive lineman; use the (OL) version.` : `${who} is an offensive lineman; ${name} isn't for offensive linemen.`);
  if (qbOnly && p !== "QB") errors.push(`${who} isn't a quarterback; ${name} is only for quarterbacks.`);
  if (noQb && p === "QB") errors.push(item.builtin ? `${who} is a quarterback; use the (QB) version.` : `${who} is a quarterback; ${name} isn't for quarterbacks.`);
  // any other list of positions
  if (!errors.length && !positionAllows(position, e.positions, e.excludePositions)) errors.push(`${who} plays ${p || "an unknown position"}; ${name} isn't for that position.`);
  return errors;
}

/** A use of the same player that is still waiting for an admin (so his ratings and dev trait in the league data are behind).
 *  `grant`: it is a redeemed item's use (redemption_uses), not a store one. */
export type PendingUse = { itemKey: string; details: UseDetails | null; grant?: boolean };

/**
 * The player as he will be once his waiting site uses are applied in Madden: OTA points and fixed boosts added to his ratings, dev
 * upgrades moved up. Without this, two OTAs used before an admin applies the first could both take the same attribute past the season's
 * cap.
 */
export function applyPending(p: PlayerInfo, pending: PendingUse[], catalog: Catalog = DEFAULT_CATALOG): PlayerInfo {
  const out: PlayerInfo = { ...p, ratings: { ...p.ratings } };
  for (const u of pending) {
    const d = u.details;
    if (!d || !d.players?.some((x) => x.id === String(p.id))) continue;
    const effect = effectOfUse(u.itemKey, d, catalog);
    const rule = effect?.kind === "dev" ? effect : null;
    // an upgrade with one starting trait has one result, however far the data already is; one with several goes a step up from here
    if (rule) out.dev = Math.max(out.dev, rule.from.length === 1 ? DEV_STEPS.indexOf(rule.from[0]) + 1 : devTarget(rule, out.dev) ?? out.dev);
    if (rule && u.grant) out.grantDevWaiting = true;
    const add = d.add?.[String(p.id)];
    // rows saved before codes were normalized may hold "awr": look each up by its normalized code, several spellings added together
    if (add) for (const [attr, pts] of Object.entries(cleanAdd(add))) if (typeof out.ratings[attr] === "number" && Number.isFinite(pts)) out.ratings[attr] += pts;
    for (const [attr, n] of Object.entries(boostOf(u.itemKey, d, effect))) if (typeof out.ratings[attr] === "number") out.ratings[attr] = Math.min(MAX_RATING, Math.max(0, out.ratings[attr] + n));
  }
  return out;
}

/** Why a dev upgrade can't go on a player who has one waiting. */
export const devWaitingText = (who: string): string => `${who} already has a dev upgrade waiting for an admin. Wait until it's applied, or pick another player.`;

/**
 * Checks one use of `key` in `season` on players of the member's own team (`roster`: the team's players by id, already adjusted
 * for waiting uses). Returns what is wrong in plain words, or the details to record. The per-season limits are not checked here.
 * `opts.capped: false` drops the OTA caps (rules.ts). A turned-off item can still be used by whoever holds one.
 */
export function checkUse(key: string, season: number, req: UseRequest, roster: Map<number, PlayerInfo>, opts: CapOpts = {}, catalog: Catalog = DEFAULT_CATALOG): UseCheck {
  const item = byKey(catalog, key), kind = kindOfUse(key, catalog), name = item?.label || key, errors: string[] = [];
  if (!item || !kind) return { ok: false, errors: [`${name} can't be used from the site.`] };
  const wanted = req.players || [];
  const people: PlayerInfo[] = [];
  for (const w of wanted) {
    const p = roster.get(Number(w.id));
    if (!p) { errors.push("That player isn't on your team."); continue; }
    people.push(p);
  }
  if (errors.length) return { ok: false, errors };
  const who = (p: PlayerInfo) => `${p.name} (${p.pos})`;
  // every use is saved with what the item does today (store and redemption uses both come through here)
  const details: UseDetails = { players: people.map((p) => ({ id: String(p.id), name: p.name, position: p.pos })), effect: effectSnapshot(key, catalog) };

  if (kind === "ota") {
    const allocations: OtaAllocation[] = people.map((p, i) => ({
      playerId: String(p.id), playerName: who(p), position: p.pos, ratings: p.ratings,
      add: cleanAdd(wanted[i].add),
    }));
    const bad = checkOtaUse(key, season, allocations, opts, catalog);
    if (bad.length) return { ok: false, errors: bad };
    details.add = Object.fromEntries(allocations.map((a) => [a.playerId, a.add]));
    const from: Record<string, Record<string, number>> = {};
    for (const a of allocations) {
      const r: Record<string, number> = {};
      for (const code of Object.keys(a.add)) if (typeof a.ratings[code] === "number") r[code] = a.ratings[code];
      if (Object.keys(r).length) from[a.playerId] = r;
    }
    if (Object.keys(from).length) details.from = from;
    return { ok: true, details };
  }

  if (people.length !== 1) return { ok: false, errors: [wanted.length ? `${name} goes on one player.` : `Pick the player for ${name}.`] };
  const p = people[0];

  if (item.effect.kind === "dev") {
    const e = item.effect;
    if (p.grantDevWaiting) return { ok: false, errors: [devWaitingText(who(p))] };
    if (devTarget(e, p.dev) == null) errors.push(`${who(p)} is ${DEV_NAMES[p.dev] ?? "unknown"}; ${name} is for ${e.from.map((s) => DEV_NAMES[DEV_STEPS.indexOf(s)]).join(" or ")} players.`);
    errors.push(...devPositionErrors(who(p), p.pos, item, e));
  } else if (item.effect.kind === "fixed") {
    // with one choice there is nothing to pick, and none is recorded
    const { choices } = item.effect;
    if (choices.length > 1) {
      const pick = choices.find((c) => c.key === req.choice);
      if (!pick) errors.push(`Pick what the ${name} does: ${choices.map(choicePhrase).join(", or ")}.`);
      else details.choice = pick.key;
    }
  } else if (kind === "custom") {
    const note = (req.note || "").trim();
    if (!note) errors.push(`Say what you want done: ${name} needs a note for the admin.`);
    else if (note.length > NOTE_MAX) errors.push(`The note is ${note.length} characters; the most is ${NOTE_MAX}.`);
    else details.note = note;
  }
  return errors.length ? { ok: false, errors } : { ok: true, details };
}

/** An OTA attribute code as the rules and the details know it: trimmed, upper case ("awr " is AWR). */
export const normAttr = (raw: string): string => String(raw).trim().toUpperCase();

/** Points per attribute: codes normalized, the same attribute written twice added together, empty entries dropped and non-numbers kept as
 *  NaN so the OTA check names them. This is also what gets stored, so a waiting use is always found by the same code. */
export function cleanAdd(add: Record<string, number> | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(add || {})) {
    if (v == null || (typeof v === "number" && v === 0)) continue;
    const n = Number(v), key = normAttr(k);
    if (!key) continue;
    out[key] = Number.isFinite(n) && Number.isFinite(out[key] ?? 0) ? (out[key] || 0) + n : NaN;
  }
  return out;
}

/** Which of the member's players an item can go on at all (for the picker; the same rules as checkUse, without the details). */
export function eligiblePlayers(key: string, roster: PlayerInfo[], catalog: Catalog = DEFAULT_CATALOG): PlayerInfo[] {
  const dev = devEffect(catalog, key);
  if (dev) return roster.filter((p) => !p.grantDevWaiting && devTarget(dev, p.dev) != null && positionAllows(p.pos, dev.positions, dev.excludePositions));
  const ota = pointsEffect(catalog, key);
  if (ota) return ota.positions ? roster.filter((p) => positionAllows(p.pos, ota.positions)) : roster;
  return kindOfUse(key, catalog) ? roster : [];
}

export { OTA_ATTRIBUTES, OTA_MAX_PLAYERS };
