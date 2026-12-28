// /l/<slug>/archetypes?player=<id>&incentives=1, the Abilities tab's link: the page starts with "EML Incentives" ticked in an
// EML league, and does nothing in any other. EML also has neither store tick (Nick: it has no store path).
// The real page over a made-up league (tests/fixtures/discordWorld.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { discordWorld, smallLeague } from "./fixtures/discordWorld";
import { ratings } from "./fixtures/playerChangesFixture";
import ArchetypesPage from "../src/app/l/[slug]/archetypes/page";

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

test("EML offers neither the Store rules tick nor the Christmas Bonus one, and no store panel; NCL offers both", async () => {
  discordWorld({ slug: "eml27ticks", data });
  for (const incentives of [undefined, "1"]) {
    assert.doesNotMatch(await render("eml27ticks", incentives), /Store rules|Christmas Bonus|store cap|ac-store/);
  }
  discordWorld({ slug: "nclticks", data });
  const ncl = await render("nclticks");
  assert.match(ncl, /Store rules: /);
  assert.match(ncl, /Christmas Bonus rules: No cap/);
});
