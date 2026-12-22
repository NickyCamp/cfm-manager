// Reads UnbelievaBoat's replies to /item use in #self-checkout (pure: no Discord or database calls).
// A reply says "You have used N <emoji> <Item Name>!", in an embed (older replies; the embed's author name is the username) or
// in message components (newer, Components V2: text displays inside containers, sections and their accessories). Who used it is
// the interaction's user (interaction_metadata.user.id, or the older interaction.user.id); the "Use Again" button's replies carry
// the same text and the same user, with no command name. Buy replies and anything else are ignored: purchases come from
// #store-audit-log (parse.ts).
import { OTHER_KEY } from "./items";
import { matchItem, normalizeName } from "./parse";
import type { Catalog } from "./catalogDoc/types";

type Comp = { content?: unknown; components?: unknown; accessory?: unknown };
/** The parts of a Discord message this reads. */
export type UseMessage = {
  id: string;
  timestamp: string;
  author?: { bot?: boolean };
  content?: string;
  embeds?: { author?: { name?: string }; title?: string; description?: string; fields?: { name?: string; value?: string }[]; footer?: { text?: string } }[];
  components?: Comp[];
  interaction_metadata?: { user?: { id?: string }; name?: string };
  interaction?: { user?: { id?: string }; name?: string };
};

export type Use = {
  messageId: string;
  userId: string;
  /** Canonical item key, or "other". */
  itemKey: string;
  rawName: string;
  qty: number;
  /** "Extra OTA ..." items are left over from last Madden year: a use that wasn't bought this cycle. */
  carried: boolean;
  usedAt: string;
};

/** Every text in a component tree (text displays' `content`, through containers, sections and their accessories). */
export function componentTexts(c: unknown, out: string[], depth = 0): void {
  if (!c || typeof c !== "object" || depth > 8) return;
  if (Array.isArray(c)) { for (const x of c) componentTexts(x, out, depth + 1); return; }
  const o = c as Comp;
  if (typeof o.content === "string") out.push(o.content);
  componentTexts(o.components, out, depth + 1);
  componentTexts(o.accessory, out, depth + 1);
}

/** Every text a message shows. */
export function messageTexts(m: UseMessage): string[] {
  const out: string[] = [];
  if (typeof m.content === "string") out.push(m.content);
  for (const e of Array.isArray(m.embeds) ? m.embeds : []) {
    for (const t of [e?.title, e?.description, e?.footer?.text]) if (typeof t === "string") out.push(t);
    for (const f of Array.isArray(e?.fields) ? e.fields : []) { if (typeof f?.name === "string") out.push(f.name); if (typeof f?.value === "string") out.push(f.value); }
  }
  componentTexts(m.components, out);
  return out;
}

/** The item name in "You have used 1 <emoji> **Name**!": emoji and markdown taken off. */
const cleanName = (s: string) => s
  .replace(/<a?:\w+:\d+>/g, " ").replace(/:\w+:/g, " ").replace(/[\p{Extended_Pictographic}‍️]/gu, " ")
  .replace(/[*_`~]/g, "").replace(/[!.\s]+$/, "").replace(/\s+/g, " ").trim();

/** One message in #self-checkout → the use it records, or null when it isn't one (a buy reply, a member's note, no user). Never throws.
 *  `catalog`: the league's, for items renamed there. (Two signatures, so it can still be handed to `map`.) */
export function parseUse(msg: UseMessage, catalog: Catalog): Use | null;
export function parseUse(msg: UseMessage): Use | null;
export function parseUse(msg: UseMessage, catalog?: Catalog): Use | null {
  try {
    if (!msg.author?.bot) return null;
    const userId = msg.interaction_metadata?.user?.id ?? msg.interaction?.user?.id;
    if (!userId || !/^\d+$/.test(String(userId))) return null;
    for (const text of messageTexts(msg)) for (const line of text.split(/\r?\n/)) {
      const m = line.match(/you have used\s+\**(\d[\d,]*)\**\s+(.+?)\s*$/i);
      if (!m) continue;
      const qty = Number(m[1].replace(/,/g, ""));
      const rawName = cleanName(m[2]);
      if (!Number.isSafeInteger(qty) || qty < 1 || !rawName) continue;
      const item = matchItem(rawName, typeof catalog === "object" ? catalog : undefined);
      return { messageId: msg.id, userId: String(userId), itemKey: item?.key ?? OTHER_KEY, rawName, qty, carried: /^extra\s+ota\b/.test(normalizeName(rawName)), usedAt: msg.timestamp };
    }
    return null;
  } catch {
    return null;
  }
}
