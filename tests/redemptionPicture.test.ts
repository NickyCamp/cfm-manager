// The #redemption-info picture: it draws to a real PNG and grows with its options and items instead of clipping. No network; made-up data.
import { test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { itemEffect, REDEMPTION_W, redemptionInfoLayout, renderRedemptionInfo } from "../src/lib/discord/redemptionInfoImage";
import { CUSTOM_KEY, DEV_STEP_KEY, grantLabel, MINI_OR_BULK_KEY, specialOf } from "../src/lib/redemptions/specials";
import type { RedemptionEvent, RedemptionOption } from "../src/lib/redemptions/types";
import { ITEMS } from "../src/lib/store/items";

(globalThis as { React?: unknown }).React = React; // the picture files use the automatic JSX runtime

const option = (label: string, items: [key: string, qty: number, text?: string][]): RedemptionOption => ({
  id: label, label, items: items.map(([grantKey, qty, text], n) => ({ id: `${label}-${n}`, grantKey, qty, label: grantLabel(grantKey, text), special: specialOf(grantKey, text) })),
});
const event = (options: RedemptionOption[], over: Partial<RedemptionEvent> = {}): RedemptionEvent => ({
  id: "e", title: "Holiday Redemption", opensAt: "2026-12-24T05:00:00.000Z", closesAt: "2027-01-08T04:59:00.000Z", useBy: null,
  countLimits: false, applyRatingCaps: false, publishedAt: "2026-12-21T00:00:00.000Z", options, ...over,
});
const EXAMPLE = event([
  option("Option A", [[DEV_STEP_KEY, 2], ["steroid", 2], ["ota_xl", 3], ["amnesty", 1]]),
  option("Option B", [[DEV_STEP_KEY, 1], ["steroid", 1], [MINI_OR_BULK_KEY, 3], ["ota_xl", 5]]),
]);
const LEAGUE = { leagueName: "Example League", storeOn: true };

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
  assert.equal(itemEffect(MINI_OR_BULK_KEY), "+1 ACC/AGI/COD/JMP or +10 lbs +2 STR, pick at use");
  for (const i of ITEMS) assert.ok(itemEffect(i.key), i.key);
});

test("six options of eight items, long names and a use-by with both switches on: the picture grows and still draws", async () => {
  const keys = ITEMS.map((i) => i.key);
  const many = Array.from({ length: 6 }, (_, n) => option(`Option ${n + 1} with a much longer name`.slice(0, 40), [
    ...keys.slice(n, n + 6).map((k): [string, number] => [k, 99]),
    [CUSTOM_KEY, 1, "A very long custom grant: your choice of jersey number, celebration and a new nickname for one player on your roster"],
    [CUSTOM_KEY, 2, "x".repeat(120)],
  ]));
  const big = event(many, { title: "The very long end of season holiday redemption event for everyone 2027", useBy: "2027-02-01T05:00:00.000Z", countLimits: true, applyRatingCaps: true });
  await png(big);
  const [small, large] = await Promise.all([redemptionInfoLayout(EXAMPLE, LEAGUE), redemptionInfoLayout(big, LEAGUE)]);
  assert.ok(large.height > small.height * 2);
});

test("the switches add lines only when they are on and the store is", async () => {
  const height = async (over: Partial<RedemptionEvent>, storeOn = true) => (await redemptionInfoLayout({ ...EXAMPLE, ...over }, { ...LEAGUE, storeOn })).height;
  const plain = await height({});
  assert.ok((await height({ countLimits: true })) > plain);
  assert.ok((await height({ countLimits: true, applyRatingCaps: true })) > (await height({ countLimits: true })));
  assert.equal(await height({ countLimits: true, applyRatingCaps: true }, false), plain);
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
