// The admin panel's Redemptions tab and the commissioner's redemption pages: what each line offers, what the queue link counts, and who may
// see an event. Fakes only (tests/fixtures/discordWorld.ts).
import { test, afterEach, type TestContext } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { SearchParamsContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { discordWorld, type Row } from "./fixtures/discordWorld";
import { standInSupabaseUser } from "../src/lib/supabase/server";
import { getLeagueData } from "../src/lib/league/load";
import { loadAdminEvent, loadAdminEventForm, loadAdminRedemptions, redemptionSummary, type AdminEvent, type RedemptionSummary } from "../src/lib/redemptions/site";
import { dropQuery, EventStatus } from "../src/components/league/redemptions/EventStatus";
import { EventEditor } from "../src/components/league/redemptions/EventEditor";
import { AdminPanel, type AdminData } from "../src/components/league/AdminPanel";
import { loadAdminWheels, type SummaryWheel } from "../src/lib/redemptions/wheelSite";

(globalThis as { React?: unknown }).React = React;
afterEach(() => standInSupabaseUser(null));

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const DRAFT = uuid(1), CANCELLED_DRAFT = uuid(2), LIVE = uuid(3), OTHER_LEAGUE = uuid(4);

function world() {
  const w = discordWorld();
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

const render = (redemptions: RedemptionSummary, wheels: SummaryWheel[] | null = []) => {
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
  assert.deepEqual(buttons(false, [cancelled]), ["Edit title or dates", "Post"]);
  assert.deepEqual(buttons(true, []), ["Edit", "Back to draft"]);
  assert.deepEqual(buttons(true, [cancelled]), ["Edit title or dates"]);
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

test("Redemptions tab: wheels that can't be read hide only their section", () => {
  const html = render({ waiting: 0, events: [] }, null);
  assert.doesNotMatch(html, /Wheels|New wheel/);
  assert.match(html, /Special redemptions[\s\S]*New redemption/);
});
