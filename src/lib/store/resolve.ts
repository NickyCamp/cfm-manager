// "Mark resolved" on the store page's "Needs an admin" list (Nick, 2026-12-16): until the admin queue exists, a league admin clears a stuck
// purchase or use by hand after checking UnbelievaBoat, which also lets that member buy and use again (actions.ts refuses while any of
// their rows is marked). Pure: the signed-in user, the admin check and the database are passed in, so the tests run it against fakes.
import { IN_PROGRESS_NOTE, isRequestId } from "./actions";

/** A request marked "in progress" younger than this may just be slow: it can't be resolved yet. */
export const IN_PROGRESS_MS = 2 * 60_000;

/** The row an admin is about to resolve, as far as the checks need it. */
export type ReviewFound = { discordUserId: string; /** When the purchase or use was made (ISO). */ at: string; note: string | null };

/** Is this row a request still going through, too young to call stuck? A refund's row is the purchase's, made long before the refund: its
 *  note says when the refund started ("refund started <ISO time>"), and that is the time that counts. */
export const stillInProgress = (row: { at: string; note: string | null }, now: Date): boolean => {
  const note = row.note || "";
  const started = /refund started (\d{4}-\d\d-\d\dT[\d:.]+Z)/.exec(note)?.[1];
  return note.startsWith(IN_PROGRESS_NOTE) && now.getTime() - Date.parse(started ?? row.at) < IN_PROGRESS_MS;
};

export type ResolveDb = {
  /** The site row with this message id that is waiting for review, or null. */
  find(kind: "purchase" | "use", messageId: string): Promise<ReviewFound | null>;
  /** Clears needs_review on the site row with this message id and writes the note. "not_found": no such row waiting for review. */
  resolve(kind: "purchase" | "use", messageId: string, note: string): Promise<"ok" | "not_found">;
};
export type ResolveDeps = {
  /** The signed-in site user, or null. */
  userId: string | null;
  isAdmin(userId: string): Promise<boolean>;
  /** The admin's linked Discord id, or null. A member's own request isn't theirs to resolve. */
  discordId(userId: string): Promise<string | null>;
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
  const messageId = `site:${input.requestId}`;
  let row: ReviewFound | null;
  try { row = await deps.db.find(kind, messageId); } catch (e) { return bad(503, (e as Error).message || "Couldn't read that request. Try again."); }
  if (!row) return bad(404, "That request isn't waiting for an admin any more. Reload the page.");
  const mine = await deps.discordId(deps.userId).catch(() => null);
  if (mine && mine === row.discordUserId) return bad(403, "That's your own request, so another admin has to resolve it.");
  if (stillInProgress(row, deps.now())) return bad(409, "That request is still in progress (it may just be slow). Wait a couple of minutes, then check it again.");
  const extra = typeof input.note === "string" ? input.note.replace(/\s+/g, " ").trim().slice(0, RESOLVE_NOTE_MAX) : "";
  const by = await deps.whoLabel(deps.userId).catch(() => deps.userId as string);
  const note = `resolved by ${by} at ${deps.now().toISOString()}${extra ? `: ${extra}` : ""}`;
  try {
    const r = await deps.db.resolve(kind, messageId, note);
    return r === "ok" ? { status: 200, body: { ok: true } } : bad(404, "That request isn't waiting for an admin any more. Reload the page.");
  } catch (e) {
    return bad(503, (e as Error).message || "Couldn't save that. Try again.");
  }
}
