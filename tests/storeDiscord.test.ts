// Store rebuild phase 4: the Store category set-up, the announcements in #store-purchases, and /store (inventory, buy, use) with a fake
// store behind it. No network, no database; every id and name is made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { _test as tracker } from "../src/lib/discord/storeTracker";
import { checkUse, isSteroidChoice } from "../src/lib/store/eligibility";
import { checkUseRequest } from "../src/lib/store/actions";
import { DEFAULT_SEASON_STARTS } from "../src/lib/store/items";
import { announcePurchase, announceUse, purchaseText, useText, type AnnounceDeps } from "../src/lib/store/announce";
import type { QueueRow } from "../src/lib/store/queueText";
import { MINI_OR_BULK_KEY } from "../src/lib/redemptions/specials";
import { DEFAULT_CATALOG } from "../src/lib/store/catalogDoc/defaults";
import type { Catalog } from "../src/lib/store/catalogDoc/types";
import type { UseDetails } from "../src/lib/store/eligibility";
import { readFileSync } from "node:fs";
import { realEnv, storeAutocomplete, storeCmd, storeTap, type StoreEnv, type StorePort } from "../src/lib/discord/storeCommands";
import type { Interaction } from "../src/lib/discord/handlers";
import type { ComponentInteraction } from "../src/lib/discord/marketButtons";
import type { ActionReply, DiscordSnapshot, DiscordUse, DiscordWho, DiscordWhoReply, HeldView, RefundList } from "../src/lib/store/site";
import { applyPending, type PendingUse, type PlayerInfo } from "../src/lib/store/eligibility";
import { ALLOWED_CODES, formatRatings, parseRatings } from "../src/lib/store/ratingsText";
import { COMMANDS } from "../src/lib/discord/commands";
import { TIPS } from "../src/lib/discord/help";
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
  assert.equal(t, "🛒 <@100000000000000001> bought **Steroid** for 40,000 Tickets.\n-# +1 THP or +1 SPD, ACC, AGI, COD, JMP");
  assert.ok(!/123/.test(t), "the new balance isn't shown");
  assert.match(purchaseText({ ...notice, itemKey: "ota", qty: 2, price: 30_000 }), /bought 2 x \*\*OTA\*\* for 30,000 Tickets/);
});

test("a purchase's second line says what the item gives, in the store guide's words", () => {
  const second = (itemKey: string, catalog?: Catalog) => purchaseText({ ...notice, itemKey, price: 1_000, ...(catalog ? { catalog } : {}) }).split("\n")[1];
  assert.equal(second("ota"), "-# 7 rating points, up to +4 each");
  assert.equal(second("bulking"), "-# +10 lbs, -1 SPD, +2 STR");
  assert.equal(second("ns"), "-# Normal to Star");
  const own: Catalog = { ...DEFAULT_CATALOG, items: [...DEFAULT_CATALOG.items, { ...DEFAULT_CATALOG.items[0], key: "c_own", label: "Own", builtin: false, effect: { kind: "manual", text: "Do it.", note: false }, description: "A new\nlook: https://example.test/x" }] };
  assert.equal(second("c_own", own), "-# A new look: <https://example.test/x>");
  // an item the catalog doesn't have: the first line alone
  assert.equal(second("c_gone"), undefined);
});

test("a use announcement: the players with position and team, and what it does", () => {
  const players = [{ id: "7", name: "Alex Example", position: "QB" }];
  assert.equal(useText({ ...notice, itemKey: "steroid", team: "TST", details: { players, choice: "thp" } }), "🧪 <@100000000000000001> used **Steroid**\n• **Alex Example** (QB, TST): +1 Throw Power");
  assert.match(useText({ ...notice, itemKey: "steroid", team: "TST", details: { players, choice: "athletic" } }), /Speed, Acceleration, Agility/);
  assert.match(useText({ ...notice, itemKey: "ssxf_qb", team: "TST", details: { players } }), /Superstar → X-Factor/);
  assert.match(useText({ ...notice, itemKey: "ns", team: "TST", details: { players } }), /Normal → Star/);
  const two = useText({ ...notice, itemKey: "ota", team: "TST", details: { players: [...players, { id: "8", name: "Sam Sample", position: "WR" }], add: { "7": { AWR: 3, TUP: 4 }, "8": { CAT: 2 } } } });
  assert.match(two, /\*\*Alex Example\*\* \(QB, TST\): AWR \+3, TUP \+4/);
  assert.match(two, /\*\*Sam Sample\*\* \(WR, TST\): CAT \+2/);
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

/** A saved, waiting store use of Alex (player 7), with the ratings he had when it was made. */
const savedUse = (n: number, itemKey: string, details: Partial<UseDetails> = {}, over: Partial<QueueRow> = {}): QueueRow => ({
  messageId: `site:${rid20(n)}`, requestId: rid20(n), discordUserId: notice.discordId, itemKey, rawName: itemKey, carried: false, usedAt: `2026-12-16T12:00:0${n}.000Z`,
  details: { players: [{ id: "7", name: "Alex Example", position: "HB" }], ...details }, status: "pending", needsReview: false, reviewNote: null, appliedBy: null,
  appliedAt: null, queueMessageId: null, completedMessageId: null, before: { at: "use", players: { "7": { dev: 1, r: { THP: 93, SPD: 94, ACC: 95, AGI: 86, COD: 89, JMP: 91, STR: 80, AWR: 78 }, wt: 223 } } },
  verifyState: null, verifyChecks: 0, verifySyncAt: null, verifiedAt: null, verifyNote: null, ...over,
});
const rid20 = (n: number) => String(n).padStart(20, "0");

/** What #store-purchases says for `use`, the saved rows read the way the bot reads them. */
async function announced(use: QueueRow, over: Partial<AnnounceDeps> = {}, rows: QueueRow[] = [use]) {
  const f = fakeAnnounce({ row: async (_l, id) => rows.find((r) => r.messageId === id) ?? null, others: async () => rows, ...over });
  assert.equal(await announceUse({ ...notice, itemKey: use.itemKey, team: "TST", details: use.details, messageId: use.messageId }, f.deps), true);
  return { line: f.posts[0].body.content.split("\n")[1], text: f.posts[0].body.content, logs: f.logs };
}
const ALEX = "• **Alex Example** (HB, TST): ";

test("a use announcement gives the queue post's exact numbers: OTA, Steroid, Bulking Diet, dev upgrade and Mini Steroid / Special Bulk", async () => {
  const ota = savedUse(1, "ota", { add: { "7": { AWR: 4 } }, from: { "7": { AWR: 78 } } });
  assert.equal((await announced(ota)).line, `${ALEX}AWR +4 (78 → 82)`);
  assert.equal((await announced(savedUse(1, "steroid", { choice: "athletic" }))).line, `${ALEX}SPD +1 (94 → 95), ACC +1 (95 → 96), AGI +1 (86 → 87), COD +1 (89 → 90), JMP +1 (91 → 92)`);
  assert.equal((await announced(savedUse(1, "bulking"))).line, `${ALEX}Weight +10 lbs (223 → 233), SPD -1 (94 → 93), STR +2 (80 → 82)`);
  assert.equal((await announced(savedUse(1, "ns"))).line, `${ALEX}Normal → Star`);
  const units = savedUse(1, MINI_OR_BULK_KEY, { units: { mini: 2, bulk: 1 } });
  assert.equal((await announced(units)).line, `${ALEX}2× Mini Steroid, 1× Special Bulk: Weight +10 lbs (223 → 233), ACC +2 (95 → 97), AGI +2 (86 → 88), COD +2 (89 → 91), STR +2 (80 → 82), JMP +2 (91 → 93)`);
  // on top of a waiting one; the admins' "apply that one first" note stays in their queue
  const second = savedUse(2, "ota", { add: { "7": { AWR: 3 } } });
  const stacked = await announced(second, {}, [ota, second]);
  assert.equal(stacked.line, `${ALEX}AWR +3 (82 → 85)`);
  assert.ok(!stacked.text.includes("Includes"));
});

test("a use announcement says the plain effect when the numbers can't be told or read, and still posts", async () => {
  const ota = savedUse(1, "ota", { add: { "7": { AWR: 4 } }, from: { "7": { AWR: 78 } } }), shot = savedUse(2, "steroid", { choice: "thp" });
  assert.equal((await announced({ ...ota, before: null })).line, `${ALEX}AWR +4`);
  assert.equal((await announced({ ...shot, before: null })).line, `${ALEX}+1 Throw Power`);
  assert.equal((await announced(savedUse(1, MINI_OR_BULK_KEY, { units: { mini: 1, bulk: 0 } }, { before: null }))).line, `${ALEX}1 × Mini Steroid: +1 ACC, +1 AGI, +1 COD, +1 JMP`);
  const cases: Partial<AnnounceDeps>[] = [
    { row: async () => null },
    { row: async () => { throw new Error("database down"); } },
    { others: async () => { throw new Error("database down"); } },
    { row: () => new Promise(() => undefined), exactMs: 20 }, // never answers
  ];
  const said: string[] = [], real = console.error;
  console.error = (m: string) => { said.push(m); };
  try { for (const c of cases) assert.equal((await announced(ota, c)).line, `${ALEX}AWR +4`); } finally { console.error = real; }
  assert.match((await announced(ota, { row: async () => null })).logs.join("\n"), /couldn't read the saved use site:0+1,/);
  // a use with no saved id to read
  const f = fakeAnnounce({ row: async () => assert.fail("nothing to read"), others: async () => assert.fail("nothing to read") });
  assert.equal(await announceUse({ ...notice, itemKey: "ota", team: "TST", details: ota.details }, f.deps), true);
  assert.equal(f.posts[0].body.content.split("\n")[1], `${ALEX}AWR +4`);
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
type CheckResult = Awaited<ReturnType<StorePort["check"]>>;
function fakePort(o: { check?: CheckResult | ((who: DiscordWho, u: Parameters<StorePort["check"]>[1]) => Promise<CheckResult>); who?: DiscordWhoReply; snap?: Partial<DiscordSnapshot>; held?: HeldView[] | null; buy?: ActionReply; use?: ActionReply | ((who: DiscordWho, u: DiscordUse) => Promise<ActionReply>); refundables?: RefundList; refund?: ActionReply } = {}) {
  const calls = { held: 0, check: [] as unknown[][], buy: [] as unknown[][], use: [] as unknown[][], who: [] as unknown[][], refundables: 0, refund: [] as unknown[][] };
  const port: StorePort = {
    who: async (slug, id, opt) => { calls.who.push([slug, id, opt]); return o.who ?? { ok: true, who: { ...WHO, discordId: id, team: opt?.team ? WHO.team : null, players: opt?.team ? players : [] } }; },
    snapshot: async () => snapshot(o.snap),
    held: async () => { calls.held++; return o.held === null ? null : { items: o.held ?? [] }; },
    check: async (who, u) => { calls.check.push([who.discordId, u]); return typeof o.check === "function" ? o.check(who, u) : o.check ?? null; },
    buy: async (who, key, rid, price, quantity) => { calls.buy.push([who.discordId, key, rid, price, ...(quantity === undefined ? [] : [quantity])]); return o.buy ?? { status: 200, body: { ok: true, item: "Steroid", price: 40_000, balance: 10_000 } }; },
    use: async (who, u) => { calls.use.push([who.discordId, u]); return typeof o.use === "function" ? o.use(who, u) : o.use ?? { status: 200, body: { ok: true, item: "Steroid", details: { players: [{ id: "1", name: "Alex Example", position: "QB" }] } } }; },
    refundables: async () => { calls.refundables++; return o.refundables ?? { ok: true, items: [] }; },
    refund: async (who, key, rid, amount) => { calls.refund.push([who.discordId, key, rid, amount]); return o.refund ?? { status: 200, body: { ok: true, item: "OTA", price: 15_000, balance: 25_000 } }; },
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
  assert.match(ok.custom_id, new RegExp(`^sb\\|${ME}\\|abcdef0123456789abcdef\\d{10}\\|steroid\\|40000$`));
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
  const r = await storeTap(tap(`sb|${ME}|abcdef0123456789abcdef1000000001|steroid|40000`, OTHER), f.env);
  assert.match(r.reply!, /aren't yours/);
  assert.equal(r.message, undefined, "the owner's message isn't edited");
  assert.equal(f.calls.buy.length, 0);
  assert.equal(f.calls.who.length, 0);
  assert.match((await storeTap(tap(`sx|${ME}`, OTHER), f.env)).reply!, /aren't yours/);
});

test("Confirm runs the shared buy path once per request id; the second tap of a double click is told so", async () => {
  const f = fakePort();
  const id = `sb|${ME}|abcdef0123456789abcdef2000000001|steroid|40000`;
  const first = await storeTap(tap(id), f.env);
  assert.match(first.message!.content!, /✅ Bought \*\*Steroid\*\* for \*\*40,000 Tickets\*\*/);
  assert.match(first.message!.content!, /10,000 Tickets left/);
  assert.deepEqual(first.message!.components, [], "the buttons are gone");
  const second = await storeTap(tap(id), f.env);
  assert.match(second.reply!, /already sent/);
  assert.equal(second.message, undefined, "the first tap's answer isn't overwritten");
  assert.equal(f.calls.buy.length, 1);
  assert.deepEqual(f.calls.buy[0], [ME, "steroid", "abcdef0123456789abcdef2000000001", 40_000]);
});

test("a duplicate answer from the server (another instance) leaves the message alone too; a busy lock lets the tap be tried again", async () => {
  const dup = fakePort({ buy: { status: 409, body: { ok: false, code: "duplicate", error: "That purchase was already sent." } } });
  const r = await storeTap(tap(`sb|${ME}|abcdef0123456789abcdef3000000001|steroid|40000`), dup.env);
  assert.match(r.reply!, /already sent/);
  assert.equal(r.message, undefined);
  const busy = fakePort({ buy: { status: 409, body: { ok: false, code: "busy", error: "Another purchase or use of yours is still going through." } } });
  const id = `sb|${ME}|abcdef0123456789abcdef3000000002|steroid|40000`;
  assert.match((await storeTap(tap(id), busy.env)).reply!, /still going through/);
  assert.match((await storeTap(tap(id), busy.env)).reply!, /still going through/);
  assert.equal(busy.calls.buy.length, 2, "nothing was written, so the same button may try again");
});

test("a refused or failed buy is shown plainly, with an admin hand-off when the server says so", async () => {
  const funds = fakePort({ buy: { status: 409, body: { ok: false, code: "funds", error: "Steroid costs 40,000 Tickets and you have 10." } } });
  const a = await storeTap(tap(`sb|${ME}|abcdef0123456789abcdef4000000001|steroid|40000`), funds.env);
  assert.match(a.message!.content!, /❌ Steroid costs 40,000 Tickets and you have 10\./);
  assert.deepEqual(a.message!.components, []);
  const admin = fakePort({ buy: { status: 409, body: { ok: false, code: "unconfirmed", needsAdmin: true, error: "UnbelievaBoat didn't confirm. This needs an admin: don't try again, and give them this request id: abcdef0123456789abcdef4000000002." } } });
  const b = await storeTap(tap(`sb|${ME}|abcdef0123456789abcdef4000000002|steroid|40000`), admin.env);
  assert.match(b.message!.content!, /needs an admin: don't try again.*abcdef0123456789abcdef4000000002/);
});

test("Cancel buys nothing; a button with a bad id is refused", async () => {
  const f = fakePort();
  const c = await storeTap(tap(`sx|${ME}`), f.env);
  assert.match(c.message!.content!, /Cancelled/);
  assert.match((await storeTap(tap(`sb|${ME}|short|steroid|40000`), f.env)).message!.content!, /isn't valid/);
  assert.match((await storeTap(tap(`sb|${ME}|abcdef0123456789abcdef5000000001|nope|40000`), f.env)).message!.content!, /isn't valid/);
  for (const bad of ["", "|x", "|-1"]) assert.match((await storeTap(tap(`sb|${ME}|abcdef0123456789abcdef5000000002|steroid${bad}`), f.env)).message!.content!, /isn't valid/);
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

// ---------- OTAs in Discord ----------

const rate = (n: number): Record<string, number> => Object.fromEntries(["AWR", "TAK", "PUR", "REC", "MCV", "ZCV", "PBK", "RBK", "RBP", "PBP"].map((a) => [a, n]));
const rated: PlayerInfo[] = [
  { id: 1, name: "Alex Example", pos: "QB", dev: 2, ratings: rate(70) },
  { id: 2, name: "Sam Sample", pos: "WR", dev: 0, ratings: rate(60) },
  { id: 3, name: "Lee Lineman", pos: "LT", dev: 1, ratings: rate(75) },
  { id: 4, name: "Ray Right", pos: "RG", dev: 1, ratings: rate(80) },
];
const RATED_WHO: DiscordWhoReply = { ok: true, who: { ...WHO, players: rated } };
const SEASON3 = new Date("2026-12-01T12:00:00.000Z");
/** The server's own checks (shared use path) as the fake store's check and use: a use that passes is the one Confirm runs. */
function realChecks(pending: PendingUse[] = []) {
  const read = (who: DiscordWho, u: Omit<DiscordUse, "requestId">) => {
    const roster = new Map(who.players.map((p) => [p.id, p] as const));
    const players = [{ id: u.playerId, ...(u.add ? { add: u.add } : {}) }, ...(u.second ? [{ id: u.second.playerId, add: u.second.add }] : [])];
    return { roster, players, c: checkUseRequest(DEFAULT_SEASON_STARTS, SEASON3, u.itemKey, 3, [], pending, roster, { players, choice: u.choice, note: u.note }) };
  };
  return {
    check: async (who: DiscordWho, u: Omit<DiscordUse, "requestId">): Promise<CheckResult> => {
      const { roster, players, c } = read(who, u);
      return c.ok ? { players: players.map((w) => applyPending(roster.get(w.id)!, pending)) } : c.error;
    },
    use: async (who: DiscordWho, u: DiscordUse): Promise<ActionReply> => {
      const { c } = read(who, u);
      return c.ok ? { status: 200, body: { ok: true, item: u.itemKey.toUpperCase(), details: c.details } } : { status: 400, body: { ok: false, code: c.code, error: c.error, ...(c.errors ? { errors: c.errors } : {}) } };
    },
  };
}
const otaPort = (key = "ota", pending: PendingUse[] = []) => fakePort({ held: [held(key, key.toUpperCase())], who: RATED_WHO, ...realChecks(pending) });
const otaCmd = (key: string, extra: { name: string; value?: string }[], player = "2") => slash("use", [{ name: "item", value: key }, { name: "player", value: player }, ...extra]);

test("ratings text is read leniently: codes in any case, + optional, spaces and commas, repeats added up", () => {
  const ok = (t: string) => { const r = parseRatings(t); assert.ok(r.ok, `${t}: ${r.ok ? "" : r.error}`); return r.ok ? r.add : {}; };
  assert.deepEqual(ok("AWR+4 MCV+3"), { AWR: 4, MCV: 3 });
  assert.deepEqual(ok("awr 4, mcv 3"), { AWR: 4, MCV: 3 });
  assert.deepEqual(ok("  Awr+4,MCV+3 "), { AWR: 4, MCV: 3 });
  assert.deepEqual(ok("AWR4 mcv3"), { AWR: 4, MCV: 3 });
  assert.deepEqual(ok("AWR+4MCV+3"), { AWR: 4, MCV: 3 });
  assert.deepEqual(ok("awr: 4; mcv = +3 and zcv 1"), { AWR: 4, MCV: 3, ZCV: 1 });
  assert.deepEqual(ok("AWR+2 awr 2 AWR+1"), { AWR: 5 }, "repeats are merged");
  assert.deepEqual(ok("AWR + 4"), { AWR: 4 });
  assert.equal(formatRatings(ok("mcv 3 awr 4")), "MCV+3 AWR+4");
  assert.deepEqual(ok(formatRatings({ AWR: 4, MCV: 3 })), { AWR: 4, MCV: 3 }, "the confirmation's form reads back");
});

test("ratings text: unknown codes list the allowed ones, and anything that isn't a code with points is refused", () => {
  const err = (t: string) => { const r = parseRatings(t); assert.ok(!r.ok, `${t} should be refused`); return r.ok ? "" : r.error; };
  const unknown = err("XYZ+4");
  assert.match(unknown, /XYZ/);
  assert.ok(unknown.includes(ALLOWED_CODES), "the allowed codes are listed");
  for (const code of ["AWR", "ZCV", "PBK"]) assert.ok(ALLOWED_CODES.split(", ").includes(code));
  assert.match(err("SPD+1"), /SPD .*can't be raised with an OTA/);
  assert.match(err("THP+1"), /THP/);
  assert.match(err("constructor+1"), /don't know/, "an object's own property name is not a rating");
  assert.match(err("__proto__ 4"), /don't know|read|Write each/);
  assert.match(err(""), /like `AWR\+4 MCV\+3`/);
  assert.match(err("   "), /like/);
  assert.match(err("AWR"), /like/);
  assert.match(err("AWR+4 MCV"), /MCV/, "a code with no points is not guessed at");
  assert.match(err("AWR-4"), /like `AWR\+4/, "a minus sign is refused");
  assert.match(err("AWR+4 MCV-3"), /read/, "a minus sign next to a good pair is refused too");
  assert.match(err("AWR+0"), /whole number/);
  assert.match(err("AWR+4 hello"), /hello/);
  assert.match(err("+4 AWR +3 MCV"), /read/, "points before the code are refused, not read as AWR+3");
  assert.match(err("AWR+4 ".repeat(60)), /too long/);
});

test("/store use for an OTA without ratings says how, keeps the site as a hint, and asks for no confirmation", async () => {
  const f = otaPort();
  const m = await storeCmd(otaCmd("ota", []), SLUG, f.env);
  assert.match(m.content!, /needs the ratings/);
  assert.match(m.content!, /AWR\+4 MCV\+3/);
  assert.match(m.content!, /Easier on the site: <https:\/\/site\.test\/l\/tst\/store>/);
  assert.equal(buttonIds(m).length, 0);
  assert.equal(f.calls.check.length, 0);
  assert.equal(f.calls.use.length, 0);
  // the roster is asked for with ratings (an OTA needs the current ones)
  assert.deepEqual(f.calls.who[0].slice(2), [{ team: true, ratings: true }]);
  // other items don't ask for ratings
  const other = fakePort({ held: [held("ns", "N->S")] });
  await storeCmd(use([{ name: "item", value: "ns" }, { name: "player", value: "2" }]), SLUG, other.env);
  assert.deepEqual(other.calls.who[0].slice(2), [{ team: true }]);
  // an unreadable text is refused with what was wrong
  assert.match((await storeCmd(otaCmd("ota", [{ name: "ratings", value: "XYZ+4" }]), SLUG, f.env)).content!, /^❌ `ratings:` I don't know the rating "XYZ"/);
  assert.match((await storeCmd(otaCmd("ota", [{ name: "ratings", value: "SPD+1" }]), SLUG, f.env)).content!, /can't be raised with an OTA/);
  assert.equal(f.calls.check.length, 0);
});

test("an OTA on one player: the check runs first, the confirmation shows each rating from and to, Confirm sends the points", async () => {
  const f = otaPort();
  const m = await storeCmd(otaCmd("ota", [{ name: "ratings", value: "awr 4, mcv+3" }]), SLUG, f.env);
  assert.deepEqual(f.calls.check, [[ME, { itemKey: "ota", playerId: 2, add: { AWR: 4, MCV: 3 } }]]);
  assert.match(m.content!, /Use \*\*OTA\*\* on \*\*Sam Sample\*\* \(WR, TST\)\?/);
  assert.match(m.content!, /\*\*Sam Sample\*\*: AWR 60 → 64 \(\+4\), MCV 60 → 63 \(\+3\)/);
  assert.match(m.content!, /Easier on the site: <https:\/\/site\.test\/l\/tst\/store>/);
  assert.equal(m.embeds![0].description, "AWR+4 MCV+3", "the points ride on the confirmation");
  const [ok] = buttonIds(m);
  assert.match(ok.custom_id, new RegExp(`^su\\|${ME}\\|abcdef0123456789abcdef\\d{10}\\|ota\\|2\\|-\\|-$`));
  assert.ok(ok.custom_id.length <= 100);
  assert.equal(f.calls.use.length, 0, "nothing is used before Confirm");
  const r = await storeTap(tap(ok.custom_id, ME, [{ description: "AWR+4 MCV+3" }]), f.env);
  assert.match(r.message!.content!, /✅ Used \*\*OTA\*\* on \*\*Sam Sample\*\* \(WR\)/);
  assert.deepEqual(f.calls.use, [[ME, { itemKey: "ota", requestId: ok.custom_id.split("|")[2], playerId: 2, add: { AWR: 4, MCV: 3 } }]]);
  assert.deepEqual(f.calls.who[f.calls.who.length - 1].slice(2), [{ team: true, ratings: true }], "Confirm reads the roster with ratings");
  assert.match((await storeTap(tap(ok.custom_id, ME, [{ description: "AWR+4 MCV+3" }]), f.env)).reply!, /already sent/);
  assert.equal(f.calls.use.length, 1);
});

test("an OTA shared with a second player: both are checked together, both are shown, Confirm sends both", async () => {
  const f = otaPort();
  const m = await storeCmd(otaCmd("ota", [{ name: "ratings", value: "AWR+4 MCV+1" }, { name: "player2", value: "1" }, { name: "ratings2", value: "zcv 2" }]), SLUG, f.env);
  assert.deepEqual(f.calls.check, [[ME, { itemKey: "ota", playerId: 2, add: { AWR: 4, MCV: 1 }, second: { playerId: 1, add: { ZCV: 2 } } }]]);
  assert.match(m.content!, /on \*\*Sam Sample\*\* \(WR, TST\) and \*\*Alex Example\*\* \(QB, TST\)\?/);
  assert.match(m.content!, /\*\*Sam Sample\*\*: AWR 60 → 64 \(\+4\), MCV 60 → 61 \(\+1\)/);
  assert.match(m.content!, /\*\*Alex Example\*\*: ZCV 70 → 72 \(\+2\)/);
  assert.equal(m.embeds![0].description, "AWR+4 MCV+1\nZCV+2");
  const [ok] = buttonIds(m);
  assert.match(ok.custom_id, new RegExp(`\\|ota\\|2\\|-\\|1$`));
  assert.ok(ok.custom_id.length <= 100);
  const r = await storeTap(tap(ok.custom_id, ME, m.embeds as never), f.env);
  assert.match(r.message!.content!, /✅ Used \*\*OTA\*\* on \*\*Sam Sample\*\* \(WR\) and \*\*Alex Example\*\* \(QB\)/);
  assert.deepEqual(f.calls.use[0][1], { itemKey: "ota", requestId: ok.custom_id.split("|")[2], playerId: 2, add: { AWR: 4, MCV: 1 }, second: { playerId: 1, add: { ZCV: 2 } } });
});

test("an OTA that breaks the rules is refused before Confirm: +4 per rating, 7 points, OL-OTA for linemen only, the season's cap", async () => {
  const f = otaPort();
  const ask = async (key: string, extra: { name: string; value?: string }[], player = "2", port = f) => (await storeCmd(otaCmd(key, extra, player), SLUG, port.env)).content!;
  assert.match(await ask("ota", [{ name: "ratings", value: "AWR+5" }]), /^❌ .*AWR .*\+5 is over the \+4 limit/);
  assert.match(await ask("ota", [{ name: "ratings", value: "AWR+4 MCV+4" }]), /^❌ .*gives 7 points; 8 were added/);
  // the second player's own +4: the planned player's points don't count against it
  assert.match(await ask("ota", [{ name: "ratings", value: "AWR+4" }, { name: "player2", value: "1" }, { name: "ratings2", value: "AWR+5" }]), /^❌ .*\+5 is over the \+4 limit/);
  assert.match(await ask("ota", [{ name: "ratings", value: "AWR+4" }, { name: "player2", value: "1" }, { name: "ratings2", value: "ZCV+4" }]), /^❌ .*gives 7 points; 8 were added/);
  const ol = otaPort("ol_ota");
  assert.match(await ask("ol_ota", [{ name: "ratings", value: "PBK+6" }], "2", ol), /^❌ .*Sam Sample .*only for offensive linemen/);
  assert.match(await ask("ol_ota", [{ name: "ratings", value: "PBK+6" }, { name: "player2", value: "2" }, { name: "ratings2", value: "RBK+2" }], "3", ol), /^❌ .*Sam Sample .*only for offensive linemen/, "both must be linemen");
  assert.equal(buttonIds(await storeCmd(otaCmd("ol_ota", [{ name: "ratings", value: "PBK+6 RBK+2" }, { name: "player2", value: "4" }, { name: "ratings2", value: "RBP+4" }], "3"), SLUG, ol.env)).length, 2, "two linemen: it goes through");
  const xl = otaPort("ota_xl");
  assert.equal(buttonIds(await storeCmd(otaCmd("ota_xl", [{ name: "ratings", value: "AWR+7" }]), SLUG, xl.env)).length, 2, "an XL has no per-rating limit");
  // the season's cap: season 3 is 91; the second player is on 60 (+4 fine), the first on 75 gets +17 only with an XL
  const cap = otaPort("ota_xl", [{ itemKey: "ota", details: { players: [{ id: "2", name: "Sam Sample", position: "WR" }], add: { "2": { AWR: 29 } } } }]);
  assert.match(await ask("ota_xl", [{ name: "ratings", value: "AWR+3" }], "2", cap), /^❌ .*AWR .*60 \+ 29 \+ 3|^❌ .*AWR .*89 \+ 3 = 92 is over season 3's cap of 91/, "a waiting use counts toward the cap");
  assert.equal(buttonIds(await storeCmd(otaCmd("ota_xl", [{ name: "ratings", value: "AWR+2" }]), SLUG, cap.env)).length, 2);
  const waitingSecond = otaPort("ota_xl", [{ itemKey: "ota_xl", details: { players: [{ id: "1", name: "Alex Example", position: "QB" }], add: { "1": { AWR: 20 } } } }]);
  const shared = [{ name: "ratings", value: "AWR+1" }, { name: "player2", value: "1" }];
  assert.match(await ask("ota_xl", [...shared, { name: "ratings2", value: "AWR+2" }], "2", waitingSecond), /^❌ AWR \(Alex Example.*90 \+ 2 = 92 is over season 3's cap of 91/, "a waiting use of the second player counts too");
  assert.equal(buttonIds(await storeCmd(otaCmd("ota_xl", [...shared, { name: "ratings2", value: "AWR+1" }]), SLUG, waitingSecond.env)).length, 2);
  assert.equal(f.calls.use.length, 0);
});

test("the confirmation shows ratings with waiting uses applied (the check's players), not the league data's", async () => {
  const waiting: PendingUse[] = [{ itemKey: "ota", details: { players: [{ id: "2", name: "Sam Sample", position: "WR" }], add: { "2": { AWR: 3 } } } }];
  const f = otaPort("ota", waiting);
  const m = await storeCmd(otaCmd("ota", [{ name: "ratings", value: "AWR+4" }]), SLUG, f.env);
  assert.match(m.content!, /AWR 63 → 67 \(\+4\)/);
});

test("the second player: on your own team, not the first player, and ratings2 and player2 go together", async () => {
  const f = otaPort();
  const run = async (extra: { name: string; value?: string }[]) => (await storeCmd(otaCmd("ota", [{ name: "ratings", value: "AWR+2" }, ...extra]), SLUG, f.env)).content!;
  assert.match(await run([{ name: "player2", value: "99" }, { name: "ratings2", value: "ZCV+1" }]), /second player .* from your own team/);
  assert.match(await run([{ name: "player2", value: "2" }, { name: "ratings2", value: "ZCV+1" }]), /same player/);
  assert.match(await run([{ name: "ratings2", value: "ZCV+1" }]), /goes with `player2:`/);
  assert.match(await run([{ name: "player2", value: "1" }]), /Say what `player2:` gets/);
  assert.match(await run([{ name: "player2", value: "1" }, { name: "ratings2", value: "ZCV+4 SPD+1" }]), /^❌ `ratings2:` SPD/);
  assert.equal(f.calls.check.length, 0, "nothing was checked: the inputs were refused first");
  // ratings on an item that isn't an OTA are refused, not dropped
  const o = fakePort({ held: [held("ns", "N->S")] });
  assert.match((await storeCmd(use([{ name: "item", value: "ns" }, { name: "player", value: "2" }, { name: "ratings", value: "AWR+2" }]), SLUG, o.env)).content!, /doesn't take ratings \(only OTAs do\)/);
  assert.match((await storeCmd(use([{ name: "item", value: "ns" }, { name: "player", value: "2" }, { name: "player2", value: "3" }]), SLUG, o.env)).content!, /doesn't take ratings/);
  assert.equal(o.calls.check.length, 0);
});

test("Confirm reads the points from the embed again and the shared path re-validates them: a changed embed is refused, never trusted", async () => {
  const f = otaPort();
  const m = await storeCmd(otaCmd("ota", [{ name: "ratings", value: "AWR+4" }, { name: "player2", value: "1" }, { name: "ratings2", value: "ZCV+2" }]), SLUG, f.env);
  const id = buttonIds(m)[0].custom_id;
  const fresh = (n: number) => id.replace(/\|[0-9a-f]{32}\|/, `|abcdef0123456789abcdef${String(900 + n).padStart(10, "0")}|`);
  // an embed edited to break the +4 limit: the shared use path's own check says no (and it was called: it has the last word)
  const over = await storeTap(tap(fresh(1), ME, [{ description: "AWR+6\nZCV+2" }]), f.env);
  assert.match(over.message!.content!, /^❌ .*\+6 is over the \+4 limit/);
  assert.equal(f.calls.use.length, 1);
  // more points on the second player than the OTA has
  const total = await storeTap(tap(fresh(2), ME, [{ description: "AWR+4\nZCV+4" }]), f.env);
  assert.match(total.message!.content!, /^❌ .*8 were added/);
  // an embed that isn't ratings, or has the wrong number of lines: nothing is called
  for (const [n, d] of [[3, "hello"], [4, "AWR+4"], [5, "AWR+4\nZCV+2\nMCV+1"], [6, undefined], [7, "AWR+4\n"], [8, "SPD+4\nZCV+2"]] as [number, string | undefined][]) {
    const before: number = f.calls.use.length;
    const r = await storeTap(tap(fresh(n), ME, d == null ? [] : [{ description: d }]), f.env);
    assert.match(r.message!.content!, /couldn't read the rating points/, String(d));
    assert.equal(f.calls.use.length, before, `nothing is used for ${JSON.stringify(d)}`);
  }
  // a player id swapped in the button is looked up on the team again (the server says no)
  const forged = await storeTap(tap(fresh(9).replace("|ota|2|-|1", "|ota|2|-|999"), ME, [{ description: "AWR+4\nZCV+2" }]), f.env);
  assert.match(forged.message!.content!, /^❌ .*isn't on your team/);
  // a valid embed still works, and only the tapper's own buttons do anything
  assert.match((await storeTap(tap(fresh(10), ME, [{ description: "AWR+4\nZCV+2" }]), f.env)).message!.content!, /✅ Used/);
  const before = f.calls.use.length;
  assert.match((await storeTap(tap(fresh(11), OTHER, [{ description: "AWR+4\nZCV+2" }]), f.env)).reply!, /aren't yours/);
  assert.equal(f.calls.use.length, before);
  // shapes: an OTA button with 6 parts, or another item's with 7, is not valid
  assert.match((await storeTap(tap(`su|${ME}|abcdef0123456789abcdef9100000001|ota|2|-`, ME, [{ description: "AWR+4" }]), f.env)).message!.content!, /isn't valid any more/);
  assert.match((await storeTap(tap(`su|${ME}|abcdef0123456789abcdef9100000002|ns|2|-|-`), f.env)).message!.content!, /isn't valid any more/);
  assert.match((await storeTap(tap(`su|${ME}|abcdef0123456789abcdef9100000003|ota|2|thp|-`, ME, [{ description: "AWR+4" }]), f.env)).message!.content!, /isn't valid any more/);
});

test("autocomplete: player2 lists your own team without the first player; an OL-OTA's lists linemen only", async () => {
  const f = otaPort();
  const second = (item: string, first: string, q = "") => storeAutocomplete(slash("use", [{ name: "item", value: item }, { name: "player", value: first }, { name: "player2", value: q, focused: true }]), SLUG, f.env, "server");
  assert.deepEqual((await second("ota", "2")).map((c) => c.value), ["1", "3", "4"]);
  assert.deepEqual((await second("ol_ota", "3")).map((c) => c.value), ["4"], "linemen only, and not the first player");
  assert.deepEqual((await second("ota", "2", "ray")).map((c) => c.value), ["4"]);
});

test("the /store use command has the ratings options, descriptions fit 100 characters, and /help fits 1,024", () => {
  const store = COMMANDS.find((c) => c.name === "store") as unknown as { options: { name: string; description: string; options?: { name: string; description: string; required?: boolean; autocomplete?: boolean; max_length?: number }[] }[] };
  const sub = store.options.find((o) => o.name === "use")!;
  assert.ok(sub.description.length <= 100, `${sub.description.length}`);
  const by = (n: string) => sub.options!.find((o) => o.name === n)!;
  assert.deepEqual(sub.options!.map((o) => o.name), ["item", "player", "choice", "note", "ratings", "player2", "ratings2"]);
  assert.equal(by("ratings").required, false);
  assert.equal(by("player2").autocomplete, true);
  assert.equal(by("player2").required, false);
  assert.equal(by("ratings2").required, false);
  for (const o of sub.options!) assert.ok(o.description.length <= 100 && o.description.length >= 1, `${o.name}: ${o.description.length}`);
  for (const o of ["ratings", "ratings2"]) assert.ok(by(o).max_length! >= 60 && by(o).max_length! <= 200);
  assert.ok(TIPS.store.length <= 1024, `${TIPS.store.length}`);
  assert.match(TIPS.store, /`ratings`/);
  assert.match(TIPS.store, /`player2`/);
  assert.doesNotMatch(TIPS.store, /OTAs are done on the site/);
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
  const longestOta = `su|${"9".repeat(20)}|${id}|ol_ota_xl|${"9".repeat(7)}|-|${"9".repeat(7)}`;
  assert.ok(longestOta.length <= 100, String(longestOta.length));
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
  const again = await placeStoreChannels(GUILD, f.chans, { audit, trackerId: r.trackerId, purchasesId: r.purchasesId, completedId: r.completedId, infoId: r.infoId, adopted: r.adoptedIds }, f.deps);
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

// ---------- /store refund (Nick, 2026-12-16) ----------

const OTA_REFUND = { key: "ota", label: "OTA", count: 2, price: 14_000 };

test("/store refund shows the item, what comes back and Confirm and Cancel; nothing moves until Confirm", async () => {
  const f = fakePort({ refundables: { ok: true, items: [OTA_REFUND] } });
  const m = await storeCmd(slash("refund", [{ name: "item", value: "ota" }]), SLUG, f.env);
  assert.match(m.content!, /Refund \*\*OTA\*\* for \*\*14,000 Tickets\*\*\?/);
  assert.match(m.content!, /You can refund 2 of these, one at a time/);
  const [ok, cancel] = buttonIds(m);
  assert.equal(ok.label, "Confirm");
  assert.match(ok.custom_id, new RegExp(`^sr\\|${ME}\\|abcdef0123456789abcdef\\d{10}\\|ota\\|14000$`));
  assert.equal(cancel.custom_id, `sx|${ME}`);
  assert.ok(ok.custom_id.length <= 100);
  assert.equal(m.flags, 64);
  assert.equal(f.calls.refund.length, 0);
  assert.notEqual(buttonIds(await storeCmd(slash("refund", [{ name: "item", value: "ota" }]), SLUG, f.env))[0].custom_id, ok.custom_id, "each run is its own request");
});

test("/store refund: nothing refundable, refunds not switched on, an admin block or a made-up item get no buttons", async () => {
  const none = fakePort({ refundables: { ok: true, items: [OTA_REFUND] } });
  const a = await storeCmd(slash("refund", [{ name: "item", value: "steroid" }]), SLUG, none.env);
  assert.match(a.content!, /can't refund \*\*Steroid\*\*/);
  assert.match(a.content!, /UnbelievaBoat's own store: ask an admin/);
  assert.equal(buttonIds(a).length, 0);
  const off = fakePort({ refundables: { ok: false, error: "Refunds aren't switched on yet. An admin has to finish setting them up." } });
  const b = await storeCmd(slash("refund", [{ name: "item", value: "ota" }]), SLUG, off.env);
  assert.match(b.content!, /Refunds aren't switched on yet/);
  assert.equal(buttonIds(b).length, 0);
  assert.match((await storeCmd(slash("refund", [{ name: "item", value: "not-an-item" }]), SLUG, none.env)).content!, /Pick an item from the list/);
  const unlinked = fakePort({ who: { ok: false, state: "nolink", error: "Link your Discord to your CFM Manager account first: run /connect." } });
  assert.match((await storeCmd(slash("refund", [{ name: "item", value: "ota" }]), SLUG, unlinked.env)).content!, /run \/connect/);
  assert.equal(unlinked.calls.refundables, 0);
  for (const f of [none, off, unlinked]) assert.equal(f.calls.refund.length, 0);
});

test("Confirm on a refund runs the shared refund once per request id and says what came back", async () => {
  const f = fakePort();
  const id = `sr|${ME}|abcdef0123456789abcdef7700000001|ota|15000`;
  const first = await storeTap(tap(id), f.env);
  assert.match(first.message!.content!, /✅ Refunded \*\*OTA\*\*: \*\*15,000 Tickets\*\* back\. You have 25,000 Tickets\./);
  assert.deepEqual(first.message!.components, []);
  assert.deepEqual(f.calls.refund, [[ME, "ota", "abcdef0123456789abcdef7700000001", 15_000]]);
  const second = await storeTap(tap(id), f.env);
  assert.match(second.reply!, /already sent/);
  assert.equal(second.message, undefined);
  assert.equal(f.calls.refund.length, 1, "the second tap of a double click never reaches the refund");
});

test("another member's refund button does nothing; a forged one is refused", async () => {
  const f = fakePort();
  const r = await storeTap(tap(`sr|${ME}|abcdef0123456789abcdef3100000001|ota|15000`, OTHER), f.env);
  assert.match(r.reply!, /aren't yours/);
  for (const bad of [`sr|${ME}|short|ota`, `sr|${ME}|abcdef0123456789abcdef3100000002|nope|15000`, `sr|${ME}|abcdef0123456789abcdef3100000003|ota|15000|extra`, `sr|${ME}|abcdef0123456789abcdef3100000004`, `sr|${ME}|abcdef0123456789abcdef3100000005|ota`, `sr|${ME}|abcdef0123456789abcdef3100000006|ota|0`, `sr|${ME}|abcdef0123456789abcdef3100000007|ota|-5`, `sr|${ME}|abcdef0123456789abcdef3100000008|ota|1e3`]) {
    assert.match((await storeTap(tap(bad), f.env)).message!.content!, /isn't valid any more/);
  }
  assert.equal(f.calls.refund.length, 0);
});

test("a refund that needs an admin, is refused or is busy says so; busy can be tapped again", async () => {
  const needs = fakePort({ refund: { status: 502, body: { ok: false, code: "unconfirmed", needsAdmin: true, error: "Your item was taken but UnbelievaBoat didn't confirm the Tickets were given back. This needs an admin: don't try again, and give them this request id: abc." } } });
  const a = await storeTap(tap(`sr|${ME}|abcdef0123456789abcdef3200000001|ota|15000`), needs.env);
  assert.match(a.message!.content!, /^❌ Your item was taken/);
  assert.match(a.message!.content!, /needs an admin/);
  const busy = fakePort({ refund: { status: 409, body: { ok: false, code: "busy", error: "Another purchase or use of yours is still going through." } } });
  const id = `sr|${ME}|abcdef0123456789abcdef3200000002|ota|15000`;
  assert.match((await storeTap(tap(id), busy.env)).reply!, /still going through/);
  assert.match((await storeTap(tap(id), busy.env)).reply!, /still going through/, "nothing was written: tapping Confirm again is fine");
  assert.equal(busy.calls.refund.length, 2);
  const dup = fakePort({ refund: { status: 409, body: { ok: false, code: "duplicate", error: "x" } } });
  assert.match((await storeTap(tap(`sr|${ME}|abcdef0123456789abcdef3200000003|ota|15000`), dup.env)).reply!, /already sent/);
  const no = fakePort({ refund: { status: 409, body: { ok: false, code: "not_refundable", error: "You can't refund OTA. You don't hold one." } } });
  assert.match((await storeTap(tap(`sr|${ME}|abcdef0123456789abcdef3200000004|ota|15000`), no.env)).message!.content!, /❌ You can't refund OTA/);
});

test("/store refund's item box lists what can be refunded, filtered by what is typed, and only in the league's server", async () => {
  const f = fakePort({ refundables: { ok: true, items: [OTA_REFUND, { key: "steroid", label: "Steroid", count: 1, price: 40_000 }] } });
  const all = await storeAutocomplete(slash("refund", [{ name: "item", value: "", focused: true }]), SLUG, f.env, "server");
  assert.deepEqual(all.map((c) => c.value), ["ota", "steroid"]);
  assert.equal(all[0].name, "OTA · 14,000 Tickets back · 2 refundable");
  assert.equal(all[1].name, "Steroid · 40,000 Tickets back");
  assert.deepEqual((await storeAutocomplete(slash("refund", [{ name: "item", value: "ster", focused: true }]), SLUG, f.env, "server")).map((c) => c.value), ["steroid"]);
  assert.equal(f.calls.refundables, 1, "kept for a few seconds between keystrokes");
  assert.deepEqual(await storeAutocomplete(slash("refund", [{ name: "item", value: "", focused: true }]), SLUG, f.env, "user"), []);
  const off = fakePort({ refundables: { ok: false, error: "Refunds aren't switched on yet." } });
  assert.deepEqual(await storeAutocomplete(slash("refund", [{ name: "item", value: "", focused: true }]), SLUG, off.env, "server"), []);
});

test("/store refund is registered with an item box, a short description, and the help mentions it", () => {
  const store = COMMANDS.find((c) => c.name === "store") as unknown as { description: string; options: { name: string; description: string; options?: { name: string; description: string; required?: boolean; autocomplete?: boolean }[] }[] };
  const refund = store.options.find((o) => o.name === "refund")!;
  assert.ok(refund);
  assert.ok(refund.description.length < 100, refund.description);
  assert.deepEqual(refund.options!.map((o) => [o.name, o.required, o.autocomplete]), [["item", true, true]]);
  assert.ok(refund.options![0].description.length < 100);
  assert.ok(store.description.length < 100);
  assert.match(TIPS.store, /\/store refund/);
  assert.ok(TIPS.store.length <= 1024, `${TIPS.store.length}`);
});

// ---------- phase 5: the admins' queue channel and #store-completed ----------

const { findQueueChannel, queueLine } = tracker;
const QUEUE_SERVER: Chan[] = [
  ...SERVER,
  { id: "40", name: "Staff", type: 4, position: 6 },
  { id: "41", name: "admin-store-purchases", type: 0, parent_id: "40", position: 7 },
];

test("the admins' queue channel: found by its saved id first, then by name (either spelling) anywhere in the server, else not found", () => {
  const text = QUEUE_SERVER.filter((c) => c.type === 0);
  assert.equal(findQueueChannel(text)?.id, "41", "by name, in a category the bot never touches");
  assert.equal(findQueueChannel(text, "41")?.id, "41");
  // the misspelling Nick made is accepted too
  const typo = [...SERVER.filter((c) => c.type === 0), { id: "42", name: "admin-store-puchases", type: 0, position: 9 }];
  assert.equal(findQueueChannel(typo)?.id, "42");
  // a saved id wins over a name; and while the saved channel still exists it is the one used
  const both = [...text, { id: "43", name: "admin-store-puchases", type: 0 as number, position: 1 }];
  assert.equal(findQueueChannel(both, "43")?.id, "43");
  assert.equal(findQueueChannel(both)?.id, "43", "the first by position when there are two");
  // a saved id whose channel is gone falls back to the name
  assert.equal(findQueueChannel(text, "999")?.id, "41");
  // not found: nothing is made up
  assert.equal(findQueueChannel(SERVER.filter((c) => c.type === 0)), undefined);
  assert.equal(findQueueChannel(SERVER.filter((c) => c.type === 0), "999"), undefined);
  // similar names are not it
  assert.equal(findQueueChannel([{ id: "50", name: "store-purchases", type: 0 }, { id: "51", name: "admin-store", type: 0 }]), undefined);
});

test("the Store category set-up never moves, locks or changes the admins' queue channel, wherever it is", async () => {
  const f = fakeDiscord([...QUEUE_SERVER, { id: "20", name: "Store", type: 4 }, { id: "44", name: "admin-store-puchases", type: 0, parent_id: "20", position: 3 }]);
  const audit = f.chans.find((c) => c.id === "11")!;
  const r = await placeStoreChannels(GUILD, f.chans, { audit, queueId: "41" }, f.deps);
  assert.ok(r.ok);
  const touched = f.calls.filter((c) => c.method !== "GET" && (c.path === "/channels/41" || c.path === "/channels/44"));
  assert.deepEqual(touched, [], "no call changed either queue channel");
  const positions = f.calls.filter((c) => c.method === "PATCH" && /\/guilds\/\d+\/channels$/.test(c.path)).flatMap((c) => c.body as unknown as { id: string }[]);
  assert.ok(!positions.some((p) => p.id === "41" || p.id === "44"), "never given a position");
  assert.ok(!r.adoptedIds.includes("41") && !r.adoptedIds.includes("44"), "it isn't one of the store channels: not recorded as adopted here");
});

test("#store-completed is made in the Store category, public read-only like #store-purchases", async () => {
  const f = fakeDiscord([...SERVER, { id: "20", name: "Store", type: 4 }]);
  const r = await placeStoreChannels(GUILD, f.chans, { audit: f.chans.find((c) => c.id === "11")! }, f.deps);
  assert.ok(r.ok);
  const made = f.calls.find((c) => c.method === "POST" && c.body?.name === "store-completed")!;
  assert.ok(made, "it was made");
  assert.equal(made.body!.parent_id, "20");
  assert.deepEqual(made.body!.permission_overwrites, publicReadOnly(await f.deps.lock(), GUILD), "the same overwrites as #store-purchases");
  assert.equal(r.completedId, f.chans.find((c) => c.name === "store-completed")!.id);
  assert.notEqual(r.completedId, r.purchasesId);
  // a second run finds it by its saved id and makes nothing new
  const again = await placeStoreChannels(GUILD, f.chans, { audit: f.chans.find((c) => c.id === "11")!, trackerId: r.trackerId, purchasesId: r.purchasesId, completedId: r.completedId, infoId: r.infoId, adopted: r.adoptedIds }, f.deps);
  assert.ok(again.ok);
  assert.equal(again.completedId, r.completedId);
  assert.equal(f.chans.filter((c) => c.name === "store-completed").length, 1);
  // and even without the saved id the one in the Store category is found by name, not made again
  const byName = await placeStoreChannels(GUILD, f.chans, { audit: f.chans.find((c) => c.id === "11")! }, f.deps);
  assert.ok(byName.ok);
  assert.equal(byName.completedId, r.completedId);
  assert.equal(f.chans.filter((c) => c.name === "store-completed").length, 1);
});

test("#store-completed: an existing one in the Store category is adopted with its permissions left alone; one elsewhere is not ours", async () => {
  const inCat = fakeDiscord([...SERVER, { id: "20", name: "Store", type: 4 }, { id: "60", name: "store-completed", type: 0, parent_id: "20" }]);
  const r = await placeStoreChannels(GUILD, inCat.chans, { audit: inCat.chans.find((c) => c.id === "11")! }, inCat.deps);
  assert.ok(r.ok);
  assert.equal(r.completedId, "60");
  assert.ok(!inCat.calls.some((c) => c.path === "/channels/60" && c.body && "permission_overwrites" in c.body), "its permissions were not touched");
  assert.ok(r.adoptedIds.includes("60"), "remembered as adopted so later runs leave it alone");
  // elsewhere in the server (not in the Store category): never adopted, a new one is made
  const elsewhere = fakeDiscord([...SERVER, { id: "20", name: "Store", type: 4 }, { id: "61", name: "store-completed", type: 0, parent_id: "10" }, { id: "62", name: "store-completed", type: 0 }]);
  const e = await placeStoreChannels(GUILD, elsewhere.chans, { audit: elsewhere.chans.find((c) => c.id === "11")! }, elsewhere.deps);
  assert.ok(e.ok);
  assert.ok(!["61", "62"].includes(e.completedId), "a new one was made");
  assert.ok(!elsewhere.calls.some((c) => c.path === "/channels/61" || c.path === "/channels/62"), "the others were not touched");
  assert.ok(!e.adoptedIds.includes("61") && !e.adoptedIds.includes("62"), "not recorded as adopted");
  // a saved id is ours wherever it is
  const saved = fakeDiscord([...SERVER, { id: "20", name: "Store", type: 4 }, { id: "61", name: "store-completed", type: 0, parent_id: "10" }]);
  const s = await placeStoreChannels(GUILD, saved.chans, { audit: saved.chans.find((c) => c.id === "11")!, completedId: "61" }, saved.deps);
  assert.ok(s.ok);
  assert.equal(s.completedId, "61");
});

test("a refused #store-completed stops the set-up and says what it needed", async () => {
  const f = fakeDiscord([...SERVER, { id: "20", name: "Store", type: 4 }]);
  const dc = (async (method: string, path: string, body?: unknown) => (method === "POST" && (body as { name?: string })?.name === "store-completed"
    ? { ok: false, status: 403, data: { message: "Missing Permissions" } } : (f.deps.dc as (m: string, p: string, b?: unknown) => Promise<unknown>)(method, path, body))) as never;
  const r = await placeStoreChannels(GUILD, f.chans, { audit: f.chans.find((c) => c.id === "11")! }, { ...f.deps, dc });
  assert.ok(!r.ok);
  assert.match(r.message, /store-completed/);
  assert.match(r.message, /Manage Channels/);
});

test("/storetracker says where the admins' queue is, or that it couldn't find it (naming it) and that uses still work", () => {
  const found = queueLine(findQueueChannel([{ id: "41", name: "admin-store-puchases", type: 0 }]));
  assert.match(found, /<#41>/);
  assert.match(found, /left its permissions and place as they are/);
  const none = queueLine(findQueueChannel([{ id: "15", name: "general", type: 0 }]));
  assert.match(none, /couldn't find/);
  assert.match(none, /#admin-store-purchases/);
  assert.match(none, /Uses still work/);
});

// ---------- /store buy with a quantity ----------

const steroids = (quantity: number) => slash("buy", [{ name: "item", value: "steroid" }, { name: "quantity", value: quantity as unknown as string }]);
const row = (over: Record<string, unknown> = {}) => [{ key: "steroid", label: "Steroid", group: "x", price: 10_000, most: 5, ...over }];

test("/store buy has an optional whole-number quantity of 1 or more, with no maximum", () => {
  const store = (COMMANDS as unknown as { name: string; options: { name: string; options?: Record<string, unknown>[] }[] }[]).find((c) => c.name === "store")!;
  const o = store.options.find((x) => x.name === "buy")!.options!.find((x) => x.name === "quantity")!;
  assert.deepEqual([o.type, o.required, o.min_value, o.max_value], [4, false, 1, undefined]);
});

test("/store buy quantity 3: the total on the confirmation, the quantity on the button, one buy on Confirm", async () => {
  const f = fakePort({ snap: { balance: 200_000 }, buy: { status: 200, body: { ok: true, item: "Steroid", price: 120_000, qty: 3, balance: 80_000 } } });
  const m = await storeCmd(steroids(3), SLUG, f.env);
  assert.equal(m.content, "Buy **3 x Steroid** for **120,000 Tickets**?\nYou have 200,000 Tickets; 80,000 Tickets would be left.");
  const id = buttonIds(m)[0].custom_id;
  assert.match(id, new RegExp(`^sb\\|${ME}\\|abcdef0123456789abcdef\\d{10}\\|steroid\\|40000\\|3$`));
  assert.ok(id.length <= 100);
  const done = await storeTap(tap(id), f.env);
  assert.equal(done.message!.content, "✅ Bought **3 x Steroid** for **120,000 Tickets**. You have 80,000 Tickets left.");
  assert.deepEqual(f.calls.buy, [[ME, "steroid", id.split("|")[2], 40_000, 3]]);
  // a double click
  assert.match((await storeTap(tap(id), f.env)).reply!, /already sent/);
  assert.equal(f.calls.buy.length, 1);
});

test("/store buy quantity 1 keeps the button, the words and the call it always had", async () => {
  const f = fakePort();
  const m = await storeCmd(steroids(1), SLUG, f.env);
  assert.equal(m.content, "Buy **Steroid** for **40,000 Tickets**?\nYou have 50,000 Tickets; 10,000 Tickets would be left.");
  const id = buttonIds(m)[0].custom_id;
  assert.equal(id.split("|").length, 5);
  assert.equal((await storeTap(tap(id), f.env)).message!.content, "✅ Bought **Steroid** for **40,000 Tickets**. You have 10,000 Tickets left.");
  assert.equal(f.calls.buy[0].length, 4);
});

test("/store buy quantity: too many gets no buttons and says how many fit", async () => {
  const say = async (qty: number, snap: Partial<DiscordSnapshot>) => {
    const f = fakePort({ snap });
    const m = await storeCmd(steroids(qty), SLUG, f.env);
    assert.equal(buttonIds(m).length, 0);
    return m.content;
  };
  assert.equal(await say(3, { balance: 90_000 }), "3 x Steroid cost 120,000 Tickets and you have 90,000: you can buy 2. Nothing was bought.");
  const limit = "You can buy 2 more this season (the steroid limit is 2 per season).";
  assert.equal(await say(4, { balance: 500_000, catalog: row({ price: 40_000, most: 2, mostWhy: limit }) }), `${limit} Nothing was bought.`);
  // the Tickets leave fewer than the limit does
  assert.equal(await say(4, { balance: 40_000, catalog: row({ price: 40_000, most: 1 }) }), "4 x Steroid cost 160,000 Tickets and you have 40,000: you can buy 1. Nothing was bought.");
  assert.equal(await say(1001, {}), "The most in one purchase is 1,000.");
  assert.equal(await say(0, {}), "The quantity has to be 1 or more.");
  assert.equal(await say(1.5, {}), "The quantity has to be 1 or more.");
});

test("/store buy quantity: a button with a made-up quantity is refused; a refusal from the server is shown", async () => {
  const f = fakePort();
  for (const bad of ["|0", "|x", "|10000", "|3|3"]) {
    assert.match((await storeTap(tap(`sb|${ME}|abcdef0123456789abcdef9900000001|steroid|40000${bad}`), f.env)).message!.content!, /isn't valid/, bad);
  }
  assert.equal(f.calls.buy.length, 0);
  const no = fakePort({ buy: { status: 409, body: { ok: false, code: "limit", error: "You can buy 2 more this season (the steroid limit is 2 per season). Nothing was bought." } } });
  const r = await storeTap(tap(`sb|${ME}|abcdef0123456789abcdef9900000002|steroid|40000|3`), no.env);
  assert.equal(r.message!.content, "❌ You can buy 2 more this season (the steroid limit is 2 per season). Nothing was bought.");
});

test("#store-purchases gets one line for several, and a failed post never throws", async () => {
  const n = { ...notice, itemKey: "ota", qty: 3, price: 45_000 };
  const sent = fakeAnnounce();
  assert.equal(await announcePurchase(n, sent.deps), true);
  assert.equal(sent.posts.length, 1);
  assert.equal(sent.posts[0].body.content, "🛒 <@100000000000000001> bought 3 x **OTA** for 45,000 Tickets.\n-# 7 rating points, up to +4 each");
  for (const over of [{ post: async () => ({ ok: false, status: 403 }) }, { post: async () => ({ ok: false, status: 404 }) }, { post: () => new Promise<never>(() => undefined), timeoutMs: 20 }] as Partial<AnnounceDeps>[]) {
    const f = fakeAnnounce(over);
    assert.equal(await announcePurchase(n, f.deps), false);
    assert.equal(f.logs.length, 1);
  }
});

test("the live port hands /store buy's quantity to the site's buy", () => {
  assert.match(readFileSync("src/lib/discord/storeCommands.ts", "utf8"), /buy: async \(who, key, rid, price, quantity\) => \(await import\("@\/lib\/store\/site"\)\)\.discordBuy\(who, key, rid, price, quantity\),/);
});
