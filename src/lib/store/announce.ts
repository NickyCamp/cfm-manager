// Tells the league's Discord about a purchase, refund or use made through the new store (the site's Store page, or /store in Discord):
// the bot posts one line in #store-purchases (set up by /storetracker, saved as storeTracker.purchasesChannelId).
// Purchases bought in UnbelievaBoat's own store are NOT announced here: they are in its #store-audit-log already.
//
// Fire and forget: this runs after the Tickets and the inventory are confirmed and can never change the result of a purchase or use.
// It never throws, gives up after POST_MS, and a failure is only logged. Without the channel (the tracker isn't set up, or #store-purchases
// was never made) it does nothing.
//
// A use's player lines give the same exact numbers as the admins' queue post (boostText.ts), read after the use is saved. When they can't
// be told, or the reads fail or take too long, the line says the item's plain effect.
import { unitsText } from "../redemptions/specials";
import { boostText, othersFor } from "./boostText";
import { DEFAULT_CATALOG } from "./catalogDoc/defaults";
import { byKey, choiceShort, chosen, itemLabel } from "./catalogDoc/lookup";
import type { Catalog } from "./catalogDoc/types";
import { effectOfUse, type UseDetails } from "./eligibility";
import { effectOf } from "./info";
import { devWords, type QueueRow } from "./queueText";

export type PurchaseNotice = { leagueId: string; discordId: string; itemKey: string; qty?: number; price: number; /** Not shown: balances stay private. */ balance?: number; at: string; /** The league's catalog, for the item's name. */ catalog?: Catalog };
export type RefundNotice = { leagueId: string; discordId: string; itemKey: string; /** The Tickets given back. */ price: number; at: string; catalog?: Catalog };
export type UseNotice = { leagueId: string; discordId: string; itemKey: string; /** The member's team (abbreviation): every player of a use is on it. */ team?: string; details: UseDetails; at: string; catalog?: Catalog; /** The saved use ("site:<request id>"), for the exact numbers. */ messageId?: string };

/** What announcing needs from outside (a fake stands in for it in the tests). */
export type AnnounceDeps = {
  /** #store-purchases for the league, or null when there isn't one. */
  channelId: (leagueId: string) => Promise<string | null>;
  post: (channelId: string, body: { content: string; allowed_mentions: { parse: string[] } }) => Promise<{ ok: boolean; status: number }>;
  log: (message: string) => void;
  /** How long to wait for the post (default POST_MS). */
  timeoutMs?: number;
  /** The saved use, and the league's uses that aren't cancelled (store and redeemed): what its exact numbers come from. Left out: the
   *  plain effect. */
  row?: (leagueId: string, messageId: string) => Promise<QueueRow | null>;
  others?: (leagueId: string) => Promise<QueueRow[]>;
  /** How long to wait for those reads before posting the plain effect (default EXACT_MS). */
  exactMs?: number;
};

/** Longest wait for the post (the Discord rate-limit retries inside dc can take much longer): the member's reply isn't held up by it. */
const POST_MS = 4_000;
/** Longest part of it spent reading the exact numbers, so the post still has time to go out. */
const EXACT_MS = 2_000;
const LIMIT = 1900;

const label = (n: { itemKey: string; catalog?: Catalog }) => itemLabel(n.catalog ?? DEFAULT_CATALOG, n.itemKey);
const tickets = (n: number) => `${Math.round(n).toLocaleString("en-US")} Tickets`;
const clip = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n - 1)}…`);

/** A second line with what the item gives, in the store guide's words. Nothing for an item the catalog doesn't have. */
function gives(n: { itemKey: string; catalog?: Catalog }): string {
  const item = byKey(n.catalog ?? DEFAULT_CATALOG, n.itemKey);
  // an item an admin made may describe itself over several lines, with links
  const words = item ? noUnfurl((effectOf(item) ?? "").replace(/\s+/g, " ").trim()) : "";
  return words ? `\n-# ${words}` : "";
}

/** "@member bought Steroid for 40,000 Tickets" (the mention is shown, never pinged: allowed_mentions is empty), then what it gives. The new
 *  balance isn't in it. */
export function purchaseText(n: PurchaseNotice): string {
  const qty = n.qty && n.qty > 1 ? `${n.qty} x ` : "";
  return clip(`🛒 <@${n.discordId}> bought ${qty}**${label(n)}** for ${tickets(n.price)}.${gives(n)}`, LIMIT);
}

/** "@member refunded Steroid for 40,000 Tickets" (a purchase made in the new store, given back; the mention is shown, never pinged). */
export function refundText(n: RefundNotice): string {
  return clip(`↩️ <@${n.discordId}> refunded **${label(n)}** for ${tickets(n.price)}.${gives(n)}`, LIMIT);
}

/** Wraps bare links in <> so Discord shows no preview card for them. */
export const noUnfurl = (s: string): string => s.replace(/<?(https?:\/\/[^\s<>]+)>?/gi, "<$1>");

const plus = (n: number) => (n > 0 ? `+${n}` : String(n));

/** What a use does to one player, for the admin who applies it and the members reading along. */
function effect(n: UseNotice, playerId: string): string {
  const d = n.details, catalog = n.catalog ?? DEFAULT_CATALOG, does = effectOfUse(n.itemKey, d, catalog);
  if (does?.kind === "dev") return devWords(does.from);
  if (d.units) return unitsText(d.units, does);
  const add = d.add?.[playerId];
  if (add) {
    const parts = Object.entries(add).filter(([, v]) => Number.isFinite(v) && v !== 0).map(([k, v]) => `${k} ${plus(v)}`);
    return parts.length ? parts.join(", ") : "no points";
  }
  if (does?.kind === "fixed") {
    const choice = chosen(does, d.choice);
    if (!choice) return "choice not recorded";
    // one of several is named by its own words; the only one by what it changes
    return does.choices.length > 1 ? choice.label : choiceShort(choice);
  }
  if (does?.kind === "manual" && !byKey(catalog, n.itemKey)?.builtin) return does.text;
  return "";
}

/** "@member used Steroid", then a line per player (name, position, team) with what it does, then the note. `exact`: player id -> the
 *  "before → after" numbers; a player without them gets the plain effect. */
export function useText(n: UseNotice, exact: Record<string, string> = {}): string {
  const d = n.details;
  const head = `🧪 <@${n.discordId}> used **${label(n)}**`;
  const lines = d.players.map((p) => {
    const what = exact[p.id] || effect(n, p.id);
    return `• **${p.name}** (${[p.position, n.team].filter(Boolean).join(", ")})${what ? `: ${what}` : ""}`;
  });
  // the note is the member's own words: quoted, and nothing in it can ping (allowed_mentions is empty)
  // (links are wrapped in <>: Discord doesn't unfurl them into big previews)
  const note = d.note ? [`> ${noUnfurl(d.note.trim().replace(/\r?\n+/g, " "))}`] : [];
  return clip([head, ...lines, ...note].join("\n"), LIMIT);
}

const realDeps = (): AnnounceDeps => ({
  channelId: async (leagueId) => {
    const { leagueSettingsById } = await import("@/lib/leagueSettings");
    const st = (await leagueSettingsById(leagueId))?.storeTracker as { off?: boolean; purchasesChannelId?: string } | undefined;
    return st && !st.off && st.purchasesChannelId ? st.purchasesChannelId : null;
  },
  post: async (channelId, body) => {
    const { dc } = await import("@/lib/discord/rest");
    const r = await dc("POST", `/channels/${channelId}/messages`, body); // dc waits out a 429 and tries again
    return { ok: r.ok, status: r.status };
  },
  log: (m) => console.error(m),
  row: async (leagueId, messageId) => (await import("./queueDb")).loadUse(leagueId, messageId),
  others: async (leagueId) => (await import("@/lib/redemptions/db")).loadStackableUses(leagueId),
});

/** The exact numbers of a use's players, as the queue post words them. Never throws and never takes longer than EXACT_MS: empty (the
 *  plain effect) when they can't be had. */
async function exactLines(n: UseNotice, deps: AnnounceDeps): Promise<Record<string, string>> {
  const { row: loadRow, others: loadOthers } = deps, messageId = n.messageId;
  if (!loadRow || !loadOthers || !messageId) return {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const work = (async (): Promise<Record<string, string>> => {
      const row = await loadRow(n.leagueId, messageId);
      if (!row) { deps.log(`store: couldn't read the saved use ${messageId}, so the plain effect is announced`); return {}; }
      const catalog = n.catalog ?? DEFAULT_CATALOG;
      const others = await othersFor([row], catalog, () => loadOthers(n.leagueId));
      return Object.fromEntries(row.details.players.flatMap((p) => {
        const exact = boostText(row, p.id, others, catalog);
        return exact ? [[p.id, exact.todo]] : [];
      }));
    })();
    work.catch(() => undefined);
    const timeout = new Promise<Record<string, string>>((resolve) => { timer = setTimeout(() => { deps.log("store: reading the exact numbers took too long, so the plain effect is announced"); resolve({}); }, deps.exactMs ?? EXACT_MS); });
    return await Promise.race([work, timeout]);
  } catch (e) {
    try { deps.log(`store: couldn't read the exact numbers, so the plain effect is announced: ${(e as Error).message}`); } catch { /* logging must not throw either */ }
    return {};
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function announce(leagueId: string, what: string, text: () => string | Promise<string>, deps: AnnounceDeps): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const work = (async () => {
      const channel = await deps.channelId(leagueId);
      if (!channel) return false;
      const r = await deps.post(channel, { content: await text(), allowed_mentions: { parse: [] } });
      if (!r.ok) { deps.log(`store: couldn't announce the ${what} in #store-purchases (Discord said ${r.status})`); return false; }
      return true;
    })();
    work.catch(() => undefined); // a post that finishes after the timeout must not become an unhandled rejection
    const timeout = new Promise<boolean>((resolve) => { timer = setTimeout(() => { deps.log(`store: announcing the ${what} took too long; moved on`); resolve(false); }, deps.timeoutMs ?? POST_MS); });
    return await Promise.race([work, timeout]);
  } catch (e) {
    try { deps.log(`store: couldn't announce the ${what}: ${(e as Error).message}`); } catch { /* logging must not throw either */ }
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Posts a purchase in #store-purchases. True when it was posted. Never throws. */
export const announcePurchase = (n: PurchaseNotice, deps: AnnounceDeps = realDeps()): Promise<boolean> => announce(n.leagueId, "purchase", () => purchaseText(n), deps);

/** Posts a refund in #store-purchases. True when it was posted. Never throws. */
export const announceRefund = (n: RefundNotice, deps: AnnounceDeps = realDeps()): Promise<boolean> => announce(n.leagueId, "refund", () => refundText(n), deps);

/** Posts a use in #store-purchases. True when it was posted. Never throws. */
export const announceUse = (n: UseNotice, deps: AnnounceDeps = realDeps()): Promise<boolean> => announce(n.leagueId, "use", async () => useText(n, await exactLines(n, deps)), deps);
