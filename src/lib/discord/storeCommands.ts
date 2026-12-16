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
import { BULKING_EFFECT, DEV_NAMES, DEV_RULES, eligiblePlayers, kindOfUse, isSteroidChoice, steroidText, NOTE_MAX, type PlayerInfo } from "@/lib/store/eligibility";
import { ITEM_BY_KEY, ITEMS } from "@/lib/store/items";
import type { ActionReply, DiscordSnapshot, DiscordUse, DiscordWho, DiscordWhoReply, HeldView } from "@/lib/store/site";
import { isRequestId } from "@/lib/store/actions";

/** What /store needs from the store (src/lib/store/site.ts); a fake stands in for it in the tests. */
export type StorePort = {
  who(slug: string, discordId: string, o?: { team?: boolean }): Promise<DiscordWhoReply>;
  snapshot(who: DiscordWho): Promise<DiscordSnapshot>;
  /** What the member holds (null: couldn't be read). */
  held(slug: string, discordId: string): Promise<HeldView[] | null>;
  /** The read-only checks of a use, before Confirm is shown: the reason it can't be done, or null. */
  check(who: DiscordWho, u: Omit<DiscordUse, "requestId">): Promise<string | null>;
  buy(who: DiscordWho, itemKey: string, requestId: string): Promise<ActionReply>;
  use(who: DiscordWho, u: DiscordUse): Promise<ActionReply>;
};

/** The real thing, loaded only when /store runs (site.ts reaches the database and the session code). */
export const realPort: StorePort = {
  who: async (slug, id, o) => (await import("@/lib/store/site")).whoIsDiscord(slug, id, o),
  snapshot: async (who) => (await import("@/lib/store/site")).discordSnapshot(who),
  held: async (slug, id) => (await import("@/lib/store/site")).discordHeld(slug, id),
  check: async (who, u) => (await import("@/lib/store/site")).discordCheckUse(who, u),
  buy: async (who, key, rid) => (await import("@/lib/store/site")).discordBuy(who, key, rid),
  use: async (who, u) => (await import("@/lib/store/site")).discordUse(who, u),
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

const norm = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9 ]/g, "").trim();

// ---------- buttons ----------
// custom_id: "sb|<discord id>|<request id>|<item key>" (buy), "su|<discord id>|<request id>|<item key>|<player id>|<choice or ->" (use),
// "sx|<discord id>" (cancel). The Discord id is the member the confirmation was shown to; the request id is made when it is shown.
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
    if (sub === "buy") return await buyStart(slug, me, String(optOf(opts, "item") ?? ""), env);
    if (sub === "use") return await startUse(slug, me, opts, env);
    return say("Use `/store inventory`, `/store buy` or `/store use`.");
  } catch (e) {
    console.error("discord /store failed", sub, e);
    return say("Something went wrong with the store. Nothing was bought or used; try again in a minute.");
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
    s.held.length ? `Items: ${s.held.map((h) => `${h.qty}x ${h.label}${h.carried ? " (left over from last year)" : ""}`).join(", ")}` : "Items: none",
    s.limits.length
      ? `Used this season: ${s.limits.map((l) => `${l.label.replace(/ \(per Madden cycle\)$/, "")} ${l.used}/${l.limit}${l.scope === "cycle" ? " (cycle)" : ""}`).join(", ")}`
      : SEASON_NOTE,
  ];
  if (s.blocked) lines.push("⚠️ A previous request needs an admin before you can buy or use again. Ask an admin to check it on the Store page's \"Needs an admin\" list.");
  if (s.needsAccess) lines.push("The store needs UnbelievaBoat inventory access: an admin re-authorizes the app.");
  for (const p of s.problems) if (!(s.needsAccess && /inventory access/i.test(p))) lines.push(`⚠️ ${p}`);
  return say(lines.join("\n"));
}

async function buyStart(slug: string, me: string, key: string, env: StoreEnv): Promise<Message> {
  const item = ITEM_BY_KEY.get(key);
  if (!item) return say("Pick an item from the list as you type.");
  const w = await env.port.who(slug, me);
  if (!w.ok) return say(w.error);
  const s = await env.port.snapshot(w.who);
  const row = s.catalog.find((c) => c.key === key);
  const have = s.balance == null ? "" : `\nYou have ${tickets(s.balance)}.`;
  if (row?.blocked) return say(`You can't buy **${item.label}** right now: ${row.blocked.replace(/[.\s]+$/, "")}.${have}`);
  if (s.balance == null) return say("Couldn't read your Tickets from UnbelievaBoat. Try again in a minute.");
  if (s.balance < item.price) return say(`**${item.label}** costs ${tickets(item.price)} and you have ${tickets(s.balance)}.`);
  const rid = env.newId();
  return say(
    `Buy **${item.label}** for **${tickets(item.price)}**?\nYou have ${tickets(s.balance)}; ${tickets(s.balance - item.price)} would be left.`,
    buttons(`sb|${me}|${rid}|${key}`, `sx|${me}`),
  );
}

/** What an item does, for the confirmation. */
function effectLine(key: string, p: PlayerInfo, choice?: string): string {
  const rule = DEV_RULES[key];
  if (rule) return `${DEV_NAMES[rule.from]} → ${DEV_NAMES[rule.to]}`;
  if (key === "bulking") return BULKING_EFFECT;
  if (key === "steroid" && choice) return steroidText(choice) ?? choice;
  if (key === "amnesty") return `amnesty for ${p.name}`;
  return "";
}

async function startUse(slug: string, me: string, opts: Opt[], env: StoreEnv): Promise<Message> {
  const key = String(optOf(opts, "item") ?? "");
  const item = ITEM_BY_KEY.get(key), kind = kindOfUse(key);
  if (!item) return say("Pick an item from the list as you type.");
  if (!kind) return say(`**${item.label}** can't be used from here. Ask an admin.`);
  const w = await env.port.who(slug, me, { team: true });
  if (!w.ok) return say(w.error);
  const who = w.who;
  const pid = Number(optOf(opts, "player"));
  const p = Number.isInteger(pid) ? who.players.find((x) => x.id === pid) : undefined;
  if (!p) return say("Pick a player on your own team from the list as you type.");
  // OTAs spread points over ratings: too fiddly for a slash command, so the site's calculator does them
  if (kind === "ota") {
    return say(`**${item.label}** spreads points over ratings, so do it on the site: ${env.base}/l/${slug}/archetypes?player=${p.id} (the archetype calculator for ${p.name}, with "Store rules" ticked), or the store page ${env.base}/l/${slug}/store.`);
  }
  const held = await env.port.held(slug, me);
  if (!held) return say("Couldn't read your items from UnbelievaBoat. Try again in a minute.");
  if (!held.some((h) => h.key === key)) return say(`You don't hold **${item.label}**. Buy one with \`/store buy\`.`);
  const choice = optOf(opts, "choice") == null ? undefined : String(optOf(opts, "choice"));
  const note = (optOf(opts, "note") == null ? "" : String(optOf(opts, "note"))).trim();
  // an input the item doesn't use is refused, not quietly dropped: the member would think the admin reads it
  if (note && kind !== "custom") return say(`**${item.label}** doesn't take a note (only Rookie Name, Throwing Motion and Long Snapper do). Run it again without \`note:\`.`);
  if (choice && key !== "steroid") return say(`**${item.label}** doesn't take a choice (only the Steroid does). Run it again without \`choice:\`.`);
  if (key === "steroid" && !isSteroidChoice(choice)) return say("Pick what the Steroid does with `choice:` (+1 Throw Power, or +1 to Speed, Acceleration, Agility, Change of Direction and Jumping).");
  if (kind === "custom") {
    if (!note) return say(`Say what you want done with \`note:\`: **${item.label}** needs a note for the admin.`);
    if (note.length > NOTE_MAX) return say(`The note is ${note.length} characters; the most is ${NOTE_MAX}.`);
  }
  // the same checks the server makes (the item's rules on this player, the season's limits), read-only, so an ineligible use is refused up front
  const why = await env.port.check(who, { itemKey: key, playerId: p.id, ...(choice ? { choice } : {}), ...(note ? { note } : {}) });
  if (why) return say(`❌ ${why}`);
  const rid = env.newId();
  const effect = effectLine(key, p, choice);
  const text = `Use **${item.label}** on **${p.name}** (${p.pos}, ${who.team?.abbr ?? "?"})?${effect ? `\nIt will: ${effect}.` : ""}\nIt's recorded for an admin, who applies it in Madden.${note ? "\nYour note is below." : ""}`;
  return say(
    text,
    buttons(`su|${me}|${rid}|${key}|${p.id}|${key === "steroid" && choice ? choice : "-"}`, `sx|${me}`),
    // the note rides on the confirmation itself (a button id is too short for it): Discord sends it back with the tap
    note ? [{ title: "Note for the admin", description: note }] : undefined,
  );
}

// ---------- autocomplete ----------

type Choice = { name: string; value: string };

/** What a member holds, for the item box only: it is asked for on every keystroke, so it is kept 20 s. Never used for a buy or a use (they read UnbelievaBoat themselves). */
const HELD_TTL_MS = 20_000;
const heldCache = new WeakMap<StorePort, Map<string, { at: number; held: HeldView[] }>>();
async function heldForBox(port: StorePort, slug: string, me: string): Promise<HeldView[] | null> {
  let m = heldCache.get(port);
  if (!m) heldCache.set(port, (m = new Map()));
  const key = `${slug}|${me}`, hit = m.get(key);
  if (hit && Date.now() - hit.at < HELD_TTL_MS) return hit.held;
  const held = await port.held(slug, me);
  if (held) { if (m.size > 200) m.clear(); m.set(key, { at: Date.now(), held }); }
  return held;
}

/** The boxes of /store buy and /store use. Never throws: a box that can't be filled is empty. */
export async function storeAutocomplete(i: Interaction, slug: string, env: StoreEnv, via: "server" | "user" = "user"): Promise<Choice[]> {
  // like the command itself: only in the league's own linked server
  if (via !== "server" || !i.guild_id) return [];
  const { sub, opts } = subOf(i);
  const focused = opts.find((o) => o.focused);
  if (!focused) return [];
  const q = norm(String(focused.value ?? ""));
  const me = userOf(i);
  try {
    if (focused.name === "item" && sub === "buy") {
      return ITEMS.filter((it) => !q || norm(`${it.label} ${it.key}`).includes(q)).slice(0, 25)
        .map((it) => ({ name: `${it.label} · ${num(it.price)} Tickets`.slice(0, 100), value: it.key }));
    }
    if (focused.name === "item" && sub === "use") {
      const held = me ? await heldForBox(env.port, slug, me) : null;
      if (!held) return [];
      const qty = new Map<string, { label: string; qty: number }>();
      for (const h of held) {
        if (!kindOfUse(h.key)) continue; // nothing to use it on
        const e = qty.get(h.key);
        if (e) e.qty += h.qty; else qty.set(h.key, { label: h.label, qty: h.qty });
      }
      return [...qty].filter(([k, v]) => !q || norm(`${v.label} ${k}`).includes(q)).slice(0, 25).map(([k, v]) => ({ name: `${v.label} · you hold ${v.qty}`.slice(0, 100), value: k }));
    }
    if (focused.name === "player" && sub === "use") {
      const w = me ? await env.port.who(slug, me, { team: true }) : null;
      if (!w?.ok) return [];
      const key = String(optOf(opts, "item") ?? "");
      const pool = ITEM_BY_KEY.has(key) && kindOfUse(key) ? eligiblePlayers(key, w.who.players) : w.who.players;
      return pool.filter((p) => !q || norm(`${p.name} ${p.pos}`).includes(q)).slice(0, 25)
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

/** Words for a refused or failed buy/use. A request that still needs an admin says so and carries its id. */
function failText(body: Record<string, unknown>): string {
  const err = String(body.error || "That didn't go through.");
  const errs = Array.isArray(body.errors) ? (body.errors as unknown[]).map(String) : [];
  return `❌ ${errs.length > 1 ? errs.join(" ") : err}`;
}

/** A Confirm or Cancel tap. The tapper must be the member the buttons were made for. */
export async function storeTap(i: ComponentInteraction, env: StoreEnv): Promise<TapResult> {
  const id = String(i.data?.custom_id || "");
  const parts = id.split("|");
  const me = userOf(i);
  if (!me || parts[1] !== me) return { reply: "Those buttons aren't yours. Run /store yourself." };
  if (parts[0] === "sx") return done("Cancelled. Nothing was bought or used.");

  const slug = await env.slugFor(i.guild_id).catch(() => null);
  if (!slug) return done("This server isn't linked to a league.");

  if (parts[0] === "sb") {
    const [, , rid, key] = parts;
    if (parts.length !== 4 || !isRequestId(rid) || !ITEM_BY_KEY.has(key)) return done("That button isn't valid any more. Run /store buy again.");
    if (!firstTap(rid)) return { reply: ALREADY };
    const w = await env.port.who(slug, me);
    if (!w.ok) { tapped.delete(rid); return done(w.error); }
    const r = await env.port.buy(w.who, key, rid);
    return result(r, rid, (b) => `✅ Bought **${String(b.item)}** for **${tickets(Number(b.price))}**.${b.balance != null ? ` You have ${tickets(Number(b.balance))} left.` : ""}`);
  }

  if (parts[0] === "su") {
    const [, , rid, key, pidText, choiceText] = parts;
    const pid = Number(pidText);
    if (parts.length !== 6 || !isRequestId(rid) || !ITEM_BY_KEY.has(key) || !Number.isInteger(pid) || pid <= 0 || (choiceText !== "-" && !isSteroidChoice(choiceText))) return done("That button isn't valid any more. Run /store use again.");
    if (kindOfUse(key) === "ota") return done("OTAs are done on the site's archetype calculator.");
    if (!firstTap(rid)) return { reply: ALREADY };
    const w = await env.port.who(slug, me, { team: true });
    if (!w.ok) { tapped.delete(rid); return done(w.error); }
    const note = i.message?.embeds?.[0]?.description?.slice(0, NOTE_MAX);
    const r = await env.port.use(w.who, { itemKey: key, requestId: rid, playerId: pid, ...(choiceText !== "-" ? { choice: choiceText } : {}), ...(note ? { note } : {}) });
    return result(r, rid, (b) => {
      const players = ((b.details as { players?: { name: string; position: string }[] } | undefined)?.players || []).map((p) => `**${p.name}** (${p.position})`).join(", ");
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

/** For tests. */
export const _test = { tapped, buttons, effectLine };
