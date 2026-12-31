// /draftsync: who may run it, when, and what its reply says. A made-up league and server (tests/fixtures/draftWorld.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { createRequire } from "node:module";
import { draftChannelsCmd, setDraftDate } from "../src/lib/discord/draft";
import { DRAFT_SYNC_GAP_MS, draftSyncCmd, type DraftSyncDeps } from "../src/lib/discord/draftSync";
import { isRunning, waitForRun, type SyncRun } from "../src/lib/sync";
import type { LinkedLeague } from "../src/lib/discord/links";
import { arrive, drafted, draftWorld, MIN, type World } from "./fixtures/draftWorld";

console.error = () => {};

const ADMIN = { guild_id: "900000", member: { roles: [], user: { id: "a1", username: "boss" } } };
const DAY = 24 * 60 * MIN;
const iso = (ms: number) => new Date(ms).toISOString();

/** Channels set up and a date set before the draft; then the season is over and the draft's day has passed. */
async function world(o: { offseason?: boolean } = {}) {
  const w = draftWorld();
  await draftChannelsCmd("test", false, w.deps);
  await setDraftDate("test", "4/20", "8pm", w.deps);
  w.now += 30 * DAY;
  if (o.offseason !== false) w.data.season.stage = 2;
  return w;
}

/** The command's outside world: `runs` is the league's sync history, `after` what EA has by the time the pull is done. */
function deps(w: World, o: { admin?: boolean; runs?: SyncRun[]; asked?: number; after?: () => void; result?: string; unfinished?: boolean } = {}) {
  const calls: { minGapMs: number; mode: string; by: string }[] = [];
  const d: DraftSyncDeps = {
    draft: w.deps,
    isAdmin: async () => o.admin !== false,
    siteUser: async () => null,
    latest: async () => o.runs?.[0] ?? null,
    request: async (_slug, opts) => {
      calls.push(opts);
      const last = Math.max(o.asked ?? 0, o.runs?.[0] ? Date.parse(o.runs[0].started_at) : 0);
      return w.now - last < opts.minGapMs ? { started: false, reason: "recent" } : { started: true };
    },
    waitFor: async () => {
      w.now += 4 * MIN;
      if (o.unfinished) return null;
      o.after?.();
      return { started_at: iso(w.now - 4 * MIN), finished_at: iso(w.now), result: o.result ?? "synced" };
    },
    fresh: async () => w.data,
  };
  return { d, calls };
}
const lg = (w: World) => w.lg as unknown as LinkedLeague;
const send = (w: World, d: DraftSyncDeps) => draftSyncCmd(ADMIN, lg(w), "https://example.test", d);
const finish = async (m: Awaited<ReturnType<typeof send>>) => (await m.followUp!())!.content!;
/** What the real interactions route answers first to a command. The command's reply fills that answer in, so its
 *  "only you can see this" comes from here: flags set on the reply afterwards change nothing. */
async function deferred(name: string): Promise<unknown> {
  // the work after the answer isn't run: only the answer is looked at
  const server = createRequire(__filename)("next/server") as { after: (fn: () => unknown) => void };
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const was = process.env.DISCORD_PUBLIC_KEY, after = server.after;
  process.env.DISCORD_PUBLIC_KEY = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  server.after = () => {};
  try {
    const { POST } = await import("../src/app/api/discord/interactions/route");
    const body = JSON.stringify({ type: 2, id: "1", application_id: "2", token: "t", ...ADMIN, data: { name } });
    const at = String(Math.floor(Date.now() / 1000));
    const headers = { "x-signature-ed25519": sign(null, Buffer.from(at + body), privateKey).toString("hex"), "x-signature-timestamp": at };
    return await (await POST(new Request("https://example.test/api/discord/interactions", { method: "POST", headers, body }))).json();
  } finally {
    server.after = after;
    if (was === undefined) delete process.env.DISCORD_PUBLIC_KEY; else process.env.DISCORD_PUBLIC_KEY = was;
  }
}
/** A refusal: no follow-up work, and seen only by who ran it. */
const refused = async (m: Awaited<ReturnType<typeof send>>) => {
  assert.equal(m.followUp, undefined);
  assert.deepEqual(await deferred("draftsync"), { type: 5, data: { flags: 64 } });
  return m.content!;
};

test("only a league admin can run it", async () => {
  const w = await world();
  const { d, calls } = deps(w, { admin: false });
  assert.match(await refused(await send(w, d)), /admin/);
  assert.equal(calls.length, 0);
});

test("refused while the season is still going", async () => {
  const w = await world({ offseason: false });
  const { d, calls } = deps(w);
  assert.match(await refused(await send(w, d)), /opens when the playoffs are over/);
  assert.equal(calls.length, 0);
});

test("open once the Super Bowl is final, before the offseason shows", async () => {
  const w = await world({ offseason: false });
  w.data.games.push({ ...w.data.games[0], id: 99999, stage: 1, week: 22, final: true });
  assert.ok((await send(w, deps(w).d)).followUp);
});

test("refused until the bot has seen the league before the draft", async () => {
  const w = draftWorld();
  w.data.season.stage = 2;
  assert.match(await refused(await send(w, deps(w).d)), /draftchannels/);
  // channels made before the league had any rookies to measure from
  w.lg.settings.draft = { guildId: "900000", draftId: "1", open: true };
  assert.match(await refused(await send(w, deps(w).d)), /before the draft/);
});

test("refused once this draft's class is posted, in the offseason and after it", async () => {
  const w = await world();
  await finish(await send(w, deps(w, { after: () => arrive(w.data) }).d));
  assert.match(await refused(await send(w, deps(w).d)), /2029 draft class is already posted/);
  w.data.season.stage = 0;
  w.data.season.year = 2029;
  assert.match(await refused(await send(w, deps(w).d)), /2029 draft class is already posted/);
});

test("still open after it while a class is in but not all posted", async () => {
  const w = await world();
  w.fail((m, p) => m === "POST" && p.includes(w.state().recapId!), "403", 1);
  const first = await finish(await send(w, deps(w, { after: () => arrive(w.data) }).d));
  assert.match(first, /0 of 8 teams are posted so far/);
  w.data.season.stage = 0;
  w.data.season.year = 2029;
  w.now += 10 * MIN;
  const again = await finish(await send(w, deps(w).d));
  assert.match(again, /8 teams posted/);
});

test("refused while a sync is running, and a run that died long ago doesn't count", async () => {
  const w = await world();
  const going = deps(w, { runs: [{ started_at: iso(w.now - 5 * MIN), finished_at: null, result: null }] });
  assert.match(await refused(await send(w, going.d)), /already running/);
  assert.equal(going.calls.length, 0);
  const dead = deps(w, { runs: [{ started_at: iso(w.now - 60 * MIN), finished_at: null, result: null }] });
  assert.ok((await send(w, dead.d)).followUp);
});

test("allowed right after a /sync, whose 15 minutes don't apply; a second tap is refused", async () => {
  const w = await world();
  const synced = deps(w, { runs: [{ started_at: iso(w.now - 3 * MIN), finished_at: iso(w.now - 1 * MIN), result: "synced" }] });
  assert.ok((await send(w, synced.d)).followUp);
  assert.deepEqual(synced.calls.map((c) => [c.minGapMs, c.mode, c.by]), [[DRAFT_SYNC_GAP_MS, "full", "discord:a1"]]);
  assert.match(await refused(await send(w, deps(w, { asked: w.now - MIN }).d)), /^A sync was requested less than 2 minutes ago\. If it doesn.t show up, run `\/draftsync` again in 2 minutes\.$/);
});

test("the class found: it is posted and the reply says how many teams", async () => {
  const w = await world();
  const m = await send(w, deps(w, { after: () => arrive(w.data) }).d);
  assert.match(m.content!, /draft sync started by boss/);
  assert.match(await finish(m), /2029 draft class is in: 8 teams posted in <#\d+>/);
  assert.equal(w.messages("draftrecap").length, 8);
});

test("the sync's own update only holds it: /draftsync posts it", async () => {
  const w = await world();
  const { d } = deps(w, { after: () => arrive(w.data) });
  const wait = d.waitFor;
  d.waitFor = async (...a) => {
    const run = await wait(...a);
    const { runDraft } = await import("../src/lib/discord/draftRun");
    await runDraft("test", { from: "sync" }, w.deps);
    assert.equal(w.messages("draftrecap").length, 0);
    return run;
  };
  assert.match(await finish(await send(w, d)), /8 teams posted/);
  assert.equal(w.messages("draftrecap").length, 8);
});

test("no class in the export yet: the reply says so and nothing is posted", async () => {
  const w = await world();
  const text = await finish(await send(w, deps(w, { result: "unchanged" }).d));
  assert.match(text, /No new draft class in this export yet/);
  assert.equal(w.messages("draftrecap").length, 0);
});

test("part of a class isn't taken as found", async () => {
  const w = await world();
  const text = await finish(await send(w, deps(w, { after: () => { arrive(w.data, 6); w.data.players.push(drafted(5701, 1, 7, 1, 2029)); } }).d));
  assert.match(text, /No new draft class/);
  assert.equal(w.messages("draftrecap").length, 0);
});

test("a failed pull says nothing was changed, and a slow one that it is still running", async () => {
  const w = await world();
  assert.match(await finish(await send(w, deps(w, { result: "failed" }).d)), /sync failed.*Nothing was changed/);
  w.now += 10 * MIN;
  assert.match(await finish(await send(w, deps(w, { unfinished: true }).d)), /Still running/);
});

test("the draft step failing doesn't fail the reply", async () => {
  const w = await world();
  const { d } = deps(w, { after: () => arrive(w.data) });
  d.fresh = async () => { throw new Error("storage down"); };
  assert.match(await finish(await send(w, d)), /synced, but the draft channels couldn't be updated just now/);
});

test("while another update holds the channels it waits for them", async () => {
  const w = await world();
  const { d } = deps(w, { after: () => { arrive(w.data); w.busy = true; } });
  const wait = w.deps.wait;
  let waits = 0;
  w.deps.wait = async (ms) => { if (++waits === 2) w.busy = false; await wait(ms); };
  assert.match(await finish(await send(w, d)), /8 teams posted/);
});

test("new data that can't be read yet isn't reported as no class", async () => {
  const w = await world();
  const { d } = deps(w);
  d.fresh = async () => null;
  assert.match(await finish(await send(w, d)), /couldn't be read yet/);
});

test("waiting for a run: it polls until that run finishes, and gives up at the deadline", async () => {
  let now = 1_000_000;
  const asked: number[] = [];
  const rows: (SyncRun | null | Error)[] = [null, new Error("blip"), { started_at: iso(now), finished_at: null, result: null }, { started_at: iso(now), finished_at: iso(now + MIN), result: "synced" }];
  const io = { latest: async (_id: string, since = 0) => { asked.push(since); const r = rows.shift() ?? null; if (r instanceof Error) throw r; return r; }, wait: async (ms: number) => { now += ms; }, now: () => now };
  assert.equal((await waitForRun("L1", 1_000_000, 1_000_000 + 10 * MIN, io))?.result, "synced");
  assert.deepEqual(asked, [995_000, 995_000, 995_000, 995_000]);
  assert.equal(await waitForRun("L1", 1_000_000, now + MIN, io), null);
  assert.equal(isRunning(null), false);
});

test("the route's answer is public for a public command, so the check above can tell the two apart", async () => {
  assert.deepEqual(await deferred("sync"), { type: 5, data: {} });
});

test("an earlier draft's recap still posting is named, and isn't called the new class", async () => {
  const w = await world();
  w.fail((m, p) => m === "POST" && p.includes(w.state().recapId!), "403", 99);
  arrive(w.data);
  const { runDraft } = await import("../src/lib/discord/draftRun");
  await runDraft("test", { from: "draftsync" }, w.deps);
  w.data.season.year = 2029;
  await setDraftDate("test", "3/20/2030", "8pm", w.deps);
  assert.equal(w.state().recap!.apart, 2029);
  const text = await finish(await send(w, deps(w, { result: "unchanged" }).d));
  assert.match(text, /The 2029 draft class is still being posted: 0 of 8 teams so far/);
  assert.match(text, /no new draft class in this export yet/);
  assert.doesNotMatch(text, /draft class is in/);
});

test("a class a sync already holds stays open to /draftsync after the season turns", async () => {
  const w = await world();
  arrive(w.data);
  const { runDraft } = await import("../src/lib/discord/draftRun");
  await runDraft("test", { from: "sync" }, w.deps);
  w.data.season.year = 2029;
  w.data.season.stage = 0;
  for (const p of w.data.players) p.yearsPro = 1;
  assert.match(await finish(await send(w, deps(w, { result: "unchanged" }).d)), /2029 draft class is in: 8 teams posted/);
});

test("the channels stay busy: the reply says the class isn't posted and to run it again", async () => {
  const w = await world();
  const { runDraft } = await import("../src/lib/discord/draftRun");
  const { d } = deps(w, { after: () => arrive(w.data) });
  const wait = d.waitFor;
  d.waitFor = async (...a) => { const run = await wait(...a); await runDraft("test", { from: "sync" }, w.deps); w.busy = true; return run; };
  const text = await finish(await send(w, d));
  assert.equal(text, "✅ **Test League** synced. The 2029 draft class is in, but it isn't posted yet. Run `/draftsync` again in a minute.");
  // the cron doesn't start it
  w.busy = false;
  await runDraft("test", { from: "cron" }, w.deps);
  assert.equal(w.messages("draftrecap").length, 0);
  w.now += 10 * MIN;
  assert.match(await finish(await send(w, deps(w).d)), /8 teams posted/);
});

test("the channels stay busy before anything saw the class: the reply only says to run it again", async () => {
  const w = await world();
  const { d } = deps(w, { after: () => { arrive(w.data); w.busy = true; } });
  assert.equal(await finish(await send(w, d)), "✅ **Test League** synced. The draft channels aren't updated yet. Run `/draftsync` again in a few minutes.");
});

test("an older class posted and the new one stuck: the reply reports the one still going", async () => {
  const w = await world();
  arrive(w.data);
  const { runDraft } = await import("../src/lib/discord/draftRun");
  w.fail((m, p) => m === "POST" && p.includes(w.state().recapId!), "403", 1);
  await runDraft("test", { from: "draftsync" }, w.deps);
  w.data.season.year = 2029;
  await setDraftDate("test", "3/20/2030", "8pm", w.deps);
  const text = await finish(await send(w, deps(w, { after: () => {
    for (let r = 1; r <= 7; r++) for (let t = 1; t <= 32; t++) w.data.players.push(drafted(9000 + r * 100 + t, t, r, t, 2030));
    w.fail((m, _p, b) => m === "POST" && String(b.content).includes("2030 draft class"), "403", 99);
  } }).d));
  assert.equal(w.said("draftrecap", "your 2029 draft class").length, 8);
  assert.match(text, /0 of 8 teams are posted so far/);
});
