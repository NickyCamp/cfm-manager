// The sync worker must never write over good data after a failed read or an incomplete EA pull. No real storage,
// EA or Discord: everything outside is faked.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import ts from "typescript";
import { gunzipSync, gzipSync } from "node:zlib";
import { StorageClient } from "@supabase/storage-js";
import { isMissing, readFile, readJsonGz, type WorkerStorage } from "../worker/files";
import { buildAndSave } from "../worker/save";
import { fullPull } from "../worker/pull";
import { boundedPost } from "../worker/post";
import { postTransactionChannels, type TxDeps, type TxLeague } from "../worker/backlog";
import {
  eachLeague, leagueClock, LEAGUE_BUDGET_MS, longestWaitingFirst, nothingNew, POSTS_RESERVE_MS, recordingCrashes,
  RUN_BUDGET_MS, runMode, signInOutcome, withinTime,
} from "../worker/run";
import { blaze, EaError, exportCall, refreshToken } from "../src/lib/ea/client";
import { ourFault } from "../src/lib/ea/syncReport";
import { countsOnly } from "../scripts/agent-api/summary";
import { buildLeagueData } from "../src/lib/league/build";
import { appendEvents, type LeagueHistory, type TxEvent } from "../src/lib/league/history";
import { resolvePortraits } from "../src/lib/league/portraits";
import type { LeagueData } from "../src/lib/league/types";
import liveMissing from "./fixtures/storageMissingObject.json";

delete process.env.DISCORD_BOT_TOKEN; // nothing here may look Discord's emojis up

// ---------- fakes ----------

type PullOptions = { at?: string; teams?: number; perTeam?: number; freeAgents?: number; empty?: number; released?: number[]; vanished?: number[]; shift?: number };

/** A raw pull: team ids 1..teams, player ids team * 100 + n, free agents from 9000. `released` players moved to free
 *  agency; `vanished` ones are nowhere in the pull. `shift` renumbers the team ids, as EA sometimes does. */
function pull({ at = "2027-01-01T00:00:00.000Z", teams = 32, perTeam = 10, freeAgents = 40, empty, released = [], vanished = [], shift = 0 }: PullOptions = {}) {
  const ids = Array.from({ length: teams }, (_, i) => i + 1);
  const player = (rosterId: number, teamId: number) => ({
    rosterId, teamId, isFreeAgent: teamId === 0, firstName: "Player", lastName: `N${rosterId}`, position: "WR", yearsPro: 3,
    playerBestOvr: 70, contractLength: 3, contractYearsLeft: 2, contractSalary: 1_000_000, contractBonus: 100_000,
  });
  const files: Record<string, unknown> = {
    "meta.json": { pulledAt: at, seasonInfo: { calendarYear: 2027, seasonWeekType: 1, seasonWeek: 3 }, weeks: [] },
    "league-hub.json": {},
    "teams.json": { leagueTeamInfoList: ids.map((n) => ({ teamId: n + shift, abbrName: `T${n}`, displayName: `Team ${n}` })) },
    "standings.json": { teamStandingInfoList: [] },
  };
  const free: unknown[] = [];
  for (const t of ids) {
    const roster = t === empty ? [] : Array.from({ length: perTeam }, (_, n) => player(t * 100 + n, t + shift));
    files[`rosters/${t + shift}.json`] = { rosterInfoList: roster.filter((p) => !released.includes(p.rosterId) && !vanished.includes(p.rosterId)) };
    free.push(...roster.filter((p) => released.includes(p.rosterId)).map((p) => player(p.rosterId, 0)));
  }
  files["rosters/freeagents.json"] = { rosterInfoList: [...free, ...Array.from({ length: freeAgents }, (_, n) => player(9000 + n, 0))] };
  return files;
}

const gzJson = (v: unknown) => gzipSync(Buffer.from(JSON.stringify(v)));
const missing = { message: "Object not found", status: 400, statusCode: "404" };
const broken = { message: "Internal Server Error", status: 500, statusCode: "500" };

function fakeStorage() {
  const files = new Map<string, Buffer>();
  const uploads: string[] = [];
  const failRead = new Set<string>(), failWrite = new Set<string>();
  const storage: WorkerStorage = {
    from: (bucket) => ({
      download: async (path) => {
        const k = `${bucket}/${path}`;
        if (failRead.has(path)) return { data: null, error: broken };
        const buf = files.get(k);
        return buf ? { data: new Blob([new Uint8Array(buf)]), error: null } : { data: null, error: missing };
      },
      upload: async (path, body) => {
        if (failWrite.has(path)) return { error: { message: "upload refused" } };
        uploads.push(path);
        files.set(`${bucket}/${path}`, body);
        return { error: null };
      },
    }),
  };
  const read = <T>(path: string) => JSON.parse(gunzipSync(files.get(`league-data/${path}`)!).toString("utf8")) as T;
  return { storage, files, uploads, failRead, failWrite, read };
}

const DATA = "tl/data.json.gz", HIST = "tl/history.json.gz";

async function save(f: ReturnType<typeof fakeStorage>, raw: Record<string, unknown>) {
  const logs: string[] = [];
  let before = 0;
  const built = await buildAndSave("tl", raw, { storage: f.storage, log: (s) => logs.push(s), beforeSave: async () => { before++; return true; } });
  return { built, logs: logs.join("\n"), before };
}

/** A league with one good sync saved. */
async function synced(o: PullOptions = {}) {
  const f = fakeStorage();
  assert.ok((await save(f, pull(o))).built);
  f.uploads.length = 0;
  return f;
}
const LATER = "2027-01-02T00:00:00.000Z", LATEST = "2027-01-03T00:00:00.000Z";
/** The first `n` rostered player ids, taken evenly across the 32 teams. */
const someRostered = (n: number) => Array.from({ length: n }, (_, i) => ((i % 32) + 1) * 100 + Math.floor(i / 32));

async function withFetch<T>(fake: (url: string, init?: RequestInit) => Promise<Response>, run: () => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  globalThis.fetch = ((url: string, init?: RequestInit) => fake(String(url), init)) as typeof fetch;
  try { return await run(); } finally { globalThis.fetch = real; }
}

// ---------- reading ----------

test("only a confirmed missing object reads as no file, with the errors supabase-js really returns", async () => {
  const answer = (status: number, body: unknown) => {
    const client = new StorageClient("https://storage.example.test", {}, (async () => new Response(JSON.stringify(body), { status })) as typeof fetch);
    return readFile(client, "league-data", "tl/data.json.gz");
  };
  // what live storage answers for a missing object (checked 2026-12-23)
  assert.equal(await answer(liveMissing.status, liveMissing.body), null);
  assert.equal(await answer(400, { statusCode: "404", error: "not_found", message: "Object not found" }), null);
  assert.equal(await answer(404, { code: "NoSuchKey", message: "Object not found" }), null);
  await assert.rejects(answer(500, { statusCode: "500", message: "Internal Server Error" }), /Couldn't read tl\/data\.json\.gz \(storage status 500\)/);
  await assert.rejects(answer(400, { statusCode: "403", error: "Unauthorized", message: "Invalid Compact JWS" }), /storage status 400/);
  await assert.rejects(answer(404, { statusCode: "404", error: "Bucket not found", message: "Bucket not found" }), /storage status 404/);
  assert.equal(await answer(400, { statusCode: "404", code: "NoSuchKey", message: "gone" }), null);
  // a 404 that isn't storage saying so: supabase-js fills statusCode with the HTTP status then
  const page = new StorageClient("https://storage.example.test", {}, (async () => new Response("<html>404 Not Found</html>", { status: 404 })) as typeof fetch);
  await assert.rejects(readFile(page, "league-data", "x"), /storage status 404/);
  await assert.rejects(answer(404, { message: "Not Found" }), /storage status 404/);
  await assert.rejects(answer(404, { statusCode: "404", error: "not_found", message: "requested path is invalid" }), /storage status 404/);
  const down = new StorageClient("https://storage.example.test", {}, (async () => { throw new TypeError("fetch failed"); }) as typeof fetch);
  await assert.rejects(readFile(down, "league-data", "x"), /storage status none/);
  assert.equal(isMissing({ status: 503, statusCode: "404" }), false);
});

test("a file that's there but damaged throws, without quoting what's in it", async () => {
  const f = fakeStorage();
  f.files.set(`league-data/${DATA}`, gzipSync(Buffer.from('{"secret": not json')));
  await assert.rejects(readJsonGz(f.storage, DATA), (e: Error) => /damaged/.test(e.message) && !e.message.includes("secret"));
  f.files.set(`league-data/${DATA}`, Buffer.from([0x1f, 0x8b, 1, 2, 3]));
  await assert.rejects(readJsonGz(f.storage, DATA), /damaged/);
  assert.equal(await readJsonGz(f.storage, "tl/none.json.gz"), null);
});

// ---------- saving ----------

test("a good first sync saves the transaction log before the league data", async () => {
  const f = fakeStorage();
  const r = await save(f, pull());
  assert.ok(r.built);
  assert.equal(r.before, 1);
  assert.deepEqual(f.uploads.slice(0, 2), [HIST, DATA]);
  assert.ok(f.uploads.includes("tl/seasons.json.gz"));
});

test("a failed read of the last data, or a damaged one, uploads nothing", async () => {
  for (const damage of [false, true]) {
    const f = await synced();
    if (damage) f.files.set(`league-data/${DATA}`, Buffer.from("not gzip")); else f.failRead.add(DATA);
    const r = await save(f, pull({ at: LATER }));
    assert.equal(r.built, null);
    assert.equal(r.before, 0); // not even the raw pull
    assert.deepEqual(f.uploads, []);
    assert.match(r.logs, /Couldn't build the league data/);
  }
});

test("a failed history read doesn't start the log over, and keeps the old data so the moves are found again", async () => {
  const f = await synced();
  const before = f.files.get(`league-data/${HIST}`);
  f.failRead.add(HIST);
  const r = await save(f, pull({ at: LATER, released: [100] }));
  assert.equal(r.built, null);
  assert.deepEqual(f.uploads, []);
  assert.equal(f.files.get(`league-data/${HIST}`), before);
});

test("a failed past-season read leaves those files alone but still syncs", async () => {
  for (const file of ["tl/seasons.json.gz", "tl/stats-2027.json.gz"]) {
    const f = await synced();
    f.failRead.add(file);
    const r = await save(f, pull({ at: LATER }));
    assert.ok(r.built);
    assert.deepEqual(f.uploads, [HIST, DATA]);
    assert.match(r.logs, /Past seasons not updated this time/);
  }
});

for (const [name, first, next, reason] of [
  ["an empty roster", {}, { empty: 7 }, "1 of 32 team rosters are empty or missing"],
  ["a missing team", {}, { teams: 31 }, "31 teams, expected 32"],
  ["15% of rostered players gone from the pull", {}, { vanished: someRostered(48) }, "48 of the last sync's 320 rostered players are missing from it"],
] as const) {
  test(`${name} is refused: nothing is uploaded`, async () => {
    const f = await synced(first);
    const r = await save(f, pull({ at: LATER, ...next }));
    assert.equal(r.built, null);
    assert.equal(r.before, 0);
    assert.deepEqual(f.uploads, []);
    assert.ok(r.logs.includes(`EA's reply was incomplete (${reason}); nothing was replaced. The next sync tries again.`), r.logs);
  });
}

test("a first sync needs 32 teams; up to 10% of rostered players can be gone", async () => {
  const first = await save(fakeStorage(), pull({ teams: 31 }));
  assert.equal(first.built, null);
  assert.match(first.logs, /31 teams, expected 32/);
  const f = await synced();
  assert.ok((await save(f, pull({ at: LATER, vanished: someRostered(32) }))).built); // 10% exactly
  const over = await save(await synced(), pull({ at: LATER, vanished: someRostered(33) }));
  assert.equal(over.built, null);
});

test("a season-end wave of cuts and expired contracts doesn't stop a sync", async () => {
  const f = await synced();
  const r = await save(f, pull({ at: LATER, released: someRostered(64) })); // 20% of rostered players to free agency
  assert.ok(r.built, r.logs);
});

test("a free-agent purge never stops a sync", async () => {
  const f = await synced({ freeAgents: 500 });
  const r = await save(f, pull({ at: LATER, freeAgents: 0 }));
  assert.ok(r.built, r.logs);
});

test("a log that can't be saved leaves the league data alone", async () => {
  const f = await synced();
  f.failWrite.add(HIST);
  const r = await save(f, pull({ at: LATER, released: [100] }));
  assert.equal(r.built, null);
  assert.deepEqual(f.uploads, []);
  assert.match(r.logs, /Couldn't save the transaction log/);
});

test("a move found again after the data didn't save is listed once, under the sync that did", async () => {
  const f = await synced();
  f.failWrite.add(DATA);
  assert.equal((await save(f, pull({ at: LATER, released: [100] }))).built, null);
  assert.equal(f.read<LeagueHistory>(HIST).events.length, 1);
  f.failWrite.clear();
  assert.ok((await save(f, pull({ at: LATEST, released: [100, 200] }))).built);
  const events = f.read<LeagueHistory>(HIST).events;
  assert.deepEqual(events.map((e) => `${e.kind}:${e.p}`).sort(), ["released:100", "released:200"]);
  assert.ok(events.every((e) => e.at === LATEST));
});

test("a move from an earlier saved sync stays, even when the same one happens again", async () => {
  const f = await synced();
  assert.ok((await save(f, pull({ at: LATER, released: [100] }))).built);
  assert.ok((await save(f, pull({ at: LATEST }))).built); // signed back
  assert.ok((await save(f, pull({ at: "2027-01-04T00:00:00.000Z", released: [100] }))).built);
  assert.equal(f.read<LeagueHistory>(HIST).events.filter((e) => e.kind === "released").length, 2);
});

test("appendEvents skips an event that's already there", () => {
  const e = { id: "a:released:1", kind: "released", at: LATER, wk: { year: 2027, stage: 1, week: 3, title: "Week 3" }, p: 1, name: "P", pos: "WR", age: 25, ovr: 70, dev: 0 } as TxEvent;
  const h: LeagueHistory = { version: 1, trackedSince: LATER, events: [e] };
  assert.equal(appendEvents(h, [{ ...e }]).events.length, 1);
  assert.equal(appendEvents(h, [{ ...e, id: "b" }, { ...e, id: "b" }]).events.length, 2);
});

// ---------- EA ----------

const token = { accessToken: "a", refreshToken: "r", expiry: Date.now() + 3_600_000, console: "ps5" };
const session = { sessionKey: "k", blazeId: 1, requestId: 1 };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

test("a failed HTTP reply isn't ok just because it's JSON", async () => {
  const waits: number[] = [];
  const r = await withFetch(async () => json({ message: "nope" }, 500), () => exportCall(token, session, "X", {}, 3, { sleep: async (ms) => { waits.push(ms); } }));
  assert.deepEqual(r, { ok: false, error: "HTTP 500", attempts: 3 });
  assert.deepEqual(waits, [2000, 4000]); // no sleep after the last try
});

test("a dropped connection is retried", async () => {
  let calls = 0;
  const r = await withFetch(async () => {
    if (++calls === 1) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
    return json({ list: [] });
  }, () => exportCall(token, session, "X", {}, 3, { sleep: async () => {} }));
  assert.deepEqual(r, { ok: true, data: { list: [] }, attempts: 2 });
  const down = await withFetch(async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } }); },
    () => exportCall(token, session, "X", {}, 2, { sleep: async () => {} }));
  assert.deepEqual(down, { ok: false, error: "the connection failed (ECONNRESET)", attempts: 2 });
});

test("no wait runs past the deadline", async () => {
  const waits: number[] = [];
  const r = await withFetch(async () => json({ error: { errorname: "ERR_TIMEOUT" } }),
    () => exportCall(token, session, "X", {}, 8, { deadline: Date.now() + 5000, sleep: async (ms) => { waits.push(ms); } }));
  assert.equal(r.ok, false);
  assert.deepEqual(waits, [2000, 4000]);
});

const hub = { teamIdInfoList: [{ teamId: 1 }, { teamId: 2 }], availableWeekInfoList: [], careerHubInfo: { seasonInfo: { calendarYear: 2027, seasonWeekType: 1, seasonWeek: 3 } } };

test("the pull stops at the first call that fails for good", async () => {
  let calls = 0;
  const r = await withFetch(async () => (++calls < 3 ? json({}) : json({ error: { errorname: "ERR_NOPE" } })),
    () => fullPull(token, session, 1, hub, () => {}));
  assert.equal(calls, 3);
  assert.deepEqual(r.fails, ["roster 1: ERR_NOPE"]);
});

test("a league out of time calls EA no more", async () => {
  let calls = 0;
  const r = await withFetch(async () => { calls++; return json({}); }, () => fullPull(token, session, 1, hub, () => {}, 0));
  assert.equal(calls, 0);
  assert.deepEqual(r.fails, ["teams: this league's time was up"]);
});

test("the pull's own waits end with the league's time", async () => {
  const t0 = Date.now();
  const r = await withFetch(async () => json({ error: { errorname: "ERR_TIMEOUT" } }), () => fullPull(token, session, 1, hub, () => {}, 500));
  assert.deepEqual(r.fails, ["teams: ERR_TIMEOUT"]);
  assert.ok(Date.now() - t0 < 1500); // the first retry would wait 2 s
});

// ---------- crashes ----------

test("a throw is recorded as a failed sync, without the error's own words", async () => {
  const logs: string[] = [], error = console.error;
  console.error = () => {};
  try {
    const finished: string[] = [];
    const result = await recordingCrashes(async () => { throw new Error("SECRET from EA"); }, async () => { finished.push("failed"); return "failed"; }, (s) => logs.push(s));
    assert.equal(result, "failed");
    assert.deepEqual(finished, ["failed"]);
    assert.match(logs.join(), /The sync stopped on an error/);
    assert.doesNotMatch(logs.join(), /SECRET/);
  } finally { console.error = error; }
});

test("one league failing or crashing doesn't stop the others, and marks the run failed", async () => {
  const error = console.error;
  console.error = () => {};
  try {
    const leagues = [{ slug: "a" }, { slug: "b" }, { slug: "c" }];
    const run = await eachLeague(leagues, async (lg) => { if (lg.slug === "a") throw new Error("x"); return lg.slug === "b" ? "failed" : "synced"; });
    assert.equal(run.failed, true);
    assert.deepEqual(run.results, ["a: crashed (Error)", "b: failed", "c: synced"]);
    assert.equal((await eachLeague(leagues, async () => "unchanged")).failed, false);
    assert.equal((await eachLeague(leagues, async () => "failed")).failed, true);
  } finally { console.error = error; }
});

test("a failed sync is tried again even when the league hasn't moved", () => {
  const lg = { last_sync_key: "k", last_synced_at: LATER, last_sync_status: "synced" };
  const now = Date.parse(LATER) + 3_600_000;
  assert.equal(nothingNew(lg, "k", now), true);
  assert.equal(nothingNew({ ...lg, last_sync_status: "failed" }, "k", now), false);
  assert.equal(nothingNew(lg, "other", now), false);
  assert.equal(nothingNew(lg, "k", now + 24 * 3_600_000), false);
});

test("the worker is wired to those guards", () => {
  const worker = fs.readFileSync("worker/sync-all.ts", "utf8");
  assert.doesNotMatch(worker, /\.storage\.from\([^)]*\)\.download/);
  assert.match(worker, /return recordingCrashes<Outcome>\(\(\) => pullLeague\(lg, log, finish, clock\), \(\) => finish\("failed"\), log\)/);
  assert.match(worker, /if \(failed\) process\.exitCode = 1/);
  assert.match(worker, /buildLeague\(lg, files, log, [^\n]*saveRaw, MODE === "force"\)/);
  assert.match(worker, /const MODE: Mode = mode;/);
  assert.match(worker, /mode = runMode\(process\.env\.MODE, ONLY\)/);
  assert.equal(worker.match(/upload\(`\$\{lg\.slug\}\/raw\.json\.gz`/g)?.length, 1);
  assert.match(worker, /const saveRaw = async \(\) => \{[\s\S]{0,200}raw\.json\.gz/);
  assert.match(worker, /last_sync_status, settings"\)/);
  assert.doesNotMatch(worker, /await postToChannel\(/);
});

test("a sign-in EA refused or couldn't renew leaves the run green; a failure on our side doesn't", () => {
  assert.equal(signInOutcome([]), "no EA sign-in"); // no account linked
  assert.equal(signInOutcome([false, false]), "no EA sign-in");
  assert.equal(signInOutcome([false, true]), "failed");
  // EA's answers and the way to EA aren't ours
  assert.equal(ourFault(new EaError("Couldn't log in to the Madden servers.", "<html>", { status: 503 })), false);
  assert.equal(ourFault(new EaError("EA sign-in didn't work.", "{}", { status: 400, errorName: "invalid_grant" })), false);
  assert.equal(ourFault(new TypeError("fetch failed")), false);
  assert.equal(ourFault(new TypeError("terminated")), false);
  assert.equal(ourFault(Object.assign(new Error("x"), { name: "TimeoutError" })), false);
  // our keys, secret or code are
  assert.equal(ourFault(new Error("Unsupported state or unable to authenticate data")), true);
  assert.equal(ourFault(new EaError("EA sign-in didn't work.", "{}", { status: 400, errorName: "invalid_client" })), true);
  assert.equal(ourFault(new TypeError("Cannot read properties of undefined")), true);
});

test("a league that couldn't sign in doesn't fail the run", async () => {
  assert.equal((await eachLeague([{ slug: "a" }], async () => "no EA sign-in")).failed, false);
  const worker = fs.readFileSync("worker/sync-all.ts", "utf8").replace(/\r/g, "");
  // the league's own report and status are still a failed sync
  assert.match(worker, /connect EA again\."\);\n\s+await finish\("failed"\);\n\s+return "no EA sign-in";/);
  assert.match(worker, /if \(!used\) \{\n\s+await finish\("failed"\);\n\s+return signInOutcome\(ourFaults\.values\(\)\);/);
  assert.match(worker, /ourFaults\.set\(ids\[n\], e instanceof ConnectFail \? e\.ours : ourFault\(e\)\);/);
  assert.match(worker, /Couldn't read the EA connection: \$\{readError\.message\}`, true\)/);
});

test("no league is started once the run's time is up", async () => {
  assert.equal(RUN_BUDGET_MS, 90 * 60_000);
  let clock = 0;
  const ran: string[] = [], logged: string[] = [], log = console.log;
  console.log = (s: string) => { logged.push(s); };
  try {
    const run = await eachLeague([{ slug: "a" }, { slug: "b" }, { slug: "c" }], async (lg) => { ran.push(lg.slug); clock += 50 * 60_000; return "synced"; }, { now: () => clock });
    assert.deepEqual(ran, ["a", "b"]);
    assert.equal(run.failed, false);
    assert.match(run.results[2], /^c: skipped, .*syncs next run/);
    assert.match(logged.join(), /\[c\] Skipped/);
  } finally { console.log = log; }
});

test("the league that has waited longest goes first", async () => {
  const last: Record<string, string | null> = { a: LATEST, b: LATER, c: null, d: LATER };
  const order = await longestWaitingFirst(["a", "b", "c", "d"], async (s) => last[s]);
  assert.deepEqual(order, ["c", "b", "d", "a"]);
  assert.deepEqual(await longestWaitingFirst(["a", "b"], async () => { throw new Error("down"); }), ["a", "b"]);
  assert.match(fs.readFileSync("worker/sync-all.ts", "utf8"), /await eachLeague\(ordered, /);
});

// ---------- one league's 20 minutes ----------

test("a league's time covers sign-in and pull, and keeps some back for posts", () => {
  assert.equal(LEAGUE_BUDGET_MS, 20 * 60_000);
  let now = 1000;
  const clock = leagueClock(() => now);
  assert.equal(clock.left(), LEAGUE_BUDGET_MS);
  assert.equal(clock.pullLeft(), LEAGUE_BUDGET_MS - POSTS_RESERVE_MS);
  now += 16 * 60_000;
  assert.ok(clock.pullLeft() < 0);
  assert.equal(clock.left(), 4 * 60_000);
});

test("a sign-in that hangs is given up on", async () => {
  const keep = setInterval(() => {}, 1000);
  try {
    await assert.rejects(withinTime(20, () => new Promise(() => {})), { name: "TimeoutError" });
    assert.equal(await withinTime(1000, async () => 7), 7);
  } finally { clearInterval(keep); }
  const worker = fs.readFileSync("worker/sync-all.ts", "utf8");
  assert.match(worker, /used = await withinTime\(clock\.pullLeft\(\), \(\) => connect\(ids\[n\]\)\)/);
  assert.match(worker, /if \(clock\.pullLeft\(\) <= 0\) \{/);
  assert.match(worker, /retry\.length && clock\.pullLeft\(\) > LOGIN_RETRY_MS/);
  assert.match(worker, /fullPull\(tok, s, lg\.ea_league_id, hub, log, clock\.pullLeft\(\)\)/);
  // every channel post and every request to the site is inside the league's time
  assert.equal(worker.match(/boundedPost\(token,/g)?.length, 1);
  assert.match(worker, /Math\.min\(POST_TIMEOUT_MS, clock\.left\(\)\)/);
  assert.equal(worker.match(/signal: siteWait\(clock\) \}/g)?.length, 3);
  assert.match(worker, /timeLeft: clock\.left,/);
  assert.match(worker, /budgetMs: Math\.max\(0, Math\.min\(STEP_BUDGET_MS, clock\.left\(\)\)\)/);
});

test("nothing is posted once the league's time is up", async () => {
  let calls = 0;
  const err = await withFetch(async () => { calls++; return json({}); }, () => boundedPost("t", "c", { content: "hi" }, undefined, -5));
  assert.equal(calls, 0);
  assert.match(err || "", /time was up/);
});

// ---------- what a failed reply or renewal does ----------

test("a failed HTTP reply from the Madden servers is never data", async () => {
  const req = { commandName: "c", componentId: 1, commandId: 1, componentName: "n", requestPayload: {} };
  await withFetch(async () => json({ responseInfo: { value: { leagues: [] } } }, 502),
    () => assert.rejects(blaze(token, { ...session }, req), (e: EaError) => e.status === 502 && /HTTP 502/.test(e.message)));
});

test("a token renewal that drops or hits a server error is retried; EA's own no isn't", async () => {
  process.env.EA_CLIENT_SECRET ||= "test";
  const old = { ...token, expiry: 0 };
  const good = { access_token: "n", refresh_token: "r2", expires_in: 3600 };
  const sleep = async () => {};
  let calls = 0;
  const renewed = await withFetch(async () => {
    calls++;
    if (calls === 1) throw new TypeError("fetch failed");
    return calls === 2 ? json({}, 503) : json(good);
  }, () => refreshToken(old, false, { sleep }));
  assert.equal(renewed.accessToken, "n");
  assert.equal(calls, 3);
  calls = 0;
  await withFetch(async () => { calls++; return json({ error: "invalid_grant" }, 400); }, () => assert.rejects(refreshToken(old, false, { sleep }), EaError));
  assert.equal(calls, 1);
  calls = 0;
  await withFetch(async () => { calls++; throw new TypeError("fetch failed"); }, () => assert.rejects(refreshToken(old, false, { sleep }), /fetch failed/));
  assert.equal(calls, 4);
});

// ---------- what reaches the public log ----------

test("a save that goes wrong names the kind of error, never its words", async () => {
  const error = console.error, seen: unknown[] = [];
  console.error = (...a: unknown[]) => { seen.push(...a); };
  try {
    const f = fakeStorage();
    const broken: WorkerStorage = { from: () => ({ download: async () => { throw new Error("SECRET from somewhere"); }, upload: async () => ({ error: null }) }) };
    const r = await save({ ...f, storage: broken }, pull());
    assert.equal(r.built, null);
    assert.match(r.logs, /Couldn't build the league data:\*\* Error/);
    assert.doesNotMatch(r.logs + seen.join(), /SECRET/);
    // and after the save, in the past-season step
    const g = fakeStorage();
    const bucket = g.storage.from("league-data");
    const flaky: WorkerStorage = { from: () => ({ download: bucket.download, upload: async (path, body, o) => { if (path.includes("seasons")) throw new Error("SECRET"); return bucket.upload(path, body, o); } }) };
    const s = await save({ ...g, storage: flaky }, pull());
    assert.ok(s.built);
    assert.match(s.logs, /Past seasons update failed: Error/);
    assert.doesNotMatch(s.logs, /SECRET/);
  } finally { console.error = error; }
  for (const file of ["worker/save.ts", "worker/backlog.ts"]) assert.doesNotMatch(fs.readFileSync(file, "utf8"), /as Error\)\.message/);
});

test("the agent API check prints counts, not who runs the teams", () => {
  const out = countsOnly({ season: { year: 2027 }, teams: [{ user: "SomeUser" }, { user: "Other" }], notes: "SomeUser" });
  assert.equal(out, "3 fields (teams: 2)");
  assert.equal(countsOnly([{ user: "SomeUser" }]), "1 items");
  assert.equal(countsOnly("SomeUser"), "string");
  const smoke = fs.readFileSync("scripts/agent-api/smoke.ts", "utf8");
  assert.doesNotMatch(smoke, /\$\{(full \?|out\b|JSON\.stringify\(out\)\}|\(e as Error\)\.(message|stack))/);
  assert.doesNotMatch(fs.readFileSync(".github/workflows/agent-api-smoke.yml", "utf8"), /FULL/);
});

test("no workflow still waits for the artifact the sync no longer uploads", () => {
  for (const f of fs.readdirSync(".github/workflows")) {
    assert.doesNotMatch(fs.readFileSync(`.github/workflows/${f}`, "utf8"), /actions\/artifacts|download-artifact|upload-artifact/, f);
  }
});

// ---------- which pulls are whole, and forcing one ----------

test("more teams than last time is fine", async () => {
  const f = await synced();
  assert.ok((await save(f, pull({ at: LATER, teams: 33 }))).built);
});

test("a roster that was already empty may stay empty", async () => {
  const first = await save(fakeStorage(), pull({ perTeam: 0 })); // a fantasy draft not held yet
  assert.ok(first.built, first.logs);
  const f = await synced({ empty: 7 });
  const r = await save(f, pull({ at: LATER, empty: 7 }));
  assert.ok(r.built, r.logs);
  // a team that had players and now has none is still refused, renumbered team ids or not
  const g = await synced();
  const refused = await save(g, pull({ at: LATER, empty: 7, shift: 1000 }));
  assert.equal(refused.built, null);
  assert.match(refused.logs, /1 of 32 team rosters are empty or missing/);
});

test("a forced run saves a pull that looks incomplete, and says so", async () => {
  const f = await synced();
  const logs: string[] = [];
  const built = await buildAndSave("tl", pull({ at: LATER, teams: 31 }), { storage: f.storage, log: (s) => logs.push(s), force: true });
  assert.ok(built);
  assert.ok(f.uploads.includes(DATA));
  assert.match(logs.join("\n"), /Forced save:\*\* the completeness check was skipped for this run \(it would have refused: 31 teams, expected 32\)/);
  // a failed read still stops it
  f.failRead.add(DATA);
  assert.equal(await buildAndSave("tl", pull({ at: LATEST }), { storage: f.storage, log: () => {}, force: true }), null);
});

test("force is for one named league", () => {
  assert.equal(runMode("force", "tl"), "force");
  assert.throws(() => runMode("force", ""), /needs a league/);
  assert.equal(runMode("full", ""), "full");
  assert.equal(runMode("rebuild", ""), "rebuild");
  assert.equal(runMode(undefined, ""), "auto");
  assert.match(fs.readFileSync(".github/workflows/sync-leagues.yml", "utf8"), /force = full pull, saved even if it looks incomplete/);
});

// ---------- the saved history backlog ----------

const event = { id: "x:released:100", kind: "released", at: "2026-12-01T00:00:00.000Z", wk: { year: 2027, stage: 1, week: 1, title: "Week 1" }, p: 100, name: "Player N100", pos: "WR", age: 25, ovr: 70, dev: 0, from: 1, to: 0 } as TxEvent;

function backlog(o: { posted?: string; historyFor?: ["cuts"]; readFails?: boolean; updateFails?: boolean; claimedElsewhere?: boolean; postError?: string; timeLeft?: number } = {}) {
  const f = fakeStorage();
  f.files.set(`league-data/${HIST}`, gzJson({ version: 1, trackedSince: LATER, events: [event] }));
  if (o.readFails) f.failRead.add(HIST);
  const st = { categoryId: "cat", channels: { cuts: "c-cuts" }, historyPostedAt: o.posted, historyFor: o.historyFor };
  const lg: TxLeague = { slug: "tl", name: "Test", settings: { txChannels: structuredClone(st) } };
  // what the database holds: another run may have claimed it since this run read the league
  let row: Record<string, unknown> = { txChannels: o.claimedElsewhere ? { ...st, historyPostedAt: LATER, historyFor: undefined } : structuredClone(st) };
  const posts: { channel: string; claimed: boolean }[] = [];
  const logs: string[] = [];
  const deps: TxDeps = {
    storage: f.storage, appUrl: "https://app.example.test",
    timeLeft: () => o.timeLeft ?? Infinity,
    post: async (channel) => {
      const t = row.txChannels as { historyPostedAt?: string; historyFor?: string[] };
      posts.push({ channel, claimed: Boolean(t.historyPostedAt) && !t.historyFor?.length });
      return o.postError ?? null;
    },
    update: async (mutate) => {
      if (o.updateFails) return { ok: false, changed: false, settings: null, error: "down" };
      const next = mutate(structuredClone(row));
      if (next) row = next;
      return { ok: true, changed: Boolean(next), settings: row };
    },
  };
  const data = buildLeagueData(pull({ at: LATER }));
  return { run: () => postTransactionChannels(lg, null, data, (s) => logs.push(s), deps), posts, logs, row: () => row.txChannels as { historyPostedAt?: string; historyFor?: string[] } };
}

test("the saved history is claimed before it's posted", async () => {
  for (const o of [{}, { posted: LATER, historyFor: ["cuts"] as ["cuts"] }]) {
    const t = backlog(o);
    await t.run();
    assert.deepEqual(t.posts, [{ channel: "c-cuts", claimed: true }]);
    assert.match(t.logs.join("\n"), /saved history posted/);
  }
});

test("a claim another run holds, or one that can't be written, posts no history", async () => {
  for (const o of [{ claimedElsewhere: true }, { updateFails: true }]) {
    const t = backlog(o);
    await t.run();
    assert.deepEqual(t.posts, []);
  }
});

test("the saved history isn't claimed when the league's time is nearly up", async () => {
  const t = backlog({ timeLeft: 30_000 });
  await t.run();
  assert.deepEqual(t.posts, []);
  assert.equal(t.row().historyPostedAt, undefined);
  assert.match(t.logs.join("\n"), /waits for the next sync/);
});

test("an unreadable history isn't stamped as posted", async () => {
  const t = backlog({ readFails: true });
  await t.run();
  assert.deepEqual(t.posts, []);
  assert.equal(t.row().historyPostedAt, undefined);
  assert.match(t.logs.join("\n"), /waits for the next sync/);
});

test("a failed post leaves a note and isn't posted again", async () => {
  const t = backlog({ postError: "The bot can't post in that channel." });
  await t.run();
  assert.ok(t.row().historyPostedAt);
  assert.match(t.logs.join("\n"), /didn't all post in #cuts/);
  assert.doesNotMatch(t.logs.join("\n"), /saved history posted \(/);
  await t.run();
  assert.equal(t.posts.length, 1);
});

// ---------- waits ----------

test("a long Discord rate limit is given up on, not sat through", async () => {
  const t0 = Date.now();
  const err = await withFetch(async () => json({ retry_after: 2 }, 429), () => boundedPost("t", "c", { content: "hi" }, undefined, 100));
  assert.match(err || "", /didn't take the post/);
  assert.ok(Date.now() - t0 < 5000);
});

test("portrait checks stop at their time budget, and don't settle for the older picture", async () => {
  const data = { players: Array.from({ length: 40 }, (_, i) => ({ id: i, portrait: { id: i + 1 } })) } as unknown as LeagueData;
  const logs: string[] = [], urls: string[] = [];
  const keep = setInterval(() => {}, 1000); // AbortSignal.timeout alone doesn't hold the process open
  try {
    await withFetch((url, init) => {
      urls.push(url);
      return new Promise((_, reject) => init!.signal!.addEventListener("abort", () => reject(new Error("timeout"))));
    }, () => resolvePortraits(null, data, (s) => logs.push(s), 100));
  } finally { clearInterval(keep); }
  assert.equal(urls.length, 16);
  assert.ok(urls.every((u) => u.includes("madden-nfl-27")));
  assert.match(logs.join(), /24 are left for a later sync/);
});

// ---------- EA team-id renumbering ----------

test("renumbering: the saved transaction log is moved onto the new team ids, with no fake trades", async () => {
  const f = await synced();
  assert.ok((await save(f, pull({ at: LATER, released: [100] }))).built);
  const before = f.read<LeagueHistory>(HIST).events.filter((e) => e.p === 100);
  assert.equal(before[0]?.from, 1);
  const moved: Map<number, number>[] = [];
  const built = await buildAndSave("tl", pull({ at: LATEST, released: [100], shift: 1000 }), {
    storage: f.storage, log: () => {}, onRenumber: async (m) => { moved.push(m); return true; },
  });
  assert.ok(built);
  assert.equal(built.renum.get(1), 1001);
  assert.equal(moved.length, 1);
  const events = f.read<LeagueHistory>(HIST).events;
  assert.equal(events.find((e) => e.p === 100)?.from, 1001, "the old release now names the team's new id");
  assert.equal(events.filter((e) => e.kind === "trade").length, 0, "no player looks traded");
});

test("renumbering: when the settings can't be moved, nothing is replaced and the next sync tries again", async () => {
  const f = await synced();
  const refused = await buildAndSave("tl", pull({ at: LATER, shift: 1000 }), { storage: f.storage, log: () => {}, onRenumber: async () => false });
  assert.equal(refused, null);
  assert.deepEqual(f.uploads, []);
  let again = 0;
  const built = await buildAndSave("tl", pull({ at: LATER, shift: 1000 }), { storage: f.storage, log: () => {}, onRenumber: async () => { again++; return true; } });
  assert.ok(built);
  assert.equal(again, 1);
});

test("renumbering: said once the data is saved, not before a save that fails", async () => {
  const f = await synced();
  f.failWrite.add(DATA);
  const logs: string[] = [];
  const run = () => buildAndSave("tl", pull({ at: LATER, shift: 1000 }), { storage: f.storage, log: (s) => logs.push(s), onRenumber: async () => true });
  assert.equal(await run(), null);
  assert.doesNotMatch(logs.join("\n"), /were moved onto the new ids/);
  f.failWrite.delete(DATA);
  assert.ok(await run());
  assert.match(logs.join("\n"), /were moved onto the new ids/);
});

test("renumbering: no renumbering, no settings move", async () => {
  const f = await synced();
  let calls = 0;
  assert.ok(await buildAndSave("tl", pull({ at: LATER }), { storage: f.storage, log: () => {}, onRenumber: async () => { calls++; return true; } }));
  assert.equal(calls, 0);
});

// ---------- the sign-in's renewal partway through a pull ----------

test("a renewal EA refuses partway through the pull stops it as a sign-in problem, not a crash", async () => {
  const refused = new EaError("EA sign-in expired.", '{"error":"invalid_grant"}', { status: 400, errorName: "invalid_grant" });
  let calls = 0;
  const r = await withFetch(async () => { calls++; return json({}); },
    () => fullPull(token, session, 1, hub, () => {}, LEAGUE_BUDGET_MS, async () => { throw refused; }));
  assert.equal(calls, 2, "teams and standings, then no more");
  assert.equal(r.renewal, refused);
  assert.deepEqual(r.fails, ["the EA sign-in couldn't be renewed"]);
  // run.ts: EA's refusal or trouble keeps the run green; our own failure doesn't
  assert.equal(signInOutcome([ourFault(r.renewal)]), "no EA sign-in");
  const dropped = Object.assign(new Error("fetch failed"), { name: "TypeError" });
  assert.equal(signInOutcome([ourFault(dropped)]), "no EA sign-in");
  assert.equal(signInOutcome([ourFault(new EaError("bad secret", "{}", { status: 400, errorName: "invalid_client" }))]), "failed");
});

test("a renewal that works keeps the pull going with the new token", async () => {
  let renewed = 0;
  const r = await withFetch(async () => json({}),
    () => fullPull(token, session, 1, hub, () => {}, LEAGUE_BUDGET_MS, async (t) => { renewed++; return { ...t, accessToken: `a${renewed}` }; }));
  assert.equal(r.renewal, undefined);
  assert.ok(renewed >= 2);
  assert.equal(r.token.accessToken, `a${renewed}`);
});

test("a forced run whose save fails shows the failure, not the forced note", async () => {
  const f = await synced();
  f.failWrite.add(DATA);
  const logs: string[] = [];
  assert.equal(await buildAndSave("tl", pull({ at: LATER, teams: 31 }), { storage: f.storage, log: (s) => logs.push(s), force: true }), null);
  assert.match(logs.join("\n"), /Couldn't save the league data/);
  assert.doesNotMatch(logs.join("\n"), /Forced save/);
});

/** The log and console calls in `src` that print a caught error as it came, however many lines each runs over. Printing it
 *  through logError or stackFrames is fine, and so is ConnectFail's own message (built with logError). */
function rawErrorLogs(src: string): string[] {
  const file = ts.createSourceFile("w.ts", src, ts.ScriptTarget.Latest, true);
  const unwrap = (n: ts.Node): ts.Node => (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isNonNullExpression(n) ? unwrap(n.expression) : n);
  const prints = (n: ts.Node, errors: Set<string>): boolean => {
    if (ts.isIdentifier(n)) return errors.has(n.text);
    // a callback's own parameter of the same name isn't the error
    if (ts.isArrowFunction(n) || ts.isFunctionExpression(n)) return prints(n.body, new Set([...errors].filter((x) => !n.parameters.some((p) => p.name.getText() === x))));
    if (ts.isCallExpression(n) && /^(logError|stackFrames)$/.test(n.expression.getText())) return false;
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword) return false;
    if (ts.isConditionalExpression(n) && / instanceof ConnectFail$/.test(n.condition.getText())) return prints(n.whenFalse, errors);
    if (ts.isPropertyAccessExpression(n)) {
      const of = unwrap(n.expression);
      // e.name and e.code are words; the message, stack and EA's reply carry data
      if (ts.isIdentifier(of)) return errors.has(of.text) && /^(message|stack|detail|cause)$/.test(n.name.text);
      return prints(n.expression, errors);
    }
    if (ts.isPropertyAssignment(n)) return prints(n.initializer, errors);
    return Boolean(ts.forEachChild(n, (c) => prints(c, errors) || undefined));
  };
  const found: string[] = [];
  const walk = (n: ts.Node, errors: Set<string>) => {
    let inner = errors;
    if (ts.isCatchClause(n) && n.variableDeclaration) inner = new Set([...errors, n.variableDeclaration.name.getText()]);
    if ((ts.isArrowFunction(n) || ts.isFunctionExpression(n)) && n.parameters.length && ts.isCallExpression(n.parent) && /\.catch$/.test(n.parent.expression.getText())) {
      inner = new Set([...errors, n.parameters[0].name.getText()]);
    }
    if (ts.isCallExpression(n) && /^(log|console\.\w+|[\w.]+\.log)$/.test(n.expression.getText()) && n.arguments.some((a) => prints(a, inner))) found.push(n.getText());
    ts.forEachChild(n, (c) => walk(c, inner));
  };
  walk(file, new Set(["e", "err"]));
  return found;
}

test("the worker's public log never prints an error's own words", () => {
  for (const file of fs.readdirSync("worker").filter((f) => f.endsWith(".ts"))) {
    const src = fs.readFileSync(`worker/${file}`, "utf8");
    assert.doesNotMatch(src, /\(e(rr)? as Error\)\.message/, `worker/${file}: use logError (src/lib/ea/syncReport.ts)`);
    assert.deepEqual(rawErrorLogs(src), [], `worker/${file}: use logError (src/lib/ea/syncReport.ts)`);
  }
});

test("the public-log check sees an error printed as it came", () => {
  for (const bad of ["log(`x ${e}`)", "log(`x ${err}`)", "console.error(e)", 'console.log("x", e)', "console.log(e.message)", "console.error(String(e))",
    'log("x " + err)', "console.error({ cause: e })", "log(\n  `x`,\n  (err as Error).message,\n)", "deps.log(`a\n${\n  e\n}`)",
    "try {} catch (oops) { log(`${oops}`); }", "p.catch((x) => console.error(x))"]) assert.equal(rawErrorLogs(bad).length, 1, bad);
  for (const ok of ["log(`x ${logError(e)}`)", "console.error(stackFrames(e))", "console.log(e instanceof ConnectFail ? e.message : logError(e))",
    "log(`x ${up.error.message}`)", "log(`x ${e.name}`)", "log(`x ${problem}`)", "throw new Error(e)", 'log(`${list.filter((e) => !e.p).length} left`)']) assert.deepEqual(rawErrorLogs(ok), [], ok);
});
