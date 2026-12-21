// Who an item can be used on, and with what details (pure: no Discord, no database, no UnbelievaBoat).
// The site's store checks every use here before anything is taken from a member's inventory (src/lib/store/actions.ts), and the
// page runs the same checks in the browser for quick feedback. The limits per season (how many) are in limits.ts; the OTA
// arithmetic is rules.ts checkOtaUse.
import { ITEM_BY_KEY } from "./items";
import { checkOtaUse, isOtaKey, isOffensiveLine, OTA_ATTRIBUTES, OTA_MAX_PLAYERS, type CapOpts, type OtaAllocation } from "./rules";

/** One player on the member's team, as the checks need him. Ratings are keyed by the OTA attribute codes (AWR, PBK, ...). */
export type PlayerInfo = { id: number; name: string; pos: string; dev: number; ratings: Record<string, number>; /** A dev upgrade from a redemption is waiting for an admin (applyPending): no other dev upgrade goes on him until then. */ grantDevWaiting?: boolean };

/** OTA attribute code -> the EA rating key the league data stores it under (src/lib/league/ratings.ts RATING_KEYS). */
export const OTA_RATING_KEY: Record<string, string> = {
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
export const kindOfUse = (key: string): UseKind => {
  if (isOtaKey(key)) return "ota";
  if (key in DEV_RULES) return "dev";
  if (key === "bulking" || key === "steroid") return "physical";
  if (key === "amnesty") return "amnesty";
  if (key === "rookie_name" || key === "throwing_motion" || key === "long_snapper") return "custom";
  return null;
};

/** A dev upgrade: needs `from`, makes `to`; ol: true = offensive linemen only, false = not for them; qb: true = QBs only, false = not QBs, undefined = any. */
export type DevRule = { from: number; to: number; ol: boolean; qb?: boolean };
export const DEV_RULES: Record<string, DevRule> = {
  ns: { from: 0, to: 1, ol: false },
  ns_ol: { from: 0, to: 1, ol: true },
  sss: { from: 1, to: 2, ol: false },
  sss_ol: { from: 1, to: 2, ol: true },
  ssxf: { from: 2, to: 3, ol: false, qb: false },
  ssxf_ol: { from: 2, to: 3, ol: true },
  ssxf_qb: { from: 2, to: 3, ol: false, qb: true },
};

/** The Steroid's two ways to spend it. */
export const STEROID_CHOICES: Record<string, string> = {
  thp: "+1 Throw Power",
  athletic: "+1 Speed, Acceleration, Agility, Change of Direction and Jumping",
};

/** The same two choices, short (the store guide's catalog). */
export const STEROID_SHORT: Record<string, string> = {
  thp: "+1 THP",
  athletic: "+1 SPD, ACC, AGI, COD, JMP",
};
/** What the Bulking Diet does. */
export const BULKING_EFFECT = "+10 lbs, -1 SPD, +2 STR";

/** Is this one of the Steroid's choices? Own keys only: "constructor", "__proto__" and "toString" are not choices. */
export const isSteroidChoice = (c: unknown): c is string => typeof c === "string" && Object.hasOwn(STEROID_CHOICES, c);
/** What a Steroid choice does, or undefined for anything else. */
export const steroidText = (c: unknown): string | undefined => (isSteroidChoice(c) ? STEROID_CHOICES[c] : undefined);

/** The longest note on a customization item. */
export const NOTE_MAX = 300;

export type UseRequest = {
  /** Player ids; for an OTA also the points per attribute for each. */
  players: { id: number; add?: Record<string, number> }[];
  choice?: string;
  note?: string;
};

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
};

export type UseCheck = { ok: true; details: UseDetails } | { ok: false; errors: string[] };

const isOl = (pos: string) => isOffensiveLine(pos);
const isQb = (pos: string) => pos.trim().toUpperCase() === "QB";

/** A use of the same player that is still waiting for an admin (so his ratings and dev trait in the league data are behind).
 *  `grant`: it is a redeemed item's use (redemption_uses), not a store one. */
export type PendingUse = { itemKey: string; details: UseDetails | null; grant?: boolean };

/**
 * The player as he will be once his waiting site uses are applied in Madden: OTA points added to his ratings, dev upgrades moved up.
 * Without this, two OTAs used before an admin applies the first could both take the same attribute past the season's cap.
 */
export function applyPending(p: PlayerInfo, pending: PendingUse[]): PlayerInfo {
  const out: PlayerInfo = { ...p, ratings: { ...p.ratings } };
  for (const u of pending) {
    const d = u.details;
    if (!d || !d.players?.some((x) => x.id === String(p.id))) continue;
    const rule = DEV_RULES[u.itemKey];
    if (rule) out.dev = Math.max(out.dev, rule.to);
    if (rule && u.grant) out.grantDevWaiting = true;
    const add = d.add?.[String(p.id)];
    // rows saved before codes were normalized may hold "awr": look each up by its normalized code, several spellings added together
    if (add) for (const [attr, pts] of Object.entries(cleanAdd(add))) if (typeof out.ratings[attr] === "number" && Number.isFinite(pts)) out.ratings[attr] += pts;
  }
  return out;
}

const label = (key: string) => ITEM_BY_KEY.get(key)?.label || key;

/** Why a dev upgrade can't go on a player who has one waiting. */
export const devWaitingText = (who: string): string => `${who} already has a dev upgrade waiting for an admin. Wait until it's applied, or pick another player.`;

/**
 * Checks one use of `key` in `season` on players of the member's own team (`roster`: the team's players by id, already adjusted
 * for waiting uses). Returns what is wrong in plain words, or the details to record. The per-season limits are not checked here.
 * `opts.capped: false` drops the OTA caps (rules.ts).
 */
export function checkUse(key: string, season: number, req: UseRequest, roster: Map<number, PlayerInfo>, opts: CapOpts = {}): UseCheck {
  const kind = kindOfUse(key), name = label(key), errors: string[] = [];
  if (!kind) return { ok: false, errors: [`${name} can't be used from the site.`] };
  const wanted = req.players || [];
  const people: PlayerInfo[] = [];
  for (const w of wanted) {
    const p = roster.get(Number(w.id));
    if (!p) { errors.push("That player isn't on your team."); continue; }
    people.push(p);
  }
  if (errors.length) return { ok: false, errors };
  const who = (p: PlayerInfo) => `${p.name} (${p.pos})`;
  const details: UseDetails = { players: people.map((p) => ({ id: String(p.id), name: p.name, position: p.pos })) };

  if (kind === "ota") {
    const allocations: OtaAllocation[] = people.map((p, i) => ({
      playerId: String(p.id), playerName: who(p), position: p.pos, ratings: p.ratings,
      add: cleanAdd(wanted[i].add),
    }));
    const bad = checkOtaUse(key, season, allocations, opts);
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

  if (kind === "dev") {
    const r = DEV_RULES[key];
    if (p.grantDevWaiting) return { ok: false, errors: [devWaitingText(who(p))] };
    if (p.dev !== r.from) errors.push(`${who(p)} is ${DEV_NAMES[p.dev] ?? "unknown"}; ${name} is for ${DEV_NAMES[r.from]} players.`);
    if (r.ol && !isOl(p.pos)) errors.push(`${who(p)} isn't an offensive lineman; ${name} is only for offensive linemen.`);
    if (!r.ol && isOl(p.pos)) errors.push(`${who(p)} is an offensive lineman; use the (OL) version.`);
    if (r.qb === true && !isQb(p.pos)) errors.push(`${who(p)} isn't a quarterback; ${name} is only for quarterbacks.`);
    if (r.qb === false && isQb(p.pos)) errors.push(`${who(p)} is a quarterback; use the (QB) version.`);
  } else if (kind === "physical" && key === "steroid") {
    if (!isSteroidChoice(req.choice)) errors.push("Pick what the Steroid does: +1 Throw Power, or +1 to Speed, Acceleration, Agility, Change of Direction and Jumping.");
    else details.choice = req.choice;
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
export function eligiblePlayers(key: string, roster: PlayerInfo[]): PlayerInfo[] {
  const kind = kindOfUse(key);
  if (kind === "dev") {
    const r = DEV_RULES[key];
    return roster.filter((p) => !p.grantDevWaiting && p.dev === r.from && isOl(p.pos) === r.ol && (r.qb == null || isQb(p.pos) === r.qb));
  }
  if (kind === "ota") return isOtaKey(key) && key.startsWith("ol_") ? roster.filter((p) => isOl(p.pos)) : roster;
  return kind ? roster : [];
}

export { OTA_ATTRIBUTES, OTA_MAX_PLAYERS };
