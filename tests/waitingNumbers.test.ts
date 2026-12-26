// A waiting use's "before → after" numbers follow the player after a sync (store/follow.ts, waitingUses.ts). The run uses the real database
// adapters over a small in-memory client, the real posting code, a fake Discord and made-up league data. No network, no database; every id
// and name is made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { UsePlayers } from "../src/components/league/store/UsePlayers";
import { refreshGrantPost, type PostDeps } from "../src/lib/discord/redemptionTracker";
import { redrawQueuePost, type QueueMsgDeps } from "../src/lib/discord/storeQueue";
import { RATING_KEYS } from "../src/lib/league/ratings";
import type { Player } from "../src/lib/league/types";
import { redemptionCron, type CronDeps } from "../src/lib/redemptions/cron";
import { grantQueueDb, redemptionPostDb } from "../src/lib/redemptions/db";
import { DEFAULT_REDEMPTION_CATALOG } from "../src/lib/redemptions/inventory";
import { grantApplyDeps, grantViewOf, type GrantQueueDeps } from "../src/lib/redemptions/queue";
import { DEFAULT_CATALOG } from "../src/lib/store/catalogDoc/defaults";
import { followCron, type FollowDeps } from "../src/lib/waitingUses";
import { applyUse } from "../src/lib/store/queue";
import { rowOf } from "../src/lib/store/queueDb";
import { viewOf } from "../src/lib/store/queueText";
import { snapOf, VERIFY_CODES, type Snapshot } from "../src/lib/store/verify";
import { stackedUses } from "../src/lib/store/verifyRun";

(globalThis as { React?: unknown }).React = React;

const LEAGUE = "league-a";
const ME = "100000000000000001";
const ADMIN = "100000000000000009";
const EVENT = "00000000-0000-4000-8000-000000000001";
const rid = (n: number) => `abcdef0123456789${String(n).padStart(4, "0")}`;
const PULL0 = "2026-12-24T08:00:00.000Z";
const USED = "2026-12-24T10:00:00.000Z";

type Row = Record<string, unknown>;

/** Supabase's query builder, as far as these reads and writes use it, over rows in memory. */
function fakeClient(tables: Record<string, Row[]>, writes: string[], broken: Set<string>) {
  const from = (table: string) => {
    const rows = (tables[table] ??= []);
    const tests: ((r: Row) => boolean)[] = [];
    let change: Row | null = null, window: [number, number] | null = null;
    const sorts: string[] = [];
    const run = () => {
      if (broken.has(table)) return { data: null as unknown as Row[], count: 0, error: { code: "XX000", message: `${table} is down` } };
      let hit = rows.filter((r) => tests.every((t) => t(r)));
      if (change) { if (hit.length) writes.push(table); hit.forEach((r) => Object.assign(r, structuredClone(change!))); }
      for (const col of [...sorts].reverse()) hit = [...hit].sort((a, b) => String(a[col] ?? "").localeCompare(String(b[col] ?? "")));
      if (window) hit = hit.slice(window[0], window[1] + 1);
      return { data: structuredClone(hit), count: hit.length, error: null };
    };
    const q = {
      select: () => q,
      update: (patch: Row) => { change = patch; return q; },
      eq: (col: string, v: unknown) => { tests.push((r) => r[col] === v); return q; },
      is: (col: string, v: unknown) => { tests.push((r) => (r[col] ?? null) === v); return q; },
      in: (col: string, list: unknown[]) => { tests.push((r) => list.includes(r[col])); return q; },
      not: (col: string) => { tests.push((r) => r[col] != null); return q; },
      order: (col: string) => { sorts.push(col); return q; },
      range: (a: number, b: number) => { window = [a, b]; return q; },
      limit: (n: number) => { window = [0, n - 1]; return q; },
      maybeSingle: async () => { const r = run(); return { data: r.data?.[0] ?? null, error: r.error }; },
      then: (done: (x: ReturnType<typeof run>) => unknown) => Promise.resolve(run()).then(done),
    };
    return q;
  };
  return () => ({ from }) as never;
}

/** A synced player: ratings by code, and the weight. */
function player(codes: Record<string, number>, weight = 0, id = 1): Player {
  const ratings = RATING_KEYS.map(() => 50);
  for (const [code, v] of Object.entries(codes)) ratings[RATING_KEYS.indexOf(VERIFY_CODES[code] as (typeof RATING_KEYS)[number])] = v;
  return { id, dev: 0, ratings, weight } as unknown as Player;
}
const before = (p: Player): Snapshot => ({ at: "use", players: { [String(p.id)]: snapOf(p) }, pulledAt: PULL0 });
const who = [{ id: "1", name: "Alex Example", position: "WR" }];

/** A waiting use on Alex made a few minutes after the one before it, with its post up. */
const waitingRow = (table: "redemption_uses" | "store_uses", n: number, over: Row = {}): Row => ({
  league_id: LEAGUE, message_id: `${table === "store_uses" ? "site" : "grant"}:${rid(n)}`, event_id: EVENT, discord_user_id: ME,
  grant_key: "steroid", item_key: "steroid", raw_name: "Steroid", carried: false, used_at: `2026-12-24T10:0${n}:00.000Z`, source: "site",
  details: { players: who, choice: "thp" }, status: "pending", needs_review: false, review_note: null, applied_by: null, applied_at: null,
  queue_message_id: `post-${n}`, completed_message_id: null, log_message_id: "log-1", before_snapshot: before(player({ THP: 80 })),
  verify_state: null, verify_checks: 0, verify_sync_at: null, verified_at: null, verify_note: null, ...over,
});
const grant = (n: number, over: Row = {}) => waitingRow("redemption_uses", n, over);

function world(o: { grants?: Row[]; store?: Row[] } = {}) {
  const tables: Record<string, Row[]> = {
    leagues: [{ id: LEAGUE, slug: "test", last_synced_at: USED, starts: null }],
    redemption_uses: o.grants ?? [], store_uses: o.store ?? [], redemption_events: [],
  };
  const writes: string[] = [], logs: string[] = [], reads: string[] = [];
  const broken = new Set<string>();
  const client = fakeClient(tables, writes, broken);
  /** The posts, by their message id, and every Discord call. */
  const posts = new Map<string, string>(), calls: string[] = [];
  const down = { on: false };
  const edit = (id: string, content: string) => {
    calls.push(id);
    if (down.on) return { ok: false, status: 500 };
    posts.set(id, content);
    return { ok: true, status: 200 };
  };
  const grantPosts: PostDeps = {
    leftovers: async () => ({ info: [], tracker: [] }),
    channels: async () => ({ slug: "test", name: "Test League", cfg: { guildId: "g", infoChannelId: "C-info", logChannelId: "C-log", trackerChannelId: "C-track", completedChannelId: "C-done", queueChannelId: "C-queue" } }),
    draw: async () => undefined,
    db: (leagueId) => redemptionPostDb(leagueId, client),
    dc: (async (method: string, path: string, body?: unknown) => {
      const [, channel, , id] = path.split("/").slice(1);
      assert.equal(method, "PATCH", `only edits: ${method} ${path}`);
      assert.equal(channel, "C-queue", "only the admins' queue posts");
      return { ...edit(id, String((body as Row).content)), data: {} };
    }) as PostDeps["dc"],
    serial: (_l, work) => work(),
    base: "https://example.test",
    now: () => new Date(),
    log: (m) => logs.push(m),
  };
  const storeRow = async (_l: string, id: string) => { const r = tables.store_uses.find((x) => x.message_id === id); return r ? rowOf(r) : null; };
  const storeView = async (row: ReturnType<typeof rowOf>) => viewOf(row, { catalog: DEFAULT_CATALOG, others: await stackedUses(LEAGUE, [], client) });
  const storePosts: QueueMsgDeps = {
    channelId: async () => "C-queue", row: storeRow, view: async (_l, row) => storeView(row), cancelReady: async () => true,
    post: async () => assert.fail("nothing is posted"), remove: async () => assert.fail("nothing is removed"), saveId: async () => "saved",
    edit: async (_c, id, body) => edit(id, body.content), log: (m) => logs.push(m),
  };
  const data = { players: [player({ THP: 80 })], pulledAt: PULL0 as string | null };
  const deps: Partial<FollowDeps> = {
    client,
    data: async (slug) => { reads.push(slug); return data; },
    catalog: async (_l, table) => (table === "redemption_uses" ? DEFAULT_REDEMPTION_CATALOG : DEFAULT_CATALOG),
    redraw: (leagueId, messageId) => (messageId.startsWith("grant:") ? refreshGrantPost(leagueId, messageId, grantPosts) : redrawQueuePost(leagueId, messageId, storePosts)),
    log: (m) => logs.push(m),
  };
  let syncs = 0;
  /** A league sync brings these players. Returns when it finished. */
  const sync = (...players: Player[]) => {
    const day = 25 + syncs++;
    data.players = players;
    data.pulledAt = `2026-12-${day}T06:00:00.000Z`;
    return (tables.leagues[0].last_synced_at = `2026-12-${day}T06:10:00.000Z`);
  };
  const run = () => followCron(deps);
  /** The check against Madden (the redemption cron) on the same data. */
  const check = (at: string) => redemptionCron({}, {
    client, data: async () => ({ players: data.players, pulledAt: data.pulledAt }), posts: { ...grantPosts, dc: (async () => ({ ok: true, status: 200, data: { id: "x" } })) as PostDeps["dc"] },
    now: () => new Date(at), log: (m) => logs.push(m),
  } satisfies CronDeps);
  const apply = async (n: number, at: string) => {
    const port: GrantQueueDeps = { db: grantQueueDb(LEAGUE, client), catalog: DEFAULT_REDEMPTION_CATALOG, now: () => new Date(at), log: () => {} };
    assert.equal((await applyUse(grantApplyDeps(port), { requestId: rid(n), by: ADMIN })).ok, true);
  };
  const snap = (row: Row) => row.before_snapshot as Snapshot;
  /** What the site's queue shows for a redeemed use now. */
  const siteView = async (n: number) => grantViewOf(rowOf(tables.redemption_uses.find((r) => r.message_id === `grant:${rid(n)}`)!), { others: await stackedUses(LEAGUE, [], client) });
  return { tables, client, deps, posts, calls, down, broken, writes, logs, reads, data, sync, run, check, apply, snap, siteView, grants: tables.redemption_uses, store: tables.store_uses };
}

test("progression while waiting: the post shows the new before → after, and the check expects it", async () => {
  const x = world({ grants: [grant(1)] });
  x.sync(player({ THP: 83 }));
  await x.run();
  assert.match(x.posts.get("post-1")!, /THP \+1 \(83 → 84\)/);
  assert.ok(!x.posts.get("post-1")!.includes("Check Madden"));
  assert.equal(x.snap(x.grants[0]).players["1"].r.THP, 83);
  assert.equal(x.snap(x.grants[0]).players["1"].read, x.data.pulledAt);

  // applied, and a sync that shows only the old target: not seen
  await x.apply(1, "2026-12-25T12:00:00.000Z");
  x.sync(player({ THP: 83 }));
  await x.check("2026-12-26T12:00:00.000Z");
  assert.equal(x.grants[0].verify_state, "waiting");
  assert.match(String(x.grants[0].verify_note), /expected at least 84/);
  x.sync(player({ THP: 84 }));
  await x.check("2026-12-27T12:00:00.000Z");
  assert.equal(x.grants[0].verify_state, "confirmed");
});

test("a regression is followed too, and a saved rating from the use doesn't hold the check up", async () => {
  const x = world({ grants: [grant(1, { details: { players: who, choice: "thp", from: { "1": { THP: 80 } } } })] });
  x.sync(player({ THP: 77 }));
  await x.run();
  assert.match(x.posts.get("post-1")!, /THP \+1 \(77 → 78\)/);
});

test("the rating already reads as boosted: the numbers stay, the post and the site say to check Madden, and the check is unchanged", async () => {
  const x = world({ grants: [grant(1)] });
  x.sync(player({ THP: 81 }));
  await x.run();
  const warning = "Check Madden before applying: a sync read THP 81, which looks already boosted. These numbers were not updated.";
  assert.match(x.posts.get("post-1")!, /THP \+1 \(80 → 81\)\n⚠️ Check Madden/);
  assert.ok(x.posts.get("post-1")!.includes(warning));
  assert.ok(renderToStaticMarkup(React.createElement(UsePlayers, { players: (await x.siteView(1)).players })).includes(warning));
  assert.equal(x.snap(x.grants[0]).players["1"].r.THP, 80);

  // a later sync that moved further doesn't take the flag back or change the numbers
  x.sync(player({ THP: 83 }));
  await x.run();
  assert.equal(x.calls.length, 1, "nothing the post says changed");
  assert.equal(x.snap(x.grants[0]).players["1"].r.THP, 80);
  assert.equal((await x.siteView(1)).players[0].warning, warning);

  await x.apply(1, "2026-12-26T12:00:00.000Z");
  assert.equal((await x.siteView(1)).players[0].warning, undefined, "an applied use has nothing left to warn about");
  x.sync(player({ THP: 81 }));
  await x.check("2026-12-27T12:00:00.000Z");
  assert.equal(x.grants[0].verify_state, "confirmed", "the check starts from the numbers the post kept");
});

test("a flag clears when the rating reads its old value again, and the numbers follow from then on", async () => {
  const x = world({ grants: [grant(1)] });
  x.sync(player({ THP: 81 }));
  await x.run();
  x.sync(player({ THP: 80 }));
  await x.run();
  assert.ok(!x.posts.get("post-1")!.includes("Check Madden"));
  x.sync(player({ THP: 85 }));
  await x.run();
  assert.match(x.posts.get("post-1")!, /THP \+1 \(85 → 86\)/);
});

test("any one rating or the weight reading as boosted flags the use", async () => {
  const start = player({ SPD: 90, ACC: 90, AGI: 90, COD: 90, JMP: 90, STR: 70 }, 220);
  const x = world({ grants: [grant(1, { details: { players: who, choice: "athletic" }, before_snapshot: before(start) })] });
  x.sync(player({ SPD: 90, ACC: 91, AGI: 93, COD: 90, JMP: 90, STR: 70 }, 220));
  await x.run();
  assert.match(x.posts.get("post-1")!, /SPD \+1 \(90 → 91\), ACC \+1 \(90 → 91\), AGI \+1 \(90 → 91\)/);
  assert.match(x.posts.get("post-1")!, /a sync read ACC 91, which/);

  // two flagged ratings read the same however the database orders them: no edit for it
  const two = world({ grants: [grant(1, { details: { players: who, choice: "athletic" }, before_snapshot: before(start) })] });
  two.sync(player({ SPD: 91, ACC: 91, AGI: 90, COD: 90, JMP: 90, STR: 70 }, 220));
  await two.run();
  assert.match(two.posts.get("post-1")!, /a sync read ACC 91, SPD 91, which/);
  const stored = two.snap(two.grants[0]).looks!;
  stored["1"] = Object.fromEntries(Object.entries(stored["1"]).reverse());
  two.sync(player({ SPD: 91, ACC: 91, AGI: 90, COD: 90, JMP: 90, STR: 70 }, 220));
  await two.run();
  assert.equal(two.calls.length, 1);

  const bulk = world({ grants: [grant(1, { grant_key: "bulking", item_key: "bulking", raw_name: "Bulking Diet", details: { players: who }, before_snapshot: before(start) })] });
  bulk.sync(player({ SPD: 90, STR: 70 }, 230));
  await bulk.run();
  assert.match(bulk.posts.get("post-1")!, /Weight \+10 lbs \(220 → 230\)[\s\S]*a sync read weight 230 lbs/);
});

test("an applied use keeps its numbers, and no sync touches it", async () => {
  const applied = grant(1, { status: "applied", applied_at: "2026-12-24T11:00:00.000Z", verify_state: "waiting" });
  const x = world({ grants: [applied] });
  const was = structuredClone(applied);
  x.sync(player({ THP: 90 }));
  await x.run();
  assert.deepEqual(x.grants[0], was);
  assert.deepEqual([x.calls, x.writes, x.reads], [[], [], []]);
});

test("two waiting on one rating: progression moves both, and the check of the second starts on the first", async () => {
  const x = world({ grants: [grant(1), grant(2)] });
  x.sync(player({ THP: 85 }));
  await x.run();
  assert.match(x.posts.get("post-1")!, /THP \+1 \(85 → 86\)/);
  assert.match(x.posts.get("post-2")!, /THP \+1 \(86 → 87\)\n-# Includes Steroid .* waiting before it/);
});

test("two waiting on one rating, the first typed in: it is flagged and the second isn't counted twice", async () => {
  const x = world({ grants: [grant(1), grant(2)] });
  x.sync(player({ THP: 81 }));
  await x.run();
  assert.match((await x.siteView(1)).players[0].warning!, /THP 81/);
  const second = await x.siteView(2);
  assert.equal(second.players[0].todo, "THP +1 (81 → 82)");
  assert.equal(second.players[0].warning, undefined);
  assert.deepEqual(x.calls, ["post-1"]);
});

test("both typed in at once: both are flagged", async () => {
  const x = world({ grants: [grant(1), grant(2)] });
  x.sync(player({ THP: 82 }));
  await x.run();
  assert.match((await x.siteView(1)).players[0].warning!, /THP 82/);
  assert.match((await x.siteView(2)).players[0].warning!, /THP 82/);
  assert.equal((await x.siteView(2)).players[0].todo, "THP +1 (81 → 82)");
});

test("the first applied and confirmed, then progression: the second starts on today's rating without adding the first again", async () => {
  const x = world({ grants: [grant(1), grant(2)] });
  await x.apply(1, "2026-12-24T11:00:00.000Z");
  x.sync(player({ THP: 83 }));
  await x.check("2026-12-25T12:00:00.000Z");
  assert.equal(x.grants[0].verify_state, "confirmed");
  await x.run();
  assert.match(x.posts.get("post-2")!, /THP \+1 \(83 → 84\)/);
  assert.ok(!x.posts.get("post-2")!.includes("Includes"));
  await x.apply(2, "2026-12-25T13:00:00.000Z");
  x.sync(player({ THP: 83 }));
  await x.check("2026-12-26T12:00:00.000Z");
  assert.match(String(x.grants[1].verify_note), /expected at least 84/);
});

test("the first applied and simply showing: no flag, no re-read, no edit", async () => {
  const x = world({ grants: [grant(1), grant(2)] });
  await x.apply(1, "2026-12-24T11:00:00.000Z");
  x.sync(player({ THP: 81 }));
  await x.check("2026-12-25T12:00:00.000Z");
  await x.run();
  assert.equal((await x.siteView(2)).players[0].todo, "THP +1 (81 → 82)");
  assert.equal((await x.siteView(2)).players[0].warning, undefined);
  assert.equal(x.snap(x.grants[1]).players["1"].r.THP, 80);
  assert.deepEqual(x.calls, []);
});

test("a use made after progression, before the run: the older one catches up and both give numbers", async () => {
  const x = world({ grants: [grant(1)] });
  const synced = x.sync(player({ THP: 85 }));
  x.grants.push(grant(2, { used_at: new Date(Date.parse(synced) + 60_000).toISOString(), before_snapshot: { ...before(player({ THP: 85 })), pulledAt: x.data.pulledAt } }));
  await x.run();
  assert.equal((await x.siteView(1)).players[0].todo, "THP +1 (85 → 86)");
  assert.equal((await x.siteView(2)).players[0].todo, "THP +1 (86 → 87)");
  assert.deepEqual(x.calls.sort(), ["post-1", "post-2"]);
});

test("no change: no Discord call, and the data is read once per sync", async () => {
  const x = world({ grants: [grant(1)] });
  await x.run();
  assert.deepEqual(x.reads, ["test"]);
  await x.run();
  assert.deepEqual(x.reads, ["test"], "the same sync isn't read again");
  x.sync(player({ THP: 80, SPD: 77 }));
  await x.run();
  await x.run();
  assert.deepEqual(x.reads, ["test", "test"]);
  assert.deepEqual(x.calls, []);
  assert.equal(x.snap(x.grants[0]).players["1"].r.SPD, 50, "a rating the use doesn't change moves nothing");
});

test("nothing waiting, or only a use with no numbers: the league data isn't read", async () => {
  const none = world();
  none.sync(player({ THP: 90 }));
  await none.run();
  const dev = world({ grants: [grant(1, { grant_key: "ns", item_key: "ns", raw_name: "Dev", details: { players: who } })] });
  dev.sync(player({ THP: 90 }));
  await dev.run();
  assert.deepEqual([none.reads, dev.reads, none.writes, dev.writes], [[], [], [], []]);
});

test("a copy of the data older than the use's ratings changes nothing and is tried again", async () => {
  const x = world({ grants: [grant(1)] });
  x.sync(player({ THP: 70 }));
  x.data.pulledAt = "2026-12-20T00:00:00.000Z";
  await x.run();
  assert.deepEqual([x.writes, x.calls], [[], []]);
  assert.match(x.logs.join("\n"), /older than some uses' ratings/);
  x.data.pulledAt = "2026-12-25T06:00:00.000Z";
  await x.run();
  assert.match(x.posts.get("post-1")!, /THP \+1 \(70 → 71\)/);
});

test("the store queue follows the same rule", async () => {
  const x = world({ store: [waitingRow("store_uses", 1)] });
  x.sync(player({ THP: 86 }));
  await x.run();
  assert.match(x.posts.get("post-1")!, /THP \+1 \(86 → 87\)/);

  const y = world({ store: [waitingRow("store_uses", 1)] });
  y.sync(player({ THP: 81 }));
  await y.run();
  assert.match(y.posts.get("post-1")!, /THP \+1 \(80 → 81\)\n⚠️ Check Madden before applying/);
});

test("a post that wouldn't edit is tried again, a few times at most", async () => {
  const x = world({ grants: [grant(1)] });
  x.sync(player({ THP: 83 }));
  x.down.on = true;
  await x.run();
  assert.equal(x.snap(x.grants[0]).redraw, 2);
  x.down.on = false;
  await x.run();
  assert.match(x.posts.get("post-1")!, /\(83 → 84\)/);
  assert.equal(x.snap(x.grants[0]).redraw, undefined);
  await x.run();
  assert.equal(x.calls.length, 2);

  const y = world({ store: [waitingRow("store_uses", 1)] });
  y.sync(player({ THP: 83 }));
  y.down.on = true;
  for (let n = 0; n < 6; n++) await y.run();
  assert.equal(y.calls.length, 3);
  assert.match(y.logs.join("\n"), /gave up on the post/);
});

test("nothing that fails reaches the caller: the data, a table, a post", async () => {
  const x = world({ grants: [grant(1)] });
  x.sync(player({ THP: 83 }));
  assert.deepEqual(await followCron({ ...x.deps, data: async () => { throw new Error("no file"); } }), {});
  assert.match(x.logs.join("\n"), /waiting uses test failed: no file/);
  await followCron({ ...x.deps, redraw: async () => { throw new Error("Discord"); } });
  assert.match(x.logs.join("\n"), /couldn't redraw the post of use grant:.*Discord/);
  x.broken.add("redemption_uses").add("store_uses").add("leagues");
  assert.deepEqual(await x.run(), {});
  assert.match(x.logs.join("\n"), /couldn't read the store ones/);
  assert.match(x.logs.join("\n"), /couldn't read the redeemed ones/);
});
