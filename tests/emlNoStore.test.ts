// EML has no store path (Nick): not on the team Abilities tab, not in the /playabilityrec picture. NCL keeps both.
// The limited ability board starts closed in both, and the upgrades table's path filter narrows "How to upgrade" to
// the picked path. Made-up players only; the calculator's ticks are in archetypeIncentivesParam.test.ts. Run with `npm test`.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AbilityRecommender } from "../src/components/league/AbilityRecommender";
import { abilityRecModel, type AbilityRecFull } from "../src/lib/discord/abilityRec";
import { abilityRecLayout, abilityRecMetrics, abilityRecNode } from "../src/lib/discord/abilityRecImage";
import { abilityRecImageUrl, abilityRecLineupImageUrl } from "../src/lib/discord/cardLink";
import type { CandidateAbility, RatingGap, TeamAbilityPlanInput } from "../src/lib/league/abilityRecommender";
import { buildTeamAbilityPlanInput } from "../src/lib/league/abilityRecommenderData";
import { DEFAULT_AUDIT_RULES } from "../src/lib/league/audit";
import { isEmlSlug } from "../src/lib/league/emlIncentives";
import { RATING_SHORT } from "../src/lib/league/ratings";
import type { LeagueData } from "../src/lib/league/types";
import { player, ratings, TIERS_NEXT } from "./fixtures/playerChangesFixture";

(globalThis as { React?: unknown }).React = React;

const gap = (key: string, have: number, min: number): RatingGap => ({
  key, label: key, short: RATING_SHORT[key] ?? key, have, min, delta: Math.max(0, min - have),
});

type Tier = "Bronze" | "Silver" | "Gold";
function ability(key: string, title: string, statScore: number, tier: Tier, missing?: RatingGap[]): CandidateAbility {
  return {
    key, title, kind: "Superstar", ctUrl: null, slotTiers: { 1: { tier, borderline: false }, 2: { tier, borderline: false } },
    nextHint: null, triggers: [], effects: [`fx_${key}`], schemeTags: [], limitRuleId: null, statScore, topLeaders: [],
    counterScore: 0, counters: [], leagueCount: 8, nextUpgrade: missing ? { tier: tier === "Bronze" ? "Silver" : "Gold", missing } : undefined,
  };
}
function rusher(id: number, name: string, candidates: CandidateAbility[], slots = 1): TeamAbilityPlanInput["players"][number] {
  return {
    id, name, pos: "LEDG", cohort: "LEDG", side: "defense", ovr: 90, dev: 2, jersey: id, age: 25, starter: true, priority: id,
    statLine: null, slots: [75, 80].slice(0, slots).map((ovr, i) => ({ n: i + 1, ovr, title: "", key: "", tier: "" })), lockedOvrs: [], candidates,
  };
}
const planInput = (slug: string, players: TeamAbilityPlanInput["players"]): TeamAbilityPlanInput => ({
  slug, teamAbbr: "CHI", teamName: "Chicago Bears", seasonLabel: "2028 Week 10", hasRatings: true, rules: [], violations: [], players,
});
/** The tab as the team page renders it. */
const tab = (input: TeamAbilityPlanInput) => renderToStaticMarkup(React.createElement(AbilityRecommender, { input, eml: isEmlSlug(input.slug) }));
/** Each upgrade row by player name: his badges and his "How to upgrade" cell. */
function rows(html: string) {
  const found = html.match(/<tr><td><div class="abrec-up-pid">.*?<\/tr>/g) ?? [];
  return Object.fromEntries(found.map((r) => [r.match(/class="strong"[^>]*>(.*?)<\/a>/)![1], {
    badges: r.match(/<div class="abrec-up-badges">(.*?)<\/div><\/td>/)![1],
    how: r.match(/<td><div class="abrec-up-paths">(.*)<\/div><\/td><\/tr>$/)![1].replace(/\u00a0/g, " "),
    all: r,
  }]));
}
const NOTHING = '<div class="abrec-up-path small muted">No Madden XP bucket or incentive reaches these ratings.</div>';
const POINTER = '<div class="abrec-up-path small muted">With each addition under Next-tier unlocks.</div>';
const BADGE = {
  madden: '<span class="abrec-st abrec-st-xp">Madden XP</span>',
  store: '<span class="abrec-st abrec-st-store">Store</span>',
  hybrid: '<span class="abrec-st abrec-st-hybrid">XP + Store</span>',
};

/** An addition: Xray would replace Bravo if he had these ratings. */
const addition = (id: number, name: string, missing: RatingGap[]) => rusher(id, name, [
  ability("alpha", "Alpha", 40, "Gold"), ability("bravo", "Bravo", 40, "Silver"), ability("xray", "Xray", 60, "Bronze", missing),
], 2);

const roster = () => [
  rusher(1, "Speed Only", [ability("a", "Edge Threat", 40, "Silver", [gap("speedRating", 90, 91)])]),
  rusher(2, "Both Paths", [ability("b", "Speedster", 40, "Silver", [gap("speedRating", 90, 91), gap("finesseMovesRating", 88, 90)])]),
  rusher(3, "Xp Only", [ability("c", "Bender", 40, "Silver", [gap("finesseMovesRating", 88, 90)])]),
  rusher(4, "Too Fast", [ability("d", "Sleeper", 40, "Silver", [gap("speedRating", 90, 92)])]),
  addition(5, "Adds Never", [gap("speedRating", 80, 82)]),
  addition(6, "Adds Priced", [gap("speedRating", 80, 81)]),
];
const NAMES = ["Adds Never", "Adds Priced", "Both Paths", "Speed Only", "Too Fast", "Xp Only"];

test("the tab: EML names the store nowhere, and keeps every player", () => {
  const eml = tab(planInput("eml27", roster()));
  assert.doesNotMatch(eml, /\bstore/i); // "restores" in an ability's reasons is not the store
  assert.deepEqual(Object.keys(rows(eml)).sort(), NAMES);
  assert.match(eml, /role="group" aria-label="Upgrade source filter"><button type="button" aria-current="page">All paths<\/button><button type="button">Madden XP<\/button><button type="button">Incentives<\/button><\/div>/);
  assert.match(eml, />· Madden XP archetype buckets &amp; incentives for next tiers<\/span>/);
  assert.match(eml, />How to upgrade<\/th>/);
  assert.match(eml, /only roll rarely in XP buckets; the incentive rows cover those\.<\/p>/);
});

test("the tab: an EML player's badge says Madden XP or nothing, and his cell is never blank for want of the store", () => {
  const r = rows(tab(planInput("eml27", roster())));
  assert.equal(r["Speed Only"].badges, "");
  assert.match(r["Speed Only"].how, />Incentives:<\/span> <strong>Speed × 1<\/strong>/);
  assert.equal(r["Both Paths"].badges, BADGE.madden);
  assert.match(r["Both Paths"].how, />Madden XP:<\/span>.*>Incentives:<\/span>/);
  // the incentive line already says why he can't get there, so no second "nothing reaches" line
  assert.equal(r["Too Fast"].badges, "");
  assert.match(r["Too Fast"].how, />Incentives:<\/span> <span class="small muted">can&#x27;t close these<\/span>.*SPD \+2 is past the \+1/);
  assert.doesNotMatch(r["Too Fast"].how, /reaches these ratings/);
  // an addition the incentives can't buy and the XP buckets don't train: nothing reaches it
  assert.equal(r["Adds Never"].badges, "");
  assert.equal(r["Adds Never"].how, NOTHING);
  assert.match(r["Adds Never"].all, /Incentives can&#x27;t get this/);
  // one they can buy: the price is on the addition, and the cell says where to look
  assert.equal(r["Adds Priced"].how, POINTER);
  assert.match(r["Adds Priced"].all, /Incentives: Speed/);
});

test("the tab: a slot coming gets the Spend Madden XP line on EML, store-only gaps or not", () => {
  const near = (p: TeamAbilityPlanInput["players"][number]) => ({ ...p, ovr: 93, lockedOvrs: [95] });
  const players = () => [
    near(rusher(1, "No Gaps", [])),
    near(rusher(2, "Speed Gap", [ability("a", "Edge Threat", 40, "Silver", [gap("speedRating", 90, 91)])])),
    near(rusher(3, "Has Bucket", [ability("c", "Bender", 40, "Silver", [gap("finesseMovesRating", 88, 90)])])),
  ];
  const SPEND = '<div class="abrec-up-path small muted">Spend Madden XP in his highest-OVR archetype to push 93 → 95 OVR.</div>';
  const eml = rows(tab(planInput("eml27", players())));
  assert.equal(eml["No Gaps"].how, SPEND);
  assert.match(eml["Speed Gap"].badges, /\+2 OVR → slot/);
  assert.match(eml["Speed Gap"].how, />Incentives:<\/span> <strong>Speed × 1<\/strong>/);
  assert.ok(eml["Speed Gap"].how.endsWith(SPEND), eml["Speed Gap"].how);
  assert.doesNotMatch(eml["Has Bucket"].how, /Spend Madden XP/);
  // NCL's Store line fills that cell instead, as before
  const ncl = rows(tab(planInput("ncl", players())));
  assert.equal(ncl["No Gaps"].how, SPEND);
  assert.match(ncl["Speed Gap"].how, />Store:<\/span>/);
  assert.doesNotMatch(ncl["Speed Gap"].how, /Spend Madden XP/);
});

test("the tab: NCL still has the store button, badges, lines, header and footnote", () => {
  const ncl = tab(planInput("ncl", roster()));
  const r = rows(ncl);
  assert.deepEqual(Object.keys(r).sort(), NAMES);
  assert.match(ncl, /role="group" aria-label="Upgrade source filter"><button type="button" aria-current="page">All paths<\/button><button type="button">Madden XP<\/button><button type="button">Store<\/button><\/div>/);
  assert.match(ncl, />· Madden XP archetype buckets &amp; league store targets for next tiers<\/span>/);
  assert.match(ncl, />How to upgrade \(Madden XP \/ Store\)<\/th>/);
  assert.match(ncl, /only roll rarely in XP buckets and are flagged as league store targets\.<\/p>/);
  assert.equal(r["Speed Only"].badges, BADGE.store);
  assert.equal(r["Speed Only"].how, '<div class="abrec-up-path"><div><span class="abrec-up-k">Store:</span> <span><strong class="abrec-up-store">+1 SPD</strong><span class="small muted"> (90→91)</span></span></div><div class="small muted">Physical / rare XP roll · rare in Speed Rusher</div></div>');
  assert.equal(r["Both Paths"].badges, BADGE.hybrid);
  assert.match(r["Both Paths"].how, />Madden XP:<\/span>.*>Store:<\/span>/);
  assert.match(r["Too Fast"].how, />Store:<\/span>/);
  assert.match(r["Adds Never"].all, /<span class="small muted"> · Store<\/span><\/li>/);
  assert.doesNotMatch(ncl, /incentive/i);
});

/** A league where one limited ability is in play and its next tier is short of a store rating. */
function boardLeague(over: Record<string, number>) {
  const p = player(1, { pos: "LEDG", ovr: 90, dev: 2, ratings: ratings(over), slots: [{ ovr: 75, locked: false, title: "", tier: "" }], abilities: [] });
  const d: LeagueData = { ...TIERS_NEXT, players: [p] };
  const rules = { ...DEFAULT_AUDIT_RULES, abilities: { ...DEFAULT_AUDIT_RULES.abilities, limited: "B.O.G.O." } };
  return { d, p, rules };
}

test("the limited ability board starts closed in both leagues, with its contents still on the page", () => {
  for (const slug of ["ncl", "eml27"]) {
    const { d, rules } = boardLeague({ finesseMovesRating: 89, staminaRating: 88 });
    const html = tab(buildTeamAbilityPlanInput(d, d.teams[0], slug, rules));
    assert.match(html, /<details class="panel abrec-lim-panel"><summary class="abrec-lim-sum"><span>Limited ability board /, slug);
    assert.match(html, /<table class="tbl abrec-lim-tbl">/, slug);
    assert.match(html, /<details class="panel abrec-up-panel" open="">/, `${slug}: the upgrades panel stays open`);
  }
});

/** The /playabilityrec model and its picture as markup, for one league. */
async function card(slug: string, over: Record<string, number>) {
  const { d, p, rules } = boardLeague(over);
  const model = abilityRecModel({ d, p, slug, rules, url: (x = "") => x, footer: undefined }) as AbilityRecFull;
  assert.equal(model.kind, "full");
  const picture = renderToStaticMarkup(abilityRecNode(abilityRecLayout(await abilityRecMetrics(), model)));
  return { model, picture };
}

test("playabilityrec: EML drops the Store rows and keeps the Madden XP ones", async () => {
  const both = { finesseMovesRating: 80, staminaRating: 80 };
  const ncl = await card("ncl", both), eml = await card("eml27", both);
  assert.ok(ncl.model.upgrade!.store.length > 0 && ncl.model.upgrade!.madden.length > 0, "the player has both paths");
  assert.match(ncl.picture, />STORE</);
  assert.deepEqual(eml.model.upgrade, { ...ncl.model.upgrade, store: [] });
  assert.match(eml.picture, />UPGRADE PATH</);
  assert.match(eml.picture, />MADDEN XP</);
  assert.doesNotMatch(eml.picture, />STORE</);
  assert.deepEqual(eml.model.upgrade!.store, []);
});

test("playabilityrec: an EML player whose only path was the store gets no empty Upgrade path panel", async () => {
  const staminaOnly = { finesseMovesRating: 89, powerMovesRating: 89, staminaRating: 88 };
  const ncl = await card("ncl", staminaOnly), eml = await card("eml27", staminaOnly);
  assert.ok(ncl.model.upgrade!.store.length > 0 && !ncl.model.upgrade!.madden.length && !ncl.model.upgrade!.nextSlot, "store is his only path");
  assert.match(ncl.picture, />UPGRADE PATH<.*>STORE</);
  assert.equal(eml.model.upgrade, null);
  assert.doesNotMatch(eml.picture, />UPGRADE PATH<|>STORE</);
});

test("playabilityrec: EML's player picture gets a new link, and NCL's stays as it was", () => {
  process.env.EA_TOKEN_KEY = "test-key";
  const version = (url: string) => new URL(url).searchParams.get("v");
  const chart = (slug: string) => version(abilityRecImageUrl("https://example.test", slug, 1, "balanced", "data1"));
  // the team picture never had Store rows, so its link is what both leagues' player links were built like before
  const lineup = (slug: string) => version(abilityRecLineupImageUrl("https://example.test", slug, 1, "team", "balanced", "all", "data1"));
  assert.equal(chart("ncl"), lineup("ncl"));
  assert.equal(lineup("eml27"), lineup("ncl"));
  assert.notEqual(chart("eml27"), lineup("eml27"));
});

// ---------------- the path filter narrows "How to upgrade" (Nick: "Narrow the column") ----------------

type Path = "all" | "madden" | "store" | "incentives";
const LABEL: Record<Path, string> = { all: "All paths", madden: "Madden XP", store: "Store", incentives: "Incentives" };

/** The upgrade rows with one filter picked. The filter is the only state on the tab that starts as "all". */
function filtered(t: TestContext, slug: string, path: Path) {
  const real = React.useState;
  const mock = t.mock.method(React, "useState", ((initial?: unknown) => real(initial === "all" ? path : initial)) as typeof React.useState);
  const html = tab(planInput(slug, filterRoster()));
  mock.mock.restore();
  assert.ok(html.includes(`<button type="button" aria-current="page">${LABEL[path]}</button>`), `${path} is the picked filter`);
  return rows(html);
}
const near = (p: TeamAbilityPlanInput["players"][number]) => ({ ...p, ovr: 93, lockedOvrs: [95] });
/** Bravo's next tier needs `own`; Xray would join the stack with `extra`. */
const twoWays = (id: number, name: string, own: RatingGap[], extra: RatingGap[]) => rusher(id, name, [
  ability("alpha", "Alpha", 40, "Gold"), ability("bravo", "Bravo", 40, "Silver", own), ability("xray", "Xray", 60, "Bronze", extra),
], 2);
const filterRoster = () => [
  ...roster(),
  near(rusher(7, "Slot Soon", [ability("a", "Edge Threat", 40, "Silver", [gap("speedRating", 90, 91)])])),
  twoWays(8, "Xp Extra", [gap("speedRating", 90, 91)], [gap("finesseMovesRating", 88, 89)]),
  twoWays(9, "Store Extra", [gap("finesseMovesRating", 88, 90)], [gap("speedRating", 80, 81)]),
  near(addition(10, "Priced Soon", [gap("speedRating", 80, 81)])),
  near(rusher(11, "No Gaps", [])),
  near(twoWays(12, "Xp Extra Soon", [gap("speedRating", 90, 91)], [gap("finesseMovesRating", 88, 89)])),
];

const XP = /<span class="abrec-up-k">Madden XP:<\/span>/;
const STORE = /<span class="abrec-up-k">Store:<\/span>/;
const INCENTIVES = /<span class="abrec-up-k">Incentives:<\/span>/;
const SPEND = /Spend Madden XP in his highest-OVR archetype/;

test("filter: EML Incentives leaves the incentive line alone in the cell", (t) => {
  const all = filtered(t, "eml27", "all"), r = filtered(t, "eml27", "incentives");
  assert.match(all["Both Paths"].how, XP);
  assert.match(all["Slot Soon"].how, SPEND);
  for (const name of ["Both Paths", "Xp Only", "Slot Soon", "Speed Only", "Xp Extra", "Store Extra"]) {
    assert.match(r[name].how, INCENTIVES, name);
    assert.doesNotMatch(r[name].how, XP, name);
    assert.doesNotMatch(r[name].how, SPEND, name);
  }
});

test("filter: EML Madden XP leaves the bucket blocks and the next-slot line, no incentive line", (t) => {
  const r = filtered(t, "eml27", "madden");
  for (const name of ["Both Paths", "Xp Only", "Store Extra"]) {
    assert.match(r[name].how, XP, name);
    assert.doesNotMatch(r[name].how, INCENTIVES, name);
  }
  const spend = '<div class="abrec-up-path small muted">Spend Madden XP in his highest-OVR archetype to push 93 → 95 OVR.</div>';
  assert.equal(r["No Gaps"].how, spend);
  assert.match(filtered(t, "eml27", "all")["Xp Extra Soon"].how, INCENTIVES);
  assert.equal(r["Xp Extra Soon"].how, spend);
});

test("filter: NCL Store and Madden XP each leave their own block", (t) => {
  const all = filtered(t, "ncl", "all"), store = filtered(t, "ncl", "store"), xp = filtered(t, "ncl", "madden");
  assert.match(all["Both Paths"].how, XP);
  assert.match(all["Both Paths"].how, STORE);
  assert.match(store["Both Paths"].how, STORE);
  assert.doesNotMatch(store["Both Paths"].how, XP);
  assert.match(xp["Both Paths"].how, XP);
  assert.doesNotMatch(xp["Both Paths"].how, STORE);
});

test("filter: a player with nothing under the picked path keeps every path, not a blank cell", (t) => {
  // listed under Madden XP by a "would add" entry only: no bucket block of his own
  const eml = filtered(t, "eml27", "all");
  assert.match(eml["Xp Extra"].how, INCENTIVES);
  assert.equal(filtered(t, "eml27", "madden")["Xp Extra"].how, eml["Xp Extra"].how);
  const ncl = filtered(t, "ncl", "all");
  assert.match(ncl["Xp Extra"].how, STORE);
  assert.equal(filtered(t, "ncl", "madden")["Xp Extra"].how, ncl["Xp Extra"].how);
  // listed under Store the same way: no store block of his own
  assert.match(ncl["Store Extra"].how, XP);
  assert.equal(filtered(t, "ncl", "store")["Store Extra"].how, ncl["Store Extra"].how);
  // listed under Incentives by a priced "would add" entry: no incentive line of his own
  assert.match(eml["Priced Soon"].how, SPEND);
  assert.equal(filtered(t, "eml27", "incentives")["Priced Soon"].how, eml["Priced Soon"].how);
});

test("filter: it narrows the cell only, never who is listed", (t) => {
  const names = (slug: string, path: Path) => Object.keys(filtered(t, slug, path)).sort();
  const without = (...out: string[]) => filterRoster().map((p) => p.name).filter((n) => !out.includes(n)).sort();
  assert.deepEqual(names("eml27", "madden"), without("Speed Only", "Too Fast", "Adds Never", "Adds Priced", "Slot Soon", "Priced Soon"));
  assert.deepEqual(names("eml27", "incentives"), without("Too Fast", "Adds Never", "No Gaps"));
  assert.deepEqual(names("ncl", "store"), without("Xp Only", "No Gaps"));
});

test("filter: NCL under All paths keeps every store and XP cell, cell for cell", () => {
  const xp = '<div class="abrec-up-path"><div><span class="abrec-up-k">Madden XP:</span> <strong class="abrec-up-bucket">Speed Rusher</strong> <span class="small muted">→ targets FMV</span></div><div class="small muted">Bucket usually upgrades: FMV, TAK, PUR, AWR, PRC, POW</div></div>';
  const speed = (n: number) => `<div class="abrec-up-path"><div><span class="abrec-up-k">Store:</span> <span><strong class="abrec-up-store">+${n} SPD</strong><span class="small muted"> (90→${90 + n})</span></span></div><div class="small muted">Physical / rare XP roll · rare in Speed Rusher</div></div>`;
  const spend = '<div class="abrec-up-path small muted">Spend Madden XP in his highest-OVR archetype to push 93 → 95 OVR.</div>';
  const cells = Object.fromEntries(Object.entries(rows(tab(planInput("ncl", filterRoster())))).map(([name, r]) => [name, r.how]));
  assert.deepEqual(cells, {
    "Speed Only": speed(1), "Both Paths": xp + speed(1), "Xp Only": xp, "Too Fast": speed(2), "Adds Never": POINTER, "Adds Priced": POINTER,
    "Slot Soon": speed(1), "Xp Extra": speed(1), "Store Extra": xp, "Priced Soon": spend, "No Gaps": spend, "Xp Extra Soon": speed(1),
  });
});


test("the tab: a player whose only upgrade is a would-add entry is pointed at it, not left blank", () => {
  const eml = rows(tab(planInput("eml27", roster()))), ncl = rows(tab(planInput("ncl", roster())));
  assert.equal(eml["Adds Priced"].how, POINTER);
  // one the incentives can't reach says so instead, which is the more useful line
  assert.equal(eml["Adds Never"].how, NOTHING);
  for (const name of ["Adds Never", "Adds Priced"]) assert.equal(ncl[name].how, POINTER, name);
  // a player with a path of his own keeps it and is told nothing extra
  for (const r of [eml, ncl]) assert.doesNotMatch(r["Both Paths"].how, /With each addition/);
});
