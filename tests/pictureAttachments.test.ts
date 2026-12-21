// Every Discord bot picture is drawn while the command is handled and attached to the message as a file, so Discord
// has nothing to fetch (a linked picture was fetched from our image route in the background, and in a big league that
// was slow and Discord dropped it). These tests call the command builders with a made-up league and check the reply
// carries files whose names match the embeds' attachment:// URLs, that a failed drawing falls back to the signed link,
// and that several files go up as one multipart message. No network, no Supabase: storage reads are swapped in `sources`.
import { test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { messageBody, messageFiles, tidy, type Embed, type FileUpload, type Message } from "../src/lib/discord/api";
import { dc } from "../src/lib/discord/rest";
import { _preview, type Interaction } from "../src/lib/discord/handlers";
import { gamePicture, sources } from "../src/lib/discord/pictures";
import { lineupPictures } from "../src/lib/discord/lineupRecImage";
import { abilityRecMetrics } from "../src/lib/discord/abilityRecImage";
import { lineupRecModel } from "../src/lib/discord/lineupRec";
import { RATING_KEYS } from "../src/lib/league/ratings";
import type { LinkedLeague } from "../src/lib/discord/links";
import type { Game, LeagueData, Player } from "../src/lib/league/types";
import { standingsLeague } from "./fixtures/standingsLeague";

// Some picture files (matchupImage, cardImage, statsImage...) have no JSX pragma: Next compiles them with the automatic
// runtime, tsx with the classic one, which needs React in scope. Giving it one here leaves the source files alone.
(globalThis as { React?: unknown }).React = React;

const lg: LinkedLeague = { id: "l1", slug: "ncl", name: "Test League", is_public: true, settings: {} };
const BASE = "https://example.test";
const url = (p = "") => `${BASE}/l/ncl${p}`;
const footer = { text: "Test League · 2028 Week 15" };

/** No network and no database: logos and art fail quickly (the badge and number card are drawn), storage reads are empty. */
function offline(t: import("node:test").TestContext) {
  const before = process.env.EA_TOKEN_KEY;
  process.env.EA_TOKEN_KEY = "test-key-for-links";
  t.after(() => { if (before === undefined) delete process.env.EA_TOKEN_KEY; else process.env.EA_TOKEN_KEY = before; });
  // Only web addresses fail: the picture library reads its own files (file: URLs) through fetch too.
  const real = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (/^https?:/i.test(String(input instanceof Request ? input.url : input))) throw new Error("offline in tests");
    return real(input, init);
  });
  t.mock.method(sources, "rivalries", async () => null);
  t.mock.method(sources, "cardArt", async () => ({ art: undefined, cutout: false }));
  t.mock.method(sources, "cardLayouts", async () => new Map());
  t.mock.method(sources, "cardFrameUpload", async () => undefined);
  t.mock.method(sources, "auditRules", async () => { throw new Error("no database"); });
  t.mock.method(sources, "cycleSources", async () => { throw new Error("no database"); });
}

const isPng = (f: FileUpload) => f.contentType === "image/png" && f.data.subarray(1, 4).toString("latin1") === "PNG";
const imagesOf = (m: Message) => (m.embeds ?? []).map((e: Embed) => e.image?.url).filter((u): u is string => Boolean(u));
const filesOf = (m: Message) => messageFiles(m);

/** The rule every converted command follows: each embed picture is attachment://<a file on the message>, and no two files share a name. */
function assertAttached(m: Message, expected: number) {
  const files = filesOf(m), images = imagesOf(m);
  assert.equal(files.length, expected, "files drawn");
  assert.equal(images.length, expected, "embed pictures");
  assert.equal(new Set(files.map((f) => f.filename)).size, files.length, "distinct filenames");
  for (const f of files) assert.ok(isPng(f), `${f.filename} is a PNG`);
  for (const u of images) {
    assert.match(u, /^attachment:\/\//, "no signed link when the picture was drawn");
    assert.ok(files.some((f) => `attachment://${f.filename}` === u), `${u} matches an attached file`);
  }
  assert.ok(!JSON.stringify(m.embeds).includes("/api/discord/"), "no image route link anywhere in the embeds");
}

const mid = standingsLeague(14);
const teamOf = (abbr: string) => mid.teams.find((t) => t.abbr === abbr)!;

function ratings(over: Record<string, number> = {}): number[] {
  const arr = RATING_KEYS.map(() => 72);
  for (const [k, v] of Object.entries(over)) { const i = RATING_KEYS.indexOf(k as never); if (i >= 0) arr[i] = v; }
  return arr;
}
const SLOT_OVRS = [0, 75, 80, 85, 90, 95];
function player(id: number, pos: string, ovr: number, dev: 2 | 3, team = 1): Player {
  const n = dev === 3 ? 6 : 5;
  return {
    id, first: `First${id}`, last: `Last${id}`, pos, ovr, dev, team, jersey: id % 99, age: 25, height: 73, weight: 205, yearsPro: 3, college: "State",
    draft: { round: 1, pick: 10, year: 2025 },
    contract: { yearsLeft: 3, length: 4, salary: 10_000_000, bonus: 10_000_000, capHit: 12_000_000, releasePenalty: 5_000_000, releaseSavings: 7_000_000 },
    abilities: [], ps: false, ir: false, gone: false, injury: 0,
    ratings: ratings({ speedRating: 80, awareRating: 85, strengthRating: 80 }),
    slots: SLOT_OVRS.slice(dev === 3 ? 0 : 1, dev === 3 ? n : n + 1).map((o) => ({ ovr: o, locked: o > ovr, title: "", tier: "" })),
  } as Player;
}
const POSITIONS: [string, 2 | 3][] = [
  ["QB", 3], ["HB", 2], ["WR", 3], ["WR", 2], ["WR", 2], ["TE", 2], ["LT", 2], ["LG", 2], ["C", 2], ["RG", 2], ["RT", 2],
  ["LEDG", 2], ["REDG", 2], ["DT", 3], ["DT", 2], ["SAM", 2], ["MIKE", 3], ["WILL", 2], ["CB", 3], ["CB", 2], ["CB", 2], ["FS", 2], ["SS", 3], ["K", 2],
];
/** The made-up league with a deep roster on team 1 (the lineup is several pictures) and one star on team 2. */
function leagueWithPlayers(copies: number): LeagueData {
  const players = Array.from({ length: copies }, (_, c) => POSITIONS.map(([pos, dev], k) => player(1000 * (c + 1) + k, pos, 96 - ((k + c) % 5), dev))).flat();
  return { ...mid, players: [...players, player(5, "QB", 90, 3, 2)] };
}

const twsGameOf = (d: LeagueData) => d.games.find((g) => g.stage === 1 && g.week === d.season.week && (g.home === 1 || g.away === 1)) as Game;

// ---------------------------------------------------------------- the message plumbing

test("messages: one file or several go up as one multipart message, each with its own attachment id", async () => {
  const a: FileUpload = { data: Buffer.from("one"), filename: "a.png", contentType: "image/png" };
  const b: FileUpload = { data: Buffer.from("two"), filename: "b.png", contentType: "image/png" };
  assert.equal(typeof messageBody({ content: "x" }).body, "string", "no files: plain JSON");
  assert.equal(typeof messageBody({ content: "x" }, []).body, "string", "an empty list is no files");
  assert.equal(messageBody({ content: "x" }).headers["content-type"], "application/json");
  for (const files of [a, [a], [a, b]] as (FileUpload | FileUpload[])[]) {
    const list = Array.isArray(files) ? files : [files];
    const { body, headers } = messageBody({ content: "x", embeds: [] }, files);
    assert.ok(body instanceof FormData);
    assert.deepEqual(headers, {}, "the multipart boundary is left to fetch");
    const payload = JSON.parse(String(body.get("payload_json")));
    assert.deepEqual(payload.attachments, list.map((f, id) => ({ id, filename: f.filename })));
    list.forEach((f, id) => assert.equal((body.get(`files[${id}]`) as File).name, f.filename));
    assert.equal(body.get(`files[${list.length}]`), null);
  }
  // the message tags (file, files) are ours: they never reach Discord as JSON, and `files` wins over `file`
  const m: Message = { content: "x", file: a, files: [b] };
  assert.deepEqual(messageFiles(m), [b]);
  assert.deepEqual(messageFiles({ file: a }), [a]);
  assert.deepEqual(messageFiles({}), []);
  assert.ok(!("file" in tidy(m)) && !("files" in tidy(m)));
});

test("rest: a game-channel post or edit with pictures is sent as multipart, and a retry rebuilds the body", async (t) => {
  process.env.DISCORD_BOT_TOKEN = "test-token";
  t.after(() => { delete process.env.DISCORD_BOT_TOKEN; });
  const seen: { method: string; body: unknown; headers: Record<string, string> }[] = [];
  t.mock.method(globalThis, "fetch", async (_u: string, init: RequestInit) => {
    seen.push({ method: String(init.method), body: init.body, headers: init.headers as Record<string, string> });
    return seen.length === 1 ? new Response(JSON.stringify({ retry_after: 0.001 }), { status: 429 }) : new Response("{}", { status: 200 });
  });
  const f: FileUpload = { data: Buffer.from("png"), filename: "matchup-3.png", contentType: "image/png" };
  const r = await dc("PATCH", "/channels/1/messages/2", { embeds: [{ image: { url: "attachment://matchup-3.png" } }] }, [f]);
  assert.ok(r.ok);
  assert.equal(seen.length, 2, "rate limited once, then sent again");
  for (const s of seen) {
    assert.ok(s.body instanceof FormData, "multipart both times (a FormData body is rebuilt for each try)");
    assert.equal(s.headers["content-type"], undefined);
    assert.equal(s.headers.authorization, "Bot test-token");
  }
  assert.notEqual(seen[0].body, seen[1].body);
  // without files it stays plain JSON, and an edit with none can clear the old attachment
  seen.length = 0;
  await dc("PATCH", "/channels/1/messages/2", { embeds: [], attachments: [] });
  assert.equal(typeof seen[0].body, "string");
  assert.equal(seen[0].headers["content-type"], "application/json");
  assert.deepEqual(JSON.parse(seen[0].body as string).attachments, []);
});

// ---------------------------------------------------------------- the commands

test("/tws: the matchup picture is attached and the embed points at it (unplayed game and a finished one)", async (t) => {
  offline(t);
  const buf = teamOf("BUF");
  const next = await _preview.twsCmd(lg, mid, buf, url, footer, BASE, undefined, undefined, null);
  assertAttached(next, 1);
  assert.match(filesOf(next)[0].filename, /^matchup-\d+\.png$/);
  assert.match(next.embeds![0].image!.url, /^attachment:\/\/matchup-\d+\.png$/);
  assert.match(next.embeds![0].description ?? "", /Game page/);
  // an earlier week is a finished game: the box score picture, with its own file name
  const done = await _preview.twsCmd(lg, mid, buf, url, footer, BASE, 3, undefined, null);
  assertAttached(done, 1);
  assert.match(done.embeds![0].description ?? "", /Box score/);
  assert.notEqual(filesOf(done)[0].filename, filesOf(next)[0].filename, "a different game, a different file");
  // a week with no game for the team: no picture, no file (and nothing to attach)
  const none = await _preview.twsCmd(lg, mid, buf, url, footer, BASE, 18, undefined, null);
  assert.equal(filesOf(none).length, 0);
  assert.equal(none.embeds![0].image, undefined);
});

test("/tws: with no drawn picture the embed keeps the signed link to the matchup route; a game post does the same", async (t) => {
  offline(t);
  t.mock.method(console, "error", () => {}); // the broken game below logs its failed drawing
  const g = twsGameOf(mid);
  // no file name given (drawing failed): the signed link, as before
  const e = _preview.twsEmbed(mid, teamOf("BUF"), url, footer, undefined, { base: BASE, slug: "ncl" });
  assert.match(e.image!.url, /^https:\/\/example\.test\/api\/discord\/matchup\?l=ncl&g=\d+&e=\d+&s=.+&v=/);
  // a game post (gamePicture): drawn, it is a file and an attachment:// image; if the picture can't be drawn it is the link and no file
  const ok = await gamePicture("ncl", mid, g, { appUrl: BASE, leagueName: "Test League", riv: null });
  assert.equal(ok.files.length, 1);
  assert.equal(ok.image, `attachment://matchup-${g.id}.png`);
  assert.ok(isPng(ok.files[0]));
  const broken = { ...mid, teams: mid.teams.filter((x) => x.id !== g.home) }; // the home team is missing: nothing to draw
  const bad = await gamePicture("ncl", broken, g, { appUrl: BASE });
  assert.deepEqual(bad.files, []);
  assert.match(bad.image, /^https:\/\/example\.test\/api\/discord\/matchup\?l=ncl&g=\d+&e=\d+&s=/);
});

test("/player: the card (front and back) is attached as one file", async (t) => {
  offline(t);
  const d = leagueWithPlayers(1);
  const p = d.players.find((x) => x.id === 5)!;
  const m = await _preview.playerCmd(lg, d, p, url, footer, BASE);
  assertAttached(m, 1);
  assert.equal(filesOf(m)[0].filename, "card-5.png");
  assert.equal(m.embeds![0].image!.url, "attachment://card-5.png");
  assert.match(m.embeds![0].description ?? "", /QB/);
  // the card came out as wide as a front-and-back pair (two cards side by side), not a single card
  assert.ok(filesOf(m)[0].data.readUInt32BE(16) > 1000, "front and back side by side");
});

test("/player: if the card can't be drawn the embed links the signed card route instead", async (t) => {
  offline(t);
  t.mock.method(console, "error", () => {}); // the failed drawing is logged
  t.mock.method(sources, "cardLayouts", async () => { throw new Error("storage down"); });
  const d = leagueWithPlayers(1);
  const m = await _preview.playerCmd(lg, d, d.players.find((x) => x.id === 5)!, url, footer, BASE);
  assert.equal(filesOf(m).length, 0);
  assert.match(m.embeds![0].image!.url, /^https:\/\/example\.test\/api\/discord\/card\?l=ncl&p=5&e=\d+&s=.+&side=both&v=/);
});

test("/stats: the chart is attached, league-wide, for a team, and by team", async (t) => {
  offline(t);
  const cat = (await import("../src/lib/discord/stats")).STAT_CATS[0];
  const team = teamOf("BUF");
  const league = await _preview.statsPictureCmd(lg, mid, cat, undefined, false, url, footer, BASE);
  assertAttached(league, 1);
  assert.equal(league.embeds![0].title, `League leaders: ${cat.label}`);
  const one = await _preview.statsPictureCmd(lg, mid, cat, team, false, url, footer, BASE);
  assertAttached(one, 1);
  assert.match(one.embeds![0].title ?? "", /Buffalo/);
  const byTeam = await _preview.statsPictureCmd(lg, mid, cat, team, true, url, footer, BASE);
  assertAttached(byTeam, 1);
  assert.equal(byTeam.embeds![0].title, `Team leaders: ${cat.label}`);
  const qb = (await import("../src/lib/discord/posGroups")).DISCORD_POS_GROUPS.find((g) => g.key === "qb")!;
  const group = await _preview.statsPictureCmd(lg, mid, cat, undefined, false, url, footer, BASE, qb);
  assertAttached(group, 1);
  assert.equal(group.embeds![0].title, `League QB leaders: ${cat.label}`);
});

test("/amnesty and /players: pictures attached; a free agent's /amnesty has none", async (t) => {
  offline(t);
  const d = leagueWithPlayers(1);
  const star = d.players.find((x) => x.id === 5)!;
  const q = { teamId: 1 };
  const list = await _preview.playersPictureCmd(lg, d, q, _preview.playersView(d, q)!, url, footer, BASE);
  assertAttached(list, 1);
  assert.equal(filesOf(list)[0].filename, "players.png");
  assert.equal(list.components, undefined, "no page buttons: nothing edits this message later");
  const am = await _preview.amnestyCmd(lg, d, star, url, footer, BASE);
  assertAttached(am, 1);
  const fa = await _preview.amnestyCmd(lg, d, { ...star, team: 0 }, url, footer, BASE);
  assert.equal(filesOf(fa).length, 0);
  assert.equal(fa.embeds![0].image, undefined);
});

test("/gamelog and /yearlog: the pictures are attached when a base URL is given, and not when there isn't one (text version)", async (t) => {
  offline(t);
  const d = leagueWithPlayers(1);
  d.lines = [{ g: twsGameOf(mid).id, p: 5, t: 2, pa: 30, pc: 20, py: 250, ptd: 2 } as never];
  const star = d.players.find((x) => x.id === 5)!;
  const gl = await _preview.gameLogCmd(lg, d, star, undefined, url, footer, BASE);
  assertAttached(gl, 1);
  assert.equal(filesOf(gl)[0].filename, "gamelog.png");
  const yl = await _preview.yearLogCmd(lg, d, star, url, footer, BASE);
  assertAttached(yl, 1);
  assert.equal(filesOf(yl)[0].filename, "yearlog.png");
  const text = await _preview.yearLogCmd(lg, d, star, url, footer);
  assert.equal(filesOf(text).length, 0);
  assert.ok(text.embeds![0].description);
});

test("/compare: the chart is attached", async (t) => {
  offline(t);
  const d = leagueWithPlayers(1);
  const [a, b] = [d.players.find((x) => x.id === 5)!, d.players.find((x) => x.id === 1000)!];
  const m = await _preview.compareCmd(interaction([{ name: "player1", value: String(a.id) }, { name: "player2", value: String(b.id) }, { name: "by", value: "ratings" }], "compare"), lg, d, url, footer, BASE);
  assertAttached(m, 1);
  assert.equal(filesOf(m)[0].filename, "compare.png");
});

test("/pack: the pack's cards are one attached picture", async (t) => {
  offline(t);
  const d = leagueWithPlayers(1);
  const cards = d.players.slice(0, 3);
  const png = Buffer.from(await (await (await import("../src/lib/discord/pictures")).packPicture("ncl", d, cards)).arrayBuffer());
  assert.equal(png.subarray(1, 4).toString("latin1"), "PNG");
  assert.equal(png.readUInt32BE(16), 3 * 300 + 2 * 16 + 40, "three cards wide");
});

// ---------------------------------------------------------------- /playabilityrec

const interaction = (options: { name: string; value: string }[], command = "playabilityrec"): Interaction => ({
  type: 2, id: "1", application_id: "app", token: "tok",
  data: { name: command, options: options.map((o) => ({ ...o, type: 3 })) },
});

test("/playabilityrec team lineup: every picture is its own attached file and each embed points at its own", async (t) => {
  offline(t);
  // a deep roster so the whole team is more than one picture
  const d = leagueWithPlayers(3);
  const metrics = await abilityRecMetrics();
  const team = d.teams.find((x) => x.id === 1)!;
  const pics = lineupPictures(metrics, lineupRecModel({ d, team, filter: "team", slug: "ncl", scheme: "balanced", url }));
  assert.ok(pics.length > 1, `the fixture is several pictures (it is ${pics.length})`);
  const m = await _preview.abilityRecCmd(interaction([{ name: "team", value: team.abbr }]), lg, d, url, footer, BASE);
  assertAttached(m, pics.length);
  assert.equal(m.embeds!.length, pics.length, "one embed per picture");
  assert.deepEqual(filesOf(m).map((f) => f.filename), pics.map((p) => `lineup-${p.id}.png`));
  m.embeds!.forEach((e, k) => assert.equal(e.image!.url, `attachment://lineup-${pics[k].id}.png`, `embed ${k + 1} shows picture ${pics[k].id}`));
  // all the embeds share the title link so Discord shows them as one gallery
  assert.equal(new Set(m.embeds!.map((e) => e.url)).size, 1);
  // the message body: one multipart upload with every file, ids in order
  const { body } = messageBody(tidy(m), filesOf(m));
  assert.ok(body instanceof FormData);
  assert.deepEqual(JSON.parse(String(body.get("payload_json"))).attachments, filesOf(m).map((f, id) => ({ id, filename: f.filename })));
});

test("/playabilityrec: one picture that fits is one file; a position group is one file; a player's chart is attached", async (t) => {
  offline(t);
  const d = leagueWithPlayers(1);
  const team = d.teams.find((x) => x.id === 1)!;
  const group = await _preview.abilityRecCmd(interaction([{ name: "team", value: team.abbr }, { name: "show", value: "dl" }]), lg, d, url, footer, BASE);
  assertAttached(group, 1);
  assert.equal(filesOf(group)[0].filename, "lineup-all.png");
  const qb = d.players.find((x) => x.id === 1000)!;
  const one = await _preview.abilityRecCmd(interaction([{ name: "player", value: String(qb.id) }]), lg, d, url, footer, BASE);
  assertAttached(one, 1);
  assert.equal(filesOf(one)[0].filename, `abilityrec-${qb.id}.png`);
});
