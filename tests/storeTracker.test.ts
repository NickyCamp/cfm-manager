// Store tracker: reading UnbelievaBoat's store audit log (parse), matching item names, counting by season, and the rule flags.
// Pure checks (no Discord, no database); the IDs are made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { DEFAULT_SEASON_STARTS, EARLY_BUY_DAYS, ITEMS, ITEM_BY_KEY } from "../src/lib/store/items";
import { easternMidnight } from "../src/lib/store/time";
import { matchItem, maxSnowflake, parseAmount, parsePurchase, quantityOf, snowflakeAt, type LogMessage, type Purchase } from "../src/lib/store/parse";
import { buildReport, placePurchases, placeUses, seasonOf, startDayEnd, type StoredPurchase, type StoredUse } from "../src/lib/store/report";
import { assignTeams, gatherMembers, issueLines, listAllMembers, lookupsDegraded, nameMembers, resolveTeams, rosterHash, type MemberInfo } from "../src/lib/store/roster";
import { teamUserName, userRunTeam, type ActivityState } from "../src/lib/discord/activity";
import type { LeagueData, Team } from "../src/lib/league/types";
import { checkOtaUse, otaSeasonCap, OTA_ATTRIBUTES, type OtaAllocation } from "../src/lib/store/rules";
import { parseUse, type UseMessage, type Use } from "../src/lib/store/uses";
import { insertPurchases, isMissingTable } from "../src/lib/store/db";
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

test("seasons start at midnight US Eastern: a purchase belongs to the latest season that started at or before it, at the boundary dates too", () => {
  const s = DEFAULT_SEASON_STARTS;
  assert.deepEqual(s, ["2026-08-14T04:00:00.000Z", "2026-09-29T04:00:00.000Z", "2026-11-15T05:00:00.000Z"]);
  assert.equal(seasonOf("2026-08-14T03:59:59.999Z", s), 0);   // 11:59 pm Eastern on Aug 13
  assert.equal(seasonOf("2026-08-14T04:00:00.000Z", s), 1);   // midnight Eastern (EDT)
  assert.equal(seasonOf("2026-09-29T03:59:59.999Z", s), 1);
  assert.equal(seasonOf("2026-09-29T04:00:00.000Z", s), 2);
  assert.equal(seasonOf("2026-11-15T04:59:59.999Z", s), 2);   // after the clocks went back: midnight Eastern is 05:00Z
  assert.equal(seasonOf("2026-11-15T05:00:00.000Z", s), 3);
  assert.equal(seasonOf("2027-03-01T00:00:00.000Z", s), 3);
  assert.equal(seasonOf("2027-03-01T00:00:00.000Z", [...s, "2027-02-01T05:00:00.000Z"]), 4);
});

test("easternMidnight: the Eastern day's start, in summer and winter time", () => {
  assert.equal(easternMidnight("2026-12-16T15:00:00.000Z"), "2026-12-16T05:00:00.000Z");
  assert.equal(easternMidnight("2026-12-17T04:59:00.000Z"), "2026-12-16T05:00:00.000Z"); // 11:59 pm Eastern is still the 16th
  assert.equal(easternMidnight("2026-12-17T05:00:00.000Z"), "2026-12-17T05:00:00.000Z");
  assert.equal(easternMidnight("2027-07-04T02:00:00.000Z"), "2027-07-03T04:00:00.000Z"); // 10 pm on the 3rd (EDT)
  assert.equal(easternMidnight("2026-11-01T12:00:00.000Z"), "2026-11-01T04:00:00.000Z"); // the day the clocks go back starts in EDT
  assert.equal(easternMidnight("2027-03-14T12:00:00.000Z"), "2027-03-14T05:00:00.000Z"); // the day they go forward starts in EST
  assert.equal(easternMidnight(DEFAULT_SEASON_STARTS[2]), DEFAULT_SEASON_STARTS[2]);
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

test("#store-tracker is public and read-only: its own overwrites, everyone views, only the bot posts", () => {
  const VIEW = BigInt(2) ** BigInt(10), SEND = BigInt(2) ** BigInt(11), HISTORY = BigInt(2) ** BigInt(16), ATTACH = BigInt(2) ** BigInt(15), EMBED = BigInt(2) ** BigInt(14);
  const THREADS = (BigInt(2) ** BigInt(35)) | (BigInt(2) ** BigInt(36)) | (BigInt(2) ** BigInt(38));
  const guild = "300000000000000001", bot = "300000000000000002";
  // what botOnly() answers: @everyone can't send or start threads, the bot holds these bits
  const lock = [{ id: guild, type: 0, deny: String(SEND | THREADS), allow: "0" }, { id: bot, type: 1, allow: String(VIEW | SEND | EMBED | ATTACH | HISTORY), deny: "0" }];
  const out = tracker.publicReadOnly(lock, guild);
  const of = (id: string) => out.find((o) => o.id === id)!;
  assert.equal(out.length, 2, "only @everyone and the bot: the category's overwrites are not copied");
  assert.equal(BigInt(of(guild).allow), VIEW | HISTORY, "everyone can see the channel and read it (even in a private category)");
  assert.equal(BigInt(of(guild).deny) & (SEND | THREADS), SEND | THREADS, "everyone can't send, create threads or post in them");
  assert.equal(BigInt(of(guild).deny) & (VIEW | HISTORY), BigInt(0));
  assert.equal(BigInt(of(bot).allow), VIEW | SEND | ATTACH | EMBED, "the bot views, sends, attaches files and embeds links");
  // the fallback when Discord refuses the full set: view-only for everyone, plus the bot; never an empty (inheriting) set
  const small = tracker.publicReadOnly(lock, guild, true);
  assert.equal(small.length, 2);
  assert.equal(BigInt(small.find((o) => o.id === guild)!.allow) & VIEW, VIEW);
  assert.equal(BigInt(small.find((o) => o.id === guild)!.deny) & SEND, SEND);
  assert.equal(BigInt(small.find((o) => o.id === bot)!.allow) & (VIEW | SEND), VIEW | SEND);
  // a bot without a permission doesn't ask for it (Discord refuses that)
  const weak = [lock[0], { ...lock[1], allow: String(VIEW | SEND) }];
  assert.equal(BigInt(tracker.publicReadOnly(weak, guild).find((o) => o.id === guild)!.allow), VIEW);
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
  assert.deepEqual(s3.moved, [{ name: "Jordan", item: "Bulking Diet", qty: 1, daysEarly: 2, fromSeason: 2, kind: "early" }]);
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

// ---------- amounts, saving, reading, inserting ----------
test("amounts are whole numbers only", () => {
  assert.equal(parseAmount("Cash: `-60,000` | Bank: `0`"), 60000);
  assert.equal(parseAmount("Cash: `-1,234,567` | Bank: `+5`"), 1234572);
  assert.ok(Number.isNaN(parseAmount("Cash: `-60,000.5` | Bank: `0`")), "a decimal isn't a whole number");
  assert.ok(Number.isNaN(parseAmount("Cash: `-60,00` | Bank: `0`")), "misplaced comma");
  assert.ok(Number.isNaN(parseAmount("Cash: `abc` | Bank: `0`")));
  assert.ok(Number.isNaN(parseAmount("Cash: `∞` | Bank: `0`")));
  assert.ok(Number.isNaN(parseAmount("no numbers")));
  assert.equal(parsePurchase(buy("OTA", "-15,000.5")), null);
});

/** A fake settings row for makeSaver: counts writes. */
function fakeSettings(tracker0: Record<string, unknown> | undefined) {
  const row: { settings: Record<string, unknown>; writes: number; fail: number } = { settings: tracker0 ? { storeTracker: tracker0, other: 1 } : { other: 1 }, writes: 0, fail: 0 };
  const update = async (mutate: (s: Record<string, unknown>) => Record<string, unknown> | null) => {
    const next = mutate(structuredClone(row.settings));
    if (!next) return { ok: true };
    if (row.fail > 0) { row.fail--; return { ok: false, error: "db down" }; }
    row.writes++; row.settings = next; return { ok: true };
  };
  return { row, update };
}
const trackerState = () => ({ auditChannelId: "400000000000000001", trackerChannelId: "400000000000000002", seasonStarts: [...DEFAULT_SEASON_STARTS], charts: {} as Record<string, { messageId: string; final?: boolean }> });

test("saving: nothing changed means no write; a change writes once; a failed write throws", async () => {
  const st = trackerState();
  const f = fakeSettings(st);
  const save = tracker.makeSaver(st, f.update);
  assert.equal(await save(), false);
  assert.equal(f.row.writes, 0, "an idle run writes nothing");
  (st as { lastMessageId?: string }).lastMessageId = "500000000000000001";
  assert.equal(await save(), true);
  assert.equal(f.row.writes, 1);
  assert.equal((f.row.settings.storeTracker as { lastMessageId: string }).lastMessageId, "500000000000000001");
  assert.equal(f.row.settings.other, 1, "other settings are untouched");
  assert.equal(await save(), false);
  assert.equal(f.row.writes, 1, "same state again: no second write");
  st.charts["3"] = { messageId: "600000000000000001" };
  f.row.fail = 5;
  await assert.rejects(() => save(), /couldn't save/);
  f.row.fail = 0;
  assert.equal(await save(), true, "the state is still pending after a failed write, so the chart's message id isn't lost");
  assert.deepEqual((f.row.settings.storeTracker as typeof st).charts["3"], { messageId: "600000000000000001" });
});

test("saving: a tracker that was removed meanwhile isn't brought back", async () => {
  const st = trackerState();
  const f = fakeSettings({ off: true, seasonStarts: st.seasonStarts, charts: {} });
  const save = tracker.makeSaver(st, f.update);
  (st as { lastMessageId?: string }).lastMessageId = "500000000000000001";
  assert.equal(await save(), false);
  assert.equal(f.row.writes, 0);
  assert.equal((f.row.settings.storeTracker as { off?: boolean }).off, true);
  // removed entirely, and set up again with another tracker channel
  const g = fakeSettings(undefined);
  assert.equal(await tracker.makeSaver(st, g.update)(), false);
  assert.equal(g.row.writes, 0);
  const h = fakeSettings({ ...trackerState(), trackerChannelId: "400000000000000099" });
  (st as { dirty?: number[] }).dirty = [3];
  assert.equal(await tracker.makeSaver(st, h.update)(), false);
  assert.equal(h.row.writes, 0);
});

test("remove keeps the season dates and EA year for a later set-up", () => {
  const st = { ...trackerState(), seasonStarts: [...DEFAULT_SEASON_STARTS, "2027-02-01T05:00:00.000Z"], eaYear: 2029, lastMessageId: "5", charts: { "1": { messageId: "1", final: true } } };
  const off = tracker.offState(st);
  assert.equal(off.off, true);
  assert.equal(off.seasonStarts.length, 4);
  assert.equal(off.eaYear, 2029);
  assert.deepEqual(off.charts, {});
  assert.equal(off.trackerChannelId, undefined);
});

/** A log page of `n` purchase messages with ids from `from`. */
function page(from: number, n: number, at = "2026-12-01T12:00:00.000Z"): LogMessage[] {
  return Array.from({ length: n }, (_, k) => ({ id: String(BigInt("1700000000000000000") + BigInt(from + k)), timestamp: at, author: { bot: true }, embeds: [{ author: { name: "Balance updated" }, description: `**User:** <@${USER}>\n**Amount:** Cash: \`-15,000\` | Bank: \`0\`\n**Reason:** buy item (OTA)` }] }));
}
const okInsert = async (ps: Purchase[]) => ({ ok: true as const, data: ps });

test("reading: a read cut off by an error still marks the season dirty and keeps the cursor of what was saved", async () => {
  const st = { ...trackerState(), dirty: undefined as number[] | undefined, lastMessageId: undefined as string | undefined, caughtUp: undefined as boolean | undefined };
  let calls = 0;
  const r = await tracker.readNew(st, Date.now() + 60_000, async () => {}, {
    fetchPage: async () => { calls++; if (calls === 2) throw new Error("timeout"); return { ok: true, status: 200, data: page(1, 100) }; },
    insert: okInsert,
  });
  assert.match(r.error || "", /timeout/);
  assert.equal(r.saved, 100);
  assert.deepEqual(st.dirty, [3], "the season of the saved rows is marked as soon as they are saved");
  assert.equal(st.lastMessageId, "1700000000000000100");
  assert.ok(!st.caughtUp);
});

test("reading: pages are read in order to the present, and a re-read page marks its season even when every row already existed", async () => {
  const st = { ...trackerState(), dirty: undefined as number[] | undefined, lastMessageId: undefined as string | undefined, caughtUp: undefined as boolean | undefined };
  const pages = [page(1, 100), page(101, 30)];
  const afters: string[] = [];
  const r = await tracker.readNew(st, Date.now() + 60_000, async () => {}, {
    fetchPage: async (after) => { afters.push(after); return { ok: true, status: 200, data: pages.shift() || [] }; },
    insert: async () => ({ ok: true as const, data: [] }), // all duplicates: an earlier cut-off run saved them
  });
  assert.equal(r.error, undefined);
  assert.equal(r.saved, 0);
  assert.deepEqual(st.dirty, [3]);
  assert.equal(st.caughtUp, true);
  assert.equal(st.lastMessageId, "1700000000000000130");
  assert.equal(afters[0], snowflakeAt(Date.parse(DEFAULT_SEASON_STARTS[0])), "the first read starts after season 1's start");
  assert.equal(afters[1], "1700000000000000100");
});

test("reading: a log the bot can't read is reported, and nothing moves", async () => {
  const st = { ...trackerState(), lastMessageId: "5" as string | undefined };
  const r = await tracker.readNew(st, Date.now() + 60_000, async () => {}, { fetchPage: async () => ({ ok: false, status: 403, data: {} }), insert: okInsert });
  assert.match(r.error || "", /can't read/);
  assert.equal(st.lastMessageId, "5");
});

test("which charts need drawing: none while up to date, the current one when dirty, finished ones until final", () => {
  const now = new Date("2026-12-16T12:00:00.000Z");
  const st = { ...trackerState(), charts: { "1": { messageId: "a", final: true }, "2": { messageId: "b", final: true }, "3": { messageId: "c" } } as Record<string, { messageId: string; final?: boolean }>, dirty: [] as number[] };
  assert.deepEqual(tracker.chartsToDraw(st, now), []);
  st.dirty = [3];
  assert.deepEqual(tracker.chartsToDraw(st, now), [{ n: 3, final: false }]);
  st.dirty = [];
  delete st.charts["2"];
  assert.deepEqual(tracker.chartsToDraw(st, now), [{ n: 2, final: true }]);
});

/** A fake database client for insertPurchases: `bad` message ids are refused with a Postgres error code. */
function fakeDb(o: { bad?: string[]; code?: string; whole?: { code?: string; message: string } }) {
  const stored: string[] = [], log: number[] = [];
  const db = { from: () => ({ upsert: (rows: { message_id: string }[]) => ({ select: async () => {
    log.push(rows.length);
    if (o.whole && rows.length > 1) return { data: null, error: o.whole };
    const bad = rows.find((r) => o.bad?.includes(r.message_id));
    if (bad) return { data: null, error: { code: o.code || "22P02", message: `bad row ${bad.message_id}` } };
    stored.push(...rows.map((r) => r.message_id));
    return { data: rows.map((r) => ({ message_id: r.message_id })), error: null };
  } }) }) };
  return { db: db as never, stored, log };
}
const purchases = (ids: string[]): Purchase[] => ids.map((id) => ({ messageId: id, userId: USER, itemKey: "ota", rawName: "OTA", qty: 1, amount: 15000, priceMismatch: false, boughtAt: "2026-12-01T12:00:00.000Z" }));

test("inserting: a refused batch goes in row by row and a bad row is skipped, not stuck on", async () => {
  const f = fakeDb({ whole: { code: "22P02", message: "invalid input" }, bad: ["2"] });
  const origError = console.error; console.error = () => {};
  try {
    const r = await insertPurchases("league", purchases(["1", "2", "3"]), f.db);
    assert.equal(r.ok, true);
    assert.deepEqual(r.ok && r.data.map((p) => p.messageId), ["1", "3"]);
    assert.deepEqual(f.stored, ["1", "3"]);
  } finally { console.error = origError; }
});

test("inserting: an outage (not a bad row) stops the run so the cursor stays; a missing table is reported as such", async () => {
  const origError = console.error; console.error = () => {};
  try {
    const down = fakeDb({ whole: { code: "08006", message: "connection failure" }, bad: ["1", "2"], code: "08006" });
    const r = await insertPurchases("league", purchases(["1", "2"]), down.db);
    assert.equal(r.ok, false);
    const noTable = fakeDb({ whole: { code: "42P01", message: 'relation "public.store_purchases" does not exist' } });
    const m = await insertPurchases("league", purchases(["1", "2"]), noTable.db);
    assert.equal(m.ok === false && m.missingTable, true);
  } finally { console.error = origError; }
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

// ---------- who the rows are: teams, names, order ----------
const ID = (n: number) => `1000000000000001${String(n).padStart(2, "0")}`;
const roleFor = new Map([["NYG", "R-NYG"], ["DAL", "R-DAL"], ["PHI", "R-PHI"]]);
const userTeams = new Set(["NYG", "DAL"]); // PHI is a CPU team
const base = { linked: new Map<string, string>(), userTeams, roleOfTeam: roleFor, rolesOf: new Map<string, string[]>() };

test("roster: a linked account gives the team; a link beats a role, and a role can't take a linked team", () => {
  const linked = new Map([["NYG", ID(1)]]);
  const rolesOf = new Map([[ID(1), ["R-DAL"]], [ID(2), ["R-NYG"]], [ID(3), ["R-DAL"]]]);
  const out = assignTeams({ ...base, linked, rolesOf });
  assert.equal(out.get(ID(1)), "NYG", "the link wins over the member's DAL role");
  assert.equal(out.get(ID(2)), undefined, "NYG is already claimed by the link, so a role holder doesn't get it too");
  assert.equal(out.get(ID(3)), "DAL");
});

test("roster: a role counts only when it is the member's one team role and the team is user-run", () => {
  const rolesOf = new Map([
    [ID(1), ["R-NYG", "R-DAL"]],        // two team roles: no guess
    [ID(2), ["R-PHI"]],                 // a CPU team's role
    [ID(3), ["R-OTHER", "R-NYG"]],      // a non-team role beside one team role is fine
    [ID(4), ["R-OTHER"]],
    [ID(5), []],
  ]);
  const out = assignTeams({ ...base, rolesOf });
  assert.deepEqual([...out], [[ID(3), "NYG"]]);
});

test("roster: two role holders for one team (and no link) give it to neither; a team is never claimed twice", () => {
  const out = assignTeams({ ...base, rolesOf: new Map([[ID(1), ["R-DAL"]], [ID(2), ["R-DAL"]], [ID(3), ["R-NYG"]]]) });
  assert.deepEqual([...out], [[ID(3), "NYG"]]);
  // one id linked to two teams keeps one; the other team isn't handed to a role holder
  const two = assignTeams({ ...base, linked: new Map([["DAL", ID(1)], ["NYG", ID(1)]]), rolesOf: new Map([[ID(2), ["R-NYG"]]]) });
  assert.deepEqual([...two], [[ID(1), "DAL"]]);
  assert.equal(new Set(two.values()).size, two.size);
  // nothing known: nothing breaks
  assert.equal(assignTeams({ ...base, roleOfTeam: new Map() }).size, 0);
});

const info = (o: Record<string, Partial<MemberInfo>>) => new Map<string, MemberInfo>(Object.entries(o).map(([id, v]) => [id, { roles: [] as string[], ...v }]));

test("names: a team's user shows the activity tracker's name; otherwise the Discord name; the left are marked", () => {
  const ids = [ID(1), ID(2), ID(3), ID(4), ID(5), ID(6)];
  const m = nameMembers({
    ids,
    info: info({ [ID(1)]: { name: "disc one" }, [ID(2)]: { name: "disc two" }, [ID(3)]: { name: "Buyer Three" }, [ID(4)]: { gone: true }, [ID(5)]: { gone: true }, [ID(6)]: {} }),
    teamOf: new Map([[ID(1), "NYG"], [ID(2), "DAL"]]),
    teamName: (a) => (a === "NYG" ? "Pat" : null),
    cached: { [ID(4)]: "Old Name", [ID(6)]: "Cached Six" },
  });
  const by = (id: string) => m.find((x) => x.discordId === id)!;
  assert.deepEqual(by(ID(1)), { discordId: ID(1), name: "Pat", teamAbbr: "NYG" });
  assert.equal(by(ID(2)).name, "disc two", "no activity name: the Discord name");
  assert.equal(by(ID(2)).teamAbbr, "DAL");
  assert.deepEqual(by(ID(3)), { discordId: ID(3), name: "Buyer Three" });
  assert.deepEqual(by(ID(4)), { discordId: ID(4), name: "Old Name (left)", former: true });
  assert.deepEqual(by(ID(5)), { discordId: ID(5), name: "Former member", former: true });
  assert.equal(by(ID(6)).name, "Cached Six", "a failed lookup keeps the last name seen");
  assert.equal(nameMembers({ ids: [ID(7)], info: new Map(), teamOf: new Map(), teamName: () => null })[0].name, "Unknown member");
});

test("rows are ordered: teams by abbr, then no-team buyers by Tickets, then the left; breaches use the same names", () => {
  const ps = [bought("ota", 3, 1, { user: ID(1) }), bought("ota", 3, 3, { user: ID(2) }), bought("ota", 3, 2, { user: ID(3) }), bought("steroid", 3, 2, { user: ID(4) })];
  const members = [
    { discordId: ID(4), name: "Old Name (left)", former: true }, { discordId: ID(3), name: "Zed" }, { discordId: ID(2), name: "Amy" },
    { discordId: ID(1), name: "Pat", teamAbbr: "NYG" }, { discordId: ID(5), name: "Quiet", teamAbbr: "DAL" },
  ];
  const r = buildReport(3, S, ps, members);
  assert.deepEqual(r.rows.map((x) => x.discordId), [ID(5), ID(1), ID(2), ID(3), ID(4)], "DAL (no buys) before NYG, then Amy (45k) before Zed (30k), then the left");
  assert.match(r.breaches[0], /^Old Name \(left\): 2 x Steroid/);
});

test("roster hash: changes with a name, a team or leaving; not with order", () => {
  const a = [{ discordId: ID(1), name: "Pat", teamAbbr: "NYG" }, { discordId: ID(2), name: "Amy" }];
  assert.equal(rosterHash(a), rosterHash([...a].reverse()));
  assert.notEqual(rosterHash(a), rosterHash([{ ...a[0], name: "Patrick" }, a[1]]));
  assert.notEqual(rosterHash(a), rosterHash([a[0], { ...a[1], teamAbbr: "DAL" }]));
  assert.notEqual(rosterHash(a), rosterHash([a[0], { ...a[1], former: true }]));
});

const redrawState = () => ({ ...trackerState(), charts: { "1": { messageId: "a", final: true }, "2": { messageId: "b", final: true }, "3": { messageId: "c" } } as Record<string, { messageId: string; final?: boolean }>, dirty: [] as number[], rosterV: undefined as number | undefined, rosterHash: undefined as string | undefined, rosterTries: undefined as number | undefined });
const NOW = new Date("2026-12-16T12:00:00.000Z");

test("old charts are all redrawn once for the new names (edits their messages), then not again", () => {
  const st = redrawState();
  assert.equal(tracker.applyRoster(st, NOW, "h1", false), true);
  assert.deepEqual(tracker.chartsToDraw(st, NOW), [{ n: 1, final: true }, { n: 2, final: true }, { n: 3, final: false }]);
  assert.equal(st.charts["1"].messageId, "a", "the existing message ids are kept, so the redraw is an edit, not a second post");
  assert.equal(st.rosterV, tracker.ROSTER_VERSION);
  st.dirty = [];
  assert.equal(tracker.applyRoster(st, NOW, "h1", false), true);
  assert.deepEqual(tracker.chartsToDraw(st, NOW), [], "same roster: nothing to draw");
});

test("a changed roster marks the current season dirty (kept until the edit works)", () => {
  const st = { ...redrawState(), rosterV: tracker.ROSTER_VERSION, rosterHash: "h1" };
  tracker.applyRoster(st, NOW, "h1", false);
  assert.deepEqual(st.dirty, []);
  tracker.applyRoster(st, NOW, "h2", false);
  assert.deepEqual(st.dirty, [3]);
  assert.equal(st.rosterHash, "h2");
  assert.deepEqual(tracker.chartsToDraw(st, NOW), [{ n: 3, final: false }], "still due on the next run if the first edit failed");
});

test("degraded look-ups: the version isn't advanced and finals aren't redrawn; after a few runs it goes ahead", () => {
  const st = redrawState();
  for (let k = 1; k <= 3; k++) {
    assert.equal(tracker.applyRoster(st, NOW, "h1", true), false);
    assert.equal(st.rosterV, undefined);
    assert.equal(st.rosterHash, undefined);
    assert.deepEqual(st.dirty, []);
    assert.equal(st.rosterTries, k);
  }
  assert.equal(tracker.applyRoster(st, NOW, "h1", true), true, "not stuck forever on a look-up that never works");
  assert.equal(st.rosterV, tracker.ROSTER_VERSION);
  assert.equal(st.rosterTries, undefined);
  // a complete look-up resets the count
  const ok = { ...redrawState(), rosterTries: 2 };
  tracker.applyRoster(ok, NOW, "h1", false);
  assert.equal(ok.rosterTries, undefined);
});

test("degraded look-ups: failed roles, failed link load, or a member lookup that failed (not a 404) count; a 404 doesn't", () => {
  const good = new Map<string, MemberInfo>([[ID(1), { name: "A", roles: [] }], [ID(2), { roles: [], gone: true }]]);
  assert.equal(lookupsDegraded({ rolesOk: true, linkedOk: true, info: good }), false);
  assert.equal(lookupsDegraded({ rolesOk: false, linkedOk: true, info: good }), true);
  assert.equal(lookupsDegraded({ rolesOk: true, linkedOk: false, info: good }), true);
  assert.equal(lookupsDegraded({ rolesOk: true, linkedOk: true, info: new Map([...good, [ID(3), { roles: [] }]]) }), true, "a failed lookup has no name and isn't gone");
  assert.equal(lookupsDegraded({ rolesOk: true, linkedOk: true, info: new Map() }), false);
});

// ---------- the activity tracker's names ----------
const team = (id: number, abbr: string, user?: string): Team => ({ id, abbr, name: abbr, city: abbr, user } as unknown as Team);
const league = (teams: Team[]) => ({ teams, season: { year: 2030, stage: 1, week: 4 } } as unknown as LeagueData);
const act = (o: Partial<ActivityState> = {}): ActivityState => ({ categoryId: "c", channelId: "c", season: 2030, start: "1:0", games: {}, wrapped: [], ...o });

test("teamUserName: the name the activity season chart shows (rename, set name, user change); null where that chart shows CPU or can't tell", () => {
  const d = league([team(1, "NYG", "gt_one"), team(2, "DAL"), team(3, "PHI"), team(4, "SEA", "gt_four"), team(5, "MIA"), team(6, "DEN")]);
  const st = act({
    seed: { seasons: [], gamesPerSeason: 17, rows: [{ name: "Old Owner", team: "DEN", ea: "gt_den", misses: [0] }], teamNames: { DAL: "Dana" } },
    owners: { "3": "gt_three" },
    admin: {
      display: { gt_one: "Pat" }, cpu: [{ team: "SEA", year: 2030, from: 0, at: "", by: "" }],
      changes: [{ team: "MIA", year: 2030, week: 0, name: "Max", at: "", by: "" }],
    },
  });
  const t = (abbr: string) => d.teams.find((x) => x.abbr === abbr)!;
  assert.equal(teamUserName(st, d, t("NYG")), "Pat", "the admin's rename");
  assert.equal(teamUserName(st, d, t("DAL")), "Dana", "a name set for the team while EA shows a CPU");
  assert.equal(teamUserName(st, d, t("MIA")), "Max", "a user change names the team's person");
  // the activity chart shows these as CPU, so no name (an old owner or last-seen user isn't the current user)
  assert.equal(userRunTeam(st, d, t("PHI")), false);
  assert.equal(teamUserName(st, d, t("PHI")), null);
  assert.equal(userRunTeam(st, d, t("DEN")), false);
  assert.equal(teamUserName(st, d, t("DEN")), null);
  assert.equal(userRunTeam(st, d, t("SEA")), false, "an admin made it a CPU");
  assert.equal(teamUserName(st, d, t("SEA")), null);
  assert.equal(teamUserName(null, d, t("NYG")), null, "no activity state: the caller falls back to the Discord name");
  assert.equal(userRunTeam(null, d, t("NYG")), true);
  assert.equal(userRunTeam(null, d, t("DAL")), false);
  assert.equal(teamUserName(act(), d, t("DAL")), null);
  // never throws, even on data it can't read
  assert.equal(teamUserName(st, {} as LeagueData, t("NYG")), null);
  assert.equal(teamUserName(st, d, undefined as unknown as Team), null);
});

// ---------- start-day purchases count in the season before while it has room (Nick, 2026-12-16) ----------
/** A purchase `min` minutes after season `n`'s start. */
const atStart = (key: string, n: number, min: number, o: { user?: string; qty?: number } = {}): StoredPurchase =>
  ({ discordUserId: o.user || USER, itemKey: key, rawName: key, qty: o.qty ?? 1, amount: (ITEM_BY_KEY.get(key)?.price || 1000) * (o.qty ?? 1), priceMismatch: false, boughtAt: new Date(Date.parse(S[n - 1]) + min * 60_000).toISOString() });
const inSeason = (placed: ReturnType<typeof placePurchases>, n: number, key?: string) => placed.filter((p) => p.season === n && (!key || p.itemKey === key)).reduce((a, p) => a + p.qty, 0);

test("start day: the day ends at the next Eastern midnight, not 24 hours later (the day the clocks go back is 25 hours)", () => {
  assert.equal(new Date(startDayEnd(S[2])).toISOString(), "2026-11-16T05:00:00.000Z");   // 2026-11-15 05:00Z + one Eastern day
  assert.equal(new Date(startDayEnd("2026-11-01T04:00:00.000Z")).toISOString(), "2026-11-02T05:00:00.000Z", "25 hours: the clocks went back that day");
  assert.equal(new Date(startDayEnd(S[1])).toISOString(), "2026-09-30T04:00:00.000Z");
});

test("start day: a dev upgrade bought on season 3's start day counts in season 2 when season 2 has room (a member with no devs in season 2)", () => {
  const placed = placePurchases(S, [atStart("sss", 3, 30)]);
  assert.equal(inSeason(placed, 2, "sss"), 1);
  assert.equal(inSeason(placed, 3, "sss"), 0);
  const r2 = buildReport(2, S, [atStart("sss", 3, 30)], [{ discordId: USER, name: "Jordan" }]);
  assert.equal(rowOf(r2).counts.sss, 1, "it shows in the season it was counted in");
  assert.equal(rowOf(r2).tickets, 40_000);
  assert.deepEqual(r2.moved, [{ name: "Jordan", item: "S->SS", qty: 1, daysEarly: 0, fromSeason: 3, kind: "startday" }]);
  assert.ok(footerLinesFor(r2).includes("Counted in season 2 (bought on season 3's start day): Jordan S->SS x1"), footerLinesFor(r2).join("|"));
  assert.match(tracker.chartText(r2, true), /Counted in season 2 \(bought on season 3's start day\): Jordan/);
  assert.equal(buildReport(3, S, [atStart("sss", 3, 30)], []).rows.length, 0, "and not in season 3");
});

test("start day: no room in the previous season leaves it in the new season", () => {
  // season 2 allows 2 SS/XF upgrades and the member bought both
  const ps = [bought("sss", 2, 1, { d: 5 }), bought("ssxf", 2, 1, { d: 9 }), atStart("sss", 3, 30)];
  const placed = placePurchases(S, ps);
  assert.equal(inSeason(placed, 2), 2);
  assert.equal(inSeason(placed, 3, "sss"), 1);
  assert.equal(buildReport(3, S, ps, []).moved.length, 0);
});

test("start day: partial room splits a multi-unit line pro rata (Tickets too), the rest stays in the new season", () => {
  // season 2 allows 2; one bought mid-season, then 3 on season 3's start day: 1 goes back, 2 stay
  const ps = [bought("sss", 2, 1, { d: 5 }), atStart("ssxf", 3, 10, { qty: 3 })];
  const placed = placePurchases(S, ps);
  assert.equal(inSeason(placed, 2), 2);
  assert.equal(inSeason(placed, 3, "ssxf"), 2);
  assert.equal(placed.filter((p) => p.season === 2 && p.itemKey === "ssxf").reduce((a, p) => a + p.amount, 0), 20_000);
  assert.equal(placed.filter((p) => p.season === 3 && p.itemKey === "ssxf").reduce((a, p) => a + p.amount, 0), 40_000);
  assert.equal(placed.reduce((a, p) => a + p.amount, 0), 40_000 + 60_000, "Tickets are split, not lost");
  // season 3 allows 3, so its 2 are fine and nothing is flagged in either season
  assert.equal(buildReport(2, S, ps, []).breaches.length, 0);
  assert.equal(buildReport(3, S, ps, []).breaches.length, 0);
});

test("start day: a unit moved forward by an early buy filled season 2, so the start-day purchase stays", () => {
  // season 2 has one Steroid already; a second bought 2 days before season 3 moves forward (over the limit); then a Steroid on the start day
  const ps = [bought("steroid", 2, 1, { d: 5 }), early("steroid", 3, 2), atStart("steroid", 3, 60)];
  const placed = placePurchases(S, ps);
  assert.equal(inSeason(placed, 2, "steroid"), 1, "season 2 holds only its own Steroid; the moved-forward unit is never pulled back");
  assert.equal(inSeason(placed, 3, "steroid"), 2);
  assert.equal(placed.filter((p) => p.movedFrom === 2).length, 1);
  // season 3 is over its own limit of 1 Steroid and says so
  assert.equal(buildReport(3, S, ps, []).breaches.length, 1);
});

test("start day: a one-per-season item (Steroid) is pulled back when the season hasn't used it, and only once", () => {
  const ps = [atStart("steroid", 3, 5), atStart("steroid", 3, 6)];
  const placed = placePurchases(S, ps);
  assert.equal(inSeason(placed, 2, "steroid"), 1);
  assert.equal(inSeason(placed, 3, "steroid"), 1);
  assert.equal(buildReport(2, S, ps, []).breaches.length, 0);
  assert.equal(buildReport(3, S, ps, []).breaches.length, 0);
  // bought in season 2 already: nothing to pull
  const used = placePurchases(S, [bought("steroid", 2, 1, { d: 4 }), atStart("steroid", 3, 5)]);
  assert.equal(inSeason(used, 2, "steroid"), 1);
  assert.equal(inSeason(used, 3, "steroid"), 1);
});

test("start day: one minute after the day ends is never pulled back; the last minute of it is", () => {
  const end = startDayEnd(S[2]);
  const at = (ms: number): StoredPurchase => ({ ...atStart("sss", 3, 0), boughtAt: new Date(ms).toISOString() });
  assert.equal(inSeason(placePurchases(S, [at(end)]), 2, "sss"), 0, "at the next Eastern midnight itself: too late");
  assert.equal(inSeason(placePurchases(S, [at(end + 60_000)]), 2, "sss"), 0);
  assert.equal(inSeason(placePurchases(S, [at(end - 60_000)]), 2, "sss"), 1);
  assert.equal(inSeason(placePurchases(S, [at(Date.parse(S[2]) - 60_000)]), 3, "sss"), 0, "the minute before the start is season 2's own purchase");
});

test("start day: season 1's start day is untouched, and amnesty and unlimited items are never moved", () => {
  const first = placePurchases(S, [atStart("sss", 1, 30), atStart("steroid", 1, 30)]);
  assert.equal(inSeason(first, 1), 2);
  assert.equal(first.filter((p) => p.movedFrom != null).length, 0);
  const other = placePurchases(S, [atStart("ota", 3, 30, { qty: 4 }), atStart("amnesty", 3, 30), atStart("other", 3, 30)]);
  assert.equal(inSeason(other, 3), 6);
  assert.equal(other.filter((p) => p.movedFrom != null).length, 0);
});

test("start day: a start-day purchase marks the season before dirty too (it may count there); a later one doesn't", () => {
  const st = { ...trackerState(), dirty: undefined as number[] | undefined };
  tracker.markDirty(st, new Date(Date.parse(S[2]) + 30 * 60_000).toISOString());
  assert.deepEqual(st.dirty, [2, 3]);
  const st2 = { ...trackerState(), dirty: undefined as number[] | undefined };
  tracker.markDirty(st2, new Date(startDayEnd(S[2]) + 60_000).toISOString());
  assert.deepEqual(st2.dirty, [3]);
});

test("start day: the placement change redraws every existing chart once (ROSTER_VERSION moved past 1)", () => {
  const st = { ...redrawState(), rosterV: tracker.ROSTER_VERSION - 1, rosterHash: "h1" };
  assert.equal(tracker.applyRoster(st, NOW, "h1", false), true);
  assert.deepEqual(tracker.chartsToDraw(st, NOW), [{ n: 1, final: true }, { n: 2, final: true }, { n: 3, final: false }]);
});

// ---------- the member list: a role holder for every user-run team ----------
const rolesUsers = { userTeams: new Set(["NYG", "DAL", "SEA"]), roleOfTeam: new Map([["NYG", "R-NYG"], ["DAL", "R-DAL"], ["SEA", "R-SEA"], ["PHI", "R-PHI"]]) };

test("role holders: the one holder of each user-run team's role gets the team, with no link and no purchases", () => {
  const rolesOf = new Map([[ID(1), ["R-NYG"]], [ID(2), ["R-DAL", "R-OTHER"]], [ID(3), []]]);
  const r = resolveTeams({ ...rolesUsers, linked: new Map(), rolesOf });
  assert.deepEqual([...r.teamOf].sort(), [[ID(1), "NYG"], [ID(2), "DAL"]]);
  assert.deepEqual(r.issues, [{ abbr: "SEA", holders: 0 }], "SEA is user-run and its role exists, but nobody holds it");
});

test("role holders: a link beats a role; a member with two team roles is skipped; a CPU team's role is ignored", () => {
  const rolesOf = new Map([
    [ID(1), ["R-SEA"]],                  // linked to NYG: the link wins, so SEA still has no holder
    [ID(2), ["R-NYG"]],                  // NYG is linked to someone else
    [ID(3), ["R-DAL", "R-SEA"]],         // two team roles: skipped
    [ID(4), ["R-PHI"]],                  // PHI is a CPU team
  ]);
  const r = resolveTeams({ ...rolesUsers, linked: new Map([["NYG", ID(1)]]), rolesOf });
  assert.deepEqual([...r.teamOf], [[ID(1), "NYG"]]);
  assert.deepEqual(r.issues, [{ abbr: "DAL", holders: 0 }, { abbr: "SEA", holders: 0 }], "no issue for the linked NYG or the CPU team PHI");
});

test("role holders: two holders give the team to neither and are reported; the lines name the teams", () => {
  const rolesOf = new Map([[ID(1), ["R-DAL"]], [ID(2), ["R-DAL"]], [ID(3), ["R-NYG"]], [ID(4), ["R-SEA"]]]);
  const r = resolveTeams({ ...rolesUsers, linked: new Map(), rolesOf });
  assert.deepEqual([...r.teamOf].sort(), [[ID(3), "NYG"], [ID(4), "SEA"]]);
  assert.deepEqual(r.issues, [{ abbr: "DAL", holders: 2 }]);
  const names: Record<string, string> = { DAL: "Cowboys", SEA: "Seahawks" };
  assert.deepEqual(issueLines([{ abbr: "DAL", holders: 2 }, { abbr: "SEA", holders: 0 }, { abbr: "NYG", holders: 3 }], (a) => names[a] || a), ["2 members hold the Cowboys role", "Nobody holds the Seahawks role", "3 members hold the NYG role"]);
  // one row per team: no id is on two teams and no team has two ids
  assert.equal(new Set(r.teamOf.values()).size, r.teamOf.size);
});

test("role holders: a team whose role doesn't exist, or that isn't user-run, is never reported", () => {
  const r = resolveTeams({ userTeams: new Set(["NYG", "MIA"]), roleOfTeam: new Map([["NYG", "R-NYG"], ["PHI", "R-PHI"]]), linked: new Map(), rolesOf: new Map([[ID(1), ["R-PHI"]]]) });
  assert.deepEqual(r.issues, [{ abbr: "NYG", holders: 0 }]);
});

/** A guild member as GET /guilds/{g}/members returns it. */
const gm = (n: number, o: { nick?: string; roles?: string[]; bot?: boolean } = {}) => ({ nick: o.nick ?? null, roles: o.roles || [], user: { id: ID(n), username: `user${n}`, global_name: `Global ${n}`, bot: o.bot } });

test("member list: pages are followed with ?after= while a page is full; bots are skipped; names are nick, global name, username", async () => {
  const all = [gm(1, { nick: "Nick One" }), gm(2), gm(3, { bot: true }), gm(4, { roles: ["R-X"] }), gm(5)];
  const afters: (string | null)[] = [];
  const out = await listAllMembers(async (after) => {
    afters.push(after);
    const from = after ? all.findIndex((m) => m.user.id === after) + 1 : 0;
    return { ok: true, data: all.slice(from, from + 2) };
  }, 2);
  assert.deepEqual(afters, [null, ID(2), ID(4)], "the cursor is the last id of the previous page");
  assert.deepEqual([...out!.keys()], [ID(1), ID(2), ID(4), ID(5)]);
  assert.equal(out!.get(ID(1))!.name, "Nick One");
  assert.equal(out!.get(ID(2))!.name, "Global 2");
  assert.deepEqual(out!.get(ID(4))!.roles, ["R-X"]);
  // an exact multiple of the page size ends on an empty page
  const exact = await listAllMembers(async (after) => ({ ok: true, data: after ? [] : [gm(1), gm(2)] }), 2);
  assert.equal(exact!.size, 2);
});

test("member list: any failed page (403 without the intent, or a later page) is a failure, never a partial list", async () => {
  assert.equal(await listAllMembers(async () => ({ ok: false, data: {} })), null);
  let calls = 0;
  assert.equal(await listAllMembers(async () => (++calls === 1 ? { ok: true, data: [gm(1), gm(2)] } : { ok: false, data: {} }), 2), null);
  assert.equal(await listAllMembers(async () => ({ ok: true, data: { message: "x" } })), null);
});

test("members: with the list only the wanted ids it lacks are looked up one by one; without it every wanted id is, and the run is degraded", async () => {
  const list = new Map<string, MemberInfo>([[ID(1), { name: "One", roles: [] }]]);
  const looked: string[][] = [];
  const lookUp = async (ids: string[]) => { looked.push(ids); return new Map<string, MemberInfo>(ids.map((id) => [id, id === ID(9) ? { roles: [], gone: true } : { name: "Solo", roles: [] }])); };
  const ok = await gatherMembers({ listAll: async () => list, lookUp, ids: [ID(1), ID(2), ID(9)] });
  assert.equal(ok.listOk, true);
  assert.deepEqual(looked, [[ID(2), ID(9)]]);
  assert.equal(ok.info.get(ID(9))!.gone, true, "a 404 on the per-id look-up still means left");
  looked.length = 0;
  const none = await gatherMembers({ listAll: async () => list, lookUp, ids: [ID(1)] });
  assert.deepEqual(looked, [], "everyone wanted is on the list: no per-id call");
  assert.equal(none.listOk, true);
  for (const listAll of [async () => null, async () => { throw new Error("boom"); }]) {
    looked.length = 0;
    const bad = await gatherMembers({ listAll, lookUp, ids: [ID(1), ID(2)] });
    assert.equal(bad.listOk, false);
    assert.deepEqual(looked, [[ID(1), ID(2)]], "exactly today's per-id look-ups");
    assert.equal(lookupsDegraded({ rolesOk: true, linkedOk: true, listOk: bad.listOk, info: bad.info }), true);
  }
  assert.equal(lookupsDegraded({ rolesOk: true, linkedOk: true, listOk: true, info: ok.info, ids: [ID(1)] }), false);
});

test("membersFor: list read -> buyers named from it; list failed -> per-id look-ups and a degraded run (no league data needed)", async () => {
  const lg = { id: "l", slug: "s", name: "L", settings: {} } as never;
  const list = new Map<string, MemberInfo>([[ID(1), { name: "Buyer One", roles: [] }]]);
  const calls: string[][] = [];
  const lookUp = async (_g: string, ids: string[]) => { calls.push(ids); return new Map<string, MemberInfo>(ids.map((id) => [id, { name: `Solo ${id.slice(-2)}`, roles: [] }])); };
  const st = trackerState() as { names?: Record<string, string> };
  const a = await tracker.membersFor(lg, null, "g", [ID(1)], st as never, { listAll: async () => list, lookUp });
  assert.equal(a.degraded, true, "no league data: no teams or roles, so the names may be worse than they should be");
  assert.deepEqual(a.members, [{ discordId: ID(1), name: "Buyer One" }]);
  assert.deepEqual(calls, []);
  assert.equal(st.names?.[ID(1)], "Buyer One", "the last name seen is kept for later");
  const b = await tracker.membersFor(lg, null, "g", [ID(1), ID(2)], st as never, { listAll: async () => null, lookUp });
  assert.equal(b.degraded, true);
  assert.deepEqual(calls, [[ID(1), ID(2)]]);
  assert.deepEqual(b.members.map((m) => m.name), ["Solo 01", "Solo 02"]);
  assert.deepEqual(b.notes, [], "no 'nobody holds the role' lines from a list we couldn't read");
});

test("membersFor with league data: a complete look-up isn't degraded; failed roles or links, or a failed list, are", async () => {
  const lg = { id: "l", slug: "s", name: "L", settings: {} } as never;
  const d = league([team(1, "NYG", "gt_one"), team(2, "DAL", "gt_two"), team(3, "PHI")]);
  const t = (n: number) => d.teams[n - 1];
  const list = new Map<string, MemberInfo>([[ID(1), { name: "Holder One", roles: ["R-NYG"] }], [ID(2), { name: "Linked Two", roles: [] }]]);
  const deps = {
    listAll: async () => list, lookUp: async () => new Map<string, MemberInfo>(),
    managers: async () => new Map([["dal", ID(2)]]),
    roles: async () => ({ ok: true, roles: new Map([[t(1).id, "R-NYG"], [t(2).id, "R-DAL"], [t(3).id, "R-PHI"]]) }),
  };
  const st = trackerState() as never;
  const ok = await tracker.membersFor(lg, d, "g", [], st, deps);
  assert.equal(ok.degraded, false);
  assert.deepEqual(ok.members.map((m) => [m.discordId, m.teamAbbr]).sort(), [[ID(1), "NYG"], [ID(2), "DAL"]], "the role holder and the linked user both get a row with no purchases");
  assert.deepEqual(ok.notes, []);
  assert.equal((await tracker.membersFor(lg, d, "g", [], st, { ...deps, roles: async () => ({ ok: false, roles: new Map() }) })).degraded, true);
  assert.equal((await tracker.membersFor(lg, d, "g", [], st, { ...deps, managers: async () => { throw new Error("db"); } })).degraded, true);
  assert.equal((await tracker.membersFor(lg, d, "g", [], st, { ...deps, listAll: async () => null })).degraded, true);
});

test("a chart drawn from a degraded look-up leaves a fingerprint that the next complete run sees as changed (no direct dirty mark)", () => {
  const st = { ...redrawState(), rosterV: tracker.ROSTER_VERSION, rosterHash: "good", dirty: [] as number[] };
  // degraded run: nothing applied, then a purchase's chart is drawn
  assert.equal(tracker.applyRoster(st, NOW, "partial", true), false);
  tracker.markDegradedDraw(st);
  assert.equal(st.rosterHash, tracker.DEGRADED_HASH);
  assert.deepEqual(st.dirty, [], "not dirty: a look-up that never works must not redraw every run");
  // the next complete run: the same full roster as before the degraded run still differs from the sentinel
  assert.equal(tracker.applyRoster(st, NOW, "good", false), true);
  assert.deepEqual(st.dirty, [3], "the current season is redrawn with the full names");
  assert.equal(st.rosterHash, "good");
});

test("chartText keeps the over-the-limit lines ahead of the moved and role lines, which a long text drops first", () => {
  const r = buildReport(3, S, [bought("steroid", 3, 2, { user: USER })], [{ discordId: USER, name: "Jordan" }]);
  r.moved = Array.from({ length: 40 }, (_, k) => ({ name: `Person ${k}`, item: "S->SS", qty: 1, daysEarly: 0, fromSeason: 4, kind: "startday" as const }));
  r.notes = ["Nobody holds the Seahawks role"];
  const text = tracker.chartText(r, false, "Dec 16");
  assert.ok(text.length <= 1990);
  assert.match(text, /Over the limit:\*\*\nJordan: 2 x Steroid/);
  assert.ok(text.indexOf("Over the limit") < text.indexOf("Counted in season 3"));
});

test("role lines show under the current season's chart only, and changing them redraws it", () => {
  const r = buildReport(3, S, [], []);
  r.notes = ["Nobody holds the Seahawks role"];
  assert.ok(footerLinesFor(r).includes("Nobody holds the Seahawks role"));
  assert.match(tracker.chartText(r, false, "Dec 16"), /Nobody holds the Seahawks role/);
  assert.notEqual(rosterHash([], []), rosterHash([], ["Nobody holds the Seahawks role"]));
  // behind the current version, every chart is drawn again (whatever the number is now)
  const st = { ...redrawState(), rosterV: tracker.ROSTER_VERSION - 1 };
  tracker.applyRoster(st, NOW, "h", false);
  assert.deepEqual(tracker.chartsToDraw(st, NOW).map((x) => x.n), [1, 2, 3]);
});

// ---------- OTA rules (rules.ts) ----------
const pl = (id: string, add: Record<string, number>, o: { position?: string; rating?: number } = {}): OtaAllocation =>
  ({ playerId: id, position: o.position || "WR", ratings: Object.fromEntries(Object.keys(OTA_ATTRIBUTES).map((a) => [a, o.rating ?? 70])), add });

test("OTA: +7 points, at most +4 on one attribute; the XL version has no per-attribute limit", () => {
  assert.deepEqual(checkOtaUse("ota", 1, [pl("p1", { AWR: 4, CAT: 3 })]), []);
  assert.match(checkOtaUse("ota", 1, [pl("p1", { AWR: 5, CAT: 2 })])[0], /\+5 is over the \+4 limit/);
  assert.match(checkOtaUse("ota", 1, [pl("p1", { AWR: 4, CAT: 4 })]).join(" "), /gives 7 points; 8 were added/);
  assert.deepEqual(checkOtaUse("ota_xl", 1, [pl("p1", { AWR: 7 })]), []);
  assert.match(checkOtaUse("ota_xl", 1, [pl("p1", { AWR: 7, CAT: 1 })]).join(" "), /8 were added/);
});

test("OL-OTA: +12 points, at most +6 on one attribute, offensive linemen only; OL-OTA-XL allows +12 on one", () => {
  assert.deepEqual(checkOtaUse("ol_ota", 2, [pl("p1", { PBK: 6, RBK: 6 }, { position: "LT" })]), []);
  assert.match(checkOtaUse("ol_ota", 2, [pl("p1", { PBK: 7, RBK: 5 }, { position: "RG" })])[0], /\+7 is over the \+6 limit/);
  assert.match(checkOtaUse("ol_ota", 2, [pl("p1", { PBK: 6 }, { position: "WR" })])[0], /only for offensive linemen/);
  assert.deepEqual(checkOtaUse("ol_ota_xl", 2, [pl("p1", { PBK: 12 }, { position: "C" })]), []);
  assert.match(checkOtaUse("ol_ota_xl", 2, [pl("p1", { PBK: 12 }, { position: "QB" })])[0], /only for offensive linemen/);
  assert.match(checkOtaUse("ol_ota", 2, [pl("p1", { PBK: 6, RBK: 6, PBP: 1 }, { position: "LG" })]).join(" "), /12 points; 13/);
  for (const position of ["LT", "LG", "C", "RG", "RT"]) assert.deepEqual(checkOtaUse("ol_ota", 1, [pl("p", { PBK: 1 }, { position })]), [], position);
});

test("OTA: no rating goes above the season's cap (85, 88, 91, 95, 99, then 99)", () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 9].map(otaSeasonCap), [85, 88, 91, 95, 99, 99, 99]);
  assert.deepEqual(checkOtaUse("ota", 1, [pl("p1", { AWR: 4 }, { rating: 81 })]), [], "81 + 4 = 85 is the cap itself");
  assert.match(checkOtaUse("ota", 1, [pl("p1", { AWR: 4 }, { rating: 82 })])[0], /86 is over season 1's cap of 85/);
  assert.deepEqual(checkOtaUse("ota", 3, [pl("p1", { AWR: 4 }, { rating: 87 })]), []);
  assert.match(checkOtaUse("ota", 3, [pl("p1", { AWR: 4 }, { rating: 88 })])[0], /over season 3's cap of 91/);
  assert.match(checkOtaUse("ota", 4, [pl("p1", { AWR: 1 }, { rating: 95 })])[0], /over season 4's cap of 95/);
  assert.deepEqual(checkOtaUse("ota_xl", 7, [pl("p1", { AWR: 1 }, { rating: 98 })]), [], "past season 5 the cap stays 99");
  assert.match(checkOtaUse("ota_xl", 7, [pl("p1", { AWR: 2 }, { rating: 98 })])[0], /cap of 99/);
});

test("OTA: one can be split across 2 players (each keeps the per-attribute limit), not 3, not the same player twice", () => {
  assert.deepEqual(checkOtaUse("ota", 2, [pl("p1", { AWR: 4 }), pl("p2", { AWR: 3 })]), [], "the +4 limit is per attribute per player");
  assert.match(checkOtaUse("ota", 2, [pl("p1", { AWR: 5 }), pl("p2", { AWR: 2 })])[0], /\+5 is over/);
  assert.match(checkOtaUse("ota", 2, [pl("p1", { AWR: 3 }), pl("p2", { AWR: 3 }), pl("p3", { AWR: 1 })]).join(" "), /at most 2 players/);
  assert.match(checkOtaUse("ota", 2, [pl("p1", { AWR: 3 }), pl("p1", { CAT: 3 })]).join(" "), /listed twice/);
  assert.match(checkOtaUse("ota", 2, [pl("p1", { AWR: 4 }), pl("p2", { CAT: 4 })]).join(" "), /8 were added/, "the 7 points are shared by both players");
  assert.match(checkOtaUse("ota", 2, [])[0], /Say which player/);
});

test("OTA: only the listed attributes (never THP, SPD, ACC, AGI, COD, STR or JMP), whole numbers, and a current rating is needed", () => {
  assert.equal(Object.keys(OTA_ATTRIBUTES).length, 40);
  for (const bad of ["THP", "SPD", "ACC", "AGI", "COD", "STR", "JMP", "OVR", "XYZ"]) assert.match(checkOtaUse("ota", 1, [pl("p1", { [bad]: 1 })])[0], /can't be raised with an OTA/, bad);
  assert.deepEqual(checkOtaUse("ota", 1, [pl("p1", { awr: 2 })]), [], "lower case is fine");
  assert.match(checkOtaUse("ota", 1, [pl("p1", { AWR: 1.5 })])[0], /whole number/);
  assert.match(checkOtaUse("ota", 1, [{ playerId: "p1", position: "WR", ratings: {}, add: { AWR: 1 } }])[0], /current rating is missing/);
  assert.match(checkOtaUse("steroid", 1, [pl("p1", { AWR: 1 })])[0], /isn't an OTA/);
});

// ---------- uses: reading #self-checkout ----------
let useSeq = 0;
/** A bot reply to /item use: the text in an embed (older format) or in components (newer). */
function usageReply(text: string, o: { form?: "embed" | "components" | "section"; user?: string | null; meta?: "metadata" | "interaction" | "again"; at?: string; bot?: boolean } = {}): UseMessage {
  useSeq++;
  const form = o.form || "embed";
  const m: UseMessage = { id: String(BigInt("1700000000000000000") + BigInt(useSeq)), timestamp: o.at || "2026-12-01T12:00:00.000Z", author: { bot: o.bot ?? true } };
  if (form === "embed") m.embeds = [{ author: { name: "someone" }, description: text }];
  else if (form === "components") m.components = [{ type: 17, components: [{ type: 10, content: text }] } as never];
  else m.components = [{ type: 17, components: [{ type: 9, components: [{ type: 10, content: "**Use**" }], accessory: { type: 10, content: text } }, { type: 1, components: [{ type: 2, label: "Use Again" }] }] } as never];
  const user = o.user === undefined ? USER : o.user;
  if (user) {
    if (o.meta === "interaction") m.interaction = { user: { id: user }, name: "item use" };
    else if (o.meta === "again") m.interaction_metadata = { user: { id: user } };
    else m.interaction_metadata = { user: { id: user }, name: "item use" };
  }
  return m;
}

test("uses: an embed reply (older format) is read: user, item, quantity, time", () => {
  const u = parseUse(usageReply("You have used 1 <:ota:123456789012345678> OTA!"))!;
  assert.deepEqual({ ...u, messageId: "" }, { messageId: "", userId: USER, itemKey: "ota", rawName: "OTA", qty: 1, carried: false, usedAt: "2026-12-01T12:00:00.000Z" });
  const two = parseUse(usageReply("You have used 2 \u{1F4AA} **S->SS Dev Upgrade (OL)**!"))!;
  assert.equal(two.itemKey, "sss_ol");
  assert.equal(two.qty, 2);
});

test("uses: a components reply (newer format) is read, also from a container, a section and its accessory", () => {
  assert.equal(parseUse(usageReply("You have used 1 <:x:1> Steroid (max 1 per season)!", { form: "components" }))!.itemKey, "steroid");
  const s = parseUse(usageReply("You have used 3 <a:x:1> Bulking Diet Plan!", { form: "section" }))!;
  assert.equal(s.itemKey, "bulking");
  assert.equal(s.qty, 3);
});

test("uses: a 'Use Again' reply (no command name) and the older interaction field count the same", () => {
  assert.equal(parseUse(usageReply("You have used 1 <:x:1> OTA-XL!", { meta: "again" }))!.itemKey, "ota_xl");
  assert.equal(parseUse(usageReply("You have used 1 <:x:1> OTA-XL!", { meta: "interaction" }))!.userId, USER);
});

test("uses: 'Extra OTA' items are OTA uses left over from last Madden year (carried)", () => {
  const a = parseUse(usageReply("You have used 1 <:x:1> Extra OTA!"))!;
  assert.deepEqual([a.itemKey, a.carried], ["ota", true]);
  const b = parseUse(usageReply("You have used 1 <:x:1> Extra OTA (3 Max Per Season)!"))!;
  assert.deepEqual([b.itemKey, b.carried], ["ota", true]);
  const c = parseUse(usageReply("You have used 1 <:x:1> Extra OTA-XL!"))!;
  assert.deepEqual([c.itemKey, c.carried], ["ota_xl", true]);
  assert.equal(parseUse(usageReply("You have used 1 <:x:1> OTA-XL!"))!.carried, false);
});

test("uses: no user id, a person's post, a buy reply, other text and an unknown item are handled without errors", () => {
  assert.equal(parseUse(usageReply("You have used 1 <:x:1> OTA!", { user: null })), null, "no interaction user: skipped");
  assert.equal(parseUse(usageReply("You have used 1 <:x:1> OTA!", { bot: false })), null);
  assert.equal(parseUse(usageReply("You have bought 1 <:x:1> OTA for 15,000!")), null);
  assert.equal(parseUse(usageReply("OTA used on my WR, AWR 70 to 74")), null);
  assert.equal(parseUse({} as UseMessage), null);
  assert.equal(parseUse(usageReply("You have used 1 <:x:1> Mystery Box!"))!.itemKey, "other");
  assert.equal(parseUse(usageReply("You have used 0 <:x:1> OTA!")), null);
});

test("reading uses: pages go forward from the cursor, uses before season 1 are skipped, the season and the one before (start day) are marked dirty", async () => {
  const st = { ...trackerState(), usesChannelId: "400000000000000003" } as ReturnType<typeof trackerState> & { usesChannelId: string; lastUseMessageId?: string; usesCaughtUp?: boolean; dirty?: number[] };
  const first = [usageReply("You have used 1 <:x:1> OTA!", { at: "2026-12-01T12:00:00.000Z" }), usageReply("You have used 1 <:x:1> OTA!", { at: "2026-08-01T12:00:00.000Z" })];
  const afters: string[] = [];
  const saved: Use[][] = [];
  const r = await tracker.readNewUses(st, Date.now() + 60_000, async () => {}, {
    fetchPage: async (after) => { afters.push(after); return { ok: true, status: 200, data: afters.length === 1 ? first : [] }; },
    insert: async (us) => { saved.push(us); return { ok: true as const, data: us }; },
  });
  assert.equal(r.error, undefined);
  assert.equal(saved[0].length, 1, "the use from before season 1's start isn't kept");
  assert.equal(st.usesCaughtUp, true);
  assert.equal(st.lastUseMessageId, first[1].id);
  assert.deepEqual(st.dirty, [3]);
  // a use on a season's start day also marks the season before
  const st2 = { ...trackerState(), dirty: undefined as number[] | undefined };
  tracker.markDirty(st2, new Date(Date.parse(S[2]) + 60_000).toISOString());
  assert.deepEqual(st2.dirty, [2, 3]);
  const bad = await tracker.readNewUses({ ...trackerState() }, Date.now() + 60_000, async () => {}, { fetchPage: async () => ({ ok: false, status: 403, data: {} }), insert: async (us) => ({ ok: true as const, data: us }) });
  assert.match(bad.error || "", /can't read the uses channel/);
});

test("reading uses: a table that doesn't exist yet is reported and the cursor stays", async () => {
  const st = { ...trackerState(), lastUseMessageId: "5" as string | undefined };
  const r = await tracker.readNewUses(st, Date.now() + 60_000, async () => {}, {
    fetchPage: async () => ({ ok: true, status: 200, data: [usageReply("You have used 1 <:x:1> OTA!")] }),
    insert: async () => ({ ok: false as const, missingTable: true, error: "relation store_uses does not exist" }),
  });
  assert.match(r.error || "", /migration 0018/);
  assert.equal(st.lastUseMessageId, "5");
});

// ---------- uses: placement, held, limits ----------
const usedAt = (key: string, season: number, o: { user?: string; qty?: number; carried?: boolean; d?: number; min?: number } = {}): StoredUse =>
  ({ discordUserId: o.user || USER, itemKey: key, rawName: key, qty: o.qty ?? 1, carried: o.carried ?? false, usedAt: new Date(Date.parse(S[season - 1]) + (o.min != null ? o.min * 60_000 : (o.d ?? 5) * 86_400_000)).toISOString() });
const usedIn = (placed: ReturnType<typeof placeUses>, n: number, key?: string) => placed.filter((u) => u.season === n && (!key || u.itemKey === key)).reduce((a, u) => a + u.qty, 0);

test("use placement: the season of the date; a start-day use goes to the previous season while it has room, the rest stays", () => {
  assert.equal(usedIn(placeUses(S, [usedAt("steroid", 2)]), 2), 1);
  const back = placeUses(S, [usedAt("steroid", 3, { min: 30 })]);
  assert.equal(usedIn(back, 2, "steroid"), 1);
  assert.equal(back.find((u) => u.season === 2)!.movedFrom, 3);
  // season 2 already used its Steroid: it stays in season 3
  const full = placeUses(S, [usedAt("steroid", 2), usedAt("steroid", 3, { min: 30 })]);
  assert.equal(usedIn(full, 2, "steroid"), 1);
  assert.equal(usedIn(full, 3, "steroid"), 1);
  // dev upgrades: season 2 allows 2; one used, a line of 3 on the start day: 1 goes back, 2 stay
  const dev = placeUses(S, [usedAt("sss", 2), usedAt("ssxf", 3, { min: 10, qty: 3 })]);
  assert.equal(usedIn(dev, 2), 2);
  assert.equal(usedIn(dev, 3, "ssxf"), 2);
});

test("use placement: only the start day counts, unlimited items and season 1's start day stay put", () => {
  const end = startDayEnd(S[2]);
  const at = (ms: number): StoredUse => ({ ...usedAt("sss", 3), usedAt: new Date(ms).toISOString() });
  assert.equal(usedIn(placeUses(S, [at(end - 60_000)]), 2, "sss"), 1);
  assert.equal(usedIn(placeUses(S, [at(end + 60_000)]), 2, "sss"), 0, "one minute after the start day is never pulled back");
  assert.equal(usedIn(placeUses(S, [at(end)]), 2, "sss"), 0);
  const unl = placeUses(S, [usedAt("ota", 3, { min: 30, qty: 3 }), usedAt("amnesty", 3, { min: 30 }), usedAt("sss", 1, { min: 30 })]);
  assert.equal(usedIn(unl, 2), 0, "OTAs and amnesty (per cycle) stay in the new season");
  assert.equal(usedIn(unl, 1, "sss"), 1, "season 1's start day has no previous season");
});

test("held: bought so far minus used so far, never below 0; old-named Extra OTA uses reduce it too", () => {
  const ps = [bought("ota", 2, 4, { d: 3 }), bought("steroid", 2, 1, { d: 3 }), bought("sss", 1, 1, { d: 2 })];
  const us = [usedAt("ota", 2, { qty: 1 }), usedAt("ota", 2, { qty: 1, carried: true }), usedAt("sss", 3, { qty: 5 })];
  const r2 = buildReport(2, S, ps, [], us);
  assert.equal(r2.usesMode, true);
  assert.equal(rowOf(r2).counts.ota, 4, "bought is still counted for the season");
  assert.equal(rowOf(r2).used!.ota, 2);
  assert.equal(rowOf(r2).held!.ota, 2, "4 bought - 2 used: an Extra OTA use is an OTA bought this cycle under its old name");
  assert.equal(rowOf(r2).held!.steroid, 1);
  assert.equal(rowOf(r2).held!.sss, 1, "bought in season 1, still held at the end of season 2");
  const r3 = buildReport(3, S, ps, [], us);
  assert.equal(rowOf(r3).held!.sss, undefined, "5 used against 1 bought: never below 0 (and left out)");
  assert.equal(rowOf(r3).held!.ota, 2);
  // a member who only used something still gets a row
  assert.equal(buildReport(2, S, [], [], [usedAt("ota", 2, { user: OTHER_USER })]).rows[0].discordId, OTHER_USER);
});

test("limits are judged on uses: buying more than the limit and holding is fine, using more is flagged", () => {
  const ps = [bought("steroid", 2, 3, { d: 3 }), bought("bulking", 2, 2, { d: 3 }), bought("sss", 2, 5, { d: 3 })];
  const held = buildReport(2, S, ps, [{ discordId: USER, name: "Jordan" }], [usedAt("steroid", 2), usedAt("sss", 2, { qty: 2 })]);
  assert.deepEqual(rowOf(held).over, []);
  assert.equal(held.breaches.length, 0);
  assert.equal(rowOf(held).held!.steroid, 2);
  // the same purchases without uses known: flagged on purchases, as before
  assert.equal(buildReport(2, S, ps, [], null).breaches.length, 3);
  assert.equal(buildReport(2, S, ps, []).usesMode, undefined);
  const over = buildReport(2, S, ps, [{ discordId: USER, name: "Jordan" }], [usedAt("steroid", 2, { qty: 2 }), usedAt("sss", 2, { qty: 2 }), usedAt("ssxf", 2, { qty: 1 })]);
  assert.deepEqual(rowOf(over).over.sort(), ["sss", "ssxf", "steroid"]);
  assert.match(over.breaches.join("|"), /Jordan: 2 x Steroid used in season 2 \(max 1 per season\)/);
  assert.match(over.breaches.join("|"), /Jordan: 3 SS\/XF dev upgrades used in season 2 \(max 2\)/);
});

test("amnesty is judged per cycle on uses: two uses in different seasons flag the later one; one use never does", () => {
  const ps = [bought("amnesty", 1, 2, { d: 2 })];
  assert.equal(buildReport(1, S, ps, [], [usedAt("amnesty", 1)]).breaches.length, 0);
  const two = [usedAt("amnesty", 1), usedAt("amnesty", 2)];
  assert.equal(buildReport(1, S, ps, [], two).breaches.length, 0, "season 1's chart has only one so far");
  const s2 = buildReport(2, S, ps, [], two);
  assert.deepEqual(rowOf(s2).over, ["amnesty"]);
  assert.match(s2.breaches[0], /2 x Amnesty used over the cycle \(S1: 1, S2: 1; max 1 per cycle\)/);
  assert.equal(buildReport(3, S, ps, [], two).breaches.length, 0, "season 3: nothing used there, so nothing is flagged");
});

test("a start-day use counts in the previous season's chart and is listed there", () => {
  const us = [usedAt("steroid", 3, { min: 30 })];
  const r2 = buildReport(2, S, [bought("steroid", 2, 1, { d: 3 })], [{ discordId: USER, name: "Jordan" }], us);
  assert.equal(rowOf(r2).used!.steroid, 1);
  assert.deepEqual(r2.movedUses, [{ name: "Jordan", item: "Steroid", qty: 1, fromSeason: 3 }]);
  assert.ok(footerLinesFor(r2).includes("Counted in season 2 (used on season 3's start day): Jordan Steroid x1"), footerLinesFor(r2).join("|"));
  assert.match(tracker.chartText(r2, true), /used on season 3's start day\): Jordan Steroid x1/);
  assert.equal(rowOf(buildReport(3, S, [], [], us), USER)?.used?.steroid, undefined);
});

test("the chart in uses mode: a legend, the used and held text, and a picture that draws", async () => {
  const { renderStoreChart } = await import("../src/lib/discord/storeTrackerImage");
  const ps = [bought("ota", 3, 4), bought("steroid", 3, 2)];
  const report = buildReport(3, S, ps, [{ discordId: USER, name: "Buyer One" }, { discordId: "100000000000000003", name: "Quiet Member", teamAbbr: "NYG" }], [usedAt("ota", 3, { qty: 2 }), usedAt("steroid", 3, { qty: 2 })]);
  assert.ok(footerLinesFor(report)[0].startsWith("Number = used this season"));
  assert.match(tracker.chartText(report, false, "Dec 16"), /\*\*Buyer One\*\*: used 2x OTA, 2x Steroid \(over\) · holding 2x OTA · \d/);
  for (const final of [false, true]) {
    const png = Buffer.from(await (await renderStoreChart({ leagueName: "Test League", report, final, updated: "Dec 16, 3:20 PM ET", teams: new Map() })).arrayBuffer());
    assert.equal(png.subarray(1, 4).toString("latin1"), "PNG");
  }
});

test("charts are drawn again once when uses start (or stop) counting", () => {
  const st = { ...redrawState(), drawnWithUses: undefined as boolean | undefined, dirty: [] as number[] };
  assert.equal(tracker.applyDrawMode(st, NOW, false), false, "purchases only, as before: nothing changes");
  assert.equal(tracker.applyDrawMode(st, NOW, true), true);
  assert.deepEqual(tracker.chartsToDraw(st, NOW).map((x) => x.n), [1, 2, 3]);
  st.dirty = [];
  assert.equal(tracker.applyDrawMode(st, NOW, true), false);
  assert.equal(tracker.applyDrawMode(st, NOW, false), true, "back to purchases only: drawn again");
});

// ---------- review fixes ----------
test("OTA: points on one attribute are added together however it is spelled, before any limit is checked", () => {
  const p = (add: Record<string, number>, ratings: Record<string, number> = { AWR: 70 }): OtaAllocation => ({ playerId: "p1", position: "WR", ratings, add });
  assert.match(checkOtaUse("ota", 1, [p({ AWR: 3, awr: 2 })])[0], /AWR \(p1\): \+5 is over the \+4 limit/, "case variants can't split an attribute under the limit");
  assert.match(checkOtaUse("ota", 1, [p({ AWR: 3, " awr ": 3 })]).join(" "), /\+6 is over the \+4 limit/);
  assert.match(checkOtaUse("ota_xl", 1, [p({ AWR: 7 }, { AWR: 80 })])[0], /87 is over season 1's cap of 85/);
  assert.match(checkOtaUse("ota_xl", 1, [p({ AWR: 3, awr: 3 }, { AWR: 80 })])[0], /86 is over season 1's cap of 85/, "the season cap sees the merged total");
  assert.deepEqual(checkOtaUse("ota", 1, [p({ awr: 2, AWR: 1 }, { awr: 70 })]), [], "ratings are matched the same way");
  assert.match(checkOtaUse("ota", 1, [p({ AWR: 4, awr: 4 })]).join(" "), /8 were added/);
});

test("OTA: a missing position is an error for OL items, not a crash; a player name is used in errors when given", () => {
  const noPos = { playerId: "p1", ratings: { PBK: 70 }, add: { PBK: 2 } } as unknown as OtaAllocation;
  assert.match(checkOtaUse("ol_ota", 1, [noPos])[0], /unknown position.*only for offensive linemen/);
  assert.deepEqual(checkOtaUse("ota", 1, [noPos]), []);
  const named: OtaAllocation = { playerId: "p-123", playerName: "Test Player", position: "WR", ratings: { AWR: 84 }, add: { AWR: 4 } };
  assert.match(checkOtaUse("ota", 1, [named])[0], /^AWR \(Test Player\)/);
  assert.match(checkOtaUse("ota", 1, [{ ...named, position: "WR", add: { THP: 1 } }])[0], /\(Test Player\) can't be raised/);
});

test("uses: bold around the quantity and the name is fine", () => {
  const u = parseUse(usageReply("You have used **2** <:x:1> **OTA-XL**!"))!;
  assert.deepEqual([u.qty, u.itemKey, u.rawName], [2, "ota_xl", "OTA-XL"]);
  assert.equal(parseUse(usageReply("**You have used 1 <:x:1> Steroid!**", { form: "components" }))!.itemKey, "steroid");
});

test("new messages: with nothing read yet only a message from season 1's start on is news (audit log and uses channel alike)", () => {
  const first = S[0];
  const before = snowflakeAt(Date.parse(first) - 86_400_000), after = snowflakeAt(Date.parse(first) + 86_400_000);
  assert.equal(tracker.isNewer(before, undefined, first), false, "a channel with only older history doesn't run every cron");
  assert.equal(tracker.isNewer(after, undefined, first), true);
  assert.equal(tracker.isNewer(undefined, undefined, first), false, "an empty channel");
  assert.equal(tracker.isNewer(after, after, first), false);
  assert.equal(tracker.isNewer(snowflakeAt(Date.parse(first) + 2 * 86_400_000), after, first), true);
});

test("the uses channel is looked for by name server-wide, at most once a day, while none is saved", () => {
  const now = new Date("2026-12-16T12:00:00.000Z");
  const st = trackerState() as ReturnType<typeof trackerState> & { usesChannelId?: string; usesCheckedAt?: string };
  assert.equal(tracker.usesLookupDue(st, now), true, "never looked");
  st.usesCheckedAt = "2026-12-16T00:00:00.000Z";
  assert.equal(tracker.usesLookupDue(st, now), false, "looked 12 hours ago");
  assert.equal(tracker.usesLookupDue(st, new Date("2026-12-17T00:00:01.000Z")), true, "a day later");
  st.usesChannelId = "400000000000000007";
  assert.equal(tracker.usesLookupDue(st, new Date("2027-01-20T00:00:00.000Z")), false, "a saved channel is kept (a move to another category keeps its id)");
  const chans = [{ id: "1", name: "general", type: 0 }, { id: "2", name: "self-checkout", type: 0 }, { id: "3", name: "self-checkout", type: 2 }];
  assert.equal(tracker.findUsesChannel(chans)?.id, "2");
  assert.equal(tracker.findUsesChannel([{ id: "4", name: "Self_Checkout", type: 0 }])?.id, "4");
  assert.equal(tracker.findUsesChannel([{ id: "5", name: "store-audit-log", type: 0 }]), undefined);
});

test("held counts what was bought by the day it was bought, not where an early or start-day buy was placed", () => {
  // a Steroid bought 2 days before season 3 over season 2's limit is placed in season 3 but is held at the end of season 2
  const ps = [bought("steroid", 2, 1, { d: 5 }), early("steroid", 3, 2)];
  const r2 = buildReport(2, S, ps, [], []);
  assert.equal(rowOf(r2).held!.steroid, 2);
  assert.equal(rowOf(r2).counts.steroid, 1, "the bought count still follows the placement");
  // a start-day buy counted in season 2 is held from season 3 on
  const sd = [bought("steroid", 2, 1, { d: 5 })];
  const day = { ...bought("steroid", 3, 1), boughtAt: new Date(Date.parse(S[2]) + 600_000).toISOString() };
  assert.equal(rowOf(buildReport(2, S, [...sd, day], [], [])).held!.steroid, 1);
  assert.equal(rowOf(buildReport(3, S, [...sd, day], [], [])).held!.steroid, 2);
});

test("in uses mode the purchase early-buy and start-day lines are hidden (the use start-day lines stay)", () => {
  const ps = [bought("bulking", 2, 1, { d: 10 }), early("bulking", 3, 2)];
  const withUses = buildReport(3, S, ps, [{ discordId: USER, name: "Jordan" }], [usedAt("steroid", 3, { min: 30 })]);
  assert.equal(withUses.moved.length, 1, "the data is still there");
  assert.equal(footerLinesFor(withUses).some((l) => l.startsWith("Counted from season")), false);
  assert.doesNotMatch(tracker.chartText(withUses, false, "Dec 16"), /Counted from season/);
  const legacy = buildReport(3, S, ps, [{ discordId: USER, name: "Jordan" }]);
  assert.ok(footerLinesFor(legacy).some((l) => l.startsWith("Counted from season 2")));
  assert.match(tracker.chartText(legacy, false, "Dec 16"), /Counted from season 2/);
});

test("chart text says 'store use' once uses are counted, and a chart posted earlier is found under either title", () => {
  const withUses = buildReport(3, S, [], [], []);
  const legacy = buildReport(3, S, [], []);
  assert.match(tracker.chartText(withUses, false, "Dec 16"), /^\*\*Season 3 store use\*\*/);
  assert.match(tracker.chartText(legacy, false, "Dec 16"), /^\*\*Season 3 store purchases\*\*/);
  for (const t of ["**Season 3 store use** · final", "**Season 2 store purchases** · updated Dec 16", tracker.chartText(withUses, true)]) assert.ok(tracker.CHART_TITLE.test(t), t);
  assert.equal(tracker.CHART_TITLE.test("**Season 3 store sales**"), false);
});
