// Refund requests in Discord (Nick, 2026-12-25): the post in the admins' queue channel (#admin-store-purchases or #admin-redemptions) with
// Applied and Cancel, the request's line in #store-purchases or #redemption-log, and the outcome in #store-completed or
// #redemption-completed. Posting runs after the answer has gone out and can never change or fail a refund (it is only logged).
import type { Message } from "./api";
import { isLeagueAdmin, notAdmin, type AdminCheckable } from "./admin";
import type { ComponentInteraction } from "./marketButtons";
import { isRequestId } from "@/lib/store/actions";
import { noUnfurl } from "@/lib/store/announce";
import { supabaseAdmin } from "@/lib/supabase/server";
import { REFUND_IDS, refundAskedText, refundCancelledText, refundCompletedMessage, refundQueueMessage, type RefundView } from "@/lib/refunds/text";
import type { RefundKind } from "@/lib/refunds/rules";
import { NOT_READY as REFUNDS_NOT_READY } from "@/lib/refunds/db";

export type RefundChannels = { queue?: string | null; log?: string | null; completed?: string | null };
type Reply = { ok: boolean; status: number; data?: unknown };

/** What posting needs from outside (a fake stands in for it in the tests). */
export type RefundPostDeps = {
  channels(leagueId: string, kind: RefundKind): Promise<RefundChannels | null>;
  /** The refund as it stands, or null when it or its use can't be found. */
  view(leagueId: string, requestId: string): Promise<RefundView | null>;
  dc(method: "POST" | "PATCH" | "DELETE", path: string, body?: unknown): Promise<Reply>;
  saveId(leagueId: string, requestId: string, which: "queueMessageId" | "completedMessageId" | "logMessageId", id: string): Promise<"saved" | "taken" | "error">;
  log(message: string): void;
};

export const realRefundPostDeps = (): RefundPostDeps => ({
  async channels(leagueId, kind) {
    if (kind === "store") {
      const { leagueSettingsById } = await import("@/lib/leagueSettings");
      const st = (await leagueSettingsById(leagueId))?.storeTracker as { off?: boolean; queueChannelId?: string; purchasesChannelId?: string; completedChannelId?: string } | undefined;
      return st && !st.off ? { queue: st.queueChannelId, log: st.purchasesChannelId, completed: st.completedChannelId } : null;
    }
    const { readChannels } = await import("./redemptionTracker");
    const found = await readChannels(supabaseAdmin(), leagueId);
    return found ? { queue: found.cfg.queueChannelId, log: found.cfg.logChannelId, completed: found.cfg.completedChannelId } : null;
  },
  view: async (leagueId, requestId) => (await import("@/lib/refunds/site")).loadRefundView(leagueId, requestId),
  dc: async (method, path, body) => (await import("./rest")).dc(method, path, body),
  saveId: async (leagueId, requestId, which, id) => (await import("@/lib/refunds/db")).saveRefundPost(leagueId, requestId, which, id),
  log: (m) => console.error(m),
});

const idOf = (r: Reply): string | null => { const id = (r.data as { id?: unknown } | undefined)?.id; return typeof id === "string" ? id : null; };

/** "asked": the queue post and the line that it was asked for. "applied" / "cancelled": the queue post shows it, and the outcome is
 *  posted. "redraw": the queue post only. Never throws. */
export async function postRefund(leagueId: string, requestId: string, what: "asked" | "applied" | "cancelled" | "redraw", deps: RefundPostDeps = realRefundPostDeps()): Promise<void> {
  try {
    const v = await deps.view(leagueId, requestId);
    if (!v) return;
    const channels = await deps.channels(leagueId, v.kind);
    if (!channels) return;
    const say = (problem: string) => deps.log(`refunds: ${problem} (request ${requestId})`);
    const post = async (channel: string, body: unknown, which: "queueMessageId" | "completedMessageId" | "logMessageId") => {
      const r = await deps.dc("POST", `/channels/${channel}/messages`, body);
      const id = r.ok ? idOf(r) : null;
      if (!id) return say(`couldn't post (Discord said ${r.status})`);
      // a second post of the same thing (two runs at once): only the first is kept
      if ((await deps.saveId(leagueId, requestId, which, id)) === "taken") await deps.dc("DELETE", `/channels/${channel}/messages/${id}`);
    };
    const edit = async (channel: string, id: string, body: unknown) => {
      const r = await deps.dc("PATCH", `/channels/${channel}/messages/${id}`, body);
      if (!r.ok) say(`couldn't edit a post (Discord said ${r.status})`);
    };
    // each post on its own: one channel failing doesn't stop the others
    const step = async (work: () => Promise<unknown>) => { try { await work(); } catch (e) { say((e as Error).message); } };

    if (channels.queue) {
      const queue = channels.queue;
      await step(async () => {
        if (v.queueMessageId) await edit(queue, v.queueMessageId, refundQueueMessage(v));
        else if (v.status === "pending" || v.status === "applying") await post(queue, refundQueueMessage(v), "queueMessageId");
      });
    }
    if (what === "asked" && channels.log && !v.logMessageId) {
      const log = channels.log;
      await step(() => post(log, { content: refundAskedText(v), allowed_mentions: { parse: [] } }, "logMessageId"));
    }
    if (what === "cancelled" && channels.log && v.status === "cancelled") {
      const log = channels.log;
      await step(async () => {
        const r = await deps.dc("POST", `/channels/${log}/messages`, { content: refundCancelledText(v), allowed_mentions: { parse: [] } });
        if (!r.ok) say(`couldn't post (Discord said ${r.status})`);
      });
    }
    if (what === "applied" && channels.completed && v.status === "applied" && !v.completedMessageId) {
      const completed = channels.completed;
      await step(() => post(completed, refundCompletedMessage(v), "completedMessageId"));
    }
  } catch (e) {
    try { deps.log(`refunds: couldn't post request ${requestId}: ${(e as Error).message}`); } catch { /* logging must not throw either */ }
  }
}

/** After a use on these players was applied, cancelled or refunded: the waiting refunds' posts, whose numbers go by the same uses.
 *  Never throws; without the refunds table there are none. */
export async function redrawRefundPosts(leagueId: string, playerIds: string[], deps?: { open(): Promise<{ requestId: string; queueMessageId: string | null; players: string[] }[]>; post(requestId: string): Promise<void> }): Promise<void> {
  try {
    const d = deps ?? {
      open: async () => (await import("@/lib/refunds/site")).openRefundPlayers(leagueId),
      post: (requestId: string) => postRefund(leagueId, requestId, "redraw"),
    };
    const changed = new Set(playerIds);
    // one whose queue post never went up (Discord failed when it was asked for) is posted now
    for (const r of await d.open()) if (!r.queueMessageId || r.players.some((p) => changed.has(p))) await d.post(r.requestId);
  } catch (e) {
    const message = (e as Error).message;
    // before migration 0036 there are no refunds: said once, not after every use
    if (message === REFUNDS_NOT_READY) { if (!toldNotReady) { toldNotReady = true; console.error(`refunds: no refund posts to redraw: ${message}`); } return; }
    console.error(`refunds: couldn't redraw the waiting refunds' posts: ${message}`);
  }
}
let toldNotReady = false;

/** A short line in the admins' channel: a refund couldn't be paid, or needs a look. Never throws. */
export async function postRefundFlag(leagueId: string, kind: RefundKind, n: { discordId: string; requestId: string; note: string }, deps: RefundPostDeps = realRefundPostDeps()): Promise<void> {
  try {
    const channel = (await deps.channels(leagueId, kind))?.queue;
    if (!channel) return;
    const r = await deps.dc("POST", `/channels/${channel}/messages`, { content: `⚠️ <@${n.discordId}>'s refund needs an admin (request id \`${n.requestId}\`): ${noUnfurl(n.note.replace(/\s+/g, " ").trim())}`.slice(0, 1900), allowed_mentions: { parse: [] } });
    if (!r.ok) deps.log(`refunds: couldn't post the flag for request ${n.requestId} (Discord said ${r.status})`);
  } catch (e) {
    try { deps.log(`refunds: couldn't post the flag for request ${n.requestId}: ${(e as Error).message}`); } catch { /* logging must not throw either */ }
  }
}

// ---------- taps ----------

export type RefundTapEnv = {
  isAdmin(i: AdminCheckable): Promise<boolean>;
  /** Runs Applied or Cancel for the league linked to `guildId` (refunds/site.ts). `by`: the tapper's Discord id. */
  act(guildId: string, action: "apply" | "cancel", requestId: string, by: string, reason?: string): Promise<{ status: number; body: Record<string, unknown> }>;
};
export const realRefundEnv = (): RefundTapEnv => ({
  isAdmin: isLeagueAdmin,
  act: async (guildId, action, requestId, by, reason) => (await import("@/lib/refunds/site")).discordRefundAction(guildId, by, action, requestId, reason),
});

const ridOf = (id: string, prefix: string): string | null => { const r = id.startsWith(prefix) ? id.slice(prefix.length) : ""; return isRequestId(r) ? r : null; };

/** The box Cancel opens: the reason (optional). Submitting it is the confirmation. */
export function refundCancelModal(i: ComponentInteraction) {
  const rid = ridOf(String(i.data?.custom_id || ""), REFUND_IDS.cancel);
  if (!rid) return { type: 4, data: { content: "That button isn't valid any more.", flags: 1 << 6 } };
  return {
    type: 9,
    data: {
      custom_id: `${REFUND_IDS.modal}${rid}`,
      title: "Cancel this refund?",
      components: [{ type: 1, components: [{ type: 4, custom_id: "reason", style: 1, label: "Reason (optional)", placeholder: "The use stays applied", required: false, max_length: 200 }] }],
    },
  };
}

/** Applied (a button) or the Cancel box (a modal submit). The tapper must hold the server's admin role, whatever channel the button is in. */
export async function refundTap(i: ComponentInteraction, env: RefundTapEnv): Promise<{ message?: Message; reply?: string }> {
  const id = String(i.data?.custom_id || "");
  const by = i.member?.user.id || i.user?.id || "";
  const cancel = id.startsWith(REFUND_IDS.modal);
  const rid = ridOf(id, cancel ? REFUND_IDS.modal : REFUND_IDS.apply);
  if (!rid || !by) return { reply: "That button isn't valid any more." };
  if (!i.guild_id || !(await env.isAdmin(i))) return { reply: notAdmin(i) };
  const reason = cancel ? String(i.data?.components?.flatMap((r) => r.components || []).find((c) => c.custom_id === "reason")?.value ?? "") : undefined;
  const r = await env.act(i.guild_id, cancel ? "cancel" : "apply", rid, by, reason);
  const view = r.body.view as RefundView | undefined;
  const drawn = view ? refundQueueMessage(view) : undefined;
  const message = drawn ? { content: drawn.content, components: drawn.components, allowed_mentions: drawn.allowed_mentions } as Message : undefined;
  if (r.status === 200 && r.body.ok) return { message };
  return { ...(message ? { message } : {}), reply: `❌ ${String(r.body.error || "That didn't go through.")}` };
}
