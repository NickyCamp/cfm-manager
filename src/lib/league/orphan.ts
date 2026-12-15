// Leagues with nobody in them (Nick, 2026-11-14). Pure logic: the worker reads the settings and the member count,
// then acts on the step this returns.

export const ORPHAN_DAYS = 30;

export type OrphanStep =
  | { kind: "none" }
  | { kind: "clear" }
  | { kind: "stamp" }
  | { kind: "wait"; due: string }
  | { kind: "delete" };

/**
 * orphanedAt: settings.orphanedAt (ISO time) or undefined.
 * members: league_members count, or null when the count failed or is unknown.
 * now: current time in ms.
 * An unknown count never stamps or deletes: a league is only deleted on a known zero.
 */
export function orphanStep(orphanedAt: string | undefined, members: number | null, now: number): OrphanStep {
  if (members === null) {
    if (!orphanedAt) return { kind: "none" };
    return { kind: "wait", due: dueDate(orphanedAt) };
  }
  if (members > 0) return orphanedAt ? { kind: "clear" } : { kind: "none" };
  if (!orphanedAt) return { kind: "stamp" };
  const due = Date.parse(orphanedAt) + ORPHAN_DAYS * 86_400_000;
  if (Number.isNaN(due)) return { kind: "none" }; // unreadable stamp: never delete on it
  if (now < due) return { kind: "wait", due: new Date(due).toISOString().slice(0, 10) };
  return { kind: "delete" };
}

function dueDate(orphanedAt: string): string {
  const due = Date.parse(orphanedAt) + ORPHAN_DAYS * 86_400_000;
  return Number.isNaN(due) ? "an unknown date" : new Date(due).toISOString().slice(0, 10);
}
