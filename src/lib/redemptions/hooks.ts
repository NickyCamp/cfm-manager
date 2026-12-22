// Where the Discord side of redemptions plugs in (discord/redemptionTracker.ts). site.ts calls these after the answer has gone out, once
// the database has the change. Whatever goes wrong is logged and goes no further: a post never changes or fails what was done.
import type { PostDeps } from "@/lib/discord/redemptionTracker";
import type { EventPosts } from "./types";

export type GrantUseEvent = { leagueId: string; /** redemption_uses.message_id ('grant:<request id>'). */ messageId: string };

type Tracker = typeof import("@/lib/discord/redemptionTracker");

/** Loads the posting code only when something is posted. */
async function run(what: string, work: (t: Tracker) => Promise<void>): Promise<void> {
  try { await work(await import("@/lib/discord/redemptionTracker")); } catch (e) { console.error(`redemptions: ${what} couldn't be posted in Discord`, e); }
}

/** A member used a redeemed item: it now waits for an admin. */
export const afterGrantUse = (e: GrantUseEvent, deps?: PostDeps) => run("a use", (t) => t.postUse(e.leagueId, e.messageId, deps));

/** An admin marked a use applied in Madden. */
export const afterGrantApplied = (e: GrantUseEvent, deps?: PostDeps) => run("an applied use", (t) => t.postUseApplied(e.leagueId, e.messageId, deps));

/** An admin cancelled a use: the item is the member's again. */
export const afterGrantCancelled = (e: GrantUseEvent, deps?: PostDeps) => run("a cancelled use", (t) => t.postUseCancelled(e.leagueId, e.messageId, deps));

/** A member picked an option. */
export const afterPick = (e: { leagueId: string; eventId: string; discordId: string }, deps?: PostDeps) => run("a pick", (t) => t.postPick(e.leagueId, e.eventId, e.discordId, deps));

/** An admin cancelled a pick. */
export const afterPickCancelled = (e: { leagueId: string; redemptionId: string; by: string }, deps?: PostDeps) => run("a cancelled pick", (t) => t.postPickCancelled(e.leagueId, e.redemptionId, e.by, deps));

/** An event was published, edited or put back to draft: its posts follow (a draft has none). */
export const afterEventChanged = (e: { leagueId: string; eventId: string }, deps?: PostDeps) => run("an event", (t) => t.postEvent(e.leagueId, e.eventId, deps));

/** A draft was deleted: `posts` is what it had, read before the delete. */
export const afterEventDeleted = (e: { leagueId: string; posts: EventPosts }, deps?: PostDeps) => run("a deleted event", (t) => t.removeEventPosts(e.leagueId, e.posts, deps));
