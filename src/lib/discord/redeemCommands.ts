// /redeem in Discord (Nick, 2026-12-21, redemptions phase 4): pick an option of an open event, use the items on your own players, and see
// what you hold. It is the site's Redeem page with a different front door, in any league, store or not: Confirm runs the same server
// paths (src/lib/redemptions/site.ts pickFor and grantUseFor), so the member lock, every check and the posts in the redemption channels
// are the same. Nothing is written before Confirm.
//
// Who is asking: the Discord user of the interaction (never an id from an option or a button), their site account from the /connect link,
// their team from that account. A button carries its owner's Discord id and is refused for anyone else. Every id an option or a button
// carries is only looked up again: the event among the published ones, the item among what they hold, the player on their own team.
// Drafts are surprises: only published events are ever read here.
// Every reply is private (the route defers /redeem ephemerally). Taps answer "deferred update" and the work edits the message.
import { randomUUID } from "node:crypto";
import { EPHEMERAL, type Embed, type Message } from "./api";
import type { Interaction } from "./handlers";
import type { ComponentInteraction } from "./marketButtons";
import { RedemptionsUnavailable, WHEEL_PICK_TEXT } from "@/lib/redemptions/actions";
import { isRequestId } from "@/lib/store/actions";
import { noUnfurl } from "@/lib/store/announce";
import { DEV_NAMES, effectOfUse, NOTE_MAX, type PendingUse, type PlayerInfo } from "@/lib/store/eligibility";
import { andWords, attributesOf, choiceShort, chosen, fixedEffect, isLineOnly, itemLabel, listedItems, pointsEffect } from "@/lib/store/catalogDoc/lookup";
import { CHOICE_KEY_MAX } from "@/lib/store/catalogDoc/parse";
import type { Catalog } from "@/lib/store/catalogDoc/types";
import { devWords } from "@/lib/store/queueText";
import { formatRatings, parseRatings, RATINGS_EXAMPLE } from "@/lib/store/ratingsText";
import { OTA_MAX_PLAYERS } from "@/lib/store/rules";
import type { QueueRow } from "@/lib/store/queueText";
import { checkGrantUse, grantKind, grantPlayers, grantUseKeys, type GrantCheck, type GrantKind } from "@/lib/redemptions/grantCheck";
import { advanceWords, closeTime, eventPhase, isExpired, memberEvents, type HeldGrant } from "@/lib/redemptions/holdings";
import { grantViewOf } from "@/lib/redemptions/queue";
import { DEFAULT_REDEMPTION_CATALOG, grantDescription } from "@/lib/redemptions/inventory";
import { alternativesOf, DEV_STEP_KEY, MINI_OR_BULK_KEY, unitsText } from "@/lib/redemptions/specials";
import type { GrantUse, Redemption, RedemptionEvent, RedemptionOption } from "@/lib/redemptions/types";
import { wheelCapSeason, wheelUseByText } from "@/lib/redemptions/wheel";
import type { ActionReply, MemberTeam, UseForm } from "@/lib/redemptions/site";
import type { RedeemedUse } from "@/lib/redemptions/limitUses";

type RedeemMember = { leagueId: string; userId: string; discordId: string };
/** The league's published events and this member's own picks and uses. */
type RedeemData = { events: RedemptionEvent[]; picks: Redemption[]; uses: GrantUse[] };
type UseContext = { starts: string[]; /** The league year the last of `starts` belongs to. */ eaYear?: number | null; pending: PendingUse[]; applied: PendingUse[]; uses: RedeemedUse[] };

/** What /redeem needs from the site (src/lib/redemptions/discordPort.ts). */
export type RedeemPort = {
  who(slug: string, discordId: string): Promise<{ ok: true; who: RedeemMember } | { ok: false; error: string }>;
  data(who: RedeemMember): Promise<RedeemData>;
  team(slug: string, who: RedeemMember, withRatings: boolean): Promise<MemberTeam>;
  /** The league's redemption inventory; null when it can't be read (redeeming goes on, by the built-in one). Left out (tests): the
   *  built-in one. */
  catalog?(who: RedeemMember): Promise<Catalog | null>;
  /** The league's store catalog, for a wheel that follows the store's OTA caps; null when it can't be read. Left out (tests): as
   *  unread. */
  storeCatalog?(who: RedeemMember): Promise<Catalog | null>;
  /** What the check before Confirm needs besides the roster. */
  useContext(slug: string, who: RedeemMember): Promise<UseContext>;
  /** The member's uses still waiting for an admin. */
  waiting(who: RedeemMember): Promise<{ eventId: string; row: QueueRow }[]>;
  pick(who: RedeemMember, eventId: string, optionId: string): Promise<ActionReply>;
  use(slug: string, who: RedeemMember, form: UseForm, team: MemberTeam): Promise<ActionReply>;
};

/** The real thing, loaded only when /redeem runs. */
const real = async () => (await import("@/lib/redemptions/discordPort")).redeemPort();
const realPort: RedeemPort = {
  who: async (slug, id) => (await real()).who(slug, id),
  data: async (who) => (await real()).data(who),
  team: async (slug, who, ratings) => (await real()).team(slug, who, ratings),
  catalog: async (who) => { const port = await real(); return port.catalog ? port.catalog(who) : DEFAULT_REDEMPTION_CATALOG; },
  storeCatalog: async (who) => (await (await real()).storeCatalog?.(who)) ?? null,
  useContext: async (slug, who) => (await real()).useContext(slug, who),
  waiting: async (who) => (await real()).waiting(who),
  pick: async (who, eventId, optionId) => (await real()).pick(who, eventId, optionId),
  use: async (slug, who, form, team) => (await real()).use(slug, who, form, team),
};

export type RedeemEnv = {
  port: RedeemPort;
  /** A fresh request id for a confirmation (hex, no dashes: it has to fit in a button's custom_id). */
  newId: () => string;
  /** The league linked to this server (null: none). */
  slugFor: (guildId: string | undefined) => Promise<string | null>;
  now: () => Date;
  /** The site's address, for links. */
  base: string;
};
const defaultSlugFor = async (guildId: string | undefined) => {
  if (!guildId) return null;
  const { leagueForGuild } = await import("./links");
  return (await leagueForGuild(guildId).catch(() => null))?.slug ?? null;
};
export const realEnv = (base: string): RedeemEnv => ({ port: realPort, newId: () => randomUUID().replace(/-/g, ""), slugFor: defaultSlugFor, now: () => new Date(), base });

const rulesOf = async (env: RedeemEnv, who: RedeemMember): Promise<Catalog> => (await env.port.catalog?.(who)) ?? DEFAULT_REDEMPTION_CATALOG;
/** The ratings a points item can raise. */
const raisable = (catalog: Catalog, key: string): string[] | undefined => { const e = pointsEffect(catalog, key); return e ? attributesOf(e, catalog) : undefined; };

// ---------- words and shapes ----------

const NO_MENTIONS = { parse: [] as string[] };
/** Always sends components and embeds, so an edit after a tap leaves no old buttons or confirmation behind. */
const say = (content: string, components: unknown[] = [], embeds: Embed[] = []): Message => ({ content, components, embeds, flags: EPHEMERAL, allowed_mentions: NO_MENTIONS });
const userOf = (i: Interaction) => i.member?.user.id || i.user?.id || "";
const plain = (s: string) => noUnfurl(s.replace(/\s+/g, " ").trim());
const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
const at = (iso: string) => `<t:${Math.floor(Date.parse(iso) / 1000)}:f>`;
/** As many whole lines as fit, with "…" when some were left out. */
function fit(lines: readonly string[], max: number): { text: string; cut: boolean } {
  const all = lines.join("\n");
  if (all.length <= max) return { text: all, cut: false };
  const head = all.slice(0, max - 2), end = head.lastIndexOf("\n");
  return { text: `${end > 0 ? head.slice(0, end) : head}\n…`, cut: true };
}

type Opt = { name: string; value?: string | number | boolean; focused?: boolean; options?: Opt[]; type: number };
function subOf(i: Interaction): { sub: string; opts: Opt[] } {
  const s = i.data?.options?.[0] as Opt | undefined;
  return s?.type === 1 ? { sub: s.name, opts: s.options || [] } : { sub: "", opts: (i.data?.options as Opt[] | undefined) || [] };
}
const optOf = (opts: Opt[], name: string) => opts.find((o) => o.name === name)?.value;
const strOpt = (opts: Opt[], name: string): string => { const v = optOf(opts, name); return v == null ? "" : String(v).trim(); };
const numOpt = (opts: Opt[], name: string): number | undefined => { const v = optOf(opts, name); return v == null || v === "" ? undefined : Number(v); };
const norm = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9 ]/g, "").trim();

type Line = { event: RedemptionEvent; option: string; held: HeldGrant };
const eventsOf = (d: RedeemData, now: Date) => memberEvents(d.events, d.picks, d.uses, now);
/** Every item of every pick of the member's, used-up and expired ones included. */
const linesOf = (d: RedeemData, now: Date): Line[] => eventsOf(d, now).flatMap((e) => (e.mine ? e.mine.held.map((held) => ({ event: e.event, option: e.mine!.option, held })) : []));
const expiredText = (title: string) => `Your items from ${title} expired, so nothing new can be used.`;

// ---------- buttons ----------
// custom_id: "rdo|<discord id>|<option id>" (an option), "rdb|<discord id>|<option id>" (back to that event's options),
// "rdc|<discord id>|<request id>|<option id>" (confirm a pick), "rdu|<discord id>|<request id>|<held item id without dashes>" (confirm a
// use), "rdx|<discord id>" (cancel). The rest of a use doesn't fit in a button: it rides on the confirmation's embed (packForm) and is
// read and checked again on Confirm.

export const isRedeemTap = (customId: string): boolean => /^rd[obcux]\|/.test(customId);
const button = (style: number, label: string, customId: string) => ({ type: 2, style, label: clip(label, 80), custom_id: customId });
const row = (...components: unknown[]) => ({ type: 1, components });

const bare = (uuid: string) => uuid.replace(/-/g, "");
const dashed = (hex: string) => `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;

type Form = Pick<UseForm, "players" | "choice" | "note" | "units" | "as" | "expectItemKey">;

/** The confirmation's embed: the points (one line per player) or the note as its text, and in its footer the ids, the counts and the item
 *  key the check resolved to (which step a Dev Increase was shown as, or what an OTA-XL was to be used as). */
function packForm(f: Form, itemKey: string): Embed {
  const [a, b] = f.players;
  const description = a?.add ? f.players.map((p) => formatRatings(p.add!)).join("\n") : f.note;
  return {
    title: "Checked again when you confirm",
    ...(description ? { description } : {}),
    footer: { text: `ref ${a?.id ?? "-"} ${b?.id ?? "-"} ${f.choice ?? "-"} ${f.units?.mini ?? 0}.${f.units?.bulk ?? 0} ${itemKey}` },
  };
}

/** A choice is any key a catalog allows (catalogDoc/parse.ts), or "-". */
const FOOTER = new RegExp(`^ref (\\d{1,15}|-) (\\d{1,15}|-) ([a-z0-9_]{1,${CHOICE_KEY_MAX}}|-) (\\d{1,2})\\.(\\d{1,2}) ([a-z0-9_:]{1,40})$`);

/** packForm read back, or null. Never trusted: the shared path checks all of it again. `grantKey`: the held item's. */
function readForm(embed: Embed | undefined, kind: GrantKind, catalog: Catalog, grantKey: string): Form | null {
  const m = FOOTER.exec(String(embed?.footer?.text ?? ""));
  if (!m) return null;
  const ids = [m[1], m[2]].filter((x) => x !== "-").map(Number);
  const text = String(embed?.description ?? "").slice(0, 1000);
  const choice = m[3] === "-" ? undefined : m[3], expectItemKey = m[6];
  if (kind === "ota") {
    const as = alternativesOf(grantKey).includes(expectItemKey) ? expectItemKey : undefined;
    const allowed = raisable(catalog, as ?? grantKey);
    const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
    if (!ids.length || lines.length !== ids.length) return null;
    const players: Form["players"] = [];
    for (const [n, l] of lines.entries()) { const r = parseRatings(l, allowed); if (!r.ok) return null; players.push({ id: ids[n], add: r.add }); }
    return { players, expectItemKey, ...(as ? { as } : {}) };
  }
  return {
    expectItemKey,
    players: ids.map((id) => ({ id })),
    ...(choice ? { choice } : {}),
    ...(text ? { note: text } : {}),
    ...(kind === "mini_or_bulk" ? { units: { mini: Number(m[4]), bulk: Number(m[5]) } } : {}),
  };
}

// ---------- /redeem ----------

const NOTHING = "Nothing was picked or used.";
/** The shared paths' messages are written for the site's pages; in Discord there is no page to reload. Longest first. */
const SITE_WORDS: [string, string][] = [
  ["Reload the page and check before trying again.", "Check `/redeem mine` before you try again: it may have gone through."],
  ["Reload the page and pick again.", "Run /redeem pick again."],
  ["Reload the page to see where it stands.", "Check `/redeem mine` to see where it stands."],
  ["Reload the page.", "Check `/redeem mine`, then try again."],
];
const discordWords = (text: string): string => SITE_WORDS.reduce((t, [site, here]) => t.split(site).join(here), text);
const failed = (what: string, e: unknown): Message => {
  console.error(`discord /redeem ${what} failed`, e);
  // "not switched on" and an unreadable database say so in their own words
  const text = e instanceof RedemptionsUnavailable ? e.message : `Something went wrong with redemptions. ${NOTHING} Try again in a minute.`;
  return say(discordWords(text));
};

/** The reply to /redeem (private). `slug`: the league linked to this server. */
export async function redeemCmd(i: Interaction, slug: string, env: RedeemEnv): Promise<Message> {
  const { sub, opts } = subOf(i);
  const me = userOf(i);
  if (!me) return say("Couldn't tell who you are.");
  if (!i.guild_id) return say("Run /redeem in the league's own Discord server.");
  if (sub !== "pick" && sub !== "use" && sub !== "mine") return say("Use `/redeem pick`, `/redeem use` or `/redeem mine`.");
  try {
    const w = await env.port.who(slug, me);
    if (!w.ok) return say(w.error);
    const data = await env.port.data(w.who);
    if (sub === "pick") return pickStart(data, strOpt(opts, "event"), me, slug, env);
    if (sub === "use") return await startUse(slug, w.who, data, opts, env);
    return await mine(slug, w.who, data, env);
  } catch (e) {
    return failed(sub, e);
  }
}

// ---------- pick ----------

/** Why this member can't pick from the event now, or null. */
function notPickable(event: RedemptionEvent, data: RedeemData, now: Date): string | null {
  if (event.kind === "wheel") return WHEEL_PICK_TEXT;
  const mine = data.picks.find((p) => p.eventId === event.id && p.status === "active");
  if (mine) {
    const label = event.options.find((o) => o.id === mine.optionId)?.label;
    return `You already picked ${label ? `**${plain(label)}**` : "an option"} for **${plain(event.title)}**. \`/redeem mine\` shows what you hold.`;
  }
  const phase = eventPhase(event, now);
  return phase === "open" ? null : phase === "upcoming" ? "Picking hasn't opened yet." : "Picking has closed.";
}

const itemLines = (o: RedemptionOption, catalog?: Catalog) => o.items.map((i) => {
  // `catalog` given: the two redemption-only items also say what they do
  const does = catalog && (i.grantKey === DEV_STEP_KEY || i.grantKey === MINI_OR_BULK_KEY) ? grantDescription(i.grantKey, catalog) : undefined;
  const what = does ? `: ${does}` : "";
  return `• ${i.qty} × ${plain(i.label)}${what}`;
});

/** The event's options: their items, and a button for each. */
function optionsScreen(event: RedemptionEvent, me: string, slug: string, env: RedeemEnv): Message {
  // Discord takes 1,024 characters a field and 6,000 an embed
  const room = Math.min(1024, Math.floor(5500 / Math.max(1, event.options.length)));
  let cut = false;
  const fields = event.options.map((o) => {
    const f = fit(itemLines(o), room);
    cut ||= f.cut;
    return { name: clip(plain(o.label), 250), value: f.text || "(nothing)" };
  });
  const close = closeTime(event);
  const content = [
    `🎁 **${plain(event.title)}**: pick one option. The pick is final.`,
    close ? `Picking closes ${at(close)}.${event.useBy ? ` Use your items by ${at(event.useBy)}.` : ""}` : `Picking closes and unused items expire at ${advanceWords(event)}.`,
    ...(cut ? [`The full lists are on the site: <${env.base}/l/${slug}/redeem>`] : []),
  ].join("\n");
  const rows = [];
  for (let n = 0; n < event.options.length; n += 5) rows.push(row(...event.options.slice(n, n + 5).map((o) => button(1, o.label, `rdo|${me}|${o.id}`))));
  return say(content, rows, [{ fields }]);
}

function pickStart(data: RedeemData, eventId: string, me: string, slug: string, env: RedeemEnv): Message {
  const event = data.events.find((e) => e.id === eventId);
  // a draft's id answers exactly like a made-up one
  if (!event) return say("Pick an event from the list as you type. An event shows there while it's open for picking.");
  const why = notPickable(event, data, env.now());
  return why ? say(why) : optionsScreen(event, me, slug, env);
}

const CHANGED = "The options changed, or the event isn't available any more. Run /redeem pick again.";
const findOption = (data: RedeemData, optionId: string) => {
  for (const event of data.events) { const option = event.options.find((o) => o.id === optionId); if (option) return { event, option }; }
  return null;
};

// ---------- use ----------

/** " as **OL-OTA-XL**" when a held item is used as one of its alternatives, else nothing. */
const asWords = (catalog: Catalog, grantKey: string, itemKey: string | undefined): string =>
  (itemKey && alternativesOf(grantKey).includes(itemKey) ? ` as **${plain(itemLabel(catalog, itemKey))}**` : "");
/** How to get the other choice, said while the held item is used as itself; nothing for an item with no other choice. */
function asHint(catalog: Catalog, grantKey: string, useAs: string): string {
  const other = useAs === grantKey ? grantUseKeys(grantKey, catalog)[1] : undefined;
  if (!other) return "";
  const rule = pointsEffect(catalog, other);
  return `For an ${plain(itemLabel(catalog, other))} instead${rule ? ` (${rule.points} points${isLineOnly(rule.positions) ? ", offensive linemen only" : ""})` : ""}, run /redeem use again with \`as:\`.`;
}

const changeLine = (from: Record<string, number> | undefined, add: Record<string, number>): string =>
  Object.entries(add).map(([code, n]) => { const now = from?.[code]; return `${code} ${typeof now === "number" ? `${now} → ${now + n}` : "?"} (+${n})`; }).join(", ");

/** Exactly what Confirm will queue. */
function summary(line: Line, check: Extract<GrantCheck, { ok: true }>, team: string, catalog: Catalog): string {
  const d = check.details, kind = grantKind(line.held.grantKey, catalog), effect = d.effect;
  const people = d.players.map((p) => `**${p.name}** (${p.position}, ${team})`).join(" and ");
  const what: string[] = [];
  if (kind === "ota") for (const p of d.players) what.push(`**${p.name}**: ${changeLine(d.from?.[p.id], d.add?.[p.id] ?? {})}`);
  else if (effect?.kind === "dev") what.push(`It will: Dev: ${devWords(effect.from)}.`);
  else if (d.units) what.push(`It will: ${unitsText(d.units, effect)}.`);
  else if (effect?.kind === "fixed") {
    const pick = chosen(effect, d.choice);
    if (pick) what.push(`It will: ${effect.choices.length > 1 ? pick.label : choiceShort(pick)}.`);
  } else if (effect?.kind === "manual" && !effect.note) what.push(`It will: ${itemLabel(catalog, check.itemKey, line.held.label).toLowerCase()} for ${d.players[0]?.name}.`);
  const event = line.event;
  const hint = asHint(catalog, line.held.grantKey, check.itemKey);
  return [
    `Use **${plain(line.held.label)}**${asWords(catalog, line.held.grantKey, check.itemKey)}${people ? ` on ${people}` : ""}?`,
    ...what,
    `From **${plain(event.title)}** (${plain(line.option)}): ${line.held.left - check.qty} of ${line.held.granted} would be left.`,
    ...(line.held.unlocked ? ["An admin unlocked this item past its use-by date."] : line.held.useBy ? [`Your items from this event expire ${at(line.held.useBy)}.`]
      : advanceWords(event) ? [`Your items from this event expire at ${advanceWords(event)}.`]
      : event.kind === "wheel" ? [`${wheelUseByText(event.useByWeek!)}.`] : []),
    ...(hint ? [hint] : []),
    `It's recorded for an admin, who applies it in Madden.${d.note ? "\nYour note is below." : ""}`,
  ].join("\n");
}

async function startUse(slug: string, who: RedeemMember, data: RedeemData, opts: Opt[], env: RedeemEnv): Promise<Message> {
  const itemId = strOpt(opts, "item");
  const line = linesOf(data, env.now()).find((l) => l.held.optionItemId === itemId);
  if (!line) return say("Pick an item you hold from the list as you type. `/redeem mine` shows what you hold.");
  const own = await env.port.catalog?.(who), catalog = own ?? DEFAULT_REDEMPTION_CATALOG;
  const { held } = line, label = `**${plain(held.label)}**`, kind = grantKind(held.grantKey, catalog);
  if (held.busted) return say(`Your reward from **${plain(line.event.title)}** was wiped by the coin flip, so there's nothing to use.`);
  if (held.expired) return say(expiredText(plain(line.event.title)));
  if (held.left < 1) return say(`You've used all of your ${label}.`);
  if (!kind) return say(`${label} can't be used from here. Ask an admin.`);

  // an input the item doesn't use is refused, not quietly dropped: the member would think the admin reads it
  const ota = kind === "ota";
  const useAs = strOpt(opts, "as") || held.grantKey;
  if (!grantUseKeys(held.grantKey, catalog).includes(useAs)) {
    return say(`${label} can't be used as ${plain(itemLabel(catalog, useAs))}.${alternativesOf(held.grantKey).length ? "" : " Run it again without `as:`."}`);
  }
  const note = strOpt(opts, "note"), choice = strOpt(opts, "choice"), mini = numOpt(opts, "mini"), bulk = numOpt(opts, "bulk");
  if (note && kind !== "custom" && kind !== "custom_grant") return say(`${label} doesn't take a note. Run it again without \`note:\`.`);
  if (choice && (kind === "mini_or_bulk" || !((fixedEffect(catalog, held.grantKey)?.choices.length ?? 0) > 1))) {
    const takers = listedItems(catalog).filter((i) => i.key !== MINI_OR_BULK_KEY && i.effect.kind === "fixed" && i.effect.choices.length > 1).map((i) => i.label);
    return say(`${label} doesn't take a choice${takers.length ? ` (only the ${andWords(takers)} ${takers.length === 1 ? "does" : "do"})` : ""}. Run it again without \`choice:\`.`);
  }
  if (!ota && (strOpt(opts, "ratings") || strOpt(opts, "player2") || strOpt(opts, "ratings2"))) return say(`${label} doesn't take ratings (only OTAs do). Run it again without \`ratings:\`, \`player2:\` and \`ratings2:\`.`);
  if (kind !== "mini_or_bulk" && (mini != null || bulk != null)) return say(`${label} doesn't take \`mini:\` or \`bulk:\`. Run it again without them.`);
  if (note.length > NOTE_MAX) return say(`The note is ${note.length} characters; the most is ${NOTE_MAX}.`);

  const team = await env.port.team(slug, who, ota);
  if (!team.team) return say("You don't run a team in this league, so there's no one to use an item on. (If you do, connect your EA account on the site or ask an admin to set your team.)");
  const onTeam = (id: string) => team.players.find((p) => String(p.id) === id);
  const pid = strOpt(opts, "player");
  const p = pid ? onTeam(pid) : undefined;
  if (pid && !p) return say("Pick a player on your own team from the list as you type.");

  const form: Form = {
    players: p ? [{ id: p.id }] : [],
    ...(useAs !== held.grantKey ? { as: useAs } : {}),
    ...(choice ? { choice } : {}), ...(note ? { note } : {}),
    ...(kind === "mini_or_bulk" ? { units: { mini: mini ?? 0, bulk: bulk ?? 0 } } : {}),
  };

  if (ota) {
    if (!p) return say(`Pick the player for ${label} with \`player:\`.`);
    const text = strOpt(opts, "ratings");
    if (!text) return say(`${label} needs the ratings to raise: run it again with \`ratings:\` like \`${RATINGS_EXAMPLE}\`. Easier on the site: <${env.base}/l/${slug}/redeem>`);
    const rule = pointsEffect(catalog, useAs)!, allowed = attributesOf(rule, catalog);
    const r = parseRatings(text, allowed);
    if (!r.ok) return say(`❌ \`ratings:\` ${r.error}`);
    form.players = [{ id: p.id, add: r.add }];
    const text2 = strOpt(opts, "ratings2"), id2 = strOpt(opts, "player2");
    if (id2 || text2) {
      if (Math.min(OTA_MAX_PLAYERS, rule.maxPlayers) < 2) return say(`${label} goes on one player.`);
      if (!id2) return say("`ratings2:` goes with `player2:`. Pick the second player from the list as you type, or leave both out.");
      const p2 = onTeam(id2);
      if (!p2) return say("Pick the second player (`player2:`) from your own team in the list as you type.");
      if (p2.id === p.id) return say("`player2:` is the same player. Put all of one player's points in `ratings:`, or pick someone else.");
      if (!text2) return say(`Say what \`player2:\` gets with \`ratings2:\`, like \`${RATINGS_EXAMPLE}\`.`);
      const r2 = parseRatings(text2, allowed);
      if (!r2.ok) return say(`❌ \`ratings2:\` ${r2.error}`);
      form.players.push({ id: p2.id, add: r2.add });
    }
  }

  // the checks the server makes under the lock on Confirm, read-only here, so an ineligible use is refused up front
  const ctx = await env.port.useContext(slug, who);
  const storeCaps = line.event.kind === "wheel" && Boolean(line.event.storeCaps);
  const store = storeCaps ? (await env.port.storeCatalog?.(who)) ?? null : null;
  const check = checkGrantUse(held.grantKey, held.label, held.left, form,
    { roster: new Map(team.players.map((x) => [x.id, x] as const)), pending: ctx.pending, applied: ctx.applied, uses: ctx.uses, starts: ctx.starts, now: env.now(), catalog, catalogUnread: own === null, ...(line.event.kind === "wheel" ? { wheel: true } : {}), ...(storeCaps ? { storeCaps, store, capSeason: wheelCapSeason(line.event.useBySeason, ctx.starts, ctx.eaYear) } : {}) });
  if (!check.ok) return say(clip([`❌ ${check.errors.join(" ")}`, asHint(catalog, held.grantKey, useAs)].filter(Boolean).join("\n"), 1900));

  const rid = env.newId();
  return say(
    summary(line, check, team.team.abbr, catalog),
    [row(button(3, "Confirm", `rdu|${who.discordId}|${rid}|${bare(held.optionItemId)}`), button(2, "Cancel", `rdx|${who.discordId}`))],
    [packForm(form, check.itemKey)],
  );
}

// ---------- mine ----------

async function mine(slug: string, who: RedeemMember, data: RedeemData, env: RedeemEnv): Promise<Message> {
  const now = env.now(), shown = eventsOf(data, now);
  if (!shown.length) return say("There's nothing to redeem right now, and you don't hold any items.");
  const waiting = shown.some((e) => e.mine) ? await env.port.waiting(who) : [];
  const catalog = waiting.length ? await rulesOf(env, who) : DEFAULT_REDEMPTION_CATALOG;
  const lines: string[] = [];
  for (const e of shown) {
    if (lines.length) lines.push("");
    const title = `**${plain(e.event.title)}**`;
    if (!e.mine) {
      const close = closeTime(e.event);
      lines.push(e.phase === "open" ? `${title}: you haven't picked yet. Picking closes ${close ? at(close) : `at ${advanceWords(e.event)}`} (\`/redeem pick\`).` : `${title}: picking opens ${at(e.event.opensAt)}.`);
      continue;
    }
    const wheel = e.event.kind === "wheel";
    lines.push(wheel
      ? `${title} · your wheel reward: **${plain(e.mine.option)}**${e.mine.flip === "doubled" ? " (doubled)" : ""}`
      : `${title} · you picked **${plain(e.mine.option)}**`);
    if (e.mine.flip === "busted") { lines.push("Wiped by the coin flip: nothing to use."); continue; }
    for (const h of e.mine.held) lines.push(`• ${plain(h.label)}: ${h.used} used, ${h.left} ${h.expired && h.left ? "expired" : h.returned ? "left (refunded after the use-by, no deadline)" : "left"}`);
    // past the use-by with nothing expired: what's left was unlocked by an admin or came back with a refund, and has no date
    lines.push(!e.event.useBy ? (wheel ? `${wheelUseByText(e.event.useByWeek!)}.` : advanceWords(e.event) ? `Use by ${advanceWords(e.event)}.` : "No use-by date.") : e.mine.held.some((h) => h.expired && h.left > 0) ? `Expired ${at(e.event.useBy)}: what's left can't be used.`
      : isExpired(e.event.useBy, new Date()) ? `The use-by passed ${at(e.event.useBy)}; what's left can still be used (unlocked by an admin, or brought back by a refund).` : `Use by ${at(e.event.useBy)}.`);
    for (const u of waiting.filter((x) => x.eventId === e.event.id)) {
      const v = grantViewOf(u.row, { catalog });
      const on = v.players.map((p) => `${p.name} (${p.position})${p.todo ? `: ${p.todo}` : ""}`).join("; ");
      lines.push(`⏳ Waiting for an admin: ${plain(v.item)}${on ? ` on ${on}` : ""}${v.note ? ` · "${plain(v.note)}"` : ""}`);
    }
  }
  const link = `\nOn the site: <${env.base}/l/${slug}/redeem>`;
  return say(`${fit(lines, 1990 - link.length).text}${link}`);
}

// ---------- autocomplete ----------

type Choice = { name: string; value: string };

/** For the boxes only: they are asked for on every keystroke, so the member's data is kept 20 s. Never used for a pick or a use. */
const BOX_TTL_MS = 20_000;
type Box = { at: number; who: RedeemMember; data: RedeemData };
const boxCache = new WeakMap<RedeemPort, Map<string, Box>>();
/** After a pick or a use: what the boxes kept is out of date. */
const forgetBox = (port: RedeemPort, slug: string, me: string) => boxCache.get(port)?.delete(`${slug}|${me}`);
async function boxData(port: RedeemPort, slug: string, me: string): Promise<Box | null> {
  let m = boxCache.get(port);
  if (!m) boxCache.set(port, (m = new Map()));
  const key = `${slug}|${me}`, hit = m.get(key);
  if (hit && Date.now() - hit.at < BOX_TTL_MS) return hit;
  const w = await port.who(slug, me);
  if (!w.ok) return null;
  const box = { at: Date.now(), who: w.who, data: await port.data(w.who) };
  if (m.size > 200) m.clear();
  m.set(key, box);
  return box;
}

/** The boxes of /redeem pick and /redeem use. Never throws: a box that can't be filled is empty. */
export async function redeemAutocomplete(i: Interaction, slug: string, env: RedeemEnv, via: "server" | "user" = "user"): Promise<Choice[]> {
  // like the command itself: only in the league's own linked server
  if (via !== "server" || !i.guild_id) return [];
  const { sub, opts } = subOf(i);
  const focused = opts.find((o) => o.focused);
  const me = userOf(i);
  if (!focused || !me) return [];
  const q = norm(String(focused.value ?? ""));
  try {
    const box = await boxData(env.port, slug, me);
    if (!box) return [];
    const now = env.now();
    if (focused.name === "event" && sub === "pick") {
      return eventsOf(box.data, now).filter((e) => e.phase === "open" && !e.mine && (!q || norm(e.event.title).includes(q))).slice(0, 25)
        .map((e) => ({ name: clip(e.event.title, 100), value: e.event.id }));
    }
    if (focused.name === "item" && sub === "use") {
      return linesOf(box.data, now).filter((l) => l.held.left > 0 && !l.held.expired && (!q || norm(`${l.held.label} ${l.event.title}`).includes(q))).slice(0, 25)
        .map((l) => ({ name: clip(`${l.held.label} · ${l.held.left} left · ${l.event.title}`, 100), value: l.held.optionItemId }));
    }
    if (focused.name === "choice" && sub === "use") {
      const held = linesOf(box.data, now).find((l) => l.held.optionItemId === strOpt(opts, "item"))?.held;
      const picks = held && held.grantKey !== MINI_OR_BULK_KEY ? fixedEffect(await rulesOf(env, box.who), held.grantKey)?.choices ?? [] : [];
      return picks.length < 2 ? [] : picks.filter((c) => !q || norm(`${c.label} ${c.key}`).includes(q)).slice(0, 25).map((c) => ({ name: clip(c.label, 100), value: c.key }));
    }
    if ((focused.name === "player" || focused.name === "player2") && sub === "use") {
      const team = await env.port.team(slug, box.who, false);
      const itemId = strOpt(opts, "item");
      const key = linesOf(box.data, now).find((l) => l.held.optionItemId === itemId)?.held.grantKey;
      let pool: PlayerInfo[] = team.players;
      if (key) {
        // only a dev upgrade depends on what is already waiting or applied
        const catalog = await rulesOf(env, box.who);
        const kind = grantKind(key, catalog);
        const ctx = kind === "dev" || kind === "dev_step" ? await env.port.useContext(slug, box.who) : null;
        pool = grantPlayers(key, team.players, ctx?.pending ?? [], ctx?.applied ?? [], catalog, strOpt(opts, "as") || undefined);
      }
      const first = focused.name === "player2" ? strOpt(opts, "player") : ""; // the second player isn't the first
      return pool.filter((p) => String(p.id) !== first && (!q || norm(`${p.name} ${p.pos}`).includes(q))).slice(0, 25)
        .map((p) => ({ name: clip(`${p.name} · ${p.pos} · ${DEV_NAMES[p.dev] ?? "?"}`, 100), value: String(p.id) }));
    }
  } catch (e) { console.error("discord /redeem autocomplete failed", e); }
  return [];
}

// ---------- taps ----------

export type TapResult = { message?: Message; reply?: string };
/** Confirms already being (or finished being) handled by this server instance, by request id: the second tap of a double click is told
 *  so and nothing is called again. (Across instances the database's one-active-pick and request rows say the same thing.) */
const tapped = new Set<string>();
const TAPPED_MAX = 500;
function firstTap(rid: string): boolean {
  if (tapped.has(rid)) return false;
  tapped.add(rid);
  if (tapped.size > TAPPED_MAX) tapped.delete(tapped.values().next().value as string);
  return true;
}

const ALREADY = "That was already sent. Check `/redeem mine` to see where it stands; don't tap again.";
const done = (text: string): TapResult => ({ message: say(text) });
const failText = (body: Record<string, unknown>): string => {
  const errs = Array.isArray(body.errors) ? (body.errors as unknown[]).map(String) : [];
  return clip(discordWords(`❌ ${errs.length > 1 ? errs.join(" ") : String(body.error || "That didn't go through.")}`), 1900);
};

/** A tap on one of /redeem's buttons. The tapper must be the member the buttons were made for. */
export async function redeemTap(i: ComponentInteraction, env: RedeemEnv): Promise<TapResult> {
  const parts = String(i.data?.custom_id || "").split("|");
  const [kind, owner] = parts;
  const me = userOf(i);
  if (!me || owner !== me) return { reply: "Those buttons aren't yours. Run /redeem yourself." };
  if (kind === "rdx") return done(`Cancelled. ${NOTHING}`);

  const slug = await env.slugFor(i.guild_id).catch(() => null);
  if (!slug) return done("This server isn't linked to a league.");
  const invalid = () => done("That button isn't valid any more. Run /redeem again.");

  const isConfirm = kind === "rdc" || kind === "rdu";
  const rid = isConfirm ? parts[2] : "";
  if (parts.length !== (isConfirm ? 4 : 3) || (isConfirm && !isRequestId(rid))) return invalid();
  if (isConfirm && !firstTap(rid)) return { reply: ALREADY };
  /** Nothing was sent: the same button may be tapped again. */
  const notSent = <T,>(result: T): T => { tapped.delete(rid); return result; };

  let sent = false;
  try {
    const w = await env.port.who(slug, me);
    if (!w.ok) return notSent(done(w.error));
    const data = await env.port.data(w.who);

    if (kind === "rdo" || kind === "rdb") {
      const found = findOption(data, parts[2]);
      if (!found) return done(CHANGED);
      const why = notPickable(found.event, data, env.now());
      if (why) return done(why);
      if (kind === "rdb") return { message: optionsScreen(found.event, me, slug, env) };
      const { event, option } = found;
      return {
        message: say(
          `Pick **${plain(option.label)}** for **${plain(event.title)}**?\n**This is final — confirm?** Only an admin can undo a pick.`,
          [row(button(3, "Confirm", `rdc|${me}|${env.newId()}|${option.id}`), button(2, "Back", `rdb|${me}|${option.id}`))],
          [{ title: clip(plain(option.label), 250), description: fit(itemLines(option, await rulesOf(env, w.who)), 4000).text }],
        ),
      };
    }

    if (kind === "rdc") {
      const found = findOption(data, parts[3]);
      if (!found) return notSent(done(CHANGED));
      sent = true;
      const r = await env.port.pick(w.who, found.event.id, found.option.id);
      forgetBox(env.port, slug, me);
      const b = r.body;
      // a double tap that reached another instance: the pick is in, so this isn't shown as a failure
      if (b.code === "already") return done(`${discordWords(String(b.error))} \`/redeem mine\` shows what you hold.`);
      // the league data couldn't be read, say: the confirmation stays, to be tapped again
      if (b.code === "unavailable") return notSent({ reply: discordWords(String(b.error)) });
      if (r.status !== 200 || !b.ok) return done(failText(b));
      return done(`✅ You picked **${plain(String(b.option))}** for **${plain(String(b.title))}**. Use your items with \`/redeem use\`, or see them with \`/redeem mine\`.`);
    }

    if (kind === "rdu") {
      if (!/^[0-9a-f]{32}$/i.test(parts[3])) return notSent(invalid());
      const itemId = dashed(parts[3]);
      const line = linesOf(data, env.now()).find((l) => l.held.optionItemId === itemId);
      if (!line) return notSent(done("You don't hold that item any more. `/redeem mine` shows what you hold."));
      const catalog = await rulesOf(env, w.who);
      const itemKind = grantKind(line.held.grantKey, catalog);
      const form = readForm(i.message?.embeds?.[0], itemKind, catalog, line.held.grantKey);
      if (!form) return notSent(done("I couldn't read that confirmation. Run /redeem use again."));
      const team = await env.port.team(slug, w.who, itemKind === "ota");
      sent = true;
      const r = await env.port.use(slug, w.who, { eventId: line.event.id, optionItemId: itemId, requestId: rid, ...form }, team);
      forgetBox(env.port, slug, me);
      const b = r.body;
      if (r.status === 200 && b.ok) {
        const players = ((b.details as { players?: { name: string; position: string }[] } | undefined)?.players || []).map((p) => `**${p.name}** (${p.position})`).join(" and ");
        // a dev step is the one the confirmation showed: any other was refused
        const rule = effectOfUse(form.expectItemKey!, null, catalog);
        const step = rule?.kind === "dev" ? `: Dev: ${devWords(rule.from)}` : "";
        return done(`✅ Used **${plain(String(b.item))}**${asWords(catalog, line.held.grantKey, form.expectItemKey)}${players ? ` on ${players}` : ""}${step}. It's recorded for an admin to apply in Madden.`);
      }
      if (b.code === "duplicate") return { reply: ALREADY };
      // nothing was written, and the confirmation stays
      if (b.code === "busy" || b.code === "unavailable") return notSent({ reply: discordWords(String(b.error)) });
      return done(failText(b));
    }
    return invalid();
  } catch (e) {
    // a read that failed before anything was sent leaves the confirmation as it is, to be tapped again
    if (sent) throw e;
    notSent(null);
    return { reply: failed("tap", e).content! };
  }
}
