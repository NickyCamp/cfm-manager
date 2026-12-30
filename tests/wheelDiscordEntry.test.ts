// The wheel commands as Discord reaches them: runCommand and autocomplete, in the league's own server and not. A made-up league and server
// (tests/fixtures/discordWorld.ts); no network, no database.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { discordWorld, type Row } from "./fixtures/discordWorld";
import { autocomplete, runCommand, type Interaction } from "../src/lib/discord/handlers";
import { isWheelCommand } from "../src/lib/discord/wheelCommands";
import { COMMANDS } from "../src/lib/discord/commands";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const WHEEL = uuid(5), OPTION = uuid(101), ITEM = uuid(201);
const MEMBER = "100000000000000001", ADMIN = "100000000000000009";
const NAMES = ["wheelassign", "wheeldouble", "wheelbust"];

function wheelWorld() {
  const w = discordWorld();
  Object.assign(w.db.tables, {
    redemption_events: [{
      league_id: w.id, id: WHEEL, title: "Spin night", kind: "wheel", use_by_week: 9, use_by_season: 2027, use_by: null, published_at: "2026-12-28T00:00:00.000Z",
      opens_at: "2026-12-28T00:00:00.000Z", closes_at: "2026-12-28T00:00:00.000Z",
      redemption_options: [{ id: OPTION, position: 0, label: "Jackpot", roll_min: 1, roll_max: 10, redemption_option_items: [{ id: ITEM, position: 0, grant_key: "ota_xl", label: "OTA-XL", qty: 1, special: null }] }],
    }],
    redemptions: [], redemption_uses: [], store_uses: [],
  });
  return w;
}
const reward = (w: ReturnType<typeof wheelWorld>): Row => ({ league_id: w.id, id: uuid(301), event_id: WHEEL, discord_user_id: MEMBER, option_id: OPTION, status: "active", redeemed_at: "2026-12-28T01:00:00.000Z", flip: null });

const command = (w: ReturnType<typeof wheelWorld>, name: string, options: { name: string; value: string; focused?: boolean }[]) => ({
  type: 2, id: "1", application_id: "2", token: "t", guild_id: w.guild, member: { user: { id: ADMIN, username: "admin" }, roles: ["role-admin"], permissions: "8" },
  data: { name, options: options.map((o) => ({ type: 3, ...o })) },
}) as unknown as Interaction;
/** The same command where the league didn't come from this server (a league picked or saved by the person). */
const elsewhere = (w: ReturnType<typeof wheelWorld>, i: Interaction): Interaction => ({ ...i, forced: w.lg() as Interaction["forced"] });

test("each wheel command is registered, and answered privately", () => {
  assert.deepEqual(COMMANDS.map((c) => c.name).filter(isWheelCommand), NAMES);
  const route = readFileSync("src/app/api/discord/interactions/route.ts", "utf8");
  const quiet = JSON.parse(/const quiet = (\[[^\]]*\])/.exec(route)![1]) as string[];
  for (const name of NAMES) assert.ok(quiet.includes(name), name);
});

test("runCommand: each wheel command works in the league's own server and is refused anywhere else", async () => {
  for (const name of NAMES) {
    const w = wheelWorld();
    if (name !== "wheelassign") w.db.tables.redemptions.push(reward(w));
    const i = command(w, name, [{ name: "user", value: MEMBER }, ...(name === "wheelassign" ? [{ name: "reward", value: OPTION }] : [])]);
    const before = structuredClone(w.db.tables.redemptions);
    assert.equal((await runCommand(elsewhere(w, i), "https://example.test")).content, "Run this in the league's own Discord server (linked with `/link`).");
    assert.deepEqual(w.db.tables.redemptions, before, `${name} elsewhere wrote nothing`);
    const said = await runCommand(i, "https://example.test");
    assert.match(said.content!, name === "wheelassign" ? /Gave <@100000000000000001> \*\*Jackpot\*\*/ : name === "wheeldouble" ? /Doubled .*2 × OTA-XL/ : /Wiped .*\*\*Jackpot\*\*/);
    assert.equal(said.flags, 64, "private");
    assert.equal(w.db.tables.redemptions.length, 1);
  }
});

test("autocomplete: each wheel command's boxes list posted wheels and rewards in the league's own server only", async () => {
  const w = wheelWorld();
  for (const name of NAMES) {
    const box = command(w, name, [{ name: "wheel", value: "", focused: true }]);
    assert.deepEqual((await autocomplete(box)).map((c) => c.value), [WHEEL], name);
    assert.deepEqual(await autocomplete(elsewhere(w, box)), [], `${name} elsewhere`);
  }
  const box = command(w, "wheelassign", [{ name: "reward", value: "", focused: true }]);
  assert.deepEqual(await autocomplete(box), [{ name: "1-10: Jackpot", value: OPTION }]);
  assert.deepEqual(await autocomplete(elsewhere(w, box)), []);
});
