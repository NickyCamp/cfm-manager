// Discord account links: a list of accounts that can't be read is an error, not "not linked", and one Discord account
// is never left on two site accounts. Fakes only (tests/fixtures/discordWorld.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { discordWorld, type Row } from "./fixtures/discordWorld";
import { logged } from "./fakeLeagues";
import { standInSupabaseAdmin } from "../src/lib/supabase/server";
import { allUsers, linkDiscord, LINK_UNREAD, userForDiscord } from "../src/lib/tickets";
import { addFloater } from "../src/lib/floaters";
import { getLeagueData } from "../src/lib/league/load";
import { runCommand, type Interaction } from "../src/lib/discord/handlers";

(globalThis as { React?: unknown }).React = React;

type Acct = { id: string; email?: string; app_metadata: Row };
/** An accounts API with real paging, merging app_metadata as Supabase does. */
function accounts(users: Acct[]) {
  const o = { users, fail: null as null | "list" | "update" | "read", pages: 0, updates: [] as string[], made: [] as string[] };
  const boom = { message: "auth is down" };
  standInSupabaseAdmin({ auth: { admin: {
    listUsers: async ({ page, perPage }: { page: number; perPage: number }) => {
      o.pages++;
      return o.fail === "list" ? { data: { users: [] }, error: boom } : { data: { users: structuredClone(users.slice((page - 1) * perPage, page * perPage)) }, error: null };
    },
    getUserById: async (id: string) => (o.fail === "read" ? { data: { user: null }, error: boom } : { data: { user: users.find((u) => u.id === id) ?? null }, error: null }),
    updateUserById: async (id: string, p: { app_metadata: Row }) => {
      if (o.fail === "update") return { data: null, error: boom };
      o.updates.push(id);
      const u = users.find((x) => x.id === id)!;
      u.app_metadata = { ...u.app_metadata, ...p.app_metadata };
      return { data: { user: u }, error: null };
    },
    createUser: async (p: { email: string }) => { o.made.push(p.email); return { data: { user: null }, error: boom }; },
  } } });
  return o;
}
const many = (n: number): Acct[] => Array.from({ length: n }, (_, k) => ({ id: `u${k}`, app_metadata: {} }));

test("allUsers reads every page, past 4,000 accounts, and throws on an error", async () => {
  const o = accounts(many(4_450));
  assert.equal((await allUsers()).length, 4_450);
  assert.equal(o.pages, 23);
  o.fail = "list";
  await assert.rejects(allUsers(), /auth is down/);
});

test("userForDiscord: an unread list throws and isn't remembered as not linked", async () => {
  const o = accounts([{ id: "u1", app_metadata: { discord_id: "d-unread" } }]);
  o.fail = "list";
  await assert.rejects(userForDiscord("d-unread"), /auth is down/);
  o.fail = null;
  assert.equal(await userForDiscord("d-unread"), "u1");
});

test("linkDiscord: if the old link can't be removed, nothing is linked", async () => {
  const o = accounts([{ id: "old", app_metadata: { discord_id: "d-move" } }, { id: "new", app_metadata: {} }]);
  for (const fail of ["list", "update", "read"] as const) {
    o.fail = fail;
    await assert.rejects(linkDiscord("new", "d-move", "Someone"), /auth is down/, fail);
    assert.equal(o.users[1].app_metadata.discord_id, undefined, fail);
  }
  o.fail = null;
  await linkDiscord("new", "d-move", "Someone");
  assert.deepEqual(o.users.map((u) => u.app_metadata.discord_id), [null, "d-move"]);
});

test("floaters: an unread list makes no account and moves no link", async () => {
  const o = accounts([{ id: "theirs", app_metadata: { discord_id: "d-floater" } }]);
  o.fail = "list";
  await assert.rejects(addFloater({ leagueId: "L", leagueName: "L", discordId: "d-floater", name: "N", by: "a" }), /auth is down/);
  assert.deepEqual([o.made, o.updates], [[], []]);
});

test("bot commands: an unread list says it couldn't be checked, never \"run /connect\"", async () => {
  const w = discordWorld({ settings: { tickets: { mode: "prize" } } });
  await getLeagueData(w.slug);
  const listUsers = w.db.client.auth.admin.listUsers;
  w.db.client.auth.admin.listUsers = (async () => ({ data: { users: [] }, error: { message: "auth is down" } })) as never;
  const command = (name: string, options: { name: string; value: unknown }[] = []) =>
    ({ type: 2, application_id: "app", token: "t", guild_id: w.guild, data: { name, options }, member: { roles: [], user: { id: `nobody-${w.id}`, username: "someone" } } }) as unknown as Interaction;
  for (const [name, options] of [["bets", []], ["balance", []], ["tradeblock", [{ name: "action", value: "add" }, { name: "player", value: "101" }]]] as const) {
    const r = await logged(() => runCommand(command(name, [...options]), "https://example.test"));
    assert.equal(r.result.content, LINK_UNREAD, name);
    assert.match(r.log, /auth is down/, name);
  }
  w.db.client.auth.admin.listUsers = listUsers;
  assert.match((await runCommand(command("bets"), "https://example.test")).content!, /run \/connect/);
});
