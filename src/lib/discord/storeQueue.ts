// The admin queue in Discord (Nick, 2026-12-16, store rebuild phase 5): every use made through the new store (the site, /store use) is posted
// in the admins' hidden channel (#admin-store-purchases, adopted by /storetracker: storeTracker.queueChannelId) with Applied and Cancel
// buttons, and a short line is posted there whenever a store request is flagged for an admin. The channel's permissions are Nick's own and
// are never touched here.
// A tap runs the same server actions as the site's admin page (src/lib/store/queueSite.ts), after checking the tapper holds the server's
// admin role (admin.ts): being able to see the channel isn't enough. When a use is handled anywhere, its post is edited to show the outcome
// and the buttons come off.
//
// Posting and editing run after the member's reply has gone out and can never change, fail or delay the use (they are only logged).
// The post's Discord message id is saved on the use (store_uses.queue_message_id, migration 0021); without that column the post can't be
// found again, so a use handled on the site leaves its buttons up until someone taps them ("already handled" then edits the post).
import type { Message } from "./api";
import { isLeagueAdmin, notAdmin, type AdminCheckable } from "./admin";
import type { ComponentInteraction } from "./marketButtons";
import { isRequestId } from "@/lib/store/actions";
import { noUnfurl } from "@/lib/store/announce";
import { isSiteKey } from "@/lib/store/catalogDoc/lookup";
import type { Catalog } from "@/lib/store/catalogDoc/types";
import type { QueueRow, QueueView } from "@/lib/store/queueText";
import { verifyLine } from "@/lib/store/verify";

export const QUEUE_APPLY = "sqa|", QUEUE_CANCEL = "sqc|", QUEUE_MODAL = "sqm|";
/** The custom_id prefixes of a queue's buttons and reason box. Redeemed items' queue has its own (redemptionTracker.ts). */
export type QueueIds = { apply: string; cancel: string; modal: string };
export const STORE_QUEUE_IDS: QueueIds = { apply: QUEUE_APPLY, cancel: QUEUE_CANCEL, modal: QUEUE_MODAL };
const LIMIT = 1900;
const clip = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n - 1)}…`);
const secs = (iso: string) => Math.floor(Date.parse(iso) / 1000);

export type QueueBody = { content: string; components: unknown[]; allowed_mentions: { parse: string[]; users?: string[] } };
/** How the check against Madden is worded in a post: dates as Discord dates. */
const discordDate = (iso: string) => `<t:${secs(iso)}:d>`;

/** The queue post for a use, from the use's current state (a pure function of it: every edit is just this again). */
export function queueMessage(v: QueueView, o: { cancelReady: boolean; ids?: QueueIds }): QueueBody {
  const ids = o.ids ?? STORE_QUEUE_IDS;
  const who = /^\d{15,22}$/.test(v.by || "") ? `<@${v.by}>` : "an admin";
  const when = v.at ? ` · <t:${secs(v.at)}:f>` : "";
  const head =
    v.status === "applied" ? `✅ **Applied** by ${who}${when}`
      : v.status === "refunded" ? `↩️ **Refunded**${when}. The boost was taken back off in Madden.`
      : v.status === "cancelled" && v.byHand ? `❌ **Cancelled**, settled by an admin by hand (${who}${when}). The cancel wasn't confirmed, so the admin checked the member's inventory themselves.`
        : v.status === "cancelled" ? `❌ **Cancelled** by ${who}${when}${v.reason ? `: ${clip(v.reason, 200)}` : ""}. The item was given back to the member.`
          : v.status === "cancelling" ? `⚠️ **Cancel not confirmed.** It needs an admin: ${isSiteKey(v.itemKey) ? "" : "check the member's UnbelievaBoat inventory, then "}settle it on the site's admin Store page (Needs an admin list).`
            : v.needsReview ? `⚠️ **Needs an admin check first**${v.reviewNote ? ` (${clip(v.reviewNote, 200)})` : ""}. Settle it on the site's admin Store page (Needs an admin list); it can be applied after that.`
              : v.flaggedBefore ? "🧾 **To apply in Madden** · flagged earlier, so it can't be cancelled here (give the item back by hand if it's wrong)"
                : "🧾 **To apply in Madden**";
  const lines = [
    head,
    `<@${v.discordUserId}>${v.team ? ` · ${v.team}` : ""} · **${v.item}** · <t:${secs(v.usedAt)}:R>`,
    ...v.players.flatMap((p) => [`• **${p.name}** (${p.position})${p.todo ? `: ${p.todo}` : ""}`, ...(p.warning ? [`⚠️ ${p.warning}`] : []), ...(p.note ? p.note.split("\n").map((line) => `-# ${line}`) : [])]),
    ...(v.note ? [`> ${noUnfurl(v.note.replace(/\r?\n+/g, " "))}`] : []),
    ...(v.status === "applied" && verifyLine(v.verify, discordDate) ? [verifyLine(v.verify, discordDate)!] : []),
    `-# request id ${v.requestId}`,
  ];
  const open = v.status === "pending" && !v.needsReview;
  const components = open ? [{ type: 1, components: [
    { type: 2, style: 3, label: "Applied", custom_id: `${ids.apply}${v.requestId}` },
    ...(o.cancelReady && v.cancellable ? [{ type: 2, style: 4, label: "Cancel", custom_id: `${ids.cancel}${v.requestId}` }] : []),
  ] }] : [];
  return { content: clip(lines.join("\n"), LIMIT), components, allowed_mentions: { parse: [] } };
}

/** The post in #store-completed when an admin has applied a use: tags the member, says what was done for whom, and (edited later) whether Madden shows it. */
export function completedMessage(v: QueueView): QueueBody {
  const players = v.players.map((p) => `**${p.name}** (${p.position})${p.todo ? `: ${p.todo}` : ""}`).join("; ");
  const line = verifyLine(v.verify, discordDate);
  return {
    content: clip([`✅ <@${v.discordUserId}>: **${v.item}** applied for ${players || "the player"}`, ...(line ? [line] : [])].join("\n"), LIMIT),
    components: [],
    // only the member is pinged, nobody else a name in the text could be
    allowed_mentions: { parse: [], users: [v.discordUserId] },
  };
}

/** A request flagged for an admin: what kind, whose, its id and why. */
export type FlagNotice = { kind: "purchase" | "use" | "refund" | "cancel" | "verify"; discordId: string; requestId: string; note: string };
const KIND_WORD: Record<FlagNotice["kind"], string> = { purchase: "purchase", use: "use", refund: "refund", cancel: "cancel", verify: "use" };

/** The short line posted when a store request is flagged: admins see it without opening the site. */
export function flagText(n: FlagNotice): string {
  if (n.kind === "verify") return clip(`⚠️ <@${n.discordId}>'s store use (request id \`${n.requestId}\`) was applied but isn't showing in Madden: ${noUnfurl(n.note.replace(/\s+/g, " ").trim())}\nCheck it was applied to the right player and the league has synced; the Store admin page lists it under "Applied but not seen in Madden".`, LIMIT);
  return clip(`⚠️ <@${n.discordId}>'s store ${KIND_WORD[n.kind]} needs an admin (request id \`${n.requestId}\`): ${noUnfurl(n.note.replace(/\s+/g, " ").trim())}\nSettle it on the site's Store admin page (Needs an admin). Don't retry it by hand until you have checked UnbelievaBoat.`, LIMIT);
}

// ---------- posting and editing ----------

/** What posting and editing need from outside (a fake stands in for it in the tests). */
export type QueueMsgDeps = {
  /** The admins' channel for the league, or null when there isn't one (the tracker didn't find it: the queue just doesn't post). */
  channelId(leagueId: string, which?: "queue" | "completed"): Promise<string | null>;
  row(leagueId: string, messageId: string): Promise<QueueRow | null>;
  view(leagueId: string, row: QueueRow): Promise<QueueView>;
  cancelReady(): Promise<boolean>;
  post(channelId: string, body: { content: string; components?: unknown[]; allowed_mentions: { parse: string[]; users?: string[] } }): Promise<{ ok: boolean; status: number; id?: string }>;
  edit(channelId: string, discordMessageId: string, body: QueueBody): Promise<{ ok: boolean; status: number }>;
  remove(channelId: string, discordMessageId: string): Promise<void>;
  /** "saved"; "taken": the use already has a queue message (this one is a second post); "unsupported": the column isn't there yet; "error": the database
   *  failed for another reason (not the same as unsupported: the post's id may still be saved later). */
  saveId(leagueId: string, messageId: string, discordMessageId: string, which?: "queue" | "completed"): Promise<"saved" | "taken" | "unsupported" | "error">;
  log(message: string): void;
  /** The redemption queue's own button ids, and its names in log lines (default: the store's). */
  ids?: QueueIds;
  what?: string;
  completedName?: string;
  /** Post a waiting use that is flagged for an admin too (it shows why, with no buttons), not only one that can be applied. */
  postFlagged?: boolean;
};

/** A use as its queue post words it. `strict`: a use whose numbers stack and whose other uses can't be read throws, so its post is left as it
 *  is; otherwise it shows the item's plain effect. */
export async function queueView(row: QueueRow, o: { names?: Record<string, string>; catalog: Catalog; others(): Promise<QueueRow[]>; strict?: boolean }): Promise<QueueView> {
  const { viewOf } = await import("@/lib/store/queueText");
  const { isStacked, othersFor } = await import("@/lib/store/boostText");
  const others = o.strict ? (isStacked(row, o.catalog) ? await o.others() : undefined) : await othersFor([row], o.catalog, o.others);
  return viewOf(row, { names: o.names, catalog: o.catalog, others });
}

export const realDeps = (o: { strict?: boolean } = {}): QueueMsgDeps => ({
  channelId: async (leagueId, which = "queue") => {
    const { leagueSettingsById } = await import("@/lib/leagueSettings");
    const st = (await leagueSettingsById(leagueId))?.storeTracker as { off?: boolean; queueChannelId?: string; completedChannelId?: string } | undefined;
    const id = which === "completed" ? st?.completedChannelId : st?.queueChannelId;
    return st && !st.off && id ? id : null;
  },
  row: async (leagueId, messageId) => (await import("@/lib/store/queueDb")).loadUse(leagueId, messageId),
  view: async (leagueId, row) => {
    const { leagueSettingsById } = await import("@/lib/leagueSettings");
    const { catalogOrDefault } = await import("@/lib/store/catalogDoc/db");
    const names = ((await leagueSettingsById(leagueId))?.storeTracker as { names?: Record<string, string> } | undefined)?.names;
    const catalog = await catalogOrDefault(leagueId);
    return queueView(row, { names, catalog, strict: o.strict, others: async () => (await import("@/lib/redemptions/db")).loadStackableUses(leagueId) });
  },
  cancelReady: async () => (await import("@/lib/store/queueDb")).queueCancelReady(),
  post: async (channelId, body) => {
    const { dc } = await import("./rest");
    const r = await dc("POST", `/channels/${channelId}/messages`, body);
    return { ok: r.ok, status: r.status, id: typeof r.data?.id === "string" ? r.data.id : undefined };
  },
  edit: async (channelId, id, body) => {
    const { dc } = await import("./rest");
    const r = await dc("PATCH", `/channels/${channelId}/messages/${id}`, body);
    return { ok: r.ok, status: r.status };
  },
  remove: async (channelId, id) => { const { dc } = await import("./rest"); await dc("DELETE", `/channels/${channelId}/messages/${id}`); },
  saveId: async (leagueId, messageId, id, which = "queue") => (await import("@/lib/store/queueDb")).saveQueueMessageId(leagueId, messageId, id, undefined, which),
  log: (m) => console.error(m),
});

/**
 * Saves a new post's id on its use. A transient database error is tried once more; if it fails again the post is deleted again (so the next refresh
 * posts the use once, not a second copy next to an id-less one) and "failed" is returned.
 */
async function saveNewPost(deps: QueueMsgDeps, leagueId: string, messageId: string, channel: string, postId: string, which: "queue" | "completed", what: string): Promise<"saved" | "taken" | "unsupported" | "failed"> {
  const once = () => deps.saveId(leagueId, messageId, postId, which).catch((): "error" => "error");
  let saved = await once();
  if (saved === "error") saved = await once();
  if (saved === "error") {
    await deps.remove(channel, postId).catch(() => undefined);
    deps.log(`${deps.what ?? "store queue"}: couldn't save the id of the ${what} post of use ${messageId} (database error); the post was removed and the next refresh will post it again`);
    return "failed";
  }
  return saved;
}

/**
 * Posts the use in the queue channel, or edits its post when it has one (so the same call after a "Mark resolved" shows the flag gone). A
 * flagged pending use isn't posted until it is settled. Never throws; false when nothing was posted or edited.
 */
export async function refreshQueueMessage(leagueId: string, messageId: string, deps: QueueMsgDeps = realDeps()): Promise<boolean> {
  try {
    const channel = await deps.channelId(leagueId);
    if (!channel) return false;
    const row = await deps.row(leagueId, messageId);
    if (!row) return false;
    const body = queueMessage(await deps.view(leagueId, row), { cancelReady: await deps.cancelReady().catch(() => false), ids: deps.ids });
    if (row.queueMessageId) {
      const r = await deps.edit(channel, row.queueMessageId, body);
      if (!r.ok) deps.log(`${deps.what ?? "store queue"}: couldn't edit the queue post of use ${row.requestId} (Discord said ${r.status})`);
      return r.ok;
    }
    if (row.status !== "pending" || (row.needsReview && !deps.postFlagged)) return false; // nothing waiting: nothing to post
    const r = await deps.post(channel, body);
    if (!r.ok || !r.id) { deps.log(`${deps.what ?? "store queue"}: couldn't post use ${row.requestId} in the queue channel (Discord said ${r.status})`); return false; }
    const saved = await saveNewPost(deps, leagueId, messageId, channel, r.id, "queue", "queue");
    if (saved === "failed") return false;
    // a second post of the same use (two refreshes at once): only the first one is kept
    if (saved === "taken") await deps.remove(channel, r.id).catch(() => undefined);
    if (saved === "unsupported") deps.log("store queue: posted, but the post's id can't be saved until migration 0021 is run");
    return true;
  } catch (e) {
    try { deps.log(`${deps.what ?? "store queue"}: couldn't post or edit use ${messageId}: ${(e as Error).message}`); } catch { /* logging must not throw either */ }
    return false;
  }
}
export const postQueueUse = refreshQueueMessage;

/**
 * Posts (or edits) the use's line in #store-completed once an admin has applied it. Never throws; false when nothing was posted or edited. It runs after
 * Applied has gone out, so it can't change or delay it. The post's id is saved on the use (completed_message_id) so the check against Madden can edit it.
 */
export async function refreshCompletedMessage(leagueId: string, messageId: string, deps: QueueMsgDeps = realDeps()): Promise<boolean> {
  try {
    const channel = await deps.channelId(leagueId, "completed");
    if (!channel) return false;
    const row = await deps.row(leagueId, messageId);
    if (!row || row.status !== "applied") return false;
    const body = completedMessage(await deps.view(leagueId, row));
    if (row.completedMessageId) {
      const r = await deps.edit(channel, row.completedMessageId, body);
      if (!r.ok) deps.log(`${deps.what ?? "store queue"}: couldn't edit the ${deps.completedName ?? "#store-completed"} post of use ${row.requestId} (Discord said ${r.status})`);
      return r.ok;
    }
    const r = await deps.post(channel, body);
    if (!r.ok || !r.id) { deps.log(`${deps.what ?? "store queue"}: couldn't post use ${row.requestId} in ${deps.completedName ?? "#store-completed"} (Discord said ${r.status})`); return false; }
    const saved = await saveNewPost(deps, leagueId, messageId, channel, r.id, "completed", deps.completedName ?? "#store-completed");
    if (saved === "failed") return false;
    if (saved === "taken") await deps.remove(channel, r.id).catch(() => undefined);
    if (saved === "unsupported") deps.log("store queue: posted in #store-completed, but the post's id can't be saved until migration 0021 is run (the check against Madden can't edit it)");
    return true;
  } catch (e) {
    try { deps.log(`${deps.what ?? "store queue"}: couldn't post or edit use ${messageId} in ${deps.completedName ?? "#store-completed"}: ${(e as Error).message}`); } catch { /* logging must not throw either */ }
    return false;
  }
}

/** Draws a use's post for the admins again, and once more when the use changed while the edit was going out. Never posts a new one. False:
 *  the use couldn't be read, or its post couldn't be edited. */
export async function redrawQueuePost(leagueId: string, messageId: string, deps: QueueMsgDeps = realDeps()): Promise<boolean> {
  let ok = false;
  for (let n = 0; n < 3; n++) {
    const was = await deps.row(leagueId, messageId);
    if (!was) return false;
    if (!was.queueMessageId) return true;
    ok = await refreshQueueMessage(leagueId, messageId, deps);
    const now = await deps.row(leagueId, messageId);
    if (!now || (now.status === was.status && now.needsReview === was.needsReview)) break;
  }
  return ok;
}

/**
 * After a use was applied or cancelled (or its cancel wasn't confirmed): every other waiting post on its players is drawn again, earlier and
 * later ones, since what they can say may have changed (one applied out of order has no certain numbers left). Store and redeemed uses
 * alike, each through its own queue (`store`, `grant`). Never throws: a failure is logged and the rest go on.
 */
export async function redrawOtherPosts(changed: QueueRow, o: { uses(): Promise<QueueRow[]>; store(messageId: string): Promise<unknown>; grant(messageId: string): Promise<unknown>; log(message: string): void; /** The waiting refund posts on these players (their numbers go by the same uses). */ refunds?(playerIds: string[]): Promise<unknown> }): Promise<void> {
  const failed = (what: string, e: unknown) => { try { o.log(`queue: after use ${changed.requestId} changed, ${what}: ${(e as Error).message}`); } catch { /* logging must not throw either */ } };
  try {
    const players = new Set(changed.details.players.map((p) => p.id));
    if (!players.size) return;
    const { withMaxWait } = await import("./rest");
    try {
      const others = (await o.uses()).filter((r) => r.status === "pending" && r.queueMessageId && r.messageId !== changed.messageId && r.details.players.some((p) => players.has(p.id)));
      for (const r of others) {
        // a long rate limit isn't waited out: these are extra edits, after the work that was asked for
        try { await withMaxWait(10_000, () => (r.messageId.startsWith("grant:") ? o.grant : o.store)(r.messageId)); } catch (e) { failed(`couldn't redraw the post of use ${r.requestId}`, e); }
      }
    } catch (e) { failed("couldn't find the other posts to redraw", e); }
    // the refund posts last, and with the same cap: the posts admins type uses from come first
    if (o.refunds) await withMaxWait(10_000, () => o.refunds!([...players])).catch((e) => failed("couldn't redraw the refund posts", e));
  } catch (e) { failed("couldn't redraw the other posts", e); }
}

/** Posts the "needs an admin" line for a flagged request. Never throws; false when nothing was posted. */
export async function postFlagNotice(leagueId: string, n: FlagNotice, deps: QueueMsgDeps = realDeps()): Promise<boolean> {
  try {
    const channel = await deps.channelId(leagueId);
    if (!channel) return false;
    const r = await deps.post(channel, { content: flagText(n), allowed_mentions: { parse: [] } });
    if (!r.ok) deps.log(`store queue: couldn't post the flag for request ${n.requestId} (Discord said ${r.status})`);
    return r.ok;
  } catch (e) {
    try { deps.log(`store queue: couldn't post the flag for request ${n.requestId}: ${(e as Error).message}`); } catch { /* logging must not throw either */ }
    return false;
  }
}

// ---------- taps ----------

export type QueueActReply = { status: number; body: Record<string, unknown> };
export type QueuePort = {
  /** Runs Applied or Cancel for the league linked to `guildId` (queueSite.ts discordQueueAction). `by`: the tapper's Discord id. */
  act(guildId: string, action: "apply" | "cancel", requestId: string, by: string, reason?: string): Promise<QueueActReply>;
};
export type QueueEnv = { isAdmin(i: AdminCheckable): Promise<boolean>; port: QueuePort; cancelReady(): Promise<boolean>; ids?: QueueIds };
export const realQueueEnv = (): QueueEnv => ({
  isAdmin: isLeagueAdmin,
  port: { act: async (guildId, action, rid, by, reason) => (await import("@/lib/store/queueSite")).discordQueueAction(guildId, by, action, rid, reason) },
  cancelReady: async () => (await import("@/lib/store/queueDb")).queueCancelReady(),
});

export type QueueTapResult = { message?: Message; reply?: string };

/** The tapped post, redrawn from the use as it stands (what the server answered with). */
async function redraw(body: Record<string, unknown>, env: QueueEnv): Promise<Message | undefined> {
  const v = body.view as QueueView | undefined;
  if (!v) return undefined;
  const m = queueMessage(v, { cancelReady: await env.cancelReady().catch(() => false), ids: env.ids });
  return { content: m.content, components: m.components, allowed_mentions: m.allowed_mentions };
}

/** Why the box wasn't opened when the role couldn't be checked (a lookup error or a timeout): the answer is no, never a guess of yes. */
export const ROLE_CHECK_FAILED = "I couldn't check your role just now, so Cancel wasn't opened. Try again in a moment.";

/**
 * What the Cancel button answers at once: the reason box for a server admin, a private refusal for anyone else. A box has to be answered within
 * 3 seconds, so the role lookup gets `ms` (2 seconds); a lookup that fails or runs out of time FAILS CLOSED (refused, no box). The box's own submit
 * checks the role again (queueTap), so this is a courtesy, not the only guard.
 */
export async function queueCancelGate(i: ComponentInteraction, isAdmin: (i: AdminCheckable) => Promise<boolean> = isLeagueAdmin, ms = 2000, ids: QueueIds = STORE_QUEUE_IDS, modal: (i: ComponentInteraction, ids: QueueIds) => unknown = queueCancelModal): Promise<{ type: number; data: Record<string, unknown> }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const answer = await Promise.race([
    Promise.resolve().then(() => isAdmin(i)).then((a): "yes" | "no" => (a ? "yes" : "no"), (): "unknown" => "unknown"),
    new Promise<"unknown">((r) => { timer = setTimeout(() => r("unknown"), ms); }),
  ]).finally(() => clearTimeout(timer));
  const reply = (content: string) => ({ type: 4, data: { content, flags: 1 << 6 } });
  if (answer === "no") return reply(notAdmin(i));
  if (answer === "unknown") return reply(ROLE_CHECK_FAILED);
  return modal(i, ids) as { type: number; data: Record<string, unknown> };
}

/** The request id on a queue button or box: "<prefix><request id>". null when it isn't one of ours. */
const ridOf = (id: string, prefix: string): string | null => { const r = id.startsWith(prefix) ? id.slice(prefix.length) : ""; return isRequestId(r) ? r : null; };

/** The box Cancel opens: the reason (optional). Submitting it is the confirmation. */
export function queueCancelModal(i: ComponentInteraction, ids: QueueIds = STORE_QUEUE_IDS) {
  const rid = ridOf(String(i.data?.custom_id || ""), ids.cancel);
  if (!rid) return { type: 4, data: { content: "That button isn't valid any more.", flags: 1 << 6 } };
  return {
    type: 9,
    data: {
      custom_id: `${ids.modal}${rid}`,
      title: "Cancel this use?",
      components: [{ type: 1, components: [{ type: 4, custom_id: "reason", style: 1, label: "Reason (optional)", placeholder: "Submitting gives the item back to the member", required: false, max_length: 200 }] }],
    },
  };
}

/**
 * Applied (a button) or the Cancel box (a modal submit). The tapper must hold the server's admin role (admin.ts), whatever channel the
 * button is in. The work is the site's (queueSite.ts); this only turns its answer into an edit of the tapped post and, when something
 * is wrong, a private note.
 */
export async function queueTap(i: ComponentInteraction, env: QueueEnv): Promise<QueueTapResult> {
  const id = String(i.data?.custom_id || "");
  const by = i.member?.user.id || i.user?.id || "";
  const ids = env.ids ?? STORE_QUEUE_IDS;
  const cancel = id.startsWith(ids.modal);
  const rid = cancel ? ridOf(id, ids.modal) : ridOf(id, ids.apply);
  if (!rid || !by) return { reply: "That button isn't valid any more." };
  if (!i.guild_id || !(await env.isAdmin(i))) return { reply: notAdmin(i) };
  const reason = cancel ? String(i.data?.components?.flatMap((r) => r.components || []).find((c) => c.custom_id === "reason")?.value ?? "") : undefined;
  const r = await env.port.act(i.guild_id, cancel ? "cancel" : "apply", rid, by, reason);
  const b = r.body;
  const message = await redraw(b, env);
  if (r.status === 200 && b.ok) return { message };
  return { ...(message ? { message } : {}), reply: `❌ ${String(b.error || "That didn't go through.")}` };
}
