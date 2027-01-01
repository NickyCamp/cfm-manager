// /redeemalert and what it goes by (redemptions/status.ts): who hasn't redeemed, who holds unused items, the two posts in
// #redemption-log and every way they can fail. The command runs over its real adapters against the stand-in database and Discord
// (fixtures/discordWorld.ts). Every id and name is made up.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { discordWorld, json, smallLeague, type Row } from "./fixtures/discordWorld";
import { alertEventChoices, realAlertDeps, redeemAlertCmd, type AlertDeps } from "../src/lib/discord/redeemAlert";
import { autocomplete, runCommand, type Interaction } from "../src/lib/discord/handlers";
import { COMMANDS } from "../src/lib/discord/commands";
import { currentManagers, redemptionStatus, type Manager } from "../src/lib/redemptions/status";
import type { Member } from "../src/lib/activityPayouts/rules";
import { eventPhase } from "../src/lib/redemptions/holdings";
import type { GrantUse, Redemption, RedemptionEvent } from "../src/lib/redemptions/types";

const NOW = new Date("2027-09-12T12:00:00.000Z");
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const EVENT = uuid(1), OPTION = uuid(2), STEROID = uuid(3), OTA = uuid(4);
const D1 = "200000000000000001", D2 = "200000000000000002", D3 = "200000000000000003";
const CLOSES = "2027-09-20T00:00:00.000Z", USE_BY = "2027-10-01T00:00:00.000Z";
const secs = (iso: string) => Math.floor(Date.parse(iso) / 1000);

// ---------- the pure parts ----------

const team = (abbr: string, user: string) => ({ abbr, city: `${abbr} City`, name: "Testers", user });
const member = (userId: string, tag: string, discordId: string | null): Member => ({ userId, tags: [tag], discordId, discordName: userId });
const summary = (m: Manager[]) => m.map((x) => [x.teams.map((t) => t.abbr).join("/"), x.user, x.matched ? x.discordId : "?"]);

test("managers: every team with a user, CPU teams left out, tied to Discord by the payout's rules", () => {
  const teams = [team("AAA", "One"), team("BBB", ""), team("CCC", "three "), team("DDD", "Twin"), team("EEE", "stranger")];
  const members = [member("u1", "one", D1), member("u3", "three", null), member("u4", "twin", D2), member("u5", "twin", D3)];
  // an account with no Discord; then, as unmatched ("?"): a gamertag two Discord accounts claim, and one no site account has
  assert.deepEqual(summary(currentManagers(teams, members, {}, 2027)), [["AAA", "One", D1], ["CCC", "three", null], ["DDD", "Twin", "?"], ["EEE", "stranger", "?"]]);
});

test("managers: 'Now plays as' finds the account still under the old gamertag; 'Left the league' this season drops them", () => {
  const teams = [team("AAA", "newtag"), team("BBB", "gone"), team("CCC", "back")];
  const members = [member("u1", "oldtag", D1), member("u2", "gone", D2), member("u3", "back", D3)];
  const marks = { stillHere: { "2026": { oldtag: "newtag" } }, leftLeague: { "2027": ["gone"], "2026": ["back"] } };
  assert.deepEqual(summary(currentManagers(teams, members, marks, 2027)), [["AAA", "newtag", D1], ["CCC", "back", D3]]);
});

test("managers: one person running two teams is listed once", () => {
  const teams = [team("BBB", "alt"), team("AAA", "one")];
  const members: Member[] = [{ userId: "u1", tags: ["one", "alt"], discordId: D1, discordName: "x" }];
  const got = currentManagers(teams, members, {}, 2027);
  assert.equal(got.length, 1);
  assert.deepEqual(got[0].teams.map((t) => t.abbr), ["AAA", "BBB"]);
});

const evt = (over: Partial<RedemptionEvent> = {}): RedemptionEvent => ({
  id: EVENT, title: "Made-up Event", opensAt: "2027-09-01T00:00:00.000Z", closesAt: CLOSES, useBy: USE_BY, publishedAt: "2027-09-01T00:00:00.000Z",
  options: [{ id: OPTION, label: "Option A", items: [{ id: STEROID, grantKey: "steroid", label: "Steroid", qty: 2, special: null }, { id: OTA, grantKey: "ota_xl", label: "OTA-XL", qty: 1, special: null }] }],
  ...over,
});
const pick = (n: number, who: string, over: Partial<Redemption> = {}): Redemption => ({ id: uuid(300 + n), eventId: EVENT, discordUserId: who, optionId: OPTION, status: "active", redeemedAt: "2027-09-02T00:00:00.000Z", ...over });
const use = (p: Redemption, optionItemId: string, qty: number, over: Partial<GrantUse> = {}): GrantUse => ({ redemptionId: p.id, optionItemId, qty, status: "pending", ...over });
const man = (abbr: string, discordId: string | null, matched = true): Manager => ({ user: abbr.toLowerCase(), teams: [{ abbr, name: `${abbr} City Testers` }], discordId, matched });
const three = [man("AAA", D1), man("BBB", D2), man("CCC", null)];
const left = (s: ReturnType<typeof redemptionStatus>) => s.unused.map((h) => [h.discordUserId, h.items.map((i) => `${i.left} ${i.label} ${i.useBy.kind}`)]);

test("status: who redeemed, who hasn't (a cancelled pick doesn't count), and what is left of each pick", () => {
  const a = pick(1, D1), b = pick(2, D2, { status: "cancelled" }), other = pick(3, D3, { eventId: uuid(9) });
  const s = redemptionStatus(evt(), [a, b, other], [use(a, STEROID, 2), use(a, OTA, 1, { status: "cancelled" })], three, NOW);
  assert.deepEqual(s.redeemed, [D1]);
  assert.deepEqual(s.notRedeemed.map((m) => m.teams[0].abbr), ["BBB", "CCC"]);
  assert.deepEqual(left(s), [[D1, ["1 OTA-XL date"]]]); // the Steroid is used up
  assert.deepEqual(redemptionStatus(evt(), [a], [use(a, STEROID, 2), use(a, OTA, 1)], three, NOW).unused, []);
});

test("status: every manager is redeemed, not redeemed or unmatched, and a pick of nobody's team is counted apart", () => {
  const managers = [...three, man("DDD", null, false)];
  // D3 redeemed without an EA name that matches a team
  const s = redemptionStatus(evt(), [pick(1, D1), pick(2, D3)], [], managers, NOW);
  const abbrs = (m: Manager[]) => m.map((x) => x.teams[0].abbr);
  assert.deepEqual([abbrs(s.done), abbrs(s.notRedeemed), abbrs(s.unmatched), s.others], [["AAA"], ["BBB", "CCC"], ["DDD"], [D3]]);
  assert.equal(s.done.length + s.notRedeemed.length + s.unmatched.length, managers.length);
});

test("status: past the use-by only an admin's unlock is still unused", () => {
  const later = new Date("2027-10-02T00:00:00.000Z");
  assert.deepEqual(redemptionStatus(evt(), [pick(1, D1)], [], three, later).unused, []);
  assert.deepEqual(left(redemptionStatus(evt(), [pick(1, D1, { unlocked: [OTA] })], [], three, later)), [[D1, ["1 OTA-XL reopened"]]]);
});

test("status: the use-by is the date, the Super Bowl advance before it is stamped, or none", () => {
  const first = (e: RedemptionEvent, at = NOW) => redemptionStatus(e, [pick(1, D1)], [], [], at).unused[0]?.items[0].useBy;
  assert.deepEqual(first(evt()), { kind: "date", at: USE_BY });
  assert.deepEqual(first(evt({ useBy: null, useBySuperBowl: true })), { kind: "superBowl" });
  assert.deepEqual(first(evt({ useBy: null })), { kind: "none" });
});

test("status: a wheel has nobody 'not redeemed'; its week passing expires the rewards before the cron stamps the date", () => {
  const wheel = evt({ kind: "wheel", useBy: null, useByWeek: 3, useBySeason: 2027 });
  const s = redemptionStatus(wheel, [pick(1, D1)], [], three, NOW, { year: 2027, stage: 1, week: 2 });
  assert.deepEqual([s.wheel, s.notRedeemed, s.unused[0].items[0].useBy], [true, [], { kind: "week", week: 3, season: 2027 }]);
  assert.deepEqual(redemptionStatus(wheel, [pick(1, D1)], [], three, NOW, { year: 2027, stage: 1, week: 3 }).unused, []);
});

test("status: a draft has nothing", () => {
  const s = redemptionStatus(evt({ publishedAt: null }), [pick(1, D1)], [], three, NOW);
  assert.deepEqual([s.redeemed, s.notRedeemed, s.unused], [[], [], []]);
});

// ---------- the command ----------

const item = (id: string, position: number, grant_key: string, label: string, qty: number) => ({ id, position, grant_key, label, qty, special: null });

/** smallLeague's teams: CAR user1 (linked, redeemed), LA user2 (linked), PIT user3 (no Discord), MIA a CPU team. */
function world(o: { event?: Row; data?: ReturnType<typeof smallLeague> } = {}) {
  const data = o.data ?? smallLeague();
  if (!o.data) data.teams[3].user = "";
  const w = discordWorld({ data });
  const guildId = w.guild;
  w.settings().redemption = { guildId, infoChannelId: "C-info", logChannelId: "C-log", trackerChannelId: "C-track", completedChannelId: "C-done" };
  const t = w.db.tables;
  t.redemption_events = [{
    league_id: w.id, id: EVENT, title: "Made-up Event", opens_at: "2027-09-01T00:00:00.000Z", closes_at: CLOSES, use_by: USE_BY, published_at: "2027-09-01T00:00:00.000Z",
    redemption_options: [{ id: OPTION, position: 1, label: "Option A", redemption_option_items: [item(STEROID, 1, "steroid", "Steroid", 2), item(OTA, 2, "ota_xl", "OTA-XL", 1)] }],
    ...o.event,
  }];
  t.redemptions = [{ league_id: w.id, id: uuid(301), event_id: EVENT, discord_user_id: D1, option_id: OPTION, status: "active", redeemed_at: "2027-09-02T00:00:00.000Z" }];
  t.redemption_uses = [{ league_id: w.id, redemption_id: uuid(301), option_item_id: STEROID, event_id: EVENT, message_id: "m1", qty: 1, status: "pending", used_at: "2027-09-03T00:00:00.000Z" }];
  t.redemption_unlocks = [];
  t.league_members = [1, 2, 3].map((n) => ({ league_id: w.id, user_id: `u${n}` }));
  t.ea_connections = [1, 2, 3].map((n) => ({ id: n, user_id: `u${n}`, persona_name: `User${n}` }));
  w.db.users.push({ id: "u1", app_metadata: { discord_id: D1 } }, { id: "u2", app_metadata: { discord_id: D2 } }, { id: "u3", app_metadata: {} });
  const logs: string[] = [];
  const deps: AlertDeps = { ...realAlertDeps(), base: "https://example.test", now: () => NOW, log: (m) => logs.push(m) };
  const posts = () => w.discord.sent("POST", /\/messages$/);
  const bodies = () => posts().map((c) => c.body as { content: string; allowed_mentions: { parse: string[]; roles: string[]; users: string[] } });
  const run = (over: Partial<AlertDeps> = {}) => redeemAlertCmd(w.id, EVENT, { ...deps, ...over });
  return { ...w, deps, logs, posts, bodies, run };
}

test("two messages: unused items with the use-by, and everyone who hasn't redeemed, tagging only those members", async () => {
  const w = world();
  const reply = await w.run();
  assert.deepEqual(w.posts().map((c) => c.path), ["/channels/C-log/messages", "/channels/C-log/messages"]);
  const [unused, missing] = w.bodies();
  assert.match(unused.content, /Made-up Event/);
  assert.ok(unused.content.includes(`<@${D1}>: 1 × Steroid, 1 × OTA-XL`), unused.content);
  assert.ok(unused.content.includes(`Use them by <t:${secs(USE_BY)}:f>`), unused.content);
  assert.deepEqual(unused.allowed_mentions, { parse: [], roles: [], users: [D1] });
  assert.ok(missing.content.includes(`Redeem by <t:${secs(CLOSES)}:f>`), missing.content);
  assert.ok(missing.content.includes(`<@${D2}>`) && !missing.content.includes(D1), missing.content);
  assert.match(missing.content, /link Discord on the site to be tagged\):\n• Pittsburgh Steelers$/);
  assert.doesNotMatch(missing.content, /Dolphins|Miami/); // a CPU team
  assert.deepEqual(missing.allowed_mentions, { parse: [], roles: [], users: [D2] });
  assert.match(reply, /Posted in <#C-log>:\n• Unused items: tagged 1 member\n• Not redeemed: tagged 1 member, named 1 by team \(no linked Discord\)/);
  assert.equal(w.db.tables.redemption_events[0].info_message_ids, undefined);
});

test("running it again posts again", async () => {
  const w = world();
  await w.run();
  await w.run();
  assert.equal(w.posts().length, 4);
});

test("all redeemed and nothing unused: no posts, and the reply says why", async () => {
  const w = world();
  w.db.tables.redemptions.push(...[D2, D3].map((d, k) => ({ ...w.db.tables.redemptions[0], id: uuid(310 + k), discord_user_id: d })));
  w.db.users[2].app_metadata = { discord_id: D3 };
  w.db.tables.redemption_uses = w.db.tables.redemptions.flatMap((p) => [[STEROID, 2], [OTA, 1]].map(([i, qty], n) => ({ ...w.db.tables.redemption_uses[0], redemption_id: p.id, option_item_id: i, qty, message_id: `${p.id}-${n}` })));
  const reply = await w.run();
  assert.equal(w.posts().length, 0);
  assert.match(reply, /Nothing was posted/);
  assert.match(reply, /nobody holds an item/);
  assert.match(reply, /every manager has redeemed/);
});

test("a draft, a deleted event, a bad id and a server without the channels post nothing", async () => {
  const draft = world({ event: { published_at: null } });
  assert.match(await draft.run(), /is a draft, so nothing was posted/);
  const w = world();
  assert.match(await redeemAlertCmd(w.id, uuid(99), w.deps), /doesn't exist/);
  assert.match(await redeemAlertCmd(w.id, "nope", w.deps), /Pick an event/);
  delete w.settings().redemption;
  w.settings().settings_touched = true;
  assert.match(await w.run({ channels: async () => null }), /no Redemption channels/);
  assert.equal(draft.posts().length + w.posts().length, 0);
});

test("picking closed: only the unused items; nothing asks anyone to redeem", async () => {
  const w = world();
  const reply = await w.run({ now: () => new Date("2027-09-25T00:00:00.000Z") });
  assert.equal(w.posts().length, 1);
  assert.match(w.bodies()[0].content, /unused redeemed items/);
  assert.match(reply, /picking has closed, so nobody can redeem any more \(2 managers without a pick\)/);
});

test("not open yet: nobody is told they haven't redeemed", async () => {
  const w = world({ event: { opens_at: "2027-09-15T00:00:00.000Z" } });
  w.db.tables.redemptions = [];
  const reply = await w.run();
  assert.equal(w.posts().length, 0);
  assert.match(reply, /hasn't opened yet/);
});

test("past the use-by nothing is posted, except for an unlocked item", async () => {
  const later = () => new Date("2027-10-02T00:00:00.000Z");
  const w = world();
  assert.match(await w.run({ now: later }), /Nothing was posted/);
  assert.equal(w.posts().length, 0);
  w.db.tables.redemption_unlocks = [{ league_id: w.id, redemption_id: uuid(301), option_item_id: OTA }];
  await w.run({ now: later });
  assert.equal(w.posts().length, 1);
  assert.match(w.bodies()[0].content, /use-by has passed\. These were unlocked/);
  assert.match(w.bodies()[0].content, /1 × OTA-XL$/);
});

test("a Super Bowl use-by that isn't stamped is said in words", async () => {
  const w = world({ event: { use_by: null, use_by_super_bowl: true } });
  await w.run();
  assert.match(w.bodies()[0].content, /by the advance after the Super Bowl/);
});

test("an unstamped Super Bowl event, while picking is open: both messages say the advance and no date", async () => {
  const w = world({ event: { use_by: null, use_by_super_bowl: true } });
  await w.run();
  assert.equal(w.posts().length, 2);
  const [unused, missing] = w.bodies();
  assert.match(unused.content, /Use them by the advance after the Super Bowl\. Anything unused expires then\./);
  assert.match(missing.content, /Redeem by the advance after the Super Bowl: `\/redeem pick`/);
  assert.doesNotMatch(unused.content + missing.content, /<t:/);
});

test("an unstamped Super Bowl event past its stored close date is still open: the advance closes it, not that date", async () => {
  const w = world({ event: { use_by: null, use_by_super_bowl: true } });
  const reply = await w.run({ now: () => new Date("2027-09-25T00:00:00.000Z") });
  assert.equal(w.posts().length, 2, reply);
  assert.match(w.bodies()[0].content, /unused redeemed items[\s\S]*Use them by the advance after the Super Bowl\./);
  assert.match(w.bodies()[1].content, /Redeem by the advance after the Super Bowl/);
});

test("the alert asks members to redeem exactly while eventPhase, the pick's own gate, says open", async () => {
  const closes = Date.parse(CLOSES);
  for (const over of [{}, { use_by: null, use_by_super_bowl: true }]) {
    for (const at of [closes - 1, closes, closes + 1]) {
      const w = world({ event: over });
      await w.run({ now: () => new Date(at) });
      const asked = w.bodies().some((b) => b.content.includes("Redeem by"));
      const gate = evt("use_by_super_bowl" in over ? { useBy: null, useBySuperBowl: true } : {});
      assert.equal(asked, eventPhase(gate, new Date(at)) === "open", `${JSON.stringify(over)} at ${new Date(at).toISOString()}`);
    }
  }
});

test("an unstamped Super Bowl event that hasn't opened asks nobody to redeem", async () => {
  const w = world({ event: { use_by: null, use_by_super_bowl: true, opens_at: "2027-09-15T00:00:00.000Z" } });
  assert.match(await w.run(), /hasn't opened yet/);
  assert.equal(w.posts().length, 1); // the unused items
});

test("a stamped Super Bowl event: both messages show that moment, not the stored close date", async () => {
  const w = world({ event: { use_by_super_bowl: true } });
  await w.run();
  const [unused, missing] = w.bodies();
  assert.ok(unused.content.includes(`Use them by <t:${secs(USE_BY)}:f>`), unused.content);
  assert.ok(missing.content.includes(`Redeem by <t:${secs(USE_BY)}:f>`), missing.content);
  assert.ok(!(unused.content + missing.content).includes(String(secs(CLOSES))));
  assert.doesNotMatch(unused.content + missing.content, /Super Bowl/);
  // once that moment has passed, nobody is asked
  assert.match(await w.run({ now: () => new Date("2027-10-02T00:00:00.000Z") }), /picking has closed/);
});

const WHEEL = { kind: "wheel", use_by_week: 3, use_by_season: 2027, use_by: null, closes_at: "2027-09-01T00:00:00.000Z" };

test("a wheel: only the unused rewards, by the end of its week", async () => {
  const w = world({ event: WHEEL });
  const reply = await w.run();
  assert.equal(w.posts().length, 1);
  assert.match(w.bodies()[0].content, /by the end of Week 3 of season 2027/);
  assert.match(reply, /wheel's rewards are given by an admin/);
});

test("a wheel whose week has passed, before the cron stamps it, posts nothing", async () => {
  const w = world({ event: { ...WHEEL, use_by_week: 1 } }); // the league is past Week 1
  assert.match(await w.run(), /Nothing was posted/);
  assert.equal(w.posts().length, 0);
});

test("a wheel when the league's week can't be told posts nothing and says so", async () => {
  const w = world({ event: WHEEL });
  const real = w.deps.people;
  const reply = await w.run({ people: async (l, s) => ({ ...(await real(l, s)), season: null }) });
  assert.match(reply, /Nothing was posted: couldn't read which week the league is in/);
  assert.equal(w.posts().length, 0);
});

// ---------- reads that fail ----------

for (const table of ["redemption_events", "redemptions", "redemption_uses", "redemption_unlocks", "league_members", "ea_connections"]) {
  test(`${table} can't be read: nothing is posted`, async (t: TestContext) => {
    t.mock.method(console, "error", () => {});
    const w = world();
    await w.deps.channels(w.id); // the league's row is cached before anything fails
    w.db.hooks.fail = (op) => (op.table === table && op.kind === "select" ? { message: "read failed" } : null);
    const reply = await w.run();
    assert.match(reply, /^Nothing was posted: /, reply);
    assert.equal(reply.match(/try again/gi)?.length, 1, reply);
    assert.equal(w.posts().length, 0);
  });
}

test("a linked account, the league data or the channels that can't be read: nothing is posted", async (t: TestContext) => {
  t.mock.method(console, "error", () => {});
  const link = world();
  link.db.hooks.user = () => ({ data: { user: null }, error: { message: "auth is down" } });
  assert.match(await link.run(), /Nothing was posted: couldn't read the league's members: auth is down/);
  const data = world();
  fs.writeFileSync(path.join(process.env.LOCAL_LEAGUE_DATA!, `${data.slug}.json`), "{");
  assert.match(await data.run(), /Nothing was posted: couldn't read the league data/);
  const channels = world();
  assert.match(await channels.run({ channels: async () => { throw new Error("couldn't read the league: timeout"); } }), /Nothing was posted: couldn't read the league: timeout/);
  assert.equal(link.posts().length + data.posts().length + channels.posts().length, 0);
});

test("reads that never answer are given up on", async () => {
  const w = world();
  const reply = await w.run({ uses: () => new Promise(() => {}), readMs: 30 });
  assert.match(reply, /Nothing was posted: reading the league took too long/);
  assert.equal(w.posts().length, 0);
});

// ---------- posts that fail ----------

const answerPost = (w: ReturnType<typeof world>, nth: number, answer: () => Response | "throw") => {
  let n = 0;
  w.discord.on = (method, p) => (method === "POST" && p.endsWith("/messages") && ++n === nth ? answer() : undefined);
};

for (const [status, words] of [[404, /is gone: run \/redemptionchannels/], [403, /the bot can't send messages/]] as const) {
  test(`the log channel answers ${status}: nothing else is tried and the reply says nothing went out`, async () => {
    const w = world();
    answerPost(w, 1, () => json({}, status));
    const reply = await w.run();
    assert.match(reply, words);
    assert.match(reply, /Nothing is confirmed as posted/);
    assert.match(reply, /Not confirmed as posted: "Unused items", "Not redeemed"/);
    assert.equal(w.posts().length, 1);
  });
}

for (const [how, answer] of [["fails", () => json({}, 500)], ["times out", () => "throw" as const]] as const) {
  test(`the second message ${how}: the reply says the first went out and the second may not have`, async () => {
    const w = world();
    answerPost(w, 2, answer);
    const reply = await w.run();
    assert.match(reply, /may or may not be in <#C-log>/);
    assert.match(reply, /Posted in <#C-log>:\n• Unused items: tagged 1 member\n/);
    assert.match(reply, /Not confirmed as posted: "Not redeemed"\./);
    assert.match(reply, /tagged again/);
  });
}

test("a long rate limit isn't waited out", async () => {
  const w = world();
  answerPost(w, 1, () => json({ retry_after: 600 }, 429));
  const started = Date.now();
  assert.match(await w.run(), /rate limiting/);
  assert.ok(Date.now() - started < 5_000);
});

test("no post is started after the time limit", async () => {
  const w = world();
  let clock = NOW.getTime();
  w.discord.on = (method, p) => { if (method === "POST" && p.endsWith("/messages")) clock += 61_000; return undefined; };
  const reply = await w.run({ now: () => new Date(clock) });
  assert.equal(w.posts().length, 1);
  assert.match(reply, /took too long/);
  assert.match(reply, /Not confirmed as posted: "Not redeemed"/);
});

/** 150 more managers with linked Discord, to pass 2,000 characters. */
function crowd() {
  const data = smallLeague();
  data.teams = Array.from({ length: 150 }, (_, k) => ({ ...data.teams[0], id: k + 1, abbr: `T${String(k).padStart(3, "0")}`, user: `crowd${k}` }));
  const w = world({ data });
  w.db.tables.league_members = data.teams.map((_, k) => ({ league_id: w.id, user_id: `c${k}` }));
  w.db.tables.ea_connections = data.teams.map((_, k) => ({ id: k, user_id: `c${k}`, persona_name: `crowd${k}` }));
  data.teams.forEach((_, k) => w.db.users.push({ id: `c${k}`, app_metadata: { discord_id: `3000000000000${String(k).padStart(5, "0")}` } }));
  return w;
}

test("a long list is split under 2,000 characters, each part allowing only its own tags", async () => {
  const w = crowd();
  const reply = await w.run();
  const parts = w.bodies().slice(1);
  assert.ok(parts.length >= 2, String(parts.length));
  for (const p of parts) {
    assert.ok(p.content.length <= 2000);
    assert.deepEqual(p.allowed_mentions.users, [...p.content.matchAll(/<@(\d+)>/g)].map((m) => m[1]));
  }
  assert.equal(parts.flatMap((p) => p.allowed_mentions.users).length, 150);
  assert.match(reply, /Not redeemed: tagged 150 members/);
});

test("one part of several failing says how many went out and who was tagged", async () => {
  const w = crowd();
  answerPost(w, 3, () => json({}, 500));
  const reply = await w.run();
  const reached = w.bodies()[1].allowed_mentions.users.length;
  assert.match(reply, new RegExp(`Not redeemed: only 1 of \\d+ parts went out \\(${reached} of 150 tags sent\\)`));
  assert.match(reply, /Not confirmed as posted: the rest of "Not redeemed"/);
});

test("markdown and pings in names stay as written", async () => {
  const w = world({ event: { title: "__Made__ @everyone" } });
  await w.run();
  assert.match(w.bodies()[0].content, /\\_\\_Made\\_\\_ @everyone/);
  assert.deepEqual(w.bodies()[0].allowed_mentions.parse, []);
});

// ---------- the command itself ----------

const interaction = (w: ReturnType<typeof world>, roles: string[], options: Row[]) =>
  ({ type: 2, application_id: "app", token: "t", guild_id: w.guild, data: { name: "redeemalert", options }, member: { roles, user: { id: "admin-1", username: "admin" } } }) as unknown as Interaction;

test("/redeemalert is for league admins only, and so is its event box, which lists published events", async () => {
  const w = world();
  w.db.tables.redemption_events.push({ ...w.db.tables.redemption_events[0], id: uuid(8), title: "Secret draft", published_at: null });
  const options = [{ name: "event", value: EVENT, type: 3 }];
  const typed = [{ name: "event", value: "", type: 3, focused: true }];
  assert.match((await runCommand(interaction(w, [], options), "https://example.test")).content!, /admin/);
  assert.equal(w.posts().length, 0);
  assert.deepEqual(await autocomplete(interaction(w, [], typed)), []);
  const choices = await autocomplete(interaction(w, ["role-admin"], typed));
  assert.deepEqual(choices.map((c) => c.value), [EVENT]);
  // an admin's run reaches the command (on the real clock, so only the title is checked)
  assert.match((await runCommand(interaction(w, ["role-admin"], options), "https://example.test")).content!, /Made-up Event/);
});

test("the event box filters by what is typed and never throws", async (t: TestContext) => {
  t.mock.method(console, "error", () => {});
  const ok = { isAdmin: async () => true, events: async () => [evt(), evt({ id: uuid(2), title: "Spin", kind: "wheel" })], now: () => NOW };
  assert.deepEqual(await alertEventChoices({}, "l", "spin", ok), [{ name: "Spin (wheel)", value: uuid(2) }]);
  assert.deepEqual(await alertEventChoices({}, "l", "", { ...ok, events: async () => { throw new Error("down"); } }), []);
});

test("/redeemalert is registered and answers privately", () => {
  const c = COMMANDS.find((x) => x.name === "redeemalert") as { description: string; options: { required: boolean; autocomplete: boolean }[] };
  assert.ok(c.description.startsWith("Admins:") && c.description.length <= 100);
  assert.deepEqual(c.options.map((o) => [o.required, o.autocomplete]), [[true, true]]);
  assert.match(fs.readFileSync("src/app/api/discord/interactions/route.ts", "utf8"), /const quiet = \[[^\]]*"redeemalert"/);
});

test("the event box never offers a draft, and a use-by before the close ends the asking too", async () => {
  const ok = { isAdmin: async () => true, events: async () => [evt({ publishedAt: null })], now: () => NOW };
  assert.deepEqual(await alertEventChoices({}, "l", "", ok), []);
  const w = world({ event: { use_by: "2027-09-05T00:00:00.000Z" } });
  assert.match(await w.run(), /picking has closed/);
  assert.equal(w.posts().length, 0);
});

test("the alert goes by the league data as storage has it now, not the copy the pages hold", async (t: TestContext) => {
  t.mock.method(console, "error", () => {});
  const w = world();
  await w.run();
  fs.writeFileSync(path.join(process.env.LOCAL_LEAGUE_DATA!, `${w.slug}.json`), "{");
  assert.match(await w.run(), /Nothing was posted: couldn't read the league data/);
  assert.equal(w.posts().length, 2);
});

test("league data without teams, or with no user on any, posts nothing, whether picking is open or closed", async () => {
  const data = smallLeague();
  data.teams = [{ ...data.teams[0], user: "" }];
  const w = world({ data });
  for (const now of [NOW, new Date("2027-09-25T00:00:00.000Z")]) {
    assert.match(await w.run({ now: () => now }), /^Nothing was posted: the league data shows no user on any team\./);
  }
  assert.equal(w.posts().length, 0);
  const none = smallLeague();
  none.teams = [];
  fs.writeFileSync(path.join(process.env.LOCAL_LEAGUE_DATA!, `${w.slug}.json`), JSON.stringify(none));
  const before = w.posts().length;
  assert.match(await w.run(), /Nothing was posted: couldn't read the league data/);
  assert.equal(w.posts().length, before);
});

// ---------- teams tied to no site account ----------

/** PIT's user3 has no site account under that name; D3 redeemed all the same. */
function unmatchedWorld() {
  const w = world();
  w.db.tables.ea_connections = w.db.tables.ea_connections.filter((c) => c.user_id !== "u3");
  w.db.tables.redemptions.push({ ...w.db.tables.redemptions[0], id: uuid(302), discord_user_id: D3 });
  return w;
}

test("a team that matches no site account is listed as can't be checked, never as not redeemed", async () => {
  const w = unmatchedWorld();
  const reply = await w.run();
  const missing = w.bodies()[1];
  assert.match(missing.content, /you haven't redeemed yet/);
  assert.ok(missing.content.includes(`<@${D2}>`));
  assert.match(missing.content, /couldn't be matched to a site account, so their redemption can't be checked: connect your EA account on the site\.\n• Pittsburgh Steelers$/);
  assert.doesNotMatch(missing.content, /link Discord/);
  assert.deepEqual(missing.allowed_mentions.users, [D2]);
  assert.match(reply, /Not redeemed: tagged 1 member, listed 1 that couldn't be checked/);
});

test("only unchecked teams left: the message says so, tags nobody and doesn't claim they haven't redeemed", async () => {
  const w = unmatchedWorld();
  w.db.tables.redemptions.push({ ...w.db.tables.redemptions[0], id: uuid(303), discord_user_id: D2 });
  const reply = await w.run();
  const last = w.bodies().at(-1)!;
  assert.match(last.content, /redemption check/);
  assert.doesNotMatch(last.content, /you haven't redeemed/);
  assert.deepEqual(last.allowed_mentions, { parse: [], roles: [], users: [] });
  assert.match(reply, /Not redeemed: tagged nobody, listed 1 that couldn't be checked/);
  assert.match(await w.run({ now: () => new Date("2027-09-25T00:00:00.000Z") }), /\(0 managers without a pick, 1 that couldn't be checked\)/);
});

// ---------- team roles ----------

/** The server's roles: one per team named here, beside the Admin role. */
const ROLE: Record<string, { id: string; name: string }> = {
  CAR: { id: "800000000000000001", name: "Panthers" }, LA: { id: "800000000000000002", name: "Los Angeles Rams" },
  PIT: { id: "800000000000000003", name: "PIT" }, MIA: { id: "800000000000000004", name: "Dolphins" },
};
const giveRoles = (w: ReturnType<typeof world>, ...abbrs: string[]) => { w.discord.roles.push(...abbrs.map((a) => ROLE[a])); };
const roleTag = (abbr: string) => `<@&${ROLE[abbr].id}>`;
const lookups = (w: ReturnType<typeof world>) => w.discord.sent("GET", /\/members\//).map((c) => c.path.split("/").at(-1));
/** D3 holds these teams' roles (every other member: none). */
const holdsRoles = (w: ReturnType<typeof world>, ...abbrs: string[]) => {
  w.discord.on = (method, path) => (method === "GET" && path.endsWith(`/members/${D3}`) ? json({ roles: abbrs.map((a) => ROLE[a].id) }) : undefined);
};

test("a team with a role is tagged by it, not by its manager, linked or not; one without falls back to the member, else the name", async () => {
  const w = world();
  giveRoles(w, "LA", "MIA");
  const reply = await w.run();
  const missing = w.bodies()[1];
  assert.ok(missing.content.includes(roleTag("LA")), missing.content);
  assert.ok(!missing.content.includes(D2) && !missing.content.includes(roleTag("MIA")) && !missing.content.includes(roleTag("CAR")), missing.content);
  assert.match(missing.content, /link Discord on the site to be tagged\):\n• Pittsburgh Steelers$/);
  assert.deepEqual(missing.allowed_mentions, { parse: [], roles: [ROLE.LA.id], users: [] });
  assert.match(reply, /Not redeemed: tagged 1 team role, named 1 by team \(no linked Discord\)/);
  // unused items still tag their holder
  assert.deepEqual(w.bodies()[0].allowed_mentions, { parse: [], roles: [], users: [D1] });
  assert.equal(lookups(w).length, 0);

  const both = world();
  giveRoles(both, "PIT");
  const said = await both.run();
  assert.deepEqual(both.bodies()[1].allowed_mentions, { parse: [], roles: [ROLE.PIT.id], users: [D2] });
  assert.doesNotMatch(both.bodies()[1].content, /Steelers|link Discord/);
  assert.match(said, /Not redeemed: tagged 1 team role and 1 member$/m);
});

for (const [how, answer] of [["refused", () => json({ message: "Missing Access" }, 403)], ["timing out", () => "throw" as const]] as const) {
  test(`the roles call ${how}: members are tagged instead, and the reply says so`, async () => {
    const w = world();
    giveRoles(w, "LA");
    w.discord.on = (method, path) => (method === "GET" && path.endsWith("/roles") ? answer() : undefined);
    const reply = await w.run();
    assert.deepEqual(w.bodies()[1].allowed_mentions, { parse: [], roles: [], users: [D2] });
    assert.match(reply, /The server's team roles couldn't be read, so members were tagged instead\./);
    assert.match(reply, /Not redeemed: tagged 1 member/);
  });
}

test("the roles call never answering is given up on, and members are tagged", async () => {
  const w = world();
  await w.run({ roles: () => new Promise<never>(() => {}), roleMs: 20 });
  assert.deepEqual(w.bodies()[1].allowed_mentions, { parse: [], roles: [], users: [D2] });
});

test("an unmatched team is settled by a pick holder who has its role: not listed, and nobody is looked up twice", async () => {
  const w = unmatchedWorld();
  giveRoles(w, "LA", "PIT");
  holdsRoles(w, "PIT");
  const reply = await w.run();
  const missing = w.bodies()[1];
  assert.deepEqual(missing.allowed_mentions, { parse: [], roles: [ROLE.LA.id], users: [] });
  assert.doesNotMatch(missing.content, /Steelers|couldn't be checked|ignore this/);
  assert.ok(!missing.content.includes(roleTag("PIT")), missing.content);
  assert.deepEqual(lookups(w), [D3]);
  assert.doesNotMatch(reply, /checked/);
});

test("the only open team settled by a role: every manager has redeemed", async () => {
  const w = unmatchedWorld();
  w.db.tables.redemptions.push({ ...w.db.tables.redemptions[0], id: uuid(303), discord_user_id: D2 });
  giveRoles(w, "PIT");
  holdsRoles(w, "PIT");
  const reply = await w.run();
  assert.equal(w.posts().length, 1); // the unused items
  assert.match(reply, /every manager has redeemed/);
});

test("an unmatched team nothing settles is tagged by its role, with the ignore note", async () => {
  const w = unmatchedWorld();
  giveRoles(w, "PIT");
  const reply = await w.run();
  const missing = w.bodies()[1];
  assert.ok(missing.content.includes(`${roleTag("PIT")} (if you've already redeemed, ignore this)`), missing.content);
  assert.match(missing.content, /These couldn't be checked: connect your EA account on the site/);
  assert.doesNotMatch(missing.content, /Steelers/);
  assert.deepEqual(missing.allowed_mentions, { parse: [], roles: [ROLE.PIT.id], users: [D2] });
  assert.deepEqual(lookups(w), [D3]);
  assert.match(reply, /1 team of those told to ignore it if already redeemed/);
  assert.doesNotMatch(reply, /Couldn't check the roles/);
});

/** Nothing is left of this pick, so the unused items' message has no reason to look its holder up. */
const usedUp = (w: ReturnType<typeof world>, redemptionId: string) => {
  w.db.tables.redemption_uses.push(...[[STEROID, 2], [OTA, 1]].map(([item, qty], n) => ({ ...w.db.tables.redemption_uses[0], redemption_id: redemptionId, option_item_id: item, qty, message_id: `${redemptionId}-${n}` })));
};

test("no team is unmatched, or none of them has a role: no member is looked up", async () => {
  const w = world();
  giveRoles(w, "LA");
  w.db.tables.redemptions.push({ ...w.db.tables.redemptions[0], id: uuid(302), discord_user_id: D3 });
  usedUp(w, uuid(302));
  await w.run();
  const u = unmatchedWorld();
  giveRoles(u, "LA");
  usedUp(u, uuid(302));
  await u.run();
  assert.deepEqual([...lookups(w), ...lookups(u)], []);
  assert.match(u.bodies()[1].content, /couldn't be matched to a site account[^\n]*\n• Pittsburgh Steelers$/);
});

for (const [how, answer] of [["404", () => json({ message: "Unknown Member" }, 404)], ["a timeout", () => "throw" as const]] as const) {
  test(`a pick holder who can't be read (${how}) leaves the team unsettled, and the reply counts them`, async () => {
    const w = unmatchedWorld();
    giveRoles(w, "PIT");
    w.discord.on = (method, path) => (method === "GET" && path.includes("/members/") ? answer() : undefined);
    const reply = await w.run();
    assert.ok(w.bodies()[1].content.includes(`${roleTag("PIT")} (if you've already redeemed, ignore this)`));
    assert.match(reply, /Couldn't check the roles of 1 pick holder, so a team that couldn't be checked may have redeemed\./);
  });
}

test("a member who never answers is given up on, and the message still posts", async () => {
  const w = unmatchedWorld();
  giveRoles(w, "PIT");
  w.discord.on = (method, path) => (method === "GET" && path.includes("/members/") ? "hang" : undefined);
  const reply = await w.run({ roleMs: 20 });
  assert.ok(w.bodies()[1].content.includes(roleTag("PIT")));
  assert.match(reply, /the roles of 1 pick holder,/);
});

test("once every open team is settled nobody else is looked up", async () => {
  const w = unmatchedWorld();
  giveRoles(w, "PIT");
  holdsRoles(w, "PIT");
  w.db.tables.redemptions.push({ ...w.db.tables.redemptions[0], id: uuid(304), discord_user_id: "300000000000009999" });
  usedUp(w, uuid(304));
  await w.run();
  assert.deepEqual(lookups(w), [D3]);
});

test("a holder who couldn't be read isn't reported once another holder has settled the team", async () => {
  const w = unmatchedWorld();
  giveRoles(w, "PIT");
  w.db.tables.redemptions.splice(1, 0, { ...w.db.tables.redemptions[0], id: uuid(300), discord_user_id: "300000000000009999" });
  w.discord.on = (method, path) => (method !== "GET" || !path.includes("/members/") ? undefined
    : path.endsWith(`/members/${D3}`) ? json({ roles: [ROLE.PIT.id] }) : json({ message: "Unknown Member" }, 404));
  const reply = await w.run();
  assert.deepEqual(lookups(w), ["300000000000009999", D3]);
  assert.doesNotMatch(reply, /Couldn't check the roles/);
});

/** 60 pick holders who are nobody's manager, and PIT open. */
function crowdOfOthers() {
  const w = unmatchedWorld();
  giveRoles(w, "PIT");
  w.db.tables.redemptions.push(...Array.from({ length: 59 }, (_, k) => ({ ...w.db.tables.redemptions[0], id: uuid(400 + k), discord_user_id: `3000000000000${String(k).padStart(5, "0")}` })));
  return w;
}

test("at most 40 members are looked up, and the rest are counted as unread", async () => {
  const w = crowdOfOthers();
  const reply = await w.run();
  assert.equal(lookups(w).length, 40);
  assert.match(reply, /the roles of 20 pick holders/);
});

test("no member is looked up once the time for it is gone, and the message still posts", async () => {
  const w = crowdOfOthers();
  let t = NOW.getTime();
  // every lookup takes 15 seconds
  w.discord.on = (method, path) => { if (method === "GET" && path.includes("/members/")) t += 15_000; return undefined; };
  const reply = await w.run({ now: () => new Date(t) });
  assert.equal(lookups(w).length, 3);
  assert.match(reply, /the roles of 57 pick holders/);
  assert.ok(w.bodies().at(-1)!.content.includes(roleTag("PIT")));
});

test("a long team-role list is split with the ignore note on every line, and each part's allowed_mentions are its own roles", async () => {
  const w = world();
  const people = await w.deps.people(w.id, w.slug);
  const teams = Array.from({ length: 150 }, (_, k) => ({ ...people.teams[0], id: 1000 + k, name: `Squad${k}`, city: "Made", abbr: `S${k}`, user: `g${k}` }));
  w.discord.roles.push(...teams.map((t, k) => ({ id: `7000000000000${String(k).padStart(5, "0")}`, name: t.name })));
  const managers = teams.map((t) => ({ user: t.user, teams: [{ abbr: t.abbr, name: t.name }], discordId: null, matched: false }));
  await w.run({ people: async () => ({ managers, teams, season: people.season }) });
  const parts = w.bodies().slice(1);
  assert.ok(parts.length > 1);
  const seen: string[] = [];
  for (const p of parts) {
    assert.ok(p.content.length <= 2000);
    const tagged = [...p.content.matchAll(/<@&(\d+)>/g)].map((m) => m[1]);
    assert.deepEqual(p.allowed_mentions.roles, tagged);
    for (const line of p.content.split("\n").filter((l) => l.includes("<@&"))) assert.match(line, /\(if you've already redeemed, ignore this\)$/);
    seen.push(...tagged);
  }
  assert.equal(new Set(seen).size, 150);
});

// ---------- the unused items' tags ----------

const holding = "1 × Steroid, 1 × OTA-XL", whole = "2 × Steroid, 1 × OTA-XL";
const linesOf = (content: string) => content.split("\n").slice(3);
const closed = () => new Date("2027-09-25T00:00:00.000Z");
/** D3 redeemed too, and is nobody's manager. */
function formerWorld(o: Parameters<typeof world>[0] = {}) {
  const w = world(o);
  w.db.tables.redemptions.push({ ...w.db.tables.redemptions[0], id: uuid(302), discord_user_id: D3 });
  return w;
}

test("unused items: a manager's team role is tagged, not the manager, and nobody is looked up", async () => {
  const w = world();
  giveRoles(w, "CAR");
  const reply = await w.run({ now: closed });
  const [unused] = w.bodies();
  assert.deepEqual(linesOf(unused.content), [`• ${roleTag("CAR")}: ${holding}`]);
  assert.ok(unused.content.includes(`Use them by <t:${secs(USE_BY)}:f>`), unused.content);
  assert.deepEqual(unused.allowed_mentions, { parse: [], roles: [ROLE.CAR.id], users: [] });
  assert.match(reply, /Unused items: tagged 1 team role$/m);
  assert.deepEqual(lookups(w), []);
});

test("unused items: a wheel's rewards tag the holder's team role too", async () => {
  const w = world({ event: WHEEL });
  giveRoles(w, "CAR");
  await w.run();
  assert.deepEqual(w.bodies()[0].allowed_mentions, { parse: [], roles: [ROLE.CAR.id], users: [] });
});

test("unused items: a holder who is nobody's manager is placed by the one team role they have", async () => {
  const w = formerWorld();
  giveRoles(w, "CAR", "PIT");
  w.discord.on = (method, path) => (method === "GET" && path.endsWith(`/members/${D3}`) ? json({ roles: ["role-admin", ROLE.PIT.id] }) : undefined);
  const reply = await w.run({ now: closed });
  const [unused] = w.bodies();
  assert.deepEqual(linesOf(unused.content), [`• ${roleTag("CAR")}: ${holding}`, `• ${roleTag("PIT")}: ${whole}`]);
  assert.deepEqual(unused.allowed_mentions, { parse: [], roles: [ROLE.CAR.id, ROLE.PIT.id], users: [] });
  assert.match(reply, /Unused items: tagged 2 team roles$/m);
  assert.deepEqual(lookups(w), [D3]);
});

test("unused items: a team with no role, or a holder on no team or with two team roles, is tagged as the member", async () => {
  for (const held of [["role-admin"], [ROLE.PIT.id, ROLE.MIA.id]]) {
    const w = formerWorld();
    giveRoles(w, "PIT", "MIA");
    w.discord.on = (method, path) => (method === "GET" && path.includes("/members/") ? json({ roles: held }) : undefined);
    const reply = await w.run({ now: closed });
    const [unused] = w.bodies();
    assert.deepEqual(linesOf(unused.content), [`• <@${D1}>: ${holding}`, `• <@${D3}>: ${whole}`]);
    assert.deepEqual(unused.allowed_mentions, { parse: [], roles: [], users: [D1, D3] });
    assert.match(reply, /Unused items: tagged 2 members$/m);
    // the manager is placed by the league data, so their own roles aren't asked for
    assert.deepEqual(lookups(w), [D3]);
  }
});

test("unused items: when no team has a role, no member is looked up", async () => {
  const w = formerWorld();
  await w.run({ now: closed });
  assert.deepEqual(w.bodies()[0].allowed_mentions, { parse: [], roles: [], users: [D1, D3] });
  assert.deepEqual(lookups(w), []);
});

test("unused items: two holders on one team share one role tag, each holding under it; allowed_mentions are exactly what is tagged", async () => {
  const w = formerWorld();
  const D4 = "200000000000000004";
  w.db.tables.redemptions.push({ ...w.db.tables.redemptions[0], id: uuid(303), discord_user_id: D4 });
  giveRoles(w, "CAR");
  w.discord.on = (method, path) => (method === "GET" && path.endsWith(`/members/${D3}`) ? json({ roles: [ROLE.CAR.id] }) : undefined);
  const reply = await w.run({ now: closed });
  const [unused] = w.bodies();
  assert.deepEqual(linesOf(unused.content), [`• ${roleTag("CAR")}:`, `   ◦ ${holding}`, `   ◦ ${whole}`, `• <@${D4}>: ${whole}`]);
  assert.deepEqual(unused.allowed_mentions, { parse: [], roles: [ROLE.CAR.id], users: [D4] });
  assert.match(reply, /Unused items: tagged 1 team role and 1 member$/m);
});

test("unused items: a manager of two teams has both roles tagged, and a role is allowed only once", async () => {
  const data = smallLeague();
  data.teams[2].user = "user1";
  data.teams[3].user = "";
  const w = formerWorld({ data });
  giveRoles(w, "CAR", "PIT");
  w.discord.on = (method, path) => (method === "GET" && path.endsWith(`/members/${D3}`) ? json({ roles: [ROLE.PIT.id] }) : undefined);
  await w.run({ now: closed });
  const [unused] = w.bodies();
  assert.deepEqual(linesOf(unused.content), [`• ${roleTag("CAR")} ${roleTag("PIT")}: ${holding}`, `• ${roleTag("PIT")}: ${whole}`]);
  assert.deepEqual(unused.allowed_mentions, { parse: [], roles: [ROLE.CAR.id, ROLE.PIT.id], users: [] });
});

for (const [how, answer] of [["404", () => json({ message: "Unknown Member" }, 404)], ["a timeout", () => "throw" as const], ["never answering", () => "hang" as const]] as const) {
  test(`unused items: a holder whose roles can't be read (${how}) is tagged as the member`, async () => {
    const w = formerWorld();
    giveRoles(w, "CAR");
    w.discord.on = (method, path) => (method === "GET" && path.includes("/members/") ? answer() : undefined);
    const reply = await w.run({ now: closed, roleMs: 20 });
    assert.deepEqual(w.bodies()[0].allowed_mentions, { parse: [], roles: [ROLE.CAR.id], users: [D3] });
    assert.match(reply, /Unused items: tagged 1 team role and 1 member$/m);
    assert.deepEqual(lookups(w), [D3]);
  });
}

test("unused items: the roles call failing tags the members and says so, even with no other message", async () => {
  const w = formerWorld();
  giveRoles(w, "CAR");
  w.discord.on = (method, path) => (method === "GET" && path.endsWith("/roles") ? json({}, 500) : undefined);
  const reply = await w.run({ now: closed });
  assert.equal(w.posts().length, 1);
  assert.deepEqual(w.bodies()[0].allowed_mentions, { parse: [], roles: [], users: [D1, D3] });
  assert.equal(reply.match(/team roles couldn't be read, so members were tagged instead/g)?.length, 1, reply);
  assert.deepEqual(lookups(w), []);
});

test("a holder who couldn't be read for one message isn't asked for again for the other", async () => {
  const w = unmatchedWorld();
  giveRoles(w, "PIT");
  w.discord.on = (method, path) => (method === "GET" && path.includes("/members/") ? json({ message: "Unknown Member" }, 404) : undefined);
  await w.run();
  assert.deepEqual(lookups(w), [D3]);
  assert.deepEqual(w.bodies()[0].allowed_mentions.users, [D1, D3]);
});

test("the not-redeemed lookups come first within the run's limit", async () => {
  const w = crowdOfOthers();
  // the oldest pick holder has nothing left, so only the not-redeemed message has a reason to read them; they settle PIT
  usedUp(w, uuid(302));
  holdsRoles(w, "PIT");
  const reply = await w.run();
  assert.equal(lookups(w)[0], D3);
  assert.equal(lookups(w).length, 40);
  assert.ok(!w.bodies().some((b) => b.content.includes("ignore this")), reply);
});

test("unused items: no member is looked up once the time for it is gone", async () => {
  const w = formerWorld();
  giveRoles(w, "CAR");
  let t = closed().getTime();
  w.discord.on = (method, path) => { if (method === "GET" && path.endsWith("/roles")) t += 41_000; return undefined; };
  await w.run({ now: () => new Date(t) });
  assert.deepEqual(lookups(w), []);
  assert.deepEqual(w.bodies()[0].allowed_mentions, { parse: [], roles: [ROLE.CAR.id], users: [D3] });
});

// ---------- the commissioners' marks ----------

const listed = async (activity: Row) => {
  const w = world();
  w.settings().activity = activity;
  const { managers } = await w.deps.people(w.id, w.slug);
  return managers.map((m) => m.teams[0].abbr);
};

test("a team a commissioner marked CPU has no manager; a mark that has ended, or is another year's, doesn't count", async () => {
  const cpu = (over: Row) => listed({ season: 2027, admin: { cpu: [{ team: "LA", year: 2027, from: 0, ...over }] } });
  assert.deepEqual(await cpu({}), ["CAR", "PIT"]);
  assert.deepEqual(await cpu({ to: 0 }), ["CAR", "LA", "PIT"]);
  assert.deepEqual(await cpu({ year: 2026 }), ["CAR", "LA", "PIT"]);
});

test("'Left the league' marks under the tracker's key: a renamed user, and a team's changed user", async () => {
  const renamed = { season: 2027, admin: { names: { user2: "Lee" } }, leftLeague: { "2027": ["name:lee"] } };
  assert.deepEqual(await listed(renamed), ["CAR", "PIT"]);
  const changed = { season: 2027, admin: { changes: [{ team: "PIT", year: 2027, week: 0, name: "Newcomer" }] }, leftLeague: { "2027": ["name:newcomer"] } };
  assert.deepEqual(await listed(changed), ["CAR", "LA"]);
  assert.deepEqual(await listed({ season: 2027, leftLeague: { "2027": ["user1"] } }), ["LA", "PIT"]);
  assert.deepEqual(await listed({ season: 2027, leftLeague: { "2026": ["user1"] } }), ["CAR", "LA", "PIT"]);
});

test("a week deadline is said as the advance, not a date, for those who haven't redeemed", async () => {
  const w = world({ event: { use_by: null, closes_at: "9999-01-01T00:00:00.000Z", use_by_season: 2027, use_by_super_bowl: false, use_by_seen: { week: 5 } } });
  await w.run({ now: () => NOW });
  const missing = w.bodies().at(-1)!.content;
  assert.ok(missing.includes("Redeem by the advance out of Week 5 (2027 season)"), missing);
  assert.doesNotMatch(missing, /9999|<t:/);
});

for (const [kind, over, stage, week, words] of [
  ["Super Bowl", { use_by_super_bowl: true }, 2, 0, "the advance after the Super Bowl"],
  ["week", { use_by_super_bowl: false, use_by_seen: { week: 5 } }, 1, 5, "the advance out of Week 5"],
] as const) {
  const event = { use_by: null, closes_at: "9999-01-01T00:00:00.000Z", use_by_season: 2027, ...over };

  test(`${kind}: once the synced league is past the advance, before the stamp, nobody is asked to redeem`, async () => {
    const data = smallLeague();
    data.teams[3].user = "";
    data.season = { ...data.season, stage, week };
    const w = world({ event, data });
    const reply = await w.run();
    assert.equal(w.posts().length, 0, reply); // the unused items have expired too
    assert.match(reply, /picking has closed, so nobody can redeem any more/);
    assert.match(reply, /nobody holds an item from this event that can still be used/);
  });

  test(`${kind}: league data that can't say whether the advance has happened: nothing is posted`, async () => {
    const w = world({ event });
    const reply = await w.run({ people: async (id, slug) => ({ ...(await w.deps.people(id, slug)), season: null }) });
    assert.equal(w.posts().length, 0, reply);
    assert.ok(reply.startsWith("Nothing was posted: couldn't read the league data") && reply.includes(words), reply);
  });
}
