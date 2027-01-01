// The draft channels: every order of the steps (channels set up, date set and moved, answers, the saved pick order, a
// traded pick, the reminder times, the start, the draft sync, the recap, a team's user changing, a setting changing) and
// every way a Discord call or a save can fail. Fake Discord and league (fixtures/draftWorld.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  cleanSettings, draftAnswer, draftChannelsCmd, draftCron, draftTap, draftView, saveDraftOrder, saveDraftSettings, setDraftDate, setDraftDateFromPanel,
} from "../src/lib/discord/draft";
import { runDraft, type RunFrom } from "../src/lib/discord/draftRun";
import { buildBoard, trackerChanges } from "../src/lib/draft/board";
import { classArrived, draftDue, draftYearFor, easternBoxes, hasStarted, reminderDue, rookieBase, timesLine } from "../src/lib/draft/state";
import { parseEasternWhen } from "../src/lib/kickoff";
import { BOARD_FOOT } from "../src/lib/discord/draftImage";
import { pickId } from "../src/lib/league/picks";
import { draftOrder, roundOrder } from "../src/lib/league/playoffs";
import { settingsOnNewTeamIds } from "../worker/renumber";
import { arrive, drafted, DRAFT_AT, draftWorld, GUILD, MEMBER_ROLE, MIN, START_NOW, type Mode, type World } from "./fixtures/draftWorld";

// quiet: the code logs each failure it rides over
console.error = () => {};

const START = Date.parse(DRAFT_AT);
const at = (w: World, minutesBefore: number) => { w.now = START - minutesBefore * MIN; };
const run = (w: World, from: RunFrom = "cron") => runDraft("test", { from }, w.deps);
/** The draft step of /draftsync: the only run that starts posting the classes. */
const draftsync = (w: World) => run(w, "draftsync");
const setUp = (w: World) => draftChannelsCmd("test", false, w.deps);
const setDate = (w: World, date = "4/20", time = "8pm") => setDraftDate("test", date, time, w.deps);
/** Channels set up and the date set, days ahead. */
async function ready(settings: Record<string, unknown> = {}) {
  const w = draftWorld(settings);
  await setUp(w);
  await setDate(w);
  return w;
}
const user = (w: World, id: string, abbr: string) => { w.linked[id] = [abbr]; w.members[id] = []; return { id, roles: [] as string[] }; };
async function press(w: World, id: string, a: "in" | "out", abbr = "BUF") {
  const r = await draftAnswer("test", a, w.state().seq ?? 0, user(w, id, abbr), GUILD, w.deps);
  if (r.saved) await run(w, "button");
  return r;
}
const owners = (w: World, changes: Record<string, number> = {}) => {
  const b = buildBoard(w.data, { year: 2029, ledger: { picks: w.trades } as never, state: w.state(), activity: null });
  return { ...Object.fromEntries(b.rounds.flat().map((r) => [r.key, r.owner.id])), ...changes };
};
const save = (w: World, changes: Record<string, number> = {}, skips: Record<string, boolean> = {}) =>
  saveDraftOrder("test", { year: 2029, seenAt: w.state().verified?.at ?? "", owners: owners(w, changes), skips }, { id: "site-admin", name: "Commish" }, w.deps);
/** A pick traded on the site: team `orig`'s pick of `round` now belongs to `owner`. */
const trade = (w: World, round: number, orig: number, owner: number) => w.trades.set(pickId(2029, round, orig), { owner });
const ownerOn = (w: World, round: number, orig: number) => w.drawn.at(-1)!.rounds[round - 1].find((r) => r.orig.id === orig)!.owner.id;
const reminders = (w: World, label: string) => w.said("draft", label).length;
const snapshot = (w: World) => JSON.stringify([w.channels.map((c) => [c.name, c.messages]), w.events]);

// ---------- setting up ----------

test("setup with no date: three bot-only channels, the post and the full board, no tag, no event, no buttons, no skips", async () => {
  const w = draftWorld({ draft: { opts: { attend: false } } });
  const reply = await setUp(w);
  assert.match(reply, /No date is set yet, so nobody was tagged/);
  assert.deepEqual(w.channels.filter((c) => c.type === 0).map((c) => c.name), ["draft", "draftskips", "draftrecap"]);
  for (const c of w.channels.filter((c) => c.type === 0)) {
    const everyone = c.permission_overwrites!.find((o) => o.id === GUILD)!;
    assert.ok(BigInt(everyone.deny) & BigInt(1 << 11), `${c.name}: members can't post`);
  }
  assert.equal(w.messages("draft").length, 1);
  const post = w.messages("draft")[0];
  assert.match(post.content, /2029 draft\*\*: the date isn't set yet/);
  assert.deepEqual(post.components, []);
  assert.equal(w.pings().length, 0);
  assert.equal(w.events.length, 0);
  assert.equal(w.messages("draftskips").length, 1);
  assert.equal(w.messages("draftskips")[0].files!.length, 7);
  const rows = w.drawn.at(-1)!.rounds;
  assert.deepEqual(rows.map((r) => r.length), [32, 32, 32, 32, 32, 32, 32]);
  assert.equal(rows.flat().filter((r) => r.mark === "skip").length, 0);
  assert.equal(rows.flat().filter((r) => r.mark === "cpu").length, 24 * 7);
});

test("setup again makes and posts nothing new", async () => {
  const w = await ready();
  const before = snapshot(w);
  await setUp(w);
  await run(w, "sync");
  assert.equal(snapshot(w), before);
});

test("date set before the channels: nothing posted until /draftchannels, which posts, tags once and makes the event", async () => {
  const w = draftWorld();
  const r = await setDate(w);
  assert.match(r.message, /Run \/draftchannels/);
  assert.equal(w.channels.length, 0);
  assert.equal(w.events.length, 0);
  await setUp(w);
  assert.equal(w.pings().length, 1);
  assert.equal(w.events.length, 1);
  assert.equal(w.messages("draft")[0].components![0].components.length, 2);
});

test("setup needs a linked server, and Remove deletes the channels and the event but keeps the date and settings", async () => {
  const w = await ready();
  const reply = await draftChannelsCmd("test", true, w.deps);
  assert.match(reply, /removed/);
  assert.equal(w.channels.length, 0);
  assert.equal(w.events.length, 0);
  assert.equal(w.state().at, DRAFT_AT);
  assert.equal(w.state().draftId, undefined);
  await run(w);
  assert.equal(w.channels.length, 0);
  w.lg.settings.discord = {};
  assert.match(await setUp(w), /linked to a Discord server/);
});

test("a channel found by name in the category is used with its permissions left alone, and Remove leaves it", async () => {
  const w = draftWorld();
  w.channels.push({ id: "1", name: "Draft", type: 4, messages: [] }, { id: "2", name: "draft", type: 0, parent_id: "1", messages: [] });
  await setUp(w);
  assert.equal(w.state().draftId, "2");
  assert.ok(!w.calls.includes("PATCH /channels/2"));
  await setUp(w); // a second run still leaves its permissions alone
  assert.ok(!w.calls.includes("PATCH /channels/2"));
  await draftChannelsCmd("test", true, w.deps);
  assert.ok(w.channels.some((c) => c.id === "2"));
});

test("ids saved for another server are ignored until /draftchannels sets this one up, which tells the new members", async () => {
  const w = await ready();
  w.lg.settings.discord = { guildId: "910000" };
  const before = w.calls.length;
  await run(w, "sync");
  assert.equal(w.calls.length, before);
  w.channels = [];
  w.events = [];
  await setUp(w);
  assert.equal(w.state().guildId, "910000");
  assert.equal(w.said("draft", "**2029 draft**:").length, 1);
  assert.equal(w.said("draft", "is set").length, 1);
  assert.equal(w.events.length, 1);
});

test("someone else's message with the same words is never taken for the bot's own", async () => {
  const w = await ready();
  at(w, 9);
  w.fail((m, _p, b) => m === "POST" && String(b.content).includes("10-minute"), "timeout");
  await run(w);
  const core = `10-minute reminder: the 2029 draft starts <t:${START / 1000}:R>`;
  w.messages("draft").push({ id: "1", content: core, timestamp: new Date(w.now).toISOString(), author: { id: "someone" } });
  await run(w);
  assert.equal(w.messages("draft").filter((m) => m.author.id !== "someone" && m.content.includes(core)).length, 1);
});

test("an older message of the bot's with the same words isn't taken for the one just sent", async () => {
  const w = await ready();
  await setDate(w, "4/22");
  await setDate(w);
  w.fail((m, _p, b) => m === "POST" && String(b.content).includes("New draft time"), "timeout");
  w.now += 10 * MIN;
  await setDate(w, "4/22"); // the same words as the first move to the 22nd
  await run(w);
  assert.equal(w.said("draft", "New draft time: **Sun, Apr 22").length, 2);
});

// ---------- the date ----------

test("first date: the post is edited, one tag line, one event at that time; running again adds nothing", async () => {
  const w = draftWorld();
  await setUp(w);
  const r = await setDate(w);
  assert.match(r.message, /Fri, Apr 20, 8:00 PM ET/);
  assert.equal(w.pings().length, 1);
  assert.match(w.pings()[0].content, /The 2029 draft is set: \*\*Fri, Apr 20/);
  assert.match(w.messages("draft")[0].content, /8:00 PM ET/);
  assert.equal(w.events.length, 1);
  assert.equal(w.events[0].scheduled_start_time, DRAFT_AT);
  const before = snapshot(w);
  await run(w);
  await run(w, "sync");
  await setDate(w);
  assert.equal(snapshot(w), before);
});

test("moving the date edits the post and event, tags once more with the new time, and keeps the answers", async () => {
  const w = await ready();
  await press(w, "u1", "out");
  await setDate(w, "4/22", "9pm");
  assert.equal(w.pings().length, 2);
  assert.match(w.pings()[1].content, /New draft time: \*\*.*9:00 PM ET/);
  assert.equal(w.events.length, 1);
  assert.equal(w.events[0].scheduled_start_time, "2029-04-23T01:00:00.000Z");
  assert.match(w.messages("draft")[0].content, /9:00 PM ET/);
  assert.equal(w.state().answers!["1"].a, "out");
  // and back again: told again, once
  await setDate(w);
  await run(w);
  assert.equal(w.pings().length, 3);
  assert.match(w.pings()[2].content, /New draft time: \*\*.*8:00 PM ET/);
});

test("a date in the past or unreadable is refused", async () => {
  const w = draftWorld();
  for (const [d, t] of [["3/1/2029", "8pm"], ["2029-03-01", "8pm"], ["soon", "8pm"], ["4/20", "late"]]) assert.equal((await setDate(w, d, t)).ok, false, `${d} ${t}`);
  assert.equal(w.state().at, undefined);
});

test("Eastern dates and times, in and out of daylight saving", () => {
  assert.equal(parseEasternWhen("4/20", "8pm", START_NOW)!.toISOString(), DRAFT_AT);
  assert.equal(parseEasternWhen("2030-01-16", "20:30", START_NOW)!.toISOString(), "2030-01-17T01:30:00.000Z");
  assert.equal(parseEasternWhen("apr 20", "8", START_NOW)!.toISOString(), DRAFT_AT);
  assert.equal(parseEasternWhen("4/20", "09:00", START_NOW)!.toISOString(), "2029-04-20T13:00:00.000Z");
  assert.equal(parseEasternWhen("4/20", "25:00", START_NOW), null);
  assert.deepEqual(easternBoxes(DRAFT_AT), { date: "2029-04-20", time: "20:00" });
});

// ---------- answers ----------

test("Missing skips every pick that team owns, Attending takes it back", async () => {
  const w = await ready();
  trade(w, 2, 20, 1); // BUF also holds CPU team 20's second
  await run(w, "sync");
  const out = await press(w, "u1", "out");
  assert.match(out.message, /Missing\*\* for BUF/);
  assert.equal(w.rows(1).length, 8);
  assert.ok(w.rows(1).every((r) => r.mark === "skip"));
  assert.ok(w.rows(2).every((r) => r.mark === ""));
  await press(w, "u1", "in");
  assert.ok(w.rows(1).every((r) => r.mark === ""));
});

test("only someone running a team can answer: a link, or one team role", async () => {
  const w = await ready();
  const seq = w.state().seq ?? 0;
  const answer = (who: { id: string; roles: string[] }) => draftAnswer("test", "out", seq, who, GUILD, w.deps);
  assert.match((await answer({ id: "x", roles: [MEMBER_ROLE] })).message, /Only people running a team/);
  assert.match((await answer({ id: "x", roles: ["70011", "70012"] })).message, /more than one team's role/);
  // a CPU team's abbreviation on an account counts for nothing
  w.linked.y = ["TB"];
  assert.match((await answer({ id: "y", roles: [] })).message, /Only people running a team/);
  assert.equal(w.state().answers, undefined);
  assert.equal((await answer({ id: "z", roles: ["70012"] })).saved, true);
  assert.equal(w.state().answers!["2"].abbr, "MIA");
});

test("buttons: no date, an earlier draft's post, another server and after the start are all refused", async () => {
  const w = draftWorld();
  await setUp(w);
  assert.match((await press(w, "u1", "out")).message, /date isn't set yet/);
  await setDate(w);
  assert.match((await draftAnswer("test", "out", 7, user(w, "u1", "BUF"), GUILD, w.deps)).message, /earlier draft/);
  assert.match((await draftAnswer("test", "out", 0, user(w, "u1", "BUF"), "123", w.deps)).message, /isn't linked here/);
  at(w, 0);
  assert.match((await press(w, "u1", "out")).message, /has started/);
  assert.equal(w.state().answers, undefined);
});

test("a press that was made before the start but saved after it is refused", async () => {
  const w = await ready();
  w.deps.linked = async () => { at(w, 0); return ["BUF"]; };
  const r = await draftAnswer("test", "out", 0, { id: "u1", roles: [] }, GUILD, w.deps);
  assert.equal(r.saved, false);
  assert.equal(w.state().answers, undefined);
});

test("the buttons' ids work through draftTap, and a bad one says where to press", async () => {
  const w = await ready();
  const id = w.messages("draft")[0].components![0].components[1].custom_id;
  const r = await draftTap(id, user(w, "u1", "BUF"), GUILD, w.deps);
  assert.equal(r.slug, "test");
  assert.equal(w.state().answers!["1"].a, "out");
  assert.match((await draftTap("dr|maybe|test|0", user(w, "u1", "BUF"), GUILD, w.deps)).reply, /Press the button/);
});

test("a team's new in-game user starts over as attending", async () => {
  const w = await ready();
  await press(w, "u1", "out");
  w.data.teams[0].user = "SomeoneNew";
  await run(w, "sync");
  assert.deepEqual(w.state().answers, {});
  assert.ok(w.rows(1).every((r) => r.mark === ""));
});

test("a member who left or lost the team loses the Missing answer; a failed lookup keeps it", async () => {
  const w = await ready();
  await press(w, "u1", "out");
  w.fail((m, p) => p.endsWith("/members/u1"), "500");
  await run(w, "sync");
  assert.equal(w.state().answers!["1"].a, "out");
  w.linked.u1 = []; // unlinked, but still holding the team's role
  w.members.u1 = ["70011"];
  await run(w, "sync");
  assert.equal(w.state().answers!["1"].a, "out");
  w.members.u1 = [];
  await run(w, "sync");
  assert.deepEqual(w.state().answers, {});
  await press(w, "u9", "out", "MIA");
  delete w.members.u9;
  await run(w, "sync");
  assert.deepEqual(w.state().answers, {});
});

// ---------- the reminders (the start and each reminder time are deadlines) ----------

test("reminders: never early, each once, listing who is Missing at that moment, none after the start", async () => {
  const w = await ready();
  await press(w, "u1", "out");
  at(w, 61); await run(w);
  assert.equal(reminders(w, "reminder:"), 0);
  at(w, 60); await run(w);
  assert.equal(reminders(w, "1-hour reminder"), 1);
  assert.match(w.said("draft", "1-hour reminder")[0].content, /Missing, so their picks are simmed: <@u1> \(BUF\)/);
  assert.ok(w.said("draft", "1-hour reminder")[0].allowed_mentions!.roles!.includes(MEMBER_ROLE));
  at(w, 55); await run(w); await run(w, "sync");
  assert.equal(reminders(w, "1-hour reminder"), 1);
  // between the two: another team drops out, the first comes back
  await press(w, "u2", "out", "MIA");
  await press(w, "u1", "in");
  at(w, 11); await run(w);
  assert.equal(reminders(w, "10-minute reminder"), 0);
  at(w, 8); await run(w); await run(w);
  assert.equal(reminders(w, "10-minute reminder"), 1);
  assert.match(w.said("draft", "10-minute reminder")[0].content, /simmed: <@u2> \(MIA\)$/m);
  at(w, -1); await run(w); await run(w, "sync");
  assert.equal(w.said("draft", "reminder:").length, 2);
  assert.equal(w.pings().length, 3); // the date, and the two reminders
});

test("a cron that was away only sends the reminder that still says something, and none once it has started", async () => {
  const late = await ready();
  at(late, 7); await run(late);
  assert.equal(reminders(late, "1-hour reminder"), 0);
  assert.equal(reminders(late, "10-minute reminder"), 1);
  const gone = await ready();
  at(gone, 0); await run(gone);
  assert.equal(reminders(gone, "reminder:"), 0);
});

test("a date set inside a reminder's time doesn't send that reminder", async () => {
  const w = draftWorld();
  await setUp(w);
  at(w, 30);
  await setDate(w);
  await run(w);
  assert.equal(reminders(w, "1-hour reminder"), 0);
  at(w, 9); await run(w);
  assert.equal(reminders(w, "10-minute reminder"), 1);
  const soon = draftWorld();
  await setUp(soon);
  at(soon, 5);
  await setDate(soon);
  await run(soon);
  assert.equal(reminders(soon, "reminder:"), 0);
  assert.equal(soon.pings().length, 1);
});

test("a tag that only goes out late stands in for a reminder whose time passed meanwhile", async () => {
  const w = draftWorld();
  await setUp(w);
  w.fail((m, p, b) => m === "POST" && String(b.content).includes("is set"), "403");
  await setDate(w);
  at(w, 45);
  await run(w);
  assert.equal(w.pings().length, 1);
  assert.equal(reminders(w, "1-hour reminder"), 0);
});

test("moving the date: the new time gets its own reminders, and one already past for it is not sent", async () => {
  const w = await ready();
  at(w, 60); await run(w);
  await setDate(w, "4/21", "8pm"); // a day later
  w.now = START + 1440 * MIN - 60 * MIN; await run(w);
  assert.equal(reminders(w, "1-hour reminder"), 2);
  // moved to 30 minutes from now: no 1-hour reminder for it
  w.now = START + 2880 * MIN - 30 * MIN;
  await setDate(w, "4/22", "8pm");
  await run(w);
  assert.equal(reminders(w, "1-hour reminder"), 2);
  w.now = START + 2880 * MIN - 9 * MIN; await run(w);
  assert.equal(reminders(w, "10-minute reminder"), 1);
});

test("a date moved away and back doesn't repeat a reminder already sent for it", async () => {
  const w = await ready();
  at(w, 60); await run(w);
  await setDate(w, "4/21", "8pm");
  await setDate(w);
  at(w, 50); await run(w);
  assert.equal(reminders(w, "1-hour reminder"), 1);
});

test("after the start a new date still works: a new event, a new tag, buttons open again", async () => {
  const w = await ready();
  at(w, -30);
  await setDate(w, "4/25", "8pm");
  assert.equal(w.pings().length, 2);
  assert.equal(w.events.at(-1)!.scheduled_start_time, "2029-04-26T00:00:00.000Z");
  assert.equal((await press(w, "u1", "out")).saved, true);
});

// ---------- settings ----------

test("settings: only sensible values are taken", () => {
  for (const bad of [{ reminders: [1, 2, 3] }, { reminders: [0] }, { reminders: [1.5] }, { reminders: "60" }, { tag: "@everyone" }, { event: "yes" }, { times: [120] }, { times: [130, 0, 0, 0, 0, 0, 0] }, { times: [20, 0, 0, 0, 0, 0, 0] }]) {
    assert.ok("error" in cleanSettings(bad), JSON.stringify(bad));
  }
  assert.ok("opts" in cleanSettings({ reminders: [15, 120, 15].slice(0, 2), times: [120, 90, 90, 60, 60, 0, 0], tag: "none", attend: false }));
  assert.equal(timesLine([120, 90, 90, 60, 60, 0, 0]), "R1 2:00 · R2-3 1:30 · R4-5 1:00 · R6-7 simmed");
});

test("time per pick: in the post and on the board, a simmed round marked, with no new tag", async () => {
  const w = await ready();
  assert.match(w.messages("draft")[0].content, /Time per pick: R1-7 2:00/);
  await saveDraftSettings("test", { times: [120, 90, 90, 60, 60, 0, 0] }, w.deps);
  assert.match(w.messages("draft")[0].content, /R1 2:00 · R2-3 1:30 · R4-5 1:00 · R6-7 simmed/);
  assert.equal(w.pings().length, 1);
  const rounds = w.drawn.at(-1)!.rounds;
  assert.ok(rounds[5].every((r) => r.mark === "sim") && rounds[6].every((r) => r.mark === "sim"));
  assert.ok(rounds[4].every((r) => r.mark !== "sim"));
  assert.deepEqual(w.drawn.at(-1)!.times, [120, 90, 90, 60, 60, 0, 0]);
});

test("the reminders are the league's: none, its own times, and one added after its time isn't sent", async () => {
  const none = await ready();
  await saveDraftSettings("test", { reminders: [] }, none.deps);
  at(none, 5); await run(none);
  assert.equal(reminders(none, "reminder:"), 0);

  const own = await ready();
  await saveDraftSettings("test", { reminders: [1440, 15] }, own.deps);
  at(own, 1440); await run(own);
  assert.equal(reminders(own, "1-day reminder"), 1);
  at(own, 60); await run(own);
  at(own, 15); await run(own);
  assert.equal(reminders(own, "15-minute reminder"), 1);
  assert.equal(reminders(own, "1-hour reminder"), 0);

  const added = await ready();
  await saveDraftSettings("test", { reminders: [] }, added.deps);
  at(added, 30);
  await saveDraftSettings("test", { reminders: [60, 10] }, added.deps);
  await run(added);
  assert.equal(reminders(added, "1-hour reminder"), 0);
  at(added, 10); await run(added);
  assert.equal(reminders(added, "10-minute reminder"), 1);

  // a setting saved between the two doesn't send the first again
  const between = await ready();
  at(between, 60); await run(between);
  await saveDraftSettings("test", { reminders: [60, 10], event: true }, between.deps);
  await run(between);
  assert.equal(reminders(between, "1-hour reminder"), 1);
});

test("who is tagged: nobody, or a role picked; a deleted pick falls back to LeagueMember", async () => {
  const none = draftWorld({ draft: { opts: { tag: "none" } } });
  await setUp(none);
  await setDate(none);
  assert.equal(none.pings().length, 0);
  assert.doesNotMatch(none.said("draft", "is set")[0].content, /<@&/);

  const own = draftWorld({ draft: { opts: { tag: "70012" } } });
  await setUp(own);
  await setDate(own);
  assert.deepEqual(own.said("draft", "is set")[0].allowed_mentions!.roles, ["70012"]);

  const lost = draftWorld({ draft: { opts: { tag: "123456789" } } });
  await setUp(lost);
  const r = await setDate(lost);
  assert.equal(lost.pings().length, 1);
  assert.match(r.message, /isn't in the server any more/);
});

test("the calendar event can be switched off and on", async () => {
  const w = await ready();
  await saveDraftSettings("test", { event: false }, w.deps);
  assert.equal(w.events.length, 0);
  await run(w);
  assert.equal(w.events.length, 0);
  await saveDraftSettings("test", { event: true }, w.deps);
  assert.equal(w.events.length, 1);
});

test("no answer counting as missing: skips only once there's a date, and the reminder lists the silent teams", async () => {
  const w = draftWorld({ draft: { opts: { attend: false } } });
  await setUp(w);
  assert.ok(w.rows(1).every((r) => r.mark === ""));
  await setDate(w);
  assert.ok(w.rows(1).every((r) => r.mark === "skip"));
  await press(w, "u1", "in");
  assert.ok(w.rows(1).every((r) => r.mark === ""));
  at(w, 60); await run(w);
  assert.match(w.said("draft", "1-hour reminder")[0].content, /No answer, which counts as missing: MIA, BOS/);
});

// ---------- the pick order: tracker, saved order, trades ----------

test("before any save the board follows the tracker: a trade redraws it", async () => {
  const w = await ready();
  const drawn = w.drawn.length;
  await run(w, "sync");
  assert.equal(w.drawn.length, drawn);
  trade(w, 1, 9, 1);
  await run(w, "sync");
  assert.equal(w.drawn.length, drawn + 1);
  assert.equal(ownerOn(w, 1, 9), 1);
});

test("a save redraws once and locks the order; a later trade changes nothing until it is saved again", async () => {
  const w = await ready();
  const drawn = w.drawn.length;
  trade(w, 1, 9, 1); // a trade before the save, which the admin's page shows
  const r = await save(w, { "1-10": 2 }, { "1-11": true });
  assert.equal(r.ok, true);
  assert.equal(w.drawn.length, drawn + 1);
  assert.equal(ownerOn(w, 1, 9), 1);
  assert.equal(ownerOn(w, 1, 10), 2);
  assert.equal(w.drawn.at(-1)!.rounds[0].find((x) => x.orig.id === 11)!.mark, "skip");
  assert.equal(w.state().verified!.name, "Commish");
  trade(w, 3, 12, 2);
  await run(w, "sync");
  assert.equal(w.drawn.length, drawn + 1);
  const view = (await draftView("test", w.deps))!;
  assert.equal(view.changes, 2); // the new trade, and the owner the admin set by hand
  assert.equal(view.verified!.name, "Commish");
  assert.equal(view.rounds[2].picks.find((p) => p.orig === 12)!.auto, 2);
  assert.equal(view.rounds[2].picks.find((p) => p.orig === 12)!.owner, 12);
  await save(w, { "3-12": 2 }, { "1-11": true });
  assert.equal(w.drawn.length, drawn + 2);
  assert.equal(ownerOn(w, 3, 12), 2);
});

test("after a save the tracker being unreadable doesn't matter to the board; before one it never replaces a good board", async () => {
  const w = await ready();
  trade(w, 1, 9, 1);
  await run(w, "sync");
  const drawn = w.drawn.length;
  w.trackerDown = true;
  await press(w, "u2", "out", "MIA");
  assert.equal(w.drawn.length, drawn);
  w.trackerDown = false;
  await run(w);
  assert.equal(ownerOn(w, 1, 9), 1);
  await save(w);
  w.trackerDown = true;
  await press(w, "u2", "in", "MIA");
  assert.equal(ownerOn(w, 1, 9), 1);
  assert.equal(w.drawn.at(-1)!.trackerDown, false);
});

test("answers still redraw after a save, and the admin's switch beats them", async () => {
  const w = await ready();
  await save(w, {}, { "1-1": false, "2-2": true });
  await press(w, "u1", "out");
  assert.equal(w.rows(1).find((r) => r.round === 1)!.mark, "");
  assert.equal(w.rows(1).find((r) => r.round === 2)!.mark, "skip");
  assert.equal(w.rows(2).find((r) => r.round === 2)!.mark, "skip");
});

test("saving works after the draft starts; a stale page, another year or a bad pick is refused", async () => {
  const w = await ready();
  at(w, -5);
  assert.equal((await save(w, { "1-9": 1 })).ok, true);
  assert.equal(ownerOn(w, 1, 9), 1);
  const body = { year: 2029, seenAt: "", owners: owners(w), skips: {} };
  const by = { id: "a", name: "A" };
  assert.match((await saveDraftOrder("test", body, by, w.deps)).message, /Someone else saved/);
  assert.equal(w.state().verified!.name, "Commish"); // and nothing was written over it
  assert.match((await saveDraftOrder("test", { ...body, year: 2028 }, by, w.deps)).message, /over or has changed/);
  const seenAt = w.state().verified!.at;
  for (const bad of [{ owners: { "8-1": 1 } }, { owners: { "1-1": 99 } }, { skips: { "1-99": true } }, { skips: { "1-1": "yes" } }]) {
    assert.equal((await saveDraftOrder("test", { ...body, seenAt, ...bad }, by, w.deps)).ok, false, JSON.stringify(bad));
  }
});

// ---------- the draft sync and the recap ----------

const classOf = (w: World, abbr: string) => w.messages("draftrecap").filter((m) => m.embeds![0].title!.includes(abbr));

test("the synced class: one message per user team with its role, CPU teams skipped, then the draft clears", async () => {
  const w = await ready();
  await press(w, "u1", "out");
  await save(w, { "1-9": 1 });
  at(w, -200);
  arrive(w.data);
  await draftsync(w);
  const posts = w.messages("draftrecap");
  assert.equal(posts.length, 8);
  assert.match(posts[0].content, /<@&70011> \*\*Buffalo Bisons\*\*: your 2029 draft class\./);
  assert.deepEqual(posts[0].allowed_mentions!.roles, ["70011"]);
  assert.match(posts[0].embeds![0].title!, /Buffalo Bisons: 2029 rookies \(7\)/);
  const st = w.state();
  assert.deepEqual([st.at, st.answers, st.verified, st.open, st.recap], [undefined, undefined, undefined, undefined, undefined]);
  assert.equal(st.last!.teams, 8);
  assert.equal(w.messages("draft").length, 2); // the old posts stay
  const before = snapshot(w);
  await run(w, "sync");
  await run(w);
  assert.equal(snapshot(w), before);
});

/** The class as a sync during the draft could show it: `rounds` full rounds, then `extra` picks of the next. */
function partClass(w: World, rounds: number, extra = 0) {
  arrive(w.data, rounds);
  for (let t = 1; t <= extra; t++) w.data.players.push(drafted(5000 + (rounds + 1) * 100 + t, t, rounds + 1, t, 2029));
}

for (const [rounds, extra, name] of [[1, 0, "round 1 done"], [6, 0, "no round 7 yet"], [6, 1, "one round 7 pick"], [6, 31, "round 7 one pick short"]] as const) {
  test(`a sync in the middle of the draft (${name}) doesn't count: the year, post, board and saved order stay`, async () => {
    const w = await ready();
    await save(w, { "1-9": 1 });
    at(w, -30);
    partClass(w, rounds, extra);
    await run(w, "sync");
    await run(w);
    assert.equal(w.messages("draftrecap").length, 0);
    assert.equal(w.state().at, DRAFT_AT);
    assert.equal(w.state().year, 2029);
    assert.equal(w.state().lastYear, undefined);
    assert.equal(classArrived(w.data, 2028), false);
    assert.equal(draftYearFor(w.data, {}), 2029);
    assert.equal(w.said("draft", "**2029 draft**:").length, 1);
    assert.equal(w.said("draft", "2030").length, 0);
    assert.match(w.messages("draftskips")[0].content, /2029 draft board/);
    assert.equal(ownerOn(w, 1, 9), 1);
    // /draftchannels and a saved order during it keep the year too
    await setUp(w);
    assert.equal((await save(w, { "1-10": 2 })).ok, true);
    assert.equal(w.state().year, 2029);
    assert.equal(ownerOn(w, 1, 10), 2);
  });
}

for (const [name, empty] of [["no players", (w: World) => { w.data.players = []; }], ["no teams", (w: World) => { w.data.teams = []; }]] as const) {
  test(`an export with ${name} during the draft changes nothing and is no error`, async () => {
    const w = await ready();
    await press(w, "u1", "out");
    await save(w, { "1-9": 1 });
    const before = { state: JSON.stringify(w.state()), seen: snapshot(w), drawn: w.drawn.length };
    at(w, -30);
    empty(w);
    for (const from of ["sync", "cron", "admin"] as const) {
      const r = await run(w, from);
      assert.deepEqual([r.failed, r.notes], [false, []], from);
    }
    assert.equal(JSON.stringify(w.state()), before.state);
    assert.equal(snapshot(w), before.seen);
    assert.equal(w.drawn.length, before.drawn);
    assert.equal(w.messages("draftrecap").length, 0);
  });
}

// ---------- the panel's 24-hour time box ----------

for (const [box, utc] of [["00:30", "2029-04-20T04:30"], ["09:00", "2029-04-20T13:00"], ["10:00", "2029-04-20T14:00"], ["11:59", "2029-04-20T15:59"], ["12:00", "2029-04-20T16:00"], ["13:00", "2029-04-20T17:00"], ["23:59", "2029-04-21T03:59"]]) {
  test(`the panel's ${box} is read as a 24-hour time`, async () => {
    const w = draftWorld();
    await setUp(w);
    assert.equal((await setDraftDateFromPanel("test", "2029-04-20", box, w.deps)).ok, true);
    assert.equal(w.state().at, `${utc}:00.000Z`);
    assert.equal(easternBoxes(w.state().at).time, box);
  });
}

test("saving the panel's boxes unchanged doesn't move a 10am draft or tag again", async () => {
  const w = draftWorld();
  await setUp(w);
  await setDraftDate("test", "4/20", "10am", w.deps);
  const before = { at: w.state().at, pings: w.pings().length, seen: snapshot(w) };
  const boxes = easternBoxes(w.state().at);
  const r = await setDraftDateFromPanel("test", boxes.date, boxes.time, w.deps);
  assert.match(r.message, /already set/);
  assert.deepEqual([w.state().at, w.pings().length, snapshot(w)], [before.at, before.pings, before.seen]);
});

// ---------- a recap that keeps failing ----------

/** The 2029 class is in, every post to #draftrecap is refused, and the draft's day has passed. */
async function stuckRecap(w: World) {
  w.fail((m, p) => m === "POST" && p.includes(w.state().recapId!), "403", 1000);
  w.now = Date.parse(DRAFT_AT) + 24 * 60 * MIN;
  arrive(w.data);
  await draftsync(w);
  assert.equal(w.messages("draftrecap").length, 0);
}
const NEXT_AT = "2029-06-02T00:00:00.000Z";

test("a recap that keeps failing doesn't hold back the next draft's post, tag, event, board and reminders", async () => {
  const w = await ready();
  await press(w, "u1", "out");
  await save(w, { "1-9": 1 });
  await stuckRecap(w);
  const r = await setDate(w, "6/1");
  assert.equal(r.ok, true);
  assert.match(r.message, /Updated: the #draft post, the calendar event, the board\./);
  assert.equal(w.state().at, NEXT_AT);
  assert.equal(w.state().year, 2030);
  assert.equal(w.state().lastYear, 2029);
  assert.equal(w.state().verified, undefined);
  assert.equal(w.state().answers, undefined);
  assert.equal(w.said("draft", "**2030 draft**:").length, 1);
  assert.equal(w.said("draft", "The 2030 draft is set").length, 1);
  assert.equal(w.events.at(-1)!.scheduled_start_time, NEXT_AT);
  assert.match(w.events.at(-1)!.name, /2030/);
  assert.match(w.messages("draftskips").at(-1)!.content, /2030 draft board/);
  w.now = Date.parse(NEXT_AT) - 60 * MIN;
  await run(w);
  assert.equal(w.said("draft", "1-hour reminder").length, 1);
  assert.equal(w.said("draft", "2030 draft starts").length, 1);
  // then the channel is put right: the old classes post, and the new draft keeps everything
  w.fails.length = 0;
  await press(w, "u2", "out");
  const before = { post: w.state().post?.id, answers: JSON.stringify(w.state().answers), rem: JSON.stringify(w.state().rem) };
  await run(w);
  await run(w);
  assert.equal(w.said("draftrecap", "your 2029 draft class").length, 8);
  assert.equal(w.messages("draftrecap").length, 8);
  assert.equal(w.state().recap, undefined);
  assert.equal(w.state().last?.year, 2029);
  assert.equal(w.state().at, NEXT_AT);
  assert.deepEqual({ post: w.state().post?.id, answers: JSON.stringify(w.state().answers), rem: JSON.stringify(w.state().rem) }, before);
  assert.equal(w.said("draft", "**2030 draft**:").length, 1);
});

test("a recap stuck part-way keeps what it posted when the next date is set", async () => {
  const w = await ready();
  w.fail((m, _p, b) => m === "POST" && String(b.content).includes("Miami"), "timeout", 1000);
  w.now = Date.parse(DRAFT_AT) + 24 * 60 * MIN;
  arrive(w.data);
  await draftsync(w);
  assert.equal(w.messages("draftrecap").length, 7);
  await setDate(w, "6/1");
  w.fails.length = 0;
  await run(w);
  assert.equal(w.messages("draftrecap").length, 8);
  assert.equal(w.state().last?.teams, 8);
});

test("the next draft's tag line says it is set, not moved", async () => {
  const w = await ready();
  await stuckRecap(w);
  await setDate(w, "6/1");
  assert.equal(w.said("draft", "New draft time").length, 0);
});

test("a post that couldn't be edited isn't named as updated", async () => {
  const w = await ready();
  w.fail((m, p) => m === "PATCH" && p.includes(`/channels/${w.state().draftId}/messages/`), "403", 1000);
  const r = await setDate(w, "4/22");
  assert.match(r.message, /Updated: the calendar event, the board\./);
});

test("a date set while another run holds the lock still keeps the old class to post and the new date", async () => {
  const w = await ready();
  w.now = Date.parse(DRAFT_AT) + 24 * 60 * MIN;
  arrive(w.data);
  w.busy = true;
  const r = await setDate(w, "6/1");
  assert.equal(r.ok, true);
  assert.match(r.message, /Discord isn't updated yet/);
  assert.doesNotMatch(r.message, /Updated:/);
  w.busy = false;
  await run(w, "sync");
  assert.equal(w.messages("draftrecap").length, 0);
  await draftsync(w);
  assert.equal(w.said("draftrecap", "your 2029 draft class").length, 8);
  assert.equal(w.state().at, NEXT_AT);
  assert.equal(w.said("draft", "**2030 draft**:").length, 1);
});

test("the reply names only what was brought up to date", async () => {
  const w = await ready();
  w.fail((m, p) => m === "PATCH" && p.includes("/scheduled-events/"), "403", 1000);
  const r = await setDate(w, "4/22");
  assert.match(r.message, /Updated: the #draft post, the board\./);
  assert.match(r.message, /tried again/);
});

// ---------- the tracker unread, and nobody tagged ----------

test("with the pick tracker unread, the tab offers nothing to take from it", async () => {
  const w = await ready();
  await save(w, { "1-9": 1 });
  w.trackerDown = true;
  const view = (await draftView("test", w.deps))!;
  assert.equal(view.trackerDown, true);
  for (const p of view.rounds.flatMap((r) => r.picks)) assert.equal(p.auto, p.owner);
});

for (const [name, spoil] of [["the tag set to Nobody", async (w: World) => { await saveDraftSettings("test", { tag: "none" }, w.deps); }], ["no LeagueMember role", async (w: World) => { w.roles.shift(); }]] as const) {
  test(`with ${name}, the tab doesn't say members were tagged`, async () => {
    const w = draftWorld();
    await setUp(w);
    await spoil(w);
    await setDate(w);
    const status = (await draftView("test", w.deps))!.status;
    assert.equal(status.some((s) => s.label === "Members tagged" && /\d/.test(s.value)), false);
    assert.match(status.find((s) => s.label === "Draft time posted")!.value, /nobody tagged/);
  });
}

test("the board's footer says what CPU means", () => {
  assert.match(BOARD_FOOT, /CPU: computer team, picks automatically\./);
});

test("an empty export gives no draft year, rookie baseline or order", async () => {
  const w = draftWorld();
  w.data.players = [];
  w.data.season.year = 0;
  await setUp(w);
  await setDate(w);
  assert.equal(w.state().year, undefined);
  assert.equal(w.state().base, undefined);
  assert.equal((await saveDraftOrder("test", { year: 1, seenAt: "", owners: {}, skips: {} }, { id: "a", name: "A" }, w.deps)).ok, false);
});

test("a draft run before its date: the recap posts, the event comes off the calendar, no reminders follow", async () => {
  const w = await ready();
  arrive(w.data);
  await draftsync(w);
  assert.equal(w.messages("draftrecap").length, 8);
  assert.equal(w.events.length, 0);
  at(w, 60); await run(w);
  assert.equal(reminders(w, "reminder:"), 0);
});

test("recap off: a sync holds the class, and /draftsync finishes the draft without posting", async () => {
  const w = await ready({ draft: { opts: { recap: false } } });
  arrive(w.data);
  await run(w, "sync");
  assert.equal(w.state().at, DRAFT_AT);
  assert.equal(w.state().held?.year, 2029);
  await draftsync(w);
  assert.equal(w.messages("draftrecap").length, 0);
  assert.equal(w.state().held, undefined);
  assert.equal(w.state().recap, undefined);
  assert.equal(w.state().at, undefined);
  assert.equal(w.state().last!.off, true);
});

test("the next draft: a date set after the recap makes a fresh post, and the old buttons are refused", async () => {
  const w = await ready();
  at(w, -200);
  arrive(w.data);
  await draftsync(w);
  w.data.season.year = 2029;
  const r = await setDate(w, "3/20/2030", "8pm");
  assert.equal(r.ok, true);
  assert.equal(w.state().year, 2030);
  assert.equal(w.messages("draft").filter((m) => m.content.startsWith("**2030 draft**:")).length, 1);
  assert.equal(w.pings().length, 2);
  assert.match((await draftAnswer("test", "out", 0, user(w, "u1", "BUF"), GUILD, w.deps)).message, /earlier draft/);
});

test("a date set while last draft's recap is still unfinished: the cron finishes that one", async () => {
  const w = await ready();
  at(w, -200);
  arrive(w.data);
  w.fail((m, p) => m === "POST" && p.includes(w.state().recapId!), "403");
  await draftsync(w);
  assert.equal(w.messages("draftrecap").length, 0);
  w.data.season.year = 2029;
  await setDate(w, "3/20/2030", "8pm");
  assert.equal(w.messages("draftrecap").length, 0);
  assert.equal((await cron(w)).length, 1);
  assert.equal(w.messages("draftrecap").length, 8);
  assert.equal(w.state().at, "2030-03-21T00:00:00.000Z");
  assert.equal(w.state().year, 2030);
});

test("an old recap that was stuck posts its own class, also once a newer class is in", async () => {
  const w = await ready();
  at(w, -200);
  arrive(w.data);
  w.fail((m, p) => m === "POST" && p.includes(w.state().recapId!), "403", 99);
  await draftsync(w);
  w.data.season.year = 2029;
  await setDate(w, "3/20/2030", "8pm");
  assert.equal(w.state().recap!.apart, 2029);
  for (let r = 1; r <= 7; r++) for (let t = 1; t <= 32; t++) w.data.players.push(drafted(9000 + r * 100 + t, t, r, t, 2030));
  await run(w, "sync");
  assert.equal(w.state().held?.year, 2030);
  w.fails.length = 0;
  // the cron finishes only the one /draftsync started
  await run(w);
  await run(w);
  assert.equal(w.messages("draftrecap").length, 8);
  assert.equal(w.state().held?.year, 2030);
  await draftsync(w);
  assert.equal(w.said("draftrecap", "your 2030 draft class").length, 8);
  const post = w.messages("draftrecap").find((m) => m.content.includes("Buffalo") && m.content.includes("your 2029 draft class"))!;
  assert.match(post.embeds![0].title!, /2029 draft class \(7\)/);
  assert.match(post.embeds![0].description!, /Rookie5101\b/);
  assert.doesNotMatch(post.embeds![0].description!, /Rookie9101\b/);
});

test("/draftsync with an older class still unposted posts it, then the new one, in one go", async () => {
  const w = await ready();
  at(w, -200);
  arrive(w.data);
  await run(w, "sync");
  w.data.season.year = 2029;
  await setDate(w, "3/20/2030", "8pm");
  w.fail((m, p) => m === "POST" && p.includes(w.state().recapId!), "403", 1);
  await draftsync(w);
  assert.equal(w.state().recap?.apart, 2029);
  for (let r = 1; r <= 7; r++) for (let t = 1; t <= 32; t++) w.data.players.push(drafted(9000 + r * 100 + t, t, r, t, 2030));
  await draftsync(w);
  assert.equal(w.said("draftrecap", "your 2029 draft class").length, 8);
  assert.equal(w.said("draftrecap", "your 2030 draft class").length, 8);
  assert.deepEqual([w.state().held, w.state().recap, w.state().lastYear], [undefined, undefined, 2030]);
});

test("a later sync with a newer rookie year never posts a team twice", async () => {
  const w = await ready();
  w.fail((m, p, b) => m === "POST" && String(b.content).includes("Miami"), "timeout");
  arrive(w.data);
  await draftsync(w);
  assert.equal(w.messages("draftrecap").length, 7);
  w.data.players.push({ ...w.data.players.at(-1)!, id: 99999, draft: { round: 7, pick: 1, year: 2029, ea: 2030 } });
  await run(w);
  assert.equal(w.messages("draftrecap").length, 8);
  assert.equal(classOf(w, "Buffalo").length, 1);
});

test("a team without a role is still posted, and the admin is told", async () => {
  const w = await ready();
  w.roles = w.roles.filter((r) => r.name !== "Bisons");
  arrive(w.data);
  const r = await draftsync(w);
  assert.equal(w.messages("draftrecap").length, 8);
  assert.match(r.notes.join(" "), /No Discord role for BUF/);
});

test("a recap that runs out of time carries on next run, each team once", async () => {
  const w = await ready();
  arrive(w.data);
  const dc = w.deps.dc;
  w.deps.dc = async (...a) => { if (a[0] === "POST") w.now += 20_000; return dc(...a); };
  await runDraft("test", { from: "draftsync", endsAt: w.now + 50_000 }, w.deps);
  const first = w.messages("draftrecap").length;
  assert.ok(first > 0 && first < 8, String(first));
  assert.ok(w.state().retry);
  await run(w);
  await run(w);
  assert.equal(w.messages("draftrecap").length, 8);
});

// ---------- only /draftsync posts the classes ----------

const cron = (w: World) => draftCron([{ slug: "test", draft: w.state() }], w.deps);
const answer = (w: World) => draftAnswer("test", "out", w.state().seq ?? 0, user(w, "u1", "BUF"), GUILD, w.deps);
/** Days after the draft, the class is in and a sync has seen it. */
async function waiting() {
  const w = await ready();
  await press(w, "u2", "out");
  await save(w, { "1-9": 1 });
  w.now = START + 24 * 60 * MIN;
  arrive(w.data);
  await run(w, "sync");
  return w;
}

test("an ordinary run with the whole class posts nothing, clears nothing and shows it waiting", async () => {
  const w = await ready();
  await press(w, "u2", "out");
  await save(w, { "1-9": 1 });
  at(w, -200);
  const before = { seen: snapshot(w), drawn: w.drawn.length };
  arrive(w.data);
  for (const from of ["sync", "cron", "admin", "button"] as const) {
    const r = await run(w, from);
    assert.deepEqual([r.failed, r.notes], [false, []], from);
  }
  await setUp(w);
  await saveDraftSettings("test", { attend: true }, w.deps);
  assert.equal(w.messages("draftrecap").length, 0);
  assert.equal(snapshot(w), before.seen);
  assert.equal(w.drawn.length, before.drawn);
  const st = w.state();
  assert.deepEqual([st.held, st.recap, st.retry], [{ year: 2029, ea: 2029 }, undefined, undefined]);
  assert.deepEqual([st.at, Object.keys(st.answers!), st.verified?.year, st.lastYear], [DRAFT_AT, ["1"], 2029, undefined]);
  const view = (await draftView("test", w.deps))!;
  assert.equal(view.waiting, 2029);
  assert.equal(view.status.find((s) => s.label === "Draft class recap")!.value, "Waiting for /draftsync");
  await draftsync(w);
  await draftsync(w);
  await run(w, "sync");
  assert.equal(w.said("draftrecap", "your 2029 draft class").length, 8);
  assert.equal(w.messages("draftrecap").length, 8);
  assert.deepEqual([w.state().at, w.state().held, w.state().last?.teams], [undefined, undefined, 8]);
  assert.equal((await draftView("test", w.deps))!.waiting, null);
});

test("/draftsync before the class is in posts and holds nothing", async () => {
  const w = await ready();
  partClass(w, 6, 31);
  await draftsync(w);
  assert.equal(w.messages("draftrecap").length, 0);
  assert.deepEqual([w.state().held, w.state().recap, w.state().at], [undefined, undefined, DRAFT_AT]);
});

test("a class in before the draft's time: no reminder, and the cron never starts the recap", async () => {
  const w = await ready();
  arrive(w.data);
  await run(w, "sync");
  at(w, 55);
  await cron(w);
  w.lg.settings.draft = { ...w.state(), retry: new Date(w.now + 60 * MIN).toISOString() };
  assert.equal((await cron(w)).length, 1);
  assert.equal(reminders(w, "reminder:"), 0);
  assert.equal(w.messages("draftrecap").length, 0);
  assert.equal(w.state().recap, undefined);
});

test("a recap /draftsync started and that fails part-way is finished by the cron, each team once", async () => {
  const w = await ready();
  arrive(w.data);
  await run(w, "sync");
  w.fail(posting("Miami"), "timeout", 2);
  await draftsync(w);
  assert.equal(w.messages("draftrecap").length, 7);
  // other runs neither post the rest nor stop the cron trying
  for (const from of ["sync", "admin", "button"] as const) await run(w, from);
  await saveDraftSettings("test", { attend: true }, w.deps);
  assert.equal(w.messages("draftrecap").length, 7);
  assert.ok(w.state().retry);
  await cron(w);
  assert.equal(w.messages("draftrecap").length, 7);
  await cron(w);
  assert.equal(w.messages("draftrecap").length, 8);
  assert.equal(classOf(w, "Miami").length, 1);
  // nor was it held a second time, to be posted again
  assert.deepEqual([w.state().recap, w.state().held, w.state().retry, w.state().last?.teams], [undefined, undefined, undefined, 8]);
  assert.equal((await cron(w)).length, 0);
});

test("the cron's retry is set before the first class is sent, for a run that is cut off", async () => {
  const w = await ready();
  arrive(w.data);
  const dc = w.deps.dc;
  let during: boolean | undefined;
  w.deps.dc = async (...a) => { if (a[0] === "POST" && a[1].includes(w.state().recapId!)) during ??= draftDue(w.state(), w.now); return dc(...a); };
  await draftsync(w);
  assert.equal(during, true);
});

test("a recap stuck past the retry time says to run /draftsync", async () => {
  const w = await ready();
  await stuckRecap(w);
  const value = async () => (await draftView("test", w.deps))!.status.find((s) => s.label === "Draft class recap")!.value;
  assert.equal(await value(), "0 of 8 teams posted");
  w.now += 3 * 60 * MIN;
  assert.equal(await value(), "0 of 8 teams posted (run /draftsync to post the rest)");
});

for (const [name, at_] of [["/draftchannels", async (w: World) => { await setUp(w); await setDate(w); }], ["/draft set", async (w: World) => { await setDate(w); await setUp(w); }]] as const) {
  test(`a class already in when ${name} is first run is never posted`, async () => {
    const w = draftWorld();
    arrive(w.data);
    w.data.season.year = 2029;
    await at_(w);
    await run(w, "sync");
    await draftsync(w);
    await run(w);
    assert.equal(w.messages("draftrecap").length, 0);
    assert.deepEqual([w.state().held, w.state().recap, w.state().at], [undefined, undefined, DRAFT_AT]);
  });
}

test("a waiting class stays waiting when a round 7 rookie leaves the export", async () => {
  const w = await waiting();
  w.data.players.find((p) => p.id === 5701 + 31)!.gone = true;
  assert.equal(classArrived(w.data, 2028), false);
  const drawn = w.drawn.length;
  trade(w, 1, 10, 2); // the board isn't redrawn for it
  await saveDraftSettings("test", { times: [0, 0, 0, 0, 0, 0, 0] }, w.deps); // nor the post
  await run(w, "sync");
  assert.equal(w.drawn.length, drawn);
  assert.equal((await draftView("test", w.deps))!.waiting, 2029);
  assert.match((await answer(w)).message, /draft is over/);
  assert.match((await save(w, { "1-9": 2 })).message, /over or has changed/);
  await draftsync(w);
  assert.equal(w.messages("draftrecap").length, 8);
});

test("a date set for a waiting class that no longer looks whole still keeps it for /draftsync", async () => {
  const w = await waiting();
  w.data.players.find((p) => p.id === 5701 + 31)!.gone = true;
  w.data.season.year = 2029;
  await setDate(w, "3/20/2030", "8pm");
  assert.deepEqual(w.state().held, { year: 2029, ea: 2029, apart: true });
  assert.deepEqual([w.state().year, w.state().answers, w.state().verified], [2030, undefined, undefined]);
  await draftsync(w);
  assert.equal(w.said("draftrecap", "your 2029 draft class").length, 8);
  assert.equal(w.state().at, "2030-03-21T00:00:00.000Z");
});

test("the class seen but the settings not readable just then: that draft's page is still left alone", async () => {
  const w = await ready();
  arrive(w.data);
  trade(w, 1, 10, 2);
  const drawn = w.drawn.length;
  const update = w.deps.update;
  let n = 0;
  // the run's third read of the settings is the one that would hold the class
  w.deps.update = async (id, mutate) => (++n === 3 ? { ok: false, error: "read failed" } : update(id, mutate));
  const r = await run(w, "sync");
  assert.match(r.notes.join(" "), /Couldn't save that the draft class is in/);
  assert.equal(w.drawn.length, drawn);
});

test("a waiting class outlives the season: the draft year, the post and the board stay", async () => {
  const w = await waiting();
  const before = snapshot(w);
  w.data.season.year = 2029;
  for (const p of w.data.players) p.yearsPro = 1;
  await run(w, "sync");
  await setUp(w);
  assert.equal(w.state().year, 2029);
  assert.equal(snapshot(w), before);
  await draftsync(w);
  assert.equal(w.said("draftrecap", "your 2029 draft class").length, 8);
  assert.equal(w.state().lastYear, 2029);
});

test("a date set while the class waits is the next draft's, and the class goes on waiting", async () => {
  const w = await waiting();
  w.data.season.year = 2029;
  const r = await setDate(w, "3/20/2030", "8pm");
  assert.match(r.message, /2029 draft class is still waiting for `\/draftsync`/);
  await run(w, "sync");
  await run(w);
  assert.equal(w.messages("draftrecap").length, 0);
  assert.deepEqual(w.state().held, { year: 2029, ea: 2029, apart: true });
  assert.equal(w.said("draft", "**2030 draft**:").length, 1);
  assert.equal((await answer(w)).saved, true);
  assert.equal((await save(w)).ok, false); // the helper saves the 2029 order
  await draftsync(w);
  assert.equal(w.said("draftrecap", "your 2029 draft class").length, 8);
  assert.deepEqual([w.state().at, w.state().year, Object.keys(w.state().answers!)], ["2030-03-21T00:00:00.000Z", 2030, ["1"]]);
});

test("/draft set landing as /draftsync starts the recap: the new date is kept", async () => {
  const w = await waiting();
  const update = w.deps.update;
  w.deps.update = async (id, mutate) => {
    // just before the write that starts the recap, the held class becomes the earlier draft's
    const probe = mutate(structuredClone(w.lg.settings)) as { draft?: { recap?: unknown } } | null;
    if (probe?.draft?.recap && w.state().held && !w.state().held!.apart) w.lg.settings.draft = { ...w.state(), held: { ...w.state().held!, apart: true }, at: NEXT_AT };
    return update(id, mutate);
  };
  await draftsync(w);
  assert.equal(w.messages("draftrecap").length, 8);
  assert.equal(w.state().at, NEXT_AT);
});

test("a class never posted makes way for the next one", async () => {
  const w = await waiting();
  w.data.season.year = 2029;
  await setDate(w, "3/20/2030", "8pm");
  for (let r = 1; r <= 7; r++) for (let t = 1; t <= 32; t++) w.data.players.push(drafted(9000 + r * 100 + t, t, r, t, 2030));
  await run(w, "sync");
  assert.deepEqual(w.state().held, { year: 2030, ea: 2030 });
  await draftsync(w);
  assert.equal(w.said("draftrecap", "your 2030 draft class").length, 8);
  assert.equal(w.messages("draftrecap").length, 8);
});

/** The 2030 class arrives while the 2029 one was never posted. */
function arriveNext(w: World) {
  w.data.season.year = 2029;
  for (const p of w.data.players) p.yearsPro = 1;
  for (let r = 1; r <= 7; r++) for (let t = 1; t <= 32; t++) w.data.players.push(drafted(9000 + r * 100 + t, t, r, t, 2030));
}

for (const [name, seen] of [["a sync has seen it", true], ["no sync has seen it yet", false]] as const) {
  test(`the next class arriving with no date set, /draft set after (${name}): the 2030 classes post once, as 2030`, async () => {
    const w = await waiting();
    arriveNext(w);
    if (seen) {
      await run(w, "sync");
      assert.deepEqual(w.state().held, { year: 2030, ea: 2030 });
      assert.equal(w.state().year, 2030);
      assert.equal((await draftView("test", w.deps))!.waiting, 2030);
    }
    const r = await setDate(w, "3/20/2030", "8pm");
    assert.match(r.message, /The 2030 draft class is still waiting/);
    assert.deepEqual(w.state().held, { year: 2030, ea: 2030, apart: true });
    await draftsync(w);
    await draftsync(w);
    await run(w, "sync");
    assert.equal(w.said("draftrecap", "your 2030 draft class").length, 8);
    assert.equal(w.messages("draftrecap").length, 8);
    assert.match(classOf(w, "Buffalo")[0].embeds![0].title!, /2030/);
    assert.deepEqual([w.state().last?.year, w.state().lastYear, w.state().year, w.state().at], [2030, 2030, 2031, "2030-03-21T00:00:00.000Z"]);
  });
}

test("/draft set landing as a sync first holds the class: the new date's page isn't taken for the old draft", async () => {
  const w = await ready();
  w.now = START + 24 * 60 * MIN;
  arrive(w.data);
  w.data.season.year = 2029;
  const update = w.deps.update;
  let landed = false;
  w.deps.update = async (id, mutate) => {
    // between the run's read of the settings and its write that holds the class
    const probe = mutate(structuredClone(w.lg.settings)) as { draft?: { held?: unknown } } | null;
    if (!landed && probe?.draft?.held && !w.state().held) {
      landed = true;
      w.busy = true; // the run it is landing in holds the lock
      await setDate(w, "3/20/2030", "8pm");
      w.busy = false;
    }
    return update(id, mutate);
  };
  await run(w, "sync");
  assert.equal(landed, true);
  assert.deepEqual(w.state().held, { year: 2029, ea: 2029, apart: true });
  assert.deepEqual([w.state().year, w.state().at], [2030, "2030-03-21T00:00:00.000Z"]);
  assert.equal(w.said("draft", "**2030 draft**:").length, 1);
  await draftsync(w);
  await draftsync(w);
  assert.equal(w.said("draftrecap", "your 2029 draft class").length, 8);
  assert.equal(w.messages("draftrecap").length, 8);
  assert.equal(w.state().at, "2030-03-21T00:00:00.000Z");
});

test("a sync that can't save that the class is in says so and tries again", async () => {
  const w = await ready();
  arrive(w.data);
  w.writeFails = (next) => next.held !== undefined;
  const r = await run(w, "sync");
  assert.equal(r.failed, true);
  assert.match(r.notes.join(" "), /Couldn't save that the draft class is in/);
  assert.ok(w.state().retry);
  assert.equal(w.messages("draftrecap").length, 0);
});

// ---------- every recorded send, every way it can fail ----------

type Send = { name: string; before: () => Promise<World>; due: (w: World) => void; is: (method: string, path: string, body: Record<string, unknown>) => boolean; count: (w: World) => number; record: (next: import("../src/lib/draft/state").DraftState) => boolean; /** The run that starts it (unset: the cron). */ first?: RunFrom };
const posting = (needle: string) => (method: string, _p: string, body: Record<string, unknown>) => method === "POST" && String(body.content ?? "").includes(needle);
const SENDS: Send[] = [
  { name: "the #draft post", before: async () => { const w = draftWorld(); w.fail(posting("**2029 draft**:"), "403"); await setUp(w); return w; }, due: () => {}, is: posting("**2029 draft**:"), count: (w) => w.said("draft", "**2029 draft**:").length, record: (s) => Boolean(s.post?.id) },
  { name: "the #draftskips board", before: async () => { const w = draftWorld(); w.fail(posting("draft board"), "403"); await setUp(w); return w; }, due: () => {}, is: posting("draft board"), count: (w) => w.messages("draftskips").length, record: (s) => Boolean(s.chart?.id) },
  { name: "the tag line", before: async () => { const w = draftWorld(); await setUp(w); w.fail(posting("is set"), "403"); await setDate(w); return w; }, due: () => {}, is: posting("is set"), count: (w) => w.said("draft", "is set").length, record: (s) => Boolean(s.line?.id) },
  { name: "the new-time line", before: async () => { const w = await ready(); w.fail(posting("New draft time"), "403"); await setDate(w, "4/22"); return w; }, due: () => {}, is: posting("New draft time"), count: (w) => w.said("draft", "New draft time").length, record: (s) => Boolean(s.line?.id && s.line.at !== DRAFT_AT) },
  { name: "the 1-hour reminder", before: () => ready(), due: (w) => at(w, 58), is: posting("1-hour reminder"), count: (w) => reminders(w, "1-hour reminder"), record: (s) => Boolean(s.rem?.["60"]?.id) },
  { name: "the 10-minute reminder", before: () => ready(), due: (w) => at(w, 9), is: posting("10-minute reminder"), count: (w) => reminders(w, "10-minute reminder"), record: (s) => Boolean(s.rem?.["10"]?.id) },
  { name: "a team's recap", before: () => ready(), due: (w) => arrive(w.data), is: posting("Buffalo"), count: (w) => (w.channel("draftrecap") ? classOf(w, "Buffalo").length : 0), record: (s) => Boolean(s.recap?.posts["1"]?.id), first: "draftsync" },
];

for (const s of SENDS) {
  for (const mode of ["403", "404", "500", "timeout", "lost"] as Mode[]) {
    test(`${s.name}: Discord answers ${mode}, then recovers: sent exactly once`, async () => {
      const w = await s.before();
      s.due(w);
      w.fail(s.is, mode);
      const r = await run(w, s.first);
      assert.equal(r.failed, true, "the run says something is left");
      assert.equal(s.count(w), mode === "lost" ? 1 : 0);
      await run(w);
      await run(w, "sync");
      await run(w);
      assert.equal(s.count(w), 1);
    });
  }

  test(`${s.name}: the settings can't be read: nothing is sent`, async () => {
    const w = await s.before();
    s.due(w);
    w.readFails = true;
    const calls = w.calls.filter((c) => c.startsWith("POST")).length;
    await run(w, s.first);
    assert.equal(w.calls.filter((c) => c.startsWith("POST")).length, calls);
    w.readFails = false;
    await run(w, s.first);
    assert.equal(s.count(w), 1);
  });

  test(`${s.name}: the settings can't be saved before sending: nothing is sent`, async () => {
    const w = await s.before();
    s.due(w);
    w.writeFails = () => true;
    const r = await run(w, s.first);
    assert.equal(r.failed, true);
    assert.equal(s.count(w), 0);
    w.writeFails = null;
    await run(w, s.first);
    assert.equal(s.count(w), 1);
  });

  test(`${s.name}: sent but not recorded: found again, never sent twice`, async () => {
    const w = await s.before();
    s.due(w);
    let refusing = true;
    w.writeFails = (next) => refusing && s.record(next);
    await run(w, s.first);
    assert.equal(s.count(w), 1);
    await run(w);
    assert.equal(s.count(w), 1);
    refusing = false;
    await run(w);
    await run(w, "sync");
    assert.equal(s.count(w), 1);
  });

  test(`${s.name}: history unreadable after a lost answer: waits rather than sending again`, async () => {
    const w = await s.before();
    s.due(w);
    w.fail(s.is, "lost");
    await run(w, s.first);
    w.fail((m, p) => m === "GET" && p.endsWith("/messages?limit=100"), "403", 20);
    await run(w);
    await run(w);
    assert.equal(s.count(w), 1);
  });
}

test("a reminder whose answer was lost is not looked for, or sent, once the draft has started", async () => {
  const w = await ready();
  at(w, 9);
  w.fail(posting("10-minute"), "timeout");
  await run(w);
  at(w, -1);
  await run(w);
  assert.equal(reminders(w, "10-minute reminder"), 0);
});

test("a deleted post or board is posted again, without tagging anyone", async () => {
  const w = await ready();
  w.channel("draft")!.messages.splice(0, 1);
  w.channel("draftskips")!.messages.length = 0;
  await run(w);
  assert.equal(w.said("draft", "**2029 draft**:").length, 1);
  assert.equal(w.messages("draftskips").length, 1);
  assert.equal(w.pings().length, 1);
});

test("a deleted post or board found while editing (404 on the edit) is posted again", async () => {
  const w = await ready();
  w.fail((m, p) => m === "PATCH" && p.includes("/messages/"), "404", 2);
  await setDate(w, "4/22");
  assert.equal(w.said("draft", "**2029 draft**:").length, 2);
  assert.equal(w.messages("draftskips").length, 2);
});

for (const mode of ["403", "500", "timeout", "lost"] as Mode[]) {
  test(`an edit of the post and board answering ${mode} is done again, with no second copy`, async () => {
    const w = await ready();
    w.fail((m, p) => m === "PATCH" && p.includes("/messages/"), mode, 2);
    await setDate(w, "4/22");
    await run(w);
    await run(w);
    assert.equal(w.said("draft", "**2029 draft**:").length, 1);
    assert.match(w.messages("draft")[0].content, /Sun, Apr 22/);
    assert.equal(w.messages("draftskips").length, 1);
  });
}

test("a check of the post that can't be answered doesn't repost it", async () => {
  const w = await ready();
  w.fail((m, p) => m === "GET" && p.includes("/messages/"), "500", 2);
  await run(w);
  assert.equal(w.said("draft", "**2029 draft**:").length, 1);
  assert.equal(w.messages("draftskips").length, 1);
});

test("deleted channels: /draftchannels makes them again, reposts, and doesn't repeat a reminder", async () => {
  const w = await ready();
  at(w, 60); await run(w);
  w.channels = w.channels.filter((c) => c.type === 4);
  const r = await run(w);
  assert.equal(r.failed, true);
  await setUp(w);
  assert.equal(w.said("draft", "**2029 draft**:").length, 1);
  assert.equal(w.messages("draftskips").length, 1);
  assert.equal(reminders(w, "1-hour reminder"), 0);
  assert.equal(w.pings().length, 0);
});

test("a recap channel deleted halfway: the new one gets every team", async () => {
  const w = await ready();
  w.fail(posting("Miami"), "timeout");
  arrive(w.data);
  await draftsync(w);
  w.channels = w.channels.filter((c) => c.name !== "draftrecap");
  await run(w);
  await setUp(w);
  await run(w);
  assert.equal(w.messages("draftrecap").length, 8);
});

for (const mode of ["403", "500", "timeout", "lost"] as Mode[]) {
  test(`the calendar event's create answering ${mode}: one event in the end`, async () => {
    const w = draftWorld();
    await setUp(w);
    w.fail((m, p) => m === "POST" && p.endsWith("/scheduled-events"), mode);
    const r = await setDate(w);
    if (mode === "403") assert.match(r.message, /Create Events permission/);
    await run(w);
    await run(w);
    assert.equal(w.events.length, 1);
    assert.equal(w.state().event!.id, w.events[0].id);
    assert.equal(w.pings().length, 1);
  });

  test(`the calendar event's move answering ${mode}: moved in the end, never doubled`, async () => {
    const w = await ready();
    w.fail((m, p) => m === "PATCH" && p.includes("/scheduled-events/"), mode);
    await setDate(w, "4/22");
    await run(w);
    assert.equal(w.events.length, 1);
    assert.equal(w.events[0].scheduled_start_time, "2029-04-23T00:00:00.000Z");
  });
}

test("the event made but not recorded is found, not made again", async () => {
  const w = draftWorld();
  await setUp(w);
  let refusing = true;
  w.writeFails = (next) => refusing && Boolean(next.event?.id);
  await setDate(w);
  await run(w);
  refusing = false;
  await run(w);
  assert.equal(w.events.length, 1);
  assert.equal(w.state().event!.id, w.events[0].id);
});

test("a deleted event is made again; a lost one found after the date moved is moved, not doubled", async () => {
  const w = await ready();
  w.events.length = 0;
  await run(w);
  assert.equal(w.events.length, 1);
  const lost = draftWorld();
  await setUp(lost);
  lost.fail((m, p) => m === "POST" && p.endsWith("/scheduled-events"), "lost");
  await setDate(lost);
  await setDate(lost, "4/22");
  assert.equal(lost.events.length, 1);
  assert.equal(lost.events[0].scheduled_start_time, "2029-04-23T00:00:00.000Z");
});

// ---------- the cron, and staying out of everyone else's way ----------

test("the cron only runs a league that owes a reminder or a retry", async () => {
  const w = await ready();
  const leagues = () => [{ slug: "test", draft: w.state() }, { slug: "nodraft", draft: null }];
  assert.deepEqual(await draftCron(leagues(), w.deps), []);
  at(w, 75);
  assert.deepEqual(await draftCron(leagues(), w.deps), []);
  at(w, 57);
  assert.equal((await draftCron(leagues(), w.deps)).length, 1);
  assert.equal(reminders(w, "1-hour reminder"), 1);
  assert.deepEqual(await draftCron(leagues(), w.deps), []);
  assert.equal(draftDue({ ...w.state(), retry: new Date(w.now + MIN).toISOString() }, w.now), true);
  assert.equal(draftDue({ ...w.state(), retry: new Date(w.now - MIN).toISOString() }, w.now), false);
});

test("the cron stops retrying two hours after the first failure, and one league's failure doesn't stop the next", async () => {
  const w = await ready();
  w.fail(posting("is set"), "403", 100);
  w.fail(posting("New draft time"), "403", 100);
  await setDate(w, "4/22");
  const until = w.state().retry!;
  w.now += 30 * MIN;
  await draftCron([{ slug: "test", draft: w.state() }], w.deps);
  assert.equal(w.state().retry, until);
  const data = w.deps.data;
  w.deps.data = async () => { throw new Error("storage down"); };
  w.deps.league = async (slug) => { if (slug === "broken") throw new Error("db down"); return structuredClone(w.lg); };
  const out = await draftCron([{ slug: "broken", draft: w.state() }, { slug: "test", draft: w.state() }], w.deps);
  assert.equal(out.length, 2);
  w.deps.data = data;
});

test("a run never throws, whatever breaks", async () => {
  const w = await ready();
  w.deps.dc = async () => { throw new Error("network"); };
  w.deps.ledger = async () => { throw new Error("history"); };
  at(w, 60);
  assert.equal((await run(w)).failed, true);
  w.deps.league = async () => { throw new Error("db"); };
  assert.equal((await run(w)).failed, true);
});

test("a busy lock: the cron waits, then leaves a retry", async () => {
  const w = await ready();
  w.busy = true;
  const from = w.now;
  const r = await run(w);
  assert.equal(r.busy, true);
  assert.equal(w.now - from, 15_000);
  assert.ok(w.state().retry);
});

test("something changed while a run was going is picked up by the same run", async () => {
  const w = await ready();
  const dc = w.deps.dc;
  let pressed = false;
  w.deps.dc = async (...a) => {
    // after the board has been drawn for this pass
    if (!pressed && a[0] === "PATCH" && a[1].includes(`/channels/${w.state().skipsId}/messages/`)) { pressed = true; await draftAnswer("test", "out", 0, user(w, "u1", "BUF"), GUILD, w.deps); }
    return dc(...a);
  };
  w.drawn.length = 0;
  await saveDraftSettings("test", { times: [60, 60, 60, 60, 60, 60, 60] }, w.deps);
  assert.ok(w.rows(1).every((r) => r.mark === "skip"));
});

// ---------- the order, the year, renumbering ----------

// The test league's ties: NO and SEA hold picks 1-2 on the same record, ARI, PIT and PHI picks 4-6.
const bare = (w: World, state = {}) => buildBoard(w.data, { year: 2029, ledger: { picks: w.trades } as never, state, activity: null });
const span = (b: ReturnType<typeof bare>, from: number, to: number) => b.rounds.map((r) => r.slice(from, to).map((x) => x.orig.abbr).join(" "));

test("a tie of two and a tie of three keep round 1's order in all 7 rounds (Madden does not rotate ties)", () => {
  assert.deepEqual(span(bare(draftWorld()), 0, 2), ["NO SEA", "NO SEA", "NO SEA", "NO SEA", "NO SEA", "NO SEA", "NO SEA"]);
  assert.deepEqual(span(bare(draftWorld()), 3, 6), ["ARI PIT PHI", "ARI PIT PHI", "ARI PIT PHI", "ARI PIT PHI", "ARI PIT PHI", "ARI PIT PHI", "ARI PIT PHI"]);
});

test("every team's pick in round r is its round-1 pick + 32 x (r - 1)", () => {
  const b = bare(draftWorld());
  const first = new Map(b.rounds[0].map((x) => [x.orig.id, x.pick]));
  assert.equal(first.size, 32);
  b.rounds.forEach((r, i) => {
    for (const x of r) assert.equal(x.pick, first.get(x.orig.id)! + 32 * i);
  });
});

test("an untied pick keeps its place, every team picks once a round and overall numbers run on", () => {
  const b = bare(draftWorld());
  assert.deepEqual(new Set(span(b, 2, 3)), new Set([b.rounds[0][2].orig.abbr]));
  for (const r of b.rounds) assert.equal(new Set(r.map((x) => x.orig.id)).size, 32);
  assert.deepEqual(b.rounds.flat().map((x) => x.pick), Array.from({ length: 224 }, (_, i) => i + 1));
  const noTracker = buildBoard(draftWorld().data, { year: 2029, ledger: null, state: {}, activity: null });
  assert.equal(noTracker.trackerDown, true);
  assert.equal(trackerChanges(noTracker).length, 0);
});

test("a traded pick follows its team's place in that round", () => {
  const w = draftWorld();
  trade(w, 2, 29, 1); // ARI's second: ARI's place in the tied three (spot 4 of round 2 as in round 1)
  const b = bare(w);
  assert.deepEqual([b.rounds[1][3].orig.abbr, b.rounds[1][3].owner.abbr, b.rounds[1][3].pick], ["ARI", "BUF", 36]);
  assert.equal(b.rounds[2][3].owner.abbr, "ARI");
});

test("the #draftskips board and the Draft tab use the Draft page's order in every round", async () => {
  const w = await ready();
  const { slots } = draftOrder(w.data);
  const want = [1, 2, 3, 4, 5, 6, 7].map((r) => roundOrder(slots, r).map((x) => x.c.id));
  assert.deepEqual(w.drawn.at(-1)!.rounds.map((r) => r.map((x) => x.orig.id)), want);
  const view = (await draftView("test", w.deps))!;
  assert.deepEqual(view.rounds.map((r) => r.picks.map((p) => p.orig)), want);
});

test("the draft year, and the base that tells a new class from the old", () => {
  const w = draftWorld();
  assert.equal(draftYearFor(w.data, {}), 2029);
  assert.equal(rookieBase(w.data), 2028);
  assert.equal(classArrived(w.data, undefined), false);
  arrive(w.data);
  assert.equal(classArrived(w.data, 2028), true);
  assert.equal(draftYearFor(w.data, {}), 2030);
  assert.equal(draftYearFor(draftWorld().data, { lastYear: 2029 }), 2030);
  assert.equal(hasStarted({}, 0), false);
});

test("EA renumbering the teams moves answers, the saved order and the recap's teams", () => {
  const moved = settingsOnNewTeamIds({ draft: {
    answers: { "1": { u: "u1" } },
    verified: { owners: { "1-1": 2 }, skips: { "2-2": true }, fixed: { "1-1": 2 } },
    recap: { todo: [1, 2], posts: { "1": { id: "m" } } },
  } }, new Map([[1, 101], [2, 102]]))!.draft as Record<string, never>;
  assert.deepEqual(Object.keys(moved.answers), ["101"]);
  assert.deepEqual((moved.verified as never as { owners: object; skips: object }).owners, { "1-101": 102 });
  assert.deepEqual((moved.verified as never as { owners: object; skips: object }).skips, { "2-102": true });
  assert.deepEqual((moved.verified as never as { fixed: object }).fixed, { "1-101": 102 });
  assert.deepEqual(moved.recap, { todo: [101, 102], posts: { "101": { id: "m" } } });
});


// ---------- more orders: saves and answers around the reminders, the start and the sync ----------

test("a saved order or skip between the reminders sends no extra ping, and the reminder lists only who said Missing", async () => {
  const w = await ready();
  at(w, 60); await run(w);
  await save(w, { "1-9": 1 }, { "1-12": true });
  assert.equal(w.pings().length, 2);
  at(w, 10); await run(w);
  assert.match(w.said("draft", "10-minute reminder")[0].content, /Nobody has said they'll miss it/);
  assert.equal(w.pings().length, 3);
});

test("after the start a traded pick redraws an unsaved board and leaves a saved one", async () => {
  const open = await ready();
  at(open, -10);
  trade(open, 4, 9, 1);
  await run(open, "sync");
  assert.equal(ownerOn(open, 4, 9), 1);
  const locked = await ready();
  await save(locked);
  at(locked, -10);
  trade(locked, 4, 9, 1);
  const drawn = locked.drawn.length;
  await run(locked, "sync");
  assert.equal(locked.drawn.length, drawn);
  assert.equal(trackerChanges(buildBoard(locked.data, { year: 2029, ledger: { picks: locked.trades } as never, state: locked.state(), activity: null })).length, 1);
});

test("once the class has synced, saves and presses are refused and the board is left as it was", async () => {
  const w = await ready();
  await save(w);
  const drawn = w.drawn.length;
  arrive(w.data);
  assert.match((await save(w, { "1-9": 1 })).message, /over or has changed/);
  await run(w, "sync");
  assert.equal(w.drawn.length, drawn);
  assert.match((await draftAnswer("test", "out", 0, user(w, "u1", "BUF"), GUILD, w.deps)).message, /draft is over/);
  await draftsync(w);
  assert.match((await draftAnswer("test", "out", 0, user(w, "u1", "BUF"), GUILD, w.deps)).message, /earlier draft/);
});

test("the admin tab: before and after the channels, with what has been posted", async () => {
  const w = draftWorld();
  const empty = (await draftView("test", w.deps))!;
  assert.equal(empty.channels, false);
  assert.equal(empty.at, null);
  assert.equal(empty.attendance.length, 8);
  assert.equal(empty.rounds.flatMap((r) => r.picks).length, 224);
  await setUp(w);
  await setDate(w);
  await press(w, "u1", "out");
  at(w, 55); await run(w);
  const v = (await draftView("test", w.deps))!;
  assert.equal(v.date, "2029-04-20");
  assert.equal(v.time, "20:00");
  assert.equal(v.attendance.find((t) => t.abbr === "BUF")!.answer, "out");
  const status = Object.fromEntries(v.status.map((s) => [s.label, s.value]));
  assert.equal(status["#draft post"], "Posted");
  assert.equal(status["#draftskips board"], "Posted");
  assert.equal(status["Calendar event"], "Made");
  assert.equal(status["Reminder 60 min before"], "Sent");
  assert.match(status["Reminder 10 min before"], /^Due /);
});

// ---------- guards of their own ----------

test("a tag line recorded but not marked as told is never sent again", async () => {
  const w = draftWorld();
  await setUp(w);
  w.writeFails = (next) => next.told !== undefined;
  await setDate(w);
  await run(w);
  await run(w);
  assert.equal(w.said("draft", "is set").length, 1);
});

test("a send Discord refused is sent again without needing the channel's history", async () => {
  const w = await ready();
  at(w, 58);
  w.fail(posting("1-hour reminder"), "403");
  await run(w);
  w.fail((m, p) => m === "GET" && p.endsWith("/messages?limit=100"), "403", 20);
  await run(w);
  assert.equal(reminders(w, "1-hour reminder"), 1);
});

test("no reminder is owed from the start of the draft on", async () => {
  const w = await ready();
  for (const now of [START, START + MIN]) assert.equal(reminderDue(w.state(), 10, now), false);
  assert.equal(reminderDue(w.state(), 10, START - MIN), true);
});

test("a date set inside a reminder's time sends no reminder even while the tag line is failing", async () => {
  const w = draftWorld();
  await setUp(w);
  w.fail(posting("is set"), "403", 100);
  at(w, 30);
  await setDate(w);
  await run(w);
  assert.equal(reminders(w, "1-hour reminder"), 0);
});

test("once members have been told, unreadable roles are not reported as an untold time", async () => {
  const w = await ready();
  w.fail((m, p) => p.endsWith("/roles"), "500", 100);
  const r = await run(w);
  assert.doesNotMatch(r.notes.join(" "), /draft time wasn't announced/);
});

test("a tag line still unsent at the start is never sent", async () => {
  const w = draftWorld();
  await setUp(w);
  w.fail(posting("is set"), "403");
  await setDate(w);
  at(w, -5);
  await run(w);
  assert.equal(w.pings().length, 0);
});

test("an unchanged post is not edited again", async () => {
  const w = await ready();
  const edits = () => w.calls.filter((c) => c.startsWith("PATCH") && c.includes("/messages/")).length;
  const before = edits();
  await run(w);
  await run(w, "sync");
  assert.equal(edits(), before);
});

test("no event is made for a draft that has started", async () => {
  const w = await ready();
  w.events.length = 0;
  at(w, -5);
  await run(w, "sync");
  assert.equal(w.events.length, 0);
});

test("a date set for the next draft while the recap is still posting is kept", async () => {
  const w = await ready();
  at(w, -200);
  arrive(w.data);
  w.fail((m, p) => m === "POST" && p.includes(w.state().recapId!), "403", 1);
  await draftsync(w);
  w.data.season.year = 2029;
  await setDate(w, "3/20/2030", "8pm");
  await run(w);
  assert.equal(w.messages("draftrecap").length, 8);
  assert.equal(w.state().at, "2030-03-21T00:00:00.000Z");
});

test("a date set before any run has seen the class keeps both, and posts nothing", async () => {
  const w = await ready();
  at(w, -200);
  arrive(w.data);
  w.data.season.year = 2029;
  await setDate(w, "3/20/2030", "8pm");
  assert.equal(w.messages("draftrecap").length, 0);
  await draftsync(w);
  assert.equal(w.messages("draftrecap").length, 8);
  assert.equal(w.state().at, "2030-03-21T00:00:00.000Z");
});

test("saving the same time again changes nothing, so a reminder still owed is sent", async () => {
  const w = await ready();
  at(w, 55);
  await setDate(w);
  await run(w);
  assert.equal(reminders(w, "1-hour reminder"), 1);
});
