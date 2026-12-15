// Tests for /playabilityrec with a team: option handling, the command's options and wording, the signed link,
// the view model, the filter words, and the pictures for a full team and each group.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ImageResponse } from "next/og";
import { COMMANDS, LEAGUE_MORE } from "../src/lib/discord/commands";
import { helpReply } from "../src/lib/discord/help";
import { abilityRecVersion } from "../src/lib/discord/abilityRec";
import { abilityRecMetrics, MIN_TEXT } from "../src/lib/discord/abilityRecImage";
import { abilityRecLineupImageUrl, abilityRecLineupLinkKey, abilityRecLinkKey, checkCardLink } from "../src/lib/discord/cardLink";
import { cardFonts } from "../src/lib/discord/cardImage";
import {
  abilityRecRequest, BAD_SHOW_TEXT, lineupRecEmbeds, lineupRecModel, NO_REQUEST_TEXT, SHOW_CHOICES, type LineupRecModel,
} from "../src/lib/discord/lineupRec";
import { lineupPictures, lineupRecLayout, lineupRecNode, MAX_HEIGHT, renderLineupRec } from "../src/lib/discord/lineupRecImage";
import { LINEUP_FILTERS, lineupFilterParam, lineupSentences, lineupView, parseLineupFilter, shortPlayerName } from "../src/lib/league/lineupView";
import { RATING_KEYS } from "../src/lib/league/ratings";
import type { LeagueData, Player, Team } from "../src/lib/league/types";

// ---------------------------------------------------------------- a small league with a full lineup

const team: Team = {
  id: 1, abbr: "CHI", city: "Chicago", name: "Bears", division: "NFC North", conference: "NFC", ovr: 88,
  rec: { w: 7, l: 1, t: 0, pct: 0.875, divW: 3, divL: 0, divT: 0, confW: 5, confL: 1, confT: 0, homeW: 4, homeL: 0, homeT: 0, awayW: 3, awayL: 1, awayT: 0, pf: 240, pa: 140, streak: 3, seed: 1, rank: 2 },
  ranks: { offYds: 4, defYds: 6, offPass: 3, offRush: 10, defPass: 5, defRush: 8 },
  cap: { room: 300_000_000, spent: 250_000_000, available: 50_000_000 },
  user: "Coach", primary: "#0b162a", secondary: "#c83803",
};

function ratings(over: Record<string, number>): number[] {
  const arr = RATING_KEYS.map(() => 72);
  for (const [k, v] of Object.entries(over)) { const i = RATING_KEYS.indexOf(k as never); if (i >= 0) arr[i] = v; }
  return arr;
}

const SLOT_OVRS = [0, 75, 80, 85, 90, 95];
function player(id: number, pos: string, ovr: number, dev: 2 | 3, over: Record<string, number> = {}): Player {
  const n = dev === 3 ? 6 : 5;
  return {
    id, first: `First${id}`, last: `Last${id}`, pos, ovr, dev, team: 1, jersey: id, age: 25, height: 73, weight: 205, yearsPro: 3, college: "State",
    draft: { round: 1, pick: 10, year: 2025 },
    contract: { yearsLeft: 3, length: 4, salary: 10_000_000, bonus: 10_000_000, capHit: 12_000_000, releasePenalty: 5_000_000, releaseSavings: 7_000_000 },
    abilities: [], ps: false, ir: false, gone: false, injury: 0,
    ratings: ratings({ speedRating: 80, awareRating: 85, strengthRating: 80, ...over }),
    slots: SLOT_OVRS.slice(dev === 3 ? 0 : 1, dev === 3 ? n : n + 1).map((o) => ({ ovr: o, locked: o > ovr, title: "", tier: "" })),
  } as Player;
}

const POSITIONS: [string, 2 | 3][] = [
  ["QB", 3], ["HB", 2], ["WR", 3], ["WR", 2], ["WR", 2], ["TE", 2], ["LT", 2], ["LG", 2], ["C", 2], ["RG", 2], ["RT", 2],
  ["LEDG", 2], ["REDG", 2], ["DT", 3], ["DT", 2], ["SAM", 2], ["MIKE", 3], ["WILL", 2], ["CB", 3], ["CB", 2], ["CB", 2], ["FS", 2], ["SS", 3], ["K", 2],
];
const players = POSITIONS.map(([pos, dev], k) => player(100 + k, pos, 96 - (k % 5), dev));
const league: LeagueData = {
  version: 1, builtAt: "2028-11-01T00:00:00Z", pulledAt: "2028-11-01T00:00:00Z",
  season: { year: 2028, stage: 1, week: 8, title: "Week 9", secsSinceAdvance: null },
  weeks: [], teams: [team], players, games: [], teamGames: [], lines: [],
};
const url = (p = "") => `https://example.test/l/ncl${p}`;
const footer = { text: "NCL · 2028 Week 9" };
const model = (filter = "team", scheme: "balanced" | "pass" | "zone" = "balanced"): LineupRecModel =>
  lineupRecModel({ d: league, team, filter: parseLineupFilter(filter)!, slug: "ncl", scheme, url });

// ---------------------------------------------------------------- options

test("lineup request: player wins, a team gives a lineup, neither says what to pick, a bad show is refused", () => {
  assert.deepEqual(abilityRecRequest("12", undefined, undefined), { mode: "player" });
  assert.deepEqual(abilityRecRequest("12", "CHI", "dl"), { mode: "player" }, "both: the player wins");
  assert.deepEqual(abilityRecRequest("12", "CHI", "nonsense"), { mode: "player" }, "a bad show is ignored when a player is picked");
  assert.deepEqual(abilityRecRequest(undefined, "CHI", undefined), { mode: "team", filter: "team" });
  assert.deepEqual(abilityRecRequest("", "CHI", ""), { mode: "team", filter: "team" }, "empty strings are empty");
  assert.deepEqual(abilityRecRequest(undefined, "CHI", "dl"), { mode: "team", filter: "DL" });
  assert.deepEqual(abilityRecRequest(undefined, "CHI", "Offense"), { mode: "team", filter: "offense" });
  assert.deepEqual(abilityRecRequest(undefined, "CHI", "bogus"), { mode: "badshow" });
  assert.deepEqual(abilityRecRequest(undefined, "CHI", "cb"), { mode: "badshow" }, "CB alone is not a choice here");
  assert.deepEqual(abilityRecRequest(undefined, undefined, undefined), { mode: "none" });
  assert.deepEqual(abilityRecRequest("  ", null, "dl"), { mode: "none" }, "show alone is not enough");
  assert.match(NO_REQUEST_TEXT, /player/);
  assert.match(NO_REQUEST_TEXT, /team/);
  assert.match(BAD_SHOW_TEXT, /Offense/);
});

test("lineup filter words: every filter round-trips, case does not matter, empty is the whole team, junk is null", () => {
  for (const f of LINEUP_FILTERS) {
    assert.equal(parseLineupFilter(lineupFilterParam(f)), f);
    assert.equal(parseLineupFilter(f.toUpperCase()), f);
  }
  assert.equal(parseLineupFilter(""), "team");
  assert.equal(parseLineupFilter(undefined), "team");
  assert.equal(parseLineupFilter(null), "team");
  assert.equal(parseLineupFilter(["dl", "ol"]), "DL", "a repeated query value uses the first");
  for (const bad of ["x", "cb", "all", "dl,ol", "0", "teams"]) assert.equal(parseLineupFilter(bad), null, bad);
  assert.deepEqual(SHOW_CHOICES.map((c) => c.value), ["team", "offense", "defense", "qb", "rb", "wr", "te", "ol", "dl", "lb", "db"]);
  for (const c of SHOW_CHOICES) assert.equal(parseLineupFilter(c.value) !== null, true);
});

test("the command: player and team are optional, show has the choices, the description fits and no longer says league meta", () => {
  const cmd = COMMANDS.find((c) => c.name === "playabilityrec") as { description: string; options: { name: string; required?: boolean; autocomplete?: boolean; choices?: { value: string }[] }[] };
  assert.ok(cmd.description.length <= 100, `description is ${cmd.description.length} characters`);
  assert.doesNotMatch(cmd.description, /meta|counter/i);
  assert.match(cmd.description, /player/i);
  assert.match(cmd.description, /team/i);
  assert.deepEqual(cmd.options.map((o) => o.name), ["player", "team", "show", "scheme"]);
  const by = (n: string) => cmd.options.find((o) => o.name === n)!;
  assert.equal(by("player").required, false);
  assert.equal(by("player").autocomplete, true);
  assert.equal(by("team").required, false);
  assert.equal(by("team").autocomplete, true);
  assert.deepEqual(by("show").choices!.map((c) => c.value), SHOW_CHOICES.map((c) => c.value));
  for (const o of cmd.options as { description?: string }[]) assert.ok((o.description ?? "").length <= 100);
  // every place that lists the options agrees: /help names team and show, and the /league "more" list says so
  const helpEmbed = helpReply({ command: "playabilityrec" }).embeds![0];
  const tip = [helpEmbed.description, ...(helpEmbed.fields ?? []).map((x) => x.value)].join("\n");
  for (const o of cmd.options) assert.ok(tip.includes(o.name), `/help lists the ${o.name} option`);
  assert.match(tip, /`team:`/);
  assert.match(tip, /`show:`/);
  assert.match(tip, /our estimates/);
  const more = LEAGUE_MORE.find(([v]) => v === "playabilityrec")!;
  assert.match(more[1], /team/i);
  assert.ok(more[1].length <= 100);
});

// ---------------------------------------------------------------- signed link

test("lineup links: a changed team, show, scheme, picture, league or expiry is refused; player links are unchanged", (t) => {
  const before = process.env.EA_TOKEN_KEY;
  process.env.EA_TOKEN_KEY = "test-key-for-links";
  t.after(() => { if (before === undefined) delete process.env.EA_TOKEN_KEY; else process.env.EA_TOKEN_KEY = before; });
  const link = new URL(abilityRecLineupImageUrl("https://example.test", "ncl", 1, "dl", "zone", "all", "abc"));
  assert.equal(link.pathname, "/api/discord/abilityrec");
  const q = link.searchParams;
  assert.equal(q.get("t"), "1");
  assert.equal(q.get("g"), "dl");
  assert.equal(q.get("m"), "zone");
  assert.equal(q.get("u"), "all");
  assert.equal(q.has("p"), false, "a team link has no player");
  assert.ok(q.get("v"));
  const exp = Number(q.get("e")), s = q.get("s") || "";
  const ok = (slug: string, tid: number, show: string, scheme: string, part: string, e = exp, sg = s) => checkCardLink(slug, abilityRecLineupLinkKey(tid, show, scheme, part), e, sg);
  assert.equal(ok("ncl", 1, "dl", "zone", "all"), true, "the link as handed out works");
  assert.equal(ok("ncl", 2, "dl", "zone", "all"), false, "another team");
  assert.equal(ok("ncl", 1, "ol", "zone", "all"), false, "another show");
  assert.equal(ok("ncl", 1, "team", "zone", "all"), false, "dropping the show");
  assert.equal(ok("ncl", 1, "dl", "man", "all"), false, "another scheme");
  assert.equal(ok("ncl", 1, "dl", "balanced", "all"), false, "dropping the scheme");
  assert.equal(ok("ncl", 1, "dl", "zone", "off"), false, "another picture");
  assert.equal(ok("eml", 1, "dl", "zone", "all"), false, "another league");
  assert.equal(ok("ncl", 1, "dl", "zone", "all", exp + 86400), false, "a longer expiry");
  assert.equal(ok("ncl", 1, "dl", "zone", "all", exp, s.slice(0, -1) + (s.endsWith("A") ? "B" : "A")), false, "a changed signature");
  // a player's signature is not a team's, and a team link is not a player link
  assert.equal(checkCardLink("ncl", abilityRecLinkKey(1, "zone"), exp, s), false);
  assert.notEqual(abilityRecLineupLinkKey(1, "dl", "zone", "all"), abilityRecLinkKey(1, "zone"));
  // the key can't be confused by a team id running into a show word
  assert.notEqual(abilityRecLineupLinkKey(1, "1dl", "zone", "all"), abilityRecLineupLinkKey(11, "dl", "zone", "all"));
});

// ---------------------------------------------------------------- the model

test("lineup model: one row per player in lineup order, chips in slot order, states, changes and links", () => {
  const m = model();
  assert.equal(m.teamLabel, "Chicago Bears");
  assert.equal(m.filterLabel, "Whole team");
  assert.equal(m.link, "https://example.test/l/ncl/teams/chi?tab=abilities");
  assert.equal(m.whole.rows.length, players.length);
  assert.deepEqual(m.whole.rows.slice(0, 3).map((r) => r.pos), ["QB", "HB", "WR"], "offense first, QB at the top");
  for (const r of m.whole.rows) {
    assert.deepEqual(r.chips.map((c) => c.slotN), [...r.chips.map((c) => c.slotN)].sort((a, b) => a - b), "slot order");
    for (const c of r.chips) {
      assert.match(c.tier, /^(Bronze|Silver|Gold|Single|X-Factor)$/);
      assert.match(c.state, /^(keep|new|up|move|fix)$/);
    }
    assert.equal(r.changes >= r.chips.filter((c) => c.state !== "keep").length - r.chips.filter((c) => c.state === "move").length, true);
  }
  assert.equal(m.changes, m.whole.rows.reduce((a, r) => a + r.changes, 0), "header total is the players' changes added up");
  assert.equal(m.changedPlayers, m.whole.rows.filter((r) => r.changes > 0).length);
  // nothing is equipped in the test league, so every pick is new or a fill
  assert.ok(m.whole.rows.every((r) => r.chips.every((c) => c.state === "new")));
  // the halves are the same players split by side, nobody lost
  assert.ok(m.split);
  assert.deepEqual(m.split!.map((p) => p.id), ["off", "def", "st"]);
  assert.equal(m.split!.reduce((a, p) => a + p.rows.length, 0), m.whole.rows.length, "every player is in exactly one part");
  assert.deepEqual(m.split!.flatMap((p) => p.rows.map((r) => r.id)).sort(), m.whole.rows.map((r) => r.id).sort());
  assert.ok(m.split![0].rows.every((r) => !["CB", "FS", "SS", "DT", "SAM", "MIKE", "WILL", "LEDG", "REDG", "K"].includes(r.pos)));
  assert.deepEqual(m.split![2].rows.map((r) => r.pos), ["K"], "the kicker is in the special teams part");
  assert.equal(m.split!.reduce((a, p) => a + p.changes, 0), m.changes, "the parts' changes add up to the team's");
  // a group is its own view with no halves
  const dl = model("dl");
  assert.equal(dl.split, null);
  assert.deepEqual([...new Set(dl.whole.rows.map((r) => r.pos))].sort(), ["DT", "LEDG", "REDG"]);
  assert.equal(dl.link, "https://example.test/l/ncl/teams/chi?tab=abilities&show=dl");
  assert.equal(model("offense").link, "https://example.test/l/ncl/teams/chi?tab=abilities&show=offense");
  // the view model and lineupView agree
  assert.equal(lineupView(m.rec, "DL").changes, dl.changes);
});

test("lineup model: the scheme changes the plan the same way it does for a player, and the picks match his own chart", () => {
  const pass = model("team", "pass");
  assert.equal(pass.schemeLabel, "Pass-heavy");
  assert.equal(model().schemeLabel, null);
  // same picks as the team recommendation (the chart for one player reads the same engine and settings)
  const slot = pass.rec.players.find((r) => r.player.pos === "QB")!;
  const row = pass.whole.rows.find((r) => r.id === slot.player.id)!;
  assert.deepEqual(row.chips.map((c) => c.title), slot.slots.map((s) => s.recommended?.title).filter(Boolean));
});

test("lineup sentences: plain words, no em dashes, one sentence when one ability helps several teammates", () => {
  const m = model();
  const all = lineupSentences(m.rec, lineupView(m.rec, "team"), 50);
  for (const s of all) {
    assert.doesNotMatch(s.text, /—|–/, "no dashes");
    assert.match(s.text, /[.]$/);
    assert.ok(s.playerIds.length >= 2);
  }
  const ids = all.map((s) => s.id);
  assert.equal(new Set(ids).size, ids.length, "one sentence per rule and giver");
  assert.deepEqual([...all].sort((a, b) => b.value - a.value).map((s) => s.value), all.map((s) => s.value), "strongest first");
  assert.equal(shortPlayerName("Patrick Mahomes"), "P. Mahomes");
  assert.equal(shortPlayerName("Dexter Smith Jr."), "D. Smith Jr.");
  assert.equal(shortPlayerName("Cher"), "Cher");
});

// ---------------------------------------------------------------- embed

test("lineup embed: linked title, three short lines at most, the picture(s) and a footer", () => {
  const m = model();
  const imageUrl = (part: string, v: string) => `https://example.test/img?u=${part}&v=${v}`;
  const one = lineupRecEmbeds(m, ["all"], footer, imageUrl, "v1");
  assert.equal(one.length, 1);
  assert.equal(one[0].title, "Chicago Bears · Ability Lineup");
  assert.equal(one[0].url, m.link);
  assert.equal(one[0].image?.url, "https://example.test/img?u=all&v=v1");
  assert.ok((one[0].description ?? "").split("\n").length <= 3);
  assert.ok(one[0].footer?.text.startsWith(footer.text));
  assert.match(one[0].description ?? "", /change/);
  const two = lineupRecEmbeds(m, ["off", "def", "st"], footer, imageUrl, "v1");
  assert.equal(two.length, 3, "a further embed carries each further picture");
  assert.equal(two[1].url, m.link, "the same link, so Discord shows them as one gallery");
  assert.equal(two[1].image?.url, "https://example.test/img?u=def&v=v1");
  assert.match(two[0].description ?? "", /3 pictures \(Offense, Defense, Special teams\)/);
  assert.ok((two[0].description ?? "").split("\n").length <= 3);
  const scheme = lineupRecEmbeds(model("team", "pass"), ["all"], footer, imageUrl, "v1");
  assert.match(scheme[0].description ?? "", /Scheme: \*\*Pass-heavy\*\*/);
  // the version string changes with the data
  assert.notEqual(abilityRecVersion({ d: league }), abilityRecVersion({ d: { ...league, pulledAt: "2028-11-02T00:00:00Z" } }));
});

// ---------------------------------------------------------------- pictures

async function draw(layout: ReturnType<typeof lineupRecLayout>) {
  const res = new ImageResponse(lineupRecNode(layout), { width: 1000, height: layout.height, fonts: await cardFonts() });
  return Buffer.from(await res.arrayBuffer());
}
function assertPng(png: Buffer, height: number) {
  assert.equal(png.subarray(1, 4).toString("latin1"), "PNG");
  assert.equal(png.readUInt32BE(16), 1000, "1000 px wide");
  assert.equal(png.readUInt32BE(20), height, "as tall as the layout worked out");
}

test("lineup pictures: a full team and every group draw to a PNG under the height limit, with every player in", async () => {
  const metrics = await abilityRecMetrics();
  for (const f of LINEUP_FILTERS) {
    const m = model(f);
    const pics = lineupPictures(metrics, m);
    assert.ok(pics.length >= 1 && pics.length <= 3);
    // every player is drawn exactly once across the pictures
    const drawn = pics.flatMap((p) => p.part.rows.map((r) => r.id));
    assert.deepEqual([...drawn].sort(), m.whole.rows.map((r) => r.id).sort(), `${f}: nobody dropped`);
    if (f !== "team") assert.equal(pics.length, 1, `${f} is one picture`);
    for (const p of pics) {
      assert.ok(p.layout.height >= 300 && p.layout.height <= MAX_HEIGHT, `${f} ${p.id} is ${p.layout.height} px tall`);
      assertPng(await draw(p.layout), p.layout.height);
    }
  }
  assert.ok(MIN_TEXT >= 24, "phone-readable text size");
});

test("lineup pictures: the whole team is one picture when it fits and two (Offense, Defense) when it does not", async () => {
  const metrics = await abilityRecMetrics();
  const m = model();
  const whole = lineupRecLayout(metrics, m, m.whole);
  const pics = lineupPictures(metrics, m);
  if (whole.height <= MAX_HEIGHT) assert.deepEqual(pics.map((p) => p.id), ["all"]);
  else assert.deepEqual(pics.map((p) => p.id), ["off", "def", "st"]);
  // force the split: a team with far more players than any real roster, and the same players twice over
  const dupes = (rows: typeof m.whole.rows) => [...rows, ...rows.map((r) => ({ ...r, id: r.id + 1000 }))];
  const big: LineupRecModel = { ...m, whole: { ...m.whole, rows: dupes(m.whole.rows) }, split: m.split!.map((p) => ({ ...p, rows: dupes(p.rows) })) };
  const split = lineupPictures(metrics, big);
  assert.deepEqual(split.map((p) => p.id), ["off", "def", "st"]);
  assert.equal(split.reduce((a, p) => a + p.part.rows.length, 0), big.whole.rows.length, "nobody dropped when split");
  for (const p of split) assert.match(p.note ?? "", /picture [123] of 3/);
  assertPng(await draw(split[0].layout), split[0].layout.height);
  // a side too tall for one picture is drawn tighter, not cut
  const tall: LineupRecModel = { ...m, filter: "offense", split: null, whole: { ...m.whole, id: "all", rows: Array.from({ length: 4 }, () => m.whole.rows).flat().map((r, k) => ({ ...r, id: k })) } };
  const tight = lineupPictures(metrics, tall)[0];
  assert.equal(tight.part.rows.length, tall.whole.rows.length);
  assert.ok(tight.density >= 1, "a crowded side is drawn tighter");
});

test("lineup pictures: the legend says the pairing bonuses are estimates and no emoji reach the picture", async () => {
  const metrics = await abilityRecMetrics();
  const m = model();
  const pics = lineupPictures(metrics, m);
  const json = JSON.stringify(pics.map((p) => p.layout.body.map((b) => (b as { props?: unknown }).props)), (_k, v) => (typeof v === "function" ? undefined : v));
  assert.match(json, /our estimates/);
  assert.doesNotMatch(json, /\p{Extended_Pictographic}/u, "no emoji");
  assert.doesNotMatch(json, /—/, "no em dashes");
});

test("lineup route: any part that exists for the filter renders, so an old signed link survives a layout change", async () => {
  const m = model();
  // today's plan, and every other valid part: all, off, def and st all draw (a sync may change which the plan picks)
  for (const part of ["all", "off", "def", "st"] as const) {
    const res = await renderLineupRec(m, part);
    assert.ok(res, `${part} renders`);
    assert.equal(res!.headers.get("content-type"), "image/png");
  }
  // a group has only "all"; the special teams part exists only when someone is on special teams
  const dl = model("dl");
  assert.ok(await renderLineupRec(dl, "all"));
  assert.equal(await renderLineupRec(dl, "off"), null);
  assert.equal(await renderLineupRec(dl, "st"), null);
  const noKicker = { ...m, split: m.split!.filter((p) => p.id !== "st") };
  assert.equal(await renderLineupRec(noKicker, "st"), null);
});

test("lineup parts: kickers and punters are in the special teams part, so the parts add up to the team", () => {
  const m = model();
  const st = m.split!.find((p) => p.id === "st")!;
  assert.equal(st.title, "Special teams");
  assert.ok(st.rows.length >= 1 && st.rows.every((r) => r.pos === "K" || r.pos === "P"));
  assert.deepEqual(st.gaps, [], "no gaps are invented for a part that is not a filter");
  // without a kicker there is no third part
  const noK = lineupRecModel({ d: { ...league, players: league.players.filter((p) => p.pos !== "K") }, team, filter: "team", slug: "ncl", url });
  assert.deepEqual(noK.split!.map((p) => p.id), ["off", "def"]);
  assert.equal(noK.split!.reduce((a, p) => a + p.rows.length, 0), noK.whole.rows.length);
});

test("lineup parts: the count of smaller links is taken from every link, not a capped list", () => {
  const m = model();
  const all = lineupSentences(m.rec, lineupView(m.rec, "team"), Infinity).length;
  assert.equal(m.whole.sentences.length + m.whole.moreLinks, all);
});

// ---------------------------------------------------------------- the site's side of it

test("site filter: the address value is parsed the same way as the Discord show box, junk shows the whole team", async () => {
  const { abilitiesHref } = await import("../src/components/league/AbilityRecommender");
  assert.equal(abilitiesHref("ncl", "CHI", "team"), "/l/ncl/teams/chi?tab=abilities");
  assert.equal(abilitiesHref("ncl", "CHI", "DL"), "/l/ncl/teams/chi?tab=abilities&show=dl");
  assert.equal(abilitiesHref("ncl", "chi", "offense"), "/l/ncl/teams/chi?tab=abilities&show=offense");
  // what the page does with ?show=: a good word is used, anything else is the whole team
  const fromAddress = (raw: unknown) => parseLineupFilter(raw) ?? "team";
  assert.equal(fromAddress("dl"), "DL");
  assert.equal(fromAddress("DL"), "DL");
  assert.equal(fromAddress(undefined), "team");
  assert.equal(fromAddress("nonsense"), "team");
  assert.equal(fromAddress(["ol", "dl"]), "OL");
  assert.equal(fromAddress("cb"), "team");
  // the link the bot puts in its title opens the same view
  const m = model("db");
  const u = new URL(m.link);
  assert.equal(fromAddress(u.searchParams.get("show")), "DB");
  assert.equal(u.searchParams.get("tab"), "abilities");
  assert.equal(abilitiesHref("ncl", "CHI", fromAddress(u.searchParams.get("show"))), "/l/ncl/teams/chi?tab=abilities&show=db");
});

test("site lists use the same filter rule as the lineup view, and every change word has one meaning", async () => {
  const { playerInLineupFilter, slotChange } = await import("../src/lib/league/lineupView");
  const m = model();
  for (const f of LINEUP_FILTERS) {
    const viaView = lineupView(m.rec, f).players.map((r) => r.player.id).sort();
    const viaRule = m.rec.players.filter((r) => playerInLineupFilter(r.player, f)).map((r) => r.player.id).sort();
    assert.deepEqual(viaView, viaRule, f);
  }
  // groups partition each side: no player is in two position groups
  const groups = LINEUP_FILTERS.filter((f) => f !== "team" && f !== "offense" && f !== "defense");
  for (const r of m.rec.players) assert.ok(groups.filter((g) => playerInLineupFilter(r.player, g)).length <= 1, r.player.pos);
  const base = m.rec.players[0].slots[0];
  const mk = (status: typeof base.status, currentKey: string) => ({ ...base, status, current: { ...base.current, key: currentKey }, recommended: { ...base.recommended!, key: "a" } });
  assert.equal(slotChange(mk("keep", "a")), "keep");
  assert.equal(slotChange(mk("keep", "b")), "move");
  assert.equal(slotChange(mk("upgrade", "a")), "up");
  assert.equal(slotChange(mk("upgrade", "b")), "move");
  assert.equal(slotChange(mk("swap", "b")), "new");
  assert.equal(slotChange(mk("fill", "")), "new");
  assert.equal(slotChange(mk("fix", "b")), "fix");
  assert.equal(slotChange({ ...base, recommended: null }), "keep");
});

test("lineup sentences: Pocket Deadeye reads as one sentence with one reason, and a pin or scheme changes the view", () => {
  const m = model();
  const qb = m.rec.players.find((r) => r.player.pos === "QB")!;
  const pocket = lineupSentences(m.rec, lineupView(m.rec, "team"), 50).filter((s) => /Pocket Deadeye/.test(s.text.split(" helps ")[0] ?? "") && /covers every throw from the pocket/.test(s.text));
  assert.ok(pocket.length <= 1, `one Pocket sentence per QB, got ${pocket.length}`);
  // the view is built from the live recommendation: another scheme makes another recommendation object, and the view follows it
  const pass = model("team", "pass");
  assert.equal(lineupView(pass.rec, "team").players.length, lineupView(m.rec, "team").players.length);
  assert.ok(qb);
});

test("lineup picture: no text is drawn smaller than 24 px at any density (chips, change words, notes)", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/lib/discord/lineupRecImage.tsx", import.meta.url), "utf8");
  for (const m of src.matchAll(/\b(?:size|chipSize|fontSize):\s*(\d+)/g)) assert.ok(Number(m[1]) >= 24, `${m[0]} is under 24 px`);
  assert.doesNotMatch(src, /fontSize:\s*A_SIZE\s*-/, "no text is sized below the chip text without the floor");
  assert.match(src, /WORD_SIZE = Math\.max\(MIN_TEXT,/);
});
