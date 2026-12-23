import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { connectFailLine, EA_EXPIRED, EA_FAILED, otherAccountLine } from "../src/lib/ea/syncReport";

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

test("the worker doesn't read account names at all", () => {
  assert.ok(!fs.readFileSync("worker/sync-all.ts", "utf8").includes("persona_name"));
});

test("the one-off scrub writes the same wording", () => {
  const sql = fs.readFileSync("supabase/scripts/scrub_sync_report_ea_text.sql", "utf8");
  assert.ok(sql.includes(EA_EXPIRED));
  assert.ok(sql.includes(EA_FAILED));
});
