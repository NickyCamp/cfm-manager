// Wheel redemptions, the edges: a closed wheel, lost log lines, failed reads, what "no caps" still refuses, and doubled or busted rewards on
// every surface. The world is wheelWorld.ts. No network, no database; every id and name is made up.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { HeldGrants } from "../src/components/league/redemptions/HeldGrants";
import { cancelAsk, WheelAdmin } from "../src/components/league/redemptions/WheelAdmin";
import { WheelRedemptions } from "../src/components/league/redemptions/WheelRedemptions";
import { redeemCmd, redeemTap, type RedeemEnv } from "../src/lib/discord/redeemCommands";
import { wheelCmd, type WheelCmdDeps } from "../src/lib/discord/wheelCommands";
import { getLeagueData } from "../src/lib/league/load";
import { applyRefund, requestRefund, type RefundDeps } from "../src/lib/refunds/actions";
import { refundDb } from "../src/lib/refunds/db";
import { grantLines } from "../src/lib/refunds/inventory";
import { loadCalcRedeemed } from "../src/lib/redemptions/calcLoad";
import { redemptionCron } from "../src/lib/redemptions/cron";
import { loadAllMemberUses, type MemberUse } from "../src/lib/refunds/db";
import { loadEvents, loadEventsUses, loadRedemptions, loadWheelRows, redemptionDb } from "../src/lib/redemptions/db";
import { redeemPort } from "../src/lib/redemptions/discordPort";
import type { HeldGrant } from "../src/lib/redemptions/holdings";
import { DEFAULT_REDEMPTION_CATALOG } from "../src/lib/redemptions/inventory";
import { seasonNow } from "../src/lib/redemptions/seasonNow";
import type { UseData } from "../src/lib/redemptions/site";
import { unlockItem } from "../src/lib/redemptions/unlock";
import { assignReward, cleanRewards, cleanWheelHeader, createWheel, flipReward, updateWheel } from "../src/lib/redemptions/wheelActions";
import { loadWaitingWheels } from "../src/lib/redemptions/wheelDb";
import { adminWheel } from "../src/lib/redemptions/wheelSite";
import { DEFAULT_CATALOG } from "../src/lib/store/catalogDoc/defaults";
import { siteDb } from "../src/lib/store/siteDb";
import {
  ADMIN, BIG, CFG, fakeClient, interaction, item, LEAGUE, ME, OTA, player, roster, SMALL, STEROID, uuid, WHEEL, wheelRow, world, YOU,
} from "./wheelWorld";

(globalThis as { React?: unknown }).React = React;

type World = ReturnType<typeof world>;
const WEEK10 = { year: 2027, stage: 1, week: 10 };
const rid = (n: number) => `abcdef0123456789${String(n).padStart(4, "0")}`;
const passWeek = async (w: World, week = 10) => { w.state.season = { year: 2027, stage: 1, week }; await w.cron(); };
const usedOk = async (w: World, over = {}) => { const r = await w.use(over); assert.ok(r.ok, r.ok ? "" : r.error); return r.messageId; };
const starts = ["2026-12-01T00:00:00.000Z"];

/** What console.error is given while `work` runs. */
async function logged(t: TestContext, work: () => Promise<unknown>): Promise<string[]> {
  const lines: string[] = [];
  const spy = t.mock.method(console, "error", (...a: unknown[]) => { lines.push(a.map(String).join(" ")); });
  try { await work(); } finally { spy.mock.restore(); }
  return lines;
}

// ---------- a closed wheel ----------

const wheelPage = async (w: World, season = w.state.season, asking: string | null = null) => {
  const events = await loadEvents(LEAGUE, {}, w.client);
  const picks = await loadRedemptions(LEAGUE, undefined, w.client);
  const wheels = events.filter((e) => e.kind === "wheel").map((e) => adminWheel(e, picks.filter((p) => p.eventId === e.id), [], new Map(), w.now(), season));
  return renderToStaticMarkup(React.createElement(AppRouterContext.Provider, { value: { refresh() {}, replace() {} } as never },
    React.createElement(WheelAdmin, { slug: "x", wheels, items: [], asking })));
};
const buttons = (html: string) => [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((m) => m[1]);

test("the Wheels page offers no Post or Back to draft on a passed wheel, and says to make a new one", async () => {
  const live = world();
  assert.deepEqual(buttons(await wheelPage(live)), ["New wheel", "Edit", "Back to draft"]);
  assert.deepEqual(buttons(await wheelPage(live, WEEK10)), ["New wheel", "Edit"]);
  const draft = world({ posted: false });
  assert.deepEqual(buttons(await wheelPage(draft)), ["New wheel", "Edit", "Post", "Delete"]);
  draft.event().use_by_season = 2027; // posted once, then pulled back
  assert.deepEqual(buttons(await wheelPage(draft)), ["New wheel", "Edit", "Post", "Delete"]);
  const html = await wheelPage(draft, WEEK10);
  assert.deepEqual(buttons(html), ["New wheel", "Edit", "Delete"]);
  assert.match(html, /has passed\. A passed wheel stays closed: make a new one\./);
});

test("the admin panel's Wheels section offers no Post on a passed draft", () => {
  const html = (closed: boolean) => renderToStaticMarkup(React.createElement(AppRouterContext.Provider, { value: { refresh() {} } as never },
    React.createElement(WheelRedemptions, { slug: "x", wheels: [{ id: WHEEL, title: "Spin", live: false, week: 10, closed, given: 0, deletable: true }] })));
  assert.deepEqual(buttons(html(false)), ["Delete", "Post"]);
  assert.deepEqual(buttons(html(true)), ["Delete"]);
  assert.match(html(true), />Closed</);
});

test("cancelling a reward on a closed wheel says the items are lost for good", async () => {
  const w = world();
  await w.assign();
  const id = String(w.active()!.id);
  const open = await wheelPage(w, w.state.season, id), shut = await wheelPage(w, WEEK10, id);
  assert.match(open, /They lose its items\. You can then give them another with \/wheelassign\./);
  assert.match(shut, /This wheel is closed, so they can&#x27;t get another reward from it: the items are lost for good\./);
  assert.doesNotMatch(shut, /give them another/);
  assert.match(cancelAsk("A", "Jackpot", true), /^Cancel A's Jackpot\? This wheel is closed/);
  // the cancel itself stays allowed
  await passWeek(w);
  assert.equal((await w.cancel()).ok, true);
});

const unlockDb = (w: World) => { const db = redemptionDb(LEAGUE, w.client); return { redemption: db.redemption, event: db.event, usesOf: db.usesOf, addUnlock: db.addUnlock! }; };
const unlock = (w: World, season: boolean) => unlockItem(unlockDb(w), w.now(), { redemptionId: String(w.active()!.id), optionItemId: STEROID, by: ADMIN }, season ? w.season : undefined);

test("an item of a passed wheel can be unlocked before the cron has stamped it, on the inventory too", async () => {
  const w = world();
  await w.assign();
  const lines = async (season: typeof WEEK10 | null) => grantLines((await redemptionDb(LEAGUE, w.client).event(WHEEL))!, (await redemptionDb(LEAGUE, w.client).redemption(String(w.active()!.id)))!,
    await loadAllMemberUses(LEAGUE, ME, "redemption_uses", w.client), true, w.now(), true, season)!.items[0];
  const early = await unlock(w, true);
  assert.ok(!early.ok && /hasn't expired/.test(early.error), "before the week passes there's nothing to unlock");
  w.state.season = WEEK10;
  const before = await lines(WEEK10);
  assert.deepEqual([before.expired, before.canUnlock, before.useBy], [true, true, null]);
  assert.deepEqual([(await lines(null)).expired, (await lines(null)).canUnlock], [false, false], "without the synced season the stamp alone decides");
  const r = await unlock(w, true);
  assert.ok(r.ok, r.ok ? "" : r.error);
  assert.deepEqual([(await lines(WEEK10)).unlocked, (await lines(WEEK10)).expired], [true, false]);
  await usedOk(w);
});

test("a real unlock on a doubled reward: four uses and no more; a busted reward has nothing to unlock", async () => {
  const w = world();
  await w.assign();
  await w.double();
  await w.assign(YOU);
  await w.bust(YOU);
  await passWeek(w);
  assert.ok(w.event().use_by);
  const expired = await w.use();
  assert.ok(!expired.ok && expired.code === "expired");
  const r = await unlock(w, true);
  assert.ok(r.ok && r.left === 4, JSON.stringify(r));
  for (let n = 0; n < 4; n++) await usedOk(w);
  const fifth = await w.use();
  assert.ok(!fifth.ok && /used all/.test(fifth.error));
  const busted = await unlockItem(unlockDb(w), w.now(), { redemptionId: String(w.active(YOU)!.id), optionItemId: STEROID, by: ADMIN }, w.season);
  assert.ok(!busted.ok && busted.code === "not_held", JSON.stringify(busted));
  assert.equal((w.tables.redemption_unlocks ?? []).length, 1);
});

// ---------- a real refund on a doubled reward ----------

/** A refund of one use is asked (by the member, or by an admin once the use-by has passed) and an admin applies it. */
async function refund(w: World, messageId: string, n: number) {
  Object.assign(w.tables.redemption_uses.find((u) => u.message_id === messageId)!, { status: "applied", applied_at: w.now().toISOString(), applied_by: ADMIN });
  const deps: RefundDeps = {
    db: refundDb(LEAGUE, w.client), store: { ...siteDb(LEAGUE, w.client), ...w.locks }, ub: null, catalog: DEFAULT_CATALOG, now: w.now,
  };
  const asked = await requestRefund(deps, {
    kind: "grant", useMessageId: messageId, requestId: uuid(700 + n), by: w.event().use_by ? ADMIN : ME,
    asker: w.event().use_by ? { discordId: ADMIN, admin: true, team: null } : { discordId: ME, admin: false, team: new Set(["1"]) }, useBy: w.event().use_by as string | null,
  });
  assert.ok(asked.ok, asked.ok ? "" : asked.error);
  const applied = await applyRefund(deps, { requestId: uuid(700 + n), by: ADMIN });
  assert.ok(applied.ok, applied.ok ? "" : applied.error);
}

test("a refunded use of a doubled reward comes back once: four used, one refunded, one more, then no more", async () => {
  for (const stamped of [false, true]) {
    const w = world();
    await w.assign();
    await w.double();
    const ids: string[] = [];
    for (let n = 0; n < 4; n++) ids.push(await usedOk(w));
    if (stamped) {
      w.clock.at = new Date("2026-12-11T12:00:00.000Z");
      await passWeek(w);
      assert.ok(w.event().use_by);
      w.clock.at = new Date("2026-12-12T12:00:00.000Z");
    }
    await refund(w, ids[0], stamped ? 2 : 1);
    await usedOk(w);
    const after = await w.use();
    assert.ok(!after.ok && (stamped ? after.code === "expired" || /used all/.test(after.error) : /used all/.test(after.error)), `${stamped}: ${after.ok ? "a sixth use went through" : after.error}`);
    assert.equal(w.tables.redemption_uses.filter((u) => u.status !== "refunded").length, 4);
  }
});

// ---------- the season read ----------

/** Storage that serves this league's data file (or fails as told), with the in-memory copy the pages use. */
async function storage(t: TestContext, slug: string, work: (s: { week: number; down: false | "throw" | "missing" }) => Promise<void>) {
  const state = { week: 3, down: false as false | "throw" | "missing" };
  const realFetch = globalThis.fetch, before = { ...process.env };
  process.env = { ...before, NEXT_PUBLIC_SUPABASE_URL: "http://storage.test" };
  delete process.env.LOCAL_LEAGUE_DATA;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (state.down === "throw") throw new Error("storage is down");
    if (state.down === "missing" || !String(input).includes(`/league-data/${slug}/data.json.gz`)) return new Response("", { status: 404 });
    const body = JSON.stringify({ season: { year: 2027, stage: 1, week: state.week }, teams: [], players: [], lines: [], games: [], teamGames: [], weeks: [] });
    return new Response(init?.method === "HEAD" ? null : body, { status: 200, headers: { "last-modified": `week ${state.week}`, "content-length": String(body.length) } });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = realFetch; process.env = before; });
  await logged(t, () => work(state));
}

test("the season for a wheel: read from storage now; unreadable or missing gives nothing and leaves the good copy alone", async (t) => {
  await storage(t, "season-read", async (s) => {
    assert.deepEqual(await seasonNow("season-read"), { year: 2027, stage: 1, week: 3 });
    s.week = 4;
    assert.equal((await seasonNow("season-read"))!.week, 4, "not the copy kept for the minute");
    for (const down of ["throw", "missing"] as const) {
      s.down = down;
      assert.equal(await seasonNow("season-read"), null, down);
      assert.equal((await getLeagueData("season-read"))?.season.week, 4, `${down}: the pages still have the league`);
    }
  });
});

test("the cron's wheel step reads the season the same way", async (t) => {
  const w = world();
  w.tables.leagues[0].slug = "season-cron";
  await storage(t, "season-cron", async (s) => {
    const run = () => redemptionCron({}, { ...w.cronDeps, season: undefined });
    s.week = 9;
    await seasonNow("season-cron");
    s.down = "throw";
    await run();
    assert.equal(w.event().use_by, null);
    assert.ok(w.logs.some((l) => /season-cron's league data couldn't be read/.test(l)), w.logs.join("\n"));
    assert.equal((await getLeagueData("season-cron"))?.season.week, 9);
    s.down = false;
    s.week = 10;
    await run();
    assert.ok(w.event().use_by);
  });
});

test("/redeem's Confirm on a wheel whose week has passed since, not stamped yet, is refused and nothing is written", async () => {
  const w = world();
  await w.assign(ME, { reward: SMALL });
  let week = 3, n = 0;
  const port = redeemPort({
    client: w.client,
    member: async () => ({ ok: true, leagueId: LEAGUE, userId: "u", discordId: ME }),
    team: async () => ({ team: { id: 1, abbr: "AAA", name: "A" }, players: [...roster().values()] }),
    db: () => w.rdb, useDb: () => w.useDb,
    seasonStarts: async () => [], catalog: async () => DEFAULT_REDEMPTION_CATALOG,
    leagueData: async () => ({ players: [], pulledAt: "2026-12-10T00:00:00.000Z", season: { year: 2027, stage: 1, week } }),
    now: w.now, picked: () => {}, used: () => {},
  });
  const env: RedeemEnv = { port, newId: () => rid(++n), slugFor: async () => "test", now: w.now, base: "https://example.test" };
  const options = [{ name: "item", value: OTA }, { name: "player", value: "1" }, { name: "ratings", value: "AWR+1" }];
  const asked = await redeemCmd({ guild_id: CFG.guildId, member: { user: { id: ME } }, data: { name: "redeem", options: [{ type: 1, name: "use", options }] } } as never, "test", env);
  const confirm = (asked.components as { components: { custom_id: string }[] }[])[0].components[0].custom_id;
  assert.match(confirm, /^rdu\|/, asked.content);
  week = 10;
  const said = await redeemTap({ guild_id: CFG.guildId, member: { user: { id: ME } }, data: { custom_id: confirm }, message: { embeds: asked.embeds } } as never, env);
  assert.match(JSON.stringify(said), /expired/);
  assert.equal(w.tables.redemption_uses.length, 0);
});

// ---------- lost log lines ----------

const gave = (w: World) => w.logLines().filter((l) => / gave /.test(l));
const flips = (w: World) => w.logLines().filter((l) => /was doubled|was wiped/.test(l));

test("a log line Discord refused is posted by running the command again, once", async () => {
  const w = world();
  w.discord.fail("POST", CFG.logChannelId, 403);
  const first = await w.assign();
  assert.match(first, /a post didn't go out.*Run the same command again to post what's missing; \/redemptionupdate redraws the tracker\./);
  w.discord.heal();
  const again = await w.assign();
  assert.equal(again, "They already have Jackpot from Spin Night. Cancel it on the site to give another.");
  assert.deepEqual(gave(w).length, 1);
  await w.assign();
  assert.equal(gave(w).length, 1, "not posted twice");

  w.discord.fail("POST", CFG.logChannelId, 403);
  assert.match(await w.double(), /Doubled[\s\S]*a post didn't go out/);
  assert.equal(flips(w).length, 0);
  w.discord.heal();
  await w.bust();
  assert.equal(flips(w).length, 0, "the other side of the coin is no retry");
  assert.equal(await w.double(), "Jackpot was already doubled. There's one coin flip, so it's final.");
  assert.equal(flips(w).length, 1);
  assert.ok(w.active()!.flip_log_message_id);
  await w.double();
  await w.bust();
  assert.equal(flips(w).length, 1, "neither the same flip again nor the other side posts another");
});

test("a reward or a flip saved though the answer was lost: the retry posts its log line, with who did it", async () => {
  const w = world();
  const lost = (over: Partial<WheelCmdDeps["db"] extends (l: string) => Promise<infer D> ? D : never>) => ({ ...w.cmdDeps, db: async () => ({ ...w.db, ...over }) });
  const gone = <A extends unknown[], R>(work: (...a: A) => Promise<R>) => async (...a: A): Promise<R> => { await work(...a); throw new Error("no answer"); };
  const league = { id: LEAGUE, slug: "test" };
  const other = "100000000000000077";
  const by = (i: ReturnType<typeof interaction>, id: string) => ({ ...i, member: { user: { id }, roles: [] } });
  const assign = interaction("wheelassign", { user: ME, reward: BIG });
  assert.match(await wheelCmd(league, assign, lost({ assign: gone(w.db.assign) })), /Something went wrong/);
  assert.equal(gave(w).length, 0);
  assert.match(await wheelCmd(league, by(assign, other), w.cmdDeps), /already have Jackpot/);
  assert.deepEqual(gave(w), [`🎡 <@${ADMIN}> gave <@${ME}> **Jackpot** (roll 1-10) from **Spin Night**.`]);
  const double = interaction("wheeldouble", { user: ME });
  assert.match(await wheelCmd(league, double, lost({ flip: gone(w.db.flip) })), /Something went wrong/);
  assert.equal(flips(w).length, 0);
  assert.match(await wheelCmd(league, by(double, other), w.cmdDeps), /already doubled/);
  assert.deepEqual(flips(w), [`🪙 <@${ME}>'s **Jackpot** from **Spin Night** was doubled (recorded by <@${ADMIN}>).`]);
});

// ---------- one log line, however the posting went ----------

const minutes = (w: World, n: number) => { w.clock.at = new Date(w.clock.at.getTime() + n * 60_000); };
const logged403 = (w: World) => w.discord.fail("POST", CFG.logChannelId, 403);
const unsaved = (table: string, op: string) => (table === "redemptions" && op === "update" ? { code: "57014", message: "timeout" } : null);

test("a line that was delivered though Discord never said so is taken, not posted again", async () => {
  const w = world();
  w.discord.fail("POST", CFG.logChannelId, "arrives");
  assert.match(await w.assign(), /Gave[\s\S]*a post didn't go out/);
  w.discord.heal();
  minutes(w, 30);
  await w.assign();
  assert.equal(gave(w).length, 1);
  assert.ok(w.active()!.log_message_id);

  w.discord.fail("POST", CFG.logChannelId, "arrives");
  assert.match(await w.double(), /Doubled[\s\S]*a post didn't go out/);
  w.discord.heal();
  await w.double();
  assert.equal(flips(w).length, 1);
  assert.ok(w.active()!.flip_log_message_id);
});

test("a flip line that went out but wasn't saved is taken by the rerun", async () => {
  const w = world();
  await w.assign();
  // the flip itself is saved; the save of its line's id, the next write, is not
  w.fault.now = (table, op) => (w.active()!.flip ? unsaved(table, op) : null);
  assert.match(await w.double(), /Doubled[\s\S]*a post didn't go out/);
  w.fault.now = null;
  await w.double();
  assert.equal(flips(w).length, 1);
  assert.ok(w.active()!.flip_log_message_id);
});

for (const [name, first, lines] of [
  ["a reward", (w: World) => w.assign(), gave],
  ["a coin flip", (w: World) => w.double(), flips],
] as const) {
  test(`${name}: run again while the first run is still posting its line, it is posted once`, async () => {
    const w = world();
    if (name === "a coin flip") await w.assign();
    let open!: () => void, reached!: () => void;
    const held = new Promise<void>((r) => { open = r; }), at = new Promise<void>((r) => { reached = r; });
    const dc = w.posts.dc;
    let gated = false;
    w.posts.dc = async (method, path, body, files) => {
      if (!gated && method === "POST" && path === `/channels/${CFG.logChannelId}/messages`) { gated = true; reached(); await held; }
      return dc(method, path, body, files);
    };
    const one = first(w);
    await at;
    const two = first(w);
    await new Promise((r) => setTimeout(r, 50));
    open();
    assert.match(await one, /Gave|Doubled/);
    assert.match(await two, /already/);
    assert.equal(lines(w).length, 1);
  });
}

test("the same line of a cancelled reward isn't taken for the new one's", async () => {
  const w = world();
  await w.assign();
  await w.double();
  assert.equal((await w.cancel()).ok, true);
  await w.assign();
  await w.double();
  assert.equal(gave(w).length, 2);
  assert.equal(flips(w).length, 2);

  // nor is one that was never saved, once it is older than the new reward
  const lost = world();
  lost.fault.now = unsaved;
  await lost.assign();
  lost.fault.now = null;
  minutes(lost, 5);
  assert.equal((await lost.cancel()).ok, true);
  await lost.assign();
  assert.equal(gave(lost).length, 2);
});

test("the same words typed by someone else aren't the bot's line, and nothing is posted unchecked", async () => {
  const w = world();
  logged403(w);
  await w.assign();
  w.discord.heal();
  w.discord.say(CFG.logChannelId, `🎡 <@${ADMIN}> gave <@${ME}> **Jackpot** (roll 1-10) from **Spin Night**.`, YOU);
  await w.assign();
  assert.equal(gave(w).length, 2, "theirs and the bot's");

  // the channel or the bot's own id can't be read: no telling whether it is there, so it waits for the next run
  for (const [channel, how] of [[CFG.logChannelId, 500], ["", 500]] as const) {
    const u = world();
    u.discord.fail("POST", CFG.logChannelId, "arrives");
    await u.assign();
    u.discord.heal();
    u.discord.fail("GET", channel, how);
    assert.match(await u.assign(), /a post didn't go out/);
    assert.equal(gave(u).length, 1);
  }
  // a bot that may not read the channel still posts its lines
  const blind = world();
  blind.discord.fail("GET", CFG.logChannelId, 403);
  assert.doesNotMatch(await blind.assign(), /didn't go out/);
  assert.equal(gave(blind).length, 1);
});

// ---------- running the command again after the wheel closed ----------

for (const [name, close] of [
  ["the cron has stamped it", async (w: World) => { w.state.season = WEEK10; await w.cron(); }],
  ["the week has passed, not stamped", async (w: World) => { w.state.season = WEEK10; }],
  ["the season can't be read", async (w: World) => { w.state.data = "none"; }],
] as const) {
  test(`a missed log line is posted by the same command after ${name}`, async () => {
    const w = world();
    logged403(w);
    await w.assign();
    w.discord.heal();
    await close(w);
    assert.equal(await w.assign(), "They already have Jackpot from Spin Night.");
    assert.equal(gave(w).length, 1);
    // someone with no reward is still refused
    assert.match(await w.assign(YOU), /Nothing was given/);

    const f = world();
    await f.assign();
    logged403(f);
    await f.double();
    f.discord.heal();
    await close(f);
    assert.equal(await f.double(), "Jackpot was already doubled. There's one coin flip, so it's final.");
    assert.equal(flips(f).length, 1);
    assert.match(await f.bust(), /Nothing was changed/, "the other side is no rerun");
    assert.equal(flips(f).length, 1);
  });
}

test("a reward cancelled while a rerun waited for the member's lock: a closed wheel gives and flips nothing", async () => {
  const w = world();
  await w.assign();
  w.state.season = WEEK10;
  const given = await assignReward({ ...w.db, lock: async (id, request) => { await w.cancel(); return w.db.lock(id, request); } }, w.now(),
    { eventId: WHEEL, discordId: ME, optionId: BIG, by: ADMIN, requestId: rid(1), season: w.season });
  assert.equal(given.ok === false && given.code, "expired");
  assert.equal(w.picks().filter((p) => p.status === "active").length, 0);

  const f = world();
  await f.assign();
  await f.double();
  f.state.season = WEEK10;
  const flipped = await flipReward({ ...f.db, lock: async (id, request) => { f.active()!.flip = null; return f.db.lock(id, request); } }, f.now(),
    { eventId: WHEEL, discordId: ME, flip: "doubled", by: ADMIN, requestId: rid(2), season: f.season });
  assert.equal(flipped.ok === false && flipped.code, "expired");
  assert.equal(f.active()!.flip, null);
});

test("unlock on a wheel that isn't stamped, with the season unread: it says so instead of \"hasn't expired\"", async () => {
  const w = world();
  await w.assign();
  w.state.data = "none";
  const r = await unlock(w, true);
  assert.equal(r.ok === false && r.code, "unavailable");
  assert.match(r.ok ? "" : r.error, /Couldn't read the league data[\s\S]*Try again/);
  w.state.data = "ok";
  const read = await unlock(w, true);
  assert.match(read.ok ? "" : read.error, /hasn't expired/);
});

test("a failed link check and a tracker that can't be read back are logged, and so is a cron with no wheel columns, once", async (t) => {
  const w = world();
  const linked = await logged(t, () => wheelCmd({ id: LEAGUE, slug: "test" }, interaction("wheelassign", { user: ME, reward: BIG }), { ...w.cmdDeps, linked: async () => { throw new Error("link read failed"); } }));
  assert.ok(linked.some((l) => l.includes(`couldn't check whether ${ME} is linked: link read failed`)), linked.join("\n"));

  const lone = world();
  lone.discord.fail("*", CFG.trackerChannelId, "throw");
  await lone.assign();
  assert.ok(lone.logs.some((l) => /couldn't look in the tracker channel.*Discord didn't answer/.test(l)), lone.logs.join("\n"));

  const bare = world();
  const client = fakeClient(bare.tables, { now: (table) => (table === "redemption_events" ? { code: "42703", message: "column use_by_week does not exist" } : null) }, bare.now);
  const lines = await logged(t, async () => { assert.deepEqual(await loadWaitingWheels(client), []); assert.deepEqual(await loadWaitingWheels(client), []); });
  assert.deepEqual(lines, ["redemptions: no wheels to check until migration 0037 is run: column use_by_week does not exist"]);
});

// ---------- "no caps" still keeps the rest ----------

test("a wheel OTA-XL still stops at 99, at the item's points, at its positions and at two players, and writes nothing", async () => {
  const reward = { id: SMALL, position: 2, label: "Consolation", roll_min: 11, roll_max: 20, redemption_option_items: [item(OTA, 1, "ota_xl", "OTA-XL", 1), item(uuid(105), 2, "ol_ota_xl", "OL-OTA-XL", 1)] };
  const w = world({ events: [wheelRow({ published_at: "2026-12-02T00:00:00.000Z", use_by_season: 2027, redemption_options: [reward] })] });
  await w.assign(ME, { reward: SMALL });
  const team = new Map([...roster(), [3, player(3, "WR")]]);
  const refused = async (players: unknown[], why: RegExp, optionItemId = OTA) => {
    const r = await w.use({ optionItemId, choice: undefined, players: players as never, roster: team, starts });
    assert.ok(!r.ok && why.test(r.error), `${why}: ${r.ok ? "went through" : r.error}`);
    assert.equal(w.tables.redemption_uses.length, 0);
  };
  await refused([{ id: 1, add: { CAT: 2 } }], /98 \+ 2 = 100 is over the highest rating there is \(99\)/);
  await refused([{ id: 1, add: { AWR: 8 } }], /OTA-XL gives 7 points; 8 were added/);
  await refused([{ id: 1, add: { AWR: 4 } }], /plays WR: OL-OTA-XL is only for offensive linemen/, uuid(105));
  await refused([{ id: 1, add: { AWR: 1 } }, { id: 2, add: { AWR: 1 } }, { id: 3, add: { AWR: 1 } }], /split across at most 2 players \(this one has 3\)/);
});

// ---------- saving and reading back ----------

test("a made wheel reads back with its rolls, items and amounts; identical rewards re-save over a given one and keep their ids", async () => {
  const w = world({ events: [] });
  const options = [{ label: "Jackpot", rollMin: 1, rollMax: 5, items: [{ grantKey: "steroid", qty: 3 }] }, { label: "Small", rollMin: 6, items: [{ grantKey: "ota_xl", qty: 1 }] }];
  const made = await createWheel(w.db, { title: "Spin", useByWeek: 7, options }, ADMIN);
  assert.ok(made.ok);
  const read = async () => (await loadEvents(LEAGUE, {}, w.client))[0];
  const shape = async () => (await read()).options.map((o) => [o.label, o.roll!.min, o.roll!.max, o.items.map((i) => `${i.grantKey}x${i.qty}`).join()]);
  assert.deepEqual(await shape(), [["Jackpot", 1, 5, "steroidx3"], ["Small", 6, 6, "ota_xlx1"]]);
  const changed = [{ ...options[0], rollMax: 4, items: [{ grantKey: "steroid", qty: 2 }] }, { ...options[1], rollMin: 5, rollMax: 9 }];
  assert.ok((await updateWheel(w.db, made.id, { title: "Spin", useByWeek: 7, options: changed }, ADMIN, w.season)).ok);
  assert.deepEqual(await shape(), [["Jackpot", 1, 4, "steroidx2"], ["Small", 5, 9, "ota_xlx1"]]);
  Object.assign(w.tables.redemption_events[0], { published_at: "2026-12-02T00:00:00.000Z", use_by_season: 2027 });
  const ids = async () => (await read()).options.map((o) => [o.id, o.items.map((i) => i.id)]);
  const before = await ids();
  const given = await assignReward(w.db, w.now(), { eventId: made.id, discordId: ME, roll: 2, by: ADMIN, requestId: uuid(950), season: w.season });
  assert.ok(given.ok, given.ok ? "" : given.error);
  const again = await updateWheel(w.db, made.id, { title: "Spin", useByWeek: 7, options: changed }, ADMIN, w.season);
  assert.ok(again.ok, again.ok ? "" : again.error);
  assert.deepEqual(await ids(), before);
});

// ---------- doubled and busted, on every surface ----------

const redeemEnv = (w: World) => ({
  port: {
    who: async () => ({ ok: true, who: { leagueId: LEAGUE, discordId: ME, userId: "u" } }),
    data: async () => ({ events: await loadEvents(LEAGUE, { publishedOnly: true }, w.client), picks: await loadRedemptions(LEAGUE, ME, w.client), uses: [] }),
    team: async () => ({ team: { id: 1, abbr: "AAA", name: "A" }, players: [...roster().values()] }),
    catalog: async () => DEFAULT_REDEMPTION_CATALOG,
    waiting: async () => [],
    useContext: async () => ({ pending: [], applied: [], uses: [], starts }),
  },
  slugFor: async () => "test", now: w.now, base: "https://example.test", newId: () => rid(1),
}) as unknown as RedeemEnv;
const redeem = async (w: World, sub: string, options: unknown[] = []) =>
  JSON.stringify(await redeemCmd({ guild_id: CFG.guildId, member: { user: { id: ME } }, data: { name: "redeem", options: [{ type: 1, name: sub, options }] } } as never, "test", redeemEnv(w)));
const useOptions = [{ name: "item", value: OTA }, { name: "player", value: "1" }, { name: "ratings", value: "AWR+1" }];
const calc = async (w: World) => {
  const r = await loadCalcRedeemed(LEAGUE, ME, { playerId: 1, starts: [], now: w.now() }, w.client as never);
  assert.ok(r.ok, r.ok ? "" : r.error);
  return r.items.map((i) => [i.label, i.left]);
};
const lines = async (w: World) => {
  const event = (await redemptionDb(LEAGUE, w.client).event(WHEEL))!;
  const uses: MemberUse[] = await loadAllMemberUses(LEAGUE, ME, "redemption_uses", w.client);
  const l = grantLines(event, (await redemptionDb(LEAGUE, w.client).redemption(String(w.active()!.id)))!, uses, false, w.now())!;
  return [l.option, l.items.map((i) => [i.granted, i.left])];
};

/** A wheel whose Jackpot is two OTA-XLs (the calculator lists points and dev items only). */
const otaWorld = () => world({ events: [wheelRow({
  published_at: "2026-12-02T00:00:00.000Z", use_by_season: 2027,
  redemption_options: [{ id: BIG, position: 1, label: "Jackpot", roll_min: 1, roll_max: 10, redemption_option_items: [item(OTA, 1, "ota_xl", "OTA-XL", 2)] }],
})] });

test("a doubled reward counts twice on the calculator, the inventory, /redeem mine and /redeem use; a busted one nowhere", async () => {
  const w = otaWorld();
  await w.assign();
  await w.double();
  assert.deepEqual(await calc(w), [["OTA-XL", 4]]);
  assert.deepEqual(await lines(w), ["Jackpot (doubled)", [[4, 4]]]);
  assert.match(await redeem(w, "mine"), /OTA-XL[^"\\]*4 left/);
  const preview = await redeem(w, "use", useOptions);
  assert.match(preview, /Use \*\*OTA-XL\*\*[\s\S]*3 of 4 would be left/);
  assert.doesNotMatch(preview, /❌/);

  const bust = otaWorld();
  await bust.assign();
  await bust.bust();
  assert.deepEqual(await calc(bust), []);
  assert.deepEqual(await lines(bust), ["Jackpot (wiped by the coin flip)", [[0, 0]]]);
  assert.match(await redeem(bust, "use", useOptions), /wiped/);
});

test("the Redeem page: a wheel line stays usable with the limit spent, a Special one says so, a busted one says it was wiped", () => {
  const catalog = { ...DEFAULT_REDEMPTION_CATALOG, limits: [{ id: "steroid", label: "Steroid", keys: ["steroid"], scope: "season" as const, counts: "uses" as const, limit: 1 }] };
  const use = {
    team: { abbr: "AAA", name: "A" }, roster: [], pending: [], applied: [], catalog, starts, now: "2026-12-10T12:00:00.000Z",
    uses: [{ discordUserId: ME, itemKey: "steroid", rawName: "Steroid", qty: 1, carried: false, usedAt: "2026-12-05T00:00:00.000Z" }],
  } as unknown as UseData;
  const held: HeldGrant = { optionItemId: STEROID, grantKey: "steroid", label: "Steroid", special: null, granted: 2, used: 0, left: 2, useBy: null, expired: false };
  const page = (h: HeldGrant, wheelWeek?: number) => renderToStaticMarkup(React.createElement(AppRouterContext.Provider, { value: { refresh() {} } as never },
    React.createElement(HeldGrants, { slug: "x", viewer: "u", eventId: WHEEL, held: [h], use, ...(wheelWeek ? { wheelWeek } : {}) })));
  assert.deepEqual(buttons(page(held, 10)), ["Use"]);
  assert.deepEqual(buttons(page(held)), ["Limit reached"]);
  const busted = page({ ...held, granted: 0, left: 0, busted: true }, 10);
  assert.deepEqual(buttons(busted), []);
  assert.match(busted, /Wiped by the coin flip/);
});

// ---------- long lists and edges ----------

test("more than a thousand wheels, rewards and uses are all read", async () => {
  const many = (n: number, make: (k: number) => Record<string, unknown>) => Array.from({ length: n }, (_, k) => make(k));
  const tables = {
    redemption_events: many(1001, (k) => wheelRow({ id: uuid(2000 + k), published_at: "2026-12-02T00:00:00.000Z", use_by_season: 2027 })),
    redemptions: many(1001, (k) => ({ league_id: LEAGUE, id: uuid(4000 + k), event_id: uuid(2000), status: "active" })),
    redemption_uses: many(1001, (k) => ({ league_id: LEAGUE, message_id: `m${k}`, event_id: uuid(2000), redemption_id: uuid(4000), option_item_id: STEROID, qty: 1, status: "pending", used_at: "2026-12-03T00:00:00.000Z" })),
  };
  const capped = fakeClient(tables, { now: null }, () => new Date()); // 1,000 rows to a read, as the database
  assert.equal((await loadWaitingWheels(capped)).length, 1001);
  const rows = (await loadWheelRows(LEAGUE, capped))!;
  assert.equal(rows.length, 1001);
  assert.equal(rows.find((r) => r.id === uuid(2000))!.given, 1001);
  assert.equal((await loadEventsUses(LEAGUE, [uuid(2000)], capped)).get(uuid(2000))!.length, 1001);
});

test("the edges of a week, a roll and a title", () => {
  const head = (title: unknown, useByWeek: unknown) => cleanWheelHeader({ title, useByWeek }).ok;
  assert.deepEqual([head("Spin", 0), head("Spin", 1), head("Spin", 18), head("Spin", 19), head("", 5), head("   ", 5)], [false, true, true, false, false, false]);
  const roll = (rollMin: number, rollMax?: number) => cleanRewards([{ label: "A", rollMin, rollMax, items: [{ grantKey: "steroid", qty: 1 }] }]).ok;
  assert.deepEqual([roll(0), roll(-1), roll(10_000), roll(10_001), roll(1, 10_001)], [true, false, true, false, false]);
});
