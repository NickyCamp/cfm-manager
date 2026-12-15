// The Markets pictures (the odds charts in #market-feed and the charts in #how-it-works) are drawn when the post is
// made and attached to the message as files, like every command picture (see pictureAttachments.test.ts). A link to
// our chart route stays only as the fallback when a drawing fails. Discord is a fake `fetch` here: no network, no
// database. The league and the markets are made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { postOddsCharts, writeGuideEntry } from "../src/lib/discord/marketChannels";
import { chartVersion, drawOddsCharts, oddsChartFilenames, oddsChartImageUrl, type OddsChartContext } from "../src/lib/discord/oddsChartData";
import { guideChartFromParams, renderGuideChartLink } from "../src/lib/discord/guideImage";
import { guideEntries, guideSig, type GuideEntry } from "../src/lib/discord/marketGuide";
import { DEFAULT_ECONOMY, type Market } from "../src/lib/league/marketTypes";
import { DEFAULT_PRIZE_RULES } from "../src/lib/marketMode";
import { standingsLeague } from "./fixtures/standingsLeague";

(globalThis as { React?: unknown }).React = React;

const BASE = "https://example.test";
const d = standingsLeague(14);
const ctx: OddsChartContext = { leagueId: null, book: null, checkpoints: [{ c: 1, label: "Week 1" }, { c: 2, label: "Week 2" }, { c: 3, label: "Now" }], leagueName: "Test League" };

function market(key: string, cat: Market["cat"], title: string, teams: number[], over: Partial<Market> = {}): Market {
  return {
    key, cat, title, subtitle: "", kind: "exclusive", settled: false, status: "Open", rules: "",
    outcomes: teams.map((t, i) => ({ id: `t${t}`, label: `Team ${t}`, team: t, p: [0.4, 0.3, 0.2, 0.1][i % 4], prev: null, history: [0.25, 0.3, [0.4, 0.3, 0.2, 0.1][i % 4]], state: "open" as const })),
    ...over,
  };
}
/** The season-long markets of a league: Super Bowl, both conferences, both #1 seeds and the 8 divisions, plus a game market (no chart). */
function book(): Market[] {
  const out = [market("sb", "champion", "Super Bowl champion", [1, 2, 3, 4]), market("conf-afc", "conference", "AFC champion", [1, 2, 3]), market("conf-nfc", "conference", "NFC champion", [17, 18, 19]),
    market("seed1-afc", "playoffs", "AFC #1 seed", [1, 2]), market("seed1-nfc", "playoffs", "NFC #1 seed", [17, 18])];
  ["afc-east", "afc-north", "afc-south", "afc-west", "nfc-east", "nfc-north", "nfc-south", "nfc-west"].forEach((k, i) => out.push(market(`div-${k}`, "division", `${k} winner`, [1 + i * 4, 2 + i * 4, 3 + i * 4, 4 + i * 4])));
  out.push(market("game-9", "games", "Some game", [1, 2], { gameId: 9 }));
  return out;
}

type Call = { method: string; path: string; payload: { content?: string; embeds?: { image?: { url: string } }[]; attachments?: { id: number; filename: string }[] }; files: { name: string; type: string; size: number }[] };
/** Discord is a recorder; every other web address fails at once (logos fall back to the badge), local files read normally. */
function fakeDiscord(t: import("node:test").TestContext, answer: (call: Call, n: number) => { status: number; body?: object } = () => ({ status: 200, body: { id: "m1" } })) {
  process.env.DISCORD_BOT_TOKEN = "test-token";
  t.after(() => { delete process.env.DISCORD_BOT_TOKEN; });
  t.mock.method(console, "error", () => {});
  const calls: Call[] = [];
  const real = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const u = String(input instanceof Request ? input.url : input);
    if (u.startsWith("https://discord.com/api/v10")) {
      let payload: Call["payload"] = {}, files: Call["files"] = [];
      if (init?.body instanceof FormData) {
        payload = JSON.parse(String(init.body.get("payload_json")));
        files = [...init.body.entries()].filter(([k]) => k.startsWith("files[")).map(([, v]) => ({ name: (v as File).name, type: (v as File).type, size: (v as File).size }));
      } else if (typeof init?.body === "string") payload = JSON.parse(init.body);
      const call = { method: String(init?.method), path: u.slice("https://discord.com/api/v10".length), payload, files };
      calls.push(call);
      const a = answer(call, calls.length);
      return new Response(JSON.stringify(a.body ?? {}), { status: a.status });
    }
    if (/^https?:/i.test(u)) throw new Error("offline in tests");
    return real(input, init);
  });
  return calls;
}
const imagesOf = (c: Call) => (c.payload.embeds ?? []).map((e) => e.image?.url ?? "");

// ---------------------------------------------------------------- the odds charts

test("odds charts: every chart is drawn and attached, up to 10 to a message, each embed pointing at its own file", async (t) => {
  const calls = fakeDiscord(t);
  const markets = book();
  const n = await postOddsCharts("ncl", d, markets, "feed", "2028:1:14", ctx);
  assert.equal(n, 13, "5 title races + 8 divisions");
  assert.equal(calls.length, 2, "two messages");
  assert.deepEqual(calls.map((c) => [c.method, c.path]), [["POST", "/channels/feed/messages"], ["POST", "/channels/feed/messages"]]);
  assert.deepEqual(calls.map((c) => c.files.length), [5, 8]);
  for (const c of calls) {
    assert.deepEqual(c.payload.attachments, c.files.map((f, id) => ({ id, filename: f.name })), "each file has its attachment id and name");
    assert.equal(new Set(c.files.map((f) => f.name)).size, c.files.length, "distinct file names");
    assert.deepEqual(imagesOf(c), c.files.map((f) => `attachment://${f.name}`), "embed k shows file k, no link anywhere");
    for (const f of c.files) { assert.equal(f.type, "image/png"); assert.ok(f.size > 1000, `${f.name} is a picture`); }
  }
  assert.equal(calls[0].files[0].name, "odds-sb.png");
  assert.ok(!JSON.stringify(calls).includes("/api/leagues/"), "no chart route link");
});

test("odds charts: a chart that can't be drawn keeps its link (per embed), the others stay attached", async (t) => {
  const calls = fakeDiscord(t);
  const markets = book();
  // a market whose outcomes have no history: its chart throws while drawing (its text for the embed is fine)
  markets[1] = market("conf-afc", "conference", "AFC champion", [1, 2, 3]);
  for (const o of markets[1].outcomes) (o as { history?: unknown }).history = undefined;
  await postOddsCharts("ncl", d, markets, "feed", "2028:1:14", ctx);
  const first = calls[0];
  assert.equal(first.files.length, 4);
  const imgs = imagesOf(first);
  assert.ok(imgs[1].endsWith(oddsChartImageUrl("", "ncl", markets[1], "2028:1:14")), "the link to the chart route, with this chart's version");
  assert.match(imgs[1], /\/api\/leagues\/ncl\/markets\/chart\/conf-afc\?w=2028%3A1%3A14&v=/);
  assert.deepEqual(imgs.filter((u) => u.startsWith("attachment://")), first.files.map((f) => `attachment://${f.name}`));
  assert.equal(imgs.length, 5);
  assert.equal(first.payload.attachments!.length, 4);
});

test("odds charts: out of time means links for the charts not started, and no drawing at all after the deadline", async (t) => {
  fakeDiscord(t);
  const markets = book().slice(0, 5);
  const none = await drawOddsCharts(d, markets, ctx, { deadline: Date.now() - 1 });
  assert.deepEqual(none, markets.map(() => undefined));
  const some = await drawOddsCharts(d, markets, ctx, { deadline: Date.now() + 60_000, limit: 2 });
  assert.ok(some.every((f) => f && f.contentType === "image/png"));
  assert.deepEqual(some.map((f) => f!.filename), oddsChartFilenames(markets));
});

test("odds charts: a refused upload is posted again with the links, so the charts still appear", async (t) => {
  const calls = fakeDiscord(t, (_c, n) => (n === 1 ? { status: 413, body: { message: "too large" } } : { status: 200, body: { id: "m" } }));
  const n = await postOddsCharts("ncl", d, book().slice(0, 3), "feed", "2028:1:14", ctx);
  assert.equal(n, 3);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].files.length, 3);
  assert.equal(calls[1].files.length, 0);
  assert.ok(imagesOf(calls[1]).every((u) => u.startsWith("https://") && u.includes("/markets/chart/")));
});

test("odds charts: the link's version changes only when the chart would look different", () => {
  const m = book()[0];
  const same = { ...m, status: "Open until Week 18", outcomes: m.outcomes.map((o) => ({ ...o, p: o.p + 0.001 })) };
  assert.equal(chartVersion(m), chartVersion(same), "a price moving less than a point is the same chart");
  const moved = { ...m, outcomes: m.outcomes.map((o, i) => (i === 0 ? { ...o, p: o.p + 0.02 } : o)) };
  assert.notEqual(chartVersion(m), chartVersion(moved));
  assert.notEqual(chartVersion(m), chartVersion({ ...m, settled: true }));
});

// ---------------------------------------------------------------- the #how-it-works charts

const guideOf = (mode: "tickets" | "prize" | "play", cut = DEFAULT_ECONOMY.cut) =>
  guideEntries({ slug: "ncl", appUrl: BASE, tickets: mode === "tickets", mode, caps: { perBet: null, perUserWeek: null }, eco: { ...DEFAULT_ECONOMY, cut }, prizeRules: DEFAULT_PRIZE_RULES });

test("guide: the entries with a chart are marked, and their signature covers the chart's inputs", () => {
  for (const mode of ["tickets", "prize", "play"] as const) {
    const charted = guideOf(mode).filter((e) => e.chart);
    assert.ok(charted.length >= 2, `${mode} guide has charts`);
    for (const e of charted) {
      assert.match(e.chart!.filename, /^guide-(flow|payout|ladder)\.png$/);
      assert.match(e.embed.image!.url, /^https:\/\/example\.test\/api\/discord\/guide-chart\?k=/, "the embed keeps the fallback link");
    }
    assert.equal(new Set(charted.map((e) => e.chart!.filename)).size, charted.length);
  }
  const a = guideOf("tickets"), b = guideOf("tickets", 0.1);
  const sigs = (es: GuideEntry[]) => Object.fromEntries(es.map((e) => [e.key, guideSig(e)]));
  assert.notEqual(sigs(a).prices, sigs(b).prices, "a new house cut redraws the payout chart");
  assert.equal(sigs(a).cancel, sigs(b).cancel, "a message the cut doesn't touch keeps its signature");
  assert.deepEqual(sigs(a), sigs(guideOf("tickets")), "same inputs, same signatures");
});

test("guide: a chart link draws the same chart the route draws, from the same parsing", async () => {
  for (const e of guideOf("prize").filter((x) => x.chart)) {
    const spec = guideChartFromParams(new URL(e.embed.image!.url).searchParams);
    assert.ok(spec, "parsed");
    const png = Buffer.from(await (await renderGuideChartLink(e.embed.image!.url)).arrayBuffer());
    assert.equal(png.subarray(1, 4).toString("latin1"), "PNG");
  }
  assert.equal(guideChartFromParams(new URLSearchParams("k=nope")), null);
  await assert.rejects(renderGuideChartLink(`${BASE}/api/discord/guide-chart?k=nope`));
});

test("guide: posting attaches the chart; an unchanged message is left alone; a changed one is edited with its file again", async (t) => {
  const calls = fakeDiscord(t, (c) => ({ status: 200, body: { id: c.method === "POST" ? "msg-1" : "x" } }));
  const guide: Record<string, { messageId: string; sig: string }> = {};
  const entry = guideOf("tickets").find((e) => e.key === "prices")!;
  assert.ok(await writeGuideEntry("chan", guide, entry));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "POST");
  assert.deepEqual(calls[0].files.map((f) => f.name), ["guide-payout.png"]);
  assert.deepEqual(calls[0].payload.attachments, [{ id: 0, filename: "guide-payout.png" }]);
  assert.deepEqual(imagesOf(calls[0]), ["attachment://guide-payout.png"]);
  assert.equal(guide.prices.messageId, "msg-1");
  assert.equal(guide.prices.sig, guideSig(entry));
  // nothing changed: no Discord call at all (the "edit only when changed" check)
  assert.equal(await writeGuideEntry("chan", guide, entry), false);
  assert.equal(calls.length, 1);
  // the house cut changed: the chart changes, so the edit goes up with a fresh file
  const changed = guideOf("tickets", 0.1).find((e) => e.key === "prices")!;
  assert.ok(await writeGuideEntry("chan", guide, changed));
  assert.equal(calls.length, 2);
  assert.equal(calls[1].method, "PATCH");
  assert.equal(calls[1].path, "/channels/chan/messages/msg-1");
  assert.deepEqual(calls[1].files.map((f) => f.name), ["guide-payout.png"]);
  assert.deepEqual(imagesOf(calls[1]), ["attachment://guide-payout.png"]);
  assert.equal(guide.prices.sig, guideSig(changed));
  // a message with no chart is a plain JSON edit, as before
  const cancel = guideOf("tickets").find((e) => e.key === "cancel")!;
  await writeGuideEntry("chan", guide, cancel);
  assert.equal(calls[2].files.length, 0);
  assert.equal(calls[2].payload.attachments, undefined);
});

test("guide: if the chart can't be drawn the embed keeps the link, the old file is cleared, and the next sync tries again", async (t) => {
  const calls = fakeDiscord(t);
  const good = guideOf("tickets").find((e) => e.key === "intro")!;
  const guide: Record<string, { messageId: string; sig: string }> = { intro: { messageId: "msg-9", sig: "old" } };
  // a chart link the drawing can't read
  const broken: GuideEntry = { ...good, embed: { ...good.embed, image: { url: `${BASE}/api/discord/guide-chart?k=nope` } } };
  assert.ok(await writeGuideEntry("chan", guide, broken));
  assert.equal(calls[0].method, "PATCH");
  assert.equal(calls[0].files.length, 0);
  assert.deepEqual(calls[0].payload.attachments, [], "an edit with no file clears the old attachment");
  assert.match(imagesOf(calls[0])[0], /^https:\/\/example\.test\/api\/discord\/guide-chart/);
  assert.ok(guide.intro.sig.endsWith("~link"));
  assert.ok(await writeGuideEntry("chan", guide, broken), "the saved signature marks the fallback, so it is written again");
  // the chart is drawable again: the file goes back up and the marker is gone
  assert.ok(await writeGuideEntry("chan", guide, good));
  assert.deepEqual(calls.at(-1)!.files.map((f) => f.name), ["guide-flow.png"]);
  assert.equal(guide.intro.sig, guideSig(good));
});

// ---------------------------------------------------------------- a refused or failed upload falls back to the links

/** Discord's answer when the bot's role can't attach files: 403, code 50013 (Missing Permissions). */
const NO_ATTACH = { status: 403, body: { code: 50013, message: "Missing Permissions" } };
const OK = { status: 200, body: { id: "m1" } };

test("odds charts: 403 Missing Permissions on the upload reposts every message with the links and no files", async (t) => {
  const calls = fakeDiscord(t, (c) => (c.files.length ? NO_ATTACH : OK));
  const n = await postOddsCharts("ncl", d, book(), "feed", "2028:1:14", ctx);
  assert.equal(n, 13, "both groups posted");
  assert.deepEqual(calls.map((c) => c.files.length), [5, 0, 8, 0], "each message tried with files, then sent as links");
  for (const c of [calls[1], calls[3]]) {
    assert.equal(c.payload.attachments, undefined);
    assert.ok(imagesOf(c).length > 0 && imagesOf(c).every((u) => /^https:\/\/.+\/markets\/chart\//.test(u)), "every embed has the chart link");
  }
});

test("odds charts: an upload that throws (timeout, network) is reposted with links, the run goes on, and even a post that keeps failing doesn't throw", async (t) => {
  const calls = fakeDiscord(t, (c) => { if (c.files.length) throw new Error("The operation was aborted due to timeout"); return OK; });
  assert.equal(await postOddsCharts("ncl", d, book(), "feed", "w", ctx), 13);
  assert.deepEqual(calls.map((c) => c.files.length), [5, 0, 8, 0]);
  // nothing works at all: counted as not posted, no exception
  const calls2 = fakeDiscord(t, () => { throw new Error("network down"); });
  assert.equal(await postOddsCharts("ncl", d, book().slice(0, 3), "feed", "w", ctx), 0);
  assert.equal(calls2.length, 2, "tried with files, then with links");
});

test("odds charts: a channel that is gone (404) is not retried with links", async (t) => {
  const calls = fakeDiscord(t, () => ({ status: 404, body: { code: 10003, message: "Unknown Channel" } }));
  assert.equal(await postOddsCharts("ncl", d, book().slice(0, 3), "feed", "w", ctx), 0);
  assert.equal(calls.length, 1, "one try (3 charts are one message), no retry with links");
});

test("guide: 403 on the upload posts the link with no file and saves the ~link signature; the next sync tries the picture again", async (t) => {
  let refuse = true;
  const calls = fakeDiscord(t, (c) => (refuse && c.files.length ? NO_ATTACH : { status: 200, body: { id: "msg-1" } }));
  const entry = guideOf("tickets").find((e) => e.key === "prices")!;
  const guide: Record<string, { messageId: string; sig: string }> = {};
  assert.ok(await writeGuideEntry("chan", guide, entry));
  assert.deepEqual(calls.map((c) => [c.method, c.files.length]), [["POST", 1], ["POST", 0]], "tried with the file, then the link");
  assert.match(imagesOf(calls[1])[0], /^https:\/\/example\.test\/api\/discord\/guide-chart\?k=payout/);
  assert.equal(guide.prices.messageId, "msg-1");
  assert.equal(guide.prices.sig, `${guideSig(entry)}~link`);
  // the next sync edits that message: the role may have been fixed meanwhile, and then the file goes up and the marker goes
  refuse = false;
  assert.ok(await writeGuideEntry("chan", guide, entry));
  assert.equal(calls.at(-1)!.method, "PATCH");
  assert.deepEqual(calls.at(-1)!.files.map((f) => f.name), ["guide-payout.png"]);
  assert.equal(guide.prices.sig, guideSig(entry));
  // still refused on an edit: the edit goes out with the link and clears the old attachment
  refuse = true;
  const changed = guideOf("tickets", 0.1).find((e) => e.key === "prices")!;
  calls.length = 0;
  assert.ok(await writeGuideEntry("chan", guide, changed));
  assert.deepEqual(calls.map((c) => [c.method, c.files.length]), [["PATCH", 1], ["PATCH", 0]]);
  assert.deepEqual(calls[1].payload.attachments, []);
  assert.equal(guide.prices.sig, `${guideSig(changed)}~link`);
});

test("guide: an upload that throws is sent again with the link, and a call that fails outright leaves the entry for the next sync without throwing", async (t) => {
  let down = false;
  const calls = fakeDiscord(t, (c) => { if (down || c.files.length) throw new Error("timeout"); return { status: 200, body: { id: "msg-2" } }; });
  const entry = guideOf("prize").find((e) => e.key === "intro")!;
  const guide: Record<string, { messageId: string; sig: string }> = {};
  assert.ok(await writeGuideEntry("chan", guide, entry));
  assert.deepEqual(calls.map((c) => c.files.length), [1, 0]);
  assert.equal(guide.intro.sig, `${guideSig(entry)}~link`);
  down = true;
  const other = guideOf("prize").find((e) => e.key === "prices")!;
  assert.equal(await writeGuideEntry("chan", guide, other), false, "nothing saved, nothing thrown");
  assert.equal(guide.prices, undefined);
});

test("guide: an entry with no chart is a plain edit; a message that is gone gets a new post; a refused edit is not turned into a duplicate", async (t) => {
  let status = 200;
  const calls = fakeDiscord(t, (c) => (c.method === "PATCH" && status !== 200 ? { status, body: {} } : { status: 200, body: { id: "new-1" } }));
  const cancel = guideOf("tickets").find((e) => e.key === "cancel")!;
  assert.equal(cancel.chart, undefined);
  const guide: Record<string, { messageId: string; sig: string }> = { cancel: { messageId: "old-1", sig: "stale" } };
  assert.ok(await writeGuideEntry("chan", guide, cancel));
  assert.deepEqual(calls.map((c) => [c.method, c.path, c.files.length]), [["PATCH", "/channels/chan/messages/old-1", 0]]);
  assert.equal(calls[0].payload.attachments, undefined, "a plain edit: no attachments key, no files");
  assert.equal(guide.cancel.sig, guideSig(cancel), "no ~link marker without a chart");
  // the message was deleted by hand: posted again
  guide.cancel.sig = "stale"; status = 404; calls.length = 0;
  assert.ok(await writeGuideEntry("chan", guide, cancel));
  assert.deepEqual(calls.map((c) => c.method), ["PATCH", "POST"]);
  assert.equal(guide.cancel.messageId, "new-1");
  // Discord busy (500): leave it, no second copy
  guide.cancel.sig = "stale"; status = 500; calls.length = 0;
  assert.equal(await writeGuideEntry("chan", guide, cancel), false);
  assert.deepEqual(calls.map((c) => c.method), ["PATCH"]);
});

// ---------------------------------------------------------------- the box score post

test("box score post: 403 on the upload posts the same box score with the signed link, and the channel still closes on its clock", async (t) => {
  const before = process.env.EA_TOKEN_KEY;
  process.env.EA_TOKEN_KEY = "test-key-for-links";
  t.after(() => { if (before === undefined) delete process.env.EA_TOKEN_KEY; else process.env.EA_TOKEN_KEY = before; });
  const calls = fakeDiscord(t, (c) => (c.files.length ? NO_ATTACH : OK));
  const { postBoxScore } = await import("../src/lib/discord/gameFinals");
  const g = d.games.find((x) => x.final && x.stage === 1)!;
  const gc = { channelId: "game-chan", messageId: null } as Parameters<typeof postBoxScore>[3];
  const err = await postBoxScore("ncl", d, g, gc, { leagueName: "Test League", riv: null });
  assert.equal(err, null);
  const posts = calls.filter((c) => c.method === "POST");
  assert.deepEqual(posts.map((c) => c.files.length), [1, 0]);
  assert.match(imagesOf(posts[1])[0], /^https:\/\/.+\/api\/discord\/matchup\?l=ncl&g=\d+/);
  assert.ok(gc.finalPostedAt, "recorded as posted");
  // an upload that throws does the same
  const calls2 = fakeDiscord(t, (c) => { if (c.files.length) throw new Error("timeout"); return OK; });
  const gc2 = { channelId: "game-chan", messageId: null } as typeof gc;
  assert.equal(await postBoxScore("ncl", d, g, gc2, { leagueName: "Test League", riv: null }), null);
  assert.deepEqual(calls2.filter((c) => c.method === "POST").map((c) => c.files.length), [1, 0]);
  assert.ok(gc2.finalPostedAt);
});
