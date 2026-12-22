// The public Rules page: which group each section lands in (ruleGroups.ts), the models it draws (rulesView.ts), the search
// (rulesSearch.ts) and who is given the store's items.
import { test } from "node:test";
import assert from "node:assert/strict";
import { groupForTitle, sectionGroup, type SectionGroup } from "../src/lib/league/ruleGroups";
import { checkRules, parseRules, presetRules, rulesVersion, saveRules } from "../src/lib/league/rules";
import { fromForm, templateOf, toForm } from "../src/lib/league/rulesForm";
import { leagueRulesPage, rulesPageBySlug, RULES_UNREAD_NOTE, STORE_SIGN_IN, type RulesLeague, type StoreRow } from "../src/lib/league/rulesLoad";
import { rulesToText, sectionAnchor } from "../src/lib/league/rulesText";
import { searchGroups } from "../src/lib/league/rulesSearch";
import { rulesView, TIMELINE, type RulesView, type ViewSection } from "../src/lib/league/rulesView";
import { SAVED_DOC, savedRules } from "./fixtures/savedRules";

const league = (settings: Record<string, unknown>): RulesLeague => ({ id: "l1", slug: "demo", name: "Demo League", settings });
const storeSettings = {
  discord: { guildId: "1" },
  storeTracker: { auditChannelId: "2", trackerChannelId: "3", seasonStarts: ["2026-01-01T00:00:00.000Z"] },
};
const ITEM: StoreRow = { name: "Secret Item", price: 5000, effect: "Does a thing", limit: "Limit: 1 per season" };

const viewOf = async (settings: Record<string, unknown>, seesStore = false) =>
  rulesView(await leagueRulesPage(league(settings), { seesStore, store: async () => [ITEM] }));
const sectionsOf = (v: RulesView) => v.groups.flatMap((g) => g.sections);
const section = (v: RulesView, title: string): ViewSection => sectionsOf(v).find((s) => s.title === title)!;
const groupOfSection = (v: RulesView, title: string) => v.groups.find((g) => g.sections.some((s) => s.title === title))?.key;

const NCL_GROUPS: Record<SectionGroup, string[]> = {
  game: ["Disconnections", "Offense Gameplay", "Offensive Play Calling", "Defense", "Special Teams", "4th Down Rules", "Mercy Rule", "Chew Clock"],
  roster: ["Roster and Salary Cap", "Cuts and Waivers", "Cutting and Re-signing", "Trading", "Position Changes", "Depth Chart/Formation Sub Rules", "Editing Players", "Scouts and Coordinators", "Skill Points"],
  abilities: ["Abilities"],
  stats: ["Stat Padding and Breakouts", "Playing the CPU"],
  conduct: ["General Settings and Playbooks", "Switching and Swapping Teams", "Communication and Scheduling", "Streaming", "Punishments", "Tickets"],
  store: ["Store Items (OTAs and more)", "Bulking Diet Plan", "Long Snapper School"],
  other: [],
};

test("a saved league's sections with no group are placed by their titles", () => {
  const expected = new Map(Object.entries(NCL_GROUPS).flatMap(([g, titles]) => titles.map((t) => [t, g])));
  assert.equal(expected.size, SAVED_DOC.sections.length);
  for (const s of SAVED_DOC.sections) assert.equal(groupForTitle(s.title), expected.get(s.title), s.title);
  assert.equal(groupForTitle("Quidditch"), "other");
});

test("every template section names the group its title would give it", () => {
  for (const s of presetRules("basic").sections) {
    assert.ok(s.group, s.title);
    assert.equal(s.group, groupForTitle(s.title), s.title);
  }
});

test("group: old documents parse unchanged, a chosen one is kept, an unknown one is dropped without an error", () => {
  assert.deepEqual(savedRules().sections, SAVED_DOC.sections);
  assert.ok(savedRules().sections.every((s) => !("group" in s)));
  const doc = { sections: [{ title: "Quidditch", body: "x", group: "game" }, { title: "Trading", body: "y", group: "nonsense" }, { title: "Defense", body: "z", group: 7 }] };
  const p = parseRules(doc);
  assert.ok(p.ok);
  assert.deepEqual(p.rules.sections, [{ title: "Quidditch", body: "x", group: "game" }, { title: "Trading", body: "y" }, { title: "Defense", body: "z" }]);
  assert.deepEqual(p.rules.sections.map(sectionGroup), ["game", "roster", "game"]);
  assert.deepEqual(rulesToText(p.rules).filter((s) => !s.checked).map((s) => s.group), ["game", "roster", "game"]);
});

test("group survives the editor's form and save, and the check of titles", () => {
  const f = toForm(presetRules("blank"));
  f.sections = [{ title: "  Quidditch ", body: "x", group: "conduct" }, { title: "Trading", body: "" }];
  const checked = checkRules(JSON.parse(JSON.stringify(fromForm(f))));
  assert.ok(checked.ok);
  assert.deepEqual(checked.rules.sections, [{ title: "Quidditch", body: "x", group: "conduct" }, { title: "Trading", body: "" }]);
  const settings: Record<string, unknown> = {};
  const saved = saveRules(settings, fromForm(f), rulesVersion(settings), false);
  assert.ok(saved.ok);
  assert.deepEqual(toForm(saved.rules).sections, saved.rules.sections);
  assert.equal(saved.rules.sections[0].group, "conduct");
});

test("a template saved before sections had groups still reads as that template", () => {
  const old = toForm(presetRules("standard"));
  old.sections = old.sections.map(({ title, body }) => ({ title, body }));
  assert.equal(templateOf(old), "standard");
  old.sections[0] = { ...old.sections[0], group: "other" };
  assert.equal(templateOf(old), null);
});

test("the saved league's page: grouped, and anchored where /rules links to", async () => {
  const v = await viewOf({ rules: structuredClone(SAVED_DOC) });
  assert.deepEqual(v.groups.map((g) => g.key), ["game", "roster", "abilities", "stats", "conduct", "store"]);
  assert.deepEqual(v.groups[1].sections.filter((s) => s.checked).map((s) => s.title), ["Position change limits", "Roster and cap limits", "Transaction limits"]);
  assert.equal(groupOfSection(v, "Ability limits"), "abilities");
  assert.equal(groupOfSection(v, "Game limits"), "stats");
  rulesToText(savedRules()).forEach((s, i) => assert.equal(section(v, s.title).id, sectionAnchor(s.title, i)));
  assert.equal(sectionsOf(v).length, rulesToText(savedRules()).length);
  assert.ok(sectionsOf(v).every((s) => s.tagged === s.checked));
});

test("the saved league's headline numbers", async () => {
  const v = await viewOf({ rules: structuredClone(SAVED_DOC) });
  assert.deepEqual(v.tiles.map((t) => [t.key, t.value]), [["roster", "53"], ["playCall", "80/20"], ["trades", "5"], ["positions", "Week 10"], ["catches", "50%"], ["points", "49"]]);
  assert.deepEqual((await viewOf({ rules: presetRules("blank") })).tiles, []);
});

test("the saved league's timeline", async () => {
  const { timeline } = await viewOf({ rules: structuredClone(SAVED_DOC) });
  assert.deepEqual(timeline.map((l) => l.key), ["positions", "cuts", "trades", "signings"]);
  const spans = Object.fromEntries(timeline.map((l) => [l.key, l.segments.map((s) => [s.from, s.to, s.state, s.what])]));
  const week11 = TIMELINE.week(11);
  assert.deepEqual(spans.positions, [[1, week11, "open", "Open"], [week11, TIMELINE.end, "closed", "Closed"]]);
  assert.deepEqual(spans.cuts, [
    [1, TIMELINE.week(1), "permit", "Permission: 85+ OVR or SS/XF"],
    [TIMELINE.week(1), week11, "permit", "Permission: 80+ OVR or SS/XF"],
    [week11, TIMELINE.end, "permit", "Every cut needs permission, no SS/XF cuts"],
  ]);
  assert.deepEqual(spans.trades, [[1, week11, "open", "Trades open"], [week11, TIMELINE.end, "closed", "No trades"]]);
  assert.deepEqual(spans.signings, [[TIMELINE.preseason, TIMELINE.week(1), "permit", "Keep at most 3"]]);
});

test("timeline: the NFL deadline gets no week of its own, and every lane stays on the season", async () => {
  const lanes = (await viewOf({ rules: presetRules("standard") })).timeline;
  const trades = lanes.find((l) => l.key === "trades")!.segments;
  assert.deepEqual(trades.map((s) => s.state), ["open", "deadline", "closed"]);
  assert.doesNotMatch(trades[1].what + trades[1].when, /\d/);
  assert.deepEqual((await viewOf({ rules: presetRules("blank") })).timeline, []);
  for (const last of [0, 1, 17, 18]) {
    const r = presetRules("strict");
    r.positions.lastWeek = r.cuts.lastWeek = last;
    r.trades.window = { on: true, lastWeek: last };
    for (const lane of (await viewOf({ rules: r })).timeline) {
      let end = 0;
      for (const s of lane.segments) {
        assert.ok(s.from >= Math.max(1, end) && s.to > s.from && s.to <= TIMELINE.end, `${lane.key} at Week ${last}: ${s.from}-${s.to}`);
        end = s.to;
      }
    }
  }
});

test("the saved league's diagrams: moves, stat limits and ability lists", async () => {
  const v = await viewOf({ rules: structuredClone(SAVED_DOC) });
  const positions = section(v, "Position change limits");
  assert.deepEqual(positions.moves!.map((m) => [m.from, m.both ? "<->" : "->", m.to, m.condition ?? "", m.approval ?? ""]), [
    ["OL", "<->", "OL", "", ""], ["LB", "<->", "LB", "", ""], ["EDGE", "<->", "EDGE", "", ""], ["S", "<->", "S", "", ""],
    ["DT", "->", "EDGE", "", ""], ["EDGE", "->", "DT", "WT ≥ 280", ""], ["S", "->", "CB", "WT ≤ 210", ""], ["CB", "->", "S", "AGE ≥ 30", ""],
    ["CB", "->", "S", "", "needs approval"],
  ]);
  assert.ok(positions.blocks.flatMap((b) => b.lines).every((l) => !l.startsWith("Allowed:")));

  const caps = section(v, "Game limits").caps!;
  assert.equal(caps.title, "Limits when playing the CPU");
  assert.deepEqual(caps.players.map((r) => r.max), [405, 5, 205, 205, 4, 4, 4]);
  assert.equal(caps.points, 49); // the team's score isn't a player's limit

  const abilities = section(v, "Ability limits");
  assert.equal(abilities.banned!.length, 9);
  const noteOf = (chips: { name: string; note?: string }[], name: string) => chips.find((c) => c.name === name)!.note;
  assert.equal(noteOf(abilities.banned!, "Bazooka"), "allowed if THP ≥ 96");
  assert.equal(noteOf(abilities.limited!, "Acrobat"), "per side");
  assert.equal(noteOf(abilities.limited!, "Edge Threat / Edge Threat Elite"), "shared");
  // the lists' "#" notes aren't rules, and don't leave the server
  assert.doesNotMatch(JSON.stringify(v), /# (Offense|Defense|OL)/);
});

test("a move line that can't be read is shown as written; the league's own padding lines aren't marked as checked", async () => {
  const r = presetRules("blank");
  r.positions.on = true;
  r.positions.changes = "QBs stay put\nDT -> EDGE";
  r.padding.text = "- No onside kicks when ahead.";
  const v = await viewOf({ rules: r });
  assert.deepEqual(section(v, "Position change limits").moves![0], { words: "QBs stay put" });
  const game = section(v, "Game limits");
  assert.equal(game.tagged, false);
  assert.deepEqual(game.manual, ["No onside kicks when ahead."]);
  assert.deepEqual(game.blocks, []);
});

test("signed-out visitors get no store items: a line asking them to sign in, and the catalog isn't read", async () => {
  let reads = 0;
  const store = async () => { reads++; return [ITEM]; };
  const lg = league({ ...storeSettings, rules: structuredClone(SAVED_DOC) });
  for (const opts of [{ store }, { store, seesStore: false }]) {
    const page = await leagueRulesPage(lg, opts);
    assert.equal(page.store, null);
    assert.equal(page.storeNote, STORE_SIGN_IN);
    const v = rulesView(page);
    assert.doesNotMatch(JSON.stringify(v), /Secret Item/);
    assert.equal(section(v, "Store Items (OTAs and more)").storeNote, STORE_SIGN_IN);
    assert.equal(section(v, "Store Items (OTAs and more)").store, undefined);
  }
  assert.equal(reads, 0);
  const v = rulesView(await leagueRulesPage(lg, { store, seesStore: true }));
  assert.deepEqual(section(v, "Store Items (OTAs and more)").store, [ITEM]);
  assert.equal(section(v, "Bulking Diet Plan").store, undefined);
});

test("a store catalog or rules that can't be read cost only that part of the page", async () => {
  const lg = league({ ...storeSettings, rules: structuredClone(SAVED_DOC) });
  const page = await leagueRulesPage(lg, { seesStore: true, store: async () => { throw new Error("down"); } });
  assert.equal(page.store, null);
  assert.ok(section(rulesView(page), "Store Items (OTAs and more)").blocks.length);
  const lost = await rulesPageBySlug("demo", {}, async () => { throw new Error("down"); });
  assert.equal(lost.note, RULES_UNREAD_NOTE);
  assert.ok(rulesView(lost).groups.length);
});

test("search keeps the matching sections and lines", async () => {
  const v = await viewOf({ rules: structuredClone(SAVED_DOC) }, true);
  assert.equal(searchGroups(v.groups, "  "), v.groups);
  const found = (q: string) => searchGroups(v.groups, q).flatMap((g) => g.sections);
  assert.deepEqual(found("quidditch"), []);
  // a title match keeps the whole section
  assert.deepEqual(found("chew clock").find((s) => s.title === "Chew Clock"), section(v, "Chew Clock"));
  // else only the matching lines, whatever the order of the words
  const onside = found("kicks onside");
  assert.deepEqual(onside.map((s) => s.title), ["Special Teams"]);
  assert.deepEqual(onside[0].blocks.flatMap((b) => b.lines), ["Onside kicks only when you're losing in the 4th quarter."]);
  // a line under a lead-in keeps the lead-in
  const depth = found("SubLB").find((s) => s.title.startsWith("Depth Chart"))!;
  assert.match(depth.blocks[0].lines[0], /only exceptions.*:$/);
  assert.equal(depth.blocks.length, 2);
  // chips, moves, table rows and store items are searched too
  assert.deepEqual(found("bazooka").find((s) => s.checked)!.banned!.map((c) => c.name), ["Bazooka"]);
  assert.equal(found("WT ≥ 280")[0].moves!.length, 1);
  assert.deepEqual(found("rushing yards").find((s) => s.title === "Game limits")!.caps, { title: "Limits when playing the CPU", players: [{ label: "Rushing yards", max: 205 }] });
  assert.deepEqual(found("secret")[0].store, [ITEM]);
});

test("search finds what's drawn instead of written by its headings and the words the drawing left out", async () => {
  const v = await viewOf({ ...storeSettings, rules: structuredClone(SAVED_DOC) }, true);
  const found = (q: string) => searchGroups(v.groups, q).flatMap((g) => g.sections);
  const all = sectionsOf(v);
  const banned = all.flatMap((s) => s.banned ?? []), limited = all.flatMap((s) => s.limited ?? []), moves = all.flatMap((s) => s.moves ?? []);
  assert.ok(banned.length && limited.length && moves.length);

  const abilities = found("abilities");
  assert.deepEqual(abilities.flatMap((s) => s.banned ?? []), banned);
  assert.deepEqual(abilities.flatMap((s) => s.limited ?? []), limited);
  for (const q of ["position changes", "allowed moves"]) assert.deepEqual(found(q).flatMap((s) => s.moves ?? []), moves, q);
  for (const q of ["tickets", "Secret Item", "5,000 tickets", "5000"]) assert.deepEqual(found(q).flatMap((s) => s.store ?? []), [ITEM], q);
  assert.deepEqual(found("throw power").flatMap((s) => s.banned ?? []).map((c) => c.name), ["Bazooka"]);
  assert.equal(found("per player").flatMap((s) => (s.caps ? s.caps.players : [])).length, 7);
  assert.equal(found("team scores").find((s) => s.caps)!.caps!.points, 49);
});

test("timeline: a segment too narrow for its words is marked, whatever week the rules end on", async () => {
  const marked = async (mutate: (r: ReturnType<typeof presetRules>) => void) => {
    const r = presetRules("strict");
    mutate(r);
    const lanes = (await viewOf({ rules: r })).timeline;
    for (const s of lanes.flatMap((l) => l.segments)) assert.equal(Boolean(s.narrow), s.to - s.from < 4, `${s.what} ${s.from}-${s.to}`);
    return Object.fromEntries(lanes.map((l) => [l.key, l.segments.filter((s) => s.narrow).map((s) => s.when)]));
  };
  // the playoffs alone, a single week, and the preseason's signing limit
  const late = await marked((r) => { r.positions.lastWeek = r.cuts.lastWeek = 18; });
  assert.deepEqual(late, { positions: ["Playoffs"], cuts: ["Playoffs"], trades: ["Playoffs"], signings: ["Preseason Week 1"] });
  const early = await marked((r) => { r.cuts.lastWeek = 1; });
  assert.deepEqual(early.cuts, ["Week 1"]);
});
