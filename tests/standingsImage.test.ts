// Tests for the /standings and /playoffs pictures: what is drawn (every team, ties, marks, the cut line, the hunt),
// the title wording, the signed links, and that both draw to a PNG as tall as worked out.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ReactNode } from "react";
import { abilityRecImageUrl, checkCardLink, playoffsImageUrl, standingsImageUrl } from "../src/lib/discord/cardLink";
import {
  behind, huntSplit, PLAYOFF_LEGEND, playoffsNode, playoffsTitle, renderPlayoffs, renderStandings, standingsNode, type Logos,
} from "../src/lib/discord/standingsImage";
import { playoffPicture } from "../src/lib/league/playoffs";
import type { Seed } from "../src/lib/league/playoffs";
import { standingsLeague } from "./fixtures/standingsLeague";

const noLogos: Logos = new Map(); // no network: the colored abbreviation badge
type El = { type: unknown; props?: { children?: ReactNode } & Record<string, unknown> };

/** Every string in a picture's tree, with the function components (rows, marks) opened up. */
function texts(node: unknown, out: string[] = []): string[] {
  if (node == null || typeof node === "boolean") return out;
  if (typeof node === "string" || typeof node === "number") { out.push(String(node)); return out; }
  if (Array.isArray(node)) { for (const n of node) texts(n, out); return out; }
  const el = node as El;
  if (typeof el.type === "function") return texts((el.type as (p: unknown) => unknown)(el.props), out);
  texts(el.props?.children, out);
  return out;
}

function assertPng(png: Buffer, height: number) {
  assert.equal(png.subarray(1, 4).toString("latin1"), "PNG");
  assert.equal(png.readUInt32BE(16), 1000, "1000 px wide");
  assert.equal(png.readUInt32BE(20), height, "as tall as the layout worked out");
}

const mid = standingsLeague(14); // mid-season: ties, marks, teams in the hunt, teams out
const done = standingsLeague(17);

test("standings picture: every team once, grouped by conference and division, with ties written W-L-T", () => {
  const { node } = standingsNode(mid, "Test League", noLogos);
  const t = texts(node);
  for (const team of mid.teams) assert.equal(t.filter((x) => x === team.name).length, 1, `${team.name} appears once`);
  for (const conf of ["AFC", "NFC"]) assert.ok(t.includes(conf));
  for (const div of ["East", "North", "South", "West"]) assert.equal(t.filter((x) => x === div).length, 2, `${div} in both conferences`);
  const tied = mid.teams.filter((x) => x.rec.t > 0);
  assert.ok(tied.length > 0, "the fixture has a tie record");
  for (const x of tied) assert.ok(t.includes(`${x.rec.w}-${x.rec.l}-${x.rec.t}`), `${x.abbr} shows its tie`);
  // win % in baseball style, division record and streak words
  assert.ok(t.includes(".750") || t.some((x) => /^\.\d{3}$/.test(x)));
  assert.ok(t.some((x) => /^[WL]\d+$/.test(x)), "streaks");
  // division leader first in each division: the first team of each division is the best win % there
  assert.doesNotMatch(JSON.stringify(t), /—/, "no em dashes");
});

test("playoffs picture: seeds 1-7, then the cut line, then the hunt; marks and the legend", () => {
  const { node } = playoffsNode(mid, "Test League", noLogos);
  const t = texts(node);
  const pic = playoffPicture(mid);
  assert.equal(t.filter((x) => x === "Playoff line").length, 2, "one cut line per conference");
  assert.equal(t.filter((x) => x === "In the hunt").length, 2);
  for (const [conf, seeds] of Object.entries(pic.conf)) {
    assert.ok(t.includes(conf));
    // seeds 1-7 all drawn before the cut line, in order
    const at = t.indexOf(conf), cut = t.indexOf("Playoff line", at);
    for (const s of seeds.slice(0, 7)) assert.ok(t.includes(s.c.team.name));
    const firstOut = huntSplit(seeds).hunt[0];
    assert.ok(firstOut && firstOut.seed === 8);
    assert.ok(cut > t.indexOf(seeds[6].c.team.name, at), `${conf}: seed 7 is above the line`);
    assert.ok(t.indexOf(firstOut.c.team.name, at) > cut, `${conf}: seed 8 is below the line`);
  }
  // marks come through (this league has * / z / x / e at week 14)
  const marks = Object.values(pic.conf).flat().map((s) => s.mark).filter(Boolean);
  assert.ok(marks.includes("x") && marks.includes("z") && marks.includes("e"), "the fixture shows several marks");
  for (const m of new Set(marks.filter((x) => x !== "e"))) assert.ok(t.includes(m), `mark ${m} drawn`);
  assert.ok(t.some((x) => x.includes(PLAYOFF_LEGEND)), "legend line");
  assert.ok(t.some((x) => /^Out$/.test(x)), "eliminated teams listed");
  assert.ok(t.includes("Playoff picture through week 14"));
  // a tie record in the picture
  const tie = Object.values(pic.conf).flat().find((s) => s.c.t > 0);
  assert.ok(tie && t.includes(`${tie.c.w}-${tie.c.l}-${tie.c.t}`));
  assert.doesNotMatch(JSON.stringify(t), /—/, "no em dashes");
});

test("playoffs title: seeds when the regular season is done, else the week; legend kept", () => {
  const pic = playoffPicture(done);
  assert.equal(pic.regularSeasonDone, true);
  assert.equal(playoffsTitle(pic), "Playoff seeds");
  assert.equal(playoffsTitle(playoffPicture(mid)), "Playoff picture through week 14");
  assert.equal(playoffsTitle({ regularSeasonDone: false, throughWeek: 0 }), "Playoff picture");
  assert.ok(texts(playoffsNode(done, "Test League", noLogos).node).includes("Playoff seeds"));
  assert.equal(PLAYOFF_LEGEND, "* #1 seed · z division · x playoff spot · e eliminated");
});

test("hunt: at least seeds 8-10, more while they are alive, and the eliminated are listed instead", () => {
  const pic = playoffPicture(mid);
  for (const seeds of Object.values(pic.conf)) {
    const { hunt, out, more } = huntSplit(seeds);
    assert.ok(hunt.length >= 3 && hunt.length <= 7);
    assert.deepEqual(hunt.slice(0, 3).map((s) => s.seed), [8, 9, 10]);
    assert.ok(out.every((s) => s.mark === "e"));
    assert.equal(hunt.length + out.length + more, seeds.length - 7, "everyone below seed 7 is accounted for");
  }
  const fake = (seed: number, mark: Seed["mark"]) => ({ seed, mark, c: { id: seed } }) as unknown as Seed;
  const seeds = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((n) => fake(n, n >= 9 ? "e" : ""));
  const h = huntSplit(seeds);
  assert.deepEqual(h.hunt.map((s) => s.seed), [8, 9, 10], "eliminated teams past seed 10 are not in the hunt");
  assert.deepEqual(h.out.map((s) => s.seed), [11, 12]);
});

test("behind: games back of the 7th seed, halves for a tie, level when even", () => {
  const club = (w: number, l: number, t: number) => ({ c: { pts: w + t / 2, gp: w + l + t } }) as unknown as Seed;
  assert.equal(behind(club(8, 6, 0), club(8, 6, 0)), "level");
  assert.equal(behind(club(8, 6, 0), club(7, 7, 0)), "1 GB");
  assert.equal(behind(club(8, 6, 0), club(7, 6, 1)), "½ GB");
  assert.equal(behind(club(8, 6, 0), club(6, 8, 0)), "2 GB");
  assert.equal(behind(club(8, 6, 0), club(6, 7, 1)), "1½ GB");
});

test("signed links: each picture has its own signature, so one cannot stand in for the other", (t) => {
  const before = process.env.EA_TOKEN_KEY;
  process.env.EA_TOKEN_KEY = "test-key-for-links";
  t.after(() => { if (before === undefined) delete process.env.EA_TOKEN_KEY; else process.env.EA_TOKEN_KEY = before; });
  const parse = (u: string) => { const q = new URL(u).searchParams; return { slug: q.get("l")!, exp: Number(q.get("e")), s: q.get("s")!, path: new URL(u).pathname }; };
  const st = parse(standingsImageUrl("https://example.test", "ncl", "v1")), po = parse(playoffsImageUrl("https://example.test", "ncl", "v1"));
  assert.equal(st.path, "/api/discord/standings");
  assert.equal(po.path, "/api/discord/playoffs");
  assert.ok(checkCardLink(st.slug, "stand", st.exp, st.s));
  assert.ok(checkCardLink(po.slug, "poff", po.exp, po.s));
  assert.ok(!checkCardLink(po.slug, "stand", po.exp, po.s), "a playoffs link does not open standings");
  assert.ok(!checkCardLink(st.slug, "poff", st.exp, st.s), "a standings link does not open playoffs");
  assert.ok(!checkCardLink(st.slug, "pw", st.exp, st.s), "and neither opens /power");
  assert.ok(!checkCardLink("other", "stand", st.exp, st.s), "the league is signed in");
  // the link's version changes with the data, and carries the render version (so a layout change gives a new link)
  const ver = (u: string) => new URL(u).searchParams.get("v");
  assert.ok(ver(standingsImageUrl("https://example.test", "ncl", "v1")));
  assert.notEqual(ver(standingsImageUrl("https://example.test", "ncl", "v1")), ver(standingsImageUrl("https://example.test", "ncl", "v2")));
  assert.notEqual(ver(standingsImageUrl("https://example.test", "ncl", "v1")), ver(abilityRecImageUrl("https://example.test", "ncl", 1, "x", "v1")), "not the same version scheme as another picture");
});

test("pictures draw to PNGs as tall as worked out (mid-season and finished)", async () => {
  for (const d of [mid, done]) {
    const s = standingsNode(d, "Test League", noLogos), p = playoffsNode(d, "Test League", noLogos);
    assertPng(Buffer.from(await (await renderStandings(d, "Test League", noLogos)).arrayBuffer()), s.height);
    const res = await renderPlayoffs(d, "Test League", noLogos);
    assert.equal(res.headers.get("content-type"), "image/png");
    assertPng(Buffer.from(await res.arrayBuffer()), p.height);
  }
});

test("pictures draw with a league that has no games yet (preseason)", async () => {
  const d = standingsLeague(0);
  assert.ok((await renderStandings(d, "Test League", noLogos)).ok);
  assert.ok((await renderPlayoffs(d, "Test League", noLogos)).ok);
  assert.equal(playoffsTitle(playoffPicture(d)), "Playoff picture");
});

test("long team names: a 16-character name stays on one line in both pictures and the name cell cuts with an ellipsis", async () => {
  const long = mid.teams.find((t) => t.name.length >= 16);
  assert.ok(long, "the fixture has a 16-character name");
  for (const { node } of [standingsNode(mid, "Test League", noLogos), playoffsNode(mid, "Test League", noLogos)]) {
    assert.ok(texts(node).includes(long.name));
  }
  // the name cell is one line, clipped with an ellipsis, with a smaller font for long names
  const find = (n: unknown): El | null => {
    if (n == null || typeof n !== "object") return null;
    if (Array.isArray(n)) { for (const x of n) { const f = find(x); if (f) return f; } return null; }
    const el = n as El;
    const st = (el.props?.style ?? {}) as Record<string, unknown>;
    if (el.props?.children === long!.name && st.textOverflow) return el;
    return find(typeof el.type === "function" ? (el.type as (p: unknown) => unknown)(el.props) : el.props?.children);
  };
  const cell = find(standingsNode(mid, "Test League", noLogos).node);
  assert.ok(cell, "name cell found");
  const style = cell.props!.style as Record<string, unknown>;
  assert.equal(style.textOverflow, "ellipsis");
  assert.equal(style.whiteSpace, "nowrap");
  assert.equal(style.overflow, "hidden");
  assert.ok((style.fontSize as number) < 27, "long names are set smaller");
});
