// Guard: a Discord embed picture must be an attached file (attachment://<file>), never a link Discord has to fetch from
// our image routes. Discord fetches a linked picture in the background, and in a big league that fetch is slow, so it
// showed the picture and then dropped it (2026-12-15). Every picture is drawn when the message is made and attached;
// the signed/route link stays only as the fallback when drawing fails.
//
// A static check over src/lib/discord/*.ts(x) (where every embed is built). It fails on:
//   A. an `image: { url: ... }` whose value is a link: it has to be attached(...), an "attachment://..." string, or
//      `file ? "attachment://..." : <xyz>ImageUrl(...)` (the deliberate fallback). A value passed in from a caller
//      (a variable or a function parameter) is listed in FORWARDED below, each with the place that decides it.
//   B. a call to a link builder (<xyz>ImageUrl(...)) anywhere except as that fallback.
//   C. an image-route address (/api/discord/..., /markets/chart/...) written anywhere but the files that build the links.
// Thumbnails are small headshots from the EA/Cloudinary CDNs, not our routes, and are not covered.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const DIR = path.join(__dirname, "..", "src", "lib", "discord");

/** Embed images whose value arrives from the caller. The caller builds it with attached(...) or the fallback form, and rule B keeps the link builders out of any other use. */
const FORWARDED: { file: string; expr: string; decidedBy: string }[] = [
  { file: "handlers.ts", expr: "image", decidedBy: "amnestyEmbed, playersEmbed, standingsEmbed, playoffsEmbed, draftOrderEmbed: their callers pass attached(...) or file ? attachment:// : link" },
  { file: "gameChannels.ts", expr: "image", decidedBy: "the game post's image comes from gamePicture() in pictures.ts" },
  { file: "gameFinals.ts", expr: "image", decidedBy: "the final post's image comes from gamePicture() in pictures.ts" },
  { file: "abilityRec.ts", expr: "v.imageUrl(abilityRecVersion(v))", decidedBy: "handlers.ts abilityRecCmd passes imageUrl = attached(file, ...)" },
  { file: "lineupRec.ts", expr: "imageUrl(pictures[0], version)", decidedBy: "handlers.ts passes imageUrl = attached(drawn[...], ...)" },
  { file: "lineupRec.ts", expr: "imageUrl(p, version)", decidedBy: "handlers.ts passes imageUrl = attached(drawn[...], ...)" },
];

/** Embeds whose `image:` is a call (not `{ url: ... }`) that returns a link: the guide's embeds carry the chart-route link as the fallback,
 *  and writeGuideEntry (marketChannels.ts) draws the chart and swaps in attachment://guide-<k>.png (checked below and in tests/marketPictures.test.ts). */
const IMAGE_CALLS_OK: { file: string; call: string }[] = [{ file: "marketGuide.ts", call: "chart" }];

/** Files that write the image-route addresses (the fallback links). Nothing else may spell one out. */
const LINK_BUILDERS = ["cardLink.ts", "marketGuide.ts", "oddsChartData.ts"];

/** The one place a link builder is called outside attached(...) / the attachment ternary: the guide's embed carries the fallback link,
 *  and fillGuide's writeGuideEntry draws the chart and swaps in attachment://guide-<k>.png (tests/marketPictures.test.ts). */
const LINK_CALLS_OK: { file: string; call: string }[] = [{ file: "marketGuide.ts", call: "guideChartImageUrl" }];

type Finding = { file: string; line: number; text: string; rule: "A" | "B" | "C" };

/** Source without comments (the "//" of "https://" is left alone: a comment's // follows whitespace or starts the line). */
function code(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " ")).replace(/(^|\s)\/\/[^\n]*/g, (m, p) => p + " ".repeat(m.length - p.length));
}
const lineOf = (src: string, i: number) => src.slice(0, i).split("\n").length;

/** The text after `image: { url:` up to its closing brace. */
function valueAt(src: string, from: number): string {
  let depth = 1, i = from;
  for (; i < src.length && depth > 0; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") depth--;
  }
  return src.slice(from, i - 1).trim();
}

export function findLinkedPictures(file: string, source: string): Finding[] {
  const src = code(source);
  const out: Finding[] = [];
  // A: embed images
  for (const m of src.matchAll(/\bimage\s*:\s*\{\s*url\s*:/g)) {
    const expr = valueAt(src, m.index! + m[0].length).replace(/\s+/g, " ");
    const ok = /^attached\(/.test(expr)
      || /^[`"']attachment:\/\/[^`"']*[`"']$/.test(expr)
      || /^[\w.]+\s*\?\s*[`"']attachment:\/\/[^`"']*[`"']\s*:\s*\w+ImageUrl\(/.test(expr)
      || FORWARDED.some((f) => f.file === file && f.expr === expr);
    if (!ok) out.push({ file, line: lineOf(src, m.index!), text: expr, rule: "A" });
  }
  // A2: `image: someCall(...)` (an embed image built by a function): attached(...) or a call listed in IMAGE_CALLS_OK
  for (const m of src.matchAll(/\bimage\s*:\s*(\w+)\(/g)) {
    if (m[1] === "attached" || IMAGE_CALLS_OK.some((c) => c.file === file && c.call === m[1])) continue;
    out.push({ file, line: lineOf(src, m.index!), text: src.slice(src.lastIndexOf("\n", m.index!) + 1, src.indexOf("\n", m.index!)).trim(), rule: "A" });
  }
  // B: link builders used on their own (definitions are `function xyzImageUrl(` / `const xyzImageUrl =`, which don't match)
  if (file !== "cardLink.ts") {
    for (const m of src.matchAll(/(?<!function\s)\b(\w+ImageUrl)\(/g)) {
      const lineStart = src.lastIndexOf("\n", m.index!) + 1, line = src.slice(lineStart, src.indexOf("\n", m.index!) < 0 ? undefined : src.indexOf("\n", m.index!));
      const ok = /attached\(/.test(line) || /attachment:\/\//.test(line) || /\blink\s*=\s*\(\)\s*=>/.test(line) || LINK_CALLS_OK.some((c) => c.file === file && c.call === m[1]);
      if (!ok) out.push({ file, line: lineOf(src, m.index!), text: line.trim(), rule: "B" });
    }
  }
  // C: image-route addresses
  if (!LINK_BUILDERS.includes(file)) {
    for (const m of src.matchAll(/\/api\/discord\/|\/markets\/chart\//g)) out.push({ file, line: lineOf(src, m.index!), text: src.slice(src.lastIndexOf("\n", m.index!) + 1, src.indexOf("\n", m.index!)).trim(), rule: "C" });
  }
  return out;
}

const files = readdirSync(DIR).filter((f) => /\.tsx?$/.test(f) && !/\.test\./.test(f));

test("guard: no Discord embed picture is a link, except the deliberate fallback", () => {
  assert.ok(files.length > 20, "found the discord sources");
  const found = files.flatMap((f) => findLinkedPictures(f, readFileSync(path.join(DIR, f), "utf8")));
  assert.deepEqual(found, [], `a picture points at a link instead of attachment:// (draw it with drawPng and use attached(file, link)):\n${found.map((x) => `  ${x.file}:${x.line} [${x.rule}] ${x.text}`).join("\n")}`);
});

test("guard: every forwarded picture and allowed link call is still in the code (a stale entry would hide a gap)", () => {
  const read = (f: string) => code(readFileSync(path.join(DIR, f), "utf8")).replace(/\s+/g, " ");
  for (const f of FORWARDED) assert.ok(new RegExp(`image\\s*:\\s*\\{\\s*url\\s*:\\s*${f.expr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\}`).test(read(f.file)), `${f.file}: ${f.expr} is gone, remove it from FORWARDED`);
  for (const c of LINK_CALLS_OK) assert.ok(new RegExp(`${c.call}\\(`).test(read(c.file)), `${c.file}: ${c.call} is gone, remove it from LINK_CALLS_OK`);
  for (const c of IMAGE_CALLS_OK) assert.ok(new RegExp(`image\\s*:\\s*${c.call}\\(`).test(read(c.file)), `${c.file}: image: ${c.call}( is gone, remove it from IMAGE_CALLS_OK`);
  for (const f of LINK_BUILDERS) assert.ok(files.includes(f), `${f} exists`);
});

test("guard: the guide's link embeds only go out through writeGuideEntry, which attaches the drawn chart and keeps the link only as the fallback", () => {
  const src = code(readFileSync(path.join(DIR, "marketChannels.ts"), "utf8"));
  const fn = src.slice(src.indexOf("export async function writeGuideEntry"), src.indexOf("async function fillGuide"));
  assert.ok(fn.length > 200, "found writeGuideEntry");
  // the embed sent with a file points at attachment:// (attached(file, ...)); the link-only body is the fallback handed to dcWithFiles
  assert.match(fn, /image: \{ url: attached\(file, /);
  assert.match(fn, /dcWithFiles\([\s\S]*?\bfile \? \[file\] : undefined, \(\) => linkBody\)/);
  // and nothing else in marketChannels.ts posts a guide entry's embed
  assert.equal([...src.matchAll(/e\.embed\b/g)].filter((m) => m.index! < src.indexOf("export async function writeGuideEntry") || m.index! > src.indexOf("async function fillGuide")).length, 0, "e.embed is only used in writeGuideEntry");
});

test("guard: it catches a linked picture (planted examples, not in the code)", () => {
  const bad = (src: string, file = "x.ts") => findLinkedPictures(file, src);
  // a plain link, a link built from a base address, a link in a ternary's other branch, a forwarded value nobody vouched for
  assert.equal(bad('const e = { image: { url: "https://example.test/pic.png" } };').length, 1);
  assert.equal(bad("const e = { image: { url: `${base}/api/discord/card?x=1` } };").filter((f) => f.rule === "A").length, 1);
  assert.equal(bad("const e = { image: { url: file ? \"attachment://a.png\" : \"https://example.test/a.png\" } };").length, 1);
  assert.equal(bad("const e = { image: { url: someLink } };").length, 1);
  assert.equal(bad("const e = { image: { url: attachment } };").length, 1, "a name that merely resembles it");
  // a signed link used outside the fallback, and an image-route address written by hand
  assert.equal(bad("const e = { title, thumb: cardImageUrl(base, slug, 1) };").filter((f) => f.rule === "B").length, 1);
  assert.equal(bad("const u = `${base}/api/discord/standings?l=${slug}`;").filter((f) => f.rule === "C").length, 1);
  assert.equal(bad("const u = `${APP_URL}/api/leagues/x/markets/chart/sb`;").filter((f) => f.rule === "C").length, 1);
  // a guide-style embed image built by a call: only the listed one, only in its file
  assert.equal(bad("const e = { title, image: chart(g, 'flow') };").length, 1);
  assert.equal(bad("const e = { title, image: chart(g, 'flow') };", "marketGuide.ts").length, 0);
  assert.equal(bad("const e = { title, image: someLink(g) };", "marketGuide.ts").length, 1);
  // a forwarded value only passes in the file it is listed for
  assert.equal(bad("const e = { image: { url: image } };", "handlers.ts").length, 0);
  assert.equal(bad("const e = { image: { url: image } };", "other.ts").length, 1);
  // what is allowed: attached files, the fallback ternary, a thunk handed to attached(), comments that mention links
  assert.deepEqual(bad("const e = { image: { url: attached(file, () => cardImageUrl(base, slug, 1)) } };"), []);
  assert.deepEqual(bad('const e = { image: { url: "attachment://power.png" } };'), []);
  assert.deepEqual(bad("const e = { image: { url: `attachment://lineup-${id}.png` } };"), []);
  assert.deepEqual(bad("const e = { image: { url: file ? \"attachment://power.png\" : powerImageUrl(base, slug) } };"), []);
  assert.deepEqual(bad("const e = { image: { url: pic.file ? `attachment://${pic.file}` : matchupImageUrl(a, b, c) } };"), []);
  assert.deepEqual(bad("const link = () => statsImageUrl(base, slug, cat);"), []);
  assert.deepEqual(bad("// image: { url: 'https://example.test/x.png' } and /api/discord/card\nconst a = 1;"), []);
  assert.deepEqual(bad("export function cardImageUrl(base: string) { return 1; }", "other.ts"), []);
});
