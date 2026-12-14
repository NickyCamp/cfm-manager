// Tests for /rookie's position group filter.
import { test } from "node:test";
import assert from "node:assert/strict";
import { COMMANDS } from "../src/lib/discord/commands";
import { rookiesEmbed } from "../src/lib/discord/handlers";
import { DISCORD_POS_GROUPS } from "../src/lib/discord/posGroups";
import type { LeagueData, Player, Team } from "../src/lib/league/types";

const team = { id: 1, abbr: "CHI", city: "Chicago", name: "Bears", primary: "#0b162a" } as Team;
const player = (id: number, last: string, pos: string, ovr: number, teamId = 1, year = 2028) => ({
  id, first: "Test", last, pos, ovr, dev: 0, team: teamId, yearsPro: 2028 - year, ps: false, gone: false,
  draft: { round: 1, pick: id, year },
}) as Player;
const d = {
  teams: [team, { ...team, id: 2, abbr: "CLE", city: "Cleveland", name: "Browns" }],
  players: [
    player(1, "Passer", "QB", 80), player(2, "Corner", "CB", 78), player(3, "Safety", "FS", 76, 2),
    player(4, "Oldcorner", "CB", 90, 1, 2027),
    ...Array.from({ length: 12 }, (_, k) => player(10 + k, `Tackle${k}`, "LT", 85)),
  ],
} as unknown as LeagueData;
const url = (p = "") => `https://example.test${p}`;
const g = (key: string) => DISCORD_POS_GROUPS.find((x) => x.key === key);
const show = (t?: Team, year?: number, key = "") => rookiesEmbed(d, t, url, { text: "" }, year, g(key));

test("rookie: group option is offered and optional", () => {
  const cmd = COMMANDS.find((c) => c.name === "rookie") as { options?: { name: string; required?: boolean; choices?: unknown[] }[] };
  const o = cmd.options?.find((x) => x.name === "group");
  assert.equal(o?.required, false);
  assert.equal(o?.choices?.length, DISCORD_POS_GROUPS.length);
});

test("rookie: group filters before the top 10 is cut", () => {
  const e = show(undefined, undefined, "db");
  assert.match(e.title!, /Secondary/);
  assert.match(e.description!, /Corner.*\n.*Safety/);
  assert.doesNotMatch(e.description!, /Passer|Tackle|Oldcorner/);
});

test("rookie: group combines with team and year", () => {
  assert.doesNotMatch(show(team, undefined, "db").description!, /Safety/);
  const past = show(team, 2027, "cb").description!;
  assert.match(past, /Oldcorner/);
  assert.equal(past.split("\n").length, 1);
});

test("rookie: empty group says so; no group is unchanged", () => {
  assert.equal(show(undefined, undefined, "te").description, "No 2028 rookies at TE on any roster.");
  assert.equal(show().description!.split("\n").length, 10);
  assert.equal(show().title, "Top 2028 rookies in the league");
});
