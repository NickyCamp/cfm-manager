// The public Rules page: which group each section lands in (ruleGroups.ts), the models it draws (rulesView.ts), the search
// (rulesSearch.ts) and who is given the store's items.
import { test } from "node:test";
import assert from "node:assert/strict";
import { groupForTitle, sectionGroup, type SectionGroup } from "../src/lib/league/ruleGroups";
import { checkRules, DEFAULT_RULES, parseRules, presetRules, rulesVersion, saveRules } from "../src/lib/league/rules";
import { fromForm, templateOf, toForm } from "../src/lib/league/rulesForm";
import { leagueRulesPage, rulesPageBySlug, RULES_UNREAD_NOTE, STORE_SIGN_IN, type RulesLeague, type StoreRow } from "../src/lib/league/rulesLoad";
import { rulesBlocks, rulesToText, sectionAnchor } from "../src/lib/league/rulesText";
import { boxed, searchGroups } from "../src/lib/league/rulesSearch";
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
const checksIn = (v: RulesView, title: string) => section(v, title).checks!;
/** Each card's lines from the settings, as listed (drawn ones are asked about by themselves). */
const listed = (v: RulesView, title: string) => (checksIn(v, title)?.blocks ?? []).flatMap((b) => b.lines);
const standalone = (v: RulesView) => sectionsOf(v).filter((s) => s.checked).map((s) => s.title);
const anchorsOf = (v: RulesView) => sectionsOf(v).flatMap((s) => [s.id, ...(s.aliases ?? [])]);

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

test("the saved league's page: one card a topic, grouped, and every /rules anchor still lands", async () => {
  const v = await viewOf({ rules: structuredClone(SAVED_DOC) });
  assert.deepEqual(v.groups.map((g) => g.key), ["game", "roster", "abilities", "stats", "conduct", "store"]);
  assert.deepEqual(standalone(v), []);
  assert.deepEqual(sectionsOf(v).map((s) => s.title).sort(), SAVED_DOC.sections.map((s) => s.title).sort());
  rulesToText(savedRules()).forEach((s, i) => {
    const anchor = sectionAnchor(s.title, i);
    assert.equal(anchorsOf(v).filter((a) => a === anchor).length, 1, s.title);
    if (!s.checked) assert.equal(section(v, s.title).id, anchor);
  });
  // an old anchor lands on the card that got the section's first line
  const aliasOf = (title: string) => section(v, title).aliases?.map((a) => a.replace(/^r\d+-/, ""));
  assert.deepEqual(aliasOf("Abilities"), ["ability-limits"]);
  assert.deepEqual(aliasOf("Position Changes"), ["position-change-limits"]);
  assert.deepEqual(aliasOf("Stat Padding and Breakouts"), ["game-limits"]);
  assert.deepEqual(aliasOf("Roster and Salary Cap"), ["roster-and-cap-limits"]);
  assert.deepEqual(aliasOf("Cuts and Waivers"), ["transaction-limits"]);
  // the written text stays as written, under the checked block
  assert.deepEqual(section(v, "Trading").blocks, rulesBlocks(rulesToText(savedRules()).find((s) => s.title === "Trading")!));
  assert.deepEqual(sectionsOf(v).filter((s) => s.checks).map((s) => s.title).sort(), [
    "Abilities", "Cuts and Waivers", "Cutting and Re-signing", "Editing Players", "Offensive Play Calling", "Playing the CPU",
    "Position Changes", "Roster and Salary Cap", "Skill Points", "Stat Padding and Breakouts", "Trading",
  ]);
});

test("each checked line goes to the written section on its topic", async () => {
  const r = savedRules();
  r.padding.blowout.on = r.padding.lateLead.on = true;
  r.padding.text = "- No onside kicks when ahead.";
  const v = await viewOf({ rules: r });
  const has = (title: string, ...lines: RegExp[]) => {
    assert.equal(listed(v, title).length, lines.length, `${title}: ${listed(v, title).join(" | ")}`);
    lines.forEach((l, i) => assert.match(listed(v, title)[i], l, title));
  };
  has("Roster and Salary Cap", /exactly 53 players/, /cap space/, /Preseason Week 1/);
  has("Cuts and Waivers", /offseason and preseason, cutting/, /Through Week 10, cutting/, /After Week 10, no cuts/);
  has("Trading", /start of free agency/, /per season/, /1st-round/, /traded for can't/, /traded away/);
  has("Cutting and Re-signing", /can't be re-signed/);
  has("Editing Players", /name changes/);
  has("Skill Points"); // nothing checks them, so they're listed apart
  has("Stat Padding and Breakouts", /10 or more catches/, /over the season/, /Passing touchdowns/, /win a game by more than/);
  has("Offensive Play Calling", /neither pass plays/);
  has("Playing the CPU");
  assert.ok(checksIn(v, "Playing the CPU").caps);
  // what nothing checks is listed apart from the box, without saying so twice
  const [lead, ...own] = checksIn(v, "Stat Padding and Breakouts").unchecked!;
  assert.match(lead, /late-lead aggression when ahead by 17 or more\.$/);
  assert.deepEqual(own, ["No onside kicks when ahead."]);
  assert.equal(checksIn(v, "Skill Points").unchecked!.length, 2);
  assert.equal(boxed(checksIn(v, "Skill Points")), false);
  assert.equal(boxed(checksIn(v, "Trading")), true);
  assert.doesNotMatch(JSON.stringify(sectionsOf(v).map((s) => s.checks?.blocks)), /not checked/i);
  // limits for every game aren't CPU limits
  r.padding.playerCaps.scope = "all";
  const every = await viewOf({ rules: r });
  assert.ok(checksIn(every, "Stat Padding and Breakouts").caps);
  assert.equal(section(every, "Playing the CPU").checks, undefined);
});

test("a topic with no written section keeps a card of its own, with /rules's title and anchor", async () => {
  // what a league with nothing saved gets: Basic's checks, nothing written
  assert.equal(DEFAULT_RULES.preset, "basic");
  const bare = await viewOf({});
  assert.deepEqual(standalone(bare), ["Position change limits", "Ability limits", "Game limits"]);
  assert.deepEqual(anchorsOf(bare).sort(), rulesToText(DEFAULT_RULES).map((s, i) => sectionAnchor(s.title, i)).sort());

  // the templates' generic sections take the lines on their topics
  assert.deepEqual(standalone(await viewOf({ rules: presetRules("basic") })), []);
  const standard = await viewOf({ rules: presetRules("standard") });
  assert.deepEqual(standalone(standard), ["Transaction limits"]); // Standard writes nothing on re-signing or skill points
  assert.deepEqual(listed(standard, "Transaction limits").map((l) => l.slice(0, 20)), ["A player you cut can"]);
  assert.deepEqual(checksIn(standard, "Transaction limits").unchecked!.map((l) => l.slice(0, 20)), ["From season 2, no pl", "From season 3, no pl"]);
  assert.equal(section(standard, "Transaction limits").id, sectionAnchor("Transaction limits", 4));
  assert.ok(sectionsOf(standard).every((s) => !s.aliases?.includes(sectionAnchor("Transaction limits", 4))));

  // a renamed section, or one put in another group, isn't matched
  const renamed = savedRules();
  renamed.sections.find((s) => s.title === "Trading")!.title = "Deals";
  renamed.sections.find((s) => s.title === "Cuts and Waivers")!.group = "conduct";
  const v = await viewOf({ rules: renamed });
  assert.deepEqual(standalone(v), ["Transaction limits"]);
  assert.equal(listed(v, "Transaction limits").length, 8);
  assert.equal(checksIn(v, "Transaction limits").unchecked, undefined); // the skill points are still in their own section
  assert.equal(section(v, "Deals").checks, undefined);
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
    [week11, TIMELINE.end, "permit", "No cuts (exceptions need OK), no SS/XF"],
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
  const positions = checksIn(v, "Position Changes");
  assert.deepEqual(positions.moves!.map((m) => [m.from, m.both ? "<->" : "->", m.to, m.condition ?? "", m.approval ?? ""]), [
    ["OL", "<->", "OL", "", ""], ["LB", "<->", "LB", "", ""], ["EDGE", "<->", "EDGE", "", ""], ["S", "<->", "S", "", ""],
    ["DT", "->", "EDGE", "", ""], ["EDGE", "->", "DT", "WT ≥ 280", ""], ["S", "->", "CB", "WT ≤ 210", ""], ["CB", "->", "S", "AGE ≥ 30", ""],
    ["CB", "->", "S", "", "needs approval"],
  ]);
  assert.ok(listed(v, "Position Changes").every((l) => !l.startsWith("Allowed:")));

  const caps = checksIn(v, "Playing the CPU").caps!;
  assert.equal(caps.title, "Limits when playing the CPU");
  assert.deepEqual(caps.players.map((r) => r.max), [405, 5, 205, 205, 4, 4, 4]);
  assert.equal(caps.points, 49); // the team's score isn't a player's limit

  const abilities = checksIn(v, "Abilities");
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
  assert.deepEqual(checksIn(v, "Position change limits").moves![0], { words: "QBs stay put" });
  const game = checksIn(v, "Game limits");
  assert.equal(boxed(game), false);
  assert.deepEqual(game.unchecked, ["No onside kicks when ahead."]);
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

const chipsOf = (cards: ViewSection[], list: "banned" | "limited") => cards.flatMap((c) => c.checks?.[list] ?? []);
const movesOf = (cards: ViewSection[]) => cards.flatMap((c) => c.checks?.moves ?? []);
const capsOf = (cards: ViewSection[]) => cards.find((c) => c.checks?.caps)?.checks!.caps;

test("search keeps the matching sections and lines", async () => {
  const v = await viewOf({ ...storeSettings, rules: structuredClone(SAVED_DOC) }, true);
  assert.equal(searchGroups(v.groups, "  "), v.groups);
  const found = (q: string) => searchGroups(v.groups, q).flatMap((g) => g.sections);
  assert.deepEqual(found("quidditch"), []);
  // a title match keeps the whole card
  assert.deepEqual(found("chew clock").find((s) => s.title === "Chew Clock"), section(v, "Chew Clock"));
  // else only the matching lines, whatever the order of the words
  const onside = found("kicks onside");
  assert.deepEqual(onside.map((s) => s.title), ["Special Teams"]);
  assert.deepEqual(onside[0].blocks.flatMap((b) => b.lines), ["Onside kicks only when you're losing in the 4th quarter."]);
  // a line under a lead-in keeps the lead-in
  const depth = found("SubLB").find((s) => s.title.startsWith("Depth Chart"))!;
  assert.match(depth.blocks[0].lines[0], /only exceptions.*:$/);
  assert.equal(depth.blocks.length, 2);
  // chips, moves, table rows and store items are searched too, in whichever card they are now
  assert.deepEqual(chipsOf(found("bazooka"), "banned").map((c) => c.name), ["Bazooka"]);
  assert.equal(movesOf(found("WT ≥ 280")).length, 1);
  assert.deepEqual(capsOf(found("rushing yards")), { title: "Limits when playing the CPU", players: [{ label: "Rushing yards", max: 205 }] });
  assert.deepEqual(found("secret")[0].store, [ITEM]);
  // a merged card with a matching written line only, or a matching checked line only, shows just that
  const approved = found("APPROVED console").find((s) => s.title === "Trading")!;
  assert.equal(approved.checks, undefined);
  assert.equal(approved.blocks.length, 1);
  const picks = found("hold 1st-round picks").find((s) => s.title === "Trading")!;
  assert.deepEqual(picks.blocks, []);
  assert.equal(picks.checks!.blocks[0].lines.length, 1);
});

test("sub-points reach the page nested, and search keeps the line one is under", async () => {
  const r = presetRules("blank");
  r.sections = [{ title: "Quidditch", body: "- Fourth down\n  - Exceptions: overtime\n  - One freebie\n- Onside only when losing" }];
  const v = await viewOf({ rules: r });
  assert.deepEqual(section(v, "Quidditch").blocks, [{ list: true, lines: ["Fourth down", "Onside only when losing"], subs: { 0: ["Exceptions: overtime", "One freebie"] } }]);
  const found = (q: string) => searchGroups(v.groups, q).flatMap((g) => g.sections).flatMap((s) => s.blocks);
  assert.deepEqual(found("freebie"), [{ list: true, lines: ["Fourth down"], subs: { 0: ["One freebie"] } }]);
  // the line itself brings everything under it
  assert.deepEqual(found("fourth"), [{ list: true, lines: ["Fourth down"], subs: { 0: ["Exceptions: overtime", "One freebie"] } }]);
  assert.deepEqual(found("onside"), [{ list: true, lines: ["Onside only when losing"] }]);
  assert.deepEqual(found("quidditch"), section(v, "Quidditch").blocks);
});

test("search finds what's drawn instead of written by its headings and the words the drawing left out", async () => {
  for (const settings of [{ ...storeSettings, rules: structuredClone(SAVED_DOC) }, {}]) {
    const v = await viewOf(settings, true);
    const found = (q: string) => searchGroups(v.groups, q).flatMap((g) => g.sections);
    const all = sectionsOf(v);
    assert.ok(chipsOf(all, "banned").length && chipsOf(all, "limited").length && movesOf(all).length);
    assert.deepEqual(chipsOf(found("abilities"), "banned"), chipsOf(all, "banned"));
    assert.deepEqual(chipsOf(found("abilities"), "limited"), chipsOf(all, "limited"));
    for (const q of ["position changes", "allowed moves"]) assert.deepEqual(movesOf(found(q)), movesOf(all), q);
    // the title /rules has them under
    assert.deepEqual(chipsOf(found("ability limits"), "limited"), chipsOf(all, "limited"));
    assert.deepEqual(chipsOf(found("throw power"), "banned").map((c) => c.name), ["Bazooka"]);
  }
  const v = await viewOf({ ...storeSettings, rules: structuredClone(SAVED_DOC) }, true);
  const found = (q: string) => searchGroups(v.groups, q).flatMap((g) => g.sections);
  for (const q of ["tickets", "Secret Item", "5,000 tickets", "5000"]) assert.deepEqual(found(q).flatMap((s) => s.store ?? []), [ITEM], q);
  assert.equal(capsOf(found("per player"))!.players.length, 7);
  assert.equal(capsOf(found("team scores"))!.points, 49);
});

test("a search that leaves only unchecked lines leaves no tagged box", async () => {
  const v = await viewOf({ rules: presetRules("standard") });
  const card = (q: string) => searchGroups(v.groups, q).flatMap((g) => g.sections).find((s) => s.title === "Transaction limits")!.checks!;
  const skill = card("unspent skill");
  assert.equal(skill.unchecked!.length, 2);
  assert.equal(boxed(skill), false);
  const resign = card("re-signed");
  assert.equal(boxed(resign), true);
  assert.equal(resign.unchecked, undefined);
});

test("timeline: a segment too narrow for its words is marked, whatever week the rules end on", async () => {
  const marked = async (mutate: (r: ReturnType<typeof presetRules>) => void) => {
    const r = presetRules("strict");
    mutate(r);
    const lanes = (await viewOf({ rules: r })).timeline;
    const segments = lanes.flatMap((l) => l.segments);
    for (const s of segments) assert.equal(Boolean(s.mark), s.to - s.from < 4, `${s.what} ${s.from}-${s.to}`);
    // each marker is its own letter, in the order they're read
    const marks = segments.flatMap((s) => s.mark ?? []);
    assert.deepEqual(marks, [..."ABCDEFGH"].slice(0, marks.length));
    return Object.fromEntries(lanes.map((l) => [l.key, l.segments.filter((s) => s.mark).map((s) => s.when)]));
  };
  // the playoffs alone, a single week, and the preseason's signing limit
  const late = await marked((r) => { r.positions.lastWeek = r.cuts.lastWeek = 18; });
  assert.deepEqual(late, { positions: ["Playoffs"], cuts: ["Playoffs"], trades: ["Playoffs"], signings: ["Preseason Week 1"] });
  const early = await marked((r) => { r.cuts.lastWeek = 1; });
  assert.deepEqual(early.cuts, ["Week 1"]);
});
