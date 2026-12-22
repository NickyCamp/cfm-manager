// #activity-payouts (src/lib/discord/activityPayoutChannel.ts): no button before the season can be paid, only the server's admins can
// press it, nobody is paid twice however it's pressed, a redraw edits the same message and keeps each status, the season rollover,
// and a Discord failure that stays in this channel. Discord and UnbelievaBoat are fakes; every id and name is made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { depsForAdmin, NOT_READY, postPayouts, seasonView } from "../src/lib/activityPayouts/api";
import { payoutPostStep } from "../src/lib/discord/activity";
import { ONLY_ADMINS, payAllTap, redrawPayoutPost, removePayoutChannel, type ChannelDeps, type PayAllEnv, type PayAllTap, type PayoutChannel } from "../src/lib/discord/activityPayoutChannel";
import type { PayoutPicture } from "../src/lib/discord/activityPayoutImage";
import type { LinkedLeague } from "../src/lib/discord/links";
import { LEAGUE, league, member, SLUG, state, team, world } from "./fixtures/payoutWorld";

type Msg = { id: string; content: string; components: { components: { custom_id: string; label: string }[] }[]; picture: PayoutPicture; edits: number };

/** A server with the Activity category, over a payout world. */
function server(o: Parameters<typeof world>[0] = {}, slug = SLUG) {
  const w = world(o);
  const s = {
    channels: [{ id: "cat", name: "Activity", type: 4 } as { id: string; name: string; type: number; parent_id?: string }],
    messages: [] as Msg[], saved: null as PayoutChannel | null, made: 0, ids: 0,
    /** Set to make every Discord call fail: "status" answers 500, "throw" throws. */
    down: null as "status" | "throw" | null,
  };
  const lg = (): LinkedLeague => ({ id: LEAGUE, slug, name: "Test League", is_public: true, settings: { discord: { guildId: "guild" }, activity: { categoryId: "cat" }, ...(s.saved ? { activityPayoutPost: structuredClone(s.saved) } : {}) } });
  const drawn = new Map<Buffer, PayoutPicture>();
  let held = false;
  const ok = (data: unknown = {}) => ({ ok: true, status: 200, data: data as Record<string, unknown> });
  const deps: ChannelDeps = {
    league: async () => lg(),
    view: (_slug, leagueId, season) => seasonView(SLUG, leagueId, season, w.deps),
    teams: async () => [],
    draw: async (picture) => { const data = Buffer.from("png"); drawn.set(data, picture); return { data, filename: "activity-payouts.png", contentType: "image/png" }; },
    dc: async (method, path, body, files) => {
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
    create: async (_g, body) => { const id = `chan-${++s.made}`; s.channels.push({ ...(body as { name: string; type: number; parent_id: string }), id }); return ok({ id }); },
    repair: async () => {},
    save: async (_l, saved) => { s.saved = saved; },
    lock: async (_l, busy, fn) => {
      if (held) return busy;
      held = true;
      try { return await fn(); } finally { held = false; }
    },
    wait: () => new Promise((r) => setImmediate(r)),
  };
  const env: PayAllEnv = {
    isAdmin: async (i) => Boolean(i.member?.roles?.includes("admin-role")),
    league: async () => lg(),
    pay: (leagueId, userId, by) => depsForAdmin(leagueId, userId, by, w.deps),
  };
  const redraw = () => redrawPayoutPost(slug, {}, deps);
  const press = (customId = s.messages.at(-1)?.components[0]?.components[0].custom_id ?? `actpay|2027|${slug}`, roles = ["admin-role"], guild = "guild") => {
    const tap: PayAllTap = { guild_id: guild, data: { custom_id: customId }, member: { roles, user: { id: "100", username: "presser" } } };
    return payAllTap(tap, env);
  };
  const statuses = (m = s.messages.at(-1)!) => Object.fromEntries(m.picture.rows.map((r) => [r.name, r.status]));
  return { ...w, s, chan: deps, redraw, press, statuses };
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
  assert.deepEqual([more.length, b.label, b.custom_id], [0, "Pay all unpaid", `actpay|2027|${slug}`]);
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
  const both = await Promise.all([x.press(), x.press()]);
  assert.deepEqual(x.w.calls.map((c) => c.discordId).sort(), ["discord-1", "discord-2"]);
  assert.equal(x.w.rows.length, 2);
  assert.ok(x.w.rows.every((r) => r.paid_by === "presser"));
  assert.ok(x.w.calls.every((c) => !c.reason.includes("presser")));
  const paid = both.map((r) => Number(/paid (\d+)/.exec(r.reply)![1]));
  assert.equal(paid[0] + paid[1], 2);
  await x.redraw();
  assert.deepEqual([x.statuses(), buttons(x.s.messages[0])], [{ Alpha: "Paid", Bravo: "Paid" }, []]);
  assert.match((await x.press(`actpay|2027|${SLUG}`)).reply, /paid 0 [\s\S]*Nobody was left to pay/);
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

test("next season, someone unpaid: the finished post stays with its button and the new one goes below", async () => {
  const x = server();
  await x.redraw();
  await x.pay("alpha", 55_000);
  nextSeason(x, true);
  await x.redraw();
  // earlier seasons show the tracker's saved keys as names, as the site's tab does
  const [old, now] = x.s.messages;
  assert.match(old.content, /^\*\*2027 activity payouts\*\*/);
  assert.deepEqual([x.statuses(old), buttons(old).map((b) => b.custom_id)], [{ alpha: "Paid", bravo: "Unpaid" }, [`actpay|2027|${SLUG}`]]);
  assert.match(now.content, /2028 activity payouts · Projected/);
  assert.deepEqual(buttons(now), []);
  assert.match((await x.press(`actpay|2027|${SLUG}`)).reply, /paid 1 /);
  await x.redraw();
  assert.deepEqual([x.statuses(old), buttons(old), x.s.messages.length], [{ alpha: "Paid", bravo: "Paid" }, [], 2]);
  assert.deepEqual(x.s.saved!.posts, [{ season: 2028, messageId: "msg-2" }], "a paid-up older post is left as it is");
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
