// "Mark resolved" on the store page's "Needs an admin" list (Nick, 2026-12-16): until the admin queue exists, a league admin clears a stuck
// purchase or use by hand after checking UnbelievaBoat, which also lets that member buy and use again (actions.ts refuses while any of
// their rows is marked). Pure: the signed-in user, the admin check and the database are passed in, so the tests run it against fakes.
import { isRequestId } from "./actions";

export type ResolveDb = {
  /** Clears needs_review on the site row with this message id and writes the note. "not_found": no such row waiting for review. */
  resolve(kind: "purchase" | "use", messageId: string, note: string): Promise<"ok" | "not_found">;
};
export type ResolveDeps = {
  /** The signed-in site user, or null. */
  userId: string | null;
  isAdmin(userId: string): Promise<boolean>;
  /** How the note names the admin: their Discord id when linked, else their site user id. */
  whoLabel(userId: string): Promise<string>;
  db: ResolveDb;
  now(): Date;
};
export type ResolveReply = { status: number; body: Record<string, unknown> };

export const RESOLVE_NOTE_MAX = 200;
const bad = (status: number, error: string): ResolveReply => ({ status, body: { ok: false, error } });

/** POST .../store/resolve  { kind: "purchase" | "use", requestId, note? } */
export async function resolveReview(deps: ResolveDeps, input: { kind?: unknown; requestId?: unknown; note?: unknown }): Promise<ResolveReply> {
  if (!deps.userId) return bad(401, "Sign in first.");
  if (!(await deps.isAdmin(deps.userId).catch(() => false))) return bad(403, "Only league admins can mark a request resolved.");
  const kind = input.kind;
  if ((kind !== "purchase" && kind !== "use") || !isRequestId(input.requestId)) return bad(400, "That request wasn't understood.");
  const extra = typeof input.note === "string" ? input.note.replace(/\s+/g, " ").trim().slice(0, RESOLVE_NOTE_MAX) : "";
  const by = await deps.whoLabel(deps.userId).catch(() => deps.userId as string);
  const note = `resolved by ${by} at ${deps.now().toISOString()}${extra ? `: ${extra}` : ""}`;
  try {
    const r = await deps.db.resolve(kind, `site:${input.requestId}`, note);
    return r === "ok" ? { status: 200, body: { ok: true } } : bad(404, "That request isn't waiting for an admin any more. Reload the page.");
  } catch (e) {
    return bad(503, (e as Error).message || "Couldn't save that. Try again.");
  }
}
