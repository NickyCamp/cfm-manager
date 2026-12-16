// Store tracker: reading UnbelievaBoat's store audit log (parse), matching item names, counting by season, and the rule flags.
// Pure checks (no Discord, no database); the IDs are made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { DEFAULT_SEASON_STARTS, EARLY_BUY_DAYS, ITEMS, ITEM_BY_KEY } from "../src/lib/store/items";
import { matchItem, maxSnowflake, parsePurchase, quantityOf, snowflakeAt, type LogMessage } from "../src/lib/store/parse";
import { buildReport, placePurchases, seasonOf, type StoredPurchase } from "../src/lib/store/report";
import { isMissingTable } from "../src/lib/store/db";
import { _test as tracker } from "../src/lib/discord/storeTracker";
import { footerLines } from "../src/lib/discord/storeTrackerImage";
const footerLinesFor = (r: ReturnType<typeof buildReport>) => footerLines(r, 400).map((l) => l.text);

(globalThis as { React?: unknown }).React = React; // the picture files use the automatic JSX runtime (see pictureAttachments.test.ts)

const USER = "100000000000000001", OTHER_USER = "100000000000000002";
let seq = 0;
/** A log message like UnbelievaBoat's: one "Balance updated" embed. */
function entry(lines: string[], o: { bot?: boolean; title?: string; at?: string } = {}): LogMessage {
  seq++;
  return { id: String(200000000000000000 + seq), timestamp: o.at || "2026-12-01T12:00:00.000Z", author: { bot: o.bot ?? true }, embeds: [{ author: { name: o.title ?? "Balance updated" }, description: lines.join("\n") }] };
}
const buy = (name: string, amount: string, o: { user?: string; at?: string; cash?: boolean } = {}) =>
  entry([`**User:** <@${o.user || USER}>`, o.cash === false ? `**Amount:** Cash: \`0\` | Bank: \`${amount}\`` : `**Amount:** Cash: \`${amount}\` | Bank: \`0\``, `**Reason:** buy item (${name})`], { at: o.at });

test("a purchase entry is read: user, item, quantity, time", () => {
  const p = parsePurchase(buy("OTA", "-15,000"))!;
  assert.equal(p.userId, USER);
  assert.equal(p.itemKey, "ota");
  assert.equal(p.qty, 1);
  assert.equal(p.amount, 15000);
  assert.equal(p.priceMismatch, false);
  assert.equal(p.boughtAt, "2026-12-01T12:00:00.000Z");
});

test("a name with nested brackets is taken whole, between 'buy item (' and the last ')'", () => {
  const p = parsePurchase(buy("S->SS Dev Upgrade (OL)", "-30,000"))!;
  assert.equal(p.rawName, "S->SS Dev Upgrade (OL)");
  assert.equal(p.itemKey, "sss_ol");
  const q = parsePurchase(buy("Bulking Diet Plan (+10lbs, -1 SPD, +2 STR; Max 1 per Season)", "-6,000"))!;
  assert.equal(q.rawName, "Bulking Diet Plan (+10lbs, -1 SPD, +2 STR; Max 1 per Season)");
  assert.equal(q.itemKey, "bulking");
});

test("the amount can be in the Bank column; cash and bank are added, as positive numbers", () => {
  assert.equal(parsePurchase(buy("Steroid (max 1 per season)", "-40,000", { cash: false }))!.amount, 40000);
  const split = entry([`**User:** <@${USER}>`, "**Amount:** Cash: `-10,000` | Bank: `-5,000`", "**Reason:** buy item (OTA)"]);
  const p = parsePurchase(split)!;
  assert.equal(p.amount, 15000);
  assert.equal(p.qty, 1);
});

test("admin changes, role-wide changes, other bots, people and resets are ignored without errors", () => {
  const admin = entry([`**User:** <@${USER}>`, "**Amount:** Cash: `-60,000` | Bank: `0`", "**Reason:** remove-money command: w3 miss", "**Actioned by:** <@100000000000000009>"]);
  const adminBuy = entry([`**User:** <@${USER}>`, "**Amount:** Cash: `-15,000` | Bank: `0`", "**Reason:** buy item (OTA)", "**Actioned by:** <@100000000000000009>"]);
  const role = entry(["**Role:** <@&100000000000000050> (32 members)", "**Amount:** Cash: `5,000` | Bank: `0`", "**Reason:** API PATCH: weekly prize"]);
  const add = entry([`**User:** <@${USER}>`, "**Amount:** Cash: `5,000` | Bank: `0`", "**Reason:** add-money command"]);
  const reset = entry([`**User:** <@${USER}>`], { title: "Balance reset" });
  const person = entry(["buy item (OTA)"], { bot: false });
  const noEmbed: LogMessage = { id: "1", timestamp: "2026-12-01T12:00:00.000Z", author: { bot: true } };
  const junk = entry(["**User:** <@x>", "**Amount:** Cash: `abc`", "**Reason:** buy item (OTA)"]);
  for (const m of [admin, adminBuy, role, add, reset, person, noEmbed, junk, {} as LogMessage]) assert.equal(parsePurchase(m), null);
});

test("quantity is the amount over the item's price: 60,000 of OTA is 4", () => {
  const p = parsePurchase(buy("OTA", "-60,000"))!;
  assert.equal(p.qty, 4);
  assert.equal(p.priceMismatch, false);
  assert.equal(parsePurchase(buy("S->SS Dev Upgrade", "-80,000"))!.qty, 2);
});

test("an amount that isn't a whole multiple counts 1 and is marked as a price mismatch", () => {
  const p = parsePurchase(buy("OTA", "-20,000"))!;
  assert.equal(p.qty, 1);
  assert.equal(p.priceMismatch, true);
  const cheap = parsePurchase(buy("OTA", "-1,000"))!;
  assert.equal(cheap.qty, 1);
  assert.equal(cheap.priceMismatch, true);
  assert.deepEqual(quantityOf(ITEM_BY_KEY.get("ota"), 0), { qty: 1, mismatch: true });
});

test("a name that matches nothing is 'other': one unit, never a mismatch", () => {
  for (const n of ["Full ReRoll", "Single Slot ReRoll", "Ability Purchase", "Ability Choice", "Trait Upgrade", "Extra Training Camp"]) {
    const p = parsePurchase(buy(n, "-12,345"))!;
    assert.equal(p.itemKey, "other", n);
    assert.equal(p.qty, 1);
    assert.equal(p.priceMismatch, false);
    assert.equal(p.rawName, n);
  }
});

test("every name seen in the log's history matches its store item", () => {
  const want: [string, string][] = [
    ["Extra OTA", "ota"], ["Extra OTA-XL", "ota_xl"], ["OTA", "ota"], ["OTA-XL", "ota_xl"], ["OL-OTA", "ol_ota"], ["OL-OTA-XL", "ol_ota_xl"],
    ["S->SS Dev Upgrade", "sss"], ["S->SS Dev Upgrade (OL)", "sss_ol"], ["S->SS (nonQB) Dev Upgrade", "sss"], ["S->SS (QB) Dev Upgrade", "sss"],
    ["S->SS Dev Upgrade (max 1 per season)", "sss"],
    ["SS->XF (nonQB) Dev Upgrade", "ssxf"], ["SS->XF (QB) Dev Upgrade", "ssxf_qb"], ["SS->XF Dev Upgrade", "ssxf"], ["SS->XF Dev Upgrade (OL)", "ssxf_ol"],
    ["N->S Dev Upgrade", "ns"], ["N->S Dev Upgrade (OL)", "ns_ol"],
    ["Steroid (max 1 per season)", "steroid"], ["Steroid (max 1 per season) +1 THP or +1 SPD+ACC+AGI+COD+JMP", "steroid"],
    ["SPD+ Steroid (+1 SPD, ACC, AGI and COD)", "steroid"], ["THP Steroid (+1 THP)", "steroid"],
    ["Bulking Diet Plan (+10lbs, -1 SPD, +2 STR)", "bulking"], ["Bulking Diet Plan (+10lbs, -1 SPD, +2 STR; Max 1 per Season)", "bulking"],
    ["AutoGen Rooke Name Change", "rookie_name"], ["AutoGen Rookie Name Change", "rookie_name"], ["Long Snapper School", "long_snapper"], ["Throwing Motion Change", "throwing_motion"],
    ["100% Amnesity Clause (max 1 per cycle)", "amnesty"], ["100% Amnesty Clause", "amnesty"], ["50% Amnesity Clause (max 1 per cycle)", "amnesty"],
    ["s->ss dev upgrade (ol)", "sss_ol"], ["S-&gt;SS Dev Upgrade", "sss"], ["S→SS Dev Upgrade", "sss"],
  ];
  for (const [name, key] of want) assert.equal(matchItem(name)?.key ?? "other", key, name);
  for (const n of ["Full ReRoll", "Single Slot ReRoll", "Ability Purchase", "Ability Choice", "Trait Upgrade", "Extra Training Camp"]) assert.equal(matchItem(n), undefined, n);
});

test("every item matches only itself under its own label's name (no overlapping rules)", () => {
  for (const name of ["Bulking Diet Plan", "Steroid", "N->S", "N->S (OL)", "S->SS", "S->SS (OL)", "SS->XF", "SS->XF (OL)", "SS->XF (QB)", "OTA", "OTA-XL", "OL-OTA", "OL-OTA-XL", "Rookie Name Change", "Throwing Motion", "Long Snapper", "Amnesty Clause"]) {
    assert.equal(ITEMS.filter((i) => i.test(name.toLowerCase())).length, 1, name);
  }
});

test("amnesty: a 50% line counts 1 with no mismatch flag; the 100% line is 85,000 each", () => {
  const half = parsePurchase(buy("50% Amnesity Clause (max 1 per cycle)", "-42,500"))!;
  assert.equal(half.itemKey, "amnesty");
  assert.equal(half.qty, 1);
  assert.equal(half.priceMismatch, false);
  const odd = parsePurchase(buy("50% Amnesity Clause", "-30,000"))!;
  assert.equal(odd.qty, 1);
  assert.equal(odd.priceMismatch, false);
  const full = parsePurchase(buy("100% Amnesity Clause (max 1 per cycle)", "-85,000"))!;
  assert.equal(full.itemKey, "amnesty");
  assert.equal(full.qty, 1);
  assert.equal(full.priceMismatch, false);
});

test("seasons: a purchase belongs to the latest season that started at or before it, at the boundary dates too", () => {
  const s = DEFAULT_SEASON_STARTS;
  assert.equal(seasonOf("2026-08-13T23:59:59.999Z", s), 0);
  assert.equal(seasonOf("2026-08-14T00:00:00.000Z", s), 1);
  assert.equal(seasonOf("2026-09-28T23:59:59.999Z", s), 1);
  assert.equal(seasonOf("2026-09-29T00:00:00.000Z", s), 2);
  assert.equal(seasonOf("2026-11-14T23:59:59.999Z", s), 2);
  assert.equal(seasonOf("2026-11-15T00:00:00.000Z", s), 3);
  assert.equal(seasonOf("2027-03-01T00:00:00.000Z", s), 3);
  assert.equal(seasonOf("2027-03-01T00:00:00.000Z", [...s, "2027-02-01T00:00:00.000Z"]), 4);
});

test("snowflakes: the first read starts after the season 1 start; the larger id wins", () => {
  // 2026-08-14 in Discord's id scheme: ((ms - 2015 epoch) << 22)
  const id = snowflakeAt(Date.parse(DEFAULT_SEASON_STARTS[0]));
  assert.equal(BigInt(id) >> BigInt(22), BigInt(Date.parse(DEFAULT_SEASON_STARTS[0])) - BigInt("1420070400000"));
  assert.equal(maxSnowflake("9", "10"), "10");
  assert.equal(maxSnowflake("1000000000000000001", "999999999999999999"), "1000000000000000001");
  assert.equal(maxSnowflake(undefined, "5"), "5");
});

// ---------- rule flags ----------
const S = DEFAULT_SEASON_STARTS;
const day = (season: number, d = 3) => new Date(Date.parse(S[season - 1]) + d * 86_400_000).toISOString();
let n = 0;
const bought = (key: string, season: number, qty = 1, o: { user?: string; name?: string; amount?: number; mismatch?: boolean; d?: number } = {}): StoredPurchase =>
  ({ discordUserId: o.user || USER, itemKey: key, rawName: o.name || key, qty, amount: o.amount ?? (ITEM_BY_KEY.get(key)?.price || 1000) * qty, priceMismatch: o.mismatch ?? false, boughtAt: day(season, o.d ?? ++n % 20 + 1) });
const rowOf = (r: ReturnType<typeof buildReport>, id = USER) => r.rows.find((x) => x.discordId === id)!;

test("counts per member per item for the season only, with Tickets spent; members with nothing still get a row", () => {
  const ps = [bought("ota", 3, 4), bought("steroid", 3), bought("ota", 2, 1), bought("ota", 3, 1, { user: OTHER_USER })];
  const r = buildReport(3, S, ps, [{ discordId: "100000000000000003", name: "Quiet Member", teamAbbr: "NYG" }]);
  assert.equal(rowOf(r).counts.ota, 4);
  assert.equal(rowOf(r).counts.steroid, 1);
  assert.equal(rowOf(r).tickets, 60_000 + 40_000);
  assert.equal(rowOf(r, OTHER_USER).counts.ota, 1);
  const quiet = rowOf(r, "100000000000000003");
  assert.equal(quiet.tickets, 0);
  assert.equal(quiet.name, "Quiet Member");
  assert.equal(r.breaches.length, 0);
});

test("Steroid and Bulking Diet Plan: more than 1 in a season is flagged (1 is fine, and 1 in each season is fine)", () => {
  const ok = buildReport(2, S, [bought("steroid", 1), bought("steroid", 2), bought("bulking", 2)], []);
  assert.deepEqual(rowOf(ok).over, []);
  assert.equal(ok.breaches.length, 0);
  const bad = buildReport(2, S, [bought("steroid", 2, 2), bought("bulking", 2), bought("bulking", 2)], []);
  assert.deepEqual(rowOf(bad).over.sort(), ["bulking", "steroid"]);
  assert.equal(bad.breaches.length, 2);
});

test("SS/XF dev upgrades: season N allows N, all S->SS and SS->XF variants together; N->S is ignored", () => {
  // season 3: 3 is fine, 4 is flagged
  const three = buildReport(3, S, [bought("sss", 3), bought("sss_ol", 3), bought("ssxf_qb", 3)], []);
  assert.deepEqual(rowOf(three).over, []);
  assert.equal(three.breaches.length, 0);
  const four = buildReport(3, S, [bought("sss", 3), bought("sss_ol", 3), bought("ssxf_qb", 3), bought("ssxf", 3)], []);
  assert.deepEqual(rowOf(four).over.sort(), ["sss", "sss_ol", "ssxf", "ssxf_qb"]);
  assert.equal(four.breaches.length, 1);
  // season 1 allows 1; season 2 allows 2
  assert.equal(buildReport(1, S, [bought("sss", 1), bought("ssxf_ol", 1)], []).breaches.length, 1);
  assert.equal(buildReport(2, S, [bought("sss", 2), bought("ssxf_ol", 2)], []).breaches.length, 0);
  assert.equal(buildReport(2, S, [bought("sss", 2, 2), bought("ssxf_ol", 2)], []).breaches.length, 1);
  // the limit grows each season: a 4th season (added later) allows 4
  const s4 = [...S, "2027-02-01T00:00:00.000Z"];
  assert.equal(buildReport(4, s4, [bought("sss", 3), { ...bought("sss", 3), boughtAt: "2027-02-05T00:00:00.000Z", qty: 4 }], []).breaches.length, 0);
  // N->S does not count, however many
  const ns = buildReport(1, S, [bought("ns", 1, 3), bought("ns_ol", 1, 2), bought("sss", 1)], []);
  assert.equal(ns.breaches.length, 0);
  assert.deepEqual(rowOf(ns).over, []);
});

test("Amnesty: more than 1 of any variant across all seasons is flagged; one 50% alone is fine", () => {
  const alone = buildReport(1, S, [bought("amnesty", 1, 1, { name: "50% Amnesity Clause", amount: 42_500 })], []);
  assert.equal(alone.breaches.length, 0);
  assert.equal(alone.mismatches.length, 0);
  // a 50% in season 1 and a 100% in season 2: flagged in season 2's report (the cycle total is 2)
  const ps = [bought("amnesty", 1, 1, { name: "50% Amnesity Clause", amount: 42_500 }), bought("amnesty", 2, 1, { name: "100% Amnesity Clause", amount: 85_000 })];
  const s2 = buildReport(2, S, ps, []);
  assert.deepEqual(rowOf(s2).over, ["amnesty"]);
  assert.equal(s2.breaches.length, 1);
  assert.match(s2.breaches[0], /S1: 1, S2: 1/);
  // season 1's own report (through season 1) has only one: fine
  assert.equal(buildReport(1, S, ps, []).breaches.length, 0);
  // two in one season, and another member with just one
  const two = buildReport(3, S, [bought("amnesty", 3, 2), bought("amnesty", 3, 1, { user: OTHER_USER })], []);
  assert.deepEqual(rowOf(two).over, ["amnesty"]);
  assert.deepEqual(rowOf(two, OTHER_USER).over, []);
});

test("price mismatches and 'other' names are listed with the season's report", () => {
  const ps = [bought("ota", 3, 1, { mismatch: true, amount: 20_000 }), bought("other", 3, 1, { name: "Full ReRoll", amount: 50_000 }), bought("other", 3, 1, { name: "Full ReRoll", amount: 50_000, user: OTHER_USER })];
  const r = buildReport(3, S, ps, []);
  assert.deepEqual(r.other, [{ name: "Full ReRoll", lines: 2 }]);
  assert.deepEqual(r.mismatches, [{ name: "ota", item: "OTA", amount: 20_000 }]);
  assert.deepEqual(rowOf(r).mismatch, ["ota"]);
  assert.equal(rowOf(r).counts.other, 1);
});

test("a missing table is recognised from Postgres and PostgREST errors", () => {
  assert.equal(isMissingTable({ code: "42P01", message: 'relation "public.store_purchases" does not exist' }), true);
  assert.equal(isMissingTable({ code: "PGRST205", message: "Could not find the table 'public.store_purchases' in the schema cache" }), true);
  assert.equal(isMissingTable({ code: "23505", message: "duplicate key" }), false);
  assert.equal(isMissingTable(null), false);
});

test("/storetracker's channel lock: the category's permissions stay, posting is for the bot only", () => {
  const SEND = BigInt(2) ** BigInt(11), VIEW = BigInt(2) ** BigInt(10);
  const guild = "300000000000000001", bot = "300000000000000002", adminRole = "300000000000000003";
  const category = [
    { id: guild, type: 0, allow: "0", deny: String(VIEW) },                  // hidden from everyone
    { id: adminRole, type: 0, allow: String(VIEW | SEND), deny: "0" },        // admins see and post
  ];
  const lock = [{ id: guild, type: 0, deny: String(SEND), allow: "0" }, { id: bot, type: 1, allow: String(VIEW | SEND), deny: "0" }];
  const out = tracker.botOnlyLike(category, lock, guild);
  const of = (id: string) => out.find((o) => o.id === id)!;
  assert.ok(BigInt(of(guild).deny) & VIEW, "still hidden from everyone");
  assert.ok(BigInt(of(guild).deny) & SEND, "everyone can't post");
  assert.ok(BigInt(of(adminRole).allow) & VIEW, "admins still see it");
  assert.equal(BigInt(of(adminRole).allow) & SEND, BigInt(0), "admins can't post");
  assert.ok(BigInt(of(bot).allow) & SEND, "the bot posts");
});

// ---------- early buys for the next season ----------
/** A purchase `days` before season `next` starts (next is 2 or 3: a known next start). */
const early = (key: string, next: number, days: number, o: { user?: string; qty?: number } = {}): StoredPurchase =>
  ({ discordUserId: o.user || USER, itemKey: key, rawName: key, qty: o.qty ?? 1, amount: (ITEM_BY_KEY.get(key)?.price || 1000) * (o.qty ?? 1), priceMismatch: false, boughtAt: new Date(Date.parse(S[next - 1]) - days * 86_400_000).toISOString() });

test("early buys: the window is a named constant of 3 days", () => assert.equal(EARLY_BUY_DAYS, 3));

test("early buys: an over-limit purchase within 3 days before the next season counts in the next season, listed in its footer", () => {
  // season 2: a Bulking Diet mid-season, then a second one 2 days before season 3
  const ps = [bought("bulking", 2, 1, { d: 10 }), early("bulking", 3, 2)];
  const s2 = buildReport(2, S, ps, [{ discordId: USER, name: "Jordan" }]);
  assert.equal(rowOf(s2).counts.bulking, 1);
  assert.deepEqual(rowOf(s2).over, []);
  assert.equal(s2.breaches.length, 0);
  const s3 = buildReport(3, S, ps, [{ discordId: USER, name: "Jordan" }]);
  assert.equal(rowOf(s3).counts.bulking, 1);
  assert.equal(rowOf(s3).tickets, 6000);
  assert.deepEqual(s3.moved, [{ name: "Jordan", item: "Bulking Diet", qty: 1, daysEarly: 2, fromSeason: 2 }]);
  const lines = footerLinesFor(s3);
  assert.ok(lines.includes("Counted from season 2 (bought 2 days before season 3): Jordan Bulking Diet x1"), lines.join("|"));
});

test("early buys: an over-limit purchase 4 days before the next season stays in its season, red", () => {
  const ps = [bought("steroid", 2, 1, { d: 10 }), early("steroid", 3, 4)];
  const s2 = buildReport(2, S, ps, []);
  assert.equal(rowOf(s2).counts.steroid, 2);
  assert.deepEqual(rowOf(s2).over, ["steroid"]);
  assert.equal(s2.breaches.length, 1);
  assert.equal(buildReport(3, S, ps, []).moved.length, 0);
});

test("early buys: a purchase within the limit 1 day before the next season stays", () => {
  const s2 = buildReport(2, S, [early("steroid", 3, 1)], []);
  assert.equal(rowOf(s2).counts.steroid, 1);
  assert.equal(s2.breaches.length, 0);
  const s3 = buildReport(3, S, [early("steroid", 3, 1)], []);
  assert.equal(s3.moved.length, 0);
  assert.equal(s3.rows.length, 0);
});

test("early buys: only the units that break the limit move, and the earliest stay (time order)", () => {
  // season 1 allows 1 SS/XF: one mid-season stays; two bought 2 days and 1 day before season 2 both move
  const ps = [early("ssxf", 2, 1), bought("sss", 1, 1, { d: 5 }), early("ssxf_qb", 2, 2)];
  const placed = placePurchases(S, ps);
  assert.deepEqual(placed.filter((p) => p.season === 1).map((p) => p.itemKey), ["sss"]);
  assert.deepEqual(placed.filter((p) => p.season === 2).map((p) => p.itemKey).sort(), ["ssxf", "ssxf_qb"]);
  // a line of several units splits: season 2 allows 2; 3 units bought 2 days before season 3 after one earlier: 1 stays, 2 move
  const q = placePurchases(S, [bought("sss", 2, 1, { d: 10 }), early("ssxf", 3, 2, { qty: 3 })]);
  assert.equal(q.filter((p) => p.season === 2).reduce((a, p) => a + p.qty, 0), 2);
  assert.equal(q.filter((p) => p.season === 3).reduce((a, p) => a + p.qty, 0), 2);
  assert.equal(q.reduce((a, p) => a + p.amount, 0), 40_000 + 3 * 20_000, "Tickets are split, not lost");
});

test("early buys: a moved SS/XF upgrade counts against the next season's limit (1 higher)", () => {
  // season 1: 1 mid-season + 1 early (moves to season 2). Season 2 allows 2: the moved one plus one more is fine, a third is flagged.
  const base = [bought("sss", 1, 1, { d: 5 }), early("ssxf", 2, 2)];
  const ok = buildReport(2, S, [...base, bought("ssxf_ol", 2, 1, { d: 10 })], []);
  assert.deepEqual(rowOf(ok).over, []);
  assert.equal(rowOf(ok).counts.ssxf, 1);
  const bad = buildReport(2, S, [...base, bought("ssxf_ol", 2, 1, { d: 10 }), bought("sss_ol", 2, 1, { d: 12 })], []);
  assert.equal(bad.breaches.length, 1);
  assert.match(bad.breaches[0], /3 SS\/XF dev upgrades in season 2 \(max 2\)/);
  // season 1 itself is clean
  assert.equal(buildReport(1, S, base, []).breaches.length, 0);
});

test("early buys: with no next season known yet, a late over-limit purchase stays red; amnesty is never moved", () => {
  const late = new Date(Date.parse(S[2]) + 40 * 86_400_000).toISOString();
  const ps: StoredPurchase[] = [{ ...bought("steroid", 3, 1, { d: 5 }) }, { ...bought("steroid", 3, 1), boughtAt: late }];
  const r = buildReport(3, S, ps, []);
  assert.equal(r.breaches.length, 1);
  const am = [bought("amnesty", 1, 1, { d: 5 }), early("amnesty", 2, 1)];
  assert.equal(placePurchases(S, am).filter((p) => p.movedFrom != null).length, 0);
  assert.equal(buildReport(1, S, am, []).breaches.length, 1, "both stay in season 1, flagged over the cycle");
});

// ---------- the chart ----------
test("the chart draws to a PNG: current and final", async () => {
  const { renderStoreChart } = await import("../src/lib/discord/storeTrackerImage");
  const ps = [bought("ota", 3, 4), bought("sss", 3, 4), bought("amnesty", 3), bought("other", 3, 1, { name: "Full ReRoll" }), bought("steroid", 3, 2, { mismatch: true })];
  const report = buildReport(3, S, ps, [{ discordId: "100000000000000003", name: "Quiet Member", teamAbbr: "NYG" }, { discordId: USER, name: "Buyer One" }]);
  for (const final of [false, true]) {
    const png = Buffer.from(await (await renderStoreChart({ leagueName: "Test League", report, final, updated: "Dec 16, 3:20 PM ET", teams: new Map() })).arrayBuffer());
    assert.equal(png.subarray(1, 4).toString("latin1"), "PNG");
    assert.ok(png.readUInt32BE(16) > 1500, "wide enough for every item column");
  }
  assert.match(tracker.chartText(report, false, "Dec 16"), /Season 3 store purchases/);
});
