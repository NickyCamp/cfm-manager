// A waiting use's "before → after" numbers follow the player (Nick, 2026-12-26): after a sync, the snapshot saved on the use is read again, so
// the posts, the site's queue and the check against Madden all start from the same new values. One case is left alone: a rating that now reads
// what the boost would give looks already applied (an admin typed it in and hasn't tapped Applied), and updating would ask for it twice. Its
// numbers stay and the post says to check Madden. Pure; lib/waitingUses.ts wires it to the database and Discord.
//
// Worked out per player, over every waiting use on him, so stacked uses keep starting from the same values:
//  - "looks already applied": a rating (or the weight) a use changes reads something other than it did, and it is exactly where this use would
//    take it from where its numbers start, or where this one and the waiting uses after it (made before the data was pulled) would. Any one rating
//    is enough. A use applied or refunded between the two pulls that accounts for the value isn't taken for it, unless no check has seen that use
//    in Madden and this one would give the same value; an applied one only if it was made on the same value. Any of them may or may not be in the
//    old value, so this use typed on top of any of them flags too. The flag stays until the rating reads the old value again.
//  - nothing flagged on the player and a rating moved some other way (progression, regression): every waiting use on him is read again.
import type { Player } from "@/lib/league/types";
import { bounded, changesOf, inOrder, isStacked, startsOf } from "./boostText";
import type { Catalog } from "./catalogDoc/types";
import type { QueueRow } from "./queueText";
import { readAt, snapOf, type PlayerSnap, type Snapshot } from "./verify";

const valueOf = (s: PlayerSnap, key: string): number | undefined => (key === "wt" ? s.wt : s.r[key]);
const time = (iso: string | null | undefined) => (iso ? Date.parse(iso) : NaN);

/** The waiting uses whose numbers can follow: they change numbers and have a snapshot from when they were made. In the order made. */
export const followable = (rows: readonly QueueRow[], catalogOf: (row: QueueRow) => Catalog): QueueRow[] =>
  rows.filter((r) => r.status === "pending" && r.before?.at === "use" && isStacked(r, catalogOf(r))).sort(inOrder);

/** What the uses applied or taken back off between the pull of a snapshot's data (`since`) and of the new data (`until`) moved one of a player's
 *  values by, from `base`. One put in before `since` is in the snapshot or never will be, however long it has gone unseen. So may one tapped
 *  Applied later, if the admin typed it first: an applied use counts only if it was itself made on `base` (made on another value, the snapshot
 *  may hold it). `unseen`: some of it is a use no check has seen in Madden. `sums`: what any of them, those left out of `by` too, may add up
 *  to (0 included): for seeing whether this use was typed on top, where leaving one out would miss a flag. It takes those tapped after `until`
 *  as well: one typed before the new data's pull can be tapped after it. */
function movedByOthers(all: readonly QueueRow[], playerId: string, key: string, base: number, since: number, until: number, catalogOf: (row: QueueRow) => Catalog): { by: number; unseen: boolean; sums: number[] } {
  const out = { by: 0, unseen: false };
  const sums = new Set([0]);
  for (const o of all) {
    if ((o.status !== "applied" && o.status !== "refunded") || !o.details.players?.some((p) => p.id === playerId)) continue;
    // a refunded row's appliedAt is when it was taken back off
    const at = time(o.appliedAt);
    if (!(at > since)) continue;
    const n = changesOf(o, playerId, catalogOf(o))?.[key];
    if (!n) continue;
    const moved = o.status === "refunded" ? -n : n;
    for (const sum of [...sums]) sums.add(sum + moved);
    if (!(at < until)) continue;
    // not asked of a refunded one: its snapshot is from before its own boost
    const was = o.before?.at === "use" ? o.before.players[playerId] : undefined;
    if (o.status === "applied" && (!was || valueOf(was, key) !== base)) continue;
    out.by += moved;
    out.unseen ||= o.status === "applied" && o.verifyState !== "confirmed";
  }
  return { ...out, sums: [...sums] };
}

export type Followed = {
  /** Each followable use's snapshot as it should now be, by message id (unchanged ones too). */
  snapshots: Map<string, Snapshot>;
  /** Uses with a player whose snapshot is newer than this data (a stale copy): they haven't been compared. */
  stale: Set<string>;
};

/**
 * The snapshots of the league's waiting uses against the data pulled at `pulledAt`. `all`: every use of the league, store and redeemed. A value
 * is only ever replaced by one from data pulled after it was read.
 */
export function followRatings(all: readonly QueueRow[], players: readonly Player[], pulledAt: string, catalogOf: (row: QueueRow) => Catalog): Followed {
  const waiting = followable(all, catalogOf);
  const snapshots = new Map(waiting.map((r) => [r.messageId, structuredClone(r.before!)]));
  const stale = new Set<string>();
  const pulled = Date.parse(pulledAt);
  for (const playerId of new Set(waiting.flatMap((r) => r.details.players.map((p) => p.id)))) {
    const group = waiting.filter((r) => r.before!.players[playerId] && r.details.players.some((p) => p.id === playerId));
    const player = players.find((p) => String(p.id) === playerId && !p.gone);
    if (!player) continue;
    if (group.some((r) => pulled < time(readAt(r.before, playerId)))) { for (const r of group) stale.add(r.messageId); continue; }
    const now = snapOf(player);
    let moved = false;
    const looks = new Map<string, Record<string, number>>();
    group.forEach((row, at) => {
      const change = changesOf(row, playerId, catalogOf(row));
      if (!change) return;
      const snap = row.before!.players[playerId], had = row.before!.looks?.[playerId];
      const starts = startsOf(row, playerId, all, catalogOf(row));
      const since = time(readAt(row.before, playerId) ?? row.usedAt);
      const found: Record<string, number> = {};
      for (const [key, n] of Object.entries(change)) {
        const base = valueOf(snap, key), is = valueOf(now, key);
        if (base === undefined || is === undefined || is === base) continue;
        const start = starts?.[key] ?? base;
        const reached = (from: number) => {
          let v = bounded(key, from + n);
          if (v !== from && v === is) return true;
          for (const later of group.slice(at + 1)) {
            // one made after the data was pulled can't have been typed into it
            if (!(time(later.usedAt) < pulled)) continue;
            const next = bounded(key, v + (changesOf(later, playerId, catalogOf(later))?.[key] ?? 0));
            if (next !== v && next === is) return true;
            v = next;
          }
          return false;
        };
        // a use made after the data was pulled can't have been typed into it
        const typed = time(row.usedAt) < pulled;
        const theirs = movedByOthers(all, playerId, key, base, since, pulled, catalogOf);
        /** Would this use, typed in, give this value? */
        const own = typed && (reached(start) || theirs.sums.some((sum) => reached(base + sum)));
        // a use no check has seen can't account for a value this one would give too: this one may be what was typed in
        const explained = theirs.by !== 0 && is === base + theirs.by && !(theirs.unseen && own);
        // once it has read as boosted, a later value can't say that it wasn't
        if (had?.[key] !== undefined && !explained) { found[key] = had[key]; continue; }
        if (is === start) continue; // what the post already starts from
        if (!explained && own) found[key] = is;
        else moved = true;
      }
      if (Object.keys(found).length) looks.set(row.messageId, found);
    });
    for (const row of group) {
      const next = snapshots.get(row.messageId)!;
      const found = looks.get(row.messageId);
      const rest = { ...next.looks };
      if (found) rest[playerId] = found; else delete rest[playerId];
      if (Object.keys(rest).length) next.looks = rest; else delete next.looks;
      // one flagged use holds every number on the player: the others start from the same values
      if (looks.size || !moved || !(pulled > time(readAt(row.before, playerId) ?? row.usedAt))) continue;
      const old = next.players[playerId];
      // the dev trait stays the one from the use: the check of a dev upgrade is a rise from it
      next.players[playerId] = { dev: old.dev, r: now.r, ...(now.wt ?? old.wt ? { wt: now.wt ?? old.wt } : {}), read: pulledAt };
    }
  }
  return { snapshots, stale };
}
