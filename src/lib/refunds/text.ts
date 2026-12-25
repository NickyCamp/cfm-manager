// What a refund request says: one view of it, and the words of its Discord posts, in the same style as a use's (discord/storeQueue.ts).
// The admin pages and the team's inventory tab read the same view. Pure.
import { noUnfurl } from "@/lib/store/announce";
import { itemLabel } from "@/lib/store/catalogDoc/lookup";
import type { Catalog } from "@/lib/store/catalogDoc/types";
import type { QueueRow } from "@/lib/store/queueText";
import type { Refund, UndoLine } from "./rules";
import { undoLines, type UndoData } from "./undo";

export type RefundView = Refund & {
  item: string;
  team: string | null;
  usedAt: string;
  /** What to undo, per player. */
  players: UndoLine[];
};

export type ViewInput = {
  catalog: Catalog;
  /** The league's uses, refunded ones included (boostText.ts). Left out: the plain change is shown. */
  others?: readonly QueueRow[];
  data?: UndoData;
};

/** A finished refund shows what the admin was asked to undo (saved with it); a waiting one works it out from how things stand. */
export function refundViewOf(refund: Refund, use: QueueRow, o: ViewInput): RefundView {
  const open = refund.status !== "applied" && use.status === "applied";
  return {
    ...refund,
    item: itemLabel(o.catalog, use.itemKey, use.rawName),
    team: use.details.team ?? null,
    usedAt: use.usedAt,
    players: refund.undo ?? undoLines(use, open ? o.others : undefined, open ? o.data ?? null : null, o.catalog),
  };
}

export type Body = { content: string; components: unknown[]; allowed_mentions: { parse: string[]; users?: string[] } };
export type RefundIds = { apply: string; cancel: string; modal: string };
export const REFUND_IDS: RefundIds = { apply: "rfa|", cancel: "rfc|", modal: "rfm|" };

const LIMIT = 1900;
const clip = (s: string) => (s.length <= LIMIT ? s : `${s.slice(0, LIMIT - 1)}…`);
const secs = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const who = (id: string | null) => (/^\d{15,22}$/.test(id || "") ? `<@${id}>` : "an admin");
const tickets = (n: number) => n.toLocaleString("en-US");

/** "**Name** (QB): AWR -4 (82 → 78); **Other** (WR): AWR -2". */
export const undoWords = (players: readonly UndoLine[]) => players.map((p) => `**${p.name}** (${p.position}): ${p.todo}`).join("; ");

/** What tapping Applied gives back. */
export function willGive(v: Pick<Refund, "kind" | "pay" | "amount">): string {
  if (v.kind === "grant") return "the item back in their redeemed items";
  if (v.pay === "tickets" && v.amount) return `${tickets(v.amount)} Tickets back`;
  if (v.pay === "item" || v.pay === "held") return "the item back (no price was recorded for it)";
  return "what it cost back";
}

/** What was given back, said to the member. */
export function gave(v: Pick<Refund, "kind" | "pay" | "amount">): string {
  if (v.kind === "grant") return "It's back in your redeemed items.";
  if (v.pay === "tickets" && v.amount) return `${tickets(v.amount)} Tickets given back.`;
  return "The item is back in your inventory.";
}

/** The request's post in the admins' queue channel, from the refund as it stands (every edit is just this again). */
export function refundQueueMessage(v: RefundView): Body {
  const when = v.handledAt ? ` · <t:${secs(v.handledAt)}:f>` : "";
  const head = v.status === "applied" ? `✅ **Refunded** by ${who(v.handledBy)}${when}`
    : v.status === "cancelled" ? `❌ **Refund cancelled** by ${who(v.handledBy)}${when}${v.reason ? `: ${v.reason}` : ""}. The use stays applied.`
      : v.needsReview ? `⚠️ **Refund needs an admin**: ${noUnfurl(v.note || "check it")}`
        : `↩️ **Refund to undo in Madden**${v.note ? `\n⚠️ ${noUnfurl(v.note)}` : ""}`;
  const open = v.status === "pending" || v.status === "applying";
  // an Applied that stopped before anything was given back: the boost is already off in Madden. That tap saved who made it (and the undo,
  // when it could be worked out), so either says so
  const undone = open && (v.undo != null || v.handledBy != null);
  const cancellable = v.status === "pending" && !v.giveState;
  const lines = [
    head,
    `<@${v.discordUserId}>${v.team ? ` · ${v.team}` : ""} · **${v.item}** · used <t:${secs(v.usedAt)}:R>`,
    ...v.players.flatMap((p) => [`• **${p.name}** (${p.position}): ${p.todo}`, ...(p.note ? [`-# ${p.note}`] : [])]),
    ...(v.requestedBy !== v.discordUserId ? [`-# Asked for by ${who(v.requestedBy)}`] : []),
    ...(open && !undone ? [`-# Take only that off in Madden, then tap Applied: they get ${willGive(v)}.`] : []),
    ...(undone ? [`-# Already undone in Madden: don't remove it again. Tap Applied to retry: they get ${willGive(v)}.`] : []),
    ...(undone && cancellable ? ["-# Cancelling instead? Re-apply the boost in Madden first: the use stays applied."] : []),
    `-# request id ${v.requestId}`,
  ];
  const components = open ? [{ type: 1, components: [
    { type: 2, style: 3, label: "Applied", custom_id: `${REFUND_IDS.apply}${v.requestId}` },
    ...(cancellable ? [{ type: 2, style: 4, label: "Cancel", custom_id: `${REFUND_IDS.cancel}${v.requestId}` }] : []),
  ] }] : [];
  return { content: clip(lines.join("\n")), components, allowed_mentions: { parse: [] } };
}

/** The line in #store-purchases / #redemption-log when a refund is asked for. */
export function refundAskedText(v: RefundView): string {
  const head = v.requestedBy === v.discordUserId ? `<@${v.discordUserId}> asked to refund` : `${who(v.requestedBy)} asked to refund <@${v.discordUserId}>'s`;
  return clip(`↩️ ${head} **${v.item}** used on ${undoWords(v.players)}`);
}

/** The line there when an admin cancels the request. */
export function refundCancelledText(v: RefundView): string {
  const players = v.players.map((p) => `**${p.name}** (${p.position})`).join("; ");
  return clip(`❌ ${who(v.handledBy)} cancelled the refund of <@${v.discordUserId}>'s **${v.item}** on ${players}${v.reason ? `: ${noUnfurl(v.reason)}` : ""}. The use stays applied.`);
}

/** The post in #store-completed / #redemption-completed once it is done; only the member is pinged. */
export function refundCompletedMessage(v: RefundView): Body {
  return {
    content: clip(`↩️ <@${v.discordUserId}>: **${v.item}** refunded for ${undoWords(v.players)}. ${gave(v)}`),
    components: [],
    allowed_mentions: { parse: [], users: [v.discordUserId] },
  };
}
