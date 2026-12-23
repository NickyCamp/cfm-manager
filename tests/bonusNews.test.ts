// The congratulations post for a bonus week (src/lib/discord/bonusNews.ts): once per week and kind, only when switched on in a league
// with Tickets, mentioning only the LeagueMember role, and paid from its admin-only button. Discord and UnbelievaBoat are fakes;
// every id and name is made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { bonusView } from "../src/lib/activityPayouts/bonusApi";
import { bonusNewsStep, keepSeason } from "../src/lib/discord/activity";
import { announceBonuses, bonusTap, FIGURES_CHANGED, NEWS_NO_TICKETS, NEWS_OFF, ONLY_ADMINS, type BonusTap, type BonusTapEnv, type NewsDeps } from "../src/lib/discord/bonusNews";
import type { LinkedLeague } from "../src/lib/discord/links";
import { bonusWorld, CLEAN, flagged, inSeason, scheduled, season } from "./fixtures/bonusWorld";
import { LEAGUE, league, member, SLUG } from "./fixtures/payoutWorld";

type Msg = { id: string; content: string; components: { components: { custom_id: string; label: string }[] }[]; mentions: unknown; edits: number };

const FROM_THE_START = { season: 2027, stage: 0, week: 0 };

function server(o: Parameters<typeof bonusWorld>[0] = {}, slug = SLUG) {
  const x = bonusWorld({ ...o, settings: { activityBonusNews: FROM_THE_START, ...o.settings } });
  const s = {
    messages: [] as Msg[], ids: 0, news: "news" as string | null,
    roles: [{ id: "guild", name: "@everyone" }, { id: "role-9", name: "League Member" }, { id: "role-1", name: "admin" }],
    /** What the next POST answers. 0: no answer. */
    fail: null as number | null,
    /** A POST that fails above is taken all the same. */
    taken: false,
    /** How many more writes of the activity state find its lock held. */
    busy: 0,
    /** The bonus post lock is held by another run. */
    locked: false, inLock: false,
    /** Whether it is held can't be checked. */
    unread: false,
    calls: [] as string[],
    /** Reads of the league's bonuses made outside the bonus post lock. */
    outside: 0,
  };
  const lg = (): LinkedLeague => ({ id: LEAGUE, slug, name: "Test League", is_public: true, settings: { ...x.w.settings, discord: { guildId: "guild", channelId: s.news }, activity: x.w.st } });
  const ok = (data: unknown = {}) => ({ ok: true, status: 200, data: data as Record<string, unknown> });
  const deps: NewsDeps = {
    league: async () => lg(),
    view: (_slug, leagueId, year) => { if (!s.inLock) s.outside++; return bonusView(SLUG, leagueId, year, x.deps); },
    usesTickets: async () => x.w.tickets,
    botId: async () => "bot",
    wait: async () => {},
    lock: async (_l, busy, fn, unread) => {
      if (s.unread) return unread;
      if (s.locked || s.inLock) return busy;
      s.inLock = true;
      try { return await fn(); } finally { s.inLock = false; }
    },
    dc: async (method, path, body) => {
      s.calls.push(`${method} ${path}`);
      if (path.endsWith("/roles")) return ok(s.roles);
      if (method === "GET") return ok([...s.messages].reverse().map((z) => ({ id: z.id, content: z.content, components: z.components, author: { id: "bot" } })));
      const m = body as { content: string; components: Msg["components"]; allowed_mentions: unknown };
      if (method === "POST") {
        const take = () => { const id = `msg-${++s.ids}`; s.messages.push({ id, content: m.content, components: m.components, mentions: m.allowed_mentions, edits: 0 }); return id; };
        if (s.fail != null) { if (s.taken) take(); return { ok: false, status: s.fail, data: {} }; }
        return ok({ id: take() });
      }
      const old = s.messages.find((z) => path.endsWith(`/${z.id}`));
      if (!old) return { ok: false, status: 404, data: {} };
      Object.assign(old, { content: m.content, components: m.components, edits: old.edits + 1 });
      return ok({ id: old.id });
    },
    posts: async (_l, edit) => {
      if (s.busy > 0) { s.busy--; return null; }
      return edit((x.w.st.bonusPosts ||= {}));
    },
  };
  const env: BonusTapEnv = {
    isAdmin: async (i) => Boolean(i.member?.roles?.includes("role-1")),
    league: async () => lg(),
    usesTickets: async () => x.w.tickets,
    pay: (_leagueId, _userId, by) => ({ ...x.deps, adminName: async () => by }),
  };
  const update = (only?: { season: number; week: number }) => announceBonuses(slug, { only }, deps);
  const press = (customId = s.messages.at(-1)!.components[0].components[0].custom_id, roles = ["role-1"], guild = "guild") => {
    const tap: BonusTap = { guild_id: guild, data: { custom_id: customId }, member: { roles, user: { id: "100", username: "presser" } } };
    return bonusTap(tap, env);
  };
  const patched = () => s.calls.filter((c) => c.startsWith("PATCH")).map((c) => c.split("/").at(-1));
  return { ...x, s, news: deps, update, press, patched };
}
/** Two clean weeks, each announced in its own post. */
async function twoWeeks() {
  const x = server({ st: season({ "1:0": [["played", CLEAN]], "1:1": [["played", CLEAN]] }), d: inSeason(2) });
  await x.update();
  assert.deepEqual(x.s.messages.map((m) => /Week \d/.exec(m.content)![0]), ["Week 1", "Week 2"]);
  return x;
}
const buttons = (m: Msg) => m.components.flatMap((r) => r.components);
const CLEAN_LINE = "🎉 <@&role-9> Clean week! Every user game in Week 1 was played. Everyone earns 2,500 Tickets.";

test("a clean week is announced once, with the role, the button and no other mention; a re-sync posts nothing more", async () => {
  const slug = "a".repeat(40);
  const x = server({}, slug);
  assert.deepEqual(await x.update(), {});
  await x.update();
  await x.update();
  assert.equal(x.s.messages.length, 1);
  const [m] = x.s.messages;
  assert.equal(m.content, CLEAN_LINE);
  assert.deepEqual(m.mentions, { parse: [], roles: ["role-9"] });
  const [b, ...more] = buttons(m);
  assert.deepEqual([more.length, b.label], [0, "Pay bonus"]);
  assert.match(b.custom_id, new RegExp(`^actbon\\|2027\\|0\\|clean\\|${slug}\\|[0-9a-f]{12}$`));
  assert.ok(b.custom_id.length <= 100);
  assert.deepEqual(Object.keys(x.w.st.bonusPosts!), ["2027:0:clean"]);
});

test("only the LeagueMember role can be pinged; without one the post goes out with no mention", async () => {
  const x = server();
  const sent: unknown[] = [];
  const dc = x.news.dc;
  x.news.dc = (method, path, body) => { if (method === "POST") sent.push((body as { allowed_mentions: unknown }).allowed_mentions); return dc(method, path, body); };
  await x.update();
  assert.deepEqual(sent, [{ parse: [], roles: ["role-9"] }]);

  const none = server();
  none.s.roles = [{ id: "guild", name: "@everyone" }, { id: "role-2", name: "League Members VIP" }];
  await none.update();
  assert.equal(none.s.messages[0].content, "🎉 Clean week! Every user game in Week 1 was played. Everyone earns 2,500 Tickets.");
});

test("a Canadian week has its own line", async () => {
  const x = server({ st: season({ "1:0": [["forced", { 1: ["Alpha", "M"] }], ["played", CLEAN]] }) });
  await x.update();
  assert.equal(x.s.messages[0].content, "🎉 <@&role-9> Canadian clean week! Only one user game in Week 1 was forced or simmed. Everyone earns 1,000 Tickets.");
});

test("nothing is posted with the switch off, without Tickets, or without a news channel", async () => {
  const off = server();
  delete off.w.settings.activityBonusNews;
  await off.update();
  const none = server();
  none.w.tickets = false;
  await none.update();
  const nowhere = server();
  nowhere.s.news = null;
  assert.match((await nowhere.update()).problem!, /news channel/);
  for (const x of [off, none, nowhere]) assert.deepEqual([x.s.messages.length, x.w.st.bonusPosts ?? {}], [0, {}]);
});

test("playoffs and preseason are never announced", async () => {
  const x = server({ st: season({ "0:1": [["played", CLEAN]], "1:18": [["played", CLEAN]], "1:22": [["played", CLEAN]] }), d: league() });
  await x.update();
  assert.equal(x.s.messages.length, 0);
});

test("a flagged week is announced only once it's answered: the early advance on Confirm", async () => {
  const x = server({ st: flagged(), settings: scheduled });
  await x.update();
  assert.equal(x.s.messages.length, 0, "held");
  await x.post({ op: "early", season: 2027, week: 0, decision: "confirmed" });
  await x.update();
  await x.update();
  assert.equal(x.s.messages.length, 1);
  assert.equal(x.s.messages[0].content, "🎉 <@&role-9> Extreme early advance! Week 1 was done a day ahead of schedule. Everyone earns 10,000 Tickets.");
  assert.match(buttons(x.s.messages[0])[0].custom_id, /\|0\|early\|/);
  assert.match((await x.press()).reply, /paid 2 \(20,000 Tickets\)/);
});

test("rejected, the clean bonus is the one announced", async () => {
  const x = server({ st: flagged(), settings: scheduled });
  await x.post({ op: "early", season: 2027, week: 0, decision: "rejected" });
  await x.update();
  assert.deepEqual(x.s.messages.map((m) => m.content), [CLEAN_LINE]);
});

test("only this server's admins can press it, and not once it's switched off or Tickets are gone", async () => {
  const x = server();
  await x.update();
  assert.deepEqual(await x.press(undefined, ["member-role"]), { reply: ONLY_ADMINS });
  assert.match((await x.press(undefined, ["role-1"], "another-guild")).reply, /isn't valid/);
  x.w.tickets = false;
  assert.equal((await x.press()).reply, NEWS_NO_TICKETS);
  x.w.tickets = true;
  delete x.w.settings.activityBonusNews;
  assert.equal((await x.press()).reply, NEWS_OFF);
  assert.deepEqual([x.w.calls.length, x.w.rows.length], [0, 0]);
});

test("a double press pays each user once; the post then says so and the button goes", async () => {
  const x = server();
  await x.update();
  const id = buttons(x.s.messages[0])[0].custom_id;
  const both = await Promise.all([x.press(), x.press()]);
  assert.deepEqual(x.w.calls.map((c) => c.discordId).sort(), ["discord-1", "discord-2"]);
  assert.equal(x.w.rows.length, 2);
  assert.ok(x.w.rows.every((r) => r.paid_by === "presser"));
  assert.ok(x.w.calls.every((c) => !c.reason.includes("presser")));
  assert.equal(both.map((r) => Number(/paid (\d+)/.exec(r.reply)![1])).reduce((a, b) => a + b), 2);
  await x.update();
  assert.deepEqual([x.s.messages[0].content, buttons(x.s.messages[0])], [`${CLEAN_LINE}\n✅ Paid to 2 users.`, []]);
  assert.match((await x.press(id)).reply, /paid 0 [\s\S]*Nobody was left to pay/);
  const edits = x.s.messages[0].edits;
  await x.update();
  assert.deepEqual([x.s.messages[0].edits, x.w.calls.length], [edits, 2], "a paid-up post is left alone");
});

test("whoever couldn't be paid is said so, and the button stays", async () => {
  const x = server({ members: [member(1, "alpha")] });
  await x.update();
  assert.match((await x.press()).reply, /paid 1 \(2,500 Tickets\) · failed 0 · waiting 0 \(check UnbelievaBoat\) · not linked 1/);
  await x.update();
  assert.equal(x.s.messages[0].content, `${CLEAN_LINE}\n✅ Paid to 1 user.\nNot paid yet: 1 not linked to Discord.`);
  assert.equal(buttons(x.s.messages[0]).length, 1);
  // marked by hand on the site: the post catches up
  await x.pay(0, "clean", "bravo", 2_500, "mark");
  await x.update();
  assert.deepEqual([x.s.messages[0].content, buttons(x.s.messages[0])], [`${CLEAN_LINE}\n✅ Paid to 2 users.`, []]);
});

test("figures that changed since the post was drawn pay nothing and redraw it", async () => {
  const x = server();
  await x.update();
  await x.post({ op: "rates", clean: "3000", canadian: "1000", early: "10000" });
  assert.deepEqual(await x.press(), { reply: FIGURES_CHANGED, slug: SLUG, week: { season: 2027, week: 0 } });
  assert.equal(x.w.calls.length, 0);
  await x.update();
  assert.match(x.s.messages[0].content, /earns 3,000 Tickets/);
  assert.match((await x.press()).reply, /paid 2 \(6,000 Tickets\)/);
});

test("a late early advance gets its own post and pays the difference; the old post loses its button", async () => {
  const x = server({ settings: scheduled, members: [member(1, "alpha")] });
  await x.update();
  await x.press();
  x.w.st.advances = flagged().advances;
  await x.update();
  assert.match(x.s.messages[0].content, /On hold/);
  assert.deepEqual(buttons(x.s.messages[0]), []);
  await x.post({ op: "early", season: 2027, week: 0, decision: "confirmed" });
  await x.update();
  await x.update();
  assert.equal(x.s.messages.length, 2);
  assert.match(x.s.messages[0].content, /✅ Paid to 1 user\.\nThe early advance bonus replaces this one\./);
  assert.match((await x.press()).reply, /paid 1 \(7,500 Tickets\)/);
  assert.deepEqual(x.w.calls.map((c) => c.amount), [2_500, 7_500]);
});

test("a deleted post isn't sent again, and the site still pays", async () => {
  const x = server();
  await x.update();
  x.s.messages = [];
  assert.equal((await x.pay(0, "clean", "alpha", 2_500)).body.result, "paid");
  await x.update();
  await x.update();
  assert.equal(x.s.messages.length, 0);
  assert.equal(x.w.st.bonusPosts!["2027:0:clean"].done, true);
});

// ---------- redraws ----------

test("only a post whose figures changed is edited, newest first", async () => {
  const x = await twoWeeks();
  await x.update();
  await x.update();
  assert.deepEqual(x.patched(), []);
  await x.post({ op: "rates", clean: "3000", canadian: "1000", early: "10000" });
  await x.update();
  assert.deepEqual(x.patched(), ["msg-2", "msg-1"]);
  await x.update();
  assert.equal(x.patched().length, 2);
});

test("a payment redraws only its own week's post", async () => {
  const x = await twoWeeks();
  await x.post({ op: "rates", clean: "3000", canadian: "1000", early: "10000" });
  await x.pay(0, "clean", "alpha", 3_000);
  await x.update({ season: 2027, week: 0 });
  assert.deepEqual(x.patched(), ["msg-1"]);
  assert.deepEqual((await x.press()).slug, SLUG);
  assert.deepEqual((await x.press()).week, { season: 2027, week: 1 });
});

test("one redraw at a time, from data read under its lock", async () => {
  const x = await twoWeeks();
  assert.equal(x.s.outside, 0);
  await x.pay(0, "clean", "alpha", 2_500);
  x.s.locked = true;
  const before = x.s.calls.length;
  assert.match((await x.update()).problem!, /already/);
  assert.equal(x.s.calls.length, before);
  x.s.locked = false;
  await x.update();
  assert.deepEqual([x.patched(), x.s.outside], [["msg-1"], 0]);
});

test("a lock that couldn't be checked is said, not called another run, and Pay doesn't count it as paid", async () => {
  const x = server({ st: flagged(), settings: scheduled });
  await x.post({ op: "early", season: 2027, week: 0, decision: "confirmed" });
  await x.update();
  x.s.unread = true;
  assert.equal((await x.update()).problem, "Couldn't check the lock. Try again.");
  x.w.unchecked = true;
  const { reply } = await x.press();
  assert.match(reply, /Couldn't check the lock\. Try again\. Stopped there: 1 not tried/);
  assert.doesNotMatch(reply, /Skipped/);
  assert.equal(x.w.calls.length, 0);
});

test("Pay doesn't count a busy early lock as paid", async () => {
  const x = server({ st: flagged(), settings: scheduled });
  await x.post({ op: "early", season: 2027, week: 0, decision: "confirmed" });
  await x.update();
  x.w.held = true;
  const { reply } = await x.press();
  assert.match(reply, /Busy: [^\n]*Try again in a moment\. Stopped there: 1 not tried/);
  assert.doesNotMatch(reply, /Skipped/);
});

test("a redraw stops at its time budget and lets the lock go", async () => {
  const x = await twoWeeks();
  await x.post({ op: "rates", clean: "3000", canadian: "1000", early: "10000" });
  const dc = x.news.dc;
  let edits = 0;
  x.news.dc = (method, path, body) => (method === "PATCH" && ++edits === 1 ? new Promise((r) => setTimeout(() => r(dc(method, path, body)), 80)) : dc(method, path, body));
  assert.match((await announceBonuses(SLUG, { ms: 20 }, x.news)).problem!, /time/);
  assert.equal(x.s.inLock, false);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(edits, 1, "nothing more once the time is up");
});

test("last season's posts are left as they are", async () => {
  const x = await twoWeeks();
  await x.pay(0, "clean", "alpha", 2_500);
  keepSeason(x.w.st, league({ year: 2028, stage: 0 }));
  Object.assign(x.w.st, { season: 2028, games: {}, wrapped: [] });
  x.w.d = league({ year: 2028, stage: 1, week: 0 });
  await x.update();
  assert.deepEqual([x.patched(), x.s.messages.length], [[], 2]);
  assert.equal((await x.pay(0, "clean", "bravo", 2_500)).body.result, "paid", "the site still pays");
});

// ---------- the message's id ----------

test("a held activity lock is waited for, so the message's id is saved", async () => {
  const x = server();
  const dc = x.news.dc;
  x.news.dc = (method, path, body) => { if (method === "POST") x.s.busy = 3; return dc(method, path, body); };
  await x.update();
  assert.equal(x.w.st.bonusPosts!["2027:0:clean"].messageId, "msg-1");
});

test("an id that couldn't be saved is found again in the channel, not posted twice", async () => {
  const x = server();
  const dc = x.news.dc;
  x.news.dc = (method, path, body) => { if (method === "POST") x.s.busy = 1000; return dc(method, path, body); };
  await x.update();
  assert.equal(x.w.st.bonusPosts!["2027:0:clean"].messageId, "");
  x.s.busy = 0;
  await x.update();
  await x.update();
  assert.deepEqual([x.s.messages.length, x.w.st.bonusPosts!["2027:0:clean"].messageId], [1, "msg-1"]);
});

test("a refused post is tried again, even if the lock was held when it was refused", async () => {
  for (const held of [0, 1000]) {
    const x = server();
    const dc = x.news.dc;
    x.news.dc = (method, path, body) => { if (method === "POST") x.s.busy = held; return dc(method, path, body); };
    x.s.fail = 403;
    assert.match((await x.update()).problem!, /403/);
    x.news.dc = dc;
    x.s.busy = 0;
    x.s.fail = null;
    await x.update();
    await x.update();
    assert.equal(x.s.messages.length, 1, `held: ${held}`);
  }
});

test("a post Discord never answered is adopted if it got there, and sent if it didn't", async () => {
  for (const status of [0, 500]) {
    for (const taken of [true, false]) {
      const x = server();
      Object.assign(x.s, { fail: status, taken });
      assert.ok((await x.update()).problem);
      x.s.fail = null;
      await x.update();
      await x.update();
      assert.equal(x.s.messages.length, 1, `status ${status}, taken ${taken}`);
      assert.equal(x.w.st.bonusPosts!["2027:0:clean"].messageId, "msg-1");
    }
  }
});

test("a lost post is still found after an early advance has replaced its week's bonus", async () => {
  const x = server({ st: flagged(), settings: scheduled });
  x.w.st.earlyDecisions = { "2027:0": "rejected" };
  Object.assign(x.s, { fail: 500, taken: true });
  await x.update();
  x.s.fail = null;
  x.w.st.earlyDecisions = { "2027:0": "confirmed" };
  await x.update();
  await x.update();
  assert.equal(x.w.st.bonusPosts!["2027:0:clean"].messageId, "msg-1");
  assert.match(x.s.messages[0].content, /replaces/);
  assert.equal(x.s.messages.length, 2);
});

// ---------- the switch ----------

test("turning the switch on passes over every week that was already there, flags waiting included", async () => {
  const x = server({ st: flagged(), d: inSeason(1), settings: { ...scheduled, activityBonusNews: undefined } });
  assert.equal((await x.post({ op: "news", on: true })).status, 200);
  assert.deepEqual(x.w.settings.activityBonusNews, { season: 2027, stage: 1, week: 1 });
  await x.update();
  await x.post({ op: "early", season: 2027, week: 0, decision: "confirmed" });
  await x.update();
  assert.equal(x.s.messages.length, 0);
  // week 1 ends after the switch went on
  x.w.st.games["200"] = { ...x.w.st.games["100"], wk: "1:1" };
  x.w.st.wrapped.push("1:1");
  x.w.d = inSeason(2);
  await x.update();
  assert.deepEqual(x.s.messages.map((m) => m.content.includes("Week 2")), [true]);
  assert.equal((await x.post({ op: "news", on: false })).status, 200);
  assert.equal(x.w.settings.activityBonusNews, undefined);
});

test("until the bonus table can be read, nothing is posted and the switch won't turn on", async () => {
  for (const broken of [{ missing: true }, { broken: true }]) {
    const x = server(broken);
    await x.update();
    assert.equal(x.s.messages.length, 0);
    assert.deepEqual(x.w.st.bonusPosts ?? {}, {});
    delete x.w.settings.activityBonusNews;
    const r = await x.post({ op: "news", on: true });
    assert.equal(r.status, 503);
    assert.match(r.body.error as string, /database isn't ready/);
    assert.equal(x.w.settings.activityBonusNews, undefined);
    assert.equal((await x.view()).ready, false);
  }
});

test("a failure or a hang stays here", async () => {
  const x = server();
  x.news.dc = async () => { throw new Error("Discord is down"); };
  assert.deepEqual(await bonusNewsStep(SLUG, {}, (slug, o) => announceBonuses(slug, o, x.news)), { problem: "Discord is down" });
  assert.deepEqual(await bonusNewsStep(SLUG, {}, async () => { throw new Error("the post code broke"); }), { problem: "the post code broke" });
  x.news.dc = () => new Promise(() => {});
  assert.match((await announceBonuses(SLUG, { ms: 30 }, x.news)).problem!, /time/);
  assert.deepEqual(await bonusNewsStep(SLUG, { endsAt: Date.now() + 5_000 }, async () => assert.fail("no time left: skipped")), { problem: "No time left; it's done at the next update." });
});
