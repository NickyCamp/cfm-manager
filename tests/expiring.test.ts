// /expiring with no team (and /league more:Expiring contracts): the league-wide top 25 as a picture, and the filter
// and ask it shares with one team's list. Made-up players only.
import { test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { discordWorld, smallLeague } from "./fixtures/discordWorld";
import { expiringTeamLeague } from "./fixtures/expiringTeam";
import { playersView } from "../src/lib/discord/playersView";
import { renderExpiring, renderPlayers } from "../src/lib/discord/playersImage";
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

// The team reply, word for word, as origin/main's expiringEmbed (6d0ea57, before the filter and ask were shared)
// wrote it for tests/fixtures/expiringTeam.ts: 13 expiring, so a top-10 cut and a "+3 more" line.
const TEAM_DESCRIPTION = [
  "13 players in the last year of his deal, $92.3M of cap this season. Top 10 by overall:",
  "",
  "**1.** QB [Made Up2](https://example.test/l/pinned/players/2) · **95** · age 29 · X-Factor · now $30.0M",
  "-# Ask: **$63.9M/yr** · 3 yrs, $192M ($90.0M bonus) · Madden: $35.0M/yr, 4 yrs",
  "-# Cap hit: 2027 $43.8M · 2028 $63.9M · 2029 $83.9M",
  "**2.** LEDG [Made Up5](https://example.test/l/pinned/players/5) · **91** · age 25 · X-Factor · now $14.0M",
  "-# Ask: **$33.0M/yr** · 5 yrs, $165M ($77.5M bonus)",
  "-# Cap hit: 2028 $23.1M · 2029 $28.0M · 2030 $33.0M · 2031 $38.0M · 2032 $42.9M",
  "**3.** LT [Made Up4](https://example.test/l/pinned/players/4) · **88** · age 31 · now $12.0M",
  "-# Ask: **$25.9M/yr** · 2 yrs, $51.7M ($24.3M bonus)",
  "-# Cap hit: 2028 $22.1M · 2029 $29.6M",
  "**4.** CB [Made Up3](https://example.test/l/pinned/players/3) · **88** · age 26 · Superstar · now $9.0M",
  "-# Ask: **$17.7M/yr** · 4 yrs, $70.8M ($33.3M bonus)",
  "-# Cap hit: 2028 $13.2M · 2029 $16.2M · 2030 $19.2M · 2031 $22.2M",
  "**5.**  [Made Up7](https://example.test/l/pinned/players/7) · **86** · age 28 · Star · now $7.5M",
  "-# Ask: not enough similar signed players to price a deal · Madden: $8.0M/yr, 3 yrs",
  "**6.** WR [Made Up1](https://example.test/l/pinned/players/1) · **84** · age 27 · Star · now $6.0M",
  "-# Ask: **$17.9M/yr** · 3 yrs, $53.5M ($25.1M bonus)",
  "-# Cap hit: 2028 $12.7M · 2029 $17.9M · 2030 $23.0M",
  "**7.** MIKE [Made Up8](https://example.test/l/pinned/players/8) · **82** · age 30 · now $4.0M",
  "-# Ask: **$10.4M/yr** · 3 yrs, $31.2M ($14.7M bonus)",
  "-# Cap hit: 2028 $7.7M · 2029 $10.4M · 2030 $13.1M",
  "**8.** K [Made Up9](https://example.test/l/pinned/players/9) · **80** · age 33 · now $3.0M",
  "-# Ask: **$6.0M/yr** · 1 yr, $6.0M ($2.8M bonus)",
  "-# Cap hit: 2028 $6.0M",
  "**9.** HB [Made Up6](https://example.test/l/pinned/players/6) · **79** · age 24 · now $2.5M",
  "-# Ask: **$5.0M/yr** · 5 yrs, $25.0M ($11.8M bonus)",
  "-# Cap hit: 2027 $4.2M · 2028 $4.6M · 2029 $5.0M · 2030 $5.4M · 2031 $5.8M",
  "**10.** TE [Made Up10](https://example.test/l/pinned/players/10) · **77** · age 23 · Star · now $1.5M",
  "-# Ask: **$7.0M/yr** · 5 yrs, $35.3M ($16.6M bonus)",
  "-# Cap hit: 2028 $5.5M · 2029 $6.3M · 2030 $7.0M · 2031 $7.8M · 2032 $8.6M",
  "",
  "+3 more on the [team page](https://example.test/l/pinned/teams/car?tab=cap&view=expiring).",
].join("\n");

test("/expiring with a team, and /league with the team box: that team's text list, exactly as before", async () => {
  // the slug is fixed because the reply's links carry it
  const w = discordWorld({ data: expiringTeamLeague(), slug: "pinned" });
  for (const i of [interaction(w.guild, "expiring", { team: "CAR" }), interaction(w.guild, "league", { league: w.slug, more: "expiring", team: "CAR" })]) {
    const m = await runCommand(i, BASE);
    assert.equal(messageFiles(m).length, 0);
    assert.deepEqual(m.embeds, [{
      title: "Carolina Panthers: expiring contracts",
      url: "https://example.test/l/pinned/teams/car?tab=cap&view=expiring",
      color: 2111281,
      footer: { text: "Test League · 2027 Week 2" },
      description: TEAM_DESCRIPTION,
    }]);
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

/** Every text and every row's \`ask\` option that a picture builds while it is drawn (its elements, not its pixels). */
async function drawn(t: import("node:test").TestContext, draw: () => Promise<Response>) {
  const texts: string[] = [], asks: unknown[] = [];
  const create = React.createElement;
  const spy = t.mock.method(React, "createElement", (...args: unknown[]) => {
    const [, props, ...children] = args as [unknown, { o?: { ask?: unknown } } | null, ...unknown[]];
    for (const c of children.flat()) if (typeof c === "string") texts.push(c);
    if (props?.o) asks.push(props.o.ask);
    return (create as (...a: unknown[]) => unknown)(...args);
  });
  await (await draw()).arrayBuffer();
  spy.mock.restore();
  return { texts, asks };
}

test("/players keeps its years-left column and gets no ask column; only the expiring picture swaps them", async (t) => {
  const d = expiringTeamLeague();
  for (const q of [{}, { teamId: 1 }]) {
    const { texts, asks } = await drawn(t, () => renderPlayers(playersView(d, q)!, "Test League"));
    assert.ok(asks.length > 10 && asks.every((a) => a === undefined), "no row is given an ask");
    assert.ok(texts.includes("Yrs"), "years-left heading");
    assert.ok(texts.includes("1y") && texts.includes("2y"), "years left on the rows");
    assert.ok(!texts.some((x) => x === "Ask" || x === "No ask" || x.endsWith("/yr")), "no ask column");
  }
  const { texts, asks } = await drawn(t, () => renderExpiring(expiringView(d), "Test League"));
  assert.ok(asks.length > 10 && asks.every((a) => a !== undefined), "every row is given an ask");
  assert.ok(texts.includes("Ask") && texts.includes("No ask") && texts.some((x) => x.endsWith("/yr")), "ask column");
  assert.ok(!texts.includes("Yrs") && !texts.some((x) => /^\dy$/.test(x)), "no years-left column");
});
