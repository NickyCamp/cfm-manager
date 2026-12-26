// Did an applied store use show up in Madden? (Nick, 2026-12-16, store rebuild phase 5.) An admin applies a use by hand and taps Applied; after
// the next league sync(s) the synced ratings are compared with a snapshot of the players taken before, and the posts say "Confirmed in
// Madden" or "Not seen in Madden yet". Pure: no Discord, no database; the cron wires it in verifyRun.ts.
//
// What counts as matched (ratings can also move on their own, from progression, so every check is "at least"):
//  - OTA: each rating the use raised is now at least min(before + points, the season's rating cap). A use split across two players is checked
//    per player.
//  - A rating whose target isn't above the snapshot's value (already at the cap, or the use only makes up what an earlier one took off) would read
//    the same without the use: it never confirms. A player with no rating or weight that can show the use is "can't check".
//  - Steroid: Throw Power +1, or Speed, Acceleration, Agility, Change of Direction and Jumping each +1 (capped at 99).
//  - Bulking Diet: Strength +2 (capped at 99). Speed -1 and the weight aren't checked: progression can hide a 1-point drop (the weight is in the synced data, but the store never checked it).
//  - Dev upgrade: the dev trait RISE to the upgrade's target or higher, from the trait in the snapshot (no snapshot, or a trait that was already at
//    the target before: "can't check", since a rise can't be told).
//  - A redemption's Mini Steroid / Special Bulk: Acceleration, Agility, Change of Direction and Jumping +1 per Mini, Strength +2 per Bulk (capped
//    at 99), and the weight +10 per Bulk when the data had a weight both times.
//  - Anything else (customization, amnesty): it can't be seen in the synced data, so it isn't checked ("can't be checked automatically").
//  - A player who is gone or isn't in the synced data: "can't check".
//  - Uses stack, in the order they were made: a use must show on top of the member's earlier uses on the same player, store and redeemed (two
//    Mini Steroids on ACC 80: the second expects 82), so one synced rise confirms only the uses it covers.
//    When the posts' exact numbers are certain (boostText.ts startsOf), each target is their after-value: what the admin was told to type.
//    Otherwise the floor is worked out from the use's snapshot and the earlier uses, applied or still waiting: the snapshot or their running
//    total, whichever is higher (a rise the snapshot already holds isn't counted twice), never more than the snapshot plus what they add. What
//    they take off comes off only for applied ones (a waiting one can't have happened in Madden yet), and not again when the snapshot already
//    shows it. The rating saved with an OTA (details.from: what was promised when it was used) holds the floor up where the snapshot is behind,
//    unless a use it counted has since been cancelled or flagged (verifyRun.ts). A cancelled earlier use is never counted, nor is one already
//    flagged "not matched" or that can't be checked: it would flag every later use too. When earlier uses alone have taken everything the use
//    raises to the cap (or given its dev step), nothing shows it: not matched.
// Only syncs that finished AFTER the use was applied count; it is checked at most MAX_CHECKS times, or for MAX_DAYS days, then flagged.
import { RATING_KEYS } from "@/lib/league/ratings";
import type { Player } from "@/lib/league/types";
import { MINI_OR_BULK_KEY, SPECIAL_BULK } from "@/lib/redemptions/specials";
import { DEV_NAMES, RATING_KEY, boostOf, devTarget, effectOfUse, type UseDetails } from "./eligibility";
import { DEV_STEPS, TOP_DEV } from "./catalogDoc/codes";
import { DEFAULT_CATALOG } from "./catalogDoc/defaults";
import { chosen } from "./catalogDoc/lookup";
import type { Catalog, ItemEffect } from "./catalogDoc/types";

/** Checked at most this many syncs after the use was applied, or for this many days (whichever ends first), then flagged "not matched". */
export const MAX_CHECKS = 3;
export const MAX_DAYS = 7;
const DAY = 86_400_000;

/** The note when the window ran out without a (new) sync to compare: says how many syncs were seen when some were. */
export const expireNote = (checks: number): string => checks > 0
  ? `Not seen in Madden after ${checks} sync${checks === 1 ? "" : "s"}, and no newer sync finished within ${MAX_DAYS} days of it being applied.`
  : `No league sync finished within ${MAX_DAYS} days of it being applied, so it couldn't be compared.`;

/** Every rating code the checks read, with the synced rating it comes from. */
export const VERIFY_CODES: Record<string, string> = RATING_KEY;

/** What a player was like at one moment: the dev trait, the ratings the checks read (by code) and the weight in lbs (absent when the data has none,
 *  and in snapshots saved before it was recorded). `read`: the ratings and weight were read again while the use waited (follow.ts), from the data
 *  pulled then. */
export type PlayerSnap = { dev: number; r: Record<string, number>; wt?: number; read?: string };
/** The players of a use before it was applied. `at`: when it was taken: "use" when the member used the item, "applied" when the use predates this check and
 *  the admin tapped Applied (the ratings are then the last synced ones at that moment). */
export type Snapshot = {
  at: "use" | "applied"; players: Record<string, PlayerSnap>; /** When the data it was read from was pulled from EA (missing on older ones). */ pulledAt?: string;
  // the rest is follow.ts's, for a use still waiting
  /** Ratings that read as already boosted after a sync, by player and code (or "wt"): the value seen. The numbers aren't updated; the post warns. */
  looks?: Record<string, Record<string, number>>;
  /** The sync (leagues.last_synced_at) these were last compared with. */
  sync?: string;
  /** The queue post still has to be drawn again: tries left. */
  redraw?: number;
};

/** When the data holding a player's snapshot values was pulled (undefined: not recorded). */
export const readAt = (s: Snapshot | null | undefined, playerId: string): string | undefined => s?.players[playerId]?.read ?? s?.pulledAt;

/** A synced player as the checks read him: the dev trait and each rating by code. */
export function snapOf(p: Pick<Player, "dev" | "ratings"> & Partial<Pick<Player, "weight">>): PlayerSnap {
  const r: Record<string, number> = {};
  for (const [code, key] of Object.entries(VERIFY_CODES)) {
    const v = p.ratings?.[RATING_KEYS.indexOf(key as (typeof RATING_KEYS)[number])];
    if (typeof v === "number") r[code] = v;
  }
  return { dev: p.dev, r, ...(p.weight ? { wt: p.weight } : {}) };
}

/** The snapshot of these players (by id) from the synced league data. Players not in the data are left out. */
export function snapshotOf(players: Player[], ids: string[], at: Snapshot["at"], pulledAt?: string | null): Snapshot {
  const out: Record<string, PlayerSnap> = {};
  for (const id of ids) { const p = players.find((x) => String(x.id) === id && !x.gone); if (p) out[id] = snapOf(p); }
  return { at, players: out, ...(pulledAt ? { pulledAt } : {}) };
}

/** Can the synced data show this item at all? Everything but the ones an admin does as written. `details`: the use's, for the effect it
 *  was stored with. */
export function isCheckable(itemKey: string, catalog: Catalog = DEFAULT_CATALOG, details?: UseDetails | null): boolean {
  if (itemKey === MINI_OR_BULK_KEY) return true;
  const effect = effectOfUse(itemKey, details, catalog);
  return effect != null && effect.kind !== "manual";
}

export type Verdict =
  | { state: "confirmed" }
  | { state: "not_matched"; why: string[] }
  | { state: "cant_check"; why: string };

const MAX_RATING = 99;
/** A number per player id and rating code. */
export type PlayerRatings = Record<string, Record<string, number>>;
/** What the earlier uses changed, as a "not seen" note says it. */
const fromEarlier = (n: number) => (n ? `${n > 0 ? "+" : ""}${n} from earlier items, ` : "");

/** What a use should have raised for one player, by rating code. */
export function riseOf(itemKey: string, details: UseDetails, playerId: string, catalog: Catalog): Record<string, number> {
  const effect = effectOfUse(itemKey, details, catalog);
  if (effect?.kind === "points") return details.add?.[playerId] ?? {};
  // a loss (the Bulking Diet's speed) is in here too; only the rises are compared
  return boostOf(itemKey, details, effect);
}
/** The highest a use can have taken a rating: an OTA under a season cap stops at `cap`, everything else at the highest there is. */
const ceilingOf = (effect: ItemEffect | undefined, cap: number): number => (effect?.kind === "points" && effect.seasonCap ? cap : MAX_RATING);
/** The weight a use should have added. Checked for a Special Bulk, and for a fixed boost that says so (the store's Bulking Diet doesn't). */
function weightRise(itemKey: string, details: UseDetails, catalog: Catalog): number {
  const effect = effectOfUse(itemKey, details, catalog), units = details.units;
  if (units) {
    if (effect?.kind === "fixed") return effect.choices.reduce((n, c) => n + (c.checkWeight ? (c.weight ?? 0) * (units[c.key as keyof typeof units] ?? 0) : 0), 0);
    return itemKey === MINI_OR_BULK_KEY ? SPECIAL_BULK.weight * units.bulk : 0;
  }
  const choice = effect?.kind === "fixed" ? chosen(effect, details.choice) : undefined;
  return choice?.checkWeight ? choice.weight ?? 0 : 0;
}

/** An earlier use as stacking reads it. `cap`: the rating cap if it is an OTA. `applied`: an admin has tapped Applied, so what it takes off
 *  can have happened. */
export type EarlierUse = { itemKey: string; details: UseDetails; before: Snapshot | null; cap: number; applied?: boolean;
  /** A refunded earlier use whose rise the later use's snapshot can still hold, though it has been taken back off in Madden: "certain" (a
   *  sync saw it before the later use was made), "maybe" (it can't be told). Its rise comes off the floor; only a certain one also lowers
   *  what the rating reads without the later use (so a maybe can't make the check confirm). */
  undone?: "certain" | "maybe";
  /** With `undone`: when the refund was applied in Madden. A fall it put back counts only when that was after the later use's snapshot was
   *  pulled (before it, the snapshot already holds the restore); unknown: it may or may not, so it only stops a confirm. */
  undoneAt?: string | null };

/** The uses a later one stacks on, out of `others`: made before it, and waiting or applied (not cancelled). Left out: one flagged "not matched" (an
 *  admin has it) or that can't be checked, and one already seen in Madden by a sync that finished before the later one was made (the later one's
 *  "before" holds it). */
export function earlierRedeemed<T extends { messageId: string; usedAt: string; status: string; verifyState: VerifyState | null; verifySyncAt: string | null }>(use: { messageId: string; usedAt: string }, others: readonly T[]): T[] {
  const at = Date.parse(use.usedAt);
  const order = (a: { messageId: string; usedAt: string }, b: { messageId: string; usedAt: string }) => Date.parse(a.usedAt) - Date.parse(b.usedAt) || a.messageId.localeCompare(b.messageId);
  return others
    .filter((o) => (o.status === "pending" || o.status === "applied") && order(o, use) < 0
      && o.verifyState !== "not_matched" && o.verifyState !== "cant_check"
      && !(o.verifyState === "confirmed" && o.verifySyncAt && Date.parse(o.verifySyncAt) <= at))
    .sort(order);
}

/** Where a value must at least stand before a use, given the earlier uses on the player: each rise goes on top of what it started from or of the
 *  total so far, whichever is higher, but the whole is never more than `own` plus the rises (a rating that has dropped since an earlier use was
 *  made). What applied ones take off comes off, as far as `own` doesn't show it already. `own`: the later use's own "before", which is also the
 *  answer when nothing came earlier. */
function standing(earlier: readonly EarlierUse[], playerId: string, own: number, of: (e: EarlierUse) => { rise: number; from: number | undefined; cap: number }): number {
  let total = -Infinity, rises = 0, losses = 0, low = Infinity;
  for (const e of earlier) {
    if (e.undone || !e.details.players?.some((x) => x.id === playerId)) continue;
    const { rise, from, cap } = of(e);
    // `low`: where the losses leave the value, going by what each one started from
    if (rise < 0 && e.applied) { losses += rise; low = Math.min(low, from ?? own) + rise; }
    if (!(rise > 0)) continue;
    rises += rise;
    const start = Math.max(total, from ?? own);
    total = Math.max(start, Math.min(start + rise, cap));
  }
  return Math.max(own, Math.min(total, own + rises)) + Math.max(losses, Math.min(0, low - own));
}

/** What the refunded earlier uses (EarlierUse.undone) changed back on one value, split by how sure that is: a rise taken back off (`certain`,
 *  `maybe`) and a fall put back (`restored`, `restoredMaybe`: a Bulking Diet's SPD -1 refunded raises SPD again, which must not pass for a
 *  later boost). */
function undoneOf(earlier: readonly EarlierUse[], playerId: string, riseIn: (e: EarlierUse) => number, pulledAt: string | null | undefined): { certain: number; maybe: number; restored: number; restoredMaybe: number } {
  const out = { certain: 0, maybe: 0, restored: 0, restoredMaybe: 0 };
  const pulled = pulledAt ? Date.parse(pulledAt) : NaN;
  for (const e of earlier) {
    if (!e.undone || !e.details.players?.some((x) => x.id === playerId)) continue;
    const rise = riseIn(e);
    if (rise > 0) out[e.undone] += rise;
    else if (rise < 0) {
      const at = e.undoneAt ? Date.parse(e.undoneAt) : NaN;
      // put back before the snapshot was pulled: the snapshot holds it already
      if (!Number.isNaN(at) && !Number.isNaN(pulled) && at <= pulled) continue;
      out[e.undone === "certain" && !Number.isNaN(at) && !Number.isNaN(pulled) ? "restored" : "restoredMaybe"] -= rise;
    }
  }
  return out;
}

/** The dev trait the earlier uses on a player have taken him to; -1: none of them was a dev upgrade. `own`: the later use's "before". */
function devStanding(earlier: readonly EarlierUse[], playerId: string, own: number, catalog: Catalog): number {
  let at = -1;
  for (const e of earlier) {
    const rule = effectOfUse(e.itemKey, e.details, catalog);
    if (rule?.kind !== "dev" || !e.details.players?.some((x) => x.id === playerId)) continue;
    // one starting trait has one result; several go a step up from where he stood
    const to = rule.from.length === 1 ? DEV_STEPS.indexOf(rule.from[0]) + 1 : Math.min(Math.max(at, e.before?.players[playerId]?.dev ?? own) + 1, TOP_DEV);
    at = Math.max(at, to);
  }
  return at;
}

/**
 * Compares what the use should have done with the players now. `before`: the snapshot (null: none). `cap`: the OTA rating cap of the season the use was
 * made in (99 for a redeemed item used with no season calendar). `earlier`: the uses it stacks on (earlierRedeemed). `now`: each player of the use by id as the latest sync has him, or null when he is gone or missing.
 * `known.certain`: player id -> rating code (or "wt") -> where it stands before this use, when the posts' exact numbers are certain (boostText.ts
 * startsOf); it replaces the floor worked out from `earlier`. `known.promised`: player id -> rating code -> the rating saved with the use, where
 * it can be trusted: the floor is never below it.
 */
export function verifyUse(itemKey: string, details: UseDetails, before: Snapshot | null, cap: number, now: Record<string, PlayerSnap | null>, earlier: readonly EarlierUse[] = [], catalog: Catalog = DEFAULT_CATALOG, known: { certain?: PlayerRatings; promised?: PlayerRatings } = {}): Verdict {
  if (!isCheckable(itemKey, catalog, details)) return { state: "cant_check", why: "This item can't be checked automatically (it isn't in the synced data)." };
  const players = details.players || [];
  if (!players.length) return { state: "cant_check", why: "The use has no players recorded." };
  for (const p of players) {
    if (!now[p.id]) return { state: "cant_check", why: `${p.name} isn't on a roster in the synced data any more.` };
  }
  const effect = effectOfUse(itemKey, details, catalog);
  const rule = effect?.kind === "dev" ? effect : null;
  const missed: string[] = [];
  const noBefore: string[] = [];
  for (const p of players) {
    const after = now[p.id]!;
    const was = before?.players[p.id];
    const name = `${p.name} (${p.position})`;
    if (rule) {
      // a rise from the trait recorded before: without it (or with a trait that was already at the target) "at least the target" proves nothing
      if (!was || typeof was.dev !== "number") { noBefore.push(`${name}: no earlier dev trait was recorded`); continue; }
      // one starting trait: the upgrade's own target; several: one step up from where he was
      const to = rule.from.length === 1 ? DEV_STEPS.indexOf(rule.from[0]) + 1 : devTarget(rule, was.dev) ?? TOP_DEV;
      if (was.dev >= to) { noBefore.push(`${name}: was already ${DEV_NAMES[was.dev] ?? "at that trait"} before, so a rise can't be told`); continue; }
      // the trait the earlier uses have taken him to: this one has to show on top of it
      const held = devStanding(earlier, p.id, was.dev, catalog);
      if (held >= (rule.from.length === 1 ? to : TOP_DEV)) { missed.push(`${name}: an earlier upgrade already accounts for ${DEV_NAMES[held] ?? "that trait"}, so nothing shows this one`); continue; }
      const want = rule.from.length === 1 ? to : Math.max(to, held + 1);
      if (after.dev < want || after.dev <= was.dev) missed.push(`${name}: dev trait isn't up yet (${DEV_NAMES[after.dev] ?? "?"}, expected ${DEV_NAMES[want] ?? "higher"})`);
      continue;
    }
    // what each rating should have risen by
    const codes = Object.entries(riseOf(itemKey, details, p.id, catalog)).filter(([, n]) => Number.isFinite(n) && n > 0);
    // a boost can be weight alone, so that is looked at before giving up (a weight is only compared when both readings have one)
    const lbs = weightRise(itemKey, details, catalog);
    if (!codes.length && !(lbs > 0 && was?.wt && after.wt)) { noBefore.push(`${name}: ${lbs > 0 ? "no weight to compare" : "nothing to compare"}`); continue; }
    // the ratings the earlier uses alone have taken to the cap: nothing of this use can show in them
    const full: string[] = [];
    let open = 0;
    /** Is some rating, or the weight, up to a value it wouldn't read without this use? */
    let shows = false;
    const missedBefore = missed.length, unsureBefore = noBefore.length;
    for (const [code, pts] of codes) {
      // the snapshot; without one only the rating saved with an OTA, which may count a use cancelled since (so it never flags, below)
      const b = was?.r[code] ?? details.from?.[p.id]?.[code];
      if (typeof b !== "number") { noBefore.push(`${name}: no earlier ${code} rating`); continue; }
      const off = undoneOf(earlier, p.id, (e) => riseOf(e.itemKey, e.details, p.id, catalog)[code] ?? 0, readAt(before, p.id));
      const certainStart = known.certain?.[p.id]?.[code];
      // a rating saved with the use is out of date once the snapshot has been read again
      const floor = certainStart ?? Math.max((was?.read ? undefined : known.promised?.[p.id]?.[code]) ?? -Infinity, standing(earlier, p.id, b, (e) => ({
        rise: riseOf(e.itemKey, e.details, p.id, catalog)[code] ?? 0,
        from: e.before?.players[p.id]?.r[code],
        cap: ceilingOf(effectOfUse(e.itemKey, e.details, catalog), e.cap),
      }))) - off.certain - off.maybe + off.restored;
      // what the rating reads without this use: the snapshot less what was certainly taken back off, plus every fall put back (sure or not),
      // and never below the posts' certain start. A value that reads the same without the use never confirms it
      const without = Math.max(b - off.certain + off.restored + off.restoredMaybe, certainStart ?? -Infinity);
      const ceiling = ceilingOf(effect, cap);
      if (b < ceiling && floor >= ceiling) full.push(`${code} to ${ceiling}`);
      else open++;
      const target = Math.min(floor + pts, ceiling);
      const a = after.r[code];
      if (typeof a !== "number") { noBefore.push(`${name}: ${code} isn't in the synced data`); continue; }
      if (a >= target) { shows ||= target > without; continue; }
      if (typeof was?.r[code] !== "number") noBefore.push(`${name}: no ${code} rating from before to compare`);
      else missed.push(`${name}: ${code} is ${a}, expected at least ${target} (was ${b}, ${fromEarlier(floor - b)}+${pts})`);
    }
    // a Special Bulk's weight is checked (a store Bulking Diet's isn't), and only when both readings have one
    if (lbs > 0 && was?.wt && after.wt) {
      open++;
      const off = undoneOf(earlier, p.id, (e) => weightRise(e.itemKey, e.details, catalog), readAt(before, p.id));
      const certainWt = known.certain?.[p.id]?.wt;
      const floor = certainWt ?? standing(earlier, p.id, was.wt, (e) => ({ rise: weightRise(e.itemKey, e.details, catalog), from: e.before?.players[p.id]?.wt, cap: Infinity })) - off.certain - off.maybe + off.restored;
      if (after.wt < floor + lbs) missed.push(`${name}: weight is ${after.wt} lbs, expected at least ${floor + lbs} (was ${was.wt}, ${fromEarlier(floor - was.wt)}+${lbs})`);
      else shows ||= floor + lbs > Math.max(was.wt - off.certain + off.restored + off.restoredMaybe, certainWt ?? -Infinity);
    }
    if (full.length && !open && missed.length === missedBefore) missed.push(`${name}: earlier uses already account for ${full.join(", ")} (the cap), so nothing shows this one`);
    else if (!shows && missed.length === missedBefore && noBefore.length === unsureBefore) noBefore.push(`${name}: nothing in the synced ratings could show this use (already at the cap, or it only makes up what an earlier item took off)`);
  }
  if (missed.length) return { state: "not_matched", why: missed };
  if (noBefore.length) return { state: "cant_check", why: noBefore.join("; ") };
  return { state: "confirmed" };
}

export type VerifyState = "waiting" | "confirmed" | "not_matched" | "cant_check";

/** The part of a store_uses row the next check needs. */
export type VerifyRow = { appliedAt: string | null; verifyChecks: number; verifySyncAt: string | null };

/**
 * What the cron does with an applied, unverified use after the league's latest sync (`syncedAt`):
 *  - "check": a sync that finished after the use was applied, and not one already counted, is there: compare the ratings;
 *  - "expire": no new sync, but the use has been waiting MAX_DAYS: it is flagged "not matched" without a comparison;
 *  - "skip": nothing to do yet.
 */
export function nextStep(row: VerifyRow, syncedAt: string | null, now: Date): "check" | "expire" | "skip" {
  const applied = row.appliedAt ? Date.parse(row.appliedAt) : NaN;
  if (!Number.isFinite(applied)) return "skip";
  const sync = syncedAt ? Date.parse(syncedAt) : NaN;
  const counted = row.verifySyncAt ? Date.parse(row.verifySyncAt) : -Infinity;
  if (Number.isFinite(sync) && sync > applied && sync > counted && sync <= now.getTime() + 60_000) return "check";
  return now.getTime() - applied >= MAX_DAYS * DAY ? "expire" : "skip";
}

/** After a check that didn't match: is this the last one? (the MAX_CHECKSth sync, or MAX_DAYS since it was applied) */
export function windowOver(row: VerifyRow, now: Date): boolean {
  const applied = row.appliedAt ? Date.parse(row.appliedAt) : NaN;
  return row.verifyChecks + 1 >= MAX_CHECKS || (Number.isFinite(applied) && now.getTime() - applied >= MAX_DAYS * DAY);
}

/** What the posts and the page say about the check, or null for nothing (not checked yet, or an item that can't be). */
export type VerifyInfo = { state: VerifyState | null; checks: number; syncAt: string | null; note: string | null };
export function verifyLine(v: VerifyInfo, date: (iso: string) => string): string | null {
  if (v.state === "confirmed") return `✔ Confirmed in Madden${v.syncAt ? ` (sync ${date(v.syncAt)})` : ""}`;
  if (v.state === "not_matched") return `⚠ Not seen in Madden after ${v.checks > 0 ? `${v.checks} sync${v.checks === 1 ? "" : "s"}` : "a week"}: an admin should check it was applied`;
  if (v.state === "waiting" && v.checks > 0) return "⚠ Not seen in Madden yet";
  if (v.state === "cant_check") return "ℹ Can't be checked automatically";
  return null;
}
