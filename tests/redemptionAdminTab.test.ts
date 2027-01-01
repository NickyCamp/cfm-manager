// The admin panel's Redemptions tab and the commissioner's redemption pages: what each line offers, what the queue link counts, and who may
// see an event. Fakes only (tests/fixtures/discordWorld.ts).
import { test, afterEach, type TestContext } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { SearchParamsContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { discordWorld, smallLeague, type Row } from "./fixtures/discordWorld";
import { standInSupabaseUser } from "../src/lib/supabase/server";
import { getLeagueData } from "../src/lib/league/load";
import { loadAdminEvent, loadAdminEventForm, loadAdminRedemptions, redemptionSummary, siteRedemptionAdmin, type AdminEvent, type RedemptionSummary } from "../src/lib/redemptions/site";
import { siteRefunds } from "../src/lib/refunds/site";
import { NO_CLOSE } from "../src/lib/redemptions/actions";
import { loadInventory } from "../src/lib/refunds/inventory";
import { fakeClient } from "./wheelWorld";
import { dropQuery, EventStatus } from "../src/components/league/redemptions/EventStatus";
import { EventEditor } from "../src/components/league/redemptions/EventEditor";
import { AdminPanel, type AdminData } from "../src/components/league/AdminPanel";
import { loadAdminWheels, type SummaryWheel } from "../src/lib/redemptions/wheelSite";

(globalThis as { React?: unknown }).React = React;
afterEach(() => standInSupabaseUser(null));

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const DRAFT = uuid(1), CANCELLED_DRAFT = uuid(2), LIVE = uuid(3), OTHER_LEAGUE = uuid(4);

function world(data?: ReturnType<typeof smallLeague>) {
  const w = discordWorld(data ? { data } : {});
  const event = (id: string, title: string, published: boolean, league = w.id): Row => ({
    league_id: league, id, title, opens_at: "2020-01-01T00:00:00.000Z", closes_at: "2099-01-01T00:00:00.000Z", use_by: null,
    published_at: published ? "2020-01-01T00:00:00.000Z" : null,
    redemption_options: [{ id: uuid(100), position: 0, label: "Option A", redemption_option_items: [{ id: uuid(200), position: 0, grant_key: "ota_xl", label: "OTA-XL", qty: 2, special: null }] }],
  });
  const pick = (n: number, eventId: string, status: string): Row => ({ league_id: w.id, id: uuid(300 + n), event_id: eventId, discord_user_id: `d${n}`, option_id: uuid(100), status, redeemed_at: "2020-01-02T00:00:00.000Z" });
  const grantUse = (n: number, over: Row = {}): Row => ({ league_id: w.id, message_id: `u${n}`, source: "site", status: "pending", needs_review: false, ...over });
  w.db.tables.redemption_events = [event(DRAFT, "Fresh draft", false), event(CANCELLED_DRAFT, "Old draft", false), event(LIVE, "Live one", true), event(OTHER_LEAGUE, "Elsewhere", true, "another")];
  w.db.tables.redemptions = [pick(1, CANCELLED_DRAFT, "cancelled"), pick(2, LIVE, "active"), pick(3, LIVE, "cancelled")];
  w.db.tables.redemption_uses = [grantUse(1), grantUse(2), grantUse(3, { status: "applied" }), grantUse(4, { needs_review: true }), grantUse(5, { league_id: "another" }), grantUse(6, { source: "discord" })];
  return w;
}

test("tab summary: picks, what can be deleted, and the uses waiting", async () => {
  const w = world();
  const s = await redemptionSummary(w.id);
  assert.ok(!("error" in s));
  assert.equal(s.waiting, 2);
  const by = new Map(s.events.map((e) => [e.title, e]));
  assert.deepEqual([...by.keys()].sort(), ["Fresh draft", "Live one", "Old draft"]);
  assert.deepEqual([by.get("Fresh draft")!.live, by.get("Fresh draft")!.deletable], [false, true]);
  assert.equal(by.get("Old draft")!.deletable, false); // a cancelled pick still counts
  assert.deepEqual([by.get("Live one")!.live, by.get("Live one")!.picked, by.get("Live one")!.phase], [true, 1, "open"]);
});

test("tab summary: a count that fails keeps the events; events that can't be read say so and never throw", async () => {
  const w = world();
  w.db.hooks.fail = (op) => (op.table === "redemption_uses" ? { message: "count failed" } : null);
  const s = await redemptionSummary(w.id);
  assert.ok(!("error" in s));
  assert.equal(s.waiting, null);
  assert.equal(s.events.length, 3);
  w.db.hooks.fail = (op) => (op.table === "redemption_events" ? { message: "read failed" } : null);
  const bad = await redemptionSummary(w.id);
  assert.ok("error" in bad);
  assert.match(bad.error, /Couldn't read the database \(the events\)/);
});

const render = (redemptions: RedemptionSummary, wheels: SummaryWheel[] | null | "error" = []) => {
  const data: AdminData = {
    slug: "x", tickets: false, field: "cash", caps: { perBet: null, perUserWeek: null }, eco: { cut: 0, floor: 0.03, cashoutFee: 0 }, owed: [], week: [], finals: [],
    discord: { linked: false, markets: false, games: false, gameWeeks: [] }, seasonTitle: "2027", awards: [], awardsOpen: false, prize: null, redemptions, wheels, rules: null,
  };
  return renderToStaticMarkup(
    React.createElement(AppRouterContext.Provider, { value: { refresh() {} } as never },
      React.createElement(SearchParamsContext.Provider, { value: new URLSearchParams("tab=redemptions") },
        React.createElement(AdminPanel, { data }))));
};

test("Redemptions tab: a draft has its buttons (Delete only when nobody picked), a live event is a link to its page", () => {
  const base = { phase: "open" as const, picked: 0 };
  const html = render({
    waiting: 2,
    events: [
      { ...base, id: DRAFT, title: "Fresh draft", live: false, deletable: true },
      { ...base, id: CANCELLED_DRAFT, title: "Old draft", live: false, deletable: false },
      { ...base, id: LIVE, title: "Live one", live: true, picked: 3, deletable: false },
    ],
  });
  assert.match(html, /Special redemptions/);
  assert.match(html, /href="\/l\/x\/admin\/redemptions">Redemption queue · 2 to apply</);
  assert.match(html, /href="\/l\/x\/admin\/redemptions\/new">New redemption</);
  assert.ok(html.includes(`href="/l/x/admin/redemptions/${DRAFT}?edit"`));
  assert.equal(html.match(/>Delete</g)?.length, 1);
  assert.equal(html.match(/>Post</g)?.length, 2);
  assert.ok(html.includes(`class="rd-line rd-open" href="/l/x/admin/redemptions/${LIVE}"`));
  assert.match(html, /3 redeemed/);
  assert.doesNotMatch(html, /Holiday/i);
});

test("Redemptions tab: events that can't be read still leave the queue link, and an unknown count isn't shown as a number", () => {
  const html = render({ error: "Couldn't read the redemption events just now." });
  assert.match(html, /Couldn&#x27;t read the redemption events just now\./);
  assert.match(html, />Redemption queue</);
  assert.doesNotMatch(html, /New redemption|No events yet/);
});

/** Signs in `userId` for the pages (the league's data cached first; local mode off, so the league row comes from the database). */
async function signIn(t: TestContext, w: ReturnType<typeof discordWorld>, userId: string | null) {
  await getLeagueData(w.slug);
  w.row().owner_id = "owner";
  const before = { ...process.env };
  process.env = { ...before, NEXT_PUBLIC_SUPABASE_URL: "http://stand-in.invalid", NEXT_PUBLIC_SUPABASE_ANON_KEY: "stand-in", SUPABASE_SERVICE_ROLE_KEY: "stand-in" };
  delete process.env.LOCAL_LEAGUE_DATA;
  standInSupabaseUser({ from: w.db.client.from, auth: { getUser: async () => ({ data: { user: userId ? { id: userId } : null } }) } });
  t.after(() => { process.env = before; });
}

test("event page: the commissioner sees one event with its picks; another league's or a deleted one is missing", async (t: TestContext) => {
  const w = world();
  await signIn(t, w, "owner");
  const page = await loadAdminEvent(w.slug, LIVE);
  assert.ok(page.state === "ready");
  assert.equal(page.row.event.title, "Live one");
  assert.equal(page.row.locked, true);
  assert.deepEqual(page.row.picks.map((p) => [p.member, p.option, p.status]), [["d2", "Option A", "active"], ["d3", "Option A", "cancelled"]]);
  assert.equal((await loadAdminEvent(w.slug, OTHER_LEAGUE)).state, "missing");
  assert.equal((await loadAdminEvent(w.slug, uuid(99))).state, "missing");
});

test("redemption pages: nothing for someone who isn't the commissioner", async (t: TestContext) => {
  const w = world();
  await signIn(t, w, "member");
  assert.deepEqual(await loadAdminEvent(w.slug, DRAFT), { state: "forbidden" });
  assert.deepEqual(await loadAdminRedemptions(w.slug), { state: "forbidden" });
  assert.deepEqual(await loadAdminEventForm(w.slug), { state: "forbidden" });
});

test("new event page: the commissioner gets the items an option can grant", async (t: TestContext) => {
  const w = world();
  await signIn(t, w, "owner");
  const page = await loadAdminEventForm(w.slug);
  assert.ok(page.state === "ready");
  assert.ok(page.items.length > 0);
});

test("redemption pages: signed out is asked to sign in", async (t: TestContext) => {
  const w = world();
  await signIn(t, w, null);
  assert.deepEqual(await loadAdminEvent(w.slug, DRAFT), { state: "signin" });
  assert.deepEqual(await loadAdminRedemptions(w.slug), { state: "signin" });
  assert.deepEqual(await loadAdminEventForm(w.slug), { state: "signin" });
});

const withRouter = (child: React.ReactElement) => renderToStaticMarkup(React.createElement(AppRouterContext.Provider, { value: { refresh() {}, replace() {} } as never }, child));
const eventRow = (published: boolean): AdminEvent["event"] => ({
  id: LIVE, title: "An event", opensAt: "2027-01-01T05:00:00.000Z", closesAt: "2027-02-01T05:00:00.000Z", useBy: null, publishedAt: published ? "2026-12-28T00:00:00.000Z" : null,
  options: [{ id: "o", label: "Option A", items: [{ id: "i", grantKey: "ota_xl", label: "OTA-XL", qty: 2, special: null }] }],
});
const cancelled = { id: "p", member: "Alex Example", option: "Option A", redeemedAt: "2027-01-02T00:00:00.000Z", status: "cancelled" as const };
const buttons = (published: boolean, picks: AdminEvent["picks"]) =>
  [...withRouter(React.createElement(EventStatus, { slug: "x", items: [], row: { event: eventRow(published), phase: "open", locked: picks.length > 0, picks } }))
    .matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((m) => m[1]);

test("event page buttons: Delete only with no picks, Back to draft only while unlocked", () => {
  assert.deepEqual(buttons(false, []), ["Edit", "Delete", "Post"]);
  assert.deepEqual(buttons(false, [cancelled]), ["Edit title or deadline", "Post"]);
  assert.deepEqual(buttons(true, []), ["Edit", "Back to draft"]);
  assert.deepEqual(buttons(true, [cancelled]), ["Edit title or deadline"]);
});

test("editor: a locked event's options can't be changed", () => {
  const form = (locked: boolean) => withRouter(React.createElement(EventEditor, { slug: "x", items: [], event: eventRow(true), locked, onClose() {} }));
  const open = form(false), shut = form(true);
  assert.match(open, /Add item/);
  assert.match(open, /Add option/);
  assert.doesNotMatch(open, /<fieldset[^>]*disabled/);
  assert.match(shut, /<fieldset[^>]*disabled=""/);
  assert.match(shut, /the options can&#x27;t change/);
  assert.doesNotMatch(shut, /Add item|Add option|Remove option/);
});

test("editor: a live dated event whose picking has closed offers no deadline, and says why", () => {
  const form = (closesAt: string) => withRouter(React.createElement(EventEditor, { slug: "x", items: [], event: { ...eventRow(true), closesAt }, onClose() {} }));
  assert.match(form("2999-01-01T00:00:00.000Z"), /At the advance after the Super Bowl/);
  const shut = form("2000-01-01T00:00:00.000Z");
  assert.doesNotMatch(shut, /At the advance after the Super Bowl|On its old calendar dates/);
  assert.match(shut, /would reopen picking/);
});

test("event page: a draft with no deadline saved says so, never the placeholder date", () => {
  const page = withRouter(React.createElement(EventStatus, { slug: "x", items: [], row: { event: { ...eventRow(false), closesAt: NO_CLOSE }, phase: "open", locked: false, picks: [] } }));
  assert.match(page, /no deadline yet/);
  assert.doesNotMatch(page, /9999|9998|no use-by date/);
});

test("?edit comes off the address a tick after the page is up, once, and not at all without a query", async () => {
  const win = (search: string) => {
    const calls: unknown[][] = [];
    return { calls, location: { search, pathname: "/l/x/admin/redemptions/1" }, history: { replaceState: (...a: unknown[]) => { calls.push(a); } } };
  };
  const tick = () => new Promise((r) => setTimeout(r, 5));
  const opened = win("?edit");
  dropQuery(opened);
  assert.equal(opened.calls.length, 0); // never in the same tick: Next may not have patched history yet
  await tick();
  assert.deepEqual(opened.calls, [[null, "", "/l/x/admin/redemptions/1"]]);
  const plain = win("");
  dropQuery(plain);
  const left = win("?edit");
  dropQuery(left)(); // the page was left before the tick
  await tick();
  assert.equal(plain.calls.length + left.calls.length, 0);
});

// ---------- wheels: their own section and page, never a Special line ----------

const WHEEL = uuid(5);
function wheelledWorld() {
  const w = world();
  w.db.tables.redemption_events.push({
    league_id: w.id, id: WHEEL, title: "Spin night", kind: "wheel", use_by_week: 3, use_by_season: 2027, opens_at: "2026-12-28T00:00:00.000Z", closes_at: "2026-12-28T00:00:00.000Z",
    use_by: "2026-12-28T12:00:00.000Z", published_at: "2026-12-28T00:00:00.000Z",
    redemption_options: [{ id: uuid(101), position: 0, label: "Jackpot", roll_min: 1, roll_max: 10, redemption_option_items: [{ id: uuid(201), position: 0, grant_key: "ota_xl", label: "OTA-XL", qty: 1, special: null }] }],
  });
  return w;
}

test("a wheel is not a Special line, and the event page doesn't open one", async (t: TestContext) => {
  const w = wheelledWorld();
  const s = await redemptionSummary(w.id);
  assert.ok(!("error" in s));
  assert.deepEqual(s.events.map((e) => e.title).sort(), ["Fresh draft", "Live one", "Old draft"]);
  await signIn(t, w, "owner");
  assert.deepEqual(await loadAdminEvent(w.slug, WHEEL), { state: "missing" });
});

test("Wheels page: the commissioner gets the wheels only, with a passed week held; nobody else gets anything", async (t: TestContext) => {
  const w = wheelledWorld();
  // not stamped, but of a season long gone: only the league data says so
  w.db.tables.redemption_events.push({ ...w.db.tables.redemption_events.at(-1)!, id: uuid(6), title: "Old spin", use_by: null, use_by_season: 2000 });
  await signIn(t, w, "owner");
  const page = await loadAdminWheels(w.slug);
  assert.ok(page.state === "ready");
  assert.deepEqual(page.wheels.map((x) => [x.event.title, x.weekHeld]).sort(), [["Old spin", "passed"], ["Spin night", "passed"]]);
  standInSupabaseUser({ from: w.db.client.from, auth: { getUser: async () => ({ data: { user: { id: "member" } } }) } });
  assert.deepEqual(await loadAdminWheels(w.slug), { state: "forbidden" });
});

test("Redemptions tab: the Wheels section sits below Special, a draft with its buttons and a posted wheel as a link", () => {
  const events = { waiting: 0, events: [] };
  const html = render(events, [
    { id: DRAFT, title: "Next spin", live: false, week: 4, closed: false, given: 0, deletable: true },
    { id: WHEEL, title: "Spin night", live: true, week: 3, closed: true, given: 2, deletable: false },
  ]);
  assert.ok(html.indexOf("Special redemptions") < html.indexOf(">Wheels<"));
  assert.match(html, /href="\/l\/x\/admin\/wheels\?new">New wheel</);
  assert.ok(html.includes(`href="/l/x/admin/wheels?edit=${DRAFT}#wh-${DRAFT}"`));
  assert.equal(html.match(/>Delete</g)?.length, 1);
  assert.equal(html.match(/>Post</g)?.length, 1);
  assert.ok(html.includes(`class="rd-line rd-open" href="/l/x/admin/wheels#wh-${WHEEL}"`));
  assert.match(html, />Closed<\/span> <span class="num">Week 3 · 2 given</);
  assert.match(render(events, []), /No wheels yet\./);
});

test("Redemptions tab: without the wheel migration the section is left out; a failed read says so, and only that section goes", () => {
  const html = render({ waiting: 0, events: [] }, null);
  assert.doesNotMatch(html, /Wheels|New wheel/);
  assert.match(html, /Special redemptions[\s\S]*New redemption/);
  const unread = render({ waiting: 0, events: [] }, "error");
  assert.match(unread, />Wheels<[\s\S]*Couldn&#x27;t read the wheels/);
  assert.doesNotMatch(unread, /New wheel|No wheels yet/);
  assert.match(unread, /Special redemptions[\s\S]*New redemption/);
});

// ---------- the routes: wheels made, posted and changed as the site's buttons do it ----------

const REWARDS = [{ label: "Jackpot", rollMin: 1, rollMax: 10, items: [{ grantKey: "steroid", qty: 2 }] }];
const CHANNELS = (guildId: string) => ({ guildId, infoChannelId: "111", logChannelId: "222", trackerChannelId: "333", completedChannelId: "444" });

/** A league with nothing redeemable yet, redemption channels, the wheel's save function, and storage serving its data file (what the
 *  season of a wheel is read from once the pages aren't in local mode). */
async function routeWorld(t: TestContext, userId: string) {
  const w = discordWorld();
  Object.assign(w.settings(), { redemption: CHANNELS(w.guild) });
  Object.assign(w.db.tables, { redemption_events: [], redemptions: [], redemption_uses: [], redemption_unlocks: [] });
  const saves = fakeClient(w.db.tables, { now: null }, () => new Date())() as unknown as { rpc(name: string, args: Row): never };
  w.db.hooks.rpc = (name, args) => saves.rpc(name, args);
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (!String(input).includes(`/league-data/${w.slug}/data.json.gz`)) return realFetch(input, init);
    const body = JSON.stringify(w.data);
    return new Response(init?.method === "HEAD" ? null : body, { status: 200, headers: { "last-modified": "one", "content-length": String(Buffer.byteLength(body)) } });
  }) as typeof fetch;
  await signIn(t, w, userId);
  return w;
}
const until = async (done: () => boolean) => {
  for (let n = 0; n < 200 && !done(); n++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(done(), "the post after the answer didn't happen");
};

test("the admin route makes, posts and changes a wheel, and posts and redraws its tracker itself", async (t: TestContext) => {
  const w = await routeWorld(t, "owner");
  const made = await siteRedemptionAdmin(w.slug, { action: "wheel_create", wheel: { title: "Spin", useByWeek: 9, options: REWARDS } });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const [event] = w.db.tables.redemption_events;
  assert.deepEqual([event.id, event.league_id, event.kind, event.title, event.use_by_week, event.published_at], [made.body.id, w.id, "wheel", "Spin", 9, null]);
  assert.deepEqual((event.redemption_options as Row[]).map((o) => [o.label, o.roll_min, o.roll_max]), [["Jackpot", 1, 10]]);
  assert.equal(w.discord.sent("POST", /channels\/333\/messages/).length, 0, "a draft posts nothing");

  const posted = await siteRedemptionAdmin(w.slug, { action: "wheel_publish", eventId: made.body.id });
  assert.equal(posted.status, 200, JSON.stringify(posted.body));
  assert.deepEqual([posted.body.season, posted.body.nextSeason], [2027, false]);
  assert.ok(event.published_at);
  assert.deepEqual([event.published_by, event.use_by_season, event.use_by], ["owner", 2027, null]);
  await until(() => w.discord.sent("POST", /channels\/333\/messages/).length === 1 && Boolean((event.info_message_ids as { tracker?: string[] } | null)?.tracker?.length));
  assert.match(String(w.discord.sent("POST", /channels\/333\/messages/)[0].body.content), /Spin/);

  const changed = await siteRedemptionAdmin(w.slug, { action: "wheel_update", eventId: made.body.id, wheel: { title: "Spin again", useByWeek: 11 } });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  assert.deepEqual([event.title, event.use_by_week, event.use_by_season], ["Spin again", 11, 2027]);
  await until(() => w.discord.sent("PATCH", /channels\/333\/messages/).length >= 1);
  assert.match(String(w.discord.sent("PATCH", /channels\/333\/messages/)[0].body.content), /Spin again/);

  const back = await siteRedemptionAdmin(w.slug, { action: "unpublish", eventId: made.body.id });
  assert.equal(back.status, 200, JSON.stringify(back.body));
  assert.equal(event.published_at, null);
  await until(() => w.discord.sent("DELETE", /channels\/333\/messages/).length >= 1);
});

test("the admin route refuses every wheel action to someone who isn't the commissioner, and changes nothing", async (t: TestContext) => {
  const w = await routeWorld(t, "member");
  const wheel = { league_id: w.id, id: WHEEL, kind: "wheel", title: "Spin night", use_by_week: 9, use_by_season: null, use_by: null, published_at: null, opens_at: "2026-12-28T00:00:00.000Z", closes_at: "2026-12-28T00:00:00.000Z", redemption_options: [] };
  w.db.tables.redemption_events.push(structuredClone(wheel));
  const before = structuredClone([w.db.tables.redemption_events, w.db.tables.redemptions]);
  for (const input of [
    { action: "wheel_create", wheel: { title: "Spin", useByWeek: 9, options: REWARDS } }, { action: "wheel_publish", eventId: WHEEL },
    { action: "wheel_update", eventId: WHEEL, wheel: { title: "Mine", useByWeek: 9 } },
  ]) {
    const r = await siteRedemptionAdmin(w.slug, input);
    assert.equal(r.status, 403, `${input.action}: ${JSON.stringify(r.body)}`);
  }
  assert.deepEqual([w.db.tables.redemption_events, w.db.tables.redemptions], before);
  assert.equal(w.discord.calls.length, 0);
});

test("the Unlock button's route reads the synced week, so a passed wheel can be unlocked before the cron stamps it", async (t: TestContext) => {
  const w = await routeWorld(t, "owner");
  w.data.season.week = 9;
  w.db.tables.redemption_events.push({ league_id: w.id, id: WHEEL, kind: "wheel", title: "Spin night", use_by_week: 9, use_by_season: 2027, use_by: null, published_at: "2026-12-28T00:00:00.000Z",
    opens_at: "2026-12-28T00:00:00.000Z", closes_at: "2026-12-28T00:00:00.000Z",
    redemption_options: [{ id: uuid(101), position: 0, label: "Jackpot", roll_min: 1, roll_max: 10, redemption_option_items: [{ id: uuid(201), position: 0, grant_key: "ota_xl", label: "OTA-XL", qty: 1, special: null }] }] });
  w.db.tables.redemptions.push({ league_id: w.id, id: uuid(301), event_id: WHEEL, discord_user_id: "d1", option_id: uuid(101), status: "active", redeemed_at: "2026-12-28T01:00:00.000Z" });
  // the team's inventory tab offers the button: d1 runs the Panthers
  w.db.tables.league_members = [{ league_id: w.id, user_id: "u1", team_abbr: "CAR" }];
  w.db.users.push({ id: "u1", app_metadata: { discord_id: "d1" } });
  const inventory = await loadInventory(w.slug, w.id, w.data, w.data.teams[0]);
  assert.ok(inventory.state === "ready" && inventory.events);
  assert.deepEqual(inventory.events.map((e) => e.items.map((i) => [i.expired, i.canUnlock])), [[[true, true]]]);
  const r = await siteRefunds(w.slug, { action: "unlock", redemptionId: uuid(301), optionItemId: uuid(201) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(w.db.tables.redemption_unlocks.length, 1);
});

// ---------- who hasn't redeemed, on the event page ----------

/** smallLeague's user1 is the linked member who picked from the live event (d2), user2 a member with no Discord; the other two have
 *  no site account. */
function managedWorld(data?: ReturnType<typeof smallLeague>) {
  const w = world(data);
  w.db.tables.league_members = [{ league_id: w.id, user_id: "u1" }, { league_id: w.id, user_id: "u2" }];
  w.db.tables.ea_connections = [{ id: 1, user_id: "u1", persona_name: "User1" }, { id: 2, user_id: "u2", persona_name: "User2" }];
  w.db.users.push({ id: "u1", app_metadata: { discord_id: "d2" } }, { id: "u2", app_metadata: {} });
  return w;
}
const pageOf = (row: AdminEvent) => withRouter(React.createElement(EventStatus, { slug: "x", items: [], row }));

test("event page: a live event lists who has not redeemed and what is unused; a draft lists neither", async (t: TestContext) => {
  const w = managedWorld();
  await signIn(t, w, "owner");
  const page = await loadAdminEvent(w.slug, LIVE);
  assert.ok(page.state === "ready" && page.row.status && !("error" in page.row.status));
  assert.deepEqual(page.row.status.notRedeemed.map((m) => [m.teams, m.user, m.linked]), [["Los Angeles Rams", "user2", false]]);
  assert.deepEqual(page.row.status.unmatched.map((m) => m.user), ["user4", "user3"]);
  assert.deepEqual([page.row.status.redeemed, page.row.status.others], [1, 0]);
  assert.deepEqual(page.row.status.unused, [{ member: "d2", item: "OTA-XL", left: 2, useBy: { kind: "none" } }]);
  const html = pageOf(page.row);
  assert.match(html, />1 has redeemed</);
  assert.match(html, />1 has not</);
  assert.match(html, /2 more couldn&#x27;t be matched to a site account/);
  assert.doesNotMatch(html, /not a current manager/);
  assert.ok(html.indexOf("has redeemed") < html.indexOf("has not") && html.indexOf("has not") < html.indexOf("Unused items"));
  assert.match(html, /<td>Los Angeles Rams<\/td><td>user2<\/td><td>Not linked<\/td>/);
  assert.match(html, /<td>Miami Dolphins<\/td><td>user4<\/td><td>Not matched<\/td>/);
  assert.match(html, /<td>d2<\/td><td>OTA-XL<\/td><td class="num">2<\/td><td>no use-by date<\/td>/);
  const draft = await loadAdminEvent(w.slug, DRAFT);
  assert.ok(draft.state === "ready" && draft.row.status === undefined);
  assert.doesNotMatch(pageOf(draft.row), /ha(s|ve) not|Unused items/);
});

test("event page: members that can't be read leave the page up and say so, never 'everyone redeemed'", async (t: TestContext) => {
  const w = managedWorld();
  await signIn(t, w, "owner");
  t.mock.method(console, "error", () => {});
  w.db.hooks.fail = (op) => (op.table === "ea_connections" && op.kind === "select" ? { message: "read failed" } : null);
  const page = await loadAdminEvent(w.slug, LIVE);
  assert.ok(page.state === "ready" && page.row.status && "error" in page.row.status);
  assert.equal(page.row.picks.length, 2);
  const html = pageOf(page.row);
  assert.match(html, /Couldn&#x27;t check who hasn&#x27;t redeemed/);
  assert.match(html, />1 has redeemed</);
  assert.doesNotMatch(html, /ha(s|ve) not|has redeemed\.<\/p>|Unused items</);
});

test("event page: a pick of nobody's team is counted apart, so the three groups add up to the managers", async (t: TestContext) => {
  const w = managedWorld();
  w.db.tables.redemptions.push({ ...w.db.tables.redemptions[1], id: uuid(309), discord_user_id: "d9" });
  await signIn(t, w, "owner");
  const page = await loadAdminEvent(w.slug, LIVE);
  assert.ok(page.state === "ready" && page.row.status && !("error" in page.row.status));
  const s = page.row.status;
  assert.deepEqual([s.redeemed, s.others, s.redeemed + s.notRedeemed.length + s.unmatched.length], [1, 1, 4]);
  const html = pageOf(page.row);
  assert.match(html, />1 has redeemed</);
  assert.match(html, /Also redeemed \(not a current manager\): 1/);
});

test("event page: unlocks that can't be read show the error, never that nothing is unused", async (t: TestContext) => {
  const w = managedWorld();
  w.db.tables.redemption_events.find((e) => e.id === LIVE)!.use_by = "2020-06-01T00:00:00.000Z";
  w.db.tables.redemption_unlocks = [{ league_id: w.id, redemption_id: uuid(302), option_item_id: uuid(200) }];
  await signIn(t, w, "owner");
  const ok = await loadAdminEvent(w.slug, LIVE);
  assert.ok(ok.state === "ready" && ok.row.status && !("error" in ok.row.status));
  assert.deepEqual(ok.row.status.unused.map((u) => [u.item, u.left, u.useBy.kind]), [["OTA-XL", 2, "reopened"]]);
  t.mock.method(console, "error", () => {});
  w.db.hooks.fail = (op) => (op.table === "redemption_unlocks" && op.kind === "select" ? { message: "read failed" } : null);
  const page = await loadAdminEvent(w.slug, LIVE);
  assert.ok(page.state === "ready" && page.row.status && "error" in page.row.status);
  assert.doesNotMatch(pageOf(page.row), /Nobody holds an item/);
});

test("event page: league data with no user on any team shows the error, not that everyone redeemed", async (t: TestContext) => {
  const data = smallLeague();
  for (const team of data.teams) team.user = "";
  const w = managedWorld(data);
  await signIn(t, w, "owner");
  t.mock.method(console, "error", () => {});
  const page = await loadAdminEvent(w.slug, LIVE);
  assert.ok(page.state === "ready" && page.row.status && "error" in page.row.status);
  assert.doesNotMatch(pageOf(page.row), /has redeemed\.|Every team/);
});

test("event page: with only unmatched teams left it lists them, and doesn't say every manager has redeemed", async (t: TestContext) => {
  const w = managedWorld();
  w.db.tables.redemptions.push({ ...w.db.tables.redemptions[1], id: uuid(310), discord_user_id: "d3" });
  w.db.users[1].app_metadata = { discord_id: "d3" };
  await signIn(t, w, "owner");
  const page = await loadAdminEvent(w.slug, LIVE);
  assert.ok(page.state === "ready" && page.row.status && !("error" in page.row.status));
  assert.deepEqual([page.row.status.redeemed, page.row.status.notRedeemed.length, page.row.status.unmatched.length], [2, 0, 2]);
  const html = pageOf(page.row);
  assert.match(html, />0 have not</);
  assert.match(html, /<td>user4<\/td><td>Not matched<\/td>/);
  assert.doesNotMatch(html, /Every team/);
});
