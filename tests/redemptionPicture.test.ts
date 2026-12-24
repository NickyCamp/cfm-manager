// The #redemption-info picture: it draws to a real PNG and grows with its options and items instead of clipping. No network; made-up data.
import { test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { itemEffect, REDEMPTION_W, redemptionInfoLayout, renderRedemptionInfo } from "../src/lib/discord/redemptionInfoImage";
import { infoLines } from "../src/lib/discord/redemptionTracker";
import { DEFAULT_REDEMPTION_CATALOG, grantLabel } from "../src/lib/redemptions/inventory";
import { CUSTOM_KEY, DEV_STEP_KEY, MINI_OR_BULK_KEY, specialOf } from "../src/lib/redemptions/specials";
import type { RedemptionEvent, RedemptionOption } from "../src/lib/redemptions/types";
import { ITEMS } from "../src/lib/store/items";

(globalThis as { React?: unknown }).React = React; // the picture files use the automatic JSX runtime

const option = (label: string, items: [key: string, qty: number, text?: string][]): RedemptionOption => ({
  id: label, label, items: items.map(([grantKey, qty, text], n) => ({ id: `${label}-${n}`, grantKey, qty, label: grantLabel(grantKey, DEFAULT_REDEMPTION_CATALOG, text), special: specialOf(grantKey, text) })),
});
const event = (options: RedemptionOption[], over: Partial<RedemptionEvent> = {}): RedemptionEvent => ({
  id: "e", title: "Holiday Redemption", opensAt: "2026-12-24T05:00:00.000Z", closesAt: "2027-01-08T04:59:00.000Z", useBy: null,
  publishedAt: "2026-12-21T00:00:00.000Z", options, ...over,
});
const EXAMPLE = event([
  option("Option A", [[DEV_STEP_KEY, 2], ["steroid", 2], ["ota_xl", 3], ["amnesty", 1]]),
  option("Option B", [[DEV_STEP_KEY, 1], ["steroid", 1], [MINI_OR_BULK_KEY, 3], ["ota_xl", 5]]),
]);
const LEAGUE = { leagueName: "Example League" };

async function png(e: RedemptionEvent, o = LEAGUE) {
  const data = Buffer.from(await (await renderRedemptionInfo(e, o)).arrayBuffer());
  assert.equal(data.subarray(1, 4).toString("latin1"), "PNG");
  assert.equal(data.readUInt32BE(16), REDEMPTION_W);
  assert.equal(data.readUInt32BE(20), (await redemptionInfoLayout(e, o)).height);
  return data;
}

test("the example event draws to a PNG", async () => { await png(EXAMPLE); });

test("every item has a few words for what it does", () => {
  assert.equal(itemEffect(DEV_STEP_KEY), "One dev step on any player");
  assert.equal(itemEffect(MINI_OR_BULK_KEY), "+1 ACC, AGI, COD, JMP or +10 lbs, +2 STR, pick at use");
  for (const i of DEFAULT_REDEMPTION_CATALOG.items) assert.ok(itemEffect(i.key), i.key);
  assert.equal(itemEffect("c_gone"), "An admin does this one as written");
});

test("six options of eight items, long names and a use-by: the picture grows and still draws", async () => {
  const keys = ITEMS.map((i) => i.key);
  const many = Array.from({ length: 6 }, (_, n) => option(`Option ${n + 1} with a much longer name`.slice(0, 40), [
    ...keys.slice(n, n + 6).map((k): [string, number] => [k, 99]),
    [CUSTOM_KEY, 1, "A very long custom grant: your choice of jersey number, celebration and a new nickname for one player on your roster"],
    [CUSTOM_KEY, 2, "x".repeat(120)],
  ]));
  const big = event(many, { title: "The very long end of season holiday redemption event for everyone 2027", useBy: "2027-02-01T05:00:00.000Z" });
  await png(big);
  const [small, large] = await Promise.all([redemptionInfoLayout(EXAMPLE, LEAGUE), redemptionInfoLayout(big, LEAGUE)]);
  assert.ok(large.height > small.height * 2);
});

test("one option takes the full width; an emoji in a title doesn't stop the picture", async () => {
  await png(event([option("Option A", [[DEV_STEP_KEY, 1]])], { title: "Holiday \u{1F381} gifts" }));
});

/** Every piece of text in the picture's tree. */
function words(node: unknown): string {
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(words).join(" ");
  return node && typeof node === "object" ? words((node as { props?: { children?: unknown } }).props?.children) : "";
}

test("after picking closes the pick line is gone, and after the use-by date the picture says the items expired", async () => {
  const dated = { ...EXAMPLE, useBy: "2027-02-01T05:00:00.000Z" };
  const said = async (o: { closed?: boolean; expired?: boolean }) => words((await redemptionInfoLayout(dated, { ...LEAGUE, ...o })).node);
  const open = await said({});
  assert.match(open, /Anything unused expires then/);
  assert.match(open, /Pick one option/);
  const closed = await said({ closed: true });
  assert.match(closed, /Anything unused expires then/);
  assert.doesNotMatch(closed, /Pick one option/);
  const expired = await said({ closed: true, expired: true });
  assert.match(expired, /Use-by passed Mon, Feb 1, 12:00 AM ET: unused items have expired\./);
  assert.doesNotMatch(expired, /Anything unused expires then|Pick one option/);
  await png(dated, { ...LEAGUE, closed: true, expired: true } as typeof LEAGUE);
});

const OR_OL = "7 rating points, no cap per rating, or an OL-OTA-XL (12 rating points, OL only), pick at use";
const olOff = { ...DEFAULT_REDEMPTION_CATALOG, items: DEFAULT_REDEMPTION_CATALOG.items.map((i) => (i.key === "ol_ota_xl" ? { ...i, enabled: false } : i)) };

test("an OTA-XL says it can be an OL-OTA-XL, in the picture and in words, while the inventory has that on", async () => {
  const text = (catalog = DEFAULT_REDEMPTION_CATALOG) => infoLines(EXAMPLE, { link: "https://site.test", catalog }).join("\n");
  const picture = async (catalog = DEFAULT_REDEMPTION_CATALOG) => words((await redemptionInfoLayout(EXAMPLE, { ...LEAGUE, catalog })).node);

  assert.equal(itemEffect("ota_xl"), OR_OL);
  assert.ok((await picture()).includes(OR_OL));
  assert.ok(text().includes(`• 3 × OTA-XL: ${OR_OL}\n`) && text().includes(`• 5 × OTA-XL: ${OR_OL}\n`));

  // off: both as they were
  assert.equal(itemEffect("ota_xl", olOff), "7 rating points, no cap per rating");
  assert.doesNotMatch(await picture(olOff), /OL-OTA-XL|pick at use, |or an/);
  assert.ok(text(olOff).includes("• 3 × OTA-XL\n"));
  assert.doesNotMatch(text(olOff), /OL-OTA-XL/);

  // a limit the OL one has and the plain one doesn't is still said
  const capped = { ...DEFAULT_REDEMPTION_CATALOG, items: DEFAULT_REDEMPTION_CATALOG.items.map((i) => (i.key === "ol_ota_xl" && i.effect.kind === "points" ? { ...i, effect: { ...i.effect, perAttribute: 6 } } : i)) };
  assert.match(itemEffect("ota_xl", capped), /or an OL-OTA-XL \(12 rating points, up to \+6 each, OL only\), pick at use$/);

  // the other items are as they were
  assert.equal(itemEffect("ol_ota_xl"), "12 rating points, no cap per rating");
  assert.equal(itemEffect("ota"), itemEffect("ota", olOff));
  assert.ok(text().includes("• 2 × Steroid\n"));
});
