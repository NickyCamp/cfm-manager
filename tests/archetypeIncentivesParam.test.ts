// /l/<slug>/archetypes?player=<id>&incentives=1, the Abilities tab's link: the page starts with "EML Incentives" ticked in an
// EML league, and does nothing in any other. EML also has neither store tick (Nick: it has no store path).
// The real page over a made-up league (tests/fixtures/discordWorld.ts).
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { discordWorld, smallLeague } from "./fixtures/discordWorld";
import { ratings } from "./fixtures/playerChangesFixture";
import ArchetypesPage from "../src/app/l/[slug]/archetypes/page";
import { ArchetypeTool } from "../src/app/l/[slug]/archetypes/ArchetypeTool";
import arch from "../src/lib/league/archetypes.json";
import type { CalcArch } from "../src/lib/league/archetypeCalc";
import { RATING_LABEL } from "../src/lib/league/ratings";

(globalThis as { React?: unknown }).React = React;

const league = smallLeague();
const data = { ...league, players: [{ ...league.players[0], id: 1, dev: 2 as const, ratings: ratings({}), slots: [] }] };
const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} };

async function render(slug: string, incentives?: string | string[]) {
  const page = await ArchetypesPage({ params: Promise.resolve({ slug }), searchParams: Promise.resolve({ player: "1", incentives: incentives as string }) });
  return renderToStaticMarkup(React.createElement(AppRouterContext.Provider, { value: router as never }, page));
}

/** The ticks on the fastest path panel, and whether each is ticked. */
async function ticks(slug: string, incentives?: string | string[]) {
  const html = await render(slug, incentives);
  const found = [...html.matchAll(/<label class="ac-path-check"[^>]*><input type="checkbox"([^>]*)\/>(.*?)<\/label>/g)];
  return Object.fromEntries(found.map(([, attrs, label]) => [label.replace(/<!-- -->/g, "").trim().split(/[ :]/)[0], /\bchecked=""/.test(attrs)]));
}

test("?incentives=1 starts an EML league with EML Incentives ticked", async () => {
  discordWorld({ slug: "eml27test", data });
  assert.deepEqual(await ticks("eml27test", "1"), { "In-game": true, EML: true });
});

test("anything but 1 is off", async () => {
  discordWorld({ slug: "eml27off", data });
  for (const value of [undefined, "", "0", "true", "yes", "11", ["1", "1"]]) {
    assert.deepEqual(await ticks("eml27off", value), { "In-game": true, EML: false }, JSON.stringify(value));
  }
});

test("?incentives=1 does nothing for NCL", async () => {
  discordWorld({ slug: "ncltest", data });
  assert.deepEqual(await ticks("ncltest", "1"), { "In-game": true, Store: false, Christmas: false });
});

test("EML offers neither the Store rules tick nor the Christmas Bonus one; NCL offers both", async () => {
  discordWorld({ slug: "eml27ticks", data });
  for (const incentives of [undefined, "1"]) {
    assert.doesNotMatch(await render("eml27ticks", incentives), /Store rules|Christmas Bonus|store cap/);
  }
  discordWorld({ slug: "nclticks", data });
  const ncl = await render("nclticks");
  assert.match(ncl, /Store rules: /);
  assert.match(ncl, /Christmas Bonus rules: No cap/);
});

/** The calculator, for a member with a store, with every on/off state that starts off turned on: both store ticks among them. */
function allTicked(t: TestContext, slug: string) {
  const real = React.useState;
  t.mock.method(React, "useState", ((initial?: unknown) => real(initial === false ? true : initial)) as typeof React.useState);
  const p = { id: 1, n: "Made Up", pos: "WR", t: "CHI", ovr: 80, age: 25, dev: 2, ratings: ratings({}), slots: [], held: [] };
  const tool = React.createElement(ArchetypeTool, {
    slug, list: [], player: p, arch: arch as unknown as CalcArch, abilities: [], positions: ["WR"], labels: RATING_LABEL,
    store: { season: 3, cap: 91, canAct: true, viewer: "1" },
  });
  return renderToStaticMarkup(React.createElement(AppRouterContext.Provider, { value: router as never }, tool));
}

test("with the store ticks on, NCL gets the store panel", (t) => {
  const ncl = allTicked(t, "ncl");
  assert.match(ncl, /<input type="checkbox" checked=""\/> Store rules: /);
  assert.match(ncl, /<input type="checkbox" checked=""\/> Christmas Bonus rules: No cap/);
  assert.match(ncl, /Do this with the store/);
});

test("EML can't have a store tick on: no store panel even with both forced on", (t) => {
  assert.doesNotMatch(allTicked(t, "eml27"), /Do this with the store|Store rules|Christmas Bonus/);
});
