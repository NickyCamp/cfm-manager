// Where the Discord side of redemptions plugs in (phase 3: the log, the tracker, the admins' queue channel, the completed channel).
// site.ts calls these after the answer has gone out, once the database has the change. Nothing is posted yet.
// Whatever goes in here must not throw into the caller, and reads the use itself from redemption_uses by league and message id.

export type GrantUseEvent = { leagueId: string; /** redemption_uses.message_id ('grant:<request id>'). */ messageId: string };

/** A member used a redeemed item: it now waits for an admin. */
export async function afterGrantUse(e: GrantUseEvent): Promise<void> { void e; }

/** An admin marked a use applied in Madden. */
export async function afterGrantApplied(e: GrantUseEvent): Promise<void> { void e; }

/** An admin cancelled a use: the item is the member's again. */
export async function afterGrantCancelled(e: GrantUseEvent): Promise<void> { void e; }
