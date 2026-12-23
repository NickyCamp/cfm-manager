import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { blaze, EaError, eaServerLog, refreshToken, type BlazeSession, type EaToken } from "../src/lib/ea/client";
import { connectFailLine, EA_FAILED, EA_NO_LEAGUE, EA_REFRESH_FAILED, leagueProblem, logError, ourFault, refreshRejected } from "../src/lib/ea/syncReport";
import { SafeError } from "../src/lib/safeError";

const token: EaToken = { accessToken: "fake-access", refreshToken: "fake-refresh", expiry: 0, console: "ps5" };
const session: BlazeSession = { sessionKey: "fake-session", blazeId: 1, requestId: 1 };
const request = { commandName: "c", componentId: 1, commandId: 1, componentName: "n", requestPayload: {} };

/** What `run` throws when EA answers with this. */
async function failure(status: number, body: string, run: () => Promise<unknown>): Promise<unknown> {
  const realFetch = globalThis.fetch, secret = process.env.EA_CLIENT_SECRET;
  process.env.EA_CLIENT_SECRET = "fake-secret";
  globalThis.fetch = (async () => new Response(body, { status })) as typeof fetch;
  try { await run(); } catch (e) { return e; } finally {
    globalThis.fetch = realFetch;
    if (secret === undefined) delete process.env.EA_CLIENT_SECRET; else process.env.EA_CLIENT_SECRET = secret;
  }
  assert.fail("nothing was thrown");
}
// no real waits between its retries (EA trouble is retried 4 times: 2 + 4 + 8 s otherwise)
const refresh = (status: number, body: string) => failure(status, body, () => refreshToken(token, false, { sleep: async () => {} }));
const openLeague = (status: number, body: string) => failure(status, body, () => blaze(token, session, request));
const line = (problem: "expired" | "refresh" | "noleague" | "refused") => connectFailLine({ problem, leagueAccount: true, otherAccount: false, trying: false });

test("EA turning the saved sign-in down is what marks it expired", async () => {
  assert.equal(refreshRejected(await refresh(400, '{"error":"invalid_grant"}')), true);
  assert.equal(refreshRejected(await refresh(401, '{"error_description":"token expired"}')), true);
});

test("our config, a busy or broken EA and the network don't", async () => {
  for (const [status, body] of [[500, "<html>error</html>"], [503, '{"error":"temporarily_unavailable"}'], [429, '{"error":"slow_down"}'],
    [401, '{"error":"invalid_client"}'], [403, "<html>Access Denied</html>"], [200, "{}"]] as const) {
    assert.equal(refreshRejected(await refresh(status, body)), false, `${status} ${body}`);
  }
  assert.equal(refreshRejected(new SafeError("EA_CLIENT_SECRET is not set.")), false);
  assert.equal(refreshRejected(new TypeError("fetch failed")), false);
  assert.equal(refreshRejected(new Error("Unsupported state or unable to authenticate data")), false);
  assert.equal(line("refresh"), `- **${EA_REFRESH_FAILED}**`);
  assert.doesNotMatch(line("refresh"), /needs reconnecting|Connect EA/);
});

test("a refusal that isn't the sign-in server's own answer doesn't expire the sign-in", async () => {
  for (const [status, body] of [[403, "Access Denied"], [401, ""], [400, "Bad Request"]] as const) {
    assert.equal(refreshRejected(await refresh(status, body)), false, `${status} ${body}`);
  }
  assert.equal(refreshRejected(await refresh(400, "error=invalid_grant")), true);
});

test("the public log says which sign-in error EA named, without its reply", async () => {
  for (const code of ["invalid_grant", "invalid_request"]) {
    const e = await refresh(400, JSON.stringify({ error: code, error_description: "TestAccount fake-refresh" }));
    assert.equal(logError(e), `EA sign-in didn't work (HTTP 400). The code may have expired or already been used. (EA returned ${code}.)`);
  }
  // anything but a code word stays out
  const odd = await refresh(400, '{"error":"TestAccount was refused"}');
  assert.doesNotMatch(logError(odd), /TestAccount/);
});

test("the site's own log gets our message and the status with EA's reply", async () => {
  const e = await openLeague(503, "<html>down</html>");
  assert.deepEqual(eaServerLog(e), ["The Madden servers sent an unreadable reply (HTTP 503).", "HTTP 503", "<html>down</html>"]);
  const other = new TypeError("fetch failed");
  assert.deepEqual(eaServerLog(other), [other]);
  assert.match(fs.readFileSync("src/app/api/leagues/route.ts", "utf8"), /"add league: EA check failed", \.\.\.eaServerLog\(e\)/);
});

test("after a good login, only an error EA names about the account blames the account", async () => {
  const named = (name: string, code: number, status = 200) => openLeague(status, JSON.stringify({ error: { errorname: name, errorcode: code } }));
  assert.equal(leagueProblem(await named("ERR_NOT_FOUND", 5)), "noleague");
  assert.equal(leagueProblem(await named("ERR_AUTHORIZATION_REQUIRED", 9)), "noleague");
  for (const e of [await named("ERR_SYSTEM", 1), await named("ERR_TIMEOUT", 2), await named("ERR_X", 1073807360), await named("ERR_NOT_FOUND", 5, 503),
    await openLeague(200, '{"error":{"errorcode":1073807360}}'), await openLeague(503, "<html>TestAccount</html>"), new TypeError("fetch failed")]) {
    assert.equal(leagueProblem(e), "refused", logError(e));
  }
  assert.equal(line("refused"), `- **Couldn't reach the league:** ${EA_FAILED}`);
  assert.equal(line("noleague"), `- **Couldn't reach the league:** ${EA_NO_LEAGUE}`);
});

test("an unreadable reply gives its status and none of its body", async () => {
  const e = await openLeague(502, "<html>TestAccount fake-session</html>");
  assert.ok(e instanceof EaError);
  assert.equal(logError(e), "The Madden servers sent an unreadable reply (HTTP 502). (EA returned a web page instead of a login reply.)");
  const cut = await openLeague(200, '{"displayName":"TestAccount"');
  assert.equal(logError(cut), "The Madden servers sent an unreadable reply (HTTP 200). (EA returned an unrecognized reply.)");
});

test("an account that isn't the league's is told apart by team, when the team is known", () => {
  const other = { problem: "expired" as const, leagueAccount: false, otherAccount: true, trying: false };
  assert.equal(connectFailLine({ ...other, team: "NO" }), "- **A backup EA account (the NO manager's) needs reconnecting. Connect EA again to keep syncing with it.**");
  assert.equal(connectFailLine({ ...other, problem: "noleague", team: "ATL", asked: true }), `- **Couldn't reach the league with that EA account (the ATL manager's):** ${EA_NO_LEAGUE}`);
  for (const team of [null, "", "Test Account"]) assert.doesNotMatch(connectFailLine({ ...other, team }), /manager/);
  assert.doesNotMatch(connectFailLine({ ...other, leagueAccount: true, team: "NO" }), /manager/);
});

test("the worker marks a sign-in expired only through that check", () => {
  const worker = fs.readFileSync("worker/sync-all.ts", "utf8");
  // at sign-in, and when the renewal fails partway through the pull: both only after that check
  assert.equal(worker.match(/status: "expired"/g)?.length, 2);
  assert.match(worker, /if \(!refreshRejected\(e\)\) return new ConnectFail\("refresh"[^\n]*\n\s+await db\.from\("ea_connections"\)\.update\(\{ status: "expired" \}\)/);
  assert.match(worker, /if \(refreshRejected\(renewal\)\) await db\.from\("ea_connections"\)\.update\(\{ status: "expired" \}\)/);
  assert.match(worker, /if \(readError\) throw new ConnectFail\("refresh"/);
});

test("an odd 200 reply from the Madden servers is EA's error, not ours", async () => {
  for (const body of ["{}", "null", '{"responseInfo":null}', "[]"]) {
    const e = await openLeague(200, body);
    assert.ok(e instanceof EaError, body);
    assert.match((e as EaError).message, /unreadable reply \(HTTP 200\)/);
    assert.equal(ourFault(e), false, body);
  }
});
