// /store in Discord (Nick, 2026-12-16, store rebuild phase 4): your Tickets and items, buying, and using items on your own players.
// It is the site's store with a different front door: Confirm runs the same server paths (src/lib/store/site.ts discordBuy and discordUse,
// which are buyFor and consumeFor, the ones the Store page uses): the member lock, the needs_review guard, the refunds, the flags and the
// announcement in #store-purchases. Nothing here moves Tickets or items itself.
//
// Who is asking: the Discord user of the interaction (never an id from an option or a button), their site account from the /connect link,
// their team from that account. A button carries its owner's Discord id and is refused for anyone else. Every id an option or a button
// carries is only looked up again on the server: the item among what they hold, the player on their own team.
// Every reply is private (the route defers /store ephemerally). Taps answer "deferred update" and the work edits the message.
import { randomUUID } from "node:crypto";
import { EPHEMERAL, type Message } from "./api";
import type { Interaction } from "./handlers";
import type { ComponentInteraction } from "./marketButtons";
import { DEV_NAMES, eligiblePlayers, kindOfUse, NOTE_MAX, type PlayerInfo } from "@/lib/store/eligibility";
import { DEFAULT_CATALOG } from "@/lib/store/catalogDoc/defaults";
import { andWords, attributesOf, byKey, CATALOG_UNREAD, choicePhrase, choiceShort, chosen, fixedEffect, forSale, isSiteKey, listedItems, pointsEffect } from "@/lib/store/catalogDoc/lookup";
import { SITE_ITEMS_UNREAD, UB_ITEMS_UNREAD, ubUnread } from "@/lib/store/siteHeld";
import type { Catalog } from "@/lib/store/catalogDoc/types";
import { devWords } from "@/lib/store/queueText";
import type { ActionReply, DiscordSnapshot, DiscordUse, DiscordWho, DiscordWhoReply, HeldList, RefundList } from "@/lib/store/site";
import { isRequestId } from "@/lib/store/actions";
import { RATINGS_EXAMPLE, formatRatings, parseRatings } from "@/lib/store/ratingsText";
import { MAX_UNITS, shortOf, unitsOf } from "@/lib/store/quantity";
import { OTA_MAX_PLAYERS } from "@/lib/store/rules";

/** What /store needs from the store (src/lib/store/site.ts); a fake stands in for it in the tests. */
export type StorePort = {
  who(slug: string, discordId: string, o?: { team?: boolean; ratings?: boolean }): Promise<DiscordWhoReply>;
  /** The league's catalog; null: it couldn't be read, so nothing is bought, used or refunded. Left out (tests): the built-in one. */
  catalog?(slug: string): Promise<Catalog | null>;
  snapshot(who: DiscordWho): Promise<DiscordSnapshot>;
  /** What the member holds (null: couldn't be read). */
  held(slug: string, discordId: string): Promise<HeldList | null>;
  /** The read-only checks of a use, before Confirm is shown: the reason it can't be done, null when it can, or (for an OTA) the players
   *  as they will be once waiting uses are applied, which is what "from -> to" starts from. */
  check(who: DiscordWho, u: Omit<DiscordUse, "requestId">): Promise<string | { players: PlayerInfo[] } | null>;
  /** `price`: one's. `quantity` left out: one. */
  buy(who: DiscordWho, itemKey: string, requestId: string, price: number, quantity?: number): Promise<ActionReply>;
  use(who: DiscordWho, u: DiscordUse): Promise<ActionReply>;
  /** What the member can refund (items bought in the new store, unused, held), or why nothing can be. Read-only. */
  refundables(slug: string, discordId: string): Promise<RefundList>;
  /** `amount`: the Tickets the confirmation showed; the server refunds only when it would give exactly that. */
  refund(who: DiscordWho, itemKey: string, requestId: string, amount: number): Promise<ActionReply>;
};

/** The real thing, loaded only when /store runs (site.ts reaches the database and the session code). */
const realPort: StorePort = {
  who: async (slug, id, o) => (await import("@/lib/store/site")).whoIsDiscord(slug, id, o),
  catalog: async (slug) => (await import("@/lib/store/site")).discordCatalog(slug),
  snapshot: async (who) => (await import("@/lib/store/site")).discordSnapshot(who),
  held: async (slug, id) => (await import("@/lib/store/site")).discordHeld(slug, id),
  check: async (who, u) => (await import("@/lib/store/site")).discordCheckUse(who, u),
  buy: async (who, key, rid, price, quantity) => (await import("@/lib/store/site")).discordBuy(who, key, rid, price, quantity),
  use: async (who, u) => (await import("@/lib/store/site")).discordUse(who, u),
  refundables: async (slug, id) => (await import("@/lib/store/site")).discordRefundables(slug, id),
  refund: async (who, key, rid, amount) => (await import("@/lib/store/site")).discordRefund(who, key, rid, amount),
};

export type StoreEnv = {
  port: StorePort;
  /** A fresh request id for a confirmation (hex, no dashes: it has to fit in a button's custom_id). */
  newId: () => string;
  /** The league linked to this server (null: none). */
  slugFor: (guildId: string | undefined) => Promise<string | null>;
  /** The site's address, for links. */
  base: string;
};
const defaultSlugFor = async (guildId: string | undefined) => {
  if (!guildId) return null;
  const { leagueForGuild } = await import("./links");
  return (await leagueForGuild(guildId).catch(() => null))?.slug ?? null;
};
export const realEnv = (base: string): StoreEnv => ({ port: realPort, newId: () => randomUUID().replace(/-/g, ""), slugFor: defaultSlugFor, base });

const WITH_NO_MENTIONS = { parse: [] as string[] };
const say = (content: string, components: unknown[] = [], embeds?: Message["embeds"]): Message => ({ content, components, ...(embeds ? { embeds } : {}), flags: EPHEMERAL, allowed_mentions: WITH_NO_MENTIONS });
const userOf = (i: Interaction) => i.member?.user.id || i.user?.id || "";
const num = (n: number) => Math.round(n).toLocaleString("en-US");
const tickets = (n: number) => `${num(n)} Tickets`;

type Opt = { name: string; value?: string | number | boolean; focused?: boolean; options?: Opt[]; type: number };
/** /store's subcommand and its options (they sit one level down). */
function subOf(i: Interaction): { sub: string; opts: Opt[] } {
  const s = i.data?.options?.[0] as Opt | undefined;
  return s?.type === 1 ? { sub: s.name, opts: s.options || [] } : { sub: "", opts: (i.data?.options as Opt[] | undefined) || [] };
}
const optOf = (opts: Opt[], name: string) => opts.find((o) => o.name === name)?.value;

/** The league's catalog, or null when it couldn't be read. */
const rulesOf = async (env: StoreEnv, slug: string): Promise<Catalog | null> => (env.port.catalog ? env.port.catalog(slug) : DEFAULT_CATALOG);

const norm = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9 ]/g, "").trim();

// ---------- buttons ----------
// custom_id: "sb|<discord id>|<request id>|<item key>|<price of one>" (buy; "|<quantity>" after it when more than one), "su|<discord id>|<request id>|<item key>|<player id>|<choice or ->" (use),
// "sr|<discord id>|<request id>|<item key>|<Tickets shown>" (refund), "sx|<discord id>" (cancel). The Discord id is the member the confirmation was shown to; the request id is made when it is shown.
// An OTA's button has a 7th part, the second player's id or "-": "su|<discord id>|<request id>|<item key>|<player id>|-|<player 2 id or ->".
// The points per rating don't fit in a button: they ride on the confirmation's embed (otaEmbed) and are read and checked again on Confirm.
const buttons = (confirmId: string, cancelId: string) => [{ type: 1, components: [
  { type: 2, style: 3, label: "Confirm", custom_id: confirmId },
  { type: 2, style: 2, label: "Cancel", custom_id: cancelId },
] }];

// ---------- /store ----------

/** The reply to /store (private). `slug`: the league linked to this server. */
export async function storeCmd(i: Interaction, slug: string, env: StoreEnv): Promise<Message> {
  const { sub, opts } = subOf(i);
  const me = userOf(i);
  if (!me) return say("Couldn't tell who you are.");
  if (!i.guild_id) return say("Run /store in the league's own Discord server.");
  try {
    if (sub === "inventory") return await inventory(slug, me, env);
    if (sub === "buy") return await buyStart(slug, me, String(optOf(opts, "item") ?? ""), Number(optOf(opts, "quantity") ?? 1), env);
    if (sub === "use") return await startUse(slug, me, opts, env);
    if (sub === "refund") return await refundStart(slug, me, String(optOf(opts, "item") ?? ""), env);
    return say("Use `/store inventory`, `/store buy`, `/store use` or `/store refund`.");
  } catch (e) {
    console.error("discord /store failed", sub, e);
    return say("Something went wrong with the store. Nothing was bought, used or refunded; try again in a minute.");
  }
}

const SEASON_NOTE = "Nothing you use counts toward a limit before the first season starts.";

async function inventory(slug: string, me: string, env: StoreEnv): Promise<Message> {
  const w = await env.port.who(slug, me);
  if (!w.ok) return say(w.error);
  const s = await env.port.snapshot(w.who);
  const lines = [
    `**Your store**${s.season >= 1 ? ` (season ${s.season})` : ""}`,
    `Tickets: **${s.balance == null ? "couldn't read them" : num(s.balance)}**`,
    s.held.length ? `Items: ${s.held.map((h) => `${h.qty}x ${h.label}${h.carried ? " (old Extra OTA name)" : ""}`).join(", ")}` : "Items: none",
    s.limits.length
      ? `Used this season: ${s.limits.map((l) => `${l.label.replace(/ \(per Madden cycle\)$/, "")} ${l.used}/${l.limit}${l.counts === "purchases" ? " bought" : ""}${l.scope === "cycle" ? " (cycle)" : ""}`).join(", ")}`
      : SEASON_NOTE,
  ];
  if (s.blocked) lines.push("⚠️ A previous request needs an admin before you can buy or use again. Ask an admin to check it on the admin Store page's \"Needs an admin\" list.");
  if (s.needsAccess) lines.push("The store needs UnbelievaBoat inventory access: an admin re-authorizes the app.");
  for (const p of s.problems) if (!(s.needsAccess && /inventory access/i.test(p))) lines.push(`⚠️ ${p}`);
  return say(lines.join("\n"));
}

async function buyStart(slug: string, me: string, key: string, qty: number, env: StoreEnv): Promise<Message> {
  const catalog = await rulesOf(env, slug);
  if (!catalog) return say(CATALOG_UNREAD);
  const item = byKey(catalog, key);
  if (!item) return say("Pick an item from the list as you type.");
  if (!forSale(item)) return say(`**${item.label}** is no longer sold.`);
  if (!Number.isInteger(qty) || qty < 1) return say("The quantity has to be 1 or more.");
  if (qty > MAX_UNITS) return say(`The most in one purchase is ${num(MAX_UNITS)}.`);
  const w = await env.port.who(slug, me);
  if (!w.ok) return say(w.error);
  const s = await env.port.snapshot(w.who);
  const row = s.catalog.find((c) => c.key === key);
  const have = s.balance == null ? "" : `\nYou have ${tickets(s.balance)}.`;
  if (row?.blocked) return say(`You can't buy **${item.label}** right now: ${row.blocked.replace(/[.\s]+$/, "")}.${have}`);
  if (s.balance == null) return say("Couldn't read your Tickets from UnbelievaBoat. Try again in a minute.");
  if (s.balance < item.price) return say(`**${item.label}** costs ${tickets(item.price)} and you have ${tickets(s.balance)}.`);
  // several: refused here when they don't fit, saying how many do (Confirm checks it all again)
  const short = qty > 1 ? shortOf(item.label, item.price, qty, s.balance, row?.mostWhy ? { room: row.most!, block: row.mostWhy } : { room: qty, block: null }) : null;
  if (short) return say(short.error);
  const rid = env.newId(), total = item.price * qty;
  return say(
    `Buy **${unitsOf(item.label, qty)}** for **${tickets(total)}**?\nYou have ${tickets(s.balance)}; ${tickets(s.balance - total)} would be left.`,
    // one keeps the button it always had
    buttons(`sb|${me}|${rid}|${key}|${item.price}${qty > 1 ? `|${qty}` : ""}`, `sx|${me}`),
  );
}

/** /store refund item:...: shows what is given back, with Confirm and Cancel. Nothing moves until Confirm; the server checks it all again then. */
async function refundStart(slug: string, me: string, key: string, env: StoreEnv): Promise<Message> {
  const catalog = await rulesOf(env, slug);
  if (!catalog) return say(CATALOG_UNREAD);
  const item = byKey(catalog, key);
  if (!item) return say("Pick an item from the list as you type.");
  const w = await env.port.who(slug, me);
  if (!w.ok) return say(w.error);
  const list = await env.port.refundables(slug, me);
  if (!list.ok) return say(list.error);
  const r = list.items.find((x) => x.key === key);
  if (!r && list.ubError && !isSiteKey(key)) return say(list.ubError);
  if (!r) return say(`You can't refund **${item.label}**: only an unused item you bought on the site, in the archetype calculator or with \`/store buy\` can be refunded here. Items bought in UnbelievaBoat's own store: ask an admin.`);
  const rid = env.newId();
  return say(
    `Refund **${r.label}** for **${tickets(r.price)}**?\nOne ${r.label} leaves your inventory and the Tickets go back to your balance. It can't be undone.${r.count > 1 ? ` You can refund ${r.count} of these, one at a time.` : ""}`,
    buttons(`sr|${me}|${rid}|${key}|${r.price}`, `sx|${me}`),
  );
}

/** What an item does, for the confirmation. */
function effectLine(key: string, p: PlayerInfo, choice?: string, catalog: Catalog = DEFAULT_CATALOG): string {
  const item = byKey(catalog, key), effect = item?.effect;
  if (effect?.kind === "dev") return devWords(effect.from);
  if (effect?.kind === "fixed") {
    const pick = chosen(effect, choice);
    // one of several is named by its own words; the only one by what it changes
    return !pick ? "" : effect.choices.length > 1 ? pick.label : choiceShort(pick);
  }
  // done as written with nothing to say about it (the amnesty): what and for whom is all there is
  if (effect?.kind === "manual" && !effect.note) return `${item!.label.toLowerCase()} for ${p.name}`;
  return "";
}

/** The confirmation's embed for an OTA: each player's points in the form parseRatings reads back, one line per player, the first player first. */
const otaEmbed = (adds: Record<string, number>[]): NonNullable<Message["embeds"]> => [{ title: "Rating points (checked again when you confirm)", description: adds.map(formatRatings).join("\n") }];

/** The points of an OTA confirmation, read back from its embed: one entry per player, or an error. Never trusted: the shared path checks them again. */
function otaFromEmbed(description: string | undefined, players: number, allowed: readonly string[]): { ok: true; adds: Record<string, number>[] } | { ok: false } {
  const lines = String(description ?? "").slice(0, 1000).split("\n").map((l) => l.trim()).filter(Boolean);
  if (lines.length !== players) return { ok: false };
  const adds: Record<string, number>[] = [];
  for (const l of lines) { const r = parseRatings(l, allowed); if (!r.ok) return { ok: false }; adds.push(r.add); }
  return { ok: true, adds };
}

const strOpt = (opts: Opt[], name: string): string => { const v = optOf(opts, name); return v == null ? "" : String(v).trim(); };

/** "AWR 70 → 74 (+4), MCV 65 → 68 (+3)": each rating from where the player is (waiting uses counted) to where the points take it. */
function changeLine(ratings: Record<string, number>, add: Record<string, number>): string {
  return Object.entries(add).map(([a, n]) => { const now = ratings[a]; return `${a} ${typeof now === "number" ? `${now} → ${now + n}` : "?"} (+${n})`; }).join(", ");
}

async function startUse(slug: string, me: string, opts: Opt[], env: StoreEnv): Promise<Message> {
  const key = String(optOf(opts, "item") ?? "");
  const catalog = await rulesOf(env, slug);
  if (!catalog) return say(CATALOG_UNREAD);
  const item = byKey(catalog, key), kind = kindOfUse(key, catalog);
  if (!item) return say("Pick an item from the list as you type.");
  if (!kind) return say(`**${item.label}** can't be used from here. Ask an admin.`);
  const ota = kind === "ota";
  const w = await env.port.who(slug, me, { team: true, ...(ota ? { ratings: true } : {}) });
  if (!w.ok) return say(w.error);
  const who = w.who;
  const pid = Number(optOf(opts, "player"));
  const p = Number.isInteger(pid) ? who.players.find((x) => x.id === pid) : undefined;
  if (!p) return say("Pick a player on your own team from the list as you type.");
  const held = await env.port.held(slug, me);
  if (!held) return say(UB_ITEMS_UNREAD);
  if (!held.items.some((h) => h.key === key) && ubUnread(key, Boolean(held.ubFailed))) return say(UB_ITEMS_UNREAD);
  if (!held.items.some((h) => h.key === key) && held.siteFailed && isSiteKey(key)) return say(SITE_ITEMS_UNREAD);
  if (!held.items.some((h) => h.key === key)) return say(`You don't hold **${item.label}**. Buy one with \`/store buy\`.`);
  const choice = optOf(opts, "choice") == null ? undefined : String(optOf(opts, "choice"));
  const note = (optOf(opts, "note") == null ? "" : String(optOf(opts, "note"))).trim();
  // an input the item doesn't use is refused, not quietly dropped: the member would think the admin reads it
  if (note && kind !== "custom") {
    const takers = listedItems(catalog).filter((i) => i.effect.kind === "manual" && i.effect.note).map((i) => i.label);
    return say(`**${item.label}** doesn't take a note${takers.length ? ` (only ${andWords(takers)} ${takers.length === 1 ? "does" : "do"})` : ""}. Run it again without \`note:\`.`);
  }
  // only a fixed boost with more than one way to spend it asks which
  const fixed = fixedEffect(catalog, key), picks = fixed && fixed.choices.length > 1 ? fixed.choices : null;
  if (choice && !picks) {
    const takers = listedItems(catalog).filter((i) => i.effect.kind === "fixed" && i.effect.choices.length > 1).map((i) => i.label);
    return say(`**${item.label}** doesn't take a choice${takers.length ? ` (only the ${andWords(takers)} ${takers.length === 1 ? "does" : "do"})` : ""}. Run it again without \`choice:\`.`);
  }
  if (!ota && (strOpt(opts, "ratings") || strOpt(opts, "player2") || strOpt(opts, "ratings2"))) return say(`**${item.label}** doesn't take ratings (only OTAs do). Run it again without \`ratings:\`, \`player2:\` and \`ratings2:\`.`);
  if (picks && !picks.some((c) => c.key === choice)) return say(`Pick what the ${item.label} does with \`choice:\` (${picks.map(choicePhrase).join(", or ")}).`);
  if (kind === "custom") {
    if (!note) return say(`Say what you want done with \`note:\`: **${item.label}** needs a note for the admin.`);
    if (note.length > NOTE_MAX) return say(`The note is ${note.length} characters; the most is ${NOTE_MAX}.`);
  }

  // an OTA: the points per rating, for this player and (optionally) a second one of the same team
  let add: Record<string, number> | undefined, second: { player: PlayerInfo; add: Record<string, number> } | undefined;
  if (ota) {
    const site = `Easier on the site: <${env.base}/l/${slug}/store>`;
    const rule = pointsEffect(catalog, key)!, allowed = attributesOf(rule, catalog);
    const text = strOpt(opts, "ratings");
    if (!text) return say(`**${item.label}** needs the ratings to raise: run it again with \`ratings:\` like \`${RATINGS_EXAMPLE}\` (${rule.points} points, ${rule.perAttribute == null ? "no limit on one rating" : `at most +${rule.perAttribute} on one rating`}). ${site}`);
    const r = parseRatings(text, allowed);
    if (!r.ok) return say(`❌ \`ratings:\` ${r.error}`);
    add = r.add;
    const text2 = strOpt(opts, "ratings2"), id2 = strOpt(opts, "player2");
    if (id2 || text2) {
      if (Math.min(OTA_MAX_PLAYERS, rule.maxPlayers) < 2) return say(`**${item.label}** goes on one player.`);
      if (!id2) return say("`ratings2:` goes with `player2:`. Pick the second player from the list as you type, or leave both out.");
      const p2 = who.players.find((x) => String(x.id) === id2);
      if (!p2) return say("Pick the second player (`player2:`) from your own team in the list as you type.");
      if (p2.id === p.id) return say("`player2:` is the same player. Put all of one player's points in `ratings:`, or pick someone else.");
      if (!text2) return say(`Say what \`player2:\` gets with \`ratings2:\`, like \`${RATINGS_EXAMPLE}\`.`);
      const r2 = parseRatings(text2, allowed);
      if (!r2.ok) return say(`❌ \`ratings2:\` ${r2.error}`);
      second = { player: p2, add: r2.add };
    }
  }

  // the same checks the server makes (the item's rules on these players, the season's limits), read-only, so an ineligible use is refused up front
  const why = await env.port.check(who, {
    itemKey: key, playerId: p.id, ...(choice ? { choice } : {}), ...(note ? { note } : {}),
    ...(add ? { add } : {}), ...(second ? { second: { playerId: second.player.id, add: second.add } } : {}),
  });
  if (typeof why === "string") return say(`❌ ${why}`);
  const rid = env.newId();
  const team = who.team?.abbr ?? "?";

  if (ota && add) {
    // each player's ratings as they will be once waiting uses are applied (the check's players), else as the roster has them
    const now = (x: PlayerInfo) => (why?.players.find((y) => y.id === x.id) ?? x).ratings;
    const lines = [`**${p.name}**: ${changeLine(now(p), add)}`, ...(second ? [`**${second.player.name}**: ${changeLine(now(second.player), second.add)}`] : [])];
    const text = `Use **${item.label}** on **${p.name}** (${p.pos}, ${team})${second ? ` and **${second.player.name}** (${second.player.pos}, ${team})` : ""}?\n${lines.join("\n")}\nIt's recorded for an admin, who applies it in Madden. Easier on the site: <${env.base}/l/${slug}/store>`;
    return say(
      text,
      buttons(`su|${me}|${rid}|${key}|${p.id}|-|${second ? second.player.id : "-"}`, `sx|${me}`),
      // the points ride on the confirmation itself (a button id is too short for them): Discord sends them back with the tap
      otaEmbed([add, ...(second ? [second.add] : [])]),
    );
  }

  const effect = effectLine(key, p, choice, catalog);
  const text = `Use **${item.label}** on **${p.name}** (${p.pos}, ${team})?${effect ? `\nIt will: ${effect}.` : ""}\nIt's recorded for an admin, who applies it in Madden.${note ? "\nYour note is below." : ""}`;
  return say(
    text,
    buttons(`su|${me}|${rid}|${key}|${p.id}|${picks && choice ? choice : "-"}`, `sx|${me}`),
    // the note rides on the confirmation itself (a button id is too short for it): Discord sends it back with the tap
    note ? [{ title: "Note for the admin", description: note }] : undefined,
  );
}

// ---------- autocomplete ----------

type Choice = { name: string; value: string };

/** What a member holds, for the item box only: it is asked for on every keystroke, so it is kept 20 s. Never used for a buy or a use (they read UnbelievaBoat themselves). */
const HELD_TTL_MS = 20_000;
const heldCache = new WeakMap<StorePort, Map<string, { at: number; held: HeldList }>>();
async function heldForBox(port: StorePort, slug: string, me: string): Promise<HeldList | null> {
  let m = heldCache.get(port);
  if (!m) heldCache.set(port, (m = new Map()));
  const key = `${slug}|${me}`, hit = m.get(key);
  if (hit && Date.now() - hit.at < HELD_TTL_MS) return hit.held;
  const held = await port.held(slug, me);
  // a partial list (one side unreadable) is shown but not kept: the next keystroke asks again
  if (held && !held.ubFailed && !held.siteFailed) { if (m.size > 200) m.clear(); m.set(key, { at: Date.now(), held }); }
  return held;
}

/** What a member can refund, for the item box only (kept 20 s like the item box of /store use). Never used for a refund itself. */
const refundCache = new WeakMap<StorePort, Map<string, { at: number; items: { key: string; label: string; count: number; price: number }[] }>>();
async function refundsForBox(port: StorePort, slug: string, me: string) {
  let m = refundCache.get(port);
  if (!m) refundCache.set(port, (m = new Map()));
  const key = `${slug}|${me}`, hit = m.get(key);
  if (hit && Date.now() - hit.at < HELD_TTL_MS) return hit.items;
  const r = await port.refundables(slug, me);
  if (!r.ok) return [];
  if (r.ubError) return r.items; // partial: not kept
  if (m.size > 200) m.clear();
  m.set(key, { at: Date.now(), items: r.items });
  return r.items;
}

/** The boxes of /store buy, /store use and /store refund. Never throws: a box that can't be filled is empty. */
export async function storeAutocomplete(i: Interaction, slug: string, env: StoreEnv, via: "server" | "user" = "user"): Promise<Choice[]> {
  // like the command itself: only in the league's own linked server
  if (via !== "server" || !i.guild_id) return [];
  const { sub, opts } = subOf(i);
  const focused = opts.find((o) => o.focused);
  if (!focused) return [];
  const q = norm(String(focused.value ?? ""));
  const me = userOf(i);
  try {
    // an unreadable catalog still fills the boxes from the built-in one: the command itself then says why nothing can be done
    const catalog = (await rulesOf(env, slug)) ?? DEFAULT_CATALOG;
    if (focused.name === "item" && sub === "buy") {
      return listedItems(catalog).filter((it) => forSale(it) && (!q || norm(`${it.label} ${it.key}`).includes(q))).slice(0, 25)
        .map((it) => ({ name: `${it.label} · ${num(it.price)} Tickets`.slice(0, 100), value: it.key }));
    }
    if (focused.name === "item" && sub === "use") {
      const held = me ? await heldForBox(env.port, slug, me) : null;
      if (!held) return [];
      const qty = new Map<string, { label: string; qty: number }>();
      for (const h of held.items) {
        if (!kindOfUse(h.key, catalog)) continue; // nothing to use it on
        const e = qty.get(h.key);
        if (e) e.qty += h.qty; else qty.set(h.key, { label: h.label, qty: h.qty });
      }
      return [...qty].filter(([k, v]) => !q || norm(`${v.label} ${k}`).includes(q)).slice(0, 25).map(([k, v]) => ({ name: `${v.label} · you hold ${v.qty}`.slice(0, 100), value: k }));
    }
    if (focused.name === "item" && sub === "refund") {
      const items = me ? await refundsForBox(env.port, slug, me) : [];
      return items.filter((r) => !q || norm(`${r.label} ${r.key}`).includes(q)).slice(0, 25)
        .map((r) => ({ name: `${r.label} · ${num(r.price)} Tickets back${r.count > 1 ? ` · ${r.count} refundable` : ""}`.slice(0, 100), value: r.key }));
    }
    if (focused.name === "choice" && sub === "use") {
      const picks = fixedEffect(catalog, String(optOf(opts, "item") ?? ""))?.choices ?? [];
      return picks.length < 2 ? [] : picks.filter((c) => !q || norm(`${c.label} ${c.key}`).includes(q)).slice(0, 25).map((c) => ({ name: c.label.slice(0, 100), value: c.key }));
    }
    if ((focused.name === "player" || focused.name === "player2") && sub === "use") {
      const w = me ? await env.port.who(slug, me, { team: true }) : null;
      if (!w?.ok) return [];
      const key = String(optOf(opts, "item") ?? "");
      const pool = kindOfUse(key, catalog) ? eligiblePlayers(key, w.who.players, catalog) : w.who.players;
      const first = focused.name === "player2" ? String(optOf(opts, "player") ?? "") : ""; // the second player isn't the first
      return pool.filter((p) => String(p.id) !== first && (!q || norm(`${p.name} ${p.pos}`).includes(q))).slice(0, 25)
        .map((p) => ({ name: `${p.name} · ${p.pos} · ${DEV_NAMES[p.dev] ?? "?"}`.slice(0, 100), value: String(p.id) }));
    }
  } catch (e) { console.error("discord /store autocomplete failed", e); }
  return [];
}

// ---------- taps ----------

export type TapResult = { message?: Message; reply?: string };
/** Taps already being (or finished being) handled by this server instance, by request id: the second tap of a double click is told so
 *  and nothing is called again. (Across instances the database's request row and the member lock say the same thing.) */
const tapped = new Map<string, number>();
const TAPPED_MAX = 500;
function firstTap(rid: string): boolean {
  if (tapped.has(rid)) return false;
  tapped.set(rid, Date.now());
  if (tapped.size > TAPPED_MAX) for (const k of [...tapped.keys()].slice(0, tapped.size - TAPPED_MAX)) tapped.delete(k);
  return true;
}

const ALREADY = "That was already sent. Check `/store inventory` to see where it stands; don't tap again.";
const done = (text: string): TapResult => ({ message: say(text) });

/** Words for a refused or failed buy, use or refund. A request that still needs an admin says so and carries its id. */
function failText(body: Record<string, unknown>): string {
  const err = String(body.error || "That didn't go through.");
  const errs = Array.isArray(body.errors) ? (body.errors as unknown[]).map(String) : [];
  const msg = `❌ ${errs.length > 1 ? errs.join(" ") : err}`;
  return msg.length > 1900 ? `${msg.slice(0, 1899)}…` : msg; // Discord caps content at 2000
}

/** A Confirm or Cancel tap. The tapper must be the member the buttons were made for. */
export async function storeTap(i: ComponentInteraction, env: StoreEnv): Promise<TapResult> {
  const id = String(i.data?.custom_id || "");
  const parts = id.split("|");
  const me = userOf(i);
  if (!me || parts[1] !== me) return { reply: "Those buttons aren't yours. Run /store yourself." };
  if (parts[0] === "sx") return done("Cancelled. Nothing was bought, used or refunded.");

  const slug = await env.slugFor(i.guild_id).catch(() => null);
  if (!slug) return done("This server isn't linked to a league.");

  const catalog = await rulesOf(env, slug);
  if (!catalog) return { reply: CATALOG_UNREAD };

  if (parts[0] === "sb") {
    const [, , rid, key, shown, many] = parts;
    const qty = parts.length === 6 && /^[1-9]\d{0,3}$/.test(many) ? Number(many) : parts.length === 5 ? 1 : 0;
    if (!qty || !isRequestId(rid) || !byKey(catalog, key) || !/^\d{1,9}$/.test(shown)) return done("That button isn't valid any more. Run /store buy again.");
    if (!firstTap(rid)) return { reply: ALREADY };
    const w = await env.port.who(slug, me);
    if (!w.ok) { tapped.delete(rid); return done(w.error); }
    // the price on the button is only compared with the item's price now; it never sets it
    const r = await env.port.buy(w.who, key, rid, Number(shown), ...(qty > 1 ? [qty] : []));
    return result(r, rid, (b) => `✅ Bought **${unitsOf(String(b.item), Number(b.qty ?? 1))}** for **${tickets(Number(b.price))}**.${b.balance != null ? ` You have ${tickets(Number(b.balance))} left.` : ""}`);
  }

  if (parts[0] === "sr") {
    const [, , rid, key, shown] = parts;
    if (parts.length !== 5 || !isRequestId(rid) || !byKey(catalog, key) || !/^[1-9]\d{0,10}$/.test(shown)) return done("That button isn't valid any more. Run /store refund again.");
    if (!firstTap(rid)) return { reply: ALREADY };
    const w = await env.port.who(slug, me);
    if (!w.ok) { tapped.delete(rid); return done(w.error); }
    // the price on the button is only compared with what the server would refund; it never sets it
    const r = await env.port.refund(w.who, key, rid, Number(shown));
    return result(r, rid, (b) => `✅ Refunded **${String(b.item)}**: **${tickets(Number(b.price))}** back.${b.balance != null ? ` You have ${tickets(Number(b.balance))}.` : ""}`);
  }

  if (parts[0] === "su") {
    const [, , rid, key, pidText, choiceText, pid2Text] = parts;
    const pid = Number(pidText), ota = kindOfUse(key, catalog) === "ota";
    const pid2 = ota && pid2Text !== "-" ? Number(pid2Text) : null;
    // a use button has 6 parts, an OTA's has 7 (the second player's id or "-")
    const shape = ota ? parts.length === 7 && (pid2Text === "-" || (Number.isInteger(pid2) && (pid2 as number) > 0)) && choiceText === "-" : parts.length === 6 && (choiceText === "-" || Boolean(fixedEffect(catalog, key)?.choices.some((c) => c.key === choiceText)));
    if (!shape || !isRequestId(rid) || !byKey(catalog, key) || !Number.isInteger(pid) || pid <= 0) return done("That button isn't valid any more. Run /store use again.");
    // an OTA's points come back from the confirmation's embed and are read again; a note is the embed's text for the others
    let adds: Record<string, number>[] = [];
    if (ota) {
      const read = otaFromEmbed(i.message?.embeds?.[0]?.description, pid2 == null ? 1 : OTA_MAX_PLAYERS, attributesOf(pointsEffect(catalog, key)!, catalog));
      if (!read.ok) return done("I couldn't read the rating points on that confirmation. Run /store use again.");
      adds = read.adds;
    }
    if (!firstTap(rid)) return { reply: ALREADY };
    const w = await env.port.who(slug, me, { team: true, ...(ota ? { ratings: true } : {}) });
    if (!w.ok) { tapped.delete(rid); return done(w.error); }
    const note = ota ? undefined : i.message?.embeds?.[0]?.description?.slice(0, NOTE_MAX);
    const r = await env.port.use(w.who, {
      itemKey: key, requestId: rid, playerId: pid,
      ...(!ota && choiceText !== "-" ? { choice: choiceText } : {}), ...(note ? { note } : {}),
      ...(ota ? { add: adds[0], ...(pid2 != null ? { second: { playerId: pid2, add: adds[1] } } : {}) } : {}),
    });
    return result(r, rid, (b) => {
      const players = ((b.details as { players?: { name: string; position: string }[] } | undefined)?.players || []).map((p) => `**${p.name}** (${p.position})`).join(" and ");
      return `✅ Used **${String(b.item)}**${players ? ` on ${players}` : ""}. It's recorded for an admin to apply in Madden.`;
    });
  }
  return done("That button isn't valid any more.");
}

/** Turns the shared path's answer into a tap's result. A repeat or a busy lock leaves the message alone (the first tap edits it). */
function result(r: ActionReply, rid: string, ok: (body: Record<string, unknown>) => string): TapResult {
  const b = r.body;
  if (r.status === 200 && b.ok) return done(ok(b));
  if (b.code === "duplicate") return { reply: ALREADY };
  if (b.code === "busy") { tapped.delete(rid); return { reply: String(b.error) }; } // nothing was written: tapping Confirm again is fine
  return done(failText(b));
}

