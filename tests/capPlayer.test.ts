// /cap player and /league cap + player: one player's contract and cap picture. Made-up players only.
import { test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { discordWorld, smallLeague } from "./fixtures/discordWorld";
import { _preview, autocomplete, runCommand, type Interaction } from "../src/lib/discord/handlers";
import { capCardView } from "../src/lib/discord/capCardView";
import { renderCapCard } from "../src/lib/discord/capCardImage";
import { COMMANDS } from "../src/lib/discord/commands";
import { helpReply } from "../src/lib/discord/help";
import { messageFiles, type Message } from "../src/lib/discord/api";
import { amnestyPlan } from "../src/lib/league/amnesty";
import { amnestyInput, buildAmnestyData } from "../src/lib/league/amnestyData";
import { buildTradeData } from "../src/lib/league/tradeData";
import { capRows, cutDead, deadSplit } from "../src/lib/league/tradeMath";
import { teamCapProjection } from "../src/lib/league/derive";
import { money } from "../src/lib/league/format";
import { GET } from "../src/app/api/discord/capcard/route";
import type { Contract, LeagueData, Player } from "../src/lib/league/types";

// The picture files are .tsx: tsx compiles them with the classic JSX runtime, which needs React in scope.
(globalThis as { React?: unknown }).React = React;

const BASE = "https://example.test";
const M = 1_000_000;

/** 4 years, 3 left, $4M of bonus a year: a cut and a trade charge the same. */
const PLAIN: Contract = { length: 4, yearsLeft: 3, salary: 20 * M, bonus: 16 * M, capHit: 9 * M, releasePenalty: 12 * M, releaseSavings: 5 * M };
/** The same deal with $5M of this season's salary guaranteed: a cut pays it, a trade doesn't. */
const GUARANTEED: Contract = { ...PLAIN, releasePenalty: 17 * M, releaseSavings: 0 };
const NONE: Contract = { length: 0, yearsLeft: 0, salary: 0, bonus: 0, capHit: 0, releasePenalty: 0, releaseSavings: 0 };

function player(id: number, o: Partial<Player> = {}): Player {
  return {
    id, team: 1, first: "Made", last: `Up${id}`, pos: "WR", age: 25, ovr: 85, dev: 2, jersey: 10, yearsPro: 3, college: "State",
    height: 72, weight: 200, draft: { round: 1, pick: 1, year: 2024 }, ps: false, ir: false, injury: 0, abilities: [], contract: PLAIN,
    ...o,
  } as Player;
}
const league = (...players: Player[]): LeagueData => ({ ...smallLeague(), players });
const standard = () => league(
  player(1),
  player(2, { contract: GUARANTEED }),
  player(3, { contract: { ...PLAIN, yearsLeft: 1, releasePenalty: 4 * M } }),
  player(4, { contract: { ...PLAIN, yearsLeft: 2, releasePenalty: 8 * M } }),
  player(5, { team: 0, contract: NONE, desired: { salary: 8 * M, bonus: 2 * M, length: 2 } }),
  player(6, { ps: true, contract: NONE }),
  player(7, { team: 2, contract: { ...PLAIN, capHit: 12 * M } }),
);

/** A linked server with this league; web addresses stay fake, the picture library's own file: reads stay real. */
function world(data: LeagueData) {
  const real = globalThis.fetch;
  const w = discordWorld({ data });
  const fake = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
    (String(input instanceof Request ? input.url : input).startsWith("http") ? fake(input, init) : real(input, init))) as typeof fetch;
  return w;
}
const interaction = (guild: string, name: string, options: Record<string, string | number>, type = 2, focused?: string): Interaction => ({
  type, id: "1", application_id: "app", token: "tok", guild_id: guild, member: { user: { id: "u1", username: "u" }, permissions: "0", roles: [] },
  data: { name, options: Object.entries(options).map(([k, value]) => ({ name: k, value, type: 3, ...(k === focused ? { focused: true } : {}) })) },
} as Interaction);

const isPng = (m: Message) => messageFiles(m)[0]?.data.subarray(1, 4).toString("latin1") === "PNG";
const fieldNames = (m: Message) => (m.embeds![0].fields ?? []).map((f) => f.name);
const field = (m: Message, name: string) => m.embeds![0].fields!.find((f) => f.name === name)!.value;

function assertPicture(m: Message, name: string, what = name) {
  assert.equal(messageFiles(m).length, 1, what);
  assert.equal(messageFiles(m)[0].filename, "capcard.png", what);
  assert.ok(isPng(m), what);
  assert.equal(m.embeds!.length, 1, what);
  assert.equal(m.embeds![0].title, `${name}: contract and cap`, what);
  assert.equal(m.embeds![0].image!.url, "attachment://capcard.png", what);
  assert.equal(m.embeds![0].fields, undefined, `${what}: the picture replaces the team and league breakdown`);
}

/** Every text a picture builds while it is drawn (its elements, not its pixels), and its size. */
async function drawn(t: import("node:test").TestContext, d: LeagueData, id: number) {
  const texts: string[] = [];
  const create = React.createElement;
  const spy = t.mock.method(React, "createElement", (...args: unknown[]) => {
    const [type, props, ...children] = args as [unknown, Record<string, unknown> | null, ...unknown[]];
    for (const c of children.flat()) if (typeof c === "string") texts.push(c);
    if (typeof type === "function" && props) for (const k of ["label", "value", "sub", "title"]) if (typeof props[k] === "string") texts.push(props[k] as string);
    return (create as (...a: unknown[]) => unknown)(...args);
  });
  const res = await renderCapCard(d, d.players.find((p) => p.id === id)!, "Test League");
  const png = Buffer.from(await res.arrayBuffer());
  spy.mock.restore();
  assert.equal(png.subarray(1, 4).toString("latin1"), "PNG");
  return { text: texts.join("\n"), width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

// ---------------------------------------------------------------- the commands

test("commands: /cap has an optional autocompleting player box; /league keeps its cap and player boxes", () => {
  type Opt = { name: string; required?: boolean; autocomplete?: boolean; description: string };
  const opts = (name: string) => (COMMANDS.find((c) => c.name === name) as unknown as { options: Opt[] }).options;
  const p = opts("cap").find((o) => o.name === "player")!;
  assert.equal(p.required, false);
  assert.equal(p.autocomplete, true);
  assert.deepEqual(opts("cap").map((o) => o.name), ["team", "player", "year"]);
  assert.ok(opts("league").some((o) => o.name === "cap") && opts("league").some((o) => o.name === "player"));
  for (const o of [...opts("cap"), ...opts("league")]) assert.ok(o.description.length <= 100, o.name);
  assert.match(JSON.stringify(helpReply({ command: "cap" })), /cap player:/);
});

test("/cap player: the picture replaces the team and league views, and the year is ignored", async () => {
  const w = world(standard());
  const cases: [string, Record<string, string | number>][] = [
    ["player", { player: "1" }],
    ["player by name", { player: "Made Up1" }],
    ["player and team", { player: "1", team: "LA" }],
    ["player and a year out of range", { player: "1", year: 1999 }],
  ];
  for (const [what, o] of cases) {
    const m = await runCommand(interaction(w.guild, "cap", o), BASE);
    assertPicture(m, "Made Up1", what);
    assert.equal(m.video, undefined, what);
    assert.equal(m.embeds![0].url, `${BASE}/l/${w.slug}/players/1`, what);
    assert.match(m.embeds![0].description!, /^WR · Carolina Panthers · 85 OVR · .*\n2027 cap hit \*\*\$9\.0M\*\* · 3 years left$/, what);
  }
  // without a player, /cap is what it was
  assert.match((await runCommand(interaction(w.guild, "cap", { team: "CAR" }), BASE)).embeds![0].title!, /^Carolina Panthers: 2027 cap$/);
  assert.equal((await runCommand(interaction(w.guild, "cap", {}), BASE)).embeds![0].title, "Cap space");
  assert.match((await runCommand(interaction(w.guild, "cap", { year: 1999 }), BASE)).content!, /^Pick a season/);
});

test("/league cap with the player box, and more:cap with it, show the same picture", async () => {
  const w = world(standard());
  const league = w.slug;
  for (const [what, o] of [
    ["cap box + player", { league, cap: "CAR", player: "1" }],
    ["more:cap + player", { league, more: "cap", player: "1" }],
    ["cap box + player + year", { league, cap: "LA", player: "1", year: 1999 }],
  ] as [string, Record<string, string | number>][]) {
    assertPicture(await runCommand(interaction(w.guild, "league", o), BASE), "Made Up1", what);
  }
  const team = await runCommand(interaction(w.guild, "league", { league, cap: "CAR" }), BASE);
  assert.match(team.embeds![0].title!, /^Carolina Panthers: 2027 cap$/);
  // the player box alone is still his card, not the cap picture
  const card = await runCommand(interaction(w.guild, "league", { league, player: "1" }), BASE);
  assert.ok(!messageFiles(card).some((f) => f.filename === "capcard.png"));
  assert.notEqual(card.embeds?.[0].title, "Made Up1: contract and cap");
});

test("autocomplete: the /cap player box lists players, its team box still lists teams", async () => {
  const w = world(standard());
  const players = await autocomplete(interaction(w.guild, "cap", { player: "Up4" }, 4, "player"));
  assert.deepEqual(players.map((c) => c.value), ["4"]);
  const teams = await autocomplete(interaction(w.guild, "cap", { team: "Pan" }, 4, "team"));
  assert.deepEqual(teams.map((c) => c.value), ["CAR"]);
});

test("/cap player with no such player says so", async () => {
  const w = world(standard());
  const m = await runCommand(interaction(w.guild, "cap", { player: "Nobody Atall" }), BASE);
  assert.match(m.content!, /^No player by that name/);
  assert.equal(messageFiles(m).length, 0);
});

// ---------------------------------------------------------------- the numbers

test("cut and trade numbers are cutDead / deadSplit / capRows, and the amnesty view's normal cut", () => {
  const d = standard();
  const td = buildTradeData(d);
  const ad = buildAmnestyData(d);
  for (const id of [1, 2, 3, 4, 7]) {
    const tp = td.players.find((p) => p.id === id)!;
    const tt = td.teams.find((t) => t.id === tp.t)!;
    const [cut, trade] = capCardView(d, d.players.find((p) => p.id === id)!).moves;
    assert.deepEqual([cut.now, cut.later], cutDead(tp), `cut ${id}`);
    assert.deepEqual([trade.now, trade.later], deadSplit(tp), `trade ${id}`);
    assert.equal(cut.saved, capRows(tt, [tp], [], td.years, { cut: true })[0].change, `cut saved ${id}`);
    assert.equal(trade.saved, capRows(tt, [tp], [], td.years)[0].change, `trade saved ${id}`);
    const plan = amnestyPlan(amnestyInput(ad.players.find((p) => p.id === id)!));
    assert.deepEqual([cut.now, cut.later], plan.normal, `amnesty normal cut ${id}`);
  }
});

test("cut and trade: the fixture deals by hand, and waiting only when it leaves less dead money", () => {
  const d = standard();
  const view = (id: number) => capCardView(d, d.players.find((p) => p.id === id)!);
  const plain = view(1);
  assert.deepEqual(plain.moves, [
    { kind: "cut", year: 2027, now: 4 * M, later: 8 * M, saved: 5 * M },
    { kind: "trade", year: 2027, now: 4 * M, later: 8 * M, saved: 5 * M },
  ]);
  assert.deepEqual(plain.waiting.map((m) => [m.kind, m.year, m.now, m.later]), [["cut", 2028, 4 * M, 4 * M], ["trade", 2028, 4 * M, 4 * M]]);
  const gtd = view(2);
  assert.deepEqual(gtd.moves, [
    { kind: "cut", year: 2027, now: 9 * M, later: 8 * M, saved: 0 },
    { kind: "trade", year: 2027, now: 4 * M, later: 8 * M, saved: 5 * M },
  ]);
  assert.deepEqual(view(3).waiting, [], "his last year: there is no next season to wait for");
  // no bonus and no penalty: nothing to save by waiting
  const free = capCardView(league(player(1, { contract: { ...PLAIN, bonus: 0, capHit: 5 * M, releasePenalty: 0, releaseSavings: 5 * M } })), player(1, { contract: { ...PLAIN, bonus: 0, capHit: 5 * M, releasePenalty: 0, releaseSavings: 5 * M } }));
  assert.deepEqual(free.moves.map((m) => m.now + m.later), [0, 0]);
  assert.deepEqual(free.waiting, []);
});

test("waiting a season: not shown when a guarantee runs past this season, the deal was restructured or the penalty is short", () => {
  const waiting = (o: Partial<Player>) => {
    const d = league(player(1, o));
    return capCardView(d, d.players[0]);
  };
  assert.equal(waiting({}).waiting.length, 2, "all bonus: shown");
  assert.equal(waiting({ contract: GUARANTEED }).waiting.length, 2, "only this season guaranteed: next season is all bonus");
  // $10M guaranteed: $5M this season and $5M after it, which a cut next season would charge that season
  const past = waiting({ contract: { ...GUARANTEED, releasePenalty: 22 * M } });
  assert.deepEqual([past.moves[0].now, past.moves[0].later], [9 * M, 13 * M]);
  assert.deepEqual(past.waiting, []);
  const before = { ...PLAIN, salary: PLAIN.salary + 5 * M, bonus: PLAIN.bonus - 5 * M };
  assert.deepEqual(waiting({ restructure: { year: 2027, fromYear: 2027, before } as Player["restructure"] }).waiting, [], "restructured");
  // the penalty leaves less for next season than the bonus still uncharged: the schedule doesn't fit it
  const short = waiting({ contract: { ...PLAIN, releasePenalty: 12 * M, releaseSavings: 2 * M } });
  assert.deepEqual([short.moves[0].now, short.moves[0].later], [7 * M, 5 * M]);
  assert.deepEqual(short.waiting, []);
});

test("contract by year: each remaining season, this one Madden's and later ones marked projected", () => {
  const d = standard();
  const c = capCardView(d, d.players[0]).contract!;
  assert.deepEqual([c.length, c.yearsLeft, c.total, c.bonus], [4, 3, 36 * M, 16 * M]);
  assert.deepEqual(c.seasons.map((s) => s.year), [2027, 2028, 2029]);
  assert.deepEqual(c.seasons.map((s) => s.projected), [false, true, true]);
  assert.equal(c.seasons[0].hit, 9 * M);
  assert.ok(c.seasons.every((s) => s.hit > 0));
});

test("team context: share of the cap, /cap team's room, and the cap hit rank at his position", () => {
  const d = standard();
  const x = capCardView(d, d.players[0]).context!;
  assert.equal(x.share!.pct, 45);
  assert.equal(x.share!.cap, 20 * M);
  // WRs with a cap hit: #7 at $12M is above him; #2, #3, #4 are level; the free agent and practice squad don't count
  assert.deepEqual(x.rank, { rank: 2, of: 5 });
  assert.equal(x.room[0].space, d.teams[0].cap.available);
  assert.equal(x.room[1].space, teamCapProjection(d, d.teams[0]).totals[1].space);
  assert.deepEqual(x.room.map((r) => r.year), [2027, 2028]);
});

test("team context: a team whose cap isn't known shows no share and no room, never $0", () => {
  const d = standard();
  d.teams[0].cap = { room: 0, spent: 9 * M, available: 0, fromContracts: true };
  const x = capCardView(d, d.players[0]).context!;
  assert.equal(x.share, undefined);
  assert.deepEqual(x.room.map((r) => r.space), [null, null]);
});

test("next deal: 1-2 years left and free agents only, and it is what /contract says", () => {
  const d = standard();
  const view = (id: number) => capCardView(d, d.players.find((p) => p.id === id)!);
  assert.equal(view(1).ask, undefined, "3 years left");
  assert.equal(view(2).ask, undefined, "3 years left");
  assert.equal(view(6).ask, undefined, "practice squad: no contract");
  for (const id of [3, 4, 5]) {
    const p = d.players.find((x) => x.id === id)!;
    const ask = view(id).ask!;
    const contract = _preview.contractEmbed(d, p, (x = "") => x, { text: "" }).fields![0].value;
    assert.equal(contract, `**${ask.rec.length} yrs, ${money(ask.rec.total)}**\n${money(ask.rec.apy)}/yr · ${money(ask.rec.bonus)} bonus`, `player ${id}`);
  }
  assert.deepEqual(view(5).ask!.madden, { length: 2, total: 10 * M });
});

test("free agent: no contract, no cut or trade, no team context", () => {
  const d = standard();
  const v = capCardView(d, d.players.find((p) => p.id === 5)!);
  assert.equal(v.team, undefined);
  assert.equal(v.contract, undefined);
  assert.deepEqual([v.moves, v.waiting], [[], []]);
  assert.equal(v.context, undefined);
  assert.ok(v.ask);
});

test("a player who has left the league draws without an estimate, not an error", () => {
  const d = league(player(1, { team: 0, gone: true, contract: NONE }));
  assert.equal(capCardView(d, d.players[0]).ask, undefined);
});

// ---------------------------------------------------------------- the picture

test("the picture: a team player's sections, a free agent's, and a practice squad player's", async (t) => {
  const d = standard();
  const gtd = await drawn(t, d, 2);
  assert.equal(gtd.width, 760);
  for (const s of ["Made Up2", "Contract by year", "2027", "2029", "proj.", "Cut / trade now", "Cut in 2027", "$17.0M dead", "Saves $0 in 2027", "Trade in 2027", "wait until 2028", "Team cap", "45.0%", "CAR room 2027", "CAR room 2028"]) assert.ok(gtd.text.includes(s), s);
  assert.ok(!gtd.text.includes("Next deal"), "3 years left");
  const last = await drawn(t, d, 3);
  assert.ok(last.text.includes("Next deal estimate"));
  assert.ok(!last.text.includes("wait until"));
  const fa = await drawn(t, d, 5);
  for (const s of ["Free agent: no contract", "Next deal estimate", "Madden's in-game ask: 2 yrs, $10.0M"]) assert.ok(fa.text.includes(s), s);
  for (const s of ["Cut / trade now", "Team cap", "CAR room"]) assert.ok(!fa.text.includes(s), s);
  const ps = await drawn(t, d, 6);
  assert.ok(ps.text.includes("Practice squad: EA shows no contract money."));
  assert.ok(!ps.text.includes("Cut / trade now") && !ps.text.includes("Next deal"));
  assert.ok(gtd.height > last.height - 400 && fa.height < last.height);
});

test("the picture: a 10 year deal with a long name draws every season", async (t) => {
  const d = league(player(1, { first: "Bartholomew", last: "Featheringstonehaugh", contract: { length: 10, yearsLeft: 10, salary: 300 * M, bonus: 100 * M, capHit: 40 * M, releasePenalty: 100 * M, releaseSavings: 20 * M } }));
  const pic = await drawn(t, d, 1);
  for (let y = 2027; y <= 2036; y++) assert.ok(pic.text.split("\n").includes(String(y)), String(y));
});

// ---------------------------------------------------------------- failures and the fallback route

test("/cap player: if the picture can't be drawn, everything goes in words with the signed link, and /cap still works", async (t) => {
  const w = world(standard());
  t.mock.method(console, "error", () => {}); // the failed drawing is logged
  const broken = t.mock.method(React, "createElement", () => { throw new Error("drawing broke"); });
  const m = await runCommand(interaction(w.guild, "cap", { player: "2" }), BASE);
  assert.equal(messageFiles(m).length, 0);
  assert.match(m.embeds![0].image!.url, /\/api\/discord\/capcard\?l=.+&p=2&e=\d+&s=.+&v=/);
  assert.deepEqual(fieldNames(m), ["Contract by year", "Cut / trade now", "Team cap"]);
  assert.match(field(m, "Contract by year"), /^4 yrs, \$36\.0M \(\$16\.0M bonus\)\n2027: \*\*\$9\.0M\*\*\n2028: \*\*.+ proj\./);
  assert.match(field(m, "Cut / trade now"), /Cut in 2027: \*\*\$17\.0M dead\*\* \(\$9\.0M in 2027, \$8\.0M in 2028\) · Saves \$0 in 2027/);
  assert.match(field(m, "Team cap"), /45\.0% of the 2027 cap\n.*highest 2027 cap hit of 5 at WR\nCAR room 2027: /);
  assert.equal((await runCommand(interaction(w.guild, "cap", { team: "CAR" }), BASE)).embeds![0].fields!.length > 0, true);
  broken.mock.restore();
});

test("/cap player: Discord refusing the upload gets the words; the signed link draws it, a bad one is not found", async () => {
  const w = world(standard());
  const m = await runCommand(interaction(w.guild, "cap", { player: "5" }), BASE);
  const fb = m.fileFallback!();
  assert.equal(messageFiles(fb).length, 0);
  assert.deepEqual(fieldNames(fb), ["Next deal estimate"]);
  const oneYear = league(player(1, { contract: { ...PLAIN, length: 1, yearsLeft: 1, releasePenalty: 4 * M } }));
  const text = (await runCommand(interaction(world(oneYear).guild, "cap", { player: "1" }), BASE)).fileFallback!();
  assert.match(field(text, "Contract by year"), /^1 yr, \$36\.0M /);
  assert.match(fb.embeds![0].description!, /\nFree agent: no contract\.$/);
  const link = fb.embeds![0].image!.url;
  const ok = await GET(new Request(link));
  assert.equal(ok.status, 200);
  assert.equal(Buffer.from(await ok.arrayBuffer()).subarray(1, 4).toString("latin1"), "PNG");
  assert.equal((await GET(new Request(link.replace(/&s=[^&]+/, "&s=nope")))).status, 404);
  assert.equal((await GET(new Request(link.replace("&p=5", "&p=1")))).status, 404);
});
