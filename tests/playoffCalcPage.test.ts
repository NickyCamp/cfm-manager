// The playoff calculator on the server: the scenario picture's route (who may cache it, what fails how) and the Playoffs
// page around it (the real standings are always there). Fakes only (tests/fixtures/discordWorld.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { discordWorld } from "./fixtures/discordWorld";
import { standingsLeague } from "./fixtures/standingsLeague";
import { logged } from "./fakeLeagues";
import { standInSupabaseUser } from "../src/lib/supabase/server";
import { getLeagueData } from "../src/lib/league/load";
import { scenarioData } from "../src/lib/league/scenarioData";
import { encodeScenario, openGames, scenarioPicture, scenarioVersion } from "../src/lib/league/scenario";
import { scenarioView } from "../src/lib/discord/scenarioImage";
import { GET } from "../src/app/api/discord/scenario/route";
import Playoffs, { generateMetadata } from "../src/app/l/[slug]/playoffs/page";
import type { LeagueData } from "../src/lib/league/types";

(globalThis as { React?: unknown }).React = React;

test("the scenario picture: cached for others only for a public league at today's version; errors aren't cached", async (t) => {
  const w = discordWorld();
  const d = (await getLeagueData(w.slug))!; // read while the file is there; kept a minute
  const before = { ...process.env };
  process.env = { ...before, NEXT_PUBLIC_SUPABASE_URL: "http://stand-in.invalid", NEXT_PUBLIC_SUPABASE_ANON_KEY: "stand-in" };
  delete process.env.LOCAL_LEAGUE_DATA;
  standInSupabaseUser({ from: w.db.client.from });
  t.after(() => { process.env = before; standInSupabaseUser(null); });

  const data = scenarioData(d), v = scenarioVersion(d);
  const code = encodeScenario(data, { [openGames(data)[0].id]: "h" });
  const get = (o: { l?: string; s?: string; v?: string } = {}) =>
    GET(new Request(`https://example.test/api/discord/scenario?${new URLSearchParams({ l: o.l ?? w.slug, s: o.s ?? code, v: o.v ?? v })}`));
  const cache = async (o?: Parameters<typeof get>[0]) => {
    const res = await get(o);
    assert.deepEqual([res.status, res.headers.get("content-type")], [200, "image/png"]);
    assert.ok((await res.arrayBuffer()).byteLength > 1000);
    return res.headers.get("cache-control");
  };
  const PUBLIC = "public, max-age=600, s-maxage=3600", PRIVATE = "private, no-store";

  assert.equal(await cache(), PUBLIC);
  assert.equal(await cache({ v: "old" }), PRIVATE);
  assert.equal(await cache({ v: "" }), PRIVATE);
  d.overlaysUnread = true;
  assert.equal(await cache(), PRIVATE);
  delete d.overlaysUnread;

  w.row().is_public = false;
  assert.equal(await cache(), PRIVATE);
  w.row().is_public = true;
  // the league row reads, the visibility check doesn't
  let reads = 0;
  w.db.hooks.fail = (op) => (op.table === "leagues" && ++reads === 2 ? { message: "read failed" } : null);
  const unread = await logged(() => cache());
  assert.equal(unread.result, PRIVATE);
  assert.match(unread.log, /read failed/);
  w.db.hooks.fail = undefined;

  for (const [what, o] of [["unknown league", { l: "nobody" }], ["bad slug", { l: "no/such" }], ["long code", { s: "h".repeat(401) }]] as const) {
    assert.equal((await get(o)).status, 404, what);
  }
  // a mangled code draws today's picture
  assert.equal(await cache({ s: "<garbage>" }), PUBLIC);
  assert.deepEqual(scenarioView(data, "<garbage>").pic.conf, scenarioPicture(data).conf);

  // a drawing that throws (only once the picture is read) is an error, not a cached empty picture
  const colors = d.teams[0].primary;
  d.teams[0].primary = 5 as never;
  const broken = await logged(() => get());
  assert.deepEqual([broken.result.status, broken.result.headers.get("cache-control")], [500, "no-store"]);
  assert.match(broken.log, /scenario picture/);
  d.teams[0].primary = colors;
});

const page = async (slug: string, s?: string) => renderToStaticMarkup(await Playoffs({ params: Promise.resolve({ slug }), searchParams: Promise.resolve({ s }) }));
const league = async (data: LeagueData) => {
  const w = discordWorld({ data });
  return { slug: w.slug, d: (await getLeagueData(w.slug))! };
};
const NOTHING = /nothing left to pick/, NOT_SET_UP = /calculator couldn&#x27;t be set up/;
const real = (html: string) => {
  assert.match(html, /Playoff picture/);
  assert.match(html, /Division races/);
};

test("the page keeps the real standings whatever the link, and never draws the calculator on the server", async () => {
  const { slug, d } = await league(standingsLeague(16));
  const data = scenarioData(d);
  const good = encodeScenario(data, { [openGames(data)[0].id]: "h" });
  for (const s of [undefined, good, "garbage", good.replace(/^1\.2028/, "1.2001")]) {
    const html = await page(slug, s);
    real(html);
    assert.ok(!NOTHING.test(html) && !NOT_SET_UP.test(html), String(s));
    assert.ok(!html.includes("Games left"), "the calculator is drawn in the browser");
    assert.equal(html.includes("Loading the calculator"), s != null);
  }
});

test("the page without a calculator: a finished season's partial bracket, and no games at all", async () => {
  const done = standingsLeague(17);
  const [afc] = Object.values(scenarioPicture(scenarioData(done)).conf).map((s) => s.map((x) => x.c.id));
  done.games.push({ id: 901, stage: 1, week: 18, home: afc[2], away: afc[5], hs: 0, as: 0, final: false, simmed: false, gotw: false });
  const po = await league(done);
  const html = await page(po.slug);
  real(html);
  assert.match(html, /Wild Card/);
  assert.match(html, /Pick the bracket/);

  const none = standingsLeague(0);
  none.games = [];
  const empty = await league(none);
  const bare = await page(empty.slug);
  real(bare);
  assert.ok(!NOTHING.test(bare) && !bare.includes("pc-tabs"));
  const linked = await page(empty.slug, "1.2028.0.abc.h");
  real(linked);
  assert.match(linked, NOTHING);
});

test("the page says so when the calculator couldn't be set up", async () => {
  const { slug, d } = await league(standingsLeague(16));
  // only the calculator reads the season's year
  Object.defineProperty(d.season, "year", { get() { throw new Error("no year"); }, configurable: true });
  const r = await logged(() => page(slug, "1.2028.16.abc.h"));
  real(r.result);
  assert.match(r.result, NOT_SET_UP);
  assert.match(r.log, /playoff calculator data/);
  assert.ok(!NOT_SET_UP.test((await logged(() => page(slug))).result));
});

test("only a link that reads gets its own preview picture", async (t) => {
  // generateMetadata asks Next for the request's host; the export can only be swapped on the CommonJS module
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nav = require("next/headers") as { headers: unknown };
  const headers = nav.headers;
  nav.headers = async () => new Headers({ host: "example.test" });
  t.after(() => { nav.headers = headers; });

  const { slug, d } = await league(standingsLeague(16));
  const data = scenarioData(d);
  const code = encodeScenario(data, { [openGames(data)[0].id]: "h" });
  const meta = (s?: string) => generateMetadata({ params: Promise.resolve({ slug }), searchParams: Promise.resolve({ s }) });
  for (const s of [undefined, "", "garbage", code.replace(/^1\.2028/, "1.2001")]) assert.deepEqual(await meta(s), { title: "Playoff picture" });
  const good = await meta(code);
  assert.equal(good.title, "Playoff scenario");
  assert.deepEqual(good.openGraph!.images, [{ url: `https://example.test/api/discord/scenario?l=${slug}&s=${encodeURIComponent(code)}&v=${scenarioVersion(d)}` }]);
});
