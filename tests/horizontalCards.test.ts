// Horizontal cards (a per-card 7:5 shape, front and back): the saved setting, the art crop, the border turn, the site's
// markup and CSS, the Discord pictures and their tall fallback, and who may change it. Made-up names and art only.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { inflateSync } from "node:zlib";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import {
  DEFAULT_LAYOUT, STOCK_FRAMES, artSize, backRoom, cardSize, frameTurned, hudScale, isDefaultLayout, layoutClasses, layoutDiff, layoutStyle, normalizeLayout,
  type CardLayout,
} from "../src/lib/league/cardLayout";
import { CardBackInner, CardFrontInner, StaticCard, backScale, type PlayerCardProps } from "../src/components/league/CardFront";
import { CardStack } from "../src/components/league/CardStack";
import { ArtFrame, renderCrop } from "../src/components/league/CardArtEditor";
import { fitBorder } from "../src/components/league/CardBuilder";
import { cardBackNode, cardFonts, cardNode, og, orUpright, renderCard, xfGems } from "../src/lib/discord/cardImage";
import { packPicture, sources } from "../src/lib/discord/pictures";
import { PUT as saveLayout } from "../src/app/api/leagues/[slug]/card-art/[playerId]/layout/route";
import { POST as addFrame } from "../src/app/api/leagues/[slug]/card-art/[playerId]/frame/route";
import { standInSupabaseUser } from "../src/lib/supabase/server";
import { RATING_KEYS } from "../src/lib/league/ratings";
import { getLeagueData } from "../src/lib/league/load";
import type { LeagueData, Player } from "../src/lib/league/types";
import { discordWorld, type Row } from "./fixtures/discordWorld";
import { standingsLeague } from "./fixtures/standingsLeague";

// The components and picture files have no JSX pragma: tsx compiles them with the classic runtime, which needs React in scope.
(globalThis as { React?: unknown }).React = React;
afterEach(() => standInSupabaseUser(null));

const wide = (over: Partial<CardLayout> = {}): CardLayout => ({ ...DEFAULT_LAYOUT, horizontal: true, ...over });
const ART = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const stat = (abbr: string) => ({ abbr, label: abbr, value: 91, core: true });
const card = (over: Partial<PlayerCardProps> = {}): PlayerCardProps => ({
  first: "Made", last: "Up", pos: "WR", jersey: 81, ovr: 94, dev: 3, rookie: false, teamAbbr: "SEA", primary: "#002244", secondary: "#69be28",
  setLabel: "2027 TEST", exp: "5th yr", age: 26, height: "6'2\"", weight: 212, college: "State", draft: "R1 #12, 2023",
  abilities: [{ title: "Double Me", tier: "X-Factor" }, { title: "Deep Out Elite", tier: "Gold" }],
  stats: ["SPD", "ACC", "STR", "CTH", "CIT", "SPC", "SRR", "MRR", "DRR", "RLS"].map(stat),
  season: { year: 2027, items: [{ label: "GP", value: "14" }] }, deal: { capHit: 2e6, yearsLeft: 2, length: 4, total: 9e6 },
  ...over,
});
const css = readFileSync("src/app/globals.css", "utf8");
const html = (el: React.ReactElement) => renderToStaticMarkup(el);

// ---------- the saved setting ----------

test("a saved layout without a shape reads as tall, and only a horizontal card stores one", () => {
  const old = normalizeLayout({ ovr: false, stockFrame: "gold-metal", frameInset: 4.7 });
  assert.equal(old.horizontal, false);
  assert.equal(old.frameWide, false);
  assert.equal(DEFAULT_LAYOUT.horizontal, false);
  for (const bad of ["yes", 1, null, {}]) assert.equal(normalizeLayout({ horizontal: bad, frameWide: bad }).horizontal, false);
  assert.equal(isDefaultLayout(normalizeLayout({})), true);
  assert.deepEqual(layoutDiff(old), { ovr: false, stockFrame: "gold-metal", frameInset: 4.7 });
  assert.deepEqual(layoutDiff(normalizeLayout({ horizontal: true })), { horizontal: true });
  assert.equal(normalizeLayout(layoutDiff(wide())).horizontal, true);
});

test("the wide-border flag is only kept while the card has an uploaded border", () => {
  assert.deepEqual(layoutDiff(normalizeLayout({ frameWide: true })), {});
  assert.deepEqual(layoutDiff(normalizeLayout({ frameWide: true, customFrame: true })), { frameWide: true, customFrame: true });
});

// ---------- the art crop and the uploaded border ----------

test("the crop frame and the saved picture follow the card's shape", () => {
  assert.deepEqual(artSize(false), { width: 750, height: 1050 });
  assert.deepEqual(artSize(true), { width: 1050, height: 750 });
  const frame = (horizontal: boolean) => html(React.createElement(ArtFrame, { horizontal, hasImage: true }));
  assert.match(frame(true), /class="art-editor-frame wide"><canvas width="1050" height="750"/);
  assert.match(frame(false), /class="art-editor-frame"><canvas width="750" height="1050"/);
  assert.match(css, /\.art-editor-frame\.wide \{ aspect-ratio: 7 \/ 5; \}/);

  const crop = (horizontal: boolean) => {
    const drawn: number[][] = [];
    const c = { width: 300, height: 150, getContext: () => ({ fillRect() {}, drawImage: (_i: unknown, ...n: number[]) => drawn.push(n) }) };
    renderCrop(c as unknown as HTMLCanvasElement, { naturalWidth: 750, naturalHeight: 1050 } as HTMLImageElement, { x: 50, y: 50, zoom: 100 }, horizontal);
    return { size: [c.width, c.height], draw: drawn[0].map(Math.round) };
  };
  assert.deepEqual(crop(false), { size: [750, 1050], draw: [0, 0, 750, 1050] });
  // a tall picture on a horizontal card: full width, its middle showing
  assert.deepEqual(crop(true), { size: [1050, 750], draw: [0, -360, 1050, 1470] });
});

test("an uploaded border of the other shape is turned, never stretched", () => {
  const run = (iw: number, ih: number, w: number, h: number) => {
    const ops: unknown[][] = [];
    const ctx = { translate: (...n: number[]) => ops.push(["translate", ...n]), rotate: () => ops.push(["rotate"]), drawImage: (_i: unknown, ...n: number[]) => ops.push(["draw", ...n]) };
    fitBorder(ctx as unknown as CanvasRenderingContext2D, { naturalWidth: iw, naturalHeight: ih } as HTMLImageElement, w, h);
    return ops;
  };
  assert.deepEqual(run(750, 1050, 750, 1050), [["draw", 0, 0, 750, 1050]]);
  assert.deepEqual(run(1200, 800, 1050, 750), [["draw", 0, 0, 1050, 750]]);
  assert.deepEqual(run(750, 1050, 1050, 750), [["translate", 1050, 0], ["rotate"], ["draw", 0, 0, 750, 1050]]);
});

// ---------- the site ----------

test("border art is turned when its shape differs from the card's, and the inset is a share of the short side", () => {
  assert.equal(frameTurned(DEFAULT_LAYOUT), false);
  assert.equal(frameTurned(wide()), true); // built-in borders are tall pictures
  assert.equal(frameTurned(wide({ stockFrame: "gold-metal" })), true);
  assert.equal(frameTurned(wide({ customFrame: true, frameWide: true }), "x"), false);
  assert.equal(frameTurned(wide({ customFrame: true, frameWide: false }), "x"), true);
  assert.equal(frameTurned({ ...DEFAULT_LAYOUT, customFrame: true, frameWide: true }, "x"), true);
  // an upload the viewer can't see falls back to the built-in (tall) border
  assert.equal(frameTurned(wide({ customFrame: true, frameWide: true })), true);
  assert.equal(layoutClasses(wide()), "wide frame-turn");
  assert.equal(layoutClasses(DEFAULT_LAYOUT), "");
  assert.equal(layoutStyle(wide({ stockFrame: "gold-metal", frameInset: 7 }))["--frame-inset"], "5cqw");
  assert.equal(layoutStyle({ ...DEFAULT_LAYOUT, stockFrame: "gold-metal", frameInset: 7 })["--frame-inset"], "7cqw");
  assert.match(css, /\.pcard\.frame-turn \.pcard-face::after \{[^}]*rotate\(90deg\)/);
  assert.match(css, /\.pcard\.wide\.frame-turn \.pcard-face::after \{ width: 71\.4286%; height: 140%;/);
});

test("a horizontal card is 7:5, its column and name sit in short-side boxes, and a tall card's markup is unchanged", () => {
  const front = (layout?: CardLayout) => html(React.createElement(CardFrontInner, { ...card({ art: ART }), layout }));
  assert.match(front(wide()), /class="pcard-hud right"><div class="pcard-side"/);
  assert.match(front(wide()), /class="pcard-hud left"><div class="pcard-name/);
  assert.doesNotMatch(front(DEFAULT_LAYOUT), /pcard-hud/);
  assert.equal(front(DEFAULT_LAYOUT), front(undefined));
  assert.match(html(React.createElement(StaticCard, card({ layout: wide() }))), /class="pcard static t-xf wide frame-turn/);
  assert.match(css, /\.pcard\.wide \{ aspect-ratio: 7 \/ 5; \}/);
  // uploaded art is centre-cropped (object-fit: cover, no position override); a headshot stand-in is shown whole
  assert.match(css, /\.pcard-art img \{[^}]*object-fit: cover; \}/);
  assert.match(css, /\.pcard\.wide \.pcard-art\.cutout img \{ object-fit: contain; \}/);
});

test("the binder and showcase stack give a horizontal card a wide slot among tall ones", () => {
  const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} };
  const stack = (...cards: PlayerCardProps[]) => html(React.createElement(AppRouterContext.Provider, { value: router },
    React.createElement(CardStack, { label: "top", items: cards.map((c) => ({ href: "/x", card: c })) })));
  const mixed = stack(card({ layout: wide() }), card());
  assert.match(mixed, /class="cstack-card wide"/);
  assert.match(mixed, /class="cstack-card"/);
  assert.doesNotMatch(mixed, /all-wide/);
  assert.match(stack(card({ layout: wide() })), /class="cstack-cards all-wide"/);
  assert.match(css, /\.cstack-card\.wide \{[^}]*justify-content: center; \}/);
  assert.match(css, /\.sleeve \.pcard\.wide \{ margin-block: auto; \}/);
});

test("the back keeps its order with wider rows and shrinks to fit", () => {
  const p = card();
  assert.equal(backScale(p), 0.94);
  assert.equal(backScale(p, true), 0.9);
  const many = Array.from({ length: 4 }, (_, i) => ({ title: `Route Technician ${i}`, tier: "Gold" }));
  assert.equal(backScale(card({ abilities: many }), true), 0.85);
  // a deep border leaves less room; no frame, or a shallow border, doesn't
  assert.ok(backScale(card({ layout: wide({ stockFrame: "golden-amber", frameInset: 10 }) }), true) < 0.81);
  assert.equal(backScale(card({ layout: wide({ stockFrame: "golden-amber", frameInset: 10, frame: false }) }), true), 0.9);
  // every stock border is deeper than the built-in one: header and body shrink by the height it takes
  assert.equal(backRoom(wide({ stockFrame: "gold-metal", frameInset: 4.7 })), 0.972);
  assert.equal(backScale(card({ layout: wide({ stockFrame: "gold-metal", frameInset: 4.7 }) }), true), 0.875);
  assert.equal(backRoom(wide({ customFrame: true, frameInset: 2 })), 1);
  assert.equal(backRoom(wide()), 1);
  const head = (layout: CardLayout) => html(React.createElement(CardBackInner, { ...p, layout }));
  assert.match(head(wide({ stockFrame: "golden-amber", frameInset: 9.6 })), /class="kb-head" style="--hk:0\.867"/);
  assert.doesNotMatch(head(DEFAULT_LAYOUT), /--hk/);
  for (const rule of [".kb-name .last", ".kb-sub .team", ".kb-ovr b"]) assert.match(css, new RegExp(`\\.pcard\\.wide \\${rule} \\{[^}]*var\\(--hk, 1\\)`));
  assert.equal(hudScale(DEFAULT_LAYOUT), 0.78);
  assert.equal(hudScale(wide()), 0.73);
  assert.ok(hudScale(wide({ stockFrame: "golden-amber", frameInset: 10 })) < 0.65);

  const k = (layout?: CardLayout) => Number(/class="kb-body" style="--k:([\d.]+)"/.exec(html(React.createElement(CardBackInner, { ...p, layout })))![1]);
  assert.equal(k(), 0.94);
  assert.ok(Math.abs(k(wide()) - 0.9 * 5 / 7) < 0.001);
  const order = (s: string) => [...s.matchAll(/class="(kb-head|kgrid|kb-label|kabil|kbio)"/g)].map((m) => m[1]);
  assert.deepEqual(order(html(React.createElement(CardBackInner, { ...p, layout: wide() }))), order(html(React.createElement(CardBackInner, p))));
  assert.match(css, /\.pcard\.wide \.kb-body \.kgrid \{ grid-template-columns: repeat\(7,/);
});

// ---------- Discord ----------

type El = React.ReactElement<{ children?: React.ReactNode; src?: string; style?: React.CSSProperties }>;
const walk = (n: React.ReactNode): El[] => (Array.isArray(n) ? n.flatMap(walk) : React.isValidElement(n) ? [n as El, ...walk((n as El).props.children)] : []);
const styleOf = (n: El) => n.props.style ?? {};

test("Discord draws the wide front: art centre-cropped, a headshot whole, the tall border turned", async () => {
  await xfGems();
  const p = card({ layout: wide() });
  const root = cardNode(p, ART, false, 1050) as El;
  assert.deepEqual([styleOf(root).width, styleOf(root).height], [1050, 750]);
  const art = (cutout: boolean, layout?: CardLayout) => styleOf(walk(cardNode(card({ layout }), ART, cutout, 1050)).find((e) => e.props.src === ART)!);
  assert.equal(art(false, wide()).objectFit, "cover");
  assert.equal(art(false, wide()).objectPosition, undefined);
  assert.equal(art(true, wide()).objectFit, "contain");
  assert.equal(art(true, DEFAULT_LAYOUT).objectFit, "cover");
  const border = (q: PlayerCardProps) => walk(cardNode(q, ART, false, 1050)).filter((e) => e.type === "img" && String(styleOf(e).transform ?? "") === "rotate(90deg)");
  assert.equal(border(p).length, 1);
  assert.deepEqual([styleOf(border(p)[0]).width, styleOf(border(p)[0]).height], [750, 1050]);
  assert.equal(border(card({ layout: wide({ customFrame: true, frameWide: true }), frameArt: ART })).length, 0);
  assert.equal(border(card()).length, 0);
});

test("Discord's wide back has seven ratings to a row", () => {
  const rows = (layout?: CardLayout) => walk(cardBackNode(card({ layout }))).filter((e) => React.Children.count(e.props.children) === 7);
  assert.equal(rows(wide()).length, 2);
  assert.equal(rows().length, 0);
});

const pngSize = async (r: Response) => { const b = Buffer.from(await r.arrayBuffer()); return [b.readUInt32BE(16), b.readUInt32BE(20)]; };

test("Discord picture sizes: front, front and back (stacked when horizontal)", async () => {
  assert.deepEqual(cardSize(300, true), { width: 300, height: 214 });
  assert.deepEqual(cardSize(300, false), { width: 300, height: 420 });
  assert.deepEqual(await pngSize(await renderCard(card(), ART)), [750, 1050]);
  assert.deepEqual(await pngSize(await renderCard(card(), ART, false, "both")), [1264, 880]);
  assert.deepEqual(await pngSize(await renderCard(card({ layout: wide() }), ART)), [1050, 750]);
  assert.deepEqual(await pngSize(await renderCard(card({ layout: wide() }), ART, false, "both")), [880, 1264]);
});

/** A pack of three made-up players; `horizontal` are the ids with a horizontal card. */
function pack(t: import("node:test").TestContext, horizontal: number[]) {
  const d: LeagueData = standingsLeague(14);
  const players = [0, 1, 2].map((i) => ({
    id: 500 + i, first: "Made", last: `Up${i}`, pos: "WR", ovr: 90 - i, dev: 2, team: d.teams[i].id, jersey: 80 + i, yearsPro: 3, age: 26, height: 74, weight: 210,
    college: "State", draft: { round: 1, pick: 12, year: 2023 }, abilities: [], contract: { length: 4, yearsLeft: 2, capHit: 4e6, salary: 1e7, bonus: 1e6 },
  }) as unknown as Player);
  // no team logos over the network
  t.mock.method(globalThis, "fetch", ((real) => async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (/^https?:/i.test(String(input instanceof Request ? input.url : input))) throw new Error("offline in tests");
    return real(input, init);
  })(globalThis.fetch));
  t.mock.method(sources, "cardArt", async () => ({ art: undefined, cutout: false }));
  t.mock.method(sources, "cardLayouts", async () => new Map(horizontal.map((id) => [id, wide()])));
  return { d, players };
}

test("a pack with mixed shapes: same column width, the tallest card sets the height", async (t) => {
  const { d, players } = pack(t, [501]);
  const drawn: React.ReactElement[] = [], real = og.image;
  t.mock.method(og, "image", (...a: Parameters<typeof real>) => { drawn.push(a[0]); return real(...a); });
  assert.deepEqual(await pngSize(await packPicture("ncl", d, players)), [972, 460]);
  const cards = walk(drawn[0]).filter((e) => styleOf(e).width === 300 && e.type === "div").map((e) => styleOf(e).height);
  assert.deepEqual(cards, [420, 214, 420]);
});

test("a pack of horizontal cards is a short row", async (t) => {
  const { d, players } = pack(t, [500, 501, 502]);
  assert.deepEqual(await pngSize(await packPicture("ncl", d, players)), [972, 254]);
});

/** Makes the first drawing fail the way Satori does: when the response body is read. */
function failFirst(t: import("node:test").TestContext, body: () => ReadableStream | string) {
  const real = og.image;
  let calls = 0;
  t.mock.method(og, "image", (...a: Parameters<typeof real>) => (calls++ === 0 ? new Response(body()) : real(...a)));
  t.mock.method(console, "error", () => {});
}
const broken = () => new ReadableStream({ start(c) { c.error(new Error("can't draw")); } });

test("a horizontal card that can't be drawn comes out tall instead", async (t) => {
  failFirst(t, broken);
  assert.deepEqual(await pngSize(await renderCard(card({ layout: wide() }), ART, false, "both")), [1264, 880]);
});

test("an empty horizontal drawing comes out tall too", async (t) => {
  failFirst(t, () => "");
  assert.deepEqual(await pngSize(await renderCard(card({ layout: wide() }), ART)), [750, 1050]);
});

test("a pack with a horizontal card that can't be drawn comes out all tall", async (t) => {
  const { d, players } = pack(t, [501]);
  failFirst(t, broken);
  assert.deepEqual(await pngSize(await packPicture("ncl", d, players)), [972, 460]);
});

test("orUpright hands back the horizontal picture when it draws", async () => {
  const r = await orUpright(() => new Response("x".repeat(2000)), () => new Response("tall"));
  assert.equal((await r.text()).length, 2000);
});

// ---------- who may change it ----------

async function world() {
  const w = discordWorld();
  await getLeagueData(w.slug);
  w.row().owner_id = "me";
  const files = new Map<string, string>();
  Object.assign(w.db.client, { storage: {
    getBucket: async () => ({ data: {}, error: null }),
    from: (bucket: string) => ({
      list: async (_dir: string, o: { search: string }) => ({ data: files.has(`${bucket}/${o.search}`) ? [{ name: o.search }] : [], error: null }),
      download: async (p: string) => (files.has(`${bucket}/${p}`) ? { data: new Blob([files.get(`${bucket}/${p}`)!]), error: null } : { data: null, error: { message: "not found" } }),
      upload: async (p: string, body: Blob | ArrayBuffer) => { files.set(`${bucket}/${p}`, body instanceof Blob ? await body.text() : "png"); return { error: null }; },
    }),
  } });
  const signIn = (id: string | null) => standInSupabaseUser({ auth: { getUser: async () => ({ data: { user: id ? { id } : null } }) } });
  const ctx = { params: Promise.resolve({ slug: w.slug, playerId: "101" }) };
  const saved = () => (files.has(`card-layouts/${w.slug}.json`) ? (JSON.parse(files.get(`card-layouts/${w.slug}.json`)!) as Record<string, Row>) : {});
  const shape = () => saveLayout(new Request("https://example.test/x", { method: "PUT", body: JSON.stringify({ layout: { horizontal: true } }) }), ctx);
  const upload = (bytes: Uint8Array<ArrayBuffer>) => {
    const form = new FormData();
    form.append("file", new File([bytes], "f.png", { type: "image/png" }));
    return addFrame(new Request("https://example.test/x", { method: "POST", body: form }), ctx);
  };
  return { ...w, signIn, saved, shape, upload };
}

test("only someone who can edit the card can make it horizontal", async () => {
  const w = await world();
  for (const who of [null, "stranger"]) {
    w.signIn(who);
    assert.equal((await w.shape()).status, 403);
    assert.deepEqual(w.saved(), {});
  }
  w.signIn("me");
  assert.equal((await w.shape()).status, 200);
  assert.deepEqual(w.saved(), { 101: { horizontal: true } });
});

/** The start of a PNG: signature and header chunk with this size. */
function pngHeader(width: number, height: number) {
  const b = Buffer.alloc(24);
  b.write("\x89PNG\r\n\x1a\n", "latin1");
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12);
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return new Uint8Array(b);
}

test("an uploaded border's shape is recorded from the file", async () => {
  const w = await world();
  w.signIn("me");
  assert.equal((await w.upload(pngHeader(1050, 750)))!.status, 200);
  assert.equal(w.saved()["101"].frameWide, true);
  assert.equal((await w.upload(pngHeader(750, 1050)))!.status, 200);
  assert.equal(w.saved()["101"].frameWide, undefined);
  assert.equal((await w.upload(new Uint8Array([1, 2, 3])))!.status, 200);
  assert.equal(w.saved()["101"].frameWide, undefined);
});

// ---------- the horizontal back fits inside its border (measured, not just scale numbers) ----------

/** The pixels of a PNG (8-bit RGB or RGBA, as the picture library writes it). */
function pixels(png: Buffer) {
  const width = png.readUInt32BE(16), height = png.readUInt32BE(20), n = png[25] === 6 ? 4 : 3;
  const idat: Buffer[] = [];
  for (let at = 8; at < png.length; at += png.readUInt32BE(at) + 12) if (png.toString("latin1", at + 4, at + 8) === "IDAT") idat.push(png.subarray(at + 8, at + 8 + png.readUInt32BE(at)));
  const raw = inflateSync(Buffer.concat(idat)), line = width * n, data = Buffer.alloc(line * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (line + 1)];
    for (let x = 0; x < line; x++) {
      const a = x >= n ? data[y * line + x - n] : 0, b = y ? data[(y - 1) * line + x] : 0, c = y && x >= n ? data[(y - 1) * line + x - n] : 0;
      const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      const add = [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][filter];
      data[y * line + x] = (raw[y * (line + 1) + 1 + x] + add) & 255;
    }
  }
  return { width, height, line, data };
}

/** How tall Discord's back wants to be, and the room its border leaves, in pixels. The back is drawn on a canvas twice
 *  as tall with the college line moved up under what's above it, so nothing is squeezed or cut; the college line is then
 *  found by drawing it with and without text. */
async function backHeight(p: PlayerCardProps) {
  const isWide = !!p.layout?.horizontal, W = isWide ? 840 : 600, { height: H } = cardSize(W, isWide), fonts = await cardFonts();
  const draw = async (college: string) => {
    const root = cardBackNode({ ...p, college, draft: college }, W) as El;
    const inner = React.Children.toArray(root.props.children)[0] as El;
    const [head, body] = React.Children.toArray(inner.props.children) as El[];
    const rows = React.Children.toArray(body.props.children) as El[];
    const bio = rows[rows.length - 1];
    const tall = React.cloneElement(root, { style: { ...styleOf(root), height: 2 * H } },
      React.cloneElement(inner, {}, head, React.cloneElement(body, {}, ...rows.slice(0, -1), React.cloneElement(bio, { style: { ...styleOf(bio), marginTop: 0 } }))));
    const r = await og.image(tall, { width: W, height: 2 * H, fonts });
    return { png: pixels(Buffer.from(await r.arrayBuffer())), top: Number(styleOf(root).paddingTop ?? styleOf(root).padding), bottom: Number(styleOf(root).paddingBottom ?? styleOf(root).padding), pad: String(styleOf(body).padding) };
  };
  const a = await draw(""), b = await draw("MMMMMMMM");
  let last = 0;
  for (let y = 0; y < a.png.height; y++) if (a.png.data.compare(b.png.data, y * b.png.line, (y + 1) * b.png.line, y * a.png.line, (y + 1) * a.png.line) !== 0) last = y + 1;
  const padBottom = parseFloat(b.pad.split(" ")[2]);
  return { need: last + padBottom - b.top, room: H - b.top - b.bottom };
}

test("Discord's horizontal back fits inside every border, header and body", async () => {
  await xfGems();
  // an in-season receiver with ranked numbers and two abilities: the most rows at the largest type
  const wr = (layout: CardLayout) => card({ layout, ...(layout.stockFrame ? { frameArt: ART } : {}),
    season: { year: 2027, items: [{ label: "GP", value: "14" }, { label: "Rec", value: "88", rank: "2nd" }, { label: "Rec yds", value: "1,342", rank: "T-1st" }, { label: "TD", value: "11", rank: "4th" }] } });
  const borders: Partial<CardLayout>[] = [{}, { frame: false }, ...STOCK_FRAMES.map((f) => ({ stockFrame: f.key, frameInset: f.inset })), { stockFrame: "golden-amber", frameInset: 10 }];
  for (const b of borders) {
    const { need, room } = await backHeight(wr(wide(b)));
    assert.ok(need > room / 2, `measured something (${need} of ${room})`);
    assert.ok(need <= room, `${b.stockFrame ?? (b.frame === false ? "no frame" : "built-in")} at ${b.frameInset ?? 3.4}: needs ${need}px, has ${room}px`);
  }
});

test("the longest backs fit: fifteen picked ratings horizontal, and a tall back inside a deep border", async () => {
  await xfGems();
  const ratings = RATING_KEYS.map(() => 99);
  const abilities = ["Inside Deadeye", "Sideline Deadeye", "Gunslinger", "Protected", "Fearless", "Gambit"].map((title) => ({ title, tier: "Gold" }));
  const season = { year: 2027, items: ["GP", "Pass yds", "TD", "INT"].map((label) => ({ label, value: "1,342", rank: "T-39th" })) };
  const full = (layout: CardLayout, stats = RATING_KEYS.slice(0, 12)) =>
    // the gold border (dev 2) is a little deeper than the ruby one: the tighter fit
    card({ dev: 2, layout, ratings, abilities, season, stats: stats.map(stat), ...(layout.stockFrame ? { frameArt: ART } : {}) });
  const amber = { stockFrame: "golden-amber", frameInset: 10 };
  const picks = RATING_KEYS.slice(0, 15) as CardLayout["backRatings"];
  const cases: [string, PlayerCardProps][] = [
    ["horizontal, 15 picks", full(wide({ backRatings: picks }))],
    ["horizontal, 15 picks, deep border", full(wide({ backRatings: picks, ...amber }))],
    ["horizontal, twelve by default, one line of abilities", { ...full(wide()), abilities: abilities.slice(0, 2) }],
    ["tall, twelve by default, deep border", full({ ...DEFAULT_LAYOUT, ...amber })],
  ];
  for (const [name, p] of cases) {
    const { need, room } = await backHeight(p);
    assert.ok(need > room / 2 && need <= room, `${name}: needs ${need}px, has ${room}px`);
  }
});
