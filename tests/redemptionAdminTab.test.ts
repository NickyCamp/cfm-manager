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
import { loadAdminEvent, loadAdminRedemptions, redemptionSummary, type RedemptionSummary } from "../src/lib/redemptions/site";
import { AdminPanel, type AdminData } from "../src/components/league/AdminPanel";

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

const render = (redemptions: RedemptionSummary) => {
  const data: AdminData = {
    slug: "x", tickets: false, field: "cash", caps: { perBet: null, perUserWeek: null }, eco: { cut: 0, floor: 0.03, cashoutFee: 0 }, owed: [], week: [], finals: [],
    discord: { linked: false, markets: false, games: false, gameWeeks: [] }, seasonTitle: "2027", awards: [], awardsOpen: false, prize: null, redemptions, rules: null,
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
});

test("redemption pages: signed out is asked to sign in", async (t: TestContext) => {
  const w = world();
  await signIn(t, w, null);
  assert.deepEqual(await loadAdminEvent(w.slug, DRAFT), { state: "signin" });
  assert.deepEqual(await loadAdminRedemptions(w.slug), { state: "signin" });
});
