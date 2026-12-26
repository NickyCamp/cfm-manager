// A waiting use's "before → after" numbers follow the player after a sync (store/follow.ts, waitingUses.ts). The run uses the real database
// adapters over a small in-memory client, the real posting code, a fake Discord and made-up league data. No network, no database; every id
// and name is made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { UsePlayers } from "../src/components/league/store/UsePlayers";
import { refreshGrantPost, type PostDeps } from "../src/lib/discord/redemptionTracker";
import { queueView, redrawQueuePost, type QueueMsgDeps } from "../src/lib/discord/storeQueue";
import { storeTrackerCron } from "../src/lib/discord/storeTracker";
import { RATING_KEYS } from "../src/lib/league/ratings";
import type { Player } from "../src/lib/league/types";
import { redemptionCron, type CronDeps } from "../src/lib/redemptions/cron";
import { grantQueueDb, redemptionPostDb } from "../src/lib/redemptions/db";
import { DEFAULT_REDEMPTION_CATALOG } from "../src/lib/redemptions/inventory";
import { grantApplyDeps, grantViewOf, type GrantQueueDeps } from "../src/lib/redemptions/queue";
import { MINI_OR_BULK_KEY } from "../src/lib/redemptions/specials";
import { DEFAULT_CATALOG } from "../src/lib/store/catalogDoc/defaults";
import { followCron, type FollowDeps } from "../src/lib/waitingUses";
import { applyUse } from "../src/lib/store/queue";
import { resetQueueReady, rowOf, saveSnapshot } from "../src/lib/store/queueDb";
import { snapOf, VERIFY_CODES, verifyUse, type Snapshot } from "../src/lib/store/verify";
import { stackedUses } from "../src/lib/store/verifyRun";

(globalThis as { React?: unknown }).React = React;

const LEAGUE = "league-a";
const ME = "100000000000000001";
const ADMIN = "100000000000000009";
const EVENT = "00000000-0000-4000-8000-000000000001";
const rid = (n: number) => `abcdef0123456789${String(n).padStart(4, "0")}`;
const PULL0 = "2026-12-24T09:55:00.000Z";
const USED = "2026-12-24T10:00:00.000Z";

type Row = Record<string, unknown>;

/** Supabase's query builder, as far as these reads and writes use it, over rows in memory. */
/** What the fake database refuses: whole tables, a table's filtered-on-null reads (the waiting uses' load), or one row's update. */
type Faults = { broken: Set<string>; brokenLoad: Set<string>; failSave: Set<string> };
function fakeClient(tables: Record<string, Row[]>, writes: string[], { broken, brokenLoad, failSave }: Faults) {
  const from = (table: string) => {
    const rows = (tables[table] ??= []);
    const tests: ((r: Row) => boolean)[] = [];
    let change: Row | null = null, window: [number, number] | null = null, nullFilter = false;
    const sorts: string[] = [];
    const run = () => {
      if (broken.has(table) || (nullFilter && brokenLoad.has(table))) return { data: null as unknown as Row[], count: 0, error: { code: "XX000", message: `${table} is down` } };
      let hit = rows.filter((r) => tests.every((t) => t(r)));
      if (change && hit.some((r) => failSave.has(String(r.message_id)))) return { data: null as unknown as Row[], count: 0, error: { code: "XX000", message: "the save failed" } };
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
      not: (col: string) => { nullFilter = true; tests.push((r) => r[col] != null); return q; },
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
  const faults: Faults = { broken: new Set(), brokenLoad: new Set(), failSave: new Set() };
  const client = fakeClient(tables, writes, faults);
  /** The league's other uses can't be read by the posts (the run itself still reads them). */
  const unread = { on: false };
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
    db: (leagueId) => {
      const db = redemptionPostDb(leagueId, client);
      return { ...db, others: async () => { if (unread.on) throw new Error("the other uses are unreadable"); return db.others(); } };
    },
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
  const storeView = (row: ReturnType<typeof rowOf>, strict: boolean) => queueView(row, {
    catalog: DEFAULT_CATALOG, strict, others: async () => { if (unread.on) throw new Error("the other uses are unreadable"); return stackedUses(LEAGUE, [], client); },
  });
  const storePosts: QueueMsgDeps = {
    channelId: async () => "C-queue", row: storeRow, view: async (_l, row) => storeView(row, false), cancelReady: async () => true,
    post: async () => assert.fail("nothing is posted"), remove: async () => assert.fail("nothing is removed"), saveId: async () => "saved",
    edit: async (_c, id, body) => edit(id, body.content), log: (m) => logs.push(m),
  };
  const data = { players: [player({ THP: 80 })], pulledAt: PULL0 as string | null };
  const deps: Partial<FollowDeps> = {
    client,
    data: async (slug) => { reads.push(slug); return data; },
    catalog: async (_l, table) => (table === "redemption_uses" ? DEFAULT_REDEMPTION_CATALOG : DEFAULT_CATALOG),
    // as waitingUses.ts draws them: strict
    redraw: (leagueId, messageId) => (messageId.startsWith("grant:")
      ? refreshGrantPost(leagueId, messageId, grantPosts, { strict: true })
      : redrawQueuePost(leagueId, messageId, { ...storePosts, view: (_l, row) => storeView(row, true) })),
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
  return { tables, client, deps, posts, calls, down, unread, ...faults, grantPosts, storePosts, writes, logs, reads, data, sync, run, check, apply, snap, siteView, grants: tables.redemption_uses, store: tables.store_uses };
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
  await x.apply(1, "2026-12-25T12:00:00.000Z");
  x.sync(player({ THP: 78 }));
  await x.check("2026-12-26T12:00:00.000Z");
  assert.equal(x.grants[0].verify_state, "confirmed");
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
  await x.apply(1, "2026-12-25T12:00:00.000Z");
  await x.apply(2, "2026-12-25T12:01:00.000Z");
  x.sync(player({ THP: 86 }));
  await x.check("2026-12-26T12:00:00.000Z");
  assert.deepEqual(x.grants.map((r) => r.verify_state), ["confirmed", "waiting"]);
  assert.match(String(x.grants[1].verify_note), /expected at least 87/);
  x.sync(player({ THP: 87 }));
  await x.check("2026-12-27T12:00:00.000Z");
  assert.equal(x.grants[1].verify_state, "confirmed");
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

// ---------- Applied against the run ----------

test("Applied tapped while the run saves new ratings keeps them, and the check expects them", async () => {
  resetQueueReady();
  const x = world({ grants: [grant(1)] });
  x.sync(player({ THP: 83 }));
  const db = grantQueueDb(LEAGUE, x.client);
  let ran = false;
  const port: GrantQueueDeps = {
    catalog: DEFAULT_REDEMPTION_CATALOG, now: () => new Date("2026-12-25T12:00:00.000Z"), log: () => {},
    // the run lands between Applied's read of the use and its write
    db: { ...db, get: async (id) => { const row = await db.get(id); if (!ran) { ran = true; await x.run(); } return row; } },
  };
  assert.equal((await applyUse(grantApplyDeps(port), { requestId: rid(1), by: ADMIN })).ok, true);
  assert.equal(x.grants[0].status, "applied");
  assert.equal(x.snap(x.grants[0]).players["1"].r.THP, 83);
  x.sync(player({ THP: 83 }));
  await x.check("2026-12-26T12:00:00.000Z");
  assert.match(String(x.grants[0].verify_note), /expected at least 84/);
});

test("Applied first: the run's save changes nothing on the use", async () => {
  resetQueueReady();
  const x = world({ grants: [grant(1)] });
  x.sync(player({ THP: 83 }));
  // the run has read the uses; Applied lands while it reads the league's data
  await followCron({ ...x.deps, data: async () => { await x.apply(1, "2026-12-25T12:00:00.000Z"); return x.data; } });
  assert.equal(x.snap(x.grants[0]).players["1"].r.THP, 80);
  assert.deepEqual(x.calls, []);
  assert.equal(await saveSnapshot(LEAGUE, String(x.grants[0].message_id), before(player({ THP: 99 })), x.client, "redemption_uses"), false);
  assert.equal(x.snap(x.grants[0]).players["1"].r.THP, 80);
});

// ---------- what may explain a value ----------

test("a use applied long ago and never seen doesn't explain away a boost typed in for a waiting one (store checks never run)", async () => {
  // the first is in the second's value already (80 → 81), but with no check running it stays "waiting"
  const first = waitingRow("store_uses", 0, { status: "applied", used_at: "2026-12-24T08:00:00.000Z", applied_at: "2026-12-24T09:00:00.000Z", verify_state: "waiting" });
  const x = world({ store: [first, waitingRow("store_uses", 1, { before_snapshot: before(player({ THP: 81 })) })] });
  x.sync(player({ THP: 82 }));
  await x.run();
  // no exact numbers over the first (taken on another value), and nothing that would ask for the boost again
  assert.match(x.posts.get("post-1")!, /Steroid: \+1 THP\n⚠️ Check Madden before applying: a sync read THP 82/);
  assert.equal(x.snap(x.store[1]).players["1"].r.THP, 81);
});

test("a use seen in Madden before this one's data is already in its value, and accounts for nothing more", async () => {
  const first = grant(0, { status: "applied", used_at: "2026-12-24T08:00:00.000Z", applied_at: "2026-12-24T09:00:00.000Z", verify_state: "confirmed", verify_sync_at: "2026-12-24T09:30:00.000Z", verified_at: "2026-12-24T09:40:00.000Z" });
  const x = world({ grants: [first, grant(1, { before_snapshot: before(player({ THP: 81 })) })] });
  x.sync(player({ THP: 82 }));
  await x.run();
  assert.match((await x.siteView(1)).players[0].warning!, /THP 82/);
  assert.equal(x.snap(x.grants[1]).players["1"].r.THP, 81);
});

test("a use never seen in Madden, applied before or after this one's data, can't account for this one's boost", async () => {
  for (const [appliedAt, state] of [["2026-12-24T09:00:00.000Z", "not_matched"], ["2026-12-24T11:00:00.000Z", "not_matched"], ["2026-12-24T11:00:00.000Z", "waiting"]]) {
    // made after the waiting one, so applied out of order
    const missed = grant(2, { status: "applied", applied_at: appliedAt, verify_state: state, verify_checks: 1 });
    const x = world({ grants: [grant(1), missed] });
    x.sync(player({ THP: 81 }));
    await x.run();
    assert.match((await x.siteView(1)).players[0].warning!, /THP 81/, `${appliedAt} ${state}`);
    assert.equal(x.snap(x.grants[0]).players["1"].r.THP, 80);
  }
});

test("a use applied out of order and seen in Madden accounts for the value: no flag, and the waiting one follows", async () => {
  const seen = grant(2, { status: "applied", applied_at: "2026-12-24T11:00:00.000Z", verify_state: "confirmed" });
  const x = world({ grants: [grant(1), seen] });
  x.sync(player({ THP: 81 }));
  await x.run();
  const [p] = (await x.siteView(1)).players;
  assert.equal(p.warning, undefined);
  assert.equal(p.todo, "THP +1 (81 → 82)");
});

test("a refunded use that gave a rating back accounts for it: no flag", async () => {
  const start = player({ SPD: 89, ACC: 90, AGI: 90, COD: 90, JMP: 90 });
  const shot = grant(1, { details: { players: who, choice: "athletic" }, before_snapshot: before(start) });
  // a Bulking Diet's SPD -1, taken back off after the Steroid was used
  const refunded = grant(2, { grant_key: "bulking", item_key: "bulking", raw_name: "Bulking Diet", details: { players: who }, used_at: "2026-12-24T08:00:00.000Z", status: "refunded", applied_at: "2026-12-24T11:00:00.000Z" });
  const x = world({ grants: [shot, refunded] });
  x.sync(player({ SPD: 90, ACC: 90, AGI: 90, COD: 90, JMP: 90 }));
  await x.run();
  const [p] = (await x.siteView(1)).players;
  assert.equal(p.warning, undefined);
  assert.match(p.todo, /^SPD \+1 \(90 → 91\)/);
});

test("a use made after the data was pulled isn't counted as typed into it", async () => {
  const x = world({ grants: [grant(1)] });
  const synced = x.sync(player({ THP: 82 }));
  x.grants.push(grant(2, { used_at: new Date(Date.parse(synced) + 60_000).toISOString(), before_snapshot: { ...before(player({ THP: 82 })), pulledAt: x.data.pulledAt } }));
  await x.run();
  const [first, second] = [await x.siteView(1), await x.siteView(2)];
  assert.equal(first.players[0].warning, undefined);
  assert.equal(first.players[0].todo, "THP +1 (82 → 83)");
  assert.equal(second.players[0].todo, "THP +1 (83 → 84)");
});

/** A waiting use, then a sync that reads it already typed in (not tapped), then a second use made on that value. */
async function typedThenAnother() {
  const x = world({ grants: [grant(1)] });
  const synced = x.sync(player({ THP: 81 }));
  await x.run();
  const later = (min: number) => new Date(Date.parse(synced) + min * 60_000).toISOString();
  x.grants.push(grant(2, { used_at: later(1), before_snapshot: { ...before(player({ THP: 81 })), pulledAt: x.data.pulledAt } }));
  return { x, later };
}

test("Applied tapped late, on a use the next one's value already holds: it doesn't explain that one's boost away", async () => {
  const { x, later } = await typedThenAnother();
  await x.apply(1, later(2));
  // the second is typed in too
  x.sync(player({ THP: 82 }));
  await x.check("2026-12-26T12:00:00.000Z");
  assert.equal(x.grants[0].verify_state, "confirmed");
  await x.run();
  assert.match((await x.siteView(2)).players[0].warning!, /THP 82/);
  assert.equal(x.snap(x.grants[1]).players["1"].r.THP, 81);
});

test("a flag already up stays when the earlier use is tapped Applied afterwards", async () => {
  const { x } = await typedThenAnother();
  x.sync(player({ THP: 82 }));
  await x.run();
  assert.match((await x.siteView(2)).players[0].warning!, /THP 82/);
  await x.apply(1, "2026-12-26T12:00:00.000Z");
  x.sync(player({ THP: 82 }));
  await x.check("2026-12-27T12:00:00.000Z");
  assert.equal(x.grants[0].verify_state, "confirmed");
  await x.run();
  assert.match((await x.siteView(2)).players[0].warning!, /THP 82/);
  assert.equal(x.snap(x.grants[1]).players["1"].r.THP, 81);
});

test("the earlier use typed and tapped after the next was made on progression: both typed in still flags the next", async () => {
  // progression to 81 reads like the first one's boost, so it is flagged and keeps 80
  const { x, later } = await typedThenAnother();
  // it is typed in for real (82) and tapped, then the second (83)
  await x.apply(1, later(2));
  x.sync(player({ THP: 83 }));
  await x.check("2026-12-26T12:00:00.000Z");
  assert.equal(x.grants[0].verify_state, "confirmed");
  await x.run();
  assert.match((await x.siteView(2)).players[0].warning!, /THP 83/);
  assert.equal(x.snap(x.grants[1]).players["1"].r.THP, 81);
});

test("both typed in before one pull, the earlier one tapped after it: the next is still flagged", async () => {
  const { x } = await typedThenAnother();
  // the first is typed in (82) and the second (83), then the data is pulled, then the first is tapped
  const synced = x.sync(player({ THP: 83 }));
  await x.apply(1, new Date(Date.parse(synced) + 60_000).toISOString());
  await x.run();
  assert.match((await x.siteView(2)).players[0].warning!, /THP 83/);
  assert.equal(x.snap(x.grants[1]).players["1"].r.THP, 81);
});

test("two earlier uses, one already in the next one's value and one not: the next typed on top is flagged", async () => {
  const x = world({ grants: [grant(1), grant(2)] });
  // the first is typed in before this pull
  const synced = x.sync(player({ THP: 81 }));
  await x.run();
  const later = (min: number) => new Date(Date.parse(synced) + min * 60_000).toISOString();
  x.grants.push(grant(3, { used_at: later(1), before_snapshot: { ...before(player({ THP: 81 })), pulledAt: x.data.pulledAt } }));
  // the second is typed in after it (82), both are tapped, and the third is typed in (83)
  await x.apply(1, later(2));
  await x.apply(2, later(3));
  x.sync(player({ THP: 83 }));
  await x.check("2026-12-26T12:00:00.000Z");
  await x.run();
  assert.match((await x.siteView(3)).players[0].warning!, /THP 83/);
  assert.equal(x.snap(x.grants[2]).players["1"].r.THP, 81);
});

test("a use made after the data was pulled isn't flagged for reading like its own boost", async () => {
  const x = world({ grants: [] });
  const synced = x.sync(player({ THP: 81 }));
  // made before the site had the new data, so on the old value
  x.grants.push(grant(1, { used_at: new Date(Date.parse(synced) - 60_000).toISOString() }));
  await x.run();
  const [p] = (await x.siteView(1)).players;
  assert.equal(p.warning, undefined);
  assert.equal(p.todo, "THP +1 (81 → 82)");
});

// ---------- copies of the data ----------

test("a copy from before the latest sync is compared, but the sync isn't marked as seen", async () => {
  const x = world({ grants: [grant(1)] });
  x.sync(player({ THP: 83 }));
  const old = { ...x.data };
  const latest = x.sync(player({ THP: 85 }));
  await followCron({ ...x.deps, data: async () => old });
  assert.equal(x.snap(x.grants[0]).players["1"].r.THP, 83);
  assert.equal(x.snap(x.grants[0]).sync, undefined);
  assert.match(x.logs.join("\n"), /from before the latest sync/);
  await x.run();
  assert.equal(x.snap(x.grants[0]).players["1"].r.THP, 85);
  assert.equal(x.snap(x.grants[0]).sync, latest);
});

test("a second sync minutes after the first: the first one's data doesn't count as the second's", async () => {
  const x = world({ grants: [grant(1)] });
  const first = x.sync(player({ THP: 83 }));
  await x.run();
  const second = new Date(Date.parse(first) + 10 * 60_000).toISOString();
  x.tables.leagues[0].last_synced_at = second;
  await x.run();
  assert.equal(x.snap(x.grants[0]).sync, first);
  x.data.pulledAt = new Date(Date.parse(first) + 5 * 60_000).toISOString();
  await x.run();
  assert.equal(x.snap(x.grants[0]).sync, second);
});

test("an older copy served after the ratings were read again changes nothing", async () => {
  const x = world({ grants: [grant(1)] });
  x.sync(player({ THP: 83 }));
  const old = { ...x.data };
  x.sync(player({ THP: 85 }));
  await x.run();
  const was = structuredClone(x.grants[0]);
  x.sync(player({ THP: 90 }));
  await followCron({ ...x.deps, data: async () => old });
  assert.deepEqual(x.grants[0], was);
  assert.equal(x.calls.length, 1);
});

// ---------- a post that can't be worded ----------

for (const table of ["redemption_uses", "store_uses"] as const) {
  test(`the other uses unreadable as the post is drawn (${table}): it is left as it is and stays owed`, async () => {
    const rows = [waitingRow(table, 1)];
    const x = world(table === "store_uses" ? { store: rows } : { grants: rows });
    x.sync(player({ THP: 83 }));
    x.unread.on = true;
    await x.run();
    const row = x.tables[table][0];
    assert.deepEqual(x.calls, [], "not edited to the plain effect");
    assert.equal(x.snap(row).redraw, 2);
    x.unread.on = false;
    await x.run();
    assert.match(x.posts.get("post-1")!, /THP \+1 \(83 → 84\)/);
    assert.equal(x.snap(row).redraw, undefined);

    // every other redraw still shows the item's plain effect
    x.unread.on = true;
    const id = String(row.message_id);
    assert.equal(await (table === "store_uses" ? redrawQueuePost(LEAGUE, id, x.storePosts) : refreshGrantPost(LEAGUE, id, x.grantPosts)), true);
    assert.ok(!x.posts.get("post-1")!.includes("→"));
  });
}

// ---------- flags, players, caps and weight ----------

const BULK = { grant_key: "bulking", item_key: "bulking", raw_name: "Bulking Diet", details: { players: who } };

test("one flagged use holds the other waiting uses on the player, whatever they change", async () => {
  const start = player({ THP: 80, STR: 70, SPD: 90 }, 220);
  const x = world({ grants: [grant(1, { before_snapshot: before(start) }), grant(2, { ...BULK, before_snapshot: before(start) })] });
  x.sync(player({ THP: 81, STR: 75, SPD: 90 }, 220));
  await x.run();
  assert.match((await x.siteView(1)).players[0].warning!, /THP 81/);
  assert.equal(x.snap(x.grants[1]).players["1"].r.STR, 70);
  assert.equal((await x.siteView(2)).players[0].warning, undefined);
});

test("an OTA split over two players: the warning is one player's, the other's numbers follow", async () => {
  const two = [...who, { id: "2", name: "Sam Sample", position: "QB" }];
  const snap: Snapshot = { at: "use", pulledAt: PULL0, players: { "1": snapOf(player({ AWR: 70 })), "2": snapOf(player({ AWR: 60 }, 0, 2)) } };
  const x = world({ grants: [grant(1, { grant_key: "ota_xl", item_key: "ota_xl", raw_name: "OTA-XL", details: { players: two, add: { "1": { AWR: 4 }, "2": { AWR: 2 } } }, before_snapshot: snap })] });
  x.sync(player({ AWR: 74 }), player({ AWR: 61 }, 0, 2));
  await x.run();
  let [a, b] = (await x.siteView(1)).players;
  assert.match(a.warning!, /AWR 74/);
  assert.equal(b.warning, undefined);
  assert.equal(b.todo, "AWR +2 (61 → 63)");
  x.sync(player({ AWR: 74 }), player({ AWR: 65 }, 0, 2));
  await x.run();
  [a, b] = (await x.siteView(1)).players;
  assert.match(a.warning!, /AWR 74/);
  assert.equal(b.todo, "AWR +2 (65 → 67)");
  assert.deepEqual(Object.keys(x.snap(x.grants[0]).looks!), ["1"]);
  assert.equal(x.snap(x.grants[0]).players["1"].r.AWR, 70);
});

test("at the cap: 99 is never flagged, 98 reading 99 is, and a stacked pair at 98 asks for nothing twice", async () => {
  const full = world({ grants: [grant(1, { before_snapshot: before(player({ THP: 99 })) })] });
  full.sync(player({ THP: 99, SPD: 80 }));
  await full.run();
  assert.equal((await full.siteView(1)).players[0].warning, undefined);
  full.sync(player({ THP: 97 }));
  await full.run();
  assert.equal((await full.siteView(1)).players[0].todo, "THP +1 (97 → 98)");

  const x = world({ grants: [1, 2].map((n) => grant(n, { before_snapshot: before(player({ THP: 98 })) })) });
  x.sync(player({ THP: 99 }));
  await x.run();
  assert.match((await x.siteView(1)).players[0].warning!, /THP 99/);
  const [second] = (await x.siteView(2)).players;
  assert.equal(second.warning, undefined);
  assert.match(second.todo, /\(99 → 99\) \(capped at 99\)/);
});

const specialBulk = (start: Player) => grant(1, {
  grant_key: MINI_OR_BULK_KEY, item_key: MINI_OR_BULK_KEY, raw_name: "Mini Steroid / Special Bulk", details: { players: who, units: { mini: 0, bulk: 1 } }, before_snapshot: before(start),
});

test("a weight that moved by other than the boost is followed, and the check expects it from there", async () => {
  const x = world({ grants: [specialBulk(player({ STR: 70 }, 220))] });
  x.sync(player({ STR: 70 }, 225));
  await x.run();
  const [p] = (await x.siteView(1)).players;
  assert.equal(p.warning, undefined);
  assert.match(p.todo, /Weight \+10 lbs \(225 → 235\), STR \+2 \(70 → 72\)/);
  await x.apply(1, "2026-12-25T12:00:00.000Z");
  x.sync(player({ STR: 72 }, 230));
  await x.check("2026-12-26T12:00:00.000Z");
  assert.match(String(x.grants[0].verify_note), /weight is 230 lbs, expected at least 235/);
  x.sync(player({ STR: 72 }, 235));
  await x.check("2026-12-27T12:00:00.000Z");
  assert.equal(x.grants[0].verify_state, "confirmed");
});

test("data with no weight keeps the old one", async () => {
  const x = world({ grants: [specialBulk(player({ STR: 70 }, 220))] });
  x.sync(player({ STR: 73 }));
  await x.run();
  assert.deepEqual([x.snap(x.grants[0]).players["1"].wt, x.snap(x.grants[0]).players["1"].r.STR], [220, 73]);
});

test("a Bulking Diet's speed loss: a natural drop of 1 reads the same as applied, so it is flagged", async () => {
  const x = world({ grants: [grant(1, { ...BULK, before_snapshot: before(player({ SPD: 90, STR: 70 }, 220)) })] });
  x.sync(player({ SPD: 89, STR: 70 }, 220));
  await x.run();
  assert.match((await x.siteView(1)).players[0].warning!, /SPD 89/);
});

test("a rating saved with the use doesn't raise the check's floor once the values were read again", () => {
  const details = { players: who, choice: "thp" };
  const now = { "1": snapOf(player({ THP: 78 })) };
  const known = { promised: { "1": { THP: 80 } } };
  const check = (read?: string) => verifyUse("steroid", details, { at: "use", players: { "1": { ...snapOf(player({ THP: 77 })), ...(read ? { read } : {}) } } }, 99, now, [], DEFAULT_REDEMPTION_CATALOG, known);
  assert.equal(check(PULL0).state, "confirmed");
  assert.equal(check().state, "not_matched");
});

// ---------- what one failure stops ----------

test("the store's waiting uses unreadable doesn't stop the redeemed ones", async () => {
  const x = world({ grants: [grant(1)], store: [waitingRow("store_uses", 2, { before_snapshot: before(player({ THP: 80 }, 0, 2)) })] });
  x.sync(player({ THP: 83 }));
  x.brokenLoad.add("store_uses");
  await x.run();
  assert.match(x.posts.get("post-1")!, /THP \+1 \(83 → 84\)/);
  assert.match(x.logs.join("\n"), /couldn't read the store ones/);
});

test("with a whole table unreadable nothing is worked out: numbers stack across both", async () => {
  const x = world({ grants: [grant(1)] });
  x.sync(player({ THP: 83 }));
  x.broken.add("store_uses");
  await x.run();
  assert.deepEqual([x.writes, x.calls], [[], []]);
  assert.match(x.logs.join("\n"), /waiting uses test failed/);
});

test("one use that won't save doesn't stop the next, and is done on the next run", async () => {
  const x = world({ grants: [grant(1), grant(2)] });
  x.sync(player({ THP: 85 }));
  x.failSave.add(String(x.grants[0].message_id));
  await x.run();
  assert.equal(x.snap(x.grants[0]).players["1"].r.THP, 80);
  assert.equal(x.snap(x.grants[1]).players["1"].r.THP, 85);
  assert.match(x.logs.join("\n"), /the save failed/);
  x.failSave.clear();
  await x.run();
  assert.match(x.posts.get("post-1")!, /THP \+1 \(85 → 86\)/);
  assert.match(x.posts.get("post-2")!, /THP \+1 \(86 → 87\)/);
});

test("out of time before the post is drawn: it stays owed and the next run draws it", async (t) => {
  const x = world({ grants: [grant(1)] });
  x.sync(player({ THP: 83 }));
  const real = Date.now;
  let late = 0;
  t.mock.method(Date, "now", () => real() + late);
  await followCron({ ...x.deps, deadline: real() + 60_000, data: async () => { late = 120_000; return x.data; } });
  assert.deepEqual(x.calls, []);
  assert.equal(x.snap(x.grants[0]).redraw, 3);
  late = 0;
  await x.run();
  assert.match(x.posts.get("post-1")!, /THP \+1 \(83 → 84\)/);
  assert.equal(x.snap(x.grants[0]).redraw, undefined);
});

test("the store tracker cron runs it after the leagues' own work, and keeps that work's lines when it fails", async (t) => {
  t.mock.method(console, "error", () => {});
  const real = Date.now;
  for (const fails of [false, true]) {
    const order: string[] = [];
    const league = { id: LEAGUE, slug: "test", last_synced_at: null, st: { auditChannelId: "a", trackerChannelId: "t" } };
    const db = () => ({ from: (table: string) => { order.push(table); return { select: () => ({ not: async () => ({ data: [league], error: null }) }) }; } }) as never;
    // no time is left once the run has started, so the league's own work is only noted
    let calls = 0;
    const clock = t.mock.method(Date, "now", () => real() + (calls++ ? 1e9 : 0));
    const out = await storeTrackerCron(db, async (o) => {
      order.push("follow");
      assert.equal(o.client, db);
      if (fails) throw new Error("down");
      return { "test waiting": "drawn" };
    });
    clock.mock.restore();
    assert.deepEqual(order, ["leagues", "follow"]);
    assert.deepEqual(out, { test: "skipped (out of time; next run)", ...(fails ? {} : { "test waiting": "drawn" }) });
  }
});
