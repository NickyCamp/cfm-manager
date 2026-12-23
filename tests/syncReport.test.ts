import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { EaError } from "../src/lib/ea/client";
import { connectFailLine, EA_FAILED, EA_NO_LEAGUE, logError, otherAccountLine, renewalFailLines, stackFrames } from "../src/lib/ea/syncReport";
import { SafeError } from "../src/lib/safeError";
import { clientSecret } from "../src/lib/ea/constants";
import { decryptJson, encryptJson } from "../src/lib/crypto";

const base = { leagueAccount: true, otherAccount: false, trying: false };

test("an expired sign-in says so without naming the account or quoting the error", () => {
  const again = "needs reconnecting. Connect EA again to keep syncing with it.";
  assert.equal(connectFailLine({ ...base, problem: "expired", detail: "someone@example.test" }), `- **The league's main EA account ${again}**`);
  const other = { ...base, problem: "expired" as const, leagueAccount: false, otherAccount: true };
  assert.equal(connectFailLine({ ...other, trying: true }), `- **A backup EA account ${again}** Trying another account.`);
  assert.equal(connectFailLine({ ...other, asked: true }), `- **The EA account of the member who asked ${again}**`);
});

test("a league that can't be opened after a good login isn't called a failed sign-in", () => {
  const detail = '{"error":{"errorcode":5,"errorname":"ERR_NOT_FOUND"}}';
  assert.equal(connectFailLine({ ...base, problem: "noleague", detail }), `- **Couldn't reach the league:** ${EA_NO_LEAGUE} (EA returned ERR_NOT_FOUND 5.)`);
  const worker = fs.readFileSync("worker/sync-all.ts", "utf8");
  assert.match(worker, /loggedIn = true;\s+const hub = await getHub/);
  assert.match(worker, /new ConnectFail\(loggedIn \? leagueProblem\(e\) : "refused"/);
});

test("a refused login keeps only EA's error name and code", () => {
  const detail = '{"error":{"errorcode":1073807360,"errorname":"ERR_SYSTEM"},"displayName":"SomeAccount","sessionKey":"secret"}';
  const line = connectFailLine({ ...base, problem: "refused", detail, otherAccount: true, trying: true });
  assert.equal(line, `- **Couldn't reach the league with that EA account:** ${EA_FAILED} (EA returned ERR_SYSTEM 1073807360.) Trying another account.`);
  assert.equal(connectFailLine({ ...base, problem: "refused" }), `- **Couldn't reach the league:** ${EA_FAILED}`);
});

test("a removed connection", () => {
  assert.equal(connectFailLine({ ...base, problem: "removed" }), "- **The EA account for this league was removed. Connect EA again.**");
  assert.equal(connectFailLine({ ...base, problem: "removed", leagueAccount: false }), "- **That EA account was removed.**");
});

test("syncing with another account doesn't say whose", () => {
  assert.equal(otherAccountLine(true), "- Synced with another EA account (the member who asked).");
  assert.equal(otherAccountLine(false), "- Synced with another EA account (backup).");
});

const REPLY = '{"error":{"errorcode":1073807360,"errorname":"ERR_SYSTEM"},"displayName":"TestAccount","sessionKey":"fake-token"}';
const clean = (s: string) => assert.doesNotMatch(s, /TestAccoun|fake-tok|sessionKey|displayName/);

test("the log gets our wording and EA's error name and code, never its reply", () => {
  const line = logError(new EaError("The Madden servers returned an error.", REPLY));
  assert.equal(line, "The Madden servers returned an error. (EA returned ERR_SYSTEM 1073807360.)");
  clean(line);
  const page = logError(new EaError("EA sign-in didn't work (HTTP 503).", "<html>TestAccount fake-token</html>"));
  assert.equal(page, "EA sign-in didn't work (HTTP 503). (EA returned a web page instead of a login reply.)");
});

test("any other error is logged by kind only: its message may quote what EA sent", () => {
  let parse: unknown;
  try { JSON.parse("TestAccount fake-token"); } catch (e) { parse = e; }
  assert.match((parse as Error).message, /TestAccoun/); // the parser does quote it
  assert.equal(logError(parse), "SyntaxError");
  assert.equal(logError(new TypeError("fetch failed", { cause: Object.assign(new Error("TestAccount"), { code: "ECONNRESET" }) })), "TypeError: fetch failed (ECONNRESET)");
  assert.equal(logError(new Error("TestAccount")), "Error");
  assert.equal(logError("TestAccount"), "unknown error");
  assert.equal(logError(undefined), "unknown error");
});

test("our own errors stay readable", () => {
  assert.equal(logError(new SafeError("Couldn't create the private bucket: no")), "Couldn't create the private bucket: no");
  assert.equal(logError(new SafeError("x".repeat(500))).length, 200);
  const before = { secret: process.env.EA_CLIENT_SECRET, key: process.env.EA_TOKEN_KEY };
  const thrown = (run: () => unknown) => { try { run(); } catch (e) { return logError(e); } return "nothing thrown"; };
  try {
    delete process.env.EA_CLIENT_SECRET;
    delete process.env.EA_TOKEN_KEY;
    assert.equal(thrown(clientSecret), "EA_CLIENT_SECRET is not set.");
    assert.equal(thrown(() => encryptJson({})), "EA_TOKEN_KEY is not set.");
    process.env.EA_TOKEN_KEY = "a".repeat(40);
    const blob = encryptJson({ a: 1 });
    process.env.EA_TOKEN_KEY = "b".repeat(40);
    assert.equal(thrown(() => decryptJson(blob)), "Error: Unsupported state or unable to authenticate data");
  } finally {
    for (const [name, value] of [["EA_CLIENT_SECRET", before.secret], ["EA_TOKEN_KEY", before.key]] as const) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
});

test("a crash's stack keeps where, not what", () => {
  for (const e of [new EaError("x", REPLY), new Error("TestAccount\n  at TestAccount"), new SyntaxError("fake-token")]) {
    const frames = stackFrames(e);
    assert.match(frames, /syncReport\.test/);
    clean(frames);
  }
});

test("the worker never prints an error or a reply as it came", () => {
  const worker = fs.readFileSync("worker/sync-all.ts", "utf8");
  assert.doesNotMatch(worker, /EA said/);
  assert.doesNotMatch(worker, /console\.\w+\([^\n]*\.detail/);
  assert.doesNotMatch(worker, /console\.\w+\(e\)/);
  assert.doesNotMatch(worker, /crashed \(\$\{\(e as Error\)/);
});

test("the worker doesn't read account names at all", () => {
  assert.ok(!fs.readFileSync("worker/sync-all.ts", "utf8").includes("persona_name"));
});

test("the one-off scrub writes the same wording", () => {
  const sql = fs.readFileSync("supabase/scripts/scrub_sync_report_ea_text.sql", "utf8");
  assert.ok(sql.includes("needs reconnecting. Connect EA again to keep syncing with it."));
  assert.ok(sql.includes(EA_FAILED));
});

test("a renewal EA refused partway through a pull says to reconnect, first", () => {
  const who = { leagueAccount: true, otherAccount: false };
  const refused = renewalFailLines(new EaError("EA sign-in expired.", '{"error":"invalid_grant"}', { status: 400, errorName: "invalid_grant" }), who);
  assert.equal(refused[0], connectFailLine({ ...who, problem: "expired", trying: false }));
  assert.match(refused[0], /Connect EA again/);
  assert.match(refused[1], /wasn't saved: EA sign-in expired\./);
  assert.doesNotMatch(refused[1], /\*\*/);
  const trouble = renewalFailLines(new Error("someone@example.test"), who);
  assert.equal(trouble.length, 1);
  assert.doesNotMatch(trouble[0], /reconnect|Connect EA|someone/);
});
