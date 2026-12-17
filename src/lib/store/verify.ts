// Did an applied store use show up in Madden? (Nick, 2026-12-16, store rebuild phase 5.) An admin applies a use by hand and taps Applied; after
// the next league sync(s) the synced ratings are compared with a snapshot of the players taken before, and the posts say "Confirmed in
// Madden" or "Not seen in Madden yet". Pure: no Discord, no database; the cron wires it in verifyRun.ts.
//
// What counts as matched (ratings can also move on their own, from progression, so every check is "at least"):
//  - OTA: each rating the use raised is now at least min(before + points, the season's rating cap). A rating at the cap counts as matched.
//    A use split across two players is checked per player.
//  - Steroid: Throw Power +1, or Speed, Acceleration, Agility, Change of Direction and Jumping each +1 (capped at 99).
//  - Bulking Diet: Strength +2 (capped at 99). Speed -1 and the weight aren't checked: progression can hide a 1-point drop, and the weight isn't in the synced data.
//  - Dev upgrade: the dev trait is now the upgrade's target or higher.
//  - Anything else (customization, amnesty): it can't be seen in the synced data, so it isn't checked ("can't be checked automatically").
//  - A player who is gone or isn't in the synced data: "can't check".
// Only syncs that finished AFTER the use was applied count; it is checked at most MAX_CHECKS times, or for MAX_DAYS days, then flagged.
import { RATING_KEYS } from "@/lib/league/ratings";
import type { Player } from "@/lib/league/types";
import { DEV_RULES, OTA_RATING_KEY, kindOfUse, type UseDetails } from "./eligibility";

/** Checked at most this many syncs after the use was applied, or for this many days (whichever ends first), then flagged "not matched". */
export const MAX_CHECKS = 3;
export const MAX_DAYS = 7;
const DAY = 86_400_000;

/** The other ratings an item changes (the OTA ones are in eligibility.ts OTA_RATING_KEY). */
const PHYSICAL_RATING_KEY: Record<string, string> = {
  THP: "throwPowerRating", SPD: "speedRating", ACC: "accelRating", AGI: "agilityRating", COD: "changeOfDirectionRating", JMP: "jumpRating", STR: "strengthRating",
};
/** Every rating code the checks read, with the synced rating it comes from. */
export const VERIFY_CODES: Record<string, string> = { ...OTA_RATING_KEY, ...PHYSICAL_RATING_KEY };

/** What a player was like at one moment: the dev trait and the ratings the checks read (by code). */
export type PlayerSnap = { dev: number; r: Record<string, number> };
/** The players of a use before it was applied. `at`: when it was taken: "use" when the member used the item, "applied" when the use predates this check and
 *  the admin tapped Applied (the ratings are then the last synced ones at that moment). */
export type Snapshot = { at: "use" | "applied"; players: Record<string, PlayerSnap> };

/** A synced player as the checks read him: the dev trait and each rating by code. */
export function snapOf(p: Pick<Player, "dev" | "ratings">): PlayerSnap {
  const r: Record<string, number> = {};
  for (const [code, key] of Object.entries(VERIFY_CODES)) {
    const v = p.ratings?.[RATING_KEYS.indexOf(key as (typeof RATING_KEYS)[number])];
    if (typeof v === "number") r[code] = v;
  }
  return { dev: p.dev, r };
}

/** The snapshot of these players (by id) from the synced league data. Players not in the data are left out. */
export function snapshotOf(players: Player[], ids: string[], at: Snapshot["at"]): Snapshot {
  const out: Record<string, PlayerSnap> = {};
  for (const id of ids) { const p = players.find((x) => String(x.id) === id && !x.gone); if (p) out[id] = snapOf(p); }
  return { at, players: out };
}

/** Can the synced data show this item at all? */
export function isCheckable(itemKey: string): boolean {
  const kind = kindOfUse(itemKey);
  return kind === "ota" || kind === "dev" || itemKey === "steroid" || itemKey === "bulking";
}

export type Verdict =
  | { state: "confirmed" }
  | { state: "not_matched"; why: string[] }
  | { state: "cant_check"; why: string };

const MAX_RATING = 99;

/**
 * Compares what the use should have done with the players now. `before`: the snapshot (null: none). `cap`: the OTA rating cap of the season the use was
 * made in. `now`: each player of the use by id as the latest sync has him, or null when he is gone or missing.
 */
export function verifyUse(itemKey: string, details: UseDetails, before: Snapshot | null, cap: number, now: Record<string, PlayerSnap | null>): Verdict {
  if (!isCheckable(itemKey)) return { state: "cant_check", why: "This item can't be checked automatically (it isn't in the synced data)." };
  const players = details.players || [];
  if (!players.length) return { state: "cant_check", why: "The use has no players recorded." };
  for (const p of players) {
    if (!now[p.id]) return { state: "cant_check", why: `${p.name} isn't on a roster in the synced data any more.` };
  }
  const rule = DEV_RULES[itemKey];
  const missed: string[] = [];
  const noBefore: string[] = [];
  for (const p of players) {
    const after = now[p.id]!;
    const was = before?.players[p.id];
    const name = `${p.name} (${p.position})`;
    if (rule) {
      if (after.dev < rule.to) missed.push(`${name}: dev trait isn't up yet`);
      continue;
    }
    // what each rating should have risen by
    let want: Record<string, number> = {};
    if (kindOfUse(itemKey) === "ota") want = details.add?.[p.id] ?? {};
    else if (itemKey === "steroid") want = details.choice === "thp" ? { THP: 1 } : details.choice === "athletic" ? { SPD: 1, ACC: 1, AGI: 1, COD: 1, JMP: 1 } : {};
    else if (itemKey === "bulking") want = { STR: 2 };
    const codes = Object.entries(want).filter(([, n]) => Number.isFinite(n) && n > 0);
    if (!codes.length) { noBefore.push(`${name}: nothing to compare`); continue; }
    for (const [code, pts] of codes) {
      // the snapshot first; an OTA's own "from" (the rating when it was used) when the snapshot lacks it
      const b = was?.r[code] ?? details.from?.[p.id]?.[code];
      if (typeof b !== "number") { noBefore.push(`${name}: no earlier ${code} rating`); continue; }
      const target = Math.min(b + pts, kindOfUse(itemKey) === "ota" ? cap : MAX_RATING);
      const a = after.r[code];
      if (typeof a !== "number") { noBefore.push(`${name}: ${code} isn't in the synced data`); continue; }
      if (a < target) missed.push(`${name}: ${code} is ${a}, expected at least ${target} (was ${b}, +${pts})`);
    }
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
