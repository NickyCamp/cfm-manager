// One buy or use at a time per member, across every server instance (store_locks, migration 0019). The in-memory queue in
// actions.ts only covers one instance; with two instances two taps could both pass the balance, limit and amnesty checks.
// A lock is a row keyed (league, member) with an expiry: it is taken by inserting, or by first clearing an expired one. A request that
// can't get it is refused ("busy"), never run without it. Pure: the table sits behind LockStore.

/** How long a lock holds if its owner never lets go (a cut-off function). A buy or use takes a few seconds and the routes are cut off at
 *  60 s (maxDuration), so a lock must outlast that with slack, or a second request could take over while the first is still running. */
export const LOCK_MS = 120_000;

export type LockStore = {
  /** Removes the member's lock if it expired before `now`. */
  clearExpired(key: string, now: Date): Promise<void>;
  /** Adds the lock; "taken" when a lock for the key exists. Throws when the table isn't there. */
  insert(key: string, requestId: string, expiresAt: Date): Promise<"ok" | "taken">;
  /** Removes the lock when `requestId` still owns it. */
  remove(key: string, requestId: string): Promise<void>;
};

export async function acquireLock(store: LockStore, key: string, requestId: string, now: Date, ttlMs = LOCK_MS): Promise<"ok" | "busy"> {
  await store.clearExpired(key, now);
  return (await store.insert(key, requestId, new Date(now.getTime() + ttlMs))) === "ok" ? "ok" : "busy";
}
export const releaseLock = (store: LockStore, key: string, requestId: string): Promise<void> => store.remove(key, requestId);
