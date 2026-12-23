// The front of someone's email address is never shown as their name. Fakes only (tests/fixtures/discordWorld.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { discordWorld } from "./fixtures/discordWorld";
import { logged } from "./fakeLeagues";
import { forgetNameChecks, memberNames, shownName } from "../src/lib/marketStore";

function world() {
  forgetNameChecks();
  const w = discordWorld({ tables: {
    ea_connections: [{ user_id: "ea", persona_name: "Made Up Tag" }],
    profiles: [
      { id: "ea", display_name: "jdoe" }, { id: "new", display_name: "J.Doe99" }, { id: "named", display_name: "Chosen Name" }, { id: "gone", display_name: "who" },
    ],
  } });
  w.db.users.push({ id: "ea", email: "jdoe@example.test" }, { id: "new", email: "j.doe99@example.test" }, { id: "named", email: "other@example.test" });
  return w;
}

test("memberNames: EA name, else a profile name that isn't the email's front", async () => {
  world();
  const names = await memberNames(["ea", "new", "named", "gone"]);
  assert.deepEqual([...names].sort(), [["ea", "Made Up Tag"], ["named", "Chosen Name"]]);
});

test("memberNames: an email that can't be read leaves the profile name out; strict throws", async () => {
  const w = world();
  w.db.hooks.user = () => ({ data: { user: null }, error: { message: "auth is down" } });
  const r = await logged(() => memberNames(["named"]));
  assert.equal(r.result.size, 0);
  assert.match(r.log, /member names auth is down/);
  await assert.rejects(memberNames(["named"], undefined, true), /Couldn't read members' names: auth is down/);
});

test("shownName: never the email's front", async () => {
  world();
  assert.equal(await shownName({ id: "new", email: "j.doe99@example.test" }), "Member");
  assert.equal(await shownName({ id: "new", email: "j.doe99@example.test", user_metadata: { name: "j.doe99" } }), "Member");
  assert.equal(await shownName({ id: "ea", email: "jdoe@example.test" }), "Made Up Tag");
  assert.equal(await shownName({ id: "new", email: "j.doe99@example.test", user_metadata: { full_name: "Real Name" } }), "Real Name");
});

test("memberNames: keeps the auth answer, so a page load doesn't call auth once per member", async () => {
  const w = world();
  let calls = 0;
  w.db.hooks.user = (id: string) => { calls++; return { data: { user: w.db.users.find((u) => u.id === id) ?? null }, error: null }; };
  await memberNames(["new", "named"]);
  const first = calls;
  assert.ok(first >= 2);
  const again = await memberNames(["new", "named"]);
  assert.equal(calls, first);
  assert.deepEqual([...again], [["named", "Chosen Name"]]);
});

test("memberNames: a failed auth answer isn't kept", async () => {
  const w = world();
  w.db.hooks.user = () => ({ data: { user: null }, error: { message: "auth is down" } });
  await logged(() => memberNames(["named"]));
  w.db.hooks.user = undefined;
  assert.deepEqual([...(await memberNames(["named"]))], [["named", "Chosen Name"]]);
});
