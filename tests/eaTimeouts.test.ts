// EA sign-in and sync-dispatch requests give up after 15 s, and a refreshed EA token that couldn't be saved is logged.
// Stand-in fetch and database (tests/fixtures/discordWorld.ts); no network.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { fakeSupabase } from "./fixtures/discordWorld";
import { logged } from "./fakeLeagues";
import { standInSupabaseAdmin, standInSupabaseUser } from "../src/lib/supabase/server";
import { encryptJson } from "../src/lib/crypto";
import { refreshToken, signInWithCode } from "../src/lib/ea/client";
import { CONSOLES, REDIRECT_URL } from "../src/lib/ea/constants";
import { triggerSync } from "../src/lib/dispatch";
import { liveWeek } from "../src/lib/eaLive";
import { POST as add } from "../src/app/api/leagues/route";

process.env.EA_TOKEN_KEY = "a made-up passphrase for the tests only";
process.env.EA_CLIENT_SECRET = "fake-secret";

const [GROUP, CONSOLE] = Object.entries(CONSOLES).find(([, c]) => c.console === "ps5")!;
const json = (x: unknown) => new Response(JSON.stringify(x));

/** Records each request's signal and how long it allows. */
function fakeEa(t: TestContext) {
  const asked: { url: string; limit: number | undefined }[] = [];
  const limits = new WeakMap<AbortSignal, number>();
  const make = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", (ms: number) => { const s = make(ms); limits.set(s, ms); return s; });
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    asked.push({ url: url.split("?")[0], limit: init.signal ? limits.get(init.signal) : undefined });
    if (url.endsWith("/connect/token")) return json({ access_token: "at2", refresh_token: "rt2", expires_in: 3600 });
    if (url.includes("/connect/tokeninfo")) return json({ pid_id: 1 });
    if (url.includes("/entitlements/")) return json({ entitlements: { entitlement: [{ entitlementTag: "ONLINE_ACCESS", groupName: GROUP, pidUri: "/pids/1" }] } });
    if (url.includes("/personas")) return json({ personas: { persona: [{ personaId: 5, displayName: "Made Up", namespaceName: CONSOLE.ns }] } });
    if (url.includes("/connect/auth")) return new Response(null, { status: 302, headers: { location: `${REDIRECT_URL}?code=abc` } });
    if (url.endsWith("/authentication/login")) return json({ userLoginInfo: { sessionKey: "s", personaDetails: { personaId: 1 } } });
    if (url.includes("/mca/Process/")) return json({ responseInfo: { value: { leagues: [{ leagueId: 77 }] } } });
    return new Response("", { status: 404 });
  }) as typeof fetch;
  return asked;
}

test("every EA sign-in request has a 15 s limit", async (t) => {
  const asked = fakeEa(t);
  assert.equal((await signInWithCode("abc")).length, 1);
  await refreshToken({ accessToken: "a", refreshToken: "r", expiry: 0, console: "ps5" });
  assert.equal(asked.length, 7);
  for (const a of asked) assert.equal(a.limit, 15_000, a.url);
});

test("a sync dispatch that times out is false and logged, not a throw", async (t) => {
  const before = process.env.GITHUB_DISPATCH_TOKEN, real = globalThis.fetch;
  process.env.GITHUB_DISPATCH_TOKEN = "fake";
  t.after(() => { globalThis.fetch = real; if (before === undefined) delete process.env.GITHUB_DISPATCH_TOKEN; else process.env.GITHUB_DISPATCH_TOKEN = before; });
  let signal: AbortSignal | null | undefined;
  globalThis.fetch = (async (_u: unknown, init?: RequestInit) => { signal = init?.signal; throw new DOMException("The operation timed out.", "TimeoutError"); }) as typeof fetch;
  const r = await logged(() => triggerSync("lg"));
  assert.equal(r.result, false);
  assert.ok(signal instanceof AbortSignal);
  assert.match(r.log, /sync dispatch failed lg The operation timed out/);
});

/** An expired saved token whose refreshed copy can't be written. */
function unsavable(t: TestContext) {
  const db = fakeSupabase({
    leagues: [{ id: "L", slug: "tok", ea_league_id: 77, ea_connection_id: "conn", owner_id: "me", settings_rev: 1, settings: {} }],
    league_members: [],
    ea_connections: [{ id: "conn", user_id: "me", console: "ps5", token_ciphertext: encryptJson({ accessToken: "a", refreshToken: "r", expiry: 0, console: "ps5" }) }],
  });
  db.hooks.fail = (op) => (op.table === "ea_connections" && op.kind === "update" ? { message: "write failed" } : null);
  standInSupabaseAdmin(db.client);
  standInSupabaseUser({ auth: { getUser: async () => ({ data: { user: { id: "me" } } }) } });
  t.after(() => { standInSupabaseAdmin(null); standInSupabaseUser(null); });
}

test("adding a league: a refreshed token that couldn't be saved is logged", async (t) => {
  fakeEa(t);
  unsavable(t);
  const r = await logged(() => add(new Request("https://example.test/api/leagues", { method: "POST", body: JSON.stringify({ connectionId: "conn", eaLeagueId: 77, name: "A League", slug: "a-league" }) })));
  assert.equal(r.result.status, 200);
  assert.match(r.log, /refreshed EA token not saved conn write failed/);
});

test("the live week: a refreshed token that couldn't be saved is logged", async (t) => {
  fakeEa(t);
  unsavable(t);
  const before = { ...process.env };
  process.env = { ...before, SUPABASE_SERVICE_ROLE_KEY: "stand-in" };
  delete process.env.LOCAL_LEAGUE_DATA;
  t.after(() => { process.env = before; });
  const r = await logged(() => liveWeek("tok", { fresh: true }));
  assert.match(r.log, /refreshed EA token not saved tok write failed/);
});
