// Card builder (Nick's request, 2026-11-13): which built-in layers a player's card shows.
// Saved per card by whoever can edit that card's art (team owner or commissioner) and seen by
// everyone, on the site and in Discord. Default is everything on; a card with nothing saved
// looks exactly like before. Client-safe (no server imports).
import { MAX_SEASON_SLOTS, backRatingMax, isSeasonStat } from "./cardStats";
import { RATING_KEYS, type RatingKey } from "./ratings";

export const CARD_LAYERS = [
  { key: "frame", label: "Frame", hint: "Bronze / silver / gold / ruby border" },
  { key: "ovr", label: "Overall + position", hint: "Rating and position art" },
  { key: "team", label: "Team logo", hint: "Logo or team badge" },
  { key: "abilities", label: "Abilities", hint: "Ability badges" },
  { key: "name", label: "Name", hint: "First / last name and rookie ribbon" },
  { key: "shade", label: "Dark shading", hint: "Darkens the edges so text reads" },
  { key: "holo", label: "Holo shine", hint: "Animated foil on the site" },
] as const;

export type CardLayerKey = (typeof CARD_LAYERS)[number]["key"];

/** Fonts a card can use for the name and for the overall/position. Files: public/fonts/*.woff2 (site), assets/fonts/*.woff (Discord). */
export const CARD_FONTS = [
  { key: "barlow", label: "Barlow", family: "Barlow Condensed", weight: 800 },
  { key: "bebas", label: "Bebas", family: "Bebas Neue", weight: 400 },
  { key: "anton", label: "Anton", family: "Anton", weight: 400 },
  { key: "oswald", label: "Oswald", family: "Oswald", weight: 700 },
  { key: "teko", label: "Teko", family: "Teko", weight: 600 },
  { key: "graduate", label: "Varsity", family: "Graduate", weight: 400 },
  { key: "cinzel", label: "Cinzel", family: "Cinzel", weight: 900 },
] as const;
type FontKey = (typeof CARD_FONTS)[number]["key"];
export const cardFont = (k: string) => CARD_FONTS.find((f) => f.key === k) ?? CARD_FONTS[0];

/** Stock borders anyone can pick (Nick's 16-style pack, 2026-11-13): public/frames/stock/<key>.webp (site) and .png (Discord),
 *  thinned 25% like the built-in frames. inset = where the card sits inside that border (% of card width), measured per frame. */
export const STOCK_FRAMES = [
  { key: "bronze-metal", label: "Bronze", inset: 5.1 },
  { key: "silver-metal", label: "Silver", inset: 6.4 },
  { key: "gold-metal", label: "Gold", inset: 4.7 },
  { key: "ruby-gemstone", label: "Ruby", inset: 5.6 },
  { key: "emerald-gemstone", label: "Emerald", inset: 5.8 },
  { key: "sapphire-gemstone", label: "Sapphire", inset: 5.8 },
  { key: "amethyst-crystal", label: "Amethyst", inset: 9.5 },
  { key: "golden-amber", label: "Amber", inset: 9.6 },
  { key: "prismatic-diamond", label: "Diamond", inset: 6.7 },
  { key: "black-opal", label: "Black Opal", inset: 7.0 },
  { key: "crimson-obsidian", label: "Crimson Obsidian", inset: 6.6 },
  { key: "icy-aqua-crystal", label: "Icy Aqua", inset: 6.6 },
  { key: "holographic-prism", label: "Holo Prism", inset: 4.7 },
  { key: "neon-cyan-magenta", label: "Cyan / Magenta", inset: 4.6 },
  { key: "teal-violet-neon", label: "Teal / Violet", inset: 6.3 },
  { key: "sunset-gradient", label: "Sunset", inset: 5.0 },
] as const;
export const stockFrame = (k: string) => STOCK_FRAMES.find((f) => f.key === k);
export const stockFramePath = (k: string, ext: "webp" | "png" = "webp") => `/frames/stock/${k}.${ext}`;

export type CardLayout = Record<CardLayerKey, boolean> & {
  stockFrame: string;   // a stock border key (STOCK_FRAMES), "" = none; takes priority over an upload
  customFrame: boolean; // an uploaded border image replaces the dev-trait frame (file: card-art/<slug>/<id>.frame.png)
  frameInset: number;   // how far the card sits inside a custom border, in % of card width (0–10)
  nameFont: FontKey;
  numFont: FontKey | "art"; // "art" = Nick's rating/position images. Colors never change: white, gold at 99.
  horizontal: boolean;  // a wide (7:5) card, front and back, instead of the tall 5:7 (Nick, 2026-12-31)
  frameWide: boolean;   // the uploaded border is a wide picture (set from its shape when it's uploaded)
  backRatings: RatingKey[]; // picked ratings for the back, in order; [] = the position's default list
  backStats: string[];      // a picked season stat per slot (cardStats.ts); "" or missing = that slot's default
};

export const DEFAULT_LAYOUT: CardLayout = {
  ...(Object.fromEntries(CARD_LAYERS.map((l) => [l.key, true])) as Record<CardLayerKey, boolean>),
  stockFrame: "", customFrame: false, frameInset: 3.4, nameFont: "barlow", numFont: "art", horizontal: false, frameWide: false,
  backRatings: [], backStats: [],
};

// The most a horizontal card shows is what's kept: a tall card shows the first 12 and the rest stay saved.
const MAX_RATINGS = backRatingMax(true);
const isRating = (k: unknown): k is RatingKey => (RATING_KEYS as readonly unknown[]).includes(k);
const ratingPicks = (v: unknown) => (Array.isArray(v) ? [...new Set(v.filter(isRating))].slice(0, MAX_RATINGS) : []);
const statPicks = (v: unknown) => {
  const out = (Array.isArray(v) ? v.slice(0, MAX_SEASON_SLOTS) : []).map((k) => (typeof k === "string" && isSeasonStat(k) ? k : ""))
    .map((k, i, all) => (all.indexOf(k) === i ? k : "")); // a stat picked twice keeps its first slot
  while (out.length && !out[out.length - 1]) out.pop();
  return out;
};

/** What's wrong with the back picks someone sent to be saved, or null. (A stored file is only cleaned up: normalizeLayout.) */
export function backPicksError(raw: unknown): string | null {
  const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const r = o.backRatings, s = o.backStats;
  if (r !== undefined) {
    if (!Array.isArray(r) || !r.every(isRating) || new Set(r).size !== r.length) return "Those ratings aren't ones a card can show.";
    if (r.length > MAX_RATINGS) return `A card can show at most ${MAX_RATINGS} ratings.`;
  }
  if (s !== undefined && (!Array.isArray(s) || s.length > MAX_SEASON_SLOTS || !s.every((k) => k === "" || (typeof k === "string" && isSeasonStat(k))))) return "Those season stats aren't ones a card can show.";
  return null;
}

/** The size art and borders are cropped to for a card of this shape. */
export const artSize = (horizontal?: boolean) => (horizontal ? { width: 1050, height: 750 } : { width: 750, height: 1050 });
/** The size of a card drawn W pixels wide. A horizontal card keeps the width and is shorter. */
export const cardSize = (W: number, horizontal?: boolean) => ({ width: W, height: Math.round(horizontal ? W / 1.4 : W * 1.4) });

/** Fill in anything missing with the default and drop unknown keys / bad values. */
export function normalizeLayout(raw: unknown): CardLayout {
  const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const pick = <T extends string>(v: unknown, ok: readonly { key: string }[], d: T) => (typeof v === "string" && ok.some((x) => x.key === v) ? (v as T) : d);
  return {
    ...(Object.fromEntries(CARD_LAYERS.map((l) => [l.key, o[l.key] === false ? false : true])) as Record<CardLayerKey, boolean>),
    stockFrame: typeof o.stockFrame === "string" && stockFrame(o.stockFrame) ? o.stockFrame : "",
    customFrame: o.customFrame === true,
    frameInset: typeof o.frameInset === "number" && isFinite(o.frameInset) ? Math.round(Math.min(10, Math.max(0, o.frameInset)) * 10) / 10 : DEFAULT_LAYOUT.frameInset,
    nameFont: pick<FontKey>(o.nameFont, CARD_FONTS, "barlow"),
    numFont: o.numFont === "art" ? "art" : pick<FontKey | "art">(o.numFont, CARD_FONTS, "art"),
    horizontal: o.horizontal === true,
    frameWide: o.frameWide === true,
    backRatings: ratingPicks(o.backRatings),
    backStats: statPicks(o.backStats),
  };
}

/** Only the settings that differ from the default (what gets stored). */
export const layoutDiff = (l: CardLayout) =>
  Object.fromEntries(Object.entries(l).filter(([k, v]) => (Array.isArray(v) ? v.length > 0 : DEFAULT_LAYOUT[k as keyof CardLayout] !== v) && !(k === "frameInset" && !l.customFrame && !l.stockFrame) && !(k === "frameWide" && !l.customFrame)));
export const isDefaultLayout = (l: CardLayout) => Object.keys(layoutDiff(l)).length === 0;

/** The border image a card uses instead of its dev-trait frame: a stock border, else its upload (frameArt = signed URL), else none. */
const effectiveFrame = (l?: CardLayout, frameArt?: string) =>
  !l ? undefined : l.stockFrame ? stockFramePath(l.stockFrame) : l.customFrame ? frameArt : undefined;

/** Whether the border image has to be turned a quarter to fit the card: the built-in and stock borders are tall
 *  pictures, so they're turned (never stretched) on a horizontal card; an upload is turned when its shape differs. */
export const frameTurned = (l?: CardLayout, frameArt?: string) =>
  !!l && (!l.stockFrame && l.customFrame && !!frameArt && l.frameWide) !== l.horizontal;

/** How much a horizontal card's contents shrink for a deep stock or uploaded border (some take nearly 10% a side,
 *  and a wide card has little height to spare). 1 for the built-in borders and shallow ones. */
export const wideRoom = (l?: CardLayout) =>
  !l || !l.frame || !(l.stockFrame || l.customFrame) ? 1 : 1 - Math.max(0, l.frameInset - 5) * 0.025;

/** The size of everything on a horizontal back (header and body), as a share of the built-in border's: the height
 *  left inside this border (100 - 2 insets, of the short side) over the built-in's 93.2. What fits there then fits here. */
export const backRoom = (l?: CardLayout) =>
  !l || !l.frame || !(l.stockFrame || l.customFrame) ? 1 : Math.round(Math.min(1, (100 - 2 * l.frameInset) / 93.2) * 1000) / 1000;

/** Size of the front's right column (rating, team, badges): 78% (Nick, 2026-11-13), a little less on a horizontal card. */
export const hudScale = (l?: CardLayout) => (l?.horizontal ? Math.round(0.73 * wideRoom(l) * 1000) / 1000 : 0.78);

/** Classes on the .pcard root: card shape, hidden layers, a stock/uploaded border, text numbers. */
export const layoutClasses = (l?: CardLayout, frameArt?: string) =>
  !l ? "" : [
    l.horizontal && "wide", frameTurned(l, frameArt) && "frame-turn",
    !l.frame && "no-frame", !l.shade && "no-shade", !l.holo && "no-holo",
    effectiveFrame(l, frameArt) && "fs-custom",
    l.numFont !== "art" && "num-text",
  ].filter(Boolean).join(" ");

/** CSS variables on the .pcard root for a stock/uploaded border (frameArt = upload URL) and the fonts. */
export const layoutStyle = (l?: CardLayout, frameArt?: string): Record<string, string | number> => {
  if (!l) return {};
  const out: Record<string, string | number> = {};
  const fa = effectiveFrame(l, frameArt);
  if (fa) {
    out["--frame"] = `url("${fa}")`;
    // The inset is a share of the card's short side (cqw is of the width, which is the long side when horizontal).
    out["--frame-inset"] = `${l.horizontal ? Math.round(l.frameInset * 500 / 7) / 100 : l.frameInset}cqw`;
  }
  if (l.horizontal) out["--hud"] = hudScale(l);
  if (l.nameFont !== "barlow") { const f = cardFont(l.nameFont); out["--name-font"] = `"${f.family}"`; out["--name-weight"] = f.weight; }
  if (l.numFont !== "art") { const f = cardFont(l.numFont); out["--num-font"] = `"${f.family}"`; out["--num-weight"] = f.weight; }
  return out;
};
