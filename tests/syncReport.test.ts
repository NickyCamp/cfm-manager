import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { EaError } from "../src/lib/ea/client";
import { connectFailLine, EA_EXPIRED, EA_FAILED, logError, otherAccountLine, stackFrames } from "../src/lib/ea/syncReport";

const base = { leagueAccount: true, otherAccount: false, trying: false };

test("an expired sign-in says so without naming the account or quoting the error", () => {
  assert.equal(connectFailLine({ ...base, problem: "expired", detail: "someone@example.test" }), `- **${EA_EXPIRED}**`);
  assert.equal(connectFailLine({ ...base, problem: "expired", trying: true }), `- **${EA_EXPIRED}** Trying another account.`);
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
  assert.equal(logError(new TypeError("fetch failed", { cause: Object.assign(new Error("TestAccount"), { code: "ECONNRESET" }) })), "TypeError ECONNRESET");
  assert.equal(logError(new Error("TestAccount")), "Error");
  assert.equal(logError("TestAccount"), "unknown error");
  assert.equal(logError(undefined), "unknown error");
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
  assert.ok(sql.includes(EA_EXPIRED));
  assert.ok(sql.includes(EA_FAILED));
});
