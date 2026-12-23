// A kickoff that can't be read isn't "no kickoff": nobody gets to set one again (which would reopen betting on a
// started game) and no bet button offers a price. Fakes only (tests/fixtures/discordWorld.ts).
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { discordWorld } from "./fixtures/discordWorld";
import { logged } from "./fakeLeagues";
import { getLeagueData } from "../src/lib/league/load";
import { marketBook } from "../src/lib/league/markets";
import { standInSupabaseUser } from "../src/lib/supabase/server";
import { closeTimes, closeTimesStrict, KICKOFF_UNREAD } from "../src/lib/marketStore";
import { runCommand, type Interaction } from "../src/lib/discord/handlers";
import { quoteReply, type ComponentInteraction } from "../src/lib/discord/marketButtons";
import { POST as close } from "../src/app/api/leagues/[slug]/markets/close/route";

(globalThis as { React?: unknown }).React = React; // the pictures are .tsx

type World = ReturnType<typeof discordWorld>;
const HOUR = 3_600_000;

/** Betting switched on (never so in local mode), with the league's data already cached. */
async function sharedWorld(t: TestContext): Promise<World> {
  const w = discordWorld();
  await getLeagueData(w.slug);
  w.db.users.push({ id: `user-${w.id}`, app_metadata: { discord_id: `discord-${w.id}` } });
  const before = { ...process.env };
  process.env = { ...before, NEXT_PUBLIC_SUPABASE_URL: "http://stand-in.invalid", NEXT_PUBLIC_SUPABASE_ANON_KEY: "stand-in", SUPABASE_SERVICE_ROLE_KEY: "stand-in" };
  delete process.env.LOCAL_LEAGUE_DATA;
  standInSupabaseUser({ from: w.db.client.from, auth: { getUser: async () => ({ data: { user: { id: `user-${w.id}` } } }) } });
  t.after(() => { process.env = before; standInSupabaseUser(null); });
  w.row().owner_id = `user-${w.id}`;
  // game 3 kicked off an hour ago
  w.db.tables.market_game_close = [{ id: 1, league_id: w.id, season: 2027, game_id: 3, close_at: new Date(Date.now() - HOUR).toISOString(), set_by_kind: "site", set_by_name: "someone", created_at: new Date().toISOString() }];
  return w;
}
const failCloses = (w: World) => { w.db.hooks.fail = (op) => (op.table === "market_game_close" && op.kind === "select" ? { message: "read failed" } : null); };
const command = (w: World, name: string, options: { name: string; value: unknown }[]) =>
  ({ type: 2, application_id: "app", token: "t", guild_id: w.guild, data: { name, options }, member: { roles: ["role-admin"], user: { id: `discord-${w.id}`, username: "admin" } } }) as unknown as Interaction;
const closeRequest = (slug: string, body: unknown) => close(new Request("https://example.test/x", { method: "POST", body: JSON.stringify(body) }), { params: Promise.resolve({ slug }) });

test("closeTimesStrict throws where closeTimes shows none", async (t) => {
  const w = await sharedWorld(t);
  assert.equal((await closeTimesStrict(w.id, 2027)).size, 1);
  failCloses(w);
  await assert.rejects(closeTimesStrict(w.id, 2027), /read failed/);
  const r = await logged(() => closeTimes(w.id, 2027));
  assert.equal(r.result.size, 0);
  assert.match(r.log, /close times/);
});

test("site kickoff setter: an unread kickoff refuses, and records nothing", async (t) => {
  const w = await sharedWorld(t);
  failCloses(w);
  for (const body of [{ gameId: 3, closeAt: new Date(Date.now() + HOUR).toISOString() }, { gameId: 3, remove: true }]) {
    const r = await logged(() => closeRequest(w.slug, body));
    assert.equal(r.result.status, 503);
    assert.deepEqual(await r.result.json(), { error: KICKOFF_UNREAD });
  }
  assert.equal(w.db.tables.market_game_close.length, 1);
});

test("/kickoff and /verifykickoff remove: an unread kickoff refuses, and records nothing", async (t) => {
  const w = await sharedWorld(t);
  failCloses(w);
  const tries: [string, { name: string; value: unknown }[]][] = [
    ["kickoff", [{ name: "team", value: "PIT" }, { name: "time", value: "in 45m" }]],
    ["kickoff", [{ name: "team", value: "PIT" }, { name: "remove", value: true }]],
    ["kickoff", []],
    ["verifykickoff", [{ name: "team", value: "PIT" }, { name: "remove", value: true }]],
  ];
  for (const [name, options] of tries) {
    const r = await logged(() => runCommand(command(w, name, options), "https://example.test"));
    assert.equal(r.result.content, KICKOFF_UNREAD, `${name} ${JSON.stringify(options)}`);
  }
  assert.equal(w.db.tables.market_game_close.length, 1);
});

test("bet button: an unread kickoff offers no price", async (t) => {
  const w = await sharedWorld(t);
  const d = (await getLeagueData(w.slug))!;
  const m = marketBook(d).markets.find((x) => x.key === "game-3")!;
  const tap = { guild_id: w.guild, member: { user: { id: `discord-${w.id}` }, roles: [] }, data: { custom_id: `mk|game-3|${m.outcomes[0].id}|yes` } } as unknown as ComponentInteraction;
  failCloses(w);
  const r = await logged(() => quoteReply(tap));
  assert.deepEqual(r.result, { content: KICKOFF_UNREAD });
  w.db.hooks.fail = undefined;
  assert.match((await quoteReply(tap)).content, /closed at kickoff/);
});
