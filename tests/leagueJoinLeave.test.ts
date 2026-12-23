// Adding, joining and leaving a league never report success on a failed read or write. Fakes only
// (tests/fixtures/discordWorld.ts); EA's servers are a stand-in fetch.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { fakeSupabase, type Op, type Row } from "./fixtures/discordWorld";
import { logged } from "./fakeLeagues";
import { standInSupabaseAdmin, standInSupabaseUser } from "../src/lib/supabase/server";
import { encryptJson } from "../src/lib/crypto";
import { POST as add } from "../src/app/api/leagues/route";
import { POST as leave } from "../src/app/api/leagues/[slug]/leave/route";

process.env.EA_TOKEN_KEY = "a made-up passphrase for the tests only";
afterEach(() => { standInSupabaseAdmin(null); standInSupabaseUser(null); });

function world(league: Row | null, members: Row[] = [], user = "me") {
  const db = fakeSupabase({
    leagues: league ? [{ id: "L", slug: "lg", ea_league_id: 77, settings_rev: 1, ...structuredClone(league) }] : [],
    league_members: members.map((m) => ({ league_id: "L", ...m })),
    ea_connections: [{ id: "conn", user_id: user, console: "ps5", token_ciphertext: encryptJson({ accessToken: "a", refreshToken: "r", expiry: Date.now() + 3_600_000, console: "ps5" }) }],
  });
  standInSupabaseAdmin(db.client);
  standInSupabaseUser({ auth: { getUser: async () => ({ data: { user: { id: user, app_metadata: { discord_id: "d-me" } } } }) } });
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/authentication/login")) return new Response(JSON.stringify({ userLoginInfo: { sessionKey: "s", personaDetails: { personaId: 1 } } }));
    if (url.includes("/mca/Process/")) return new Response(JSON.stringify({ responseInfo: { value: { leagues: [{ leagueId: 77 }] } } }));
    return new Response("", { status: 404 });
  }) as typeof fetch;
  const fail = (table: string, kind: Op["kind"]) => { db.hooks.fail = (op) => (op.table === table && op.kind === kind ? { message: `${kind} failed` } : null); };
  const rows = (t: string) => db.tables[t];
  return { db, fail, rows };
}

const addIt = () => add(new Request("https://example.test/api/leagues", { method: "POST", body: JSON.stringify({ connectionId: "conn", eaLeagueId: 77, name: "A League", slug: "a-league" }) }));
const leaveIt = () => leave(new Request("https://example.test/x", { method: "POST" }), { params: Promise.resolve({ slug: "lg" }) });
const orphaned = { owner_id: "gone", settings: { orphanedAt: "2027-01-01T00:00:00.000Z" } };

test("join: a failed read or write is an error, never joined", async () => {
  for (const [table, kind] of [["leagues", "select"], ["leagues", "update"], ["league_members", "upsert"]] as const) {
    const w = world(orphaned);
    w.fail(table, kind);
    const r = await logged(addIt);
    assert.equal(r.result.status, 500, `${table} ${kind}`);
    const body = await r.result.json();
    assert.equal(body.joined, undefined);
    assert.match(body.error, /Couldn't add you/);
    assert.equal(w.rows("leagues").length, 1, "no second copy of the league");
  }
});

test("join: an orphaned league is taken over and joined", async () => {
  const w = world(orphaned);
  const r = await addIt();
  assert.deepEqual(await r.json(), { slug: "lg", joined: true });
  assert.equal(w.rows("leagues")[0].owner_id, "me");
  assert.equal((w.rows("leagues")[0].settings as Row).orphanedAt, undefined);
  assert.deepEqual(w.rows("league_members").map((m) => [m.user_id, m.role]), [["me", "commissioner"]]);
});

const owned = { owner_id: "me", settings: { discordUsers: ["d-me", "d-them"] } };
const two = [{ user_id: "me", role: "commissioner" }, { user_id: "them", role: "member" }];

test("leave: any failed read or write is an error, keeps the member able to retry and starts no clock", async () => {
  const cases: [Row[], string, Op["kind"]][] = [
    [two, "leagues", "select"], [two, "league_members", "select"], [two, "league_members", "update"], [two, "leagues", "update"], [two, "league_members", "delete"],
    [[two[0]], "leagues", "update"], [[two[0]], "league_members", "delete"],
  ];
  for (const [members, table, kind] of cases) {
    const w = world(owned, members);
    w.fail(table, kind);
    const r = await logged(leaveIt);
    assert.equal(r.result.status, 500, `${table} ${kind}`);
    assert.equal((await r.result.json()).ok, undefined);
    assert.equal(w.rows("league_members").length, members.length, `${table} ${kind}: still a member`);
    assert.equal((w.rows("leagues")[0].settings as Row).orphanedAt, undefined, `${table} ${kind}: no clock`);
  }
});

test("leave: the next owner can't be read, so nothing changes (not an orphan)", async () => {
  const w = world(owned, two);
  let reads = 0;
  w.db.hooks.fail = (op) => (op.table === "league_members" && op.kind === "select" && ++reads === 2 ? { message: "read failed" } : null);
  const r = await logged(leaveIt);
  assert.equal(r.result.status, 500);
  assert.equal(w.rows("leagues")[0].owner_id, "me");
  assert.equal(w.rows("league_members").length, 2);
  assert.equal((w.rows("leagues")[0].settings as Row).orphanedAt, undefined);
});

test("leave: ownership passes on; the last one out starts the clock", async () => {
  let w = world(owned, two);
  assert.deepEqual(await (await leaveIt()).json(), { ok: true, orphaned: false });
  assert.equal(w.rows("leagues")[0].owner_id, "them");
  assert.deepEqual(w.rows("league_members").map((m) => [m.user_id, m.role]), [["them", "commissioner"]]);
  assert.deepEqual((w.rows("leagues")[0].settings as Row).discordUsers, ["d-them"]);
  w = world(owned, [two[0]]);
  assert.deepEqual(await (await leaveIt()).json(), { ok: true, orphaned: true });
  assert.equal(w.rows("league_members").length, 0);
  assert.ok((w.rows("leagues")[0].settings as Row).orphanedAt);
});

test("leave: someone who was never in the league changes nothing", async () => {
  const w = world({ owner_id: "x", settings: {} }, [], "stranger");
  assert.deepEqual(await (await leaveIt()).json(), { ok: true, orphaned: false });
  assert.deepEqual(w.rows("leagues")[0].settings, {});
});
