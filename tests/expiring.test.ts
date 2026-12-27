// /expiring with no team (and /league more:Expiring contracts): the league-wide top 25 as a picture, and the filter
// and ask it shares with one team's list. Made-up players only.
import { test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { discordWorld, smallLeague } from "./fixtures/discordWorld";
import { _preview, runCommand, type Interaction } from "../src/lib/discord/handlers";
import { expiringPlayers, expiringView, LEAGUE_EXPIRING } from "../src/lib/discord/expiringView";
import { messageFiles, type Message } from "../src/lib/discord/api";
import { money } from "../src/lib/league/format";
import { GET } from "../src/app/api/discord/expiring/route";
import type { LeagueData, Player } from "../src/lib/league/types";

// The picture files are .tsx: tsx compiles them with the classic JSX runtime, which needs React in scope.
(globalThis as { React?: unknown }).React = React;

const BASE = "https://example.test";

function player(id: number, o: Partial<Player> & { yl?: number; cap?: number } = {}): Player {
  const { yl = 1, cap = 3_000_000, ...rest } = o;
  return {
    id, team: 1, first: "Made", last: `Up${id}`, pos: "WR", age: 25, ovr: 80, dev: 0, jersey: 10, yearsPro: 3, college: "State",
    height: 72, weight: 200, draft: { round: 1, pick: 1, year: 2024 }, ps: false, ir: false, injury: 0, abilities: [],
    contract: { length: 4, yearsLeft: yl, salary: 3_000_000, bonus: 2_000_000, capHit: cap, releaseSavings: 2_000_000, releasePenalty: 1_500_000 },
    ...rest,
  } as Player;
}
const league = (players: Player[]): LeagueData => ({ ...smallLeague(), players });
const many = (n: number) => league(Array.from({ length: n }, (_, k) => player(k + 1, { team: (k % 4) + 1, ovr: 99 - k })));
const ids = (xs: Player[]) => xs.map((p) => p.id);

test("expiring: who counts (0 or 1 year left, on a team, not practice squad or gone)", () => {
  const d = league([
    player(1, { yl: 1 }), player(2, { yl: 0 }), player(3, { yl: 2 }), player(4, { gone: true }), player(5, { ps: true }),
    player(6, { team: 0 }), player(7, { team: 99 }), player(8, { team: 2 }), player(9, { ir: true }),
  ]);
  assert.deepEqual(ids(expiringPlayers(d)).sort(), [1, 2, 8, 9]);
  assert.deepEqual(ids(expiringPlayers(d, 1)).sort(), [1, 2, 9], "one team's list uses the same rule");
});

test("expiring: ranked by OVR, a tie by this season's cap hit", () => {
  const d = league([player(1, { ovr: 80, cap: 1_000_000 }), player(2, { ovr: 90, cap: 1_000_000, team: 2 }), player(3, { ovr: 80, cap: 9_000_000, team: 3 }), player(4, { ovr: 70 })]);
  assert.deepEqual(ids(expiringPlayers(d)), [2, 3, 1, 4]);
});

test("expiring: the league list stops at 25, and fewer than 25 lists them all", () => {
  const full = expiringView(many(30));
  assert.equal(LEAGUE_EXPIRING, 25);
  assert.equal(full.total, 30);
  assert.deepEqual(ids(full.rows.map((r) => r.p)), Array.from({ length: 25 }, (_, k) => k + 1));
  const few = expiringView(many(3));
  assert.equal(few.total, 3);
  assert.equal(few.rows.length, 3);
});

test("expiring: the league list's ask is the one the team list shows; a player who can't be priced has none", () => {
  const d = league([player(1, { ovr: 90, yl: 0 }), player(2, { ovr: 85, yl: 1 }), player(3, { pos: "" })]);
  const v = expiringView(d);
  const team = _preview.expiringEmbed(d, d.teams[0], (p = "") => `${BASE}${p}`, { text: "f" }).description!;
  for (const r of v.rows.slice(0, 2)) assert.ok(team.includes(`Ask: **${money(r.ask!.apy)}/yr**`), `${r.p.id}: ${money(r.ask!.apy)}`);
  assert.equal(v.rows.find((r) => r.p.id === 3)!.ask, null);
});

// ---------------------------------------------------------------- the commands

/** A linked server with this league; web addresses stay fake, the picture library's own file: reads stay real. */
function world(data: LeagueData) {
  const real = globalThis.fetch;
  const w = discordWorld({ data });
  const fake = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
    (String(input instanceof Request ? input.url : input).startsWith("http") ? fake(input, init) : real(input, init))) as typeof fetch;
  return w;
}
type Opts = Record<string, string>;
const interaction = (guild: string, name: string, options: Opts): Interaction => ({
  type: 2, id: "1", application_id: "app", token: "tok", guild_id: guild, member: { user: { id: "u1", username: "u" }, permissions: "0", roles: [] },
  data: { name, options: Object.entries(options).map(([k, value]) => ({ name: k, value, type: 3 })) },
} as Interaction);
const noTeam = (w: ReturnType<typeof world>): [string, Interaction][] => [
  ["/expiring", interaction(w.guild, "expiring", {})],
  ["/league more:Expiring contracts", interaction(w.guild, "league", { league: w.slug, more: "expiring" })],
];
const isPng = (m: Message) => messageFiles(m)[0]?.data.subarray(1, 4).toString("latin1") === "PNG";

test("/expiring and /league more:Expiring with no team: the top 25 picture, attached", async () => {
  const w = world(many(30));
  for (const [what, i] of noTeam(w)) {
    const m = await runCommand(i, BASE);
    assert.equal(messageFiles(m).length, 1, what);
    assert.equal(messageFiles(m)[0].filename, "expiring.png", what);
    assert.ok(isPng(m), what);
    assert.equal(m.embeds![0].image!.url, "attachment://expiring.png", what);
    assert.match(m.embeds![0].description!, /^Top 25 of 30 players/, what);
    assert.equal(m.embeds![0].url, `${BASE}/l/${w.slug}/players?exp=1`, what);
    // Discord refusing the upload: the same list in words, with the signed link
    const fb = m.fileFallback!();
    assert.equal(messageFiles(fb).length, 0, what);
    assert.match(fb.embeds![0].image!.url, /\/api\/discord\/expiring\?l=.+&e=\d+&s=.+&v=/, what);
    assert.match(fb.embeds![0].description!, /\n25\. WR Made Up25 \*\*75\*\*.+ask \$/, what);
    assert.ok(!fb.embeds![0].description!.includes("Up26"), what);
  }
});

test("/expiring with a team, and /league with the team box: that team's text list, no picture", async () => {
  const w = world(many(30));
  for (const i of [interaction(w.guild, "expiring", { team: "CAR" }), interaction(w.guild, "league", { league: w.slug, more: "expiring", team: "CAR" })]) {
    const m = await runCommand(i, BASE);
    assert.equal(messageFiles(m).length, 0);
    assert.equal(m.embeds![0].title, "Carolina Panthers: expiring contracts");
    assert.equal(m.embeds![0].image, undefined);
  }
});

test("/expiring with nobody expiring: a text reply, no picture", async () => {
  const w = world(league([player(1, { yl: 3 })]));
  for (const [what, i] of noTeam(w)) {
    const m = await runCommand(i, BASE);
    assert.equal(messageFiles(m).length, 0, what);
    assert.equal(m.embeds![0].image, undefined, what);
    assert.match(m.embeds![0].description!, /^Nobody on a team is in the last year/, what);
  }
});

test("/expiring: if the picture can't be drawn the reply is the list in words, with the signed link", async (t) => {
  const w = world(many(3));
  t.mock.method(console, "error", () => {}); // the failed drawing is logged
  t.mock.method(React, "createElement", () => { throw new Error("drawing broke"); });
  const m = await runCommand(interaction(w.guild, "expiring", {}), BASE);
  assert.equal(messageFiles(m).length, 0);
  assert.match(m.embeds![0].image!.url, /\/api\/discord\/expiring\?l=.+&e=\d+&s=/);
  assert.match(m.embeds![0].description!, /1\. WR Made Up1 \*\*99\*\*/);
});

test("/expiring image route: a signed link draws the picture, anything else is not found", async () => {
  const w = world(many(5));
  const m = await runCommand(interaction(w.guild, "expiring", {}), BASE);
  const link = m.fileFallback!().embeds![0].image!.url;
  const ok = await GET(new Request(link));
  assert.equal(ok.status, 200);
  assert.equal(Buffer.from(await ok.arrayBuffer()).subarray(1, 4).toString("latin1"), "PNG");
  assert.equal((await GET(new Request(link.replace(/&s=[^&]+/, "&s=nope")))).status, 404);
});
