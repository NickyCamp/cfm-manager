// #activity-payouts (src/lib/discord/activityPayoutChannel.ts): no button before the season can be paid, only the server's admins can
// press it, nobody is paid twice however it's pressed, a redraw edits the same message and keeps each status, the season rollover,
// and a Discord failure that stays in this channel. Discord and UnbelievaBoat are fakes; every id and name is made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { depsForAdmin, getPayouts, NO_CURRENT, NO_TICKETS, NOT_READY, postPayouts, redrawAfter, seasonView, type PayoutView } from "../src/lib/activityPayouts/api";
import { keepSeason, payoutPostStep } from "../src/lib/discord/activity";
import { FIGURES_CHANGED, ONLY_ADMINS, POSTING_OFF, payAllTap, realChannelDeps, redrawPayoutPost, removePayoutChannel, type ChannelDeps, type PayAllEnv, type PayAllTap, type PayoutChannel } from "../src/lib/discord/activityPayoutChannel";
import { removeActivityChannels } from "../src/lib/discord/activity";
import type { PayoutPicture } from "../src/lib/discord/activityPayoutImage";
import type { LinkedLeague } from "../src/lib/discord/links";
import { usesTickets } from "../src/lib/tickets";
import { onStoppedClock } from "./fixtures/stoppedClock";
import { LEAGUE, league, member, SLUG, state, team, world } from "./fixtures/payoutWorld";

type Msg = { id: string; content: string; components: { components: { custom_id: string; label: string }[] }[]; picture: PayoutPicture; edits: number };

/** A league that has Tickets set up (Option B here). */
const TICKETS = { tickets: { enabled: false, field: "cash", mode: "prize" } };

/** A server with the Activity category, over a payout world. Tickets are set up and posting is switched on unless the settings say otherwise. */
function server(o: Parameters<typeof world>[0] = {}, slug = SLUG) {
  const w = world({ ...o, settings: o.settings ?? { ...TICKETS, activityPayoutPosting: true } });
  const s = {
    channels: [{ id: "cat", name: "Activity", type: 4 } as { id: string; name: string; type: number; parent_id?: string }],
    messages: [] as Msg[], saved: null as PayoutChannel | null, made: 0, ids: 0,
    /** Set to make every Discord call fail: "status" answers 500, "throw" throws. */
    down: null as "status" | "throw" | null,
    /** A call Discord never answers: "lost" does nothing, "done" carries it out first. */
    hang: null as null | ((method: string, path: string) => "lost" | "done" | null),
    /** How long the channel list takes. */
    slow: 0, held: false,
    /** Whether the lock is held can't be checked. */
    unread: false,
    /** How many times the lock was asked for. */
    locks: 0,
  };
  const never = <T,>() => new Promise<T>(() => {});
  const lg = (): LinkedLeague => ({ id: LEAGUE, slug, name: "Test League", is_public: true, settings: { ...w.w.settings, discord: { guildId: "guild" }, activity: { categoryId: "cat" }, ...(s.saved ? { activityPayoutPost: structuredClone(s.saved) } : {}) } });
  const drawn = new Map<Buffer, PayoutPicture>();
  const ok = (data: unknown = {}) => ({ ok: true, status: 200, data: data as Record<string, unknown> });
  const deps: ChannelDeps = {
    league: async () => lg(),
    view: (_slug, leagueId, season) => seasonView(SLUG, leagueId, season, w.deps),
    teams: async () => [],
    draw: async (picture) => { const data = Buffer.from("png"); drawn.set(data, picture); return { data, filename: "activity-payouts.png", contentType: "image/png" }; },
    botId: async () => "bot",
    usesTickets: () => w.deps.usesTickets(SLUG),
    wait: () => new Promise((r) => setTimeout(r, 10)),
    dc: async (method, path, body, files) => {
      const hang = s.hang?.(method, path);
      if (hang === "lost") return never();
      if (method === "GET" && path.includes("/messages")) return ok([...s.messages].reverse().map((m) => ({ id: m.id, content: m.content, author: { id: "bot", bot: true } })));
      if (method === "GET" && s.slow) await new Promise((r) => setTimeout(r, s.slow));
      if (hang === "done" && method === "POST") {
        const m = body as { content: string; components: Msg["components"] };
        s.messages.push({ id: `msg-${++s.ids}`, content: m.content, components: m.components, picture: drawn.get(files![0].data)!, edits: 0 });
        return never();
      }
      if (s.down === "throw") throw new Error("Discord is down");
      if (s.down) return { ok: false, status: 500, data: {} };
      if (method === "GET") return ok(s.channels);
      if (method === "DELETE") { s.channels = s.channels.filter((c) => !path.endsWith(`/${c.id}`)); return ok(); }
      const m = body as { content: string; components: Msg["components"] };
      const picture = drawn.get(files![0].data)!;
      if (method === "POST") {
        const id = `msg-${++s.ids}`;
        s.messages.push({ id, content: m.content, components: m.components, picture, edits: 0 });
        return ok({ id });
      }
      const old = s.messages.find((x) => path.endsWith(`/${x.id}`));
      if (!old) return { ok: false, status: 404, data: {} };
      Object.assign(old, { content: m.content, components: m.components, picture, edits: old.edits + 1 });
      return ok({ id: old.id });
    },
    create: async (_g, body) => {
      if (s.hang?.("POST", "create")) return never(); const id = `chan-${++s.made}`; s.channels.push({ ...(body as { name: string; type: number; parent_id: string }), id }); return ok({ id }); },
    repair: async () => {},
    save: async (_l, saved) => { s.saved = saved; },
    lock: async (_l, busy, fn, unread) => {
      s.locks++;
      if (s.unread) return unread;
      if (s.held) return busy;
      s.held = true;
      try { return await fn(); } finally { s.held = false; }
    },
  };
  const env: PayAllEnv = {
    isAdmin: async (i) => Boolean(i.member?.roles?.includes("admin-role")),
    league: async () => lg(),
    usesTickets: () => w.deps.usesTickets(SLUG),
    pay: (leagueId, userId, by) => depsForAdmin(leagueId, userId, by, w.deps),
  };
  const redraw = () => redrawPayoutPost(slug, {}, deps);
  w.deps.removeChannel = () => removePayoutChannel(slug, deps);
  /** The Activity tab's switch. */
  const post = (on: boolean) => postPayouts(SLUG, { op: "channel", on }, w.deps);
  const press = (customId = s.messages.at(-1)?.components[0]?.components[0].custom_id ?? `actpay|2027|${slug}`, roles = ["admin-role"], guild = "guild") => {
    const tap: PayAllTap = { guild_id: guild, data: { custom_id: customId }, member: { roles, user: { id: "100", username: "presser" } } };
    return payAllTap(tap, env);
  };
  const statuses = (m = s.messages.at(-1)!) => Object.fromEntries(m.picture.rows.map((r) => [r.name, r.status]));
  return { ...w, s, chan: deps, env, redraw, press, statuses, post };
}
const buttons = (m: Msg) => m.components.flatMap((r) => r.components);

test("before the season is over the post is Projected, with no button and no statuses", async () => {
  const x = server({ d: league({ stage: 1, week: 5 }) });
  assert.deepEqual(await x.redraw(), { channelId: "chan-1" });
  const [m] = x.s.messages;
  assert.match(m.content, /2027 activity payouts · Projected/);
  assert.match(m.content, /100,000 − 15,000 per miss\. Total: 155,000 Tickets/);
  assert.deepEqual([buttons(m), x.statuses(), m.picture.total], [[], { Alpha: "", Bravo: "" }, 155_000]);
  assert.deepEqual(m.picture.rows.map((r) => [r.name, r.misses, r.payout]), [["Bravo", 0, 100_000], ["Alpha", 3, 55_000]]);
  assert.match((await x.press(`actpay|2027|${SLUG}`)).reply, /isn't over yet/);
  assert.equal(x.w.calls.length, 0);
});

test("once it's payable there's one Pay all button, its id within Discord's 100 characters", async () => {
  const slug = "a".repeat(40);
  const x = server({}, slug);
  await x.redraw();
  const [b, ...more] = buttons(x.s.messages[0]);
  assert.deepEqual([more.length, b.label], [0, "Pay all unpaid"]);
  assert.match(b.custom_id, new RegExp(`^actpay\\|2027\\|${slug}\\|[0-9a-f]{12}$`));
  assert.ok(b.custom_id.length <= 100);
});

test("only this server's admins can press it", async () => {
  const x = server();
  await x.redraw();
  assert.deepEqual(await x.press(undefined, ["member-role"]), { reply: ONLY_ADMINS });
  assert.match((await x.press(undefined, ["admin-role"], "another-guild")).reply, /isn't valid/);
  assert.equal(x.w.calls.length, 0);
  assert.equal(x.w.rows.length, 0);
});

test("a double press pays each user once; the post then shows them paid and the button goes", async () => {
  const x = server();
  await x.redraw();
  const id = buttons(x.s.messages[0])[0].custom_id;
  const both = await Promise.all([x.press(), x.press()]);
  assert.deepEqual(x.w.calls.map((c) => c.discordId).sort(), ["discord-1", "discord-2"]);
  assert.equal(x.w.rows.length, 2);
  assert.ok(x.w.rows.every((r) => r.paid_by === "presser"));
  assert.ok(x.w.calls.every((c) => !c.reason.includes("presser")));
  const paid = both.map((r) => Number(/paid (\d+)/.exec(r.reply)![1]));
  assert.equal(paid[0] + paid[1], 2);
  await x.redraw();
  assert.deepEqual([x.statuses(), buttons(x.s.messages[0])], [{ Alpha: "Paid", Bravo: "Paid" }, []]);
  assert.match((await x.press(id)).reply, /paid 0 [\s\S]*Nobody was left to pay/);
  assert.equal(x.w.calls.length, 2);
});

test("Pay all stops at its time budget and says to tap again for the rest", async () => {
  const x = server();
  await x.redraw();
  let clock = 0;
  x.env.now = () => clock;
  x.w.answer = async () => { clock += 9 * 60_000; return { ok: true, id: x.w.calls.length }; };
  assert.match((await x.press()).reply, /paid 1 [\s\S]*Out of time: 1 not tried\. Tap Pay all unpaid again/);
  assert.equal(x.w.calls.length, 1);
  await x.redraw();
  assert.match((await x.press()).reply, /paid 1 /);
  assert.equal(x.w.calls.length, 2);
});

test("the button and the site's Pay at the same moment: one payment", async () => {
  const x = server();
  await x.redraw();
  await Promise.all([x.press(), postPayouts(SLUG, { op: "pay", season: 2027, key: "alpha", kind: "pay", expect: 55_000 }, x.deps)]);
  assert.deepEqual(x.w.calls.map((c) => c.discordId).sort(), ["discord-1", "discord-2"]);
});

test("the summary and the post: failed, waiting and not linked; the button stays while someone is payable", async () => {
  const st = state([{ 1: ["Alpha", "P"], 2: ["Bravo", "P"], 3: ["Cara", "P"], 4: ["Dee", "P"] }]);
  const d = league({}, [team(1, "AAA", "Alpha"), team(2, "BBB", "Bravo"), team(3, "CCC", "Cara"), team(4, "DDD", "Dee")]);
  const x = server({ st, d, members: [member(1, "alpha"), member(2, "bravo"), member(3, "cara")] });
  await x.redraw();
  x.w.answer = async () => (x.w.calls.length === 1 ? { ok: false, id: 1, error: "UnbelievaBoat 404: Unknown user" } : x.w.calls.length === 2 ? { ok: false, id: 2, error: "fetch failed" } : { ok: true, id: 3 });
  const r = await x.press();
  assert.match(r.reply, /paid 0 .* failed 1 · waiting 1 \(check UnbelievaBoat\) · not linked 1/);
  assert.match(r.reply, /1 not tried/, "no clear answer stops the run, as on the site");
  await x.redraw();
  assert.deepEqual(x.statuses(), { Alpha: "Unpaid", Bravo: "Waiting (check UnbelievaBoat)", Cara: "Unpaid", Dee: "Not linked" });
  assert.equal(buttons(x.s.messages[0]).length, 1);
  assert.match((await x.press()).reply, /paid 2 \(200,000 Tickets\) · failed 0 · waiting 1/);
  await x.redraw();
  assert.deepEqual(buttons(x.s.messages[0]), []);
});

test("a redraw edits the same message and keeps who is paid and how", async () => {
  const x = server();
  await x.redraw();
  await x.pay("alpha", 55_000);
  await x.mark("bravo", 100_000);
  await x.redraw();
  await x.redraw();
  assert.equal(x.s.messages.length, 1);
  assert.equal(x.s.made, 1);
  assert.deepEqual([x.s.messages[0].edits, x.statuses(), buttons(x.s.messages[0])], [2, { Alpha: "Paid", Bravo: "Paid by hand" }, []]);
  assert.ok(!x.s.messages[0].content.includes("Commish"));
  assert.deepEqual(x.s.saved, { channelId: "chan-1", posts: [{ season: 2027, messageId: "msg-1" }] });
});

test("a deleted message is posted again, and a deleted channel is made again", async () => {
  const x = server();
  await x.redraw();
  x.s.messages = [];
  await x.redraw();
  assert.deepEqual([x.s.messages.length, x.s.saved!.posts[0].messageId], [1, "msg-2"]);
  x.s.channels = x.s.channels.filter((c) => c.id === "cat");
  x.s.messages = [];
  await x.redraw();
  assert.deepEqual([x.s.made, x.s.saved!.channelId, x.s.saved!.posts.length], [2, "chan-2", 1]);
  await removePayoutChannel(SLUG, x.chan);
  assert.deepEqual([x.s.saved, x.s.channels.map((c) => c.id)], [null, ["cat"]]);
});

// ---------- the next season ----------

/** The league moves to 2028: 2027's totals are saved; `played` adds 2028's first counted week. */
function nextSeason(x: ReturnType<typeof server>, played: boolean) {
  const st = state(played ? [{ 1: ["Alpha", "P"], 2: ["Bravo", "M"] }] : [], 2028);
  st.history = { "2027": { alpha: [1, 3], bravo: [3, 0] } };
  st.historyTeams = { "2027": { alpha: ["AAA"], bravo: ["BBB"] } };
  x.w.st = st;
  x.w.d = league({ year: 2028, stage: 1, week: played ? 1 : 0 });
}

test("next season, everyone paid: the post waits for the first game, then is replaced in place", async () => {
  const x = server();
  await x.redraw();
  await x.press();
  nextSeason(x, false);
  await x.redraw();
  assert.match(x.s.messages[0].content, /^\*\*2027 activity payouts\*\*/);
  nextSeason(x, true);
  await x.redraw();
  assert.equal(x.s.messages.length, 1);
  assert.match(x.s.messages[0].content, /2028 activity payouts · Projected/);
  assert.deepEqual(x.s.saved!.posts, [{ season: 2028, messageId: "msg-1" }]);
});

test("next season, everyone paid but the free misses can't be worked out: the finished post isn't taken over", async (t) => {
  t.mock.method(console, "error", () => {});
  const x = server();
  await x.redraw();
  await x.press();
  nextSeason(x, true);
  x.w.st.admin = { freeMisses: {} as never };
  await x.redraw();
  assert.equal(x.s.messages.length, 2);
  assert.match(x.s.messages[0].content, /^\*\*2027 activity payouts\*\*/);
  assert.match(x.s.messages[1].content, /2028 activity payouts/);
});

test("next season, someone unpaid: the finished post stays with its button and the new one goes below", async () => {
  const x = server();
  await x.redraw();
  await x.pay("alpha", 55_000);
  const id = buttons(x.s.messages[0])[0].custom_id;
  nextSeason(x, true);
  await x.redraw();
  // earlier seasons show the tracker's saved keys as names, as the site's tab does
  const [old, now] = x.s.messages;
  assert.match(old.content, /^\*\*2027 activity payouts\*\*/);
  assert.deepEqual([x.statuses(old), buttons(old).map((b) => b.custom_id)], [{ alpha: "Paid", bravo: "Unpaid" }, [id]]);
  assert.match(now.content, /2028 activity payouts · Projected/);
  assert.deepEqual(buttons(now), []);
  assert.match((await x.press(id)).reply, /paid 1 /);
  await x.redraw();
  assert.deepEqual([x.statuses(old), buttons(old), x.s.messages.length], [{ alpha: "Paid", bravo: "Paid" }, [], 2]);
  assert.deepEqual(x.s.saved!.posts, [{ season: 2028, messageId: "msg-2" }], "a paid-up older post is left as it is");
});

test("an older post stays while a streak bonus on it is still to be sent", async () => {
  const st = cleanSeason();
  st.seed!.rows[0].ea = null;
  const x = server({ settings: STREAK, st });
  await x.redraw();
  await x.press();
  x.w.st.seed!.rows[0].ea = "Alpha";
  // the real rollover, so the season keeps its accounts and weeks and the past-seasons sheet stays
  const closed = x.w.st;
  keepSeason(closed, league({ year: 2028, stage: 1 }));
  nextSeason(x, true);
  const { history, historyTeams, historyTags, historyWeeks, seed } = closed;
  Object.assign(x.w.st, { history, historyTeams, historyTags, historyWeeks, seed });
  await x.redraw();
  const [old] = x.s.messages;
  assert.equal(x.s.messages.length, 2);
  assert.match(old.content, /^\*\*2027 activity payouts\*\*/);
  assert.equal(old.picture.rows.find((r) => /alpha/i.test(r.name))!.streak, "+10,000 not sent");
});

test("a bonus across two records is shown as not sent and counted as owed; one for someone who left is neither", async () => {
  const st = cleanSeason();
  st.seed!.rows[0].ea = null;
  const x = server({ settings: STREAK, st });
  await x.redraw();
  await x.press();
  x.w.st.seed!.rows[0].ea = "Alpha";
  x.w.rows.push({ ...structuredClone(x.w.rows.find((r) => r.user_key === "alpha")!), id: "p9", user_key: "alpha-old", user_name: "Alpha-old", aliases: ["alpha"], discord_user_id: "discord-7" });
  await x.redraw();
  const alpha = () => x.s.messages[0].picture.rows.find((r) => r.name === "Alpha")!;
  assert.equal(alpha().streak, "+10,000 not sent");
  assert.match(x.s.messages[0].content, /still unpaid 10,000\./);
  x.w.d = league({}, [team(1, "AAA", "Someone"), team(2, "BBB", "Bravo")]);
  await x.redraw();
  assert.deepEqual([alpha().streak, alpha().status.endsWith(" · not on a team")], ["—", true]);
  assert.match(x.s.messages[0].content, /still unpaid 0\./);
});

// ---------- old posts never cost the current one its draw ----------

test("with several old posts the current season's is drawn and on record, however slow they are", async (t) => {
  for (const opening of [false, true]) {
    const x = server();
    x.s.channels.push({ id: "chan-0", name: "activity-payouts", type: 0, parent_id: "cat" } as (typeof x.s.channels)[number]);
    const seasons = [2024, 2025, 2026, ...(opening ? [] : [2027])];
    x.s.messages = seasons.map((season) => ({ id: `old-${season}`, content: `**${season} activity payouts**`, components: [], picture: { title: "", subtitle: "", rows: [], total: 0 }, edits: 0 }));
    x.s.saved = { channelId: "chan-0", posts: seasons.map((season) => ({ season, messageId: `old-${season}` })) };
    const view = x.chan.view;
    let stuck = false;
    // opening: the newest earlier season is the one post looked at before the current one
    x.chan.view = (slug, id, season) => {
      if (season === null || season >= (opening ? 2026 : 2027)) return view(slug, id, season);
      stuck = true;
      return new Promise<never>(() => {});
    };
    const res = await onStoppedClock(t, 200, () => stuck, () => redrawPayoutPost(SLUG, { ms: 200 }, x.chan));
    assert.match(res.problem!, /Ran out of time/, String(opening));
    const taken = x.s.messages.find((m) => m.id === (opening ? "old-2026" : "old-2027"))!;
    assert.match(taken.content, /^\*\*2027 activity payouts/);
    assert.equal(taken.edits, 1);
    assert.equal(x.s.saved!.posts.find((p) => p.season === 2027)!.messageId, taken.id);
  }
});

// ---------- failures stay here ----------

test("without the table there is no button, and a press says the database isn't ready", async () => {
  const x = server({ missing: true });
  await x.redraw();
  assert.deepEqual(buttons(x.s.messages[0]), []);
  assert.equal((await x.press(`actpay|2027|${SLUG}`)).reply, NOT_READY);
  assert.equal(x.w.calls.length, 0);
});

test("records that can't be read leave the finished season's post as it was", async () => {
  const x = server();
  await x.redraw();
  const broken = world({ broken: true });
  x.chan.view = (_slug, leagueId, season) => seasonView(SLUG, leagueId, season, broken.deps);
  assert.match((await x.redraw()).problem!, /couldn't read/);
  assert.equal(x.s.messages[0].edits, 0);
  assert.equal(buttons(x.s.messages[0]).length, 1);
});

test("a Discord failure comes back as a note and never throws into the sync", async () => {
  for (const down of ["status", "throw"] as const) {
    const x = server();
    x.s.down = down;
    const r = await payoutPostStep(SLUG, {}, (slug, o) => redrawPayoutPost(slug, o, x.chan));
    assert.match(r.problem!, down === "throw" ? /Discord is down/ : /Discord said 500/);
  }
  assert.deepEqual(await payoutPostStep(SLUG, {}, async () => { throw new Error("the channel code broke"); }), { problem: "the channel code broke" });
});

// ---------- the time limit ----------

test("a Discord call that never answers is given up on, and the lock is let go", async (t) => {
  for (const stuck of [(m: string, p: string) => m === "GET" && p.endsWith("/channels"), (_m: string, p: string) => p === "create", (m: string, p: string) => m === "POST" && p.endsWith("/messages")]) {
    const x = server();
    let reached = false;
    x.s.hang = (m, p) => (stuck(m, p) ? ((reached = true), "lost") : null);
    const r = await onStoppedClock(t, 40, () => reached, () => redrawPayoutPost(SLUG, { ms: 40 }, x.chan));
    assert.match(r.problem!, /time/);
    assert.equal(x.s.held, false);
    x.s.hang = null;
    assert.equal((await x.redraw()).problem, undefined);
    assert.equal(x.s.messages.length, 1);
  }
});

test("nothing more is sent or saved once the time is up", async (t) => {
  const x = server();
  // the first read answers only after the time given has run out
  let asked = false, answer = () => {};
  const held = new Promise<void>((r) => { answer = r; });
  const dc = x.chan.dc;
  x.chan.dc = async (...call) => {
    if (call[0] === "GET") { asked = true; await held; }
    return dc(...call);
  };
  assert.match((await onStoppedClock(t, 20, () => asked, () => redrawPayoutPost(SLUG, { ms: 20 }, x.chan))).problem!, /time/);
  answer();
  await new Promise((r) => setTimeout(r, 150));
  assert.deepEqual([x.s.made, x.s.messages.length, x.s.saved], [0, 0, null]);
});

test("a post Discord took but never answered is found again, not posted twice", async (t) => {
  const x = server();
  x.s.hang = (m, p) => (m === "POST" && p.endsWith("/messages") ? "done" : null);
  const taken = () => x.s.messages.length > 0;
  assert.match((await onStoppedClock(t, 40, taken, () => redrawPayoutPost(SLUG, { ms: 40 }, x.chan))).problem!, /time/);
  x.s.hang = null;
  await x.redraw();
  assert.deepEqual([x.s.messages.length, x.s.messages[0].edits, x.s.saved!.posts], [1, 1, [{ season: 2027, messageId: "msg-1" }]]);
});

test("a redraw doesn't wait for one already running", async () => {
  const x = server();
  x.s.held = true;
  const r = await x.redraw();
  assert.match(r.problem!, /already/);
  assert.equal(x.s.messages.length, 0);
});

test("a lock that can't be checked deletes nothing and draws nothing, however long that lasts", async () => {
  const x = server();
  await x.redraw();
  const [saved, channels] = [x.s.saved, x.s.channels.length];
  x.s.unread = true;
  x.s.locks = 0;
  assert.match((await removePayoutChannel(SLUG, x.chan)).problem!, /Couldn't check the lock, so #activity-payouts wasn't deleted/);
  assert.deepEqual([x.s.saved, x.s.channels.length, x.s.locks], [saved, channels, 9]);
  assert.equal((await x.redraw()).problem, "Couldn't check the lock. Try again.");
});

test("removing the channel waits out a lock that couldn't be checked, but never goes ahead without it", async () => {
  // checked on the second try: removed as usual
  const x = server();
  await x.redraw();
  x.s.locks = 0;
  const lock = x.chan.lock;
  x.chan.lock = (l, busy, fn, unread) => { x.s.unread = !x.s.locks; return lock(l, busy, fn, unread); };
  assert.deepEqual(await removePayoutChannel(SLUG, x.chan), {});
  assert.deepEqual([x.s.saved, x.s.locks], [null, 2]);

  // unread once, then only busy: still not deleted unlocked
  const y = server();
  await y.redraw();
  const saved = y.s.saved;
  y.s.locks = 0;
  y.s.held = true;
  const held = y.chan.lock;
  y.chan.lock = (l, busy, fn, unread) => { y.s.unread = !y.s.locks; return held(l, busy, fn, unread); };
  assert.match((await removePayoutChannel(SLUG, y.chan)).problem!, /Couldn't check the lock/);
  assert.deepEqual([y.s.saved, y.s.locks], [saved, 9]);
});

test("a league that can't be read is not 'no channel to remove'", async () => {
  const x = server();
  await x.redraw();
  const saved = x.s.saved, league = x.chan.league;
  // never read: nobody knows there is a channel, so it isn't said to be there
  for (const [good, says] of [[0, /Couldn't read the league, so #activity-payouts wasn't checked\. If that channel is there, delete it by hand\./], [1, /Couldn't read the league, so #activity-payouts wasn't deleted: delete it by hand\./]] as const) {
    let reads = 0;
    x.chan.league = async (slug) => (reads++ < good ? league(slug) : null);
    assert.match((await removePayoutChannel(SLUG, x.chan)).problem!, says, `read ${good + 1}`);
    assert.deepEqual(x.s.saved, saved);
  }
});

test("with no channel saved, an unchecked lock doesn't say to delete one by hand", async () => {
  const x = server();
  x.s.unread = true;
  const { problem } = await removePayoutChannel(SLUG, x.chan);
  assert.equal(problem, "Couldn't check the lock, so #activity-payouts wasn't checked. If that channel is there, delete it by hand.");
});

test("/activitychannels Remove keeps the category while #activity-payouts may still be there", async () => {
  const st = { channelId: "a", seasonChannelId: "b", cycleChannelId: "c", categoryId: "cat" };
  for (const [payouts, category, says] of [
    [async () => ({}), true, /^$/],
    [async () => ({ problem: "Not deleted." }), false, /^Not deleted\. The category is left in place too/],
    [async () => { throw new Error("timeout"); }, false, /couldn't be deleted: delete it by hand\. The category is left in place too/],
  ] as const) {
    const gone: string[] = [];
    const { error } = console;
    console.error = () => {};
    const said = await removeActivityChannels(st, { dc: (async (_m: string, path: string) => { gone.push(path.split("/").at(-1)!); return { ok: true, status: 200, data: {} }; }) as never, payouts }).finally(() => { console.error = error; });
    assert.deepEqual(gone, ["a", "b", "c", ...(category ? ["cat"] : [])]);
    assert.match(said ?? "", says);
  }
});

test("the sync's payout step gets 20 seconds, or what's left of the route's time", async () => {
  const given: number[] = [];
  const spy = async (_s: string, o: { ms?: number }) => { given.push(o.ms!); return {}; };
  await payoutPostStep(SLUG, {}, spy);
  await payoutPostStep(SLUG, { endsAt: Date.now() + 120_000 }, spy);
  await payoutPostStep(SLUG, { endsAt: Date.now() + 18_000 }, spy);
  await payoutPostStep(SLUG, { endsAt: Date.now() + 5_000 }, spy);
  assert.deepEqual(given.slice(0, 2), [20_000, 20_000]);
  assert.ok(given[2] > 5_000 && given[2] <= 8_000, String(given[2]));
  assert.equal(given.length, 3, "no time left: skipped");
});

// ---------- bot-only ----------

test("the channel is made with only the bot able to post", async () => {
  const realFetch = globalThis.fetch, token = process.env.DISCORD_BOT_TOKEN;
  process.env.DISCORD_BOT_TOKEN = "test";
  const sent: { permission_overwrites: { id: string; allow: string; deny: string }[] }[] = [];
  globalThis.fetch = (async (u: string | URL | Request, init?: RequestInit) => {
    const url = String(u);
    const json = (x: unknown) => new Response(JSON.stringify(x), { status: 200 });
    if (url.endsWith("/users/@me")) return json({ id: "bot-1" });
    if (url.endsWith("/members/bot-1")) return json({ roles: ["bot-role"] });
    if (url.endsWith("/roles")) return json([{ id: "g-1", name: "@everyone", permissions: "0" }, { id: "bot-role", name: "CFM", permissions: "8" }, { id: "admin-role", name: "admin", permissions: "0" }]);
    sent.push(JSON.parse(String(init?.body)));
    return json({ id: "c-1" });
  }) as typeof fetch;
  try {
    await realChannelDeps.create("g-1", { name: "activity-payouts", type: 0 });
    await realChannelDeps.repair("g-1", "c-1", {});
    assert.equal(sent.length, 2);
    for (const b of sent) assert.deepEqual(b.permission_overwrites.map((o) => o.id), ["g-1", "bot-1"]);
  } finally { globalThis.fetch = realFetch; process.env.DISCORD_BOT_TOKEN = token; }
});

// ---------- the figures pressed on are the figures paid ----------

test("figures that changed since the post was drawn pay nothing and redraw it", async () => {
  for (const change of [
    (x: ReturnType<typeof server>) => { x.w.st.games["100"].by["1"].s = "P"; },
    (x: ReturnType<typeof server>) => { x.w.settings = { ...x.w.settings, activityPayout: { base: 200_000, perMiss: 15_000 } }; },
  ]) {
    const x = server();
    await x.redraw();
    change(x);
    const r = await x.press();
    assert.deepEqual(r, { reply: FIGURES_CHANGED, slug: SLUG });
    assert.equal(FIGURES_CHANGED, "The figures changed; the table was refreshed, check it and press again");
    assert.equal(x.w.calls.length, 0);
    await x.redraw();
    assert.match((await x.press()).reply, /paid 2 /);
  }
});

test("a site Pay, mark or amount change redraws the post; a refusal doesn't, and a redraw's failure never reaches the site", async () => {
  const run: Promise<unknown>[] = [];
  let redraws = 0;
  const later = (work: () => Promise<unknown>) => { run.push(work()); };
  const redraw = async () => { redraws++; };
  for (const body of [{ ok: true, result: "paid" }, { ok: true }, { ok: false, result: "unsure" }, { ok: false, result: "failed" }]) redrawAfter({ status: 200, body }, later, redraw);
  for (const reply of [{ status: 403, body: { ok: false } }, { status: 409, body: { ok: false, result: "skipped" } }]) redrawAfter(reply, later, redraw);
  assert.equal(redraws, 4);
  const paid = { status: 200, body: { ok: true } };
  assert.equal(redrawAfter(paid, () => { throw new Error("no request scope"); }, redraw), paid);
  assert.equal(redrawAfter(paid, later, async () => { throw new Error("Discord is down"); }), paid);
  await Promise.all(run);
});

// ---------- posts that go missing, and money still owed ----------

test("a finished season's unpaid post comes back when it's deleted, or its channel is", async () => {
  const x = server();
  await x.redraw();
  await x.pay("alpha", 55_000);
  nextSeason(x, true);
  await x.redraw();
  x.s.messages = x.s.messages.filter((m) => m.content.startsWith("**2028"));
  await x.redraw();
  assert.deepEqual(x.s.messages.map((m) => m.content.slice(2, 6)), ["2028", "2027"]);
  assert.equal(buttons(x.s.messages[1]).length, 1);
  assert.deepEqual(x.s.saved!.posts.map((p) => p.season), [2027, 2028]);
  x.s.channels = x.s.channels.filter((c) => c.id === "cat");
  x.s.messages = [];
  await x.redraw();
  assert.deepEqual(x.s.messages.map((m) => m.content.slice(2, 6)), ["2028", "2027"]); // the current season is drawn first
  await x.redraw();
  assert.equal(x.s.messages.length, 2);
});

test("a difference still owed keeps the post and its button, and the button pays it once", async () => {
  const x = server();
  await x.redraw();
  await x.press();
  x.w.st.games["100"].by["1"].s = "P"; // a miss is taken off after payment: 15,000 short
  await x.redraw();
  assert.equal(x.statuses().Alpha, "Paid 55,000 · 15,000 owed");
  assert.match(x.s.messages[0].content, /still unpaid 15,000/);
  assert.equal(buttons(x.s.messages[0]).length, 1);
  const both = await Promise.all([x.press(), x.press()]);
  assert.deepEqual(x.w.calls.map((c) => c.amount).sort((a, b) => a - b), [15_000, 55_000, 100_000]);
  assert.equal(both.map((r) => Number(/paid (\d+)/.exec(r.reply)![1])).reduce((a, b) => a + b), 1);
  await x.redraw();
  assert.deepEqual([x.statuses().Alpha, buttons(x.s.messages[0])], ["Paid", []]);
});

test("a difference still owed at the next season keeps the old post", async () => {
  const x = server();
  await x.redraw();
  await x.press();
  nextSeason(x, true);
  x.w.st.history!["2027"].alpha = [2, 2];
  await x.redraw();
  assert.equal(x.s.messages.length, 2);
  assert.equal(buttons(x.s.messages[0]).length, 1);
});

// ---------- the switch, and Tickets ----------

/** The server's channels other than the Activity category. */
const made = (x: ReturnType<typeof server>) => x.s.channels.filter((c) => c.id !== "cat");

test("off by default, or on without Tickets: no channel and no post", async () => {
  for (const o of [{ settings: TICKETS }, { settings: { ...TICKETS, activityPayoutPosting: false } }, { noWallet: true }]) {
    const x = server(o);
    assert.deepEqual(await x.redraw(), {});
    assert.deepEqual(await redrawPayoutPost(SLUG, { repair: true }, x.chan), {}, "/activitychannels");
    assert.deepEqual([made(x), x.s.messages, x.s.saved], [[], [], null]);
  }
  const off = server({ settings: TICKETS });
  await off.redraw();
  assert.equal(off.s.locks, 0, "a league that's off isn't written to");
});

test("on with Tickets: the channel and its post", async () => {
  const x = server();
  assert.deepEqual(await x.redraw(), { channelId: "chan-1" });
  assert.deepEqual([made(x).map((c) => c.name), x.s.messages.length], [["activity-payouts"], 1]);
});

test("Tickets taken away afterwards: what's there is left alone", async () => {
  const x = server();
  await x.redraw();
  x.w.noWallet = true;
  x.w.st.games["100"].by["1"].s = "P";
  assert.deepEqual(await x.redraw(), {});
  assert.deepEqual([x.s.messages[0].edits, made(x).length], [0, 1]);
});

test("the Activity tab shows the switch, and only a league with Tickets can turn it on", async () => {
  const x = server({ settings: TICKETS, noWallet: true });
  const view = async () => (await getPayouts(SLUG, null, x.deps)).body as unknown as PayoutView;
  assert.deepEqual((await view()).channel, { on: false, tickets: false });
  const refused = await x.post(true);
  assert.deepEqual([refused.status, refused.body.error, x.w.settings.activityPayoutPosting], [409, NO_TICKETS, undefined]);
  x.w.noWallet = false;
  assert.equal((await x.post(true)).body.ok, true);
  assert.deepEqual((await view()).channel, { on: true, tickets: true });
  x.w.admin = false;
  assert.equal((await x.post(false)).status, 403);
  assert.equal(x.w.settings.activityPayoutPosting, true);
});

test("turning it off deletes the channel, clears its state, and nothing is drawn or paid from it again", async () => {
  const x = server();
  await x.redraw();
  const id = buttons(x.s.messages[0])[0].custom_id;
  const off = await x.post(false);
  assert.deepEqual([off.status, off.body.ok], [200, true]);
  assert.deepEqual([made(x), x.s.saved, x.w.settings.activityPayoutPosting], [[], null, false]);
  assert.deepEqual(await x.redraw(), {});
  assert.deepEqual(made(x), []);
  assert.deepEqual(await x.press(id), { reply: POSTING_OFF });
  assert.equal(x.w.calls.length, 0);
  await x.post(true);
  await x.redraw();
  assert.deepEqual(made(x).map((c) => c.id), ["chan-2"]);
});

test("turning it off waits for a redraw that's running, which would otherwise leave a channel behind", async () => {
  const x = server();
  x.s.slow = 30;
  const running = x.redraw();
  await new Promise((r) => setTimeout(r, 5));
  await Promise.all([running, x.post(false)]);
  assert.deepEqual([made(x), x.s.saved], [[], null]);
});

test("a channel Discord won't delete is said, and its state is cleared all the same", async () => {
  const x = server();
  await x.redraw();
  x.s.down = "status";
  const off = await x.post(false);
  assert.deepEqual([off.body.ok, x.s.saved, x.w.settings.activityPayoutPosting], [true, null, false]);
  assert.match(String(off.body.text), /delete it by hand/);
});

test("a league with a linked Discord server but no Tickets setting: no channel, and the switch is refused", async () => {
  const x = server({ settings: { activityPayoutPosting: true } });
  assert.deepEqual(await x.redraw(), {});
  assert.deepEqual(await redrawPayoutPost(SLUG, { repair: true }, x.chan), {}, "/activitychannels");
  assert.deepEqual([made(x), x.s.messages, x.s.saved], [[], [], null]);
  const view = (await getPayouts(SLUG, null, x.deps)).body as unknown as PayoutView;
  assert.deepEqual(view.channel, { on: true, tickets: false });
  const refused = await x.post(true);
  assert.deepEqual([refused.status, refused.body.error], [409, NO_TICKETS]);
  assert.deepEqual(await x.press(`actpay|2027|${SLUG}|000000000000`), { reply: NO_TICKETS });
  assert.equal(x.w.calls.length, 0);
});

test("using Tickets: a setting of the league's own in any mode, or TICKETS_LEAGUES, and a wallet", async () => {
  const uses = (settings: Record<string, unknown>, wallet: unknown = {}) => usesTickets(SLUG, { wallet: async () => wallet, league: async () => ({ settings }) });
  const env = process.env.TICKETS_LEAGUES;
  try {
    process.env.TICKETS_LEAGUES = "";
    for (const mode of ["tickets", "prize", "play"]) assert.equal(await uses({ tickets: { mode } }), true, mode);
    assert.equal(await uses({}), false);
    assert.equal(await uses(TICKETS, null), false);
    // switched off on Markets setup: saved as play mode, not enabled
    assert.equal(await uses({ tickets: { enabled: false, mode: "play" } }), false);
    assert.equal(await uses({ tickets: { enabled: true, mode: "tickets" } }), true);
    process.env.TICKETS_LEAGUES = `other, ${SLUG.toUpperCase()}`;
    assert.equal(await uses({}), true);
    assert.equal(await uses({}, null), false);
  } finally {
    if (env === undefined) delete process.env.TICKETS_LEAGUES; else process.env.TICKETS_LEAGUES = env;
  }
});

// ---------- only users still in the league ----------

/** Only Alpha still runs a team. */
const alphaOnly = (over: Parameters<typeof league>[0] = {}) => league(over, [team(1, "AAA", "Alpha"), team(2, "BBB", ""), team(3, "CCC", "")]);

test("the button doesn't pay someone who left, pays the rest, and the post says who left", async () => {
  const x = server({ d: alphaOnly() });
  await x.redraw();
  assert.deepEqual(x.statuses(), { Alpha: "Unpaid", Bravo: "Not on a team now" });
  assert.match(x.s.messages[0].content, /still unpaid 55,000/);
  assert.match((await x.press()).reply, /paid 1 \(55,000 Tickets\).* not on a team 1 \(not paid\)/);
  assert.deepEqual(x.w.calls.map((c) => c.discordId), ["discord-1"]);
  await x.redraw();
  assert.deepEqual([x.statuses(), buttons(x.s.messages[0])], [{ Alpha: "Paid", Bravo: "Not on a team now" }, []]);
  assert.match(x.s.messages[0].content, /still unpaid 0/);
});

test("someone who leaves while the button is paying is skipped, and the next is still paid", async () => {
  const st = state([{ 1: ["Alpha", "P"], 2: ["Bravo", "P"], 3: ["Cara", "P"] }]);
  const all = [team(1, "AAA", "Alpha"), team(2, "BBB", "Bravo"), team(3, "CCC", "Cara")];
  const x = server({ st, d: league({}, all), members: [member(1, "alpha"), member(2, "bravo"), member(3, "cara")] });
  await x.redraw();
  x.w.answer = async () => { x.w.d = league({}, [all[0], all[2]]); return { ok: true, id: 7 }; };
  assert.match((await x.press()).reply, /paid 2 [\s\S]*Skipped 1/);
  assert.deepEqual(x.w.calls.map((c) => c.discordId), ["discord-1", "discord-3"]);
});

test("someone back since the post was drawn isn't paid by that press", async () => {
  const x = server({ d: alphaOnly() });
  await x.redraw();
  x.w.d = league();
  assert.equal((await x.press()).reply, FIGURES_CHANGED);
  assert.equal(x.w.calls.length, 0);
});

test("a paid user who left isn't shown as owed, and their difference holds nothing open", async () => {
  const x = server();
  await x.redraw();
  await x.press();
  x.w.st.games["100"].by["1"].s = "P";
  x.w.d = league({}, [team(2, "BBB", "Bravo")]);
  await x.redraw();
  assert.deepEqual([x.statuses().Alpha, buttons(x.s.messages[0])], ["Paid 55,000 · not on a team", []]);
  assert.match(x.s.messages[0].content, /still unpaid 0/);
});

test("a finished season with only leavers unpaid is settled: the next season's post replaces it", async () => {
  const x = server();
  await x.redraw();
  await x.pay("alpha", 55_000);
  nextSeason(x, true);
  x.w.d = alphaOnly({ year: 2028, stage: 1, week: 1 });
  await x.redraw();
  assert.equal(x.s.messages.length, 1);
  assert.match(x.s.messages[0].content, /2028 activity payouts/);
  assert.deepEqual(x.s.saved!.posts, [{ season: 2028, messageId: "msg-1" }]);
});

test("a kept post is finished once everyone still unpaid on it has left", async () => {
  const x = server();
  await x.redraw();
  await x.pay("alpha", 55_000);
  nextSeason(x, true);
  await x.redraw();
  assert.equal(buttons(x.s.messages[0]).length, 1);
  x.w.d = alphaOnly({ year: 2028, stage: 1, week: 1 });
  await x.redraw();
  assert.deepEqual([x.statuses(x.s.messages[0]), buttons(x.s.messages[0]), x.s.messages.length], [{ alpha: "Paid", bravo: "Not on a team now" }, [], 2]);
  assert.deepEqual(x.s.saved!.posts, [{ season: 2028, messageId: "msg-2" }]);
});

test("when who runs the teams can't be read, the button pays nothing and a finished season's post is left as it was", async () => {
  const x = server();
  await x.redraw();
  x.w.stale = true;
  assert.equal((await x.press()).reply, NO_CURRENT);
  assert.match((await x.redraw()).problem!, /who runs each team/);
  x.w.stale = false;
  x.w.noData = true;
  assert.equal((await x.press()).reply, NO_CURRENT);
  assert.equal((await x.redraw()).problem, NO_CURRENT);
  assert.deepEqual([x.w.calls.length, x.s.messages[0].edits, buttons(x.s.messages[0]).length], [0, 0, 1]);
});

test("an earlier season that can't be read keeps its post", async () => {
  const x = server();
  await x.redraw();
  nextSeason(x, true);
  const view = x.chan.view;
  x.chan.view = async (slug, leagueId, season) => {
    x.w.noData = season === 2027;
    return view(slug, leagueId, season);
  };
  assert.match((await x.redraw()).problem!, /league's data/);
  assert.deepEqual(x.s.saved!.posts.map((p) => p.season), [2027, 2028]);
  assert.equal(x.s.messages[0].edits, 0);
});

test("marking who a renamed user now plays as puts him back on the post with the button", async () => {
  const x = server({ d: league({}, [team(1, "AAA", "Alpha"), team(2, "BBB", "Bravo_New")]) });
  await x.redraw();
  assert.equal(x.statuses().Bravo, "Not on a team now");
  const old = buttons(x.s.messages[0])[0].custom_id;
  assert.equal((await postPayouts(SLUG, { op: "here", season: 2027, key: "bravo", on: true, tag: "Bravo_New" }, x.deps)).body.ok, true);
  assert.equal((await x.press(old)).reply, FIGURES_CHANGED);
  await x.redraw();
  assert.deepEqual(x.statuses(), { Alpha: "Unpaid", Bravo: "Unpaid" });
  assert.match((await x.press()).reply, /paid 2 \(155,000 Tickets\)/);
});

test("the button doesn't pay a user marked Left the league, and the post doesn't stay open for him", async () => {
  const x = server();
  await x.redraw();
  const old = buttons(x.s.messages[0])[0].custom_id;
  assert.equal((await postPayouts(SLUG, { op: "left", season: 2027, key: "bravo", on: true }, x.deps)).body.ok, true);
  assert.equal((await x.press(old)).reply, FIGURES_CHANGED);
  await x.redraw();
  assert.deepEqual(x.statuses(), { Alpha: "Unpaid", Bravo: "Left the league" });
  assert.match((await x.press()).reply, /paid 1 \(55,000 Tickets\).* left or not on a team 1 \(not paid\)/);
  assert.deepEqual(x.w.calls.map((c) => c.discordId), ["discord-1"]);
  await x.redraw();
  assert.deepEqual([x.statuses(), buttons(x.s.messages[0])], [{ Alpha: "Paid", Bravo: "Left the league" }, []]);
  assert.match(x.s.messages[0].content, /still unpaid 0/);
});

// ---------- the No Miss streak bonus (lib/activityPayouts/streak.ts) ----------

const STREAK = { ...TICKETS, activityPayoutPosting: true, activityStreakBonus: { on: true } };
/** Both users with a game in all 18 weeks of this season and none missed; Season 1 is the sheet's. */
function cleanSeason(alphaBefore = 0) {
  const st = state(Array.from({ length: 18 }, () => ({ 1: ["Alpha", "P"], 2: ["Bravo", "P"] }) as Record<number, [string, "P" | "M"]>));
  st.seed = { seasons: ["Season 1"], gamesPerSeason: 17, rows: [{ name: "Alpha", team: "AAA", ea: "Alpha", misses: [alphaBefore] }, { name: "Bravo", team: "BBB", ea: "Bravo", misses: [0] }] };
  return st;
}

test("the projected post has the streak column and the bonus in the payout", async () => {
  const x = server({ settings: STREAK, st: cleanSeason(1), d: league({ stage: 1, week: 18 }) });
  await x.redraw();
  const [m] = x.s.messages;
  assert.match(m.content, /No Miss streak bonus: 2 in a row 10,000 · 3 in a row 25,000 · 4\+ 50,000 \(highest only\)/);
  assert.deepEqual(m.picture.rows.map((r) => [r.name, r.streak, r.payout]), [["Alpha", "—", 100_000], ["Bravo", "2 in a row · +10,000", 110_000]]);
  assert.equal(m.picture.total, 210_000);
});

test("Pay all sends the bonus in the one payment, and pressing again after the streak changes sends nothing", async () => {
  const x = server({ settings: STREAK, st: cleanSeason() });
  await x.redraw();
  const id = buttons(x.s.messages[0])[0].custom_id; // the real button, from before the first press
  assert.match((await x.press(id)).reply, /paid 2 \(220,000 Tickets\)/);
  assert.deepEqual(x.w.calls.map((c) => c.amount), [110_000, 110_000]);
  for (const misses of [2, 0]) {
    x.w.st.seed!.rows[0].misses = [misses];
    await x.redraw();
    assert.match((await x.press(id)).reply, /figures changed|paid 0/);
    for (const [kind, expect] of [["pay", 110_000], ["pay", 100_000], ["difference", 10_000]] as const) {
      assert.equal((await x.pay("alpha", expect, kind)).status, 409, `${kind} ${expect}`);
    }
    assert.equal((await postPayouts(SLUG, { op: "pay", season: 2027, key: "alpha", kind: "bonus", expect: 10_000 }, x.deps)).status, 409);
  }
  assert.equal(x.w.calls.length, 2);
  assert.deepEqual(x.statuses(), { Alpha: "Paid", Bravo: "Paid" });
});

test("a pending bonus: Pay all pays the base without it, never tops it up, and the row does, once", async () => {
  const st = cleanSeason();
  st.seed!.rows[0] = { name: "Alpha", team: "AAA", ea: null, misses: [0] };
  const x = server({ settings: STREAK, st });
  await x.redraw();
  assert.match(x.s.messages[0].content, /Pending: that bonus can't be worked out yet/);
  assert.deepEqual(x.statuses(), { Alpha: "Unpaid", Bravo: "Unpaid" });
  assert.equal(x.s.messages[0].picture.rows.find((r) => r.name === "Alpha")!.streak, "Pending");
  const id = buttons(x.s.messages[0])[0].custom_id;
  assert.match((await x.press(id)).reply, /paid 2 \(210,000 Tickets\)[\s\S]*streak bonus pending 1 \(not included/);
  // settled: the table says it wasn't sent, and there's nothing for Pay all to press
  x.w.st.seed!.rows[0] = { name: "Alpha", team: "AAA", ea: "Alpha", misses: [0] };
  await x.redraw();
  assert.equal(x.s.messages[0].picture.rows.find((r) => r.name === "Alpha")!.streak, "+10,000 not sent");
  assert.match(x.s.messages[0].content, /Paid 210,000 · still unpaid 10,000\./);
  assert.deepEqual(buttons(x.s.messages[0]), []);
  assert.match((await x.press(id)).reply, /figures changed|paid 0/);
  assert.match((await x.press(`actpay|2027|${SLUG}`)).reply, /figures changed/);
  assert.equal(x.w.calls.length, 2);
  const top = () => postPayouts(SLUG, { op: "pay", season: 2027, key: "alpha", kind: "bonus", expect: 10_000 }, x.deps);
  assert.equal((await top()).status, 200);
  assert.equal((await top()).status, 409);
  assert.deepEqual(x.w.calls.map((c) => c.amount).sort(), [10_000, 100_000, 110_000]);
});

test("Pay all with a base difference and a bonus both due sends the difference only", async () => {
  const st = cleanSeason();
  st.games["100"].by["1"].s = "M";
  const x = server({ settings: STREAK, st });
  await x.redraw();
  await x.press();
  x.w.st.games["100"].by["1"].s = "P";
  await x.redraw();
  assert.match((await x.press()).reply, /paid 1 \(15,000 Tickets\)/);
  assert.deepEqual(x.w.calls.map((c) => c.amount).sort(), [110_000, 15_000, 85_000].sort());
  assert.equal((await x.row("Alpha")).topUp, 10_000);
});

test("with the bonus off the table has no column for it", async () => {
  const x = server({ st: cleanSeason() });
  await x.redraw();
  const [m] = x.s.messages;
  assert.ok(m.picture.rows.every((r) => !("streak" in r)));
  assert.doesNotMatch(m.content, /streak/i);
});

test("a final season's post says there's no payout, and gives way to a newer season's rather than waiting on anyone", async () => {
  const x = server();
  x.w.st.admin = { finalSeason: { year: 2027, at: "", by: "Commish" } };
  await x.redraw();
  assert.match(x.s.messages[0].content, /2027 activity payouts · No payout/);
  assert.deepEqual(buttons(x.s.messages[0]), []);
  nextSeason(x, true);
  x.w.st.admin = { finalSeason: { year: 2027, at: "", by: "Commish" } };
  await x.redraw();
  assert.equal(x.s.messages.length, 1);
  assert.match(x.s.messages[0].content, /2028 activity payouts · Projected/);
});
