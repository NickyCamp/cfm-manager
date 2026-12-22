// Admin → Rules "Import from Discord", with a fake Discord behind it. No network, no database; every name and rule is made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { importRulesFromDiscord, MAX_TEXT_BYTES, plainMentions, rulesImportRequest, type DiscordGet, type RulesImport, type RulesImportDeps } from "../src/lib/discord/rulesImport";
import { NOT_SET_UP, rulesImportDb } from "../src/lib/discord/rulesImportDb";

const GUILD = "900000000000000001";
const BOT = "900000000000000099";
const NOW = new Date("2026-12-24T12:00:00.000Z");
const LEAGUE = { settings: { discord: { guildId: GUILD } } };
const OPTS = { by: "user-1", now: NOW };

type Chan = { id: string; name: string; type: number; parent_id?: string; position?: number };
type Msg = { id: string; type?: number; timestamp: string; content?: string; embeds?: unknown[]; components?: unknown[]; attachments?: unknown[]; author?: { id: string } };

const category = (id: string, name: string, position = 0): Chan => ({ id, name, type: 4, position });
const channel = (id: string, name: string, parent_id: string, position = 0, type = 0): Chan => ({ id, name, type, parent_id, position });
/** `n` messages, oldest first: ids count up. */
const messages = (n: number, text = (i: number) => `Invented rule ${i}`): Msg[] =>
  Array.from({ length: n }, (_, i) => ({ id: String(1000 + i), timestamp: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), content: text(i), author: { id: "1" } }));

/** Discord as far as the import reads it: channels, roles, the bot's own user, and messages served newest first, 100 at a time. */
function fakeDiscord(chans: Chan[], history: Record<string, Msg[]> = {}, status: Record<string, number> = {}) {
  const calls: string[] = [];
  const get: DiscordGet = async (path) => {
    calls.push(path);
    const u = new URL(`https://discord.test${path}`);
    const channelId = /^\/channels\/(\d+)\/messages$/.exec(u.pathname)?.[1];
    const code = status[channelId ?? u.pathname];
    if (code) return { ok: false, status: code, data: { message: "no" } };
    if (u.pathname === `/guilds/${GUILD}/channels`) return { ok: true, status: 200, data: chans };
    if (u.pathname === `/guilds/${GUILD}/roles`) return { ok: true, status: 200, data: [{ id: "55", name: "Commissioners" }] };
    if (u.pathname === "/users/@me") return { ok: true, status: 200, data: { id: BOT } };
    assert.ok(channelId, `unexpected ${path}`);
    assert.equal(u.searchParams.get("limit"), "100");
    const before = u.searchParams.get("before");
    const older = (history[channelId] || []).filter((m) => !before || Number(m.id) < Number(before));
    return { ok: true, status: 200, data: older.slice(-100).reverse() };
  };
  return { get, calls };
}

const done = async (get: DiscordGet, categoryId?: string) => {
  const out = await importRulesFromDiscord(get, LEAGUE, { ...OPTS, categoryId });
  assert.equal(out.kind, "done", JSON.stringify(out).slice(0, 400));
  return (out as { kind: "done"; rules: RulesImport }).rules;
};
const errorOf = async (get: DiscordGet) => {
  const out = await importRulesFromDiscord(get, LEAGUE, OPTS);
  assert.equal(out.kind, "error");
  return (out as { error: string }).error;
};
const ONE = [category("10", "League Rules"), channel("11", "basics", "10")];

test("mentions and custom emoji become words, and members are never named", () => {
  const names = { channels: new Map([["7", "trade-talk"]]), roles: new Map([["55", "Commissioners"]]) };
  assert.equal(
    plainMentions("See <#7> and <#8>, ask <@123> or <@!456> or <@&55> <@&99> <:ball:1> <a:spin:2>", names),
    "See #trade-talk and #unknown-channel, ask @member or @member or @Commissioners @role :ball: :spin:",
  );
});

test("content and embed titles, descriptions and fields are kept, with mentions replaced", async () => {
  const { get } = fakeDiscord(ONE, { "11": [
    { id: "1", timestamp: NOW.toISOString(), content: "Ask <@123> in <#11>", embeds: [{ title: "Title", description: "About <@&55>", fields: [{ name: "\u200b", value: "Field text" }] }] },
    { id: "2", timestamp: NOW.toISOString(), content: "  " },
    { id: "3", timestamp: NOW.toISOString(), type: 6, content: "pinned a message" },
    { id: "4", timestamp: NOW.toISOString(), content: "the bot's own post", author: { id: BOT } },
    { id: "5", timestamp: NOW.toISOString(), content: "", attachments: [{}] },
  ] });
  const rules = await done(get);
  assert.deepEqual(rules.channels[0].messages, [{ id: "1", at: NOW.toISOString(), text: "Ask @member in #basics\nTitle\nAbout @Commissioners\nField text" }]);
  assert.deepEqual(rules.notes, ["1 message had only pictures or files, which aren't imported."]);
});

test("Components V2 messages: text displays in containers, sections and their accessories are read", async () => {
  const text = (content: string) => ({ type: 10, content });
  const { get } = fakeDiscord(ONE, { "11": [
    { id: "1", timestamp: NOW.toISOString(), content: "", embeds: [], attachments: [], components: [
      { type: 17, components: [
        text("# Invented heading"),
        { type: 14 },
        { type: 9, components: [text("Ask <@123> first")], accessory: { type: 2, style: 5, label: "a button", url: "https://discord.test" } },
        { type: 9, components: [text("Second section")], accessory: { type: 11, media: { url: "https://discord.test/x.png" } } },
      ] },
      text("Closing line"),
      { type: 1, components: [{ type: 2, label: "not rules text" }] },
    ] },
  ] });
  const rules = await done(get);
  assert.equal(rules.channels[0].messages[0].text, "# Invented heading\nAsk @member first\nSecond section\nClosing line");
  assert.equal(rules.notes, undefined);
});

test("messages with only pictures aren't blamed on the Message Content Intent", async () => {
  for (const only of [{ attachments: [{}] }, { components: [{ type: 12, items: [{ media: { url: "https://discord.test/x.png" } }] }] }]) {
    const error = await errorOf(fakeDiscord(ONE, { "11": [{ id: "1", timestamp: NOW.toISOString(), content: "", ...only }] }).get);
    assert.match(error, /only pictures or files/);
    assert.doesNotMatch(error, /Intent/);
  }
});

test("every page is read with before=, oldest first, with channels in position order", async () => {
  const chans = [category("10", "Rules"), channel("12", "second", "10", 2), channel("11", "first", "10", 1, 5), channel("13", "voice", "10", 0, 2), channel("14", "elsewhere", "99")];
  const { get, calls } = fakeDiscord(chans, { "11": messages(250), "12": messages(1) });
  const rules = await done(get);
  assert.deepEqual(rules.channels.map((c) => c.channelName), ["first", "second"]);
  assert.deepEqual(rules.channels[0].messages.map((m) => m.text), messages(250).map((m) => m.content));
  assert.deepEqual(calls.filter((c) => c.startsWith("/channels/11/")), [
    "/channels/11/messages?limit=100", "/channels/11/messages?limit=100&before=1150",
    "/channels/11/messages?limit=100&before=1050", "/channels/11/messages?limit=100&before=1000",
  ]);
  assert.deepEqual([rules.importedAt, rules.by, rules.categoryId, rules.categoryName], [NOW.toISOString(), "user-1", "10", "Rules"]);
});

test("category: the only one named like rules is used; none or several are offered to pick from", async () => {
  const pickFrom = async (chans: Chan[]) => {
    const out = await importRulesFromDiscord(fakeDiscord(chans).get, LEAGUE, OPTS);
    assert.equal(out.kind, "pick");
    return (out as { categories: { name: string }[] }).categories.map((c) => c.name);
  };
  assert.deepEqual(await pickFrom([category("2", "Games", 2), category("1", "Info", 1)]), ["Info", "Games"]);
  assert.deepEqual(await pickFrom([category("1", "Rules", 1), category("2", "Old RULES", 2), category("3", "Games", 3)]), ["Rules", "Old RULES"]);
});

test("category: only one the picker would offer is accepted", async () => {
  const refused = { status: 400, body: { error: "Pick the rules category." } };
  const post = async (chans: Chan[], categoryId: string) => {
    const f = fakeDeps({ userId: "user-1", commissioner: true }, fakeDiscord(chans, { "5": messages(1), "6": messages(1) }));
    const r = await rulesImportRequest(f.deps, "a", { method: "POST", body: { categoryId } });
    if (r.status !== 200) assert.ok(!f.calls.some((c) => c.startsWith("/channels/")), "nothing is read from a refused category");
    return r;
  };
  const staff = [category("1", "Staff"), channel("5", "private-notes", "1")];

  const two = [...staff, category("2", "Rules"), channel("6", "basics", "2"), category("3", "Old rules")];
  assert.deepEqual(await post(two, "1"), refused);
  assert.deepEqual(await post(two, "6"), refused); // a channel, not a category
  assert.deepEqual(await post(two, "999"), refused);
  assert.equal((await post(two, "2")).body.import?.categoryName, "Rules");
  assert.deepEqual(await post([...staff, category("2", "Rules")], "1"), refused); // one match: used without asking, still the only one allowed
  assert.equal((await post(staff, "1")).body.import?.categoryName, "Staff"); // none named like rules: any category
});

test("the text is capped, with a note saying what was cut", async () => {
  const chans = [category("10", "Rules"), channel("11", "long", "10", 1), channel("12", "later", "10", 2)];
  const { get, calls } = fakeDiscord(chans, { "11": messages(400, () => "x".repeat(1000)), "12": messages(3) });
  const rules = await done(get);
  assert.equal(rules.channels.length, 1);
  assert.equal(rules.channels[0].messages.length, Math.floor(MAX_TEXT_BYTES / 1000));
  assert.equal(rules.channels[0].messages[0].id, "1000", "the oldest are kept");
  assert.match(rules.notes![0], /Cut off at 300 KB of text: #long .* left out: #later\./);
  assert.ok(!calls.some((c) => c.startsWith("/channels/12/")));
});

test("plain words when the bot can't read; a channel it can't read is noted", async () => {
  const permission = /Give the bot View Channel and Read Message History in the rules category/;
  assert.match(await errorOf(fakeDiscord(ONE, {}, { "11": 403 }).get), permission);
  assert.match(await errorOf(fakeDiscord(ONE).get), permission); // no Read Message History: an empty list
  assert.match(await errorOf(fakeDiscord([ONE[0]]).get), permission);
  assert.match(await errorOf(fakeDiscord(ONE, { "11": messages(2, () => "") }).get), /Message Content Intent/);
  assert.match(await errorOf(fakeDiscord(ONE, {}, { "11": 500 }).get), /Discord said 500/);
  assert.match(await errorOf(fakeDiscord(ONE, {}, { "11": 429 }).get), /try again in a minute/);

  const two = [...ONE, channel("12", "staff", "10", 1)];
  const rules = await done(fakeDiscord(two, { "11": messages(1) }, { "12": 403 }).get);
  assert.deepEqual(rules.channels.map((c) => c.channelName), ["basics"]);
  assert.match(rules.notes![0], /Couldn't read #staff/);
});

test("a league with no Discord server is told to link one", async () => {
  const out = await importRulesFromDiscord(fakeDiscord([]).get, { settings: {} }, OPTS);
  assert.match((out as { error: string }).error, /\/link/);
});

// ---------- the API ----------

function fakeDeps(who: { userId: string | null; commissioner?: boolean }, discord = fakeDiscord(ONE, { "11": messages(2) })) {
  const saved: RulesImport[] = [];
  const deps: RulesImportDeps = {
    viewer: async () => ({ leagueId: "league-a", userId: who.userId }),
    isCommissioner: async () => Boolean(who.commissioner),
    league: async () => LEAGUE,
    get: discord.get,
    store: {
      load: async () => ({ ok: true, rules: saved.at(-1) ?? null }),
      save: async (_id, rules) => { saved.push(rules); return { ok: true }; },
    },
    now: () => NOW,
  };
  return { deps, saved, calls: discord.calls };
}

/** The table behind the real store: one row per league, or every call answering with `error`. */
function fakeTable(error?: { code: string; message: string }) {
  const rows = new Map<string, Record<string, unknown>>();
  const client = () => ({
    from: (table: string) => {
      assert.equal(table, "rules_imports");
      return {
        select: () => ({ eq: (_col: string, id: string) => ({ maybeSingle: async () => ({ data: error ? null : (rows.get(id) ?? null), error: error ?? null }) }) }),
        upsert: async (row: Record<string, unknown>) => { if (!error) rows.set(row.league_id as string, row); return { error: error ?? null }; },
      };
    },
  }) as unknown as ReturnType<Parameters<typeof rulesImportDb>[0]>;
  return { store: rulesImportDb(client), rows };
}
const quietly = async <T>(run: () => Promise<T>) => {
  const log = console.error;
  console.error = () => {};
  try { return await run(); } finally { console.error = log; }
};

test("the import is kept in its own table, one row per league", async () => {
  const table = fakeTable();
  const f = fakeDeps({ userId: "user-1", commissioner: true });
  f.deps.store = table.store;
  const posted = await rulesImportRequest(f.deps, "a", { method: "POST", body: {} });
  const row = table.rows.get("league-a")!;
  assert.deepEqual([row.import, row.imported_at, row.imported_by], [posted.body.import, NOW.toISOString(), "user-1"]);
  assert.deepEqual((await rulesImportRequest(f.deps, "a", { method: "GET" })).body, { import: posted.body.import });
});

test("without the table the import says it isn't set up; other database errors don't", async () => {
  const f = fakeDeps({ userId: "user-1", commissioner: true });
  for (const code of ["42P01", "PGRST205"]) {
    f.deps.store = fakeTable({ code, message: "no such table" }).store;
    for (const req of [{ method: "GET" }, { method: "POST", body: {} }] as const) {
      assert.deepEqual(await rulesImportRequest(f.deps, "a", req), { status: 503, body: { error: NOT_SET_UP } });
    }
  }
  f.deps.store = fakeTable({ code: "42501", message: "permission denied" }).store;
  const r = await quietly(() => rulesImportRequest(f.deps, "a", { method: "GET" }));
  assert.match(r.body.error!, /Couldn't read the last import/);
});

test("only the commissioner can read or import", async () => {
  for (const [who, status] of [[{ userId: null }, 401], [{ userId: "member" }, 403]] as const) {
    const f = fakeDeps(who);
    for (const req of [{ method: "GET" }, { method: "POST", body: {} }] as const) {
      const r = await rulesImportRequest(f.deps, "a", req);
      assert.equal(r.status, status);
      assert.deepEqual(Object.keys(r.body), ["error"]);
    }
    assert.deepEqual([f.calls.length, f.saved.length], [0, 0]);
  }
});

test("the commissioner imports, reads it back, and importing again replaces it", async () => {
  const f = fakeDeps({ userId: "user-1", commissioner: true });
  assert.deepEqual((await rulesImportRequest(f.deps, "a", { method: "GET" })).body, { import: null });
  const first = await rulesImportRequest(f.deps, "a", { method: "POST", body: {} });
  assert.equal(first.status, 200);
  assert.deepEqual((await rulesImportRequest(f.deps, "a", { method: "GET" })).body, { import: f.saved[0] });
  await rulesImportRequest(f.deps, "a", { method: "POST", body: { categoryId: "10" } });
  assert.equal(f.saved.length, 2);
  assert.equal((await rulesImportRequest(f.deps, "a", { method: "POST", body: null })).status, 400);
  assert.equal((await rulesImportRequest(f.deps, "a", { method: "POST", body: { categoryId: 10 } })).status, 400);
});

test("a failure changes nothing and answers in plain words", async () => {
  const commish = { userId: "user-1", commissioner: true };
  const refused = fakeDeps(commish, fakeDiscord(ONE, {}, { "11": 403 }));
  const r = await rulesImportRequest(refused.deps, "a", { method: "POST", body: {} });
  assert.deepEqual([r.status, refused.saved.length], [400, 0]);

  const broken = fakeDeps(commish, { get: async () => { throw new Error("timeout"); }, calls: [] });
  const t = await quietly(() => rulesImportRequest(broken.deps, "a", { method: "POST", body: {} }));
  assert.deepEqual([t.status, broken.saved.length], [500, 0]);
  assert.match(t.body.error!, /Nothing was changed/);
});
