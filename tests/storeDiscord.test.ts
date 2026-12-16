// Store rebuild phase 4: the Store category set-up, the announcements in #store-purchases, and /store (inventory, buy, use) with a fake
// store behind it. No network, no database; every id and name is made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { _test as tracker } from "../src/lib/discord/storeTracker";
import { checkUse, isSteroidChoice } from "../src/lib/store/eligibility";
import { checkUseRequest } from "../src/lib/store/actions";
import { DEFAULT_SEASON_STARTS } from "../src/lib/store/items";
import { announcePurchase, announceUse, purchaseText, useText, type AnnounceDeps } from "../src/lib/store/announce";
import { realEnv, storeAutocomplete, storeCmd, storeTap, type StoreEnv, type StorePort } from "../src/lib/discord/storeCommands";
import type { Interaction } from "../src/lib/discord/handlers";
import type { ComponentInteraction } from "../src/lib/discord/marketButtons";
import type { ActionReply, DiscordSnapshot, DiscordWho, DiscordWhoReply, HeldView } from "../src/lib/store/site";
import type { PlayerInfo } from "../src/lib/store/eligibility";
import { ITEMS } from "../src/lib/store/items";

const { placeStoreChannels, publicReadOnly } = tracker;
const GUILD = "900000000000000001";
const BOT = "900000000000000099";

// ---------- the Store category ----------

type Chan = { id: string; name: string; type: number; parent_id?: string | null; position?: number };
type Call = { method: string; path: string; body?: Record<string, unknown> };

/** A fake Discord: a channel list that POST and PATCH change, and a log of every call. `refuse`: the n-th mutating call (1-based) answers 403. */
function fakeDiscord(start: Chan[], refuse?: number) {
  const chans = start.map((c) => ({ ...c }));
  const calls: Call[] = [];
  let mutations = 0, next = 7000000000000;
  const dc = async (method: string, path: string, body?: unknown) => {
    const b = body as Record<string, unknown> | undefined;
    calls.push({ method, path, body: b });
    if (method === "GET") return { ok: true, status: 200, data: {} as Record<string, unknown> };
    mutations++;
    if (refuse === mutations) return { ok: false, status: 403, data: { message: "Missing Permissions" } as Record<string, unknown> };
    if (method === "PATCH" && /^\/guilds\/\d+\/channels$/.test(path)) {
      for (const p of b as unknown as { id: string; position: number }[]) { const c = chans.find((x) => x.id === p.id); if (c) c.position = p.position; }
      return { ok: true, status: 200, data: {} as Record<string, unknown> };
    }
    if (method === "POST") {
      const c: Chan = { id: String(++next), name: String(b?.name), type: Number(b?.type), parent_id: (b?.parent_id as string) ?? null, position: 1000 + (next % 1000) };
      chans.push(c);
      return { ok: true, status: 200, data: { id: c.id } as Record<string, unknown> };
    }
    const m = /^\/channels\/(\d+)$/.exec(path);
    const c = chans.find((x) => x.id === m?.[1]);
    if (c && b && "parent_id" in b) c.parent_id = b.parent_id as string;
    return { ok: true, status: 200, data: {} as Record<string, unknown> };
  };
  const lock = async () => [
    { id: GUILD, type: 0, allow: "0", deny: String(BigInt(1) << BigInt(11)) },
    { id: BOT, type: 1, allow: String((BigInt(1) << BigInt(10)) | (BigInt(1) << BigInt(11)) | (BigInt(1) << BigInt(16))), deny: "0" },
  ];
  return { chans, calls, deps: { dc: dc as never, lock }, mutating: () => calls.filter((c) => c.method !== "GET") };
}

const SERVER: Chan[] = [
  { id: "10", name: "Economy", type: 4, position: 0 },
  { id: "11", name: "store-audit-log", type: 0, parent_id: "10", position: 1 },
  { id: "12", name: "store-tracker", type: 0, parent_id: "10", position: 2 },
  { id: "13", name: "buy-items", type: 0, parent_id: "10", position: 3 },
  { id: "14", name: "self-checkout", type: 0, parent_id: "10", position: 4 },
  { id: "15", name: "general", type: 0, position: 5 },
];

test("the Store category is found by name (any case); the audit log and #store-tracker move into it, nothing else", async () => {
  const f = fakeDiscord([...SERVER, { id: "20", name: "STORE", type: 4 }]);
  const audit = f.chans.find((c) => c.id === "11")!;
  const r = await placeStoreChannels(GUILD, f.chans, { audit, trackerId: "12" }, f.deps);
  assert.ok(r.ok);
  assert.equal(r.categoryId, "20", "the existing category is reused, not made again");
  assert.equal(f.calls.filter((c) => c.method === "POST" && Number(c.body?.type) === 4).length, 0);
  const moves = f.mutating().filter((c) => c.method === "PATCH" && c.body && "parent_id" in c.body);
  assert.deepEqual(moves.map((m) => m.path).sort(), ["/channels/11", "/channels/12"].sort());
  for (const m of moves) assert.deepEqual(m.body, { parent_id: "20", lock_permissions: false }, "only the place changes: no name, topic or permission overwrites");
  assert.ok(!f.calls.some((c) => c.path === "/channels/11" && c.body && "permission_overwrites" in c.body), "UnbelievaBoat's log keeps its permissions");
  assert.ok(!f.calls.some((c) => c.path === "/channels/13" || c.path === "/channels/14"), "#buy-items and #self-checkout are left alone");
  assert.equal(f.chans.find((c) => c.id === "11")!.parent_id, "20");
  assert.equal(f.chans.find((c) => c.id === "13")!.parent_id, "10");
});

test("#store-purchases is made in the category, public read-only like #store-tracker", async () => {
  const f = fakeDiscord([...SERVER, { id: "20", name: "Store", type: 4 }]);
  const r = await placeStoreChannels(GUILD, f.chans, { audit: f.chans.find((c) => c.id === "11")!, trackerId: "12" }, f.deps);
  assert.ok(r.ok);
  const made = f.calls.find((c) => c.method === "POST" && c.body?.name === "store-purchases")!;
  assert.equal(made.body!.parent_id, "20");
  assert.equal(made.body!.type, 0);
  assert.deepEqual(made.body!.permission_overwrites, publicReadOnly(await f.deps.lock(), GUILD), "the same overwrites as #store-tracker");
  assert.equal(r.purchasesId, f.chans.find((c) => c.name === "store-purchases")!.id);
});

test("the category is made when the server has none; a new #store-tracker goes straight into it", async () => {
  const f = fakeDiscord(SERVER.filter((c) => c.name !== "store-tracker"));
  const r = await placeStoreChannels(GUILD, f.chans, { audit: f.chans.find((c) => c.id === "11")! }, f.deps);
  assert.ok(r.ok);
  const cat = f.chans.find((c) => c.name === "Store" && c.type === 4)!;
  assert.ok(cat);
  assert.equal(f.chans.find((c) => c.name === "store-tracker")!.parent_id, cat.id);
  assert.equal(f.chans.find((c) => c.name === "store-purchases")!.parent_id, cat.id);
  assert.equal(f.chans.find((c) => c.id === "11")!.parent_id, cat.id);
});

test("running it again makes and moves nothing: no duplicates", async () => {
  const f = fakeDiscord(SERVER);
  const first = await placeStoreChannels(GUILD, f.chans, { audit: f.chans.find((c) => c.id === "11")!, trackerId: "12" }, f.deps);
  assert.ok(first.ok);
  const before = f.calls.length;
  const again = await placeStoreChannels(GUILD, f.chans, { audit: f.chans.find((c) => c.id === "11")!, trackerId: first.trackerId, purchasesId: first.purchasesId, infoId: first.infoId, adopted: first.adoptedIds }, f.deps);
  assert.ok(again.ok);
  assert.equal(again.categoryId, first.categoryId);
  assert.equal(again.infoId, first.infoId);
  assert.equal(again.purchasesId, first.purchasesId);
  const second = f.calls.slice(before);
  assert.equal(second.filter((c) => c.method === "POST").length, 0, "nothing is created");
  assert.equal(second.filter((c) => c.body && "parent_id" in c.body).length, 0, "nothing is moved");
  assert.equal(second.filter((c) => c.path === `/guilds/${GUILD}/channels`).length, 0, "nothing is reordered: #store-guide is already first");
  assert.equal(f.chans.filter((c) => c.name === "store-guide").length, 1);
  assert.equal(f.chans.filter((c) => c.name === "Store").length, 1);
  assert.equal(f.chans.filter((c) => c.name === "store-purchases").length, 1);
  // without the saved id it is found by name, still not duplicated
  const byName = await placeStoreChannels(GUILD, f.chans, { audit: f.chans.find((c) => c.id === "11")! }, f.deps);
  assert.ok(byName.ok);
  assert.equal(f.chans.filter((c) => c.name === "store-purchases").length, 1);
  assert.equal(f.chans.filter((c) => c.name === "store-tracker").length, 1);
});

test("Manage Channels refused on the first change: it says so plainly and changes nothing else", async () => {
  const f = fakeDiscord(SERVER, 1); // making the category is refused
  const r = await placeStoreChannels(GUILD, f.chans, { audit: f.chans.find((c) => c.id === "11")!, trackerId: "12" }, f.deps);
  assert.ok(!r.ok);
  assert.match(r.message, /Manage Channels/);
  assert.match(r.message, /Nothing else was changed/);
  assert.equal(f.mutating().length, 1, "it stopped at the refused call");
  assert.equal(f.chans.length, SERVER.length);
  assert.ok(f.chans.every((c, i) => c.parent_id === SERVER[i].parent_id));

  // the category exists: moving the audit log is the first change, and it is refused
  const g = fakeDiscord([...SERVER, { id: "20", name: "Store", type: 4 }], 1);
  const r2 = await placeStoreChannels(GUILD, g.chans, { audit: g.chans.find((c) => c.id === "11")!, trackerId: "12" }, g.deps);
  assert.ok(!r2.ok);
  assert.match(r2.message, /Manage Channels/);
  assert.equal(g.mutating().length, 1);
  assert.equal(g.chans.find((c) => c.id === "12")!.parent_id, "10", "#store-tracker wasn't touched");
});

test("a refusal part-way says what was already done", async () => {
  const f = fakeDiscord([...SERVER, { id: "20", name: "Store", type: 4 }], 2); // the audit log moves, then #store-tracker's move is refused
  const r = await placeStoreChannels(GUILD, f.chans, { audit: f.chans.find((c) => c.id === "11")!, trackerId: "12" }, f.deps);
  assert.ok(!r.ok);
  assert.match(r.message, /already done: moved #store-audit-log/);
  assert.equal(f.mutating().length, 2);
  assert.ok(!f.calls.some((c) => c.method === "POST"), "nothing was made after the refusal");
});

// ---------- announcements ----------

const notice = { leagueId: "L1", discordId: "100000000000000001", at: "2026-12-16T12:00:00.000Z" };

test("a purchase announcement names the member, the item, the quantity and the price, and not the balance", () => {
  const t = purchaseText({ ...notice, itemKey: "steroid", price: 40_000, balance: 123_456 });
  assert.equal(t, "🛒 <@100000000000000001> bought **Steroid** for 40,000 Tickets.");
  assert.ok(!/123/.test(t), "the new balance isn't shown");
  assert.match(purchaseText({ ...notice, itemKey: "ota", qty: 2, price: 30_000 }), /bought 2 x \*\*OTA\*\* for 30,000 Tickets/);
});

test("a use announcement: the players with position and team, and what it does", () => {
  const players = [{ id: "7", name: "Alex Example", position: "QB" }];
  assert.equal(useText({ ...notice, itemKey: "steroid", team: "TST", details: { players, choice: "thp" } }), "🧪 <@100000000000000001> used **Steroid**\n• **Alex Example** (QB, TST): +1 Throw Power");
  assert.match(useText({ ...notice, itemKey: "steroid", team: "TST", details: { players, choice: "athletic" } }), /Speed, Acceleration, Agility/);
  assert.match(useText({ ...notice, itemKey: "ssxf_qb", team: "TST", details: { players } }), /Superstar → X-Factor/);
  assert.match(useText({ ...notice, itemKey: "ns", team: "TST", details: { players } }), /Normal → Star/);
  const two = useText({ ...notice, itemKey: "ota", team: "TST", details: { players: [...players, { id: "8", name: "Sam Sample", position: "WR" }], add: { "7": { AWR: 3, TUP: 4 }, "8": { CAT: 2 } } } });
  assert.match(two, /\*\*Alex Example\*\* \(QB, TST\): \+3 AWR, \+4 TUP/);
  assert.match(two, /\*\*Sam Sample\*\* \(WR, TST\): \+2 CAT/);
  const note = useText({ ...notice, itemKey: "rookie_name", team: "TST", details: { players, note: "Call him Al\nExample @everyone" } });
  assert.match(note, /> Call him Al Example @everyone/, "the note is quoted on one line");
  assert.match(useText({ ...notice, itemKey: "amnesty", team: "TST", details: { players } }), /\*\*Amnesty\*\*\n• \*\*Alex Example\*\* \(QB, TST\)$/);
});

function fakeAnnounce(over: Partial<AnnounceDeps> = {}) {
  const posts: { channelId: string; body: { content: string; allowed_mentions: { parse: string[] } } }[] = [];
  const logs: string[] = [];
  const deps: AnnounceDeps = { channelId: async () => "55", post: async (channelId, body) => { posts.push({ channelId, body }); return { ok: true, status: 200 }; }, log: (m) => logs.push(m), ...over };
  return { posts, logs, deps };
}

test("announcements post once in #store-purchases with no pings", async () => {
  const f = fakeAnnounce();
  assert.equal(await announcePurchase({ ...notice, itemKey: "ota", price: 15_000 }, f.deps), true);
  assert.equal(await announceUse({ ...notice, itemKey: "bulking", team: "TST", details: { players: [{ id: "7", name: "Alex Example", position: "RB" }] } }, f.deps), true);
  assert.equal(f.posts.length, 2);
  assert.ok(f.posts.every((p) => p.channelId === "55" && p.body.allowed_mentions.parse.length === 0));
});

test("no #store-purchases (not set up) means nothing is posted and nothing fails", async () => {
  const f = fakeAnnounce({ channelId: async () => null });
  assert.equal(await announcePurchase({ ...notice, itemKey: "ota", price: 15_000 }, f.deps), false);
  assert.equal(f.posts.length, 0);
});

test("a failing post never throws: it is only logged", async () => {
  const cases: Partial<AnnounceDeps>[] = [
    { post: async () => ({ ok: false, status: 403 }) },
    { post: async () => { throw new Error("network down"); } },
    { channelId: async () => { throw new Error("settings unreadable"); } },
    { post: () => new Promise(() => undefined), timeoutMs: 20 }, // never answers
  ];
  for (const c of cases) {
    const f = fakeAnnounce(c);
    assert.equal(await announcePurchase({ ...notice, itemKey: "ota", price: 15_000 }, f.deps), false);
    assert.equal(await announceUse({ ...notice, itemKey: "ota", details: { players: [] } }, f.deps), false);
    assert.ok(f.logs.length >= 2, "each failure is logged");
  }
});

// ---------- /store ----------

const ME = "100000000000000001", OTHER = "100000000000000002";
const SLUG = "tst";
const players: PlayerInfo[] = [
  { id: 1, name: "Alex Example", pos: "QB", dev: 2, ratings: {} },
  { id: 2, name: "Sam Sample", pos: "WR", dev: 0, ratings: {} },
  { id: 3, name: "Lee Lineman", pos: "LT", dev: 1, ratings: {} },
];
const WHO: DiscordWho = { setup: {} as DiscordWho["setup"], userId: "site-user", discordId: ME, team: { id: 5, abbr: "TST", name: "Testers" }, players };
const held = (key: string, label: string, qty = 1, itemId = `ub-${key}`): HeldView => ({ itemId, name: label, qty, key, carried: false, label, kind: null });
const snapshot = (over: Partial<DiscordSnapshot> = {}): DiscordSnapshot => ({
  season: 3, balance: 50_000, held: [], limits: [{ label: "Steroid", used: 0, limit: 1, keys: ["steroid"], scope: "season" }], catalog: [],
  blocked: false, needsAccess: false, buyReady: true, useReady: true, problems: [], ...over,
});

let batches = 0;
function fakePort(o: { check?: string | null; who?: DiscordWhoReply; snap?: Partial<DiscordSnapshot>; held?: HeldView[] | null; buy?: ActionReply; use?: ActionReply } = {}) {
  const calls = { held: 0, check: [] as unknown[][], buy: [] as unknown[][], use: [] as unknown[][], who: [] as unknown[][] };
  const port: StorePort = {
    who: async (slug, id, opt) => { calls.who.push([slug, id, opt]); return o.who ?? { ok: true, who: { ...WHO, discordId: id, team: opt?.team ? WHO.team : null, players: opt?.team ? players : [] } }; },
    snapshot: async () => snapshot(o.snap),
    held: async () => { calls.held++; return o.held === undefined ? [] : o.held; },
    check: async (who, u) => { calls.check.push([who.discordId, u]); return o.check ?? null; },
    buy: async (who, key, rid) => { calls.buy.push([who.discordId, key, rid]); return o.buy ?? { status: 200, body: { ok: true, item: "Steroid", price: 40_000, balance: 10_000 } }; },
    use: async (who, u) => { calls.use.push([who.discordId, u]); return o.use ?? { status: 200, body: { ok: true, item: "Steroid", details: { players: [{ id: "1", name: "Alex Example", position: "QB" }] } } }; },
  };
  const batch = ++batches; // request ids differ between tests (the taps already seen are remembered per server instance)
  let n = 0;
  const env: StoreEnv = { port, newId: () => `abcdef0123456789abcdef${String(batch).padStart(5, "0")}${String(++n).padStart(5, "0")}`, slugFor: async () => SLUG, base: "https://site.test" };
  return { port, env, calls };
}

const slash = (sub: string, options: { name: string; value?: string; focused?: boolean }[] = [], user = ME): Interaction => ({
  type: 2, id: "1", application_id: "2", token: "t", guild_id: GUILD, member: { user: { id: user, username: "member" } },
  data: { name: "store", options: [{ type: 1, name: sub, options: options.map((o) => ({ type: 3, ...o })) }] },
});
const tap = (customId: string, user = ME, embeds?: { description?: string }[]): ComponentInteraction => ({
  type: 3, id: "1", application_id: "2", token: "t", guild_id: GUILD, member: { user: { id: user, username: "member" } },
  data: { custom_id: customId }, message: { embeds: embeds as never },
} as unknown as ComponentInteraction);
const buttonIds = (m: { components?: unknown[] }) => ((m.components?.[0] as { components: { custom_id: string; label: string }[] } | undefined)?.components || []);

test("/store inventory: Tickets, items held, used and limit, and the admin block", async () => {
  const f = fakePort({ snap: { held: [held("steroid", "Steroid", 2), held("ota", "OTA", 1)], blocked: true } });
  const m = await storeCmd(slash("inventory"), SLUG, f.env);
  assert.match(m.content!, /Tickets: \*\*50,000\*\*/);
  assert.match(m.content!, /2x Steroid, 1x OTA/);
  assert.match(m.content!, /Steroid 0\/1/);
  assert.match(m.content!, /previous request needs an admin/);
  assert.equal(m.flags, 64);
  assert.deepEqual(m.allowed_mentions, { parse: [] });
});

test("not linked: a plain message with how to link, nothing else is called", async () => {
  const f = fakePort({ who: { ok: false, state: "nolink", error: "Link your Discord to your CFM Manager account first: run /connect." } });
  for (const s of [slash("inventory"), slash("buy", [{ name: "item", value: "steroid" }]), slash("use", [{ name: "item", value: "steroid" }, { name: "player", value: "1" }])]) {
    assert.match((await storeCmd(s, SLUG, f.env)).content!, /run \/connect/);
  }
  assert.equal(f.calls.buy.length + f.calls.use.length, 0);
});

test("/store buy shows the item, price and Tickets with Confirm and Cancel; the request id is made then and rides in the button", async () => {
  const f = fakePort();
  const m = await storeCmd(slash("buy", [{ name: "item", value: "steroid" }]), SLUG, f.env);
  assert.match(m.content!, /Buy \*\*Steroid\*\* for \*\*40,000 Tickets\*\*/);
  assert.match(m.content!, /You have 50,000 Tickets; 10,000 Tickets would be left/);
  const [ok, cancel] = buttonIds(m);
  assert.equal(ok.label, "Confirm");
  assert.match(ok.custom_id, new RegExp(`^sb\\|${ME}\\|abcdef0123456789abcdef\\d{10}\\|steroid$`));
  assert.equal(cancel.custom_id, `sx|${ME}`);
  assert.ok(ok.custom_id.length <= 100);
  assert.equal(f.calls.buy.length, 0, "nothing is bought until Confirm");
  // a second /store buy is a different request
  assert.notEqual(buttonIds(await storeCmd(slash("buy", [{ name: "item", value: "steroid" }]), SLUG, f.env))[0].custom_id, ok.custom_id);
});

test("/store buy: an item that can't be bought, too few Tickets, or a made-up item get no buttons", async () => {
  const blocked = fakePort({ snap: { catalog: [{ key: "amnesty", label: "Amnesty", group: "cap", price: 85_000, blocked: "Only one amnesty per Madden cycle, and you've already used one" }] } });
  const a = await storeCmd(slash("buy", [{ name: "item", value: "amnesty" }]), SLUG, blocked.env);
  assert.match(a.content!, /can't buy \*\*Amnesty\*\* right now: Only one amnesty/);
  assert.equal(buttonIds(a).length, 0);
  const poor = fakePort({ snap: { balance: 100 } });
  const b = await storeCmd(slash("buy", [{ name: "item", value: "steroid" }]), SLUG, poor.env);
  assert.match(b.content!, /costs 40,000 Tickets and you have 100 Tickets/);
  assert.equal(buttonIds(b).length, 0);
  assert.match((await storeCmd(slash("buy", [{ name: "item", value: "not-an-item" }]), SLUG, poor.env)).content!, /Pick an item from the list/);
});

test("another member's Confirm button does nothing", async () => {
  const f = fakePort();
  const r = await storeTap(tap(`sb|${ME}|abcdef0123456789abcdef1000000001|steroid`, OTHER), f.env);
  assert.match(r.reply!, /aren't yours/);
  assert.equal(r.message, undefined, "the owner's message isn't edited");
  assert.equal(f.calls.buy.length, 0);
  assert.equal(f.calls.who.length, 0);
  assert.match((await storeTap(tap(`sx|${ME}`, OTHER), f.env)).reply!, /aren't yours/);
});

test("Confirm runs the shared buy path once per request id; the second tap of a double click is told so", async () => {
  const f = fakePort();
  const id = `sb|${ME}|abcdef0123456789abcdef2000000001|steroid`;
  const first = await storeTap(tap(id), f.env);
  assert.match(first.message!.content!, /✅ Bought \*\*Steroid\*\* for \*\*40,000 Tickets\*\*/);
  assert.match(first.message!.content!, /10,000 Tickets left/);
  assert.deepEqual(first.message!.components, [], "the buttons are gone");
  const second = await storeTap(tap(id), f.env);
  assert.match(second.reply!, /already sent/);
  assert.equal(second.message, undefined, "the first tap's answer isn't overwritten");
  assert.equal(f.calls.buy.length, 1);
  assert.deepEqual(f.calls.buy[0], [ME, "steroid", "abcdef0123456789abcdef2000000001"]);
});

test("a duplicate answer from the server (another instance) leaves the message alone too; a busy lock lets the tap be tried again", async () => {
  const dup = fakePort({ buy: { status: 409, body: { ok: false, code: "duplicate", error: "That purchase was already sent." } } });
  const r = await storeTap(tap(`sb|${ME}|abcdef0123456789abcdef3000000001|steroid`), dup.env);
  assert.match(r.reply!, /already sent/);
  assert.equal(r.message, undefined);
  const busy = fakePort({ buy: { status: 409, body: { ok: false, code: "busy", error: "Another purchase or use of yours is still going through." } } });
  const id = `sb|${ME}|abcdef0123456789abcdef3000000002|steroid`;
  assert.match((await storeTap(tap(id), busy.env)).reply!, /still going through/);
  assert.match((await storeTap(tap(id), busy.env)).reply!, /still going through/);
  assert.equal(busy.calls.buy.length, 2, "nothing was written, so the same button may try again");
});

test("a refused or failed buy is shown plainly, with an admin hand-off when the server says so", async () => {
  const funds = fakePort({ buy: { status: 409, body: { ok: false, code: "funds", error: "Steroid costs 40,000 Tickets and you have 10." } } });
  const a = await storeTap(tap(`sb|${ME}|abcdef0123456789abcdef4000000001|steroid`), funds.env);
  assert.match(a.message!.content!, /❌ Steroid costs 40,000 Tickets and you have 10\./);
  assert.deepEqual(a.message!.components, []);
  const admin = fakePort({ buy: { status: 409, body: { ok: false, code: "unconfirmed", needsAdmin: true, error: "UnbelievaBoat didn't confirm. This needs an admin: don't try again, and give them this request id: abcdef0123456789abcdef4000000002." } } });
  const b = await storeTap(tap(`sb|${ME}|abcdef0123456789abcdef4000000002|steroid`), admin.env);
  assert.match(b.message!.content!, /needs an admin: don't try again.*abcdef0123456789abcdef4000000002/);
});

test("Cancel buys nothing; a button with a bad id is refused", async () => {
  const f = fakePort();
  const c = await storeTap(tap(`sx|${ME}`), f.env);
  assert.match(c.message!.content!, /Cancelled/);
  assert.match((await storeTap(tap(`sb|${ME}|short|steroid`), f.env)).message!.content!, /isn't valid/);
  assert.match((await storeTap(tap(`sb|${ME}|abcdef0123456789abcdef5000000001|nope`), f.env)).message!.content!, /isn't valid/);
  assert.equal(f.calls.buy.length, 0);
});

const use = (opts: { name: string; value?: string }[]) => slash("use", opts);

test("/store use: not on your team, not held, and the Steroid and customization inputs are checked before anything is shown", async () => {
  const f = fakePort({ held: [held("steroid", "Steroid"), held("rookie_name", "Rookie Name"), held("ns", "N->S")] });
  assert.match((await storeCmd(use([{ name: "item", value: "steroid" }, { name: "player", value: "99" }, { name: "choice", value: "thp" }]), SLUG, f.env)).content!, /player on your own team/);
  assert.match((await storeCmd(use([{ name: "item", value: "steroid" }, { name: "player", value: "1" }]), SLUG, f.env)).content!, /Pick what the Steroid does/);
  assert.match((await storeCmd(use([{ name: "item", value: "rookie_name" }, { name: "player", value: "1" }]), SLUG, f.env)).content!, /needs a note/);
  assert.match((await storeCmd(use([{ name: "item", value: "sss" }, { name: "player", value: "1" }]), SLUG, f.env)).content!, /don't hold \*\*S->SS\*\*/);
  assert.equal((await storeCmd(use([{ name: "item", value: "throwing_motion" }, { name: "player", value: "1" }]), SLUG, fakePort({ held: null }).env)).content!.includes("Couldn't read your items"), true);
  const noTeam = fakePort({ who: { ok: false, state: "noteam", error: "I can't tell which team is yours: connect your EA account on the site." } });
  assert.match((await storeCmd(use([{ name: "item", value: "ns" }, { name: "player", value: "1" }]), SLUG, noTeam.env)).content!, /can't tell which team is yours/);
  assert.equal(f.calls.use.length, 0);
});

test("/store use for an OTA answers with the site's links for that player, and asks for no confirmation", async () => {
  const f = fakePort({ held: [held("ota", "OTA"), held("ol_ota_xl", "OL-OTA-XL")] });
  const m = await storeCmd(use([{ name: "item", value: "ota" }, { name: "player", value: "2" }]), SLUG, f.env);
  assert.match(m.content!, /https:\/\/site\.test\/l\/tst\/archetypes\?player=2/);
  assert.match(m.content!, /https:\/\/site\.test\/l\/tst\/store/);
  assert.equal(buttonIds(m).length, 0);
  assert.equal(f.calls.use.length, 0);
  for (const key of ["ota_xl", "ol_ota", "ol_ota_xl"]) assert.match((await storeCmd(use([{ name: "item", value: key }, { name: "player", value: "3" }]), SLUG, f.env)).content!, /archetypes\?player=3/);
  // a tap forged with an OTA key is refused too
  assert.match((await storeTap(tap(`su|${ME}|abcdef0123456789abcdef6000000001|ota|2|-`), f.env)).message!.content!, /archetype calculator/);
  assert.equal(f.calls.use.length, 0);
});

test("/store use confirmation, then Confirm runs the shared use path once with the player, choice and note", async () => {
  const f = fakePort({ held: [held("steroid", "Steroid")] });
  const m = await storeCmd(use([{ name: "item", value: "steroid" }, { name: "player", value: "1" }, { name: "choice", value: "thp" }]), SLUG, f.env);
  assert.match(m.content!, /Use \*\*Steroid\*\* on \*\*Alex Example\*\* \(QB, TST\)\?/);
  assert.match(m.content!, /\+1 Throw Power/);
  const [ok] = buttonIds(m);
  assert.match(ok.custom_id, new RegExp(`^su\\|${ME}\\|abcdef0123456789abcdef\\d{10}\\|steroid\\|1\\|thp$`));
  const rid = ok.custom_id.split("|")[2];
  assert.ok(ok.custom_id.length <= 100);
  assert.equal(f.calls.use.length, 0);
  const r = await storeTap(tap(ok.custom_id), f.env);
  assert.match(r.message!.content!, /✅ Used \*\*Steroid\*\* on \*\*Alex Example\*\* \(QB\)/);
  assert.deepEqual(f.calls.use, [[ME, { itemKey: "steroid", requestId: rid, playerId: 1, choice: "thp" }]]);
  assert.match((await storeTap(tap(ok.custom_id), f.env)).reply!, /already sent/);
  assert.equal(f.calls.use.length, 1, "a double click runs it once");
});

test("a note rides on the confirmation and is read back from it", async () => {
  const f = fakePort({ held: [held("rookie_name", "Rookie Name")] });
  const m = await storeCmd(use([{ name: "item", value: "rookie_name" }, { name: "player", value: "2" }, { name: "note", value: "  Call him Sammy  " }]), SLUG, f.env);
  assert.equal(m.embeds![0].description, "Call him Sammy");
  const id = buttonIds(m)[0].custom_id;
  assert.match(id, new RegExp(`^su\\|${ME}\\|abcdef0123456789abcdef\\d{10}\\|rookie_name\\|2\\|-$`));
  await storeTap(tap(id, ME, [{ description: "Call him Sammy" }]), f.env);
  assert.deepEqual(f.calls.use[0][1], { itemKey: "rookie_name", requestId: id.split("|")[2], playerId: 2, note: "Call him Sammy" });
});

test("another member's use button does nothing; the use is only for the tapper's own team (the server checks the player)", async () => {
  const f = fakePort({ held: [held("ns", "N->S")] });
  const id = `su|${ME}|abcdef0123456789abcdef7000000001|ns|2|-`;
  assert.match((await storeTap(tap(id, OTHER), f.env)).reply!, /aren't yours/);
  assert.equal(f.calls.use.length, 0);
  // the server's refusal (a player not on the team) is shown as is
  const refused = fakePort({ use: { status: 400, body: { ok: false, code: "invalid", error: "That player isn't on your team.", errors: ["That player isn't on your team."] } } });
  assert.match((await storeTap(tap(`su|${ME}|abcdef0123456789abcdef7000000002|ns|999|-`), refused.env)).message!.content!, /❌ That player isn't on your team\./);
});

test("autocomplete: buy lists the catalog with prices, filtered; use lists what you hold and your own players who can take it", async () => {
  const f = fakePort({ held: [held("steroid", "Steroid", 1, "u1"), held("ns", "N->S", 1, "u2"), held("ns", "N->S", 2, "u3"), held("ota", "OTA", 1, "u4")] });
  const all = await storeAutocomplete(slash("buy", [{ name: "item", value: "", focused: true }]), SLUG, f.env, "server");
  assert.equal(all.length, ITEMS.length);
  assert.deepEqual(all.find((c) => c.value === "steroid"), { name: "Steroid · 40,000 Tickets", value: "steroid" });
  const filtered = await storeAutocomplete(slash("buy", [{ name: "item", value: "ota", focused: true }]), SLUG, f.env, "server");
  assert.deepEqual(filtered.map((c) => c.value).sort(), ["ol_ota", "ol_ota_xl", "ota", "ota_xl"]);
  assert.ok(filtered.every((c) => /Tickets/.test(c.name)));
  assert.deepEqual(await storeAutocomplete(slash("buy", [{ name: "item", value: "zzz", focused: true }]), SLUG, f.env, "server"), []);

  const mine = await storeAutocomplete(slash("use", [{ name: "item", value: "", focused: true }]), SLUG, f.env, "server");
  assert.deepEqual(mine.map((c) => c.value).sort(), ["ns", "ota", "steroid"]);
  assert.equal(mine.find((c) => c.value === "ns")!.name, "N->S · you hold 3", "rows of the same item add up");
  assert.deepEqual((await storeAutocomplete(slash("use", [{ name: "item", value: "ster", focused: true }]), SLUG, f.env, "server")).map((c) => c.value), ["steroid"]);

  // players: only those the chosen item can go on (N->S: Normal, not a lineman), filtered by what is typed
  const p = await storeAutocomplete(slash("use", [{ name: "item", value: "ns" }, { name: "player", value: "", focused: true }]), SLUG, f.env, "server");
  assert.deepEqual(p.map((c) => c.value), ["2"]);
  assert.equal(p[0].name, "Sam Sample · WR · Normal");
  const any = await storeAutocomplete(slash("use", [{ name: "item", value: "steroid" }, { name: "player", value: "lee", focused: true }]), SLUG, f.env, "server");
  assert.deepEqual(any.map((c) => c.value), ["3"]);
  // not linked: the boxes are just empty
  const out = fakePort({ who: { ok: false, state: "nolink", error: "x" }, held: null });
  assert.deepEqual(await storeAutocomplete(slash("use", [{ name: "item", value: "ns" }, { name: "player", value: "", focused: true }]), SLUG, out.env, "server"), []);
  assert.deepEqual(await storeAutocomplete(slash("use", [{ name: "item", value: "", focused: true }]), SLUG, out.env, "server"), []);
});

test("the real environment makes request ids the server accepts, and buttons fit Discord's 100 characters", () => {
  const id = realEnv("https://site.test").newId();
  assert.match(id, /^[0-9a-f]{32}$/);
  const longest = `su|${"9".repeat(20)}|${id}|throwing_motion|${"9".repeat(7)}|athletic`;
  assert.ok(longest.length <= 100, String(longest.length));
});

// ---------- review fixes ----------

test("Steroid choices are own keys only: constructor, __proto__ and toString are refused", () => {
  const roster = new Map([[1, { id: 1, name: "Alex Example", pos: "QB", dev: 2, ratings: {} } as PlayerInfo]]);
  for (const bad of ["constructor", "__proto__", "toString", "hasOwnProperty", "", "THP"]) {
    assert.equal(isSteroidChoice(bad), false, bad);
    const r = checkUse("steroid", 3, { players: [{ id: 1 }], choice: bad }, roster);
    assert.ok(!r.ok && /Pick what the Steroid does/.test(r.errors[0]), bad);
  }
  for (const good of ["thp", "athletic"]) assert.ok(checkUse("steroid", 3, { players: [{ id: 1 }], choice: good }, roster).ok);
  assert.match(useText({ ...notice, itemKey: "steroid", details: { players: [{ id: "1", name: "Alex Example", position: "QB" }], choice: "constructor" } }), /choice not recorded/);
});

test("a forged Steroid button with a prototype name as the choice is refused", async () => {
  const f = fakePort({ held: [held("steroid", "Steroid")] });
  assert.match((await storeTap(tap(`su|${ME}|abcdef0123456789abcdef8000000001|steroid|1|constructor`), f.env)).message!.content!, /isn't valid/);
  assert.equal(f.calls.use.length, 0);
});

test("/store autocomplete only answers in the league's own server", async () => {
  const f = fakePort();
  const q = slash("buy", [{ name: "item", value: "", focused: true }]);
  assert.ok((await storeAutocomplete(q, SLUG, f.env, "server")).length > 0);
  assert.deepEqual(await storeAutocomplete(q, SLUG, f.env, "user"), [], "a league reached by /myleague is not the server's");
  assert.deepEqual(await storeAutocomplete(q, SLUG, f.env), []);
  assert.deepEqual(await storeAutocomplete({ ...q, guild_id: undefined }, SLUG, f.env, "server"), []);
});

test("the item box keeps what you hold for a short while; Confirm and /store use read it fresh", async () => {
  const f = fakePort({ held: [held("steroid", "Steroid")] });
  const q = slash("use", [{ name: "item", value: "", focused: true }]);
  await storeAutocomplete(q, SLUG, f.env, "server");
  await storeAutocomplete(q, SLUG, f.env, "server");
  assert.equal(f.calls.held, 1, "the second keystroke used the kept copy");
  await storeCmd(use([{ name: "item", value: "steroid" }, { name: "player", value: "1" }, { name: "choice", value: "thp" }]), SLUG, f.env);
  assert.equal(f.calls.held, 2, "/store use asks UnbelievaBoat itself");
});

test("an adopted channel (found by name beside the audit log) is moved but its permissions are left alone; one we made or know is locked", async () => {
  const start: Chan[] = [...SERVER, { id: "20", name: "Store", type: 4 }, { id: "30", name: "store-purchases", type: 0, parent_id: "10" }];
  const f = fakeDiscord(start);
  const audit = f.chans.find((c) => c.id === "11")!;
  const r = await placeStoreChannels(GUILD, f.chans, { audit }, f.deps); // no saved ids: both found by name
  assert.ok(r.ok);
  assert.equal(f.chans.find((c) => c.id === "30")!.parent_id, "20", "moved into the Store category");
  assert.equal(f.chans.find((c) => c.id === "12")!.parent_id, "20");
  assert.ok(!f.calls.some((c) => (c.path === "/channels/30" || c.path === "/channels/12") && c.body && "permission_overwrites" in c.body), "no overwrites were sent");
  assert.match(r.lines.join("\n"), /Adopted existing #store-tracker and #store-purchases/);
  assert.deepEqual([...r.adoptedIds].sort(), ["12", "30"]);
  // the next run (ids saved, adopted remembered) still leaves them alone, and says nothing new
  const again = await placeStoreChannels(GUILD, f.chans, { audit, trackerId: r.trackerId, purchasesId: r.purchasesId, infoId: r.infoId, adopted: r.adoptedIds }, f.deps);
  assert.ok(again.ok);
  assert.ok(!f.calls.some((c) => (c.path === "/channels/30" || c.path === "/channels/12") && c.body && "permission_overwrites" in c.body));
  assert.ok(!/Adopted/.test(again.lines.join("\n")));
  // a channel whose id was saved as ours is still locked, and one the bot makes gets the overwrites
  const g = fakeDiscord([...SERVER, { id: "20", name: "Store", type: 4 }]);
  const mine = await placeStoreChannels(GUILD, g.chans, { audit: g.chans.find((c) => c.id === "11")!, trackerId: "12" }, g.deps);
  assert.ok(mine.ok);
  assert.ok(g.calls.some((c) => c.path === "/channels/12" && c.body && "permission_overwrites" in c.body), "our #store-tracker is locked");
  assert.ok(g.calls.some((c) => c.method === "POST" && c.body?.name === "store-purchases" && c.body.permission_overwrites), "a channel we make is locked");
  assert.deepEqual(mine.adoptedIds, []);
});

test("#store-tracker and #store-purchases are adopted by name only in the Store category or the audit log's category; elsewhere only a saved id counts", async () => {
  // found by name in some other place: left alone, new ones are made
  const other: Chan[] = [{ id: "10", name: "Economy", type: 4, position: 0 }, { id: "11", name: "store-audit-log", type: 0, parent_id: "10", position: 1 },
    { id: "16", name: "Elsewhere", type: 4, position: 2 },
    { id: "31", name: "store-tracker", type: 0, parent_id: "16", position: 3 }, { id: "32", name: "store-purchases", type: 0, parent_id: "16", position: 4 }, { id: "33", name: "store-purchases", type: 0, position: 5 }];
  const f = fakeDiscord([...other, { id: "20", name: "Store", type: 4 }]);
  const r = await placeStoreChannels(GUILD, f.chans, { audit: f.chans.find((c) => c.id === "11")! }, f.deps);
  assert.ok(r.ok);
  assert.ok(!["31", "32", "33"].includes(r.trackerId) && !["31", "32", "33"].includes(r.purchasesId), "new ones were made");
  assert.ok(!f.calls.some((c) => ["/channels/31", "/channels/32", "/channels/33"].includes(c.path)), "the others were not moved, locked or changed");
  assert.deepEqual(r.adoptedIds, []);
  assert.equal(f.calls.filter((c) => c.method === "POST" && /^store-(tracker|purchases)$/.test(String(c.body?.name))).length, 2);
  // a saved id is ours wherever it is
  const g = fakeDiscord([...other, { id: "20", name: "Store", type: 4 }]);
  const kept = await placeStoreChannels(GUILD, g.chans, { audit: g.chans.find((c) => c.id === "11")!, trackerId: "31", purchasesId: "32" }, g.deps);
  assert.ok(kept.ok);
  assert.equal(kept.trackerId, "31");
  assert.equal(kept.purchasesId, "32");
  assert.equal(g.chans.find((c) => c.id === "31")!.parent_id, "20");
  assert.equal(g.chans.find((c) => c.id === "33")!.parent_id ?? null, null, "the one with the same name and no saved id stays where it was");
  // already inside the Store category: adopted by name
  const h = fakeDiscord([...other, { id: "20", name: "Store", type: 4 }, { id: "34", name: "store-purchases", type: 0, parent_id: "20", position: 7 }]);
  const inCat = await placeStoreChannels(GUILD, h.chans, { audit: h.chans.find((c) => c.id === "11")! }, h.deps);
  assert.ok(inCat.ok);
  assert.equal(inCat.purchasesId, "34");
});

test("/store use refuses an ineligible use up front, before Confirm", async () => {
  const f = fakePort({ held: [held("sss", "S->SS")], check: "Alex Example (QB) is Superstar; S->SS is for Star players." });
  const m = await storeCmd(use([{ name: "item", value: "sss" }, { name: "player", value: "1" }]), SLUG, f.env);
  assert.match(m.content!, /^❌ Alex Example \(QB\) is Superstar/);
  assert.equal(buttonIds(m).length, 0);
  assert.deepEqual(f.calls.check, [[ME, { itemKey: "sss", playerId: 1 }]]);
  // a use that passes shows Confirm
  const ok = fakePort({ held: [held("sss", "S->SS")] });
  assert.equal(buttonIds(await storeCmd(use([{ name: "item", value: "sss" }, { name: "player", value: "3" }]), SLUG, ok.env)).length, 2);
});

test("the shared use check: the item's rules and the season's limits, read-only", () => {
  const roster = new Map(players.map((p) => [p.id, p] as const));
  const now = new Date("2026-12-01T12:00:00.000Z"); // season 3
  const run = (key: string, id: number, uses: Parameters<typeof checkUseRequest>[4] = [], choice?: string) =>
    checkUseRequest(DEFAULT_SEASON_STARTS, now, key, 3, uses, [], roster, { players: [{ id }], choice });
  const wrongGroup = run("sss", 3); // player 3 is a Star lineman: the OL version is his
  assert.ok(!wrongGroup.ok && wrongGroup.code === "invalid" && /offensive lineman/.test(wrongGroup.error));
  assert.equal(run("sss_ol", 3).ok, true);
  const already = run("steroid", 1, [{ discordUserId: ME, itemKey: "steroid", rawName: "Steroid", qty: 1, carried: false, usedAt: "2026-11-20T12:00:00.000Z" }], "thp");
  assert.ok(!already.ok && already.code === "limit", "one Steroid per season");
  assert.equal(run("steroid", 1, [], "thp").ok, true);
});

test("links in a use's note are wrapped in <> so Discord doesn't unfurl them", () => {
  const t = useText({ ...notice, itemKey: "rookie_name", team: "TST", details: { players: [{ id: "7", name: "Alex Example", position: "QB" }], note: "see https://example.test/a?b=1 and <https://example.test/c> ok" } });
  assert.match(t, /> see <https:\/\/example\.test\/a\?b=1> and <https:\/\/example\.test\/c> ok/);
});

test("a blocked buy shows the balance and no doubled period; a note or choice an item doesn't use is refused, not dropped", async () => {
  const f = fakePort({ snap: { catalog: [{ key: "amnesty", label: "Amnesty", group: "cap", price: 85_000, blocked: "Only one amnesty per Madden cycle." }] } });
  const m = await storeCmd(slash("buy", [{ name: "item", value: "amnesty" }]), SLUG, f.env);
  assert.equal(m.content, "You can't buy **Amnesty** right now: Only one amnesty per Madden cycle.\nYou have 50,000 Tickets.");
  const g = fakePort({ held: [held("ns", "N->S"), held("rookie_name", "Rookie Name")] });
  assert.match((await storeCmd(use([{ name: "item", value: "ns" }, { name: "player", value: "2" }, { name: "note", value: "hello" }]), SLUG, g.env)).content!, /doesn't take a note/);
  assert.match((await storeCmd(use([{ name: "item", value: "rookie_name" }, { name: "player", value: "2" }, { name: "note", value: "Sammy" }, { name: "choice", value: "thp" }]), SLUG, g.env)).content!, /doesn't take a choice/);
  assert.equal(g.calls.check.length, 0);
});

// ---------- #store-guide, the guide channel ----------

const siblings = (f: ReturnType<typeof fakeDiscord>, cat: string) => f.chans.filter((c) => c.parent_id === cat && c.type === 0).sort((a, b) => (a.position ?? 0) - (b.position ?? 0)).map((c) => c.name);

test("#store-guide is made in the Store category, public read-only, and put first; only the category's channels are reordered", async () => {
  const f = fakeDiscord([...SERVER, { id: "20", name: "Store", type: 4, position: 6 }, { id: "21", name: "other-thing", type: 0, parent_id: "20", position: 7 }]);
  const r = await placeStoreChannels(GUILD, f.chans, { audit: f.chans.find((c) => c.id === "11")!, trackerId: "12" }, f.deps);
  assert.ok(r.ok);
  const made = f.calls.find((c) => c.method === "POST" && c.body?.name === "store-guide")!;
  assert.equal(made.body!.parent_id, "20");
  assert.deepEqual(made.body!.permission_overwrites, publicReadOnly(await f.deps.lock(), GUILD));
  assert.equal(r.infoId, f.chans.find((c) => c.name === "store-guide")!.id);
  const reorder = f.calls.find((c) => c.method === "PATCH" && c.path === `/guilds/${GUILD}/channels`)!;
  const body = reorder.body as unknown as { id: string; position: number }[];
  assert.equal(body[0].id, r.infoId, "#store-guide is first");
  assert.deepEqual(body.map((p) => p.position), body.map((_, i) => body[0].position + i), "consecutive positions");
  for (const p of body) assert.equal(f.chans.find((c) => c.id === p.id)!.parent_id, "20", "only channels of the Store category are given positions");
  assert.ok(!body.some((p) => ["13", "14", "15", "10", "20"].includes(p.id)), "#buy-items, #self-checkout, #general and the categories are not touched");
  assert.equal(siblings(f, "20")[0], "store-guide");
  assert.equal(body[1].id, "21", "the channel that was already there keeps its place after #store-guide");
});

test("a #store-guide already inside the Store category is adopted: moved to the top, its permissions left alone; re-running changes nothing", async () => {
  const f = fakeDiscord([...SERVER, { id: "20", name: "Store", type: 4, position: 6 }, { id: "40", name: "store-guide", type: 0, parent_id: "20", position: 9 }, { id: "21", name: "other-thing", type: 0, parent_id: "20", position: 7 }]);
  const audit = f.chans.find((c) => c.id === "11")!;
  const r = await placeStoreChannels(GUILD, f.chans, { audit, trackerId: "12" }, f.deps);
  assert.ok(r.ok);
  assert.equal(r.infoId, "40");
  assert.ok(!f.calls.some((c) => c.method === "POST" && c.body?.name === "store-guide"), "not made again");
  assert.ok(!f.calls.some((c) => c.path === "/channels/40"), "no overwrites sent, and it's already in the category so it isn't moved");
  assert.match(r.lines.join("\n"), /Adopted existing #store-guide/);
  assert.ok(r.adoptedIds.includes("40"));
  assert.equal(siblings(f, "20")[0], "store-guide");
  const before = f.calls.length;
  const again = await placeStoreChannels(GUILD, f.chans, { audit, trackerId: r.trackerId, purchasesId: r.purchasesId, infoId: r.infoId, adopted: r.adoptedIds }, f.deps);
  assert.ok(again.ok);
  const second = f.calls.slice(before).filter((c) => c.method !== "GET");
  assert.ok(!second.some((c) => c.method === "POST" || c.path.startsWith("/guilds/") || (c.body && "parent_id" in c.body)), "no creating, moving or reordering");
  assert.ok(!second.some((c) => c.path === "/channels/40"), "the adopted channel isn't touched at all");
});

test("a #store-guide outside the category is not adopted (a new one is made), unless its id was saved", async () => {
  const start: Chan[] = [...SERVER, { id: "20", name: "Store", type: 4, position: 6 }, { id: "40", name: "store-guide", type: 0, parent_id: "15", position: 9 }];
  const f = fakeDiscord(start);
  const r = await placeStoreChannels(GUILD, f.chans, { audit: f.chans.find((c) => c.id === "11")!, trackerId: "12" }, f.deps);
  assert.ok(r.ok);
  assert.notEqual(r.infoId, "40");
  assert.ok(f.calls.some((c) => c.method === "POST" && c.body?.name === "store-guide" && c.body.parent_id === "20"));
  assert.ok(!f.calls.some((c) => c.path === "/channels/40"), "the other one is untouched");
  // a saved id is ours wherever it is: moved into the category and locked
  const g = fakeDiscord(start);
  const kept = await placeStoreChannels(GUILD, g.chans, { audit: g.chans.find((c) => c.id === "11")!, trackerId: "12", infoId: "40" }, g.deps);
  assert.ok(kept.ok);
  assert.equal(kept.infoId, "40");
  assert.deepEqual(g.calls.find((c) => c.path === "/channels/40" && c.body && "parent_id" in c.body)!.body, { parent_id: "20", lock_permissions: false });
  assert.ok(g.calls.some((c) => c.path === "/channels/40" && c.body && "permission_overwrites" in c.body));
});

test("an unrelated #store channel is never touched, wherever it is", async () => {
  for (const place of [{ parent_id: "15" as string | null }, { parent_id: "20" as string | null }, { parent_id: null }]) {
    const f = fakeDiscord([...SERVER, { id: "20", name: "Store", type: 4, position: 6 }, { id: "50", name: "store", type: 0, ...place, position: 8 }]);
    const r = await placeStoreChannels(GUILD, f.chans, { audit: f.chans.find((c) => c.id === "11")!, trackerId: "12" }, f.deps);
    assert.ok(r.ok);
    assert.notEqual(r.infoId, "50");
    assert.equal(f.chans.find((c) => c.name === "store-guide")!.id, r.infoId, "#store-guide is made beside it");
    assert.ok(!f.calls.some((c) => c.path === "/channels/50"), "no PATCH, no move, no permissions");
    assert.ok(!r.adoptedIds.includes("50"));
    const reorder = f.calls.find((c) => c.method === "PATCH" && c.path === `/guilds/${GUILD}/channels`);
    assert.ok(!(reorder?.body as unknown as { id: string }[] | undefined)?.some((p) => p.id === "50"), "not reordered either");
    assert.equal(f.chans.find((c) => c.id === "50")!.parent_id ?? null, place.parent_id);
    assert.ok(!f.calls.some((c) => c.method === "POST" && c.body?.name === "store"), "no #store is made");
  }
});

test("a refused reorder is only a note: the channels are all there and their ids saved", async () => {
  const f = fakeDiscord([...SERVER, { id: "20", name: "Store", type: 4 }]);
  const dc = f.deps.dc as unknown as (m: string, p: string, b?: unknown) => Promise<{ ok: boolean; status: number; data: Record<string, unknown> }>;
  const deps = { ...f.deps, dc: (async (m: string, p: string, b?: unknown) => (m === "PATCH" && p === `/guilds/${GUILD}/channels` ? { ok: false, status: 403, data: {} } : dc(m, p, b))) as never };
  const r = await placeStoreChannels(GUILD, f.chans, { audit: f.chans.find((c) => c.id === "11")!, trackerId: "12" }, deps);
  assert.ok(r.ok);
  assert.match(r.notes.join(" "), /at the top of the category.*403/);
});
