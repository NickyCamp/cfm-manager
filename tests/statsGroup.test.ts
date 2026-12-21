import { test } from "node:test";
import assert from "node:assert/strict";
import { checkCardLink, statsImageUrl, statsLinkKey } from "../src/lib/discord/cardLink";
import { COMMANDS } from "../src/lib/discord/commands";
import { DISCORD_POS_GROUPS } from "../src/lib/discord/posGroups";
import { STAT_CATS, statLeaders } from "../src/lib/discord/stats";
import type { LeagueData } from "../src/lib/league/types";

const sacks = STAT_CATS.find((c) => c.key === "sacks")!;
const positions = (key: string) => DISCORD_POS_GROUPS.find((g) => g.key === key)!.positions;

// Team 3: two linemen and a linebacker; team 4: one lineman. Player 99 has stats but isn't in d.players.
const d = {
  players: [{ id: 1, pos: "DT" }, { id: 2, pos: "LEDG" }, { id: 3, pos: "MIKE" }, { id: 4, pos: "REDG" }],
  games: [{ id: 7, stage: 1, week: 1 }],
  lines: [
    { g: 7, p: 1, t: 3, sk: 2 }, { g: 7, p: 2, t: 3, sk: 1 }, { g: 7, p: 3, t: 3, sk: 5 },
    { g: 7, p: 4, t: 4, sk: 3 }, { g: 7, p: 99, t: 4, sk: 9 },
  ],
} as unknown as LeagueData;
const ids = (r: ReturnType<typeof statLeaders>) => r.rows.map((x) => x.player?.id);

test("statLeaders: a position group keeps only its positions, and total counts only them", () => {
  const all = statLeaders(d, sacks);
  assert.equal(all.total, 5);
  const dl = statLeaders(d, sacks, undefined, 10, positions("dl"));
  assert.deepEqual(ids(dl), [4, 1, 2]);
  assert.deepEqual(dl.rows.map((r) => r.rank), [1, 2, 3]); // ranked within the group
  assert.equal(dl.total, 3);
  const top = statLeaders(d, sacks, undefined, 1, positions("dl"));
  assert.equal(top.rows.length, 1);
  assert.equal(top.total, 3);
});

test("statLeaders: the team and position group combine", () => {
  const got = statLeaders(d, sacks, 3, 10, positions("dl"));
  assert.deepEqual(ids(got), [1, 2]);
  assert.equal(got.total, 2);
  assert.deepEqual(statLeaders(d, sacks, 4, 10, positions("lb")), { rows: [], total: 0 });
});

test("/stats links: unchanged without a group; with one, the group is in the URL and signed", () => {
  process.env.EA_TOKEN_KEY = "test-key";
  // the keys links were signed with before position groups
  assert.equal(statsLinkKey("sacks"), "ssacks-");
  assert.equal(statsLinkKey("sacks", 3), "ssacks-3");
  assert.equal(statsLinkKey("sacks", 3, true), "ssacks-3-T");

  const parts = (u: string) => new URL(u).searchParams;
  const plain = parts(statsImageUrl("https://example.test", "ncl", "sacks", 3, false, "v1"));
  assert.equal(plain.get("g"), null);
  assert.ok(checkCardLink("ncl", "ssacks-3", Number(plain.get("e")), plain.get("s")!));

  const dl = parts(statsImageUrl("https://example.test", "ncl", "sacks", 3, false, "v1", "dl"));
  assert.equal(dl.get("g"), "dl");
  const exp = Number(dl.get("e")), s = dl.get("s")!;
  assert.ok(checkCardLink("ncl", statsLinkKey("sacks", 3, false, "dl"), exp, s));
  assert.ok(!checkCardLink("ncl", statsLinkKey("sacks", 3), exp, s), "g removed");
  assert.ok(!checkCardLink("ncl", statsLinkKey("sacks", 3, false, "wr"), exp, s), "g swapped");
});

test("/stats and /league offer Players, Teams and every position group under by", () => {
  type Opt = { name: string; description: string; choices?: { value: string }[] };
  for (const name of ["stats", "league"]) {
    const cmd = COMMANDS.find((c) => c.name === name) as { options: Opt[] };
    const by = cmd.options.find((o) => o.name === "by")!;
    assert.deepEqual(by.choices!.map((c) => c.value), ["players", "teams", ...DISCORD_POS_GROUPS.map((g) => g.key)]);
    assert.ok(by.choices!.length <= 25);
    assert.ok(by.description.length <= 100);
  }
});
