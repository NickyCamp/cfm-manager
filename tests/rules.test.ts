// The league's rules in words (rulesText.ts), the Rules editor's form (rulesForm.ts) and /rules in Discord with its pictures
// (rulesImage.tsx).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { RulesView } from "../src/components/league/RulesView";
import { COMMANDS } from "../src/lib/discord/commands";
import { autocomplete, runCommand, type Interaction } from "../src/lib/discord/handlers";
import { helpReply } from "../src/lib/discord/help";
import { rulesChoices, rulesCmd, sectionEmbeds, type RulesEnv } from "../src/lib/discord/rulesCommand";
import { cardFonts } from "../src/lib/discord/cardImage";
import { woffMetrics, wrapCount } from "../src/lib/discord/fontMetrics";
import { noOrphan, renderRulesPicture, RULES_MAX_H, RULES_MAX_PAGES, RULES_REST, rulesOverviewPictures, rulesSectionPictures } from "../src/lib/discord/rulesImage";
import type { Message } from "../src/lib/discord/api";
import { checkRules, parseRules, presetRules, RULE_PRESETS, rulesFrom, rulesVersion, saveRules, toAuditRules, type LeagueRules, type PresetKey } from "../src/lib/league/rules";
import { basePreset, formErrors, fromForm, groupState, indentLines, resetGroup, RULE_GROUPS, templateOf, toForm } from "../src/lib/league/rulesForm";
import { leagueRulesPage, leagueRulesText, RULES_AUDIT_NOTE, RULES_DEFAULT_NOTE, RULES_UNREAD_NOTE, rulesPageBySlug, STORE_SIGN_IN, storeLines, storeVisible, type RulesLeague } from "../src/lib/league/rulesLoad";
import { nestLines, rulesBlocks, rulesToText, sectionAnchor } from "../src/lib/league/rulesText";
import { cardsOrPlain } from "../src/lib/league/rulesCards";
import { rulesView } from "../src/lib/league/rulesView";
import { searchGroups } from "../src/lib/league/rulesSearch";
import { defaultKneelChart, kneelTime } from "../src/lib/league/kneelChart";
import { DEFAULT_CATALOG } from "../src/lib/store/catalogDoc";
import { SAVED_DOC, savedRules } from "./fixtures/savedRules";

(globalThis as { React?: unknown }).React = React; // the page's component is compiled for a global one here

const linesOf = (r: LeagueRules) => rulesToText(r).filter((s) => s.checked).flatMap((s) => s.lines);
const blankWith = (mutate: (r: LeagueRules) => void) => { const r = presetRules("blank"); mutate(r); return r; };

// ---------- in words ----------

/** Every check on its own: turning it on (on top of Blank) is what puts its line there. */
const CHECKS: [string, (r: LeagueRules) => void, RegExp][] = [
  ["banned", (r) => { r.abilities.banned = { on: true, text: "Omaha\nBazooka unless THP 96\nBackyard*" }; }, /^Banned abilities: Omaha, Bazooka \(allowed only if he has 96 throw power or higher\), any ability starting with "Backyard"\.$/],
  ["limited", (r) => { r.abilities.limited = { on: true, text: "Lurker / Lurk Artist\nAcrobat (per side)" }; }, /^Limited abilities, at most 1 of each per team: Lurker or Lurk Artist \(counted together\)\.$/m],
  ["team caps", (r) => { r.abilities.teamCaps = { on: true, total: 30, perTier: { "X-Factor": 1 }, perSide: { offense: 12, defense: null } }; }, /^A team may have at most 1 X-Factor ability\.$/m],
  ["duplicates", (r) => { r.abilities.duplicates = { on: true, max: 2, scope: "side" }; }, /at most 2 times per side of the ball/],
  ["positions", (r) => { r.positions.on = true; r.positions.changes = "# notes\nOL <-> OL\nEDGE -> DT if WT >= 280\nCB -> S (needs approval)"; }, /^Allowed: EDGE to DT if he weighs 280 lbs or more\.$/m],
  ["elite once", (r) => { r.positions.on = true; r.positions.eliteOnce = true; }, /only once per season/],
  ["re-sign stage", (r) => { r.positions.on = true; r.positions.resignStage = { on: true, eliteBlockedIfMovedEarlier: true }; }, /re-sign stage, which lasts/],
  ["move back", (r) => { r.positions.on = true; r.positions.moveBack = { on: true, requireRules: true, newArrivalException: true }; }, /before his new team plays/],
  ["long snapper", (r) => { r.positions.on = true; r.positions.longSnapper.on = true; }, /long snapper/],
  ["catches in a game", (r) => { r.games.catchGame.on = true; }, /^No player may have 10 or more catches and more than 50% of his team's catches in a game\.$/],
  ["season catches", (r) => { r.games.seasonCatch.on = true; }, /more than 40% of his team's catches over the season/],
  ["TD split", (r) => { r.games.tdSplit.on = true; }, /at most 80%/],
  ["play calling", (r) => { r.games.playCall.on = true; }, /nor runs may be more than 80%/],
  ["winning margin", (r) => { r.padding.blowout.on = true; }, /more than 35 points/],
  ["stat limits", (r) => { r.padding.playerCaps = { on: true, scope: "vsCpuPlayed", caps: { passYds: 405, ints: 4 }, teamPoints: null }; }, /^When playing the CPU, each player may have at most 405 passing yards and 4 interceptions\.$/],
  ["points limit", (r) => { r.padding.playerCaps = { on: true, scope: "all", caps: {}, teamPoints: 49 }; }, /^In a game, a user may score at most 49 points\.$/],
  ["late lead", (r) => { r.padding.lateLead.on = true; }, /17 or more \(not checked/],
  ["other padding", (r) => { r.padding.text = "- No onside kicks when ahead."; }, /^No onside kicks when ahead\.$/],
  ["roster", (r) => { r.roster.on = true; }, /exactly 53 players/],
  ["cap", (r) => { r.cap.on = true; r.cap.window.from = "regular"; }, /cap space must be at least .* from the first regular-season game/],
  ["offseason cuts", (r) => { r.cuts.on = true; r.cuts.offseason.on = true; }, /offseason and preseason, cutting a player rated 85 OVR/],
  ["season cuts", (r) => { r.cuts.on = true; r.cuts.season.on = true; }, /Through Week 10, cutting a player rated 80 OVR/],
  ["late cuts", (r) => { r.cuts.on = true; r.cuts.late.on = true; }, /After Week 10, no cuts except the listed exceptions/],
  ["trade window", (r) => { r.trades.on = true; r.trades.window.on = true; }, /from the start of free agency through Week 10/],
  ["trade limit", (r) => { r.trades.on = true; r.trades.seasonLimit.on = true; }, /^Trades: 5 per season, picks-only trades don't count\.$/m],
  ["first-rounders", (r) => { r.trades.on = true; r.trades.firstRounders.on = true; }, /at most 3 1st-round picks/],
  ["no flip", (r) => { r.trades.on = true; r.trades.noFlip.on = true; }, /you traded for/],
  ["reacquire", (r) => { r.trades.on = true; r.trades.reacquire.on = true; }, /you traded away/],
  ["cut re-signing", (r) => { r.signings.on = true; r.signings.resignCut.on = true; }, /can't be re-signed/],
  ["preseason signings", (r) => { r.signings.on = true; r.signings.preseason.on = true; }, /At most 3 free agents/],
  ["names", (r) => { r.names.on = true; }, /No player name changes/],
  ["skill points", (r) => { r.skillPoints = { on: true, limits: [{ season: 2, week: 3, points: 5 }] }; }, /From season 2, no player may go into Week 3 with 5 or more/],
];

test("Blank says nothing; each check turned on puts its own line there", () => {
  assert.deepEqual(rulesToText(presetRules("blank")), []);
  for (const [name, on, line] of CHECKS) {
    const lines = linesOf(blankWith(on));
    assert.match(lines.join("\n"), line, name);
  }
});

test("a check that's off says nothing, whatever its numbers", () => {
  // every master switch off, everything under it on
  const r = presetRules("strict");
  r.abilities.banned.on = r.abilities.limited.on = r.abilities.teamCaps.on = r.abilities.duplicates.on = false;
  r.positions.on = r.roster.on = r.cap.on = r.cuts.on = r.trades.on = r.signings.on = r.names.on = r.skillPoints.on = false;
  r.games.catchGame.on = r.games.seasonCatch.on = r.games.tdSplit.on = r.games.playCall.on = false;
  r.padding.blowout.on = r.padding.playerCaps.on = r.padding.lateLead.on = false;
  assert.deepEqual(linesOf(r), []);
  // a group with its switch on and nothing under it says nothing either
  const empty = blankWith((b) => { b.cuts.on = b.signings.on = b.skillPoints.on = b.padding.playerCaps.on = b.abilities.banned.on = b.abilities.teamCaps.on = true; });
  assert.deepEqual(linesOf(empty), []);
});

test("trades without an earlier deadline follow the game's", () => {
  assert.deepEqual(linesOf(blankWith((r) => { r.trades.on = true; })), ["Trades follow the game's NFL trade deadline."]);
  const standard = linesOf(presetRules("standard")).join("\n");
  assert.match(standard, /^Trades follow the game's NFL trade deadline\.$/m);
  assert.doesNotMatch(standard, /from the start of free agency through Week/);
});

test("Basic and Standard: the checked limits first, then the written sections in order", () => {
  for (const key of ["basic", "standard"] as const) {
    const out = rulesToText(presetRules(key));
    const checked = out.filter((s) => s.checked), written = out.filter((s) => !s.checked);
    assert.deepEqual(out, [...checked, ...written]);
    assert.deepEqual(written.map((s) => s.title), RULE_PRESETS[key].sections.map((s) => s.title));
    assert.equal(new Set(out.map((s) => s.title.toLowerCase())).size, out.length);
    assert.ok(out.every((s) => s.title.length <= 100 && s.lines.length));
  }
  assert.deepEqual(rulesToText(presetRules("basic")).filter((s) => s.checked).map((s) => s.title), ["Ability limits", "Position change limits", "Game limits"]);
  assert.deepEqual(rulesToText(presetRules("standard")).filter((s) => s.checked).map((s) => s.title),
    ["Ability limits", "Position change limits", "Game limits", "Roster and cap limits", "Transaction limits"]);
});

test("titles stay unique, and a written section keeps its lines", () => {
  const r = blankWith((b) => {
    b.games.catchGame.on = true;
    b.sections = [{ title: "Game limits", body: "\n\nIntro\n- one\n- two\n\nAfter  \n" }, { title: "", body: "" }];
  });
  const out = rulesToText(r);
  assert.deepEqual(out.map((s) => s.title), ["Game limits", "Game limits (2)"]);
  assert.deepEqual(out[1].lines, ["Intro", "- one", "- two", "", "After"]);
  assert.deepEqual(rulesBlocks(out[1]), [{ list: false, lines: ["Intro"] }, { list: true, lines: ["one", "two"] }, { list: false, lines: ["After"] }]);
  assert.deepEqual(rulesBlocks(out[0]), [{ list: true, lines: out[0].lines }]);
  assert.equal(sectionAnchor("4th down!", 2), "r3-4th-down");
});

// ---------- the store's items ----------

const storeSettings = {
  discord: { guildId: "1" },
  storeTracker: { auditChannelId: "2", trackerChannelId: "3", seasonStarts: ["2026-01-01T00:00:00.000Z"] },
};
const league = (settings: Record<string, unknown>): RulesLeague => ({ id: "l1", slug: "demo", name: "Demo League", settings });
const catalog = { load: async () => ({ ok: true as const, catalog: DEFAULT_CATALOG, version: 0, saved: false }), now: () => new Date("2026-06-01T00:00:00Z") };

test("a saved league's page: 29 written sections, with the store's items under Store Items", async () => {
  const lg = league({ ...storeSettings, rules: structuredClone(SAVED_DOC) });
  const items = await storeLines(lg, catalog);
  assert.ok(items && items.length > 3);
  assert.ok(items.every((l) => /\(\d[\d,]* Tickets\): .+\. (Limit: .+|No limit.*)\.$/.test(l)), items.join("\n"));
  const out = await leagueRulesText(lg, { seesStore: true, store: (x) => storeLines(x, catalog) });
  assert.equal(out.note, undefined);
  const written = out.sections.filter((s) => !s.checked);
  assert.equal(written.length, 29);
  assert.equal(out.sections.length, 29 + 5);
  const store = written.filter((s) => /^store items/i.test(s.title));
  assert.equal(store.length, 1);
  for (const l of items) assert.ok(store[0].lines.includes(`- ${l}`), l);
});

test("no store, or a catalog that can't be read, leaves the section's own text", async () => {
  const rules = structuredClone(SAVED_DOC);
  const own = rulesToText(savedRules()).find((s) => /^store items/i.test(s.title))!.lines;
  let calls = 0;
  const never = { ...catalog, load: async () => { calls++; return { ok: false as const, error: "no" }; } };
  assert.equal(await storeLines(league({ rules }), never), null);
  assert.equal(calls, 0); // the store is off: nothing is read
  assert.equal(await storeLines(league({ ...storeSettings, rules }), never), null);
  assert.equal(await storeLines(league({ ...storeSettings, rules }), { ...catalog, load: async () => { throw new Error("down"); } }), null);
  for (const store of [async () => null, async () => { throw new Error("down"); }]) {
    const out = await leagueRulesText(league({ ...storeSettings, rules }), { seesStore: true, store });
    assert.deepEqual(out.sections.find((s) => /^store items/i.test(s.title))!.lines, own);
  }
});

test("only the league's members are shown the store's items", async () => {
  const rules = structuredClone(SAVED_DOC);
  const lg = league({ ...storeSettings, rules });
  const own = rulesToText(savedRules()).find((s) => /^store items/i.test(s.title))!.lines;
  let reads = 0;
  const store = async () => { reads++; return ["Secret Item (5 Tickets): x. No limit."]; };
  const section = async (opts: Parameters<typeof leagueRulesText>[1], l = lg) => (await leagueRulesText(l, opts)).sections.find((s) => /^store items/i.test(s.title))!.lines;
  for (const opts of [{ store }, { store, seesStore: false }]) assert.deepEqual(await section(opts), [...own, "", STORE_SIGN_IN]);
  assert.equal(reads, 0); // not even read for them
  assert.ok((await section({ store, seesStore: true })).includes("- Secret Item (5 Tickets): x. No limit."));
  // no store: nothing to sign in for
  assert.deepEqual(await section({ store }, league({ rules })), own);
  // the page's check: a signed-in member, and nobody when it can't be told
  const who = (member: boolean) => async () => ({ leagueId: "l1", userId: member ? "u1" : null, member });
  assert.equal(await storeVisible("demo", who(true)), true);
  assert.equal(await storeVisible("demo", who(false)), false);
  assert.equal(await storeVisible("demo", async () => { throw new Error("down"); }), false);
});

test("/rules lists the store's items in the league's own server only", async () => {
  const lg = league({ ...storeSettings, rules: structuredClone(SAVED_DOC) });
  const env = { base: BASE, store: async () => ["Secret Item (5 Tickets): x. No limit."] };
  const inServer = textOf(await rulesCmd(lg, "Store Items", { ...env, seesStore: true }));
  assert.match(inServer.embeds!.map((e) => e.description).join("\n"), /Secret Item/);
  for (const reply of [await rulesCmd(lg, "Store Items", env), await ask(lg, "Store Items")].map(textOf)) {
    const text = reply.embeds!.map((e) => e.description).join("\n");
    assert.ok(text.includes(STORE_SIGN_IN) && !text.includes("Tickets): "));
  }
});

test("rules that aren't saved or can't be read are the default's, with a note", async () => {
  const none = async () => null;
  assert.equal((await leagueRulesText(league({}), { store: none })).note, RULES_DEFAULT_NOTE);
  const broken = await leagueRulesText(league({ rules: { positions: { lastWeek: "soon" } } }), { store: none });
  assert.equal(broken.note, RULES_UNREAD_NOTE);
  assert.ok(broken.sections.length && broken.sections.every((s) => s.checked));
  for (const read of [async () => null, async () => { throw new Error("down"); }]) {
    const out = await rulesPageBySlug("demo", {}, read);
    assert.equal(out.note, RULES_UNREAD_NOTE);
    assert.deepEqual(out.sections, broken.sections);
  }
});

test("unreadable rules over saved audit settings are labelled as those", async () => {
  const lg = league({ rules: { positions: { lastWeek: "soon" } }, audit: { abilities: { banned: "Omaha Only" } } });
  const out = await leagueRulesText(lg);
  assert.equal(out.note, RULES_AUDIT_NOTE);
  assert.match(out.sections[0].lines.join(" "), /Omaha Only/);
  // readable rules, or audit settings alone, need no note
  assert.equal((await leagueRulesText(league({ audit: { abilities: { banned: "x" } } }))).note, undefined);
});

// ---------- the editor's form ----------

/** What the save button posts, as it arrives at the server. */
const posted = (r: LeagueRules) => JSON.parse(JSON.stringify(fromForm(toForm(r))));

test("template -> form -> save -> read gives the template back", () => {
  for (const key of Object.keys(RULE_PRESETS) as PresetKey[]) {
    const settings: Record<string, unknown> = {};
    const saved = saveRules(settings, posted(presetRules(key)), rulesVersion(settings), false);
    assert.ok(saved.ok, key);
    assert.deepEqual(saved.rules, RULE_PRESETS[key], key);
    assert.deepEqual(settings.rules, RULE_PRESETS[key], key);
    assert.equal(templateOf(toForm(saved.rules)), key);
  }
});

test("a saved league's rules go through the form unchanged", () => {
  const r = checkRules(posted(savedRules()));
  assert.ok(r.ok);
  assert.deepEqual(r.rules, savedRules());
  assert.equal(templateOf(toForm(r.rules)), null); // the league's own
});

test("the form takes typed numbers and percents, and limits left empty", () => {
  const f = toForm(presetRules("blank"));
  f.games.catchGame = { on: true, catches: " 8 ", share: "45.5" };
  f.abilities.teamCaps = { on: true, total: "", perTier: { ...f.abilities.teamCaps.perTier, "X-Factor": "3" }, offense: "", defense: "10" };
  f.padding.playerCaps.caps.sacks = "4";
  f.skillPoints.limits = [{ season: "2", week: "2", points: "10" }];
  const r = checkRules(fromForm(f));
  assert.ok(r.ok);
  assert.deepEqual(r.rules.games.catchGame, { on: true, catches: 8, share: 0.455 });
  assert.deepEqual(r.rules.abilities.teamCaps, { on: true, total: null, perTier: { "X-Factor": 3 }, perSide: { offense: null, defense: 10 } });
  assert.deepEqual(r.rules.padding.playerCaps.caps, { sacks: 4 });

  f.roster.size = "";
  f.games.seasonCatch.share = "140";
  f.cap.min = "lots";
  const bad = checkRules(fromForm(f));
  assert.ok(!bad.ok);
  const text = formErrors(bad.errors).join("\n");
  assert.match(text, /Roster size/);
  assert.match(text, /a percent from 1 to 100, not 140\./);
  assert.equal(bad.errors.length, 3);
});

test("reset puts one group back to the template the rules started from, else Standard", () => {
  const f = toForm(presetRules("strict"));
  f.games.catchGame.catches = "99";
  f.roster.size = "60";
  const back = resetGroup(f, "games");
  assert.deepEqual(back.games, toForm(presetRules("strict")).games);
  assert.equal(back.roster.size, "60");
  assert.equal(basePreset("custom"), "standard");
  assert.deepEqual(resetGroup({ ...toForm(savedRules()), preset: "custom" }, "sections").sections, RULE_PRESETS.standard.sections);
  // every group the editor lists is part of the form and has a heading
  for (const [key] of RULE_GROUPS) assert.ok(key in toForm(presetRules("blank")) && groupState(f, key));
  assert.equal(groupState(f, "abilities"), "On");
  assert.equal(groupState(toForm(presetRules("basic")), "abilities"), "2 of 4 on");
  assert.equal(groupState(toForm(presetRules("blank")), "roster"), "Off");
});

test("the chart's switch doesn't make a template custom, its times do; resetting the sections resets it", () => {
  const f = toForm(presetRules("standard"));
  f.kneelChart.on = false; // as a league saved from Standard before the chart reads
  assert.equal(templateOf(f), "standard");
  f.kneelChart.times[0] = "1:55";
  assert.equal(templateOf(f), null);
  f.preset = "standard";
  assert.deepEqual(resetGroup(f, "sections").kneelChart, toForm(presetRules("standard")).kneelChart);
  assert.equal(resetGroup(f, "games").kneelChart.times[0], "1:55");
});

// ---------- /rules ----------

const BASE = "https://x.test";
/** The text reply: what's sent when a picture can't be drawn or Discord refuses it. */
const textOf = (m: Message): Message => (m.fileFallback ? m.fileFallback() : m);
const ask = (lg: RulesLeague, section?: string) => runCommand({
  application_id: "a", data: { name: "rules", options: section === undefined ? [] : [{ name: "section", value: section, type: 3 }] },
  forced: { ...lg, is_public: true },
} as unknown as Interaction, BASE);

test("/rules is registered with a section box, and /help lists it", () => {
  const cmd = (COMMANDS as { name: string; options?: { name: string; autocomplete?: boolean; required?: boolean }[] }[]).find((c) => c.name === "rules")!;
  assert.deepEqual(cmd.options!.map((o) => [o.name, o.autocomplete, o.required]), [["section", true, false]]);
  assert.match(JSON.stringify(helpReply({})), /\/rules/);
  assert.match(helpReply({ command: "rules" }).embeds![0].description!, /sections/);
});

test("/rules alone: the sections and the link, for everyone to see", async () => {
  const reply = textOf(await ask(league({ rules: structuredClone(SAVED_DOC) })));
  assert.equal(reply.flags, undefined);
  const e = reply.embeds![0];
  assert.equal(e.url, `${BASE}/l/demo/rules`);
  assert.match(e.description!, /^\*\*Game day\*\*\n• Disconnections/);
  assert.doesNotMatch(e.description!, /• Game limits/); // its lines are in the sections about them
  for (const s of SAVED_DOC.sections) assert.ok(e.description!.includes(`• ${s.title}`), s.title);
  assert.ok(e.description!.includes(`(${BASE}/l/demo/rules)`) && e.description!.length <= 4096);
});

test("/rules section: that section, by name whatever the capitals or by part of it", async () => {
  const lg = league({ rules: structuredClone(SAVED_DOC) });
  for (const asked of ["Cuts and Waivers", "cuts AND waivers", "waiver"]) {
    const reply = textOf(await ask(lg, asked));
    assert.equal(reply.flags, undefined);
    assert.equal(reply.embeds!.length, 1, asked);
    assert.equal(reply.embeds![0].title, "Cuts and Waivers");
    assert.match(reply.embeds![0].description!, /^\*\*Checked by the site\*\*\n• In the offseason[\s\S]*\n\*\*Written rules\*\*\n- /);
    assert.match(reply.embeds![0].url!, /\/l\/demo\/rules#r\d+-cuts-and-waivers$/);
    assert.equal(reply.embeds![0].footer!.text, "Demo League rules");
  }
});

test("/rules with a section that isn't there says so", async () => {
  for (const asked of ["Quidditch", "limits", "@everyone"]) {
    const reply = await ask(league({}), asked);
    assert.match(reply.content!, /no section called/);
    assert.match(reply.content!, /\/l\/demo\/rules$/);
    assert.deepEqual(reply.allowed_mentions, { parse: [] });
    assert.equal(reply.embeds, undefined);
  }
});

const total = (embeds: { title?: string; description?: string; footer?: { text: string } }[]) =>
  embeds.reduce((n, e) => n + (e.title?.length || 0) + (e.description?.length || 0) + (e.footer?.text.length || 0), 0);

test("a long section is split within Discord's limits", () => {
  const url = `${BASE}/l/demo/rules#x`;
  const line = "Every word of a long rule. ".repeat(3).trim();
  const lines = Array.from({ length: 70 }, (_, i) => `${i} ${line}`); // about 6,000 characters
  const fits = sectionEmbeds("Demo", { title: "Long", lines: lines.slice(0, 68) }, url);
  assert.equal(fits.length, 2);
  assert.ok(total(fits) <= 6000 && fits.every((e) => e.description!.length <= 4096));
  assert.equal(fits.map((e) => e.description).join("\n"), lines.slice(0, 68).join("\n"));
  assert.equal(fits[0].title, "Long");
  assert.ok(!fits[1].title && fits[1].footer && !fits[0].footer);
  // past 6,000: cut short, with where the rest is
  const over = sectionEmbeds("Demo", { title: "x".repeat(100), lines: [...lines, ...lines] }, url);
  assert.ok(total(over) <= 6000 && over.every((e) => e.description!.length <= 4096));
  assert.ok(over.at(-1)!.description!.endsWith(`[The rest is on the site](${url})`));
  // one unbroken run of text still fits
  const solid = sectionEmbeds("Demo", { title: "Solid", lines: ["y".repeat(8000)] }, url);
  assert.ok(total(solid) <= 6000 && solid.every((e) => e.description!.length <= 4096));
  assert.ok(total(solid) > 5500);
});

test("a long saved section reaches Discord in two embeds", async () => {
  const body = Array.from({ length: 120 }, (_, i) => `- point ${i} of a long list that goes on and on`).join("\n");
  const reply = textOf(await ask(league({ rules: { ...presetRules("blank"), sections: [{ title: "Long", body }] } }), "Long"));
  assert.equal(reply.embeds!.length, 2);
  assert.ok(total(reply.embeds!) <= 6000);
});

test("the section box offers at most 25 titles, filtered by what's typed", async () => {
  const lg = league({ rules: structuredClone(SAVED_DOC) });
  assert.equal(rulesChoices(lg, "").length, 25);
  assert.deepEqual(rulesChoices(lg, "chew"), [{ name: "Chew Clock", value: "Chew Clock" }]);
  assert.deepEqual(rulesChoices(lg, "game lim"), []);
  // a league with no written sections keeps the checked sections themselves
  assert.deepEqual(rulesChoices(league({}), "game lim"), [{ name: "Game limits", value: "Game limits" }]);
  const picks = await autocomplete({ application_id: "a", data: { name: "rules", options: [{ name: "section", value: "trad", focused: true, type: 3 }] }, forced: { ...lg, is_public: true } } as unknown as Interaction);
  assert.ok(picks.length && picks.every((c) => /trad/i.test(c.name) && c.name.length <= 100));
});

test("a failure reading the rules only costs this reply", async () => {
  const reply = await rulesCmd(league({}), "", { base: BASE, load: async () => { throw new Error("down"); } });
  assert.match(reply.content!, /Couldn't read the rules/);
});

// ---------- /rules as pictures ----------

/** Stands in for Satori: a file for each picture, without drawing it. */
const fakeDraw: NonNullable<RulesEnv["draw"]> = async (_draw, filename) => ({ data: Buffer.from("png"), filename, contentType: "image/png" });
const noDraw: NonNullable<RulesEnv["draw"]> = async () => undefined;
const written = (body: string, title = "Long") => league({ rules: { ...presetRules("blank"), sections: [{ title, body }] } });
const bullets = (n: number) => Array.from({ length: n }, (_, i) => `- point ${i} of a long list that goes on and on`).join("\n");

function assertPictures(reply: Message, count: number) {
  const names = Array.from({ length: count }, (_, i) => `rules-${i + 1}.png`);
  assert.deepEqual(reply.files!.map((f) => f.filename), names);
  assert.deepEqual(reply.embeds!.map((e) => e.image!.url), names.map((n) => `attachment://${n}`));
  assert.ok(reply.embeds!.every((e) => e.description === undefined));
  // one title and link, on the first: embeds sharing a link would be merged into a grid of thumbnails
  assert.deepEqual(reply.embeds!.map((e) => Boolean(e.url)), names.map((_, i) => i === 0));
  assert.deepEqual(reply.embeds!.map((e) => Boolean(e.footer)), names.map((_, i) => i === count - 1));
  assert.deepEqual(reply.allowed_mentions, { parse: [] });
}

test("/rules alone and /rules section reply with pictures, the text reply kept for a refused upload", async () => {
  const lg = league({ rules: structuredClone(SAVED_DOC) });
  const overview = await rulesCmd(lg, "", { base: BASE, draw: fakeDraw });
  assertPictures(overview, overview.files!.length);
  assert.equal(overview.embeds![0].title, "Demo League: league rules");
  assert.equal(overview.embeds![0].url, `${BASE}/l/demo/rules`);
  assert.equal(overview.embeds!.at(-1)!.footer!.text, "/rules section: shows one here");
  assert.match(overview.fileFallback!().embeds![0].description!, /• Stat Padding and Breakouts/);

  const one = await rulesCmd(lg, "waiver", { base: BASE, draw: fakeDraw });
  assertPictures(one, 1);
  assert.equal(one.embeds![0].title, "Cuts and Waivers");
  assert.match(one.embeds![0].url!, /\/l\/demo\/rules#r\d+-cuts-and-waivers$/);
  assert.equal(one.embeds![0].footer!.text, "Demo League rules");
  assert.match(one.fileFallback!().embeds![0].description!, /^\*\*Checked by the site\*\*\n• In the offseason/);
});

test("a picture that can't be drawn leaves the text reply, also when it's only one of several", async () => {
  const lg = written(bullets(120));
  for (const asked of ["", "Long"]) {
    const reply = await rulesCmd(lg, asked, { base: BASE, draw: noDraw });
    assert.equal(reply.files, undefined);
    assert.ok(reply.embeds!.every((e) => e.description && !e.image));
  }
  let n = 0;
  const second: NonNullable<RulesEnv["draw"]> = async (d, f) => (++n === 2 ? undefined : fakeDraw(d, f));
  const half = await rulesCmd(lg, "Long", { base: BASE, draw: second });
  assert.ok(n > 1);
  assert.equal(half.files, undefined);
  assert.deepEqual(half.embeds, sectionEmbeds("Demo League", rulesToText(presetRules("blank")).concat({ title: "Long", lines: bullets(120).split("\n") })[0], `${BASE}/l/demo/rules#r1-long`));
});

test("anything a picture would lose (a mention, a server emoji, a symbol or alphabet the font lacks) leaves the text reply", async () => {
  for (const body of ["Post clips in <#123456789012345678>.", "Ask <@123456789012345678> first.", "<:yes:123456789012345678> picks", "Правила", "🟢 trading is open", "HB 🔴 WR"]) {
    const reply = await rulesCmd(written(body), "Long", { base: BASE, draw: fakeDraw });
    assert.equal(reply.files, undefined, body);
    assert.equal(reply.embeds![0].description, body);
  }
});

/** Everything a picture writes. */
const wordsOf = (pages: { node: unknown }[]) => JSON.stringify(pages.map((p) => p.node));
const sectionOf = (body: string, title = "Long") => ({ title, lines: body.split("\n") });

test("a long section is split into several pictures, four at most, then says the rest is on the site", async () => {
  const two = await rulesSectionPictures("Demo", sectionOf(bullets(60)));
  assert.equal(two.length, 2);
  assert.ok(two.every((p) => p.height <= RULES_MAX_H));
  assert.ok(!wordsOf(two).includes(RULES_REST));
  for (let i = 0; i < 60; i++) assert.ok(wordsOf(two).includes(`point ${i} of`), `point ${i}`);

  const cut = await rulesSectionPictures("Demo", sectionOf(bullets(400)));
  assert.equal(cut.length, RULES_MAX_PAGES);
  assert.ok(cut.every((p) => p.height <= RULES_MAX_H));
  assert.ok(wordsOf(cut.slice(-1)).includes(RULES_REST));
  assert.ok(!wordsOf(cut.slice(0, -1)).includes(RULES_REST));
  assertPictures(await rulesCmd(written(bullets(150)), "Long", { base: BASE, draw: fakeDraw }), RULES_MAX_PAGES);

  // one enormous paragraph, and one unbroken run of text, are split too
  for (const body of ["A long paragraph. ".repeat(440), "y".repeat(8000)]) {
    const pages = await rulesSectionPictures("Demo", sectionOf(body));
    assert.ok(pages.length > 1 && pages.length <= RULES_MAX_PAGES && pages.every((p) => p.height <= RULES_MAX_H));
  }
});

test("the pictures show the note, mark what's checked, and drop Discord's markdown", async () => {
  const sections = rulesToText(presetRules("standard"));
  const overview = wordsOf(await rulesOverviewPictures("Demo", sections, RULES_DEFAULT_NOTE));
  assert.ok(overview.includes(RULES_DEFAULT_NOTE.slice(0, 30)));
  for (const s of sections) assert.ok(overview.includes(s.title), s.title);
  assert.equal(overview.split('"CHECKED"').length - 1, sections.filter((s) => s.checked).length);

  // a checked section's lines that nothing checks are set apart, as on the site
  const moves = wordsOf(await rulesSectionPictures("Demo", sections.find((s) => s.title === "Transaction limits")!));
  assert.ok(moves.includes("Checked") && moves.indexOf("Not checked by the site") < moves.indexOf("unspent skill points"));
  assert.ok(!moves.includes("(not checked by the site)"));

  const marked = wordsOf(await rulesSectionPictures("Demo", sectionOf("**No** `custom` books\n- ✅ speed ≥ 90\n- ~~gone~~"), RULES_DEFAULT_NOTE));
  for (const words of ["No custom books", "(yes) speed >= 90", "~~gone~~", RULES_DEFAULT_NOTE.slice(0, 30)]) assert.ok(marked.includes(words), words);
  assert.ok(!marked.includes("**") && !marked.includes("Checked"));
  assert.ok(wordsOf(await rulesSectionPictures("Demo", { title: "Empty", lines: [] })).includes("Nothing written here yet."));
});

test("arrows, comparisons and check marks are spelled out, so no word or meaning is lost", async () => {
  const cases: [string, string][] = [
    ["HB ➡️ WR", "HB -> WR"], ["HB⇒WR", "HB -> WR"], ["HB ➔ WR", "HB -> WR"], ["WR ⬅️ HB", "WR <- HB"], ["CB ⇔ FS", "CB <-> FS"],
    ["OVR ≠ 99", "OVR != 99"], ["WT ≤ 250", "WT <= 250"], ["☑️ trades", "(yes) trades"], ["✔️ cuts", "(yes) cuts"], ["❎ edits", "(no) edits"], ["✖ names", "(no) names"],
    ["re\u2011sign", "re-sign"],
  ];
  for (const [typed, drawn] of cases) assert.ok(wordsOf(await rulesSectionPictures("Demo", sectionOf(typed))).includes(`"${drawn}"`), `${typed} -> ${drawn}`);
  // an emoji in the league's name only drops from the picture's header
  assert.ok(wordsOf(await rulesSectionPictures("🏈 Demo", sectionOf("one"))).includes('"Demo · Rules"'));
});

test("a checked section nothing checks has no CHECKED badge, on its tile or its picture", async () => {
  const sections = rulesToText(blankWith((r) => { r.padding.text = "- No onside kicks when ahead."; }));
  assert.deepEqual(sections.map((s) => [s.title, s.checked]), [["Game limits", true]]);
  assert.ok(!wordsOf(await rulesOverviewPictures("Demo", sections)).includes('"CHECKED"'));
  const page = wordsOf(await rulesSectionPictures("Demo", sections[0]));
  assert.ok(!page.includes('"Checked"') && page.includes("Not checked by the site"));
  // one checked line among them brings both back
  const mixed = rulesToText(blankWith((r) => { r.padding.text = "- No onside kicks when ahead."; r.padding.blowout.on = true; }));
  assert.ok(wordsOf(await rulesOverviewPictures("Demo", mixed)).includes('"CHECKED"'));
  assert.ok(wordsOf(await rulesSectionPictures("Demo", mixed[0])).includes('"Checked"'));
});

test("a small section really draws to a PNG, 1000 px wide and as tall as its layout says", async () => {
  const reply = await rulesCmd(written("Intro\n- one\n- two", "Short"), "Short", { base: BASE });
  assertPictures(reply, 1);
  const [page] = await rulesSectionPictures("Demo League", sectionOf("Intro\n- one\n- two", "Short"));
  const png = Buffer.from(await (await renderRulesPicture(page)).arrayBuffer());
  for (const data of [png, reply.files![0].data]) {
    assert.equal(data.subarray(1, 4).toString("latin1"), "PNG");
    assert.ok(data.length > 1000);
    assert.equal(data.readUInt32BE(16), 1000);
    assert.equal(data.readUInt32BE(20), page.height);
  }
});

// ---------- the same cards as the Rules page ----------

/** The site's cards in the order it draws them. */
const siteCards = async (lg: RulesLeague) => rulesView(await leagueRulesPage(lg, { store: async () => null })).groups.flatMap((g) => g.sections);
const cardsFor = (rules: LeagueRules) => cardsOrPlain(rulesToText(rules), rules);

test("/rules has the Rules page's sections: the same titles, order and anchors", async () => {
  for (const settings of [{ rules: structuredClone(SAVED_DOC) }, {}, { rules: presetRules("standard") }]) {
    const lg = league(settings);
    const site = await siteCards(lg);
    const overview = textOf(await ask(lg)).embeds![0].description!;
    assert.deepEqual(overview.split("\n").filter((l) => l.startsWith("• ")).map((l) => l.slice(2)), site.map((s) => s.title));
    assert.deepEqual(rulesChoices(lg, "").map((c) => c.value), site.map((s) => s.title).slice(0, 25));
    for (const s of site) assert.equal(textOf(await ask(lg, s.title)).embeds![0].url, `${BASE}/l/demo/rules#${s.id}`, s.title);
  }
});

test("the CPU limits are under Playing the CPU: in words, and as a table in the picture", async () => {
  const lg = league({ rules: structuredClone(SAVED_DOC) });
  const text = textOf(await ask(lg, "Playing the CPU")).embeds![0].description!;
  assert.match(text, /^\*\*Checked by the site\*\*\n• When playing the CPU, each player may have at most 405 passing yards/);
  assert.match(text, /a user may score at most 49 points\.\n\*\*Written rules\*\*\n- Playing the CPU is optional\./);

  const cpu = cardsFor(savedRules()).find((s) => s.title === "Playing the CPU")!;
  const page = wordsOf(await rulesSectionPictures("Demo", cpu));
  for (const words of ["Limits when playing the CPU", "Passing yards", '"405"', "Total TDs (RB/WR/TE)", "Points a user's team scores", '"49"', "Checked by the site", "Written rules", "Playing the CPU is optional."]) assert.ok(page.includes(words), words);
  assert.ok(!page.includes("each player may have at most"));
  assert.ok(page.indexOf("Limits when playing the CPU") < page.indexOf("Playing the CPU is optional."));
  assert.ok(page.includes('"Checked"'));
  // without the numbers, the sentences are drawn
  assert.ok(wordsOf(await rulesSectionPictures("Demo", { ...cpu, caps: undefined })).includes("each player may have at most"));
});

test("a card with only the league's own words draws with no labels, and the overview is grouped as the page is", async () => {
  const cards = cardsFor(savedRules());
  const chew = wordsOf(await rulesSectionPictures("Demo", cards.find((s) => s.title === "Chew Clock")!));
  assert.ok(!chew.includes("Written rules") && !chew.includes("Checked"));
  const overview = wordsOf(await rulesOverviewPictures("Demo", cards));
  const at = ["Game day", "Roster & moves", "Abilities", "Stats & the CPU", "League conduct", "Store"].map((w) => overview.indexOf(`"${w}"`));
  assert.ok(at.every((n, i) => n > (at[i - 1] ?? -1)), at.join());
});

test("the section box is answered from the settings alone", () => {
  // no id or slug to read anything with
  const lg = { id: "", slug: "", name: "", settings: { rules: structuredClone(SAVED_DOC) } };
  assert.ok(rulesChoices(lg, "cpu").some((c) => c.value === "Playing the CPU"));
});

// ---------- sub-points ----------

const NESTED = "Lead\n- one\n  - under one\n\t- also under one\n- two\n    - under two\n\n  - after a gap\n - one space";

test("an indented bullet is a sub-point of the un-indented bullet above; with none above it's a bullet", () => {
  const s = { title: "T", lines: NESTED.split("\n") };
  assert.deepEqual(rulesBlocks(s), [
    { list: false, lines: ["Lead"] },
    { list: true, lines: ["one", "two"], subs: { 0: ["under one", "also under one"], 1: ["under two"] } },
    { list: true, lines: ["after a gap", "one space"] },
  ]);
  // a checked section's lines are never nested
  assert.deepEqual(rulesBlocks({ title: "T", checked: true, lines: ["a", "  - b"] }), [{ list: true, lines: ["a", "  - b"] }]);
});

const blocksOf = (...lines: string[]) => rulesBlocks({ title: "T", lines });

test("indented bullets with no un-indented bullet above them are a plain list, never nested in each other", () => {
  const plain = { list: true, lines: ["a", "b", "c"] };
  // under a lead-in paragraph, at the start of a section, and after a blank line
  assert.deepEqual(blocksOf("Chew when:", "  - a", "  - b", "  - c"), [{ list: false, lines: ["Chew when:"] }, plain]);
  assert.deepEqual(blocksOf("  - a", "  - b", "  - c"), [plain]);
  assert.deepEqual(blocksOf("\t- a", "    - b", "      - c"), [plain]);
  assert.deepEqual(blocksOf("- top", "  - under", "", "  - a", "  - b", "  - c"), [{ list: true, lines: ["top"], subs: { 0: ["under"] } }, plain]);
  // mixed: the plain ones first, then a bullet with its own, then a paragraph ends it
  assert.deepEqual(blocksOf("  - a", "  - b", "- c", "  - under c", "  - also under c", "- d", "Then:", "  - e", "- f", "  - under f"), [
    { list: true, lines: ["a", "b", "c", "d"], subs: { 2: ["under c", "also under c"] } },
    { list: false, lines: ["Then:"] },
    { list: true, lines: ["e", "f"], subs: { 1: ["under f"] } },
  ]);
  assert.deepEqual(nestLines(["Chew when:", "  - a", "- b", "\t• c", "", "    - d"]), ["Chew when:", "- a", "- b", "  - c", "", "- d"]);
});

test("the text reply nests what the pictures nest, and no more", async () => {
  const lg = written("Chew when:\n  - a\n  - b\n- c\n    - d", "Lead");
  assert.equal(textOf(await rulesCmd(lg, "Lead", { base: BASE, draw: fakeDraw })).embeds![0].description, "Chew when:\n- a\n- b\n- c\n  - d");
  const [page] = await rulesSectionPictures("Demo", { title: "Lead", lines: ["Chew when:", "  - a", "  - b"] });
  assert.ok(!wordsOf([page]).includes('"paddingLeft":30'));
});

test("a body with no indentation reads as it did before sub-points", () => {
  for (const s of rulesToText(savedRules()).filter((x) => !x.checked)) {
    const blocks = rulesBlocks(s);
    assert.ok(blocks.every((b) => !("subs" in b)), s.title);
    const flat = s.lines.filter((l) => l.trim()).map((l) => l.replace(/^\s*[-•]\s+/, ""));
    assert.deepEqual(blocks.flatMap((b) => b.lines), flat, s.title);
  }
});

test("sub-points are indented in the text reply and in the picture, and counted on the tile", async () => {
  const lg = written(NESTED, "Nest");
  const text = textOf(await rulesCmd(lg, "Nest", { base: BASE, draw: fakeDraw })).embeds![0].description!;
  assert.equal(text, "Lead\n- one\n  - under one\n  - also under one\n- two\n  - under two\n\n- after a gap\n - one space");
  const [page] = await rulesSectionPictures("Demo", { title: "Nest", lines: NESTED.split("\n") });
  const drawn = wordsOf([page]);
  for (const words of ["under one", "also under one", "under two"]) assert.ok(drawn.includes(`"children":"${words}"`), words);
  assert.ok(!drawn.includes("- under one"));
  // indented by a bullet's width
  const [flat] = await rulesSectionPictures("Demo", { title: "Nest", lines: ["- one", "- under one"] });
  assert.ok(drawn.includes('"paddingLeft":30') && !wordsOf([flat]).includes('"paddingLeft":30'));
  assert.ok(wordsOf(await rulesOverviewPictures("Demo", [{ title: "Nest", lines: NESTED.split("\n") }])).includes("8 lines"));
});

test("a long list with sub-points still splits within the picture limits, losing nothing", async () => {
  const lines = Array.from({ length: 40 }, (_, i) => [`- point ${i} of a long list`, `  - first under ${i}`, `  - second under ${i}`]).flat();
  const pages = await rulesSectionPictures("Demo", { title: "Long", lines });
  assert.ok(pages.length > 1 && pages.every((p) => p.height <= RULES_MAX_H));
  for (let i = 0; i < 40; i++) assert.ok(wordsOf(pages).includes(`second under ${i}"`), `${i}`);
  // a line is never on one picture and its first sub-point on the next, wherever the break falls
  for (let lead = 0; lead <= 5; lead++) {
    const moved = await rulesSectionPictures("Demo", { title: "Long", lines: [...Array.from({ length: lead }, (_, i) => `Lead ${i}.`), ...lines] });
    for (const p of moved.slice(0, -1)) assert.doesNotMatch(wordsOf([p]), /point (\d+) of a long list(?![\s\S]*first under \1")/, `${lead}`);
  }
});

test("an embed never opens on a sub-point: the line it's under goes with it", () => {
  const url = `${BASE}/l/demo/rules#x`;
  const filler = (i: number) => `- point ${String(i).padStart(3, "0")} ${"of a long list that goes on ".repeat(3).trim()}`;
  // 4096 characters end inside this: some of the lead-ins put the break right before a sub-point, whatever the lines' lengths
  for (let lead = 0; lead < 120; lead++) {
    const lines = ["x".repeat(lead + 1), ...Array.from({ length: 22 }, (_, i) => [filler(i), `  - first under ${i} ${"and more ".repeat(5).trim()}`, `  - second under ${i} ${"and more ".repeat(5).trim()}`]).flat()];
    const embeds = sectionEmbeds("Demo", { title: "Long", lines }, url);
    assert.equal(embeds.length, 2);
    assert.match(embeds[1].description!, /^- point /, `${lead}`);
    assert.equal(embeds.map((e) => e.description).join("\n"), lines.join("\n"), `${lead}`);
  }
  // under one line too long to come along, the indent is at least left on
  const under = Array.from({ length: 90 }, (_, i) => `  - sub ${i} ${"of the one line ".repeat(4).trim()}`);
  const [first, second] = sectionEmbeds("Demo", { title: "One", lines: ["- the one line", ...under] }, url);
  assert.ok(first.description!.startsWith("- the one line\n  - sub 0 "));
  assert.match(second.description!, /^ {2}- sub \d+ /);
});

test("the text reply marks what isn't checked once, and labels the written part only when there is one", () => {
  const url = `${BASE}/l/demo/rules#x`;
  const text = (s: Parameters<typeof sectionEmbeds>[1]) => sectionEmbeds("Demo", s, url)[0].description!;
  const limits = [
    { text: "No user may win by more than 35 points.", from: "Game limits" },
    { text: "No late-lead aggression (not checked by the site).", part: "unchecked" as const, from: "Game limits" },
    { text: "No onside kicks when ahead.", part: "manual" as const, from: "Game limits" },
  ];
  assert.equal(text({ title: "Stats", lines: ["- Play fair."], limits }), [
    "**Checked by the site**", "• No user may win by more than 35 points.",
    "**Not checked by the site**", "• No late-lead aggression.", "• No onside kicks when ahead.",
    "**Written rules**", "- Play fair.",
  ].join("\n"));
  assert.equal(text({ title: "Stats", lines: ["- Play fair."], limits: limits.slice(1) }).split("Not checked by the site").length, 2);
  // nothing written: the lines from the settings by themselves
  for (const lines of [[], [""]]) assert.equal(text({ title: "Stats", lines, limits: limits.slice(0, 1) }), "• No user may win by more than 35 points.");
});

test("the picture lists the allowed moves once each, under one line", async () => {
  const card = cardsFor(savedRules()).find((s) => s.title === "Position Changes")!;
  const moves = card.limits!.filter((l) => l.part === "move").map((l) => l.text.replace(/^Allowed: /, ""));
  assert.equal(moves.length, 9);
  const page = wordsOf(await rulesSectionPictures("Demo", card));
  const count = (words: string) => page.split(`"children":"${words}"`).length - 1;
  assert.equal(count("Allowed moves:"), 1);
  for (const move of moves) assert.equal(count(move), 1, move);
  assert.ok(!page.includes("Allowed: "));
});

test("the page draws sub-points inside their line, and a chart with no mercy section", async () => {
  const rules = { ...presetRules("blank"), sections: [{ title: "Quidditch", body: "- one\n  - under one" }], kneelChart: defaultKneelChart(true) };
  const view = rulesView(await leagueRulesPage(league({ rules })));
  const html = renderToStaticMarkup(React.createElement(RulesView, { view }));
  assert.match(html, /<li>one<ul><li>under one<\/li><\/ul><\/li>/);
  const chart = /<caption>Kneel-out chart<\/caption>[\s\S]*?<tbody>([\s\S]*?)<\/tbody>/.exec(html)![1];
  assert.equal(chart.split("<tr>").length - 1, 4);
  assert.ok(html.includes("Kneeling out the game"));
  assert.doesNotMatch(html, /Nothing written/);
});

test("Indent and Outdent in the editor", () => {
  const text = "Intro\n- one\n- two\nplain\n\n- three";
  const two = text.indexOf("- two"), plain = text.indexOf("plain");
  const down = indentLines(text, two + 3, two + 3, 1)!;
  assert.equal(down.text, "Intro\n- one\n  - two\nplain\n\n- three");
  assert.equal(down.start, two + 5);
  assert.equal(down.end, two + 5);
  // again: nothing to do, so Tab leaves the box; back out puts it as it was
  assert.equal(indentLines(down.text, down.start, down.end, 1), null);
  assert.deepEqual(indentLines(down.text, down.start, down.end, -1), { text, start: two + 3, end: two + 3 });
  assert.equal(indentLines(text, two, two, -1), null);
  // a line with no dash gets one from the button, and is left alone by Tab
  assert.equal(indentLines(text, plain, plain, 1)!.text, "Intro\n- one\n- two\n  - plain\n\n- three");
  assert.equal(indentLines(text, plain, plain, 1, true), null);
  assert.equal(indentLines(text, 0, 0, 1, true), null);
  // several lines at once, blank ones skipped; a selection ending at a line's start leaves that line
  assert.equal(indentLines(text, text.indexOf("- one"), text.length, 1)!.text, "Intro\n  - one\n  - two\n  - plain\n\n  - three");
  const some = indentLines(text, text.indexOf("- one"), plain, 1)!;
  assert.equal(some.text, "Intro\n  - one\n  - two\nplain\n\n- three");
  assert.equal(some.text.slice(some.start, some.end), "  - one\n  - two\n"); // the selection still covers the lines
  // both lines sit under the paragraph, with no bullet to go under: a plain list still
  assert.deepEqual(rulesBlocks({ title: "", lines: some.text.split("\n") })[1], { list: true, lines: ["one", "two"] });
});

test("a wrapped line doesn't end on a single word", async () => {
  const font = woffMetrics((await cardFonts()).find((f) => f.name === "Barlow Condensed" && f.weight === 700)!.data);
  const words = "The defense must call timeout after that first down play if it wants the ball back before the game ends tonight".split(" ");
  let fixed = 0;
  for (let n = 4; n <= words.length; n++) {
    const text = words.slice(0, n).join(" "), head = words.slice(0, n - 1).join(" ");
    const full = wrapCount(font, text, 28, 700);
    const width = noOrphan(font, text, 28, 700);
    assert.equal(wrapCount(font, text, 28, width), full, text); // the height the layout counted still holds
    if (full < 2) assert.equal(width, 700);
    else {
      assert.equal(wrapCount(font, head, 28, width), full, `"${words[n - 1]}" is alone: ${text}`);
      if (width < 700) fixed++;
    }
  }
  assert.ok(fixed > 0);
});

test("a merge that fails leaves the sections as they are", () => {
  const sections = rulesToText(presetRules("standard"));
  const broken = { get padding(): never { throw new Error("broken"); } } as unknown as LeagueRules;
  const log = console.error;
  console.error = () => {};
  try {
    const cards = cardsOrPlain(sections, broken);
    assert.deepEqual(cards.map((c) => [c.title, c.lines]), sections.map((s) => [s.title, s.lines]));
    assert.deepEqual(cards.map((c) => c.anchor), sections.map((s, i) => sectionAnchor(s.title, i)));
  } finally {
    console.error = log;
  }
});

// ---------- the kneel chart ----------

const TIMES = ["2:00", "1:20", "0:40", null];
const timesOf = (r: LeagueRules) => r.kneelChart.rows.map((x) => x.time);
const withKneel = (sections: { title: string; body: string }[], on = true) => ({ ...presetRules("blank"), sections, kneelChart: defaultKneelChart(on) });
const MERCY = { title: "Mercy Rule", body: "- No passing touchdowns." };

test("the kneel chart: its usual times, on in the templates with a mercy rule, off for a document without one", () => {
  for (const r of Object.values(RULE_PRESETS)) assert.deepEqual(timesOf(r), TIMES);
  const old = checkRules({ sections: [MERCY] });
  assert.ok(old.ok);
  assert.deepEqual(old.rules.kneelChart, { on: false, rows: TIMES.map((time, timeouts) => ({ timeouts, time })) });
  assert.equal(savedRules().kneelChart.on, false);
  assert.equal(toForm(savedRules()).kneelChart.times[3], "can't");
});

test("kneel times are m:ss or can't; a bad one is refused on save and only drops the chart on read", () => {
  for (const [typed, want] of [["2:00", "2:00"], [" 01:20 ", "1:20"], ["0:40", "0:40"], ["can't", null], ["Can’t", null], ["cant", null]] as const) assert.equal(kneelTime(typed), want, typed);
  const f = toForm(presetRules("standard"));
  f.kneelChart.times = ["1:50", "1:10", "can't", "can't"];
  const settings: Record<string, unknown> = {};
  const saved = saveRules(settings, fromForm(f), rulesVersion(settings), false);
  assert.ok(saved.ok);
  assert.deepEqual(timesOf(saved.rules), ["1:50", "1:10", null, null]);
  assert.deepEqual(toForm(saved.rules).kneelChart, f.kneelChart);

  for (const bad of ["", "2", "1:75", "90", "never", "1:2"]) {
    f.kneelChart.times[1] = bad;
    const r = saveRules(settings, fromForm(f), rulesVersion(settings), false);
    assert.ok(!r.ok && r.code === "invalid", bad);
    assert.equal(r.errors.length, 1);
    assert.match(formErrors(r.errors)[0], /^Kneel chart: with 1 timeout, the time should be minutes and seconds like 1:20, or can't/);
  }
  assert.deepEqual(timesOf(saved.rules), ["1:50", "1:10", null, null]); // nothing was changed
  // a hand-made bad chart costs only the chart
  for (const kneelChart of ["x", { on: true, rows: "x" }, { on: true, rows: [{ timeouts: 9, time: "1:00" }] }, { on: true, rows: [{ timeouts: 0, time: 5 }] }]) {
    const read = rulesFrom({ rules: { ...presetRules("standard"), kneelChart } });
    assert.equal(read.note, undefined);
    assert.equal(read.rules.kneelChart.on, false);
    assert.equal(read.rules.roster.on, true);
    assert.ok(!checkRules({ kneelChart }).ok);
  }
});

test("rules save and version with and without a kneel chart", () => {
  const without: Partial<LeagueRules> = presetRules("standard");
  delete without.kneelChart;
  const settings: Record<string, unknown> = { rules: structuredClone(without) };
  const version = rulesVersion(settings);
  const saved = saveRules(settings, without, version, false);
  assert.ok(saved.ok && saved.version === rulesVersion(settings) && !saved.rules.kneelChart.on);
  const on = saveRules(settings, { ...without, kneelChart: defaultKneelChart(true) }, saved.version, false);
  assert.ok(on.ok && on.rules.kneelChart.on && on.version !== saved.version);
  // jsonb gives keys back in any order
  assert.equal(rulesVersion({ ...settings, rules: Object.fromEntries(Object.entries(settings.rules as object).reverse()) }), on.version);
});

test("the chart goes under the mercy rule, on the page and in /rules", async () => {
  const rules = withKneel([{ title: "Chew Clock", body: "- x" }, MERCY]);
  const lg = league({ rules });
  const site = await siteCards(lg);
  assert.deepEqual(site.map((s) => [s.title, Boolean(s.kneel)]), [["Chew Clock", false], ["Mercy Rule", true]]);
  const text = textOf(await ask(lg, "Mercy Rule")).embeds![0].description!;
  assert.equal(text, "- No passing touchdowns.\n\n**Defense timeouts → must kneel out from 1st down at**\n• 0 timeouts: 2:00 or less\n• 1 timeout: 1:20 or less\n• 2 timeouts: 0:40 or less\n• 3 timeouts: can't");
  const page = wordsOf(await rulesSectionPictures("Demo", cardsFor(rules)[1]));
  for (const words of ["Kneel-out chart", "Defense timeouts", "Must kneel out from 1st down at", "2:00 or less", "1:20 or less", "0:40 or less", "Can't"]) assert.ok(page.includes(words), words);
  assert.ok(page.indexOf("No passing touchdowns.") < page.indexOf("Kneel-out chart"));
  assert.ok(!page.includes('"Checked"'));
});

test("with no mercy section the chart is a section of its own; off, it's nowhere", async () => {
  const lg = league({ rules: withKneel([{ title: "Chew Clock", body: "- x" }, { title: "Trading", body: "- y" }]) });
  const site = await siteCards(lg);
  assert.deepEqual(site.map((s) => s.title), ["Chew Clock", "Kneeling out the game", "Trading"]);
  assert.deepEqual(rulesChoices(lg, "").map((c) => c.value), site.map((s) => s.title));
  const own = textOf(await ask(lg, "kneeling")).embeds![0];
  assert.equal(own.url, `${BASE}/l/demo/rules#${site[1].id}`);
  assert.match(own.description!, /^\*\*Defense timeouts/);
  const overview = wordsOf(await rulesOverviewPictures("Demo", cardsFor(withKneel([]))));
  assert.ok(overview.includes("Kneeling out the game") && overview.includes('"Chart"'));

  for (const sections of [[MERCY], [{ title: "Chew Clock", body: "- x" }]]) {
    const off = league({ rules: withKneel(sections, false) });
    const cards = await siteCards(off);
    assert.deepEqual(cards.map((s) => s.title), sections.map((s) => s.title));
    assert.ok(cards.every((s) => !s.kneel));
    assert.doesNotMatch(textOf(await ask(off, sections[0].title)).embeds![0].description!, /Defense timeouts/);
  }
});

test("a chart keeps the usual time for a row it isn't given; repeated rows and a switch that isn't one are refused", () => {
  const read = parseRules({ kneelChart: { on: true, rows: [{ timeouts: 2, time: "0:30" }] } });
  assert.ok(read.ok);
  assert.deepEqual(read.rules.kneelChart.on, true);
  assert.deepEqual(timesOf(read.rules), ["2:00", "1:20", "0:30", null]);
  for (const kneelChart of [{ on: true, rows: [{ timeouts: 1, time: "1:00" }, { timeouts: 1, time: "1:10" }] }, { on: "yes" }]) {
    assert.ok(!checkRules({ kneelChart }).ok);
    const lenient = parseRules({ kneelChart });
    assert.ok(lenient.ok && !lenient.rules.kneelChart.on);
  }
});

test("the chart's own section takes another title if one has it, and two mercy sections share one chart", () => {
  const titled = cardsFor(withKneel([{ title: "Kneeling out the game", body: "- x" }]));
  assert.deepEqual(titled.map((c) => [c.title, Boolean(c.kneel)]), [["Kneeling out the game (2)", true], ["Kneeling out the game", false]]); // in the game group, ahead of the written one
  assert.equal(new Set(titled.map((c) => c.anchor)).size, 2);
  const two = cardsFor(withKneel([MERCY, { title: "Mercy Rule, playoffs", body: "- y" }]));
  assert.deepEqual(two.map((c) => [c.title, Boolean(c.kneel)]), [["Mercy Rule", true], ["Mercy Rule, playoffs", false]]);
});

test("the chart and sub-points change nothing the audits read", () => {
  const plain = presetRules("standard");
  plain.autoAudit.on = true;
  const nested = { ...plain, kneelChart: defaultKneelChart(true), sections: [{ title: "Mercy Rule", body: "- a\n  - b" }] };
  const posted = { players: ["x"] };
  const settings: Record<string, unknown> = { auditPosted: structuredClone(posted) };
  assert.ok(saveRules(settings, nested, rulesVersion(settings), false).ok);
  assert.deepEqual(settings.audit, toAuditRules(plain));
  assert.deepEqual(settings.auditPosted, posted);
});

test("search keeps the kneel chart only when it matches", async () => {
  const v = rulesView(await leagueRulesPage(league({ rules: withKneel([MERCY]) })));
  const found = (q: string) => searchGroups(v.groups, q).flatMap((g) => g.sections);
  assert.ok(found("kneel")[0].kneel && !found("kneel")[0].blocks.length);
  assert.ok(found("mercy")[0].kneel);
  assert.equal(found("passing touchdowns")[0].kneel, undefined);
  assert.deepEqual(found("quidditch"), []);
});

// ---------- the Discord import is gone ----------

test("the rules import's route and code are removed", () => {
  for (const path of [
    "src/app/api/leagues/[slug]/admin/rules-import/route.ts", "src/components/league/RulesImportPanel.tsx",
    "src/lib/discord/rulesImport.ts", "src/lib/discord/rulesImportDb.ts",
  ]) assert.ok(!existsSync(path), path);
});
