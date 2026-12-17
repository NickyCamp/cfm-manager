// Tests for the /draftorder picture: the order is the Draft page's round 1, a traded pick shows its holder with
// "(via <original team>)", the wording matches the page, the signed link, and the PNG is as tall as worked out.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ReactNode } from "react";
import { checkCardLink, draftOrderImageUrl, standingsImageUrl } from "../src/lib/discord/cardLink";
import { draftOrderNode, draftPicture, draftSubtitle, FOOT_TEXT, renderDraftOrder, TRACKER_DOWN, type Logos } from "../src/lib/discord/draftOrderImage";
import { draftOrder, recText, roundOrder } from "../src/lib/league/playoffs";
import { buildPickLedger, ownersKey, roundHolders, type PickMove } from "../src/lib/league/picks";
import { nextDraftYear } from "../src/lib/league/derive";
import { standingsLeague } from "./fixtures/standingsLeague";

const noLogos: Logos = new Map();
type El = { type: unknown; props?: { children?: ReactNode } & Record<string, unknown> };
function texts(node: unknown, out: string[] = []): string[] {
  if (node == null || typeof node === "boolean") return out;
  if (typeof node === "string" || typeof node === "number") { out.push(String(node)); return out; }
  if (Array.isArray(node)) { for (const n of node) texts(n, out); return out; }
  const el = node as El;
  if (typeof el.type === "function") return texts((el.type as (p: unknown) => unknown)(el.props), out);
  texts(el.props?.children, out);
  return out;
}

const mid = standingsLeague(14);
const own = new Map<number, number>();
/** Round 1's order as original team ids. */
const order = (d: typeof mid) => roundOrder(draftOrder(d).slots, 1).map((x) => x.c.id);

test("draft order picture: the Draft page's round 1, in its order, with its records", () => {
  const pic = draftPicture(mid, own);
  const want = roundOrder(draftOrder(mid).slots, 1);
  assert.equal(pic.rows.length, 32);
  assert.deepEqual(pic.rows.map((r) => r.team.id), want.map((x) => x.c.id));
  assert.deepEqual(pic.rows.map((r) => r.pick), Array.from({ length: 32 }, (_, i) => i + 1));
  assert.deepEqual(pic.rows.map((r) => r.record), want.map((x) => recText(x.c.w, x.c.l, x.c.t)));
  assert.equal(pic.year, nextDraftYear(mid), "the Draft page's heading year");
  assert.equal(pic.traded, 0);
  const t = texts(draftOrderNode(mid, "Test League", noLogos, own).node);
  assert.ok(t.includes("2029 Draft order · Round 1"));
  assert.ok(t.includes(FOOT_TEXT));
  assert.equal(FOOT_TEXT, "Traded picks come from trades logged on the site; EA's export doesn't list picks.");
  for (const x of want) assert.ok(t.includes(x.c.team.name), `${x.c.team.name} is drawn`);
  assert.ok(!t.some((x) => x.includes("(via")), "no pick traded, no note");
  assert.doesNotMatch(JSON.stringify(t), /—/, "no em dashes");
});

test("draft order picture uses the next undrafted class after the cap year rolls", () => {
  const rolled = { ...mid, season: { ...mid.season, capYear: mid.season.year + 1 }, players: [] };
  assert.equal(nextDraftYear(rolled), 2029, "without a rookie class, the current draft has not happened yet");
  const drafted = { ...rolled, players: [{ gone: false, team: 1, yearsPro: 0 }] as typeof mid.players };
  assert.equal(nextDraftYear(drafted), 2030);
  assert.equal(draftPicture(drafted, own).year, 2030);
  assert.ok(texts(draftOrderNode(drafted, "Test League", noLogos, own).node).includes("2030 Draft order · Round 1"));
});

test("draft order picture: a traded pick shows its holder and (via the original team), in the slot of the original", () => {
  const ids = order(mid);
  const [first, tenth] = [mid.teams.find((t) => t.id === ids[0])!, mid.teams.find((t) => t.id === ids[9])!];
  const holder = mid.teams.find((t) => t.id !== first.id && t.id !== tenth.id)!;
  const mv = (from: number, to: number, at: string): PickMove => ({ id: at, at, y: 2029, r: 1, o: from, from, to, src: "manual" });
  const ledger = buildPickLedger({ d: mid, events: [], moves: [mv(first.id, holder.id, "2028-10-01T00:00:00Z"), mv(tenth.id, holder.id, "2028-10-02T00:00:00Z")] });
  const owners = roundHolders(ledger, nextDraftYear(mid), 1, mid.teams); // the Draft page reads the same function
  const pic = draftPicture(mid, owners);
  assert.equal(pic.traded, 2);
  assert.equal(pic.rows[0].team.id, holder.id, "pick 1 is now the holder's");
  assert.equal(pic.rows[0].via?.id, first.id);
  assert.equal(pic.rows[9].via?.id, tenth.id);
  const c0 = roundOrder(draftOrder(mid).slots, 1)[0].c;
  assert.equal(pic.rows[0].record, recText(c0.w, c0.l, c0.t), "the record stays the original team's");
  const t = texts(draftOrderNode(mid, "Test League", noLogos, owners).node);
  assert.equal(t.filter((x) => x.startsWith("(via ")).length, 2);
  assert.ok(t.includes(`(via ${first.abbr})`) && t.includes(`(via ${tenth.abbr})`));
  assert.ok(t.indexOf(`(via ${first.abbr})`) < t.indexOf(`(via ${tenth.abbr})`), "in pick order");
  // the order itself is unchanged by trades
  assert.deepEqual(order(mid), ids);
});

test("draft order picture: groups are labelled as the Draft page does, and the subtitle matches its sentence", () => {
  const t = texts(draftOrderNode(mid, "Test League", noLogos, own).node);
  assert.ok(t.includes("Non-playoff"));
  assert.ok(t.includes("Playoff teams (current top 7 seeds)"), "before the playoffs the playoff group is the current top 7");
  assert.ok(t.includes("If the season ended today, through Week 14"));
  assert.equal(draftSubtitle(true, 18), "Playoff results applied");
  assert.equal(draftSubtitle(false, 5), "If the season ended today, through Week 5");
  assert.match(draftSubtitle(false, 0), /^No games played yet/);
});

test("draft order picture: signed link has its own signature and render version", (t) => {
  const before = process.env.EA_TOKEN_KEY;
  process.env.EA_TOKEN_KEY = "test-key-for-links";
  t.after(() => { if (before === undefined) delete process.env.EA_TOKEN_KEY; else process.env.EA_TOKEN_KEY = before; });
  const u = new URL(draftOrderImageUrl("https://example.test", "ncl", "v1"));
  assert.equal(u.pathname, "/api/discord/draftorder");
  const exp = Number(u.searchParams.get("e")), s = u.searchParams.get("s")!;
  assert.ok(checkCardLink("ncl", "draft", exp, s));
  assert.ok(!checkCardLink("ncl", "stand", exp, s), "it does not open /standings");
  assert.ok(!checkCardLink("other", "draft", exp, s), "the league is signed in");
  const su = new URL(standingsImageUrl("https://example.test", "ncl", "v1")).searchParams;
  assert.ok(!checkCardLink("ncl", "draft", Number(su.get("e")), su.get("s")!), "a standings link does not open /draftorder");
  const ver = (x: string) => new URL(x).searchParams.get("v");
  assert.notEqual(ver(draftOrderImageUrl("https://example.test", "ncl", "v1")), ver(draftOrderImageUrl("https://example.test", "ncl", "v2")));
  // the handler adds who holds the picks to the version: a newly approved trade is a new link
  const at = "2028-10-01T00:00:00Z";
  const holders = (moves: PickMove[]) => roundHolders(buildPickLedger({ d: mid, events: [], moves }), 2029, 1, mid.teams);
  const [x, y] = mid.teams;
  const traded = holders([{ id: "1", at, y: 2029, r: 1, o: x.id, from: x.id, to: y.id, src: "manual" }]);
  const link = (o: Map<number, number>) => ver(draftOrderImageUrl("https://example.test", "ncl", `p1|${ownersKey(o)}`));
  assert.notEqual(link(holders([])), link(traded));
  assert.equal(link(traded), link(new Map(traded)));
});

test("draft order picture draws to a PNG as tall as worked out (mid-season, finished and preseason)", async () => {
  for (const d of [mid, standingsLeague(17), standingsLeague(0)]) {
    const { height } = draftOrderNode(d, "Test League", noLogos, own);
    const res = await renderDraftOrder(d, "Test League", own, noLogos);
    assert.equal(res.headers.get("content-type"), "image/png");
    const png = Buffer.from(await res.arrayBuffer());
    assert.equal(png.subarray(1, 4).toString("latin1"), "PNG");
    assert.equal(png.readUInt32BE(16), 1000);
    assert.equal(png.readUInt32BE(20), height);
  }
});

test("draftOrderOwners reads the pick tracker's ledger (the Draft page's source), and a ledger that won't load means own picks", async (t) => {
  const { draftOrderOwners, sources } = await import("../src/lib/discord/pictures");
  const real = sources.pickLedger;
  t.after(() => { sources.pickLedger = real; });
  const [x, y] = mid.teams;
  const ledger = buildPickLedger({ d: mid, events: [], moves: [{ id: "1", at: "2028-10-01T00:00:00Z", y: 2029, r: 1, o: x.id, from: x.id, to: y.id, src: "manual" }] });
  sources.pickLedger = async () => ledger;
  const owners = await draftOrderOwners({ slug: "x", settings: {} }, mid);
  assert.deepEqual([...owners!], [...roundHolders(ledger, 2029, 1, mid.teams)]);
  assert.equal(owners!.get(x.id), y.id);
  // the ledger can't be trusted (no trade log, or the load threw): null, never "no trades"
  const quiet = console.error; console.error = () => {};
  try {
    sources.pickLedger = async () => null;
    assert.equal(await draftOrderOwners({ slug: "x" }, mid), null);
    sources.pickLedger = async () => { throw new Error("storage down"); };
    assert.equal(await draftOrderOwners({ slug: "x" }, mid), null);
  } finally { console.error = quiet; }
});

test("draft order picture with the pick tracker unavailable: the order is drawn, no pick is traded, and it says so", async () => {
  const pic = draftPicture(mid, null);
  assert.equal(pic.unavailable, true);
  assert.equal(pic.traded, 0);
  assert.deepEqual(pic.rows.map((r) => r.team.id), roundOrder(draftOrder(mid).slots, 1).map((x) => x.c.id), "same order as the Draft page");
  assert.equal(draftPicture(mid, own).unavailable, false);
  const t = texts(draftOrderNode(mid, "Test League", noLogos, null).node);
  assert.ok(t.includes(TRACKER_DOWN));
  assert.equal(TRACKER_DOWN, "Pick tracker unavailable: traded picks not shown.");
  assert.ok(!t.some((x) => x.startsWith("(via")));
  assert.ok(!texts(draftOrderNode(mid, "Test League", noLogos, own).node).includes(TRACKER_DOWN), "a working tracker with no trades doesn't say it");
  const { height } = draftOrderNode(mid, "Test League", noLogos, null);
  const png = Buffer.from(await (await renderDraftOrder(mid, "Test League", null, noLogos)).arrayBuffer());
  assert.equal(png.readUInt32BE(20), height);
  assert.ok(height > draftOrderNode(mid, "Test League", noLogos, own).height, "room for the extra line");
});
