// "Import from Discord" (Admin → Rules): copies the text of the league's Discord rules category into a private table
// (rulesImportDb.ts), a reference draft for setting up the rules. It isn't the source of truth, no audit reads it and
// only the commissioner can see it. Discord and the database come in as deps, so there's nothing to set up to test it.
import { componentTexts } from "@/lib/store/uses";

export type ImportedMessage = { id: string; at: string; text: string };
export type ImportedChannel = { channelId: string; channelName: string; messages: ImportedMessage[] };
export type RulesImport = {
  importedAt: string; by: string; categoryId: string; categoryName: string;
  channels: ImportedChannel[];
  notes?: string[]; // what was left out, in plain words
};
export type RulesCategory = { id: string; name: string };
export type ImportOutcome =
  | { kind: "done"; rules: RulesImport }
  | { kind: "pick"; categories: RulesCategory[] } // the commissioner has to choose
  | { kind: "error"; error: string };

/** A GET on Discord's REST API as the bot (rest.ts `dc`). */
export type DiscordGet = (path: string) => Promise<{ ok: boolean; status: number; data: unknown }>;

/** The most message text kept: the Rules tab downloads and shows all of it at once. */
export const MAX_TEXT_BYTES = 300 * 1024;
const MAX_PAGES = 100; // 100 messages a page
const CATEGORY = 4, TEXT = 0, ANNOUNCEMENT = 5, FORUM = 15, MEDIA = 16;
// Messages people write: plain, reply, and replies to a slash or context-menu command. The rest is Discord's own noise (pins, joins, threads).
const WRITTEN = new Set([0, 19, 20, 23]);
const PERMISSION = "Give the bot View Channel and Read Message History in the rules category";

type Chan = { id: string; name: string; type: number; parent_id?: string | null; position?: number };
type Embed = { title?: string; description?: string; fields?: { name?: string; value?: string }[] };
type Body = { content?: string; embeds?: Embed[]; components?: unknown[]; attachments?: unknown[] };
type Msg = Body & { id: string; type?: number; timestamp: string; author?: { id: string }; message_snapshots?: { message?: Body }[] };
export type Names = { channels: Map<string, string>; roles: Map<string, string> };

/** Discord's <…> codes as words. Members are never named. */
export function plainMentions(text: string, names: Names): string {
  return text
    .replace(/<a?:(\w+):\d+>/g, ":$1:")
    .replace(/<#(\d+)>/g, (_, id: string) => `#${names.channels.get(id) ?? "unknown-channel"}`)
    .replace(/<@&(\d+)>/g, (_, id: string) => `@${names.roles.get(id) ?? "role"}`)
    .replace(/<@!?\d+>/g, "@member");
}

/** A message and, when it was forwarded, what it forwards. */
const bodies = (m: Msg): Body[] => [m, ...(m.message_snapshots || []).map((s) => s.message || {})];

/** The words in a message: its content, its embeds' titles, descriptions and fields, and its components' text (Components V2). */
export function messageText(m: Msg, names: Names): string {
  const parts = bodies(m).flatMap((b) => {
    const inComponents: string[] = [];
    componentTexts(b.components, inComponents);
    return [
      b.content,
      ...(b.embeds || []).flatMap((e) => [e.title, e.description, ...(e.fields || []).flatMap((f) => [f.name, f.value])]),
      ...inComponents,
    ];
  });
  // NUL can't be stored in jsonb; a zero-width space is how an embed leaves a field name blank
  const clean = parts.map((p) => (p || "").replace(/[\u0000\u200b]/g, "").trim()).filter(Boolean).join("\n");
  return plainMentions(clean, names);
}

const byPosition = (a: Chan, b: Chan) => (a.position ?? 0) - (b.position ?? 0) || a.id.length - b.id.length || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const list = <T>(x: unknown): T[] => (Array.isArray(x) ? (x as T[]) : []);
const hashes = (names: string[]) => names.map((n) => `#${n}`).join(", ");
const fail = (error: string): ImportOutcome => ({ kind: "error", error });
const discordDown = (status: number) => fail(status === 429 ? "Discord is limiting how fast the bot can read. Nothing was changed; try again in a minute." : `Discord said ${status}. Nothing was changed; try again in a minute.`);

/** Every message in a channel, oldest first. Discord gives at most 100 a request, newest first. */
async function channelMessages(get: DiscordGet, channelId: string): Promise<{ ok: true; messages: Msg[]; capped: boolean } | { ok: false; status: number }> {
  const all: Msg[] = [];
  let before = "";
  for (let page = 0; page < MAX_PAGES; page++) {
    const r = await get(`/channels/${channelId}/messages?limit=100${before ? `&before=${before}` : ""}`);
    if (!r.ok) return { ok: false, status: r.status };
    const batch = list<Msg>(r.data);
    if (!batch.length) return { ok: true, messages: all.reverse(), capped: false };
    all.push(...batch);
    before = batch[batch.length - 1].id;
  }
  return { ok: true, messages: all.reverse(), capped: true };
}

export async function importRulesFromDiscord(
  get: DiscordGet,
  league: { settings?: Record<string, unknown> | null },
  opts: { categoryId?: string; by: string; now: Date },
): Promise<ImportOutcome> {
  const guildId = (league.settings?.discord as { guildId?: string } | undefined)?.guildId;
  if (!guildId) return fail("This league isn't linked to a Discord server yet (an admin runs /link there).");

  const got = await get(`/guilds/${guildId}/channels`);
  if (got.status === 403 || got.status === 404) return fail("The bot can't see the league's Discord server. Add CFM Manager to it again.");
  if (!got.ok) return discordDown(got.status);
  const chans = list<Chan>(got.data);

  const categories = chans.filter((c) => c.type === CATEGORY).sort(byPosition);
  const named = categories.filter((c) => c.name.toLowerCase().includes("rule"));
  const offered = named.length ? named : categories; // what the picker shows, and all that may be picked
  let category: Chan | undefined;
  if (opts.categoryId) {
    category = offered.find((c) => c.id === opts.categoryId);
    if (!category) return fail("Pick the rules category.");
  } else if (named.length === 1) {
    category = named[0];
  } else {
    if (!offered.length) return fail("The Discord server has no categories.");
    return { kind: "pick", categories: offered.map((c) => ({ id: c.id, name: c.name })) };
  }

  const inside = chans.filter((c) => c.parent_id === category.id).sort(byPosition);
  const wanted = inside.filter((c) => c.type === TEXT || c.type === ANNOUNCEMENT);
  const forums = inside.filter((c) => c.type === FORUM || c.type === MEDIA);
  if (!wanted.length) return fail(`${category.name} has no text channels the bot can see. ${PERMISSION}.`);

  const [roles, me] = await Promise.all([get(`/guilds/${guildId}/roles`), get("/users/@me")]);
  const names: Names = {
    channels: new Map(chans.map((c) => [c.id, c.name])),
    roles: new Map(list<{ id: string; name: string }>(roles.ok ? roles.data : []).map((r) => [r.id, r.name.replace(/^@/, "")])),
  };
  const botId = me.ok ? (me.data as { id?: string }).id : undefined;

  const channels: ImportedChannel[] = [];
  const unreadable: string[] = [], empty: string[] = [], leftOut: string[] = [], capped: string[] = [];
  let bytes = 0, full = false, partly = "", written = 0, filesOnly = 0;
  for (const c of wanted) {
    if (full) { leftOut.push(c.name); continue; }
    const r = await channelMessages(get, c.id);
    if (!r.ok) {
      if (r.status === 403 || r.status === 404) { unreadable.push(c.name); continue; }
      return discordDown(r.status);
    }
    if (r.capped) capped.push(c.name);
    const messages: ImportedMessage[] = [];
    for (const m of r.messages) {
      if (!WRITTEN.has(m.type ?? 0) || (botId && m.author?.id === botId)) continue;
      written++;
      const text = messageText(m, names);
      if (!text) { if (bodies(m).some((b) => b.attachments?.length || b.embeds?.length || b.components?.length)) filesOnly++; continue; }
      const size = Buffer.byteLength(text, "utf8");
      if (bytes + size > MAX_TEXT_BYTES) { full = true; partly = c.name; break; }
      bytes += size;
      messages.push({ id: m.id, at: m.timestamp, text });
    }
    if (!messages.length && partly !== c.name) empty.push(c.name);
    else channels.push({ channelId: c.id, channelName: c.name, messages });
  }

  // Nothing to keep: say why, and leave the earlier import as it is.
  if (!channels.some((c) => c.messages.length)) {
    // Without Read Message History, Discord answers with an empty list rather than an error.
    if (unreadable.length || !written) return fail(`The bot couldn't read any messages in ${category.name}. ${PERMISSION}.`);
    if (filesOnly) return fail(`The messages in ${category.name} are only pictures or files, so there's no text to import.`);
    // Without the Message Content intent, other people's messages arrive with no text, embeds, components or files at all.
    return fail("The bot found messages but they're empty. Turn on Message Content Intent for the bot in the Discord Developer Portal (Bot, under Privileged Gateway Intents).");
  }

  const notes: string[] = [];
  if (full) notes.push(`Cut off at ${MAX_TEXT_BYTES / 1024} KB of text: #${partly} is only partly here or missing${leftOut.length ? `, and these were left out: ${hashes(leftOut)}` : ""}.`);
  if (unreadable.length) notes.push(`Couldn't read ${hashes(unreadable)}. ${PERMISSION}, then import again.`);
  if (empty.length) notes.push(`No text found in ${hashes(empty)}. If there are messages there, check the bot has Read Message History.`);
  if (filesOnly) notes.push(`${filesOnly} message${filesOnly === 1 ? " had" : "s had"} only pictures or files, which aren't imported.`);
  if (capped.length) notes.push(`Only the newest ${(MAX_PAGES * 100).toLocaleString("en-US")} messages were read in ${hashes(capped)}.`);
  if (forums.length) notes.push(`Forum channels aren't imported: ${hashes(forums.map((c) => c.name))}.`);

  return {
    kind: "done",
    rules: { importedAt: opts.now.toISOString(), by: opts.by, categoryId: category.id, categoryName: category.name, channels, ...(notes.length ? { notes } : {}) },
  };
}

// ---------- the admin API (api/leagues/[slug]/admin/rules-import) ----------

export type RulesImportDeps = {
  viewer(slug: string): Promise<{ leagueId: string | null; userId: string | null }>;
  isCommissioner(leagueId: string, userId: string): Promise<boolean>;
  league(slug: string): Promise<{ settings?: Record<string, unknown> | null } | null>;
  get: DiscordGet;
  store: RulesImportStore;
  now(): Date;
};
/** `error` is shown to the commissioner as it is. */
export type RulesImportStore = {
  load(leagueId: string): Promise<{ ok: true; rules: RulesImport | null } | { ok: false; error: string }>;
  save(leagueId: string, rules: RulesImport): Promise<{ ok: true } | { ok: false; error: string }>;
};
export type RulesImportReply = { status: number; body: { error?: string; import?: RulesImport | null; pick?: RulesCategory[] } };

/** GET: the stored import. POST { categoryId? }: import again and replace it. Commissioner only. */
export async function rulesImportRequest(deps: RulesImportDeps, slug: string, req: { method: "GET" } | { method: "POST"; body: unknown }): Promise<RulesImportReply> {
  const reply = (status: number, body: RulesImportReply["body"]) => ({ status, body });
  try {
    const v = await deps.viewer(slug);
    if (!v.userId) return reply(401, { error: "Sign in first." });
    if (!v.leagueId || !(await deps.isCommissioner(v.leagueId, v.userId))) return reply(403, { error: "Only the league's commissioner can do that." });
    if (req.method === "GET") {
      const got = await deps.store.load(v.leagueId);
      return got.ok ? reply(200, { import: got.rules }) : reply(503, { error: got.error });
    }
    const lg = await deps.league(slug);
    if (!lg) return reply(404, { error: "No such league." });

    const b = req.body as { categoryId?: unknown } | null;
    if (!b || typeof b !== "object" || (b.categoryId !== undefined && typeof b.categoryId !== "string")) return reply(400, { error: "Bad request." });
    const out = await importRulesFromDiscord(deps.get, lg, { categoryId: (b.categoryId as string | undefined) || undefined, by: v.userId, now: deps.now() });
    if (out.kind === "error") return reply(400, { error: out.error });
    if (out.kind === "pick") return reply(200, { pick: out.categories });
    const saved = await deps.store.save(v.leagueId, out.rules);
    if (!saved.ok) return reply(503, { error: saved.error });
    return reply(200, { import: out.rules });
  } catch (e) {
    console.error("rules import failed", slug, (e as Error).message);
    return reply(500, { error: "That didn't work. Nothing was changed; try again in a minute." });
  }
}
