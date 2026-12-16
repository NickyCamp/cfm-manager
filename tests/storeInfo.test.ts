// The store guide (#store-guide): what it shows (built from the rules), when it is drawn again (hashes), and posting once then editing.
// No network, no database; every id is made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { buildStoreInfo, devCapText, guideText, infoHashes, INFO_PARTS, INFO_VERSION, partText } from "../src/lib/store/info";
import { DEFAULT_SEASON_STARTS, ITEM_BY_KEY, ITEMS } from "../src/lib/store/items";
import { OTA_ATTRIBUTES, OTA_EXCLUDED, OTA_RULES, OTA_SEASON_CAPS } from "../src/lib/store/rules";
import { infoDue, syncGuideStep, syncStoreInfo, type InfoDeps, type InfoState } from "../src/lib/discord/storeInfo";
import { storeInfoLayout, renderStoreInfo } from "../src/lib/discord/storeInfoImage";
import type { FileUpload } from "../src/lib/discord/api";

(globalThis as { React?: unknown }).React = React; // the picture files use the automatic JSX runtime

const LG = { slug: "tst", name: "Test League" };
const links = { base: "https://site.test", slug: "tst", trackerId: "111", purchasesId: "222" };

// ---------- what it shows ----------

test("the catalog rows are the store's items, in the groups, with the code's prices", () => {
  const info = buildStoreInfo(3);
  assert.deepEqual(info.groups.map((g) => g.label), ["Physical", "Development", "Training", "Customization", "Cap"]);
  const rows = info.groups.flatMap((g) => g.items);
  assert.deepEqual(rows.map((r) => r.key), ITEMS.map((i) => i.key));
  for (const r of rows) assert.equal(r.price, ITEMS.find((i) => i.key === r.key)!.price);
  const row = (k: string) => rows.find((r) => r.key === k)!;
  assert.equal(row("bulking").limit.main, "1 per season");
  assert.equal(row("steroid").limit.main, "1 per season");
  assert.equal(row("amnesty").limit.main, "1 per cycle");
  assert.match(row("amnesty").limit.sub!, /50% and 100%/);
  assert.equal(row("ota").limit.main, "No limit");
  assert.match(row("ns").limit.sub!, /not in the SS\/XF limit/);
  assert.equal(row("sss").effect, "Star to Superstar");
  assert.equal(row("ssxf_qb").effect, "Superstar to X-Factor");
  assert.equal(row("bulking").effect, "+10 lbs, -1 SPD, +2 STR");
  assert.equal(row("steroid").effect, "+1 THP or +1 SPD, ACC, AGI, COD, JMP");
  assert.equal(row("ota").effect, "7 rating points, up to +4 each");
  assert.equal(row("ol_ota_xl").effect, "12 rating points, no cap per rating");
});

test("the SS/XF limit reads as the season number, per season", () => {
  assert.equal(devCapText(3), "S3: 3 per season");
  assert.equal(devCapText(1), "S1: 1 per season");
  assert.equal(devCapText(5), "S5: 5 per season");
  assert.equal(devCapText(0), "Season number per season");
  for (const s of [1, 2, 3, 4]) {
    const dev = buildStoreInfo(s).groups.find((g) => g.key === "development")!.items;
    for (const k of ["sss", "sss_ol", "ssxf", "ssxf_ol", "ssxf_qb"]) assert.equal(dev.find((i) => i.key === k)!.limit.main, `S${s}: ${s} per season`);
    for (const k of ["ns", "ns_ol"]) assert.equal(dev.find((i) => i.key === k)!.limit.main, "No limit");
  }
});

test("the OTA card: points, per-rating cap and who from the rules; the current season's cap is the highlighted one", () => {
  const info = buildStoreInfo(3);
  assert.deepEqual(info.ota.map((o) => [o.key, o.points, o.perRating, o.olOnly]), Object.entries(OTA_RULES).map(([k, r]) => [k, r.points, r.perAttribute, r.olOnly]));
  assert.deepEqual(info.ota.map((o) => o.price), [15_000, 18_000, 15_000, 18_000]);
  assert.equal(info.otaMaxPlayers, 2);
  assert.deepEqual(info.olPositions, ["LT", "LG", "C", "RG", "RT"]);
  assert.deepEqual(info.caps.map((c) => c.cap), OTA_SEASON_CAPS);
  assert.deepEqual(info.caps.map((c) => c.cap), [85, 88, 91, 95, 99]);
  assert.deepEqual(info.caps.filter((c) => c.current).map((c) => c.season), [3]);
  assert.deepEqual(buildStoreInfo(1).caps.filter((c) => c.current).map((c) => c.season), [1]);
  assert.deepEqual(buildStoreInfo(5).caps.filter((c) => c.current).map((c) => c.season), [5]);
  assert.deepEqual(buildStoreInfo(8).caps.filter((c) => c.current).map((c) => c.season), [5], "the last cap holds after the table ends");
  assert.deepEqual(buildStoreInfo(0).caps.filter((c) => c.current), [], "before the first season nothing is highlighted");
});

test("the ratings grid: the 40 allowed codes with names, and the seven that are not allowed", () => {
  const info = buildStoreInfo(3);
  assert.equal(info.allowed.length, 40);
  assert.deepEqual(info.allowed.map((a) => a.code), Object.keys(OTA_ATTRIBUTES));
  assert.deepEqual(info.excluded.map((a) => a.code), ["THP", "SPD", "ACC", "AGI", "COD", "STR", "JMP"]);
  assert.deepEqual(info.excluded.map((a) => a.code), Object.keys(OTA_EXCLUDED));
  assert.ok(info.allowed.every((a) => !(a.code in OTA_EXCLUDED)), "no code is both");
  assert.equal(info.allowed.find((a) => a.code === "AWR")!.name, "Awareness");
});

test("the text rules carry the numbers and links; links are wrapped in <> so they don't unfurl", () => {
  const t = guideText(links);
  assert.match(t, /Limits count \*\*uses\*\*, not purchases: they are judged when an item is used, so buying early and holding it is fine/);
  assert.match(t, /A use on a season's start day counts for the previous season while that season still has room under its limit/);
  assert.match(t, /Amnesty is 1 per cycle: you can't buy a second one while you hold one or have already used one this cycle/);
  assert.ok(!/days before/.test(t) && !/bought up to/.test(t), "no early-buy rule: it only decides which season a purchase is charted in");
  assert.match(t, /<https:\/\/site\.test\/l\/tst\/store>/);
  assert.match(t, /<https:\/\/site\.test\/l\/tst\/archetypes>/);
  assert.match(t, /`\/store buy`, `\/store use` and `\/store inventory`/);
  assert.match(t, /waits for an admin to apply it in Madden/);
  assert.match(t, /<#111> shows everyone's counts; <#222> announces/);
  assert.ok(t.length < 2000);
  assert.match(guideText({ base: "https://site.test", slug: "tst" }), /#store-tracker shows/);
  for (const p of INFO_PARTS) assert.ok(partText(p, buildStoreInfo(3), links).length > 20 && partText(p, buildStoreInfo(3), links).length < 2000, p);
});

test("what the custom items do is the items' own description, written once in items.ts", () => {
  const rows = buildStoreInfo(3).groups.flatMap((g) => g.items);
  for (const k of ["rookie_name", "throwing_motion", "long_snapper", "amnesty"]) {
    assert.ok(ITEM_BY_KEY.get(k)!.description, k);
    assert.equal(rows.find((r) => r.key === k)!.effect, ITEM_BY_KEY.get(k)!.description);
  }
});

test("hashes: the season changes the catalog's limits and the OTA card, nothing else; a league name or a price changes what shows it", () => {
  const h = (season: number, name = "A", l = links) => infoHashes(buildStoreInfo(season), name, l);
  const a = h(3), b = h(4);
  assert.deepEqual(a, h(3), "the same data, the same hashes");
  assert.equal(a.length, INFO_PARTS.length);
  assert.notEqual(a[0], b[0]);
  assert.notEqual(a[1], b[1]);
  assert.equal(a[2], b[2]);
  assert.equal(a[3], b[3]);
  const renamed = h(3, "B");
  assert.deepEqual([renamed[0] !== a[0], renamed[1] !== a[1], renamed[2] !== a[2], renamed[3] !== a[3]], [true, true, true, false]);
  const moved = h(3, "A", { ...links, trackerId: "999" });
  assert.deepEqual([moved[0] === a[0], moved[1] === a[1], moved[2] === a[2], moved[3] === a[3]], [true, true, true, false]);
  // a price change in the code reaches the catalog's hash (and only the catalog's)
  const info = buildStoreInfo(3);
  info.groups[0].items[0].price += 1;
  const priced = infoHashes(info, "A", links);
  assert.notEqual(priced[0], a[0]);
  assert.equal(priced[1], a[1]);
});

test("the guide version is in every post's hash: bumping it edits every post once", () => {
  const info = buildStoreInfo(3);
  const now = infoHashes(info, "A", links), explicit = infoHashes(info, "A", links, INFO_VERSION), next = infoHashes(info, "A", links, INFO_VERSION + 1);
  assert.deepEqual(now, explicit);
  for (let i = 0; i < INFO_PARTS.length; i++) assert.notEqual(next[i], now[i], INFO_PARTS[i]);
});

// ---------- posting and editing ----------

const STARTS = DEFAULT_SEASON_STARTS; // season 3 began 2026-11-15
const S3 = new Date("2026-12-01T12:00:00.000Z"), S4 = new Date("2026-12-20T12:00:00.000Z");
const SEASON4_STARTS = [...STARTS, "2026-12-15T05:00:00.000Z"];

type Call = { method: string; path: string; body?: Record<string, unknown>; files?: FileUpload[] };
function fakeDeps(o: { fail?: (c: Call) => { ok: false; status: number } | undefined; noPicture?: boolean; throwOn?: string; prefix?: string } = {}) {
  const calls: Call[] = [];
  let drawn = 0, n = 0;
  const deps: InfoDeps = {
    base: "https://site.test",
    draw: async () => { drawn++; return o.noPicture ? undefined : { data: Buffer.alloc(2000), filename: "x.png", contentType: "image/png" }; },
    send: async (method, path, body, files) => {
      const c: Call = { method, path, body: body as Record<string, unknown>, files };
      calls.push(c);
      if (o.throwOn === method) throw new Error("network down");
      const f = o.fail?.(c);
      if (f) return { ...f, data: {} };
      return { ok: true, status: 200, data: method === "POST" ? { id: `${o.prefix ?? "m"}${++n}` } : {} };
    },
  };
  return { deps, calls, drawn: () => drawn };
}
const fresh = (extra: Partial<InfoState> = {}): InfoState => ({ seasonStarts: STARTS, trackerChannelId: "111", purchasesChannelId: "222", infoChannelId: "500", ...extra });

test("the first run posts the three pictures and the text in order; nothing else is called afterwards", async () => {
  const f = fakeDeps(), st = fresh();
  assert.equal(infoDue(st, LG, S3, "https://site.test"), true);
  const r = await syncStoreInfo(st, LG, S3, f.deps);
  assert.equal(r.changed, true);
  assert.deepEqual(f.calls.map((c) => [c.method, c.path]), [1, 2, 3, 4].map(() => ["POST", "/channels/500/messages"]));
  assert.deepEqual(f.calls.map((c) => c.files?.length ?? 0), [1, 1, 1, 0], "three pictures, then the text rules");
  assert.match(String(f.calls[0].body!.content), /Store catalog/);
  assert.match(String(f.calls[3].body!.content), /How the limits work/);
  assert.ok(f.calls.every((c) => (c.body!.allowed_mentions as { parse: string[] }).parse.length === 0));
  assert.deepEqual(st.infoMessageIds, ["m1", "m2", "m3", "m4"]);
  assert.equal(st.infoHashes!.length, 4);
  // no change: no Discord call, nothing drawn
  const again = fakeDeps();
  assert.equal(infoDue(st, LG, S3, "https://site.test"), false);
  const r2 = await syncStoreInfo(st, LG, S3, again.deps);
  assert.deepEqual(r2, { notes: [], changed: false });
  assert.equal(again.calls.length, 0);
  assert.equal(again.drawn(), 0);
});

test("the season moving on edits the catalog and the OTA card by their message ids; the others are left alone and nothing is posted again", async () => {
  const st = fresh({ seasonStarts: STARTS });
  await syncStoreInfo(st, LG, S3, fakeDeps().deps);
  const ids = [...st.infoMessageIds!];
  st.seasonStarts = SEASON4_STARTS; // season 4 has started
  assert.equal(infoDue(st, LG, S4, "https://site.test"), true, "noticed without any Discord call");
  const f = fakeDeps();
  const r = await syncStoreInfo(st, LG, S4, f.deps);
  assert.equal(r.changed, true);
  assert.deepEqual(f.calls.map((c) => [c.method, c.path]), [["PATCH", "/channels/500/messages/m1"], ["PATCH", "/channels/500/messages/m2"]]);
  assert.ok(f.calls.every((c) => c.files?.length === 1), "each edit sends its picture again");
  assert.deepEqual(st.infoMessageIds, ids, "the same messages");
  assert.equal(f.drawn(), 2);
  assert.equal(infoDue(st, LG, S4, "https://site.test"), false);
});

test("a deleted message is posted again, and the ones after it, so the order holds", async () => {
  const st = fresh();
  await syncStoreInfo(st, LG, S3, fakeDeps().deps);
  st.infoHashes![1] = "stale"; // the OTA card needs an edit...
  const f = fakeDeps({ prefix: "r", fail: (c) => (c.method === "PATCH" && c.path.endsWith("/m2") ? { ok: false, status: 404 } : undefined) }); // ...but its message is gone
  const r = await syncStoreInfo(st, LG, S3, f.deps);
  assert.equal(r.changed, true);
  assert.deepEqual(f.calls.map((c) => [c.method, c.path.replace("/channels/500/messages", "")]), [["PATCH", "/m2"], ["DELETE", "/m3"], ["DELETE", "/m4"], ["POST", ""], ["POST", ""], ["POST", ""]]);
  assert.equal(st.infoMessageIds!.length, 4);
  assert.equal(st.infoMessageIds![0], "m1", "the first post stays");
  assert.ok(!st.infoMessageIds!.slice(1).some((id) => ["m2", "m3", "m4"].includes(id)), "the rest are new messages");
});

test("a picture that can't be drawn is posted as text, and an edit clears the old picture", async () => {
  const st = fresh();
  const f = fakeDeps({ noPicture: true });
  await syncStoreInfo(st, LG, S3, f.deps);
  assert.ok(f.calls.every((c) => !c.files));
  assert.match(String(f.calls[1].body!.content), /OTA rules/);
  // its picture isn't done: it waits out the hour, then goes up again as an edit (clearing nothing it doesn't have)
  assert.ok(st.infoRetryAt);
  const g = fakeDeps({ noPicture: true });
  const later = new Date(S3.getTime() + 61 * 60_000);
  await syncStoreInfo(st, LG, later, g.deps);
  assert.deepEqual(g.calls.map((c) => c.method), ["PATCH", "PATCH", "PATCH"], "the three pictures are tried again, by their message ids");
  assert.deepEqual(g.calls[0].body!.attachments, []);
});

test("a picture that can't be drawn or uploaded: text goes up but the part is not marked done; it is retried after the hour and then settles", async () => {
  const st = fresh();
  const f = fakeDeps({ noPicture: true });
  const r = await syncStoreInfo(st, LG, S3, f.deps);
  assert.match(r.notes.join(" "), /as text/);
  assert.deepEqual(st.infoMessageIds, ["m1", "m2", "m3", "m4"], "all four are up (three as text)");
  assert.deepEqual(st.infoHashes!.slice(0, 3), ["", "", ""], "not saved as done");
  assert.notEqual(st.infoHashes![3], "", "the text rules are done");
  assert.ok(st.infoRetryAt, "an hour's wait");
  assert.equal(infoDue(st, LG, new Date(S3.getTime() + 30 * 60_000), "https://site.test"), false, "no waking the cron meanwhile");
  const later = new Date(S3.getTime() + 61 * 60_000);
  assert.equal(infoDue(st, LG, later, "https://site.test"), true);
  const g = fakeDeps(); // the picture works now
  await syncStoreInfo(st, LG, later, g.deps);
  assert.deepEqual(g.calls.map((c) => c.method), ["PATCH", "PATCH", "PATCH"]);
  assert.ok(g.calls.every((c) => c.files?.length === 1));
  assert.equal(st.infoRetryAt, undefined);
  assert.equal(infoDue(st, LG, later, "https://site.test"), false);
  // an upload Discord refused (the text version went out instead) counts the same way
  const u = fresh();
  const linked: InfoDeps = { ...fakeDeps().deps, send: async (m, p, b) => ({ ok: true, status: 200, data: m === "POST" ? { id: "x" + p.length + Math.random() } : {}, linked: Boolean((b as { content?: string })?.content?.startsWith("**Store catalog")) }) };
  await syncStoreInfo(u, LG, S3, linked);
  assert.equal(u.infoHashes![0], "");
  assert.ok(u.infoHashes![1]);
  assert.ok(u.infoRetryAt);
});

test("the message ids are saved right after each post, so a killed run can't leave posts nobody remembers", async () => {
  const st = fresh();
  const seen: string[][] = [];
  const f = fakeDeps();
  await syncStoreInfo(st, LG, S3, f.deps, { persist: async () => { seen.push([...(st.infoMessageIds || [])]); } });
  assert.deepEqual(seen, [["m1"], ["m1", "m2"], ["m1", "m2", "m3"], ["m1", "m2", "m3", "m4"]], "one save per post, each holding every id so far");
  // the run dies after the second post: what was saved is what a later run continues from, with no duplicates
  const dying = fresh();
  const saved: InfoState[] = [];
  const g = fakeDeps();
  const died = await syncStoreInfo(dying, LG, S3, g.deps, { persist: async () => { saved.push(JSON.parse(JSON.stringify(dying))); if (saved.length === 2) throw new Error("killed"); } });
  assert.match(died.notes.join(" "), /killed/, "the run stopped at the second save");
  assert.equal(g.calls.length, 2);
  const after = saved[1];
  assert.deepEqual(after.infoMessageIds, ["m1", "m2"]);
  const h = fakeDeps({ prefix: "n" });
  await syncStoreInfo(after, LG, new Date(S3.getTime() + 2 * 3_600_000), h.deps);
  assert.deepEqual(h.calls.map((c) => c.method), ["POST", "POST"], "only the two missing posts");
  assert.deepEqual(after.infoMessageIds, ["m1", "m2", "n1", "n2"]);
});

test("after the cron's deadline no new post is started; the rest is left for the next run", async () => {
  const f = fakeDeps();
  await syncStoreInfo(fresh(), LG, S3, f.deps, { deadline: Date.now() + 60_000 });
  assert.equal(f.calls.length, 4, "with time, everything goes up");
  // already out of time: nothing is sent, and there is no hour's wait (the next run goes on)
  const st2 = fresh();
  const g = fakeDeps();
  const late = await syncStoreInfo(st2, LG, S3, g.deps, { deadline: Date.now() - 1 });
  assert.equal(g.calls.length, 0);
  assert.match(late.notes.join(" "), /out of time/);
  assert.equal(st2.infoRetryAt, undefined);
  assert.equal(infoDue(st2, LG, S3, "https://site.test"), true);
  // the time runs out while the second picture is drawn: two posts are up, the others wait
  const st3 = fresh();
  const h = fakeDeps();
  const deadline = Date.now() + 300;
  let draws = 0;
  const slow: InfoDeps = { ...h.deps, draw: async (...a) => { if (++draws === 2) while (Date.now() <= deadline) await new Promise((r) => setTimeout(r, 20)); return h.deps.draw(...a); } };
  const r3 = await syncStoreInfo(st3, LG, S3, slow, { deadline });
  assert.deepEqual(h.calls.map((c) => c.method), ["POST", "POST"]);
  assert.deepEqual(st3.infoMessageIds, ["m1", "m2"]);
  assert.match(r3.notes.join(" "), /out of time, the rest next run/);
  assert.equal(st3.infoRetryAt, undefined);
  const next = fakeDeps({ prefix: "n" });
  await syncStoreInfo(st3, LG, S3, next.deps);
  assert.deepEqual(next.calls.map((c) => c.method), ["POST", "POST"], "the next run does the other two");
  assert.deepEqual(st3.infoMessageIds, ["m1", "m2", "n1", "n2"]);
});

test("the guide step runs and saves on its own (no store_purchases table needed), and an hour's wait is saved so the cron isn't woken", async () => {
  const st = fresh();
  let saves = 0;
  const f = fakeDeps();
  const notes = await syncGuideStep(st, LG, S3, async () => { saves++; }, undefined, f.deps);
  assert.equal(f.calls.length, 4);
  assert.ok(saves >= 4, "saved after each post");
  assert.match(notes.join(" "), /store guide: /);
  assert.equal(infoDue(st, LG, S3, "https://site.test"), false, "nothing left to wake the cron for");
  // the channel refuses: a note, the retry time saved, and the cron stays quiet for the hour
  const bad = fresh();
  let badSaved = 0;
  const refuse = fakeDeps({ fail: () => ({ ok: false, status: 403 }) });
  const n2 = await syncGuideStep(bad, LG, S3, async () => { badSaved++; }, undefined, refuse.deps);
  assert.match(n2.join(" "), /couldn't post the catalog post in #store-guide/);
  assert.ok(badSaved >= 1 && bad.infoRetryAt);
  assert.equal(infoDue(bad, LG, new Date(S3.getTime() + 15 * 60_000), "https://site.test"), false);
  // a save that fails is a note, not a throw
  const broken = await syncGuideStep(fresh(), LG, S3, async () => { throw new Error("db down"); }, undefined, fakeDeps().deps);
  assert.ok(Array.isArray(broken));
});

test("a failed post waits an hour before the next try, keeps what was posted, and never throws", async () => {
  const st = fresh();
  const f = fakeDeps({ fail: (c) => (c.method === "POST" && f.calls.filter((x) => x.method === "POST").length === 3 ? { ok: false, status: 403 } : undefined) });
  const r = await syncStoreInfo(st, LG, S3, f.deps);
  assert.match(r.notes.join(" "), /couldn't post the ratings post in #store-guide \(Discord said 403\)/);
  assert.deepEqual(st.infoMessageIds, ["m1", "m2"], "the two that went up are remembered");
  assert.ok(st.infoRetryAt);
  assert.equal(infoDue(st, LG, new Date(S3.getTime() + 30 * 60_000), "https://site.test"), false, "waiting");
  assert.equal(infoDue(st, LG, new Date(S3.getTime() + 61 * 60_000), "https://site.test"), true);
  // the next try goes on from the third post, without posting the first two again
  const g = fakeDeps();
  await syncStoreInfo(st, LG, new Date(S3.getTime() + 61 * 60_000), g.deps);
  assert.deepEqual(g.calls.map((c) => c.method), ["POST", "POST"]);
  assert.equal(st.infoRetryAt, undefined);
  assert.equal(st.infoMessageIds!.length, 4);
  // a thrown error is only a note
  const boom = await syncStoreInfo(fresh(), LG, S3, fakeDeps({ throwOn: "POST" }).deps);
  assert.match(boom.notes.join(" "), /store guide failed: network down/);
});

test("without #store-guide there is nothing to do", async () => {
  const st = fresh({ infoChannelId: undefined });
  assert.equal(infoDue(st, LG, S3), false);
  const f = fakeDeps();
  assert.deepEqual(await syncStoreInfo(st, LG, S3, f.deps), { notes: [], changed: false });
  assert.equal(f.calls.length, 0);
});

// ---------- the pictures ----------

test("each picture draws to a PNG 1000 px wide, as tall as its layout says", async () => {
  for (const part of ["catalog", "ota", "ratings"] as const) {
    const info = buildStoreInfo(3);
    const { height } = storeInfoLayout(part, info, LG.name);
    const png = Buffer.from(await (await renderStoreInfo(part, info, LG.name)).arrayBuffer());
    assert.equal(png.subarray(1, 4).toString("latin1"), "PNG");
    assert.equal(png.readUInt32BE(16), 1000);
    assert.equal(png.readUInt32BE(20), height);
    assert.ok(height < 2000, `${part} is ${height} px tall`);
  }
});
