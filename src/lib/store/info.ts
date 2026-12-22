// The store guide (#store-guide, top of the Store category): the catalog, the OTA rules and the allowed ratings, built from the league's
// catalog (catalogDoc/), the same one the store is judged by, never typed in again here. A price, a limit or a rule changed there changes
// the guide. What isn't on sale isn't in it.
// Pure: no Discord, no database. The pictures are drawn from this (src/lib/discord/storeInfoImage.tsx) and posted by
// src/lib/discord/storeInfo.ts, which draws again only when a part's hash changes.
import { createHash } from "node:crypto";
import { DEV_NAMES } from "./eligibility";
import { DEFAULT_CATALOG } from "./catalogDoc/defaults";
import { DEV_STEPS, OL_POSITIONS, OTA_MAX_PLAYERS, RATING_NAMES } from "./catalogDoc/codes";
import { andWords, attributesOf, choiceShort, devLimit, forSale, isLineOnly, lastingLimits, limitValue, listedItems } from "./catalogDoc/lookup";
import type { Catalog, CatalogItem, CatalogLimit } from "./catalogDoc/types";

/** The posts in #store-guide, top to bottom: three pictures and the text rules. */
export const INFO_PARTS = ["catalog", "ota", "ratings", "rules"] as const;
export type InfoPart = (typeof INFO_PARTS)[number];

export type InfoLimit = { main: string; sub?: string };
export type InfoItem = { key: string; label: string; price: number; limit: InfoLimit; effect: string };
export type StoreInfo = {
  /** The current season (0 before the first starts). */
  season: number;
  groups: { key: string; label: string; items: InfoItem[] }[];
  /** The points items. `who`: a position rule that isn't just "the offensive line" or "anyone", or a rule of its own. */
  ota: { key: string; label: string; price: number; points: number; perRating: number | null; olOnly: boolean; who?: string }[];
  otaMaxPlayers: number;
  olPositions: string[];
  /** Season → the highest an OTA takes a rating; `current`: the season it is now. */
  caps: { season: number; cap: number; current: boolean }[];
  allowed: { code: string; name: string }[];
  excluded: { code: string; name: string }[];
  /** The text post's lines about how the limits work. */
  rules: string[];
  /** The line under the ratings grid: where the ratings an OTA skips come from. */
  ratingsFoot: string;
};

/** A limit in a few words: "S3: 3 per season", "2 per Madden cycle", "1 bought ever". `season` 0: before the first one. */
export function limitText(limit: CatalogLimit, season: number): string {
  const period = limit.scope === "season" ? "per season" : limit.scope === "cycle" ? "per Madden cycle" : "ever";
  const bought = limit.counts === "purchases" ? "bought " : "";
  const value = limit.limit, fixed = typeof value === "number";
  if (season >= 1) return `${fixed && limit.scope !== "season" ? "" : `S${season}: `}${limitValue(value, season)} ${bought}${period}`;
  if (Array.isArray(value)) return `Set by season, ${bought}${period}`;
  return `${value === "season" ? "Season number" : value} ${bought}${period}`;
}

/** "S3: 3 per season": the SS/XF dev upgrades' limit, built in the season's number. */
export function devCapText(season: number, catalog: Catalog = DEFAULT_CATALOG): string {
  const limit = devLimit(catalog);
  return limit ? limitText(limit, season) : "No limit";
}

/** What each item does, in a few words, from its effect (an item done as written says its own description). */
export function effectOf(item: CatalogItem): string {
  const e = item.effect;
  if (e.kind === "dev") {
    const from = e.from.map((s) => DEV_STEPS.indexOf(s));
    return from.length === 1 ? `${DEV_NAMES[from[0]]} to ${DEV_NAMES[from[0] + 1]}` : `One dev step up, from ${from.map((n) => DEV_NAMES[n]).join(" or ")}`;
  }
  if (e.kind === "fixed") return e.choices.map(choiceShort).join(" or ");
  if (e.kind === "points") return `${e.points} rating points${e.perAttribute == null ? ", no cap per rating" : `, up to +${e.perAttribute} each`}`;
  return item.description ?? e.text;
}

/** A built-in limit nobody has changed keeps the guide's own wording for it. */
const asBuilt = (l: CatalogLimit | undefined): boolean => {
  const d = l && DEFAULT_CATALOG.limits.find((x) => x.id === l.id);
  const facts = (x: CatalogLimit) => JSON.stringify([x.label, x.keys, x.scope, x.counts, x.limit]);
  return Boolean(d && facts(d) === facts(l!));
};

/** One limit as a catalog row shows it: the season's number, short. */
function shortLimit(l: CatalogLimit, season: number): string {
  if (l.limit === "season") return limitText(l, season);
  const period = l.scope === "season" ? "per season" : l.scope === "cycle" ? "per cycle" : "ever";
  return `${limitValue(l.limit, season)} ${l.counts === "purchases" ? "bought " : ""}${period}`;
}

function limitOf(item: CatalogItem, season: number, catalog: Catalog): InfoLimit {
  const [first, ...rest] = catalog.limits.filter((l) => l.keys.includes(item.key));
  if (!first) {
    const dev = catalog.limits.find((l) => l.id === "dev_ssxf");
    return { main: "No limit", ...(item.builtin && (item.key === "ns" || item.key === "ns_ol") && asBuilt(dev) ? { sub: "not in the SS/XF limit" } : {}) };
  }
  const sub = rest.length ? `also ${rest.map((l) => shortLimit(l, season)).join(", ")}`
    : asBuilt(first) && first.id === "dev_ssxf" ? "SS/XF limit = the season number"
    : asBuilt(first) && first.id === "amnesty" ? "50% and 100% amnesty share it"
    : first.keys.length > 1 ? `shared: ${first.label}` : "";
  return { main: shortLimit(first, season), ...(sub ? { sub } : {}) };
}

/** The limit lines of the text post. */
function ruleLines(catalog: Catalog): string[] {
  const onSale = new Set(listedItems(catalog).filter(forSale).map((i) => i.key));
  const lasting = lastingLimits(catalog).filter((l) => l.keys.some((k) => onSale.has(k)));
  return [
    catalog.limits.some((l) => l.counts === "purchases")
      ? "• Limits count **uses** (judged when an item is used), except the ones that say **bought**: those are judged when you buy."
      : "• Limits count **uses**, not purchases: they are judged when an item is used, so buying early and holding it is fine.",
    ...(catalog.startDayCarryback ? ["• A use on a season's start day counts for the previous season while that season still has room under its limit."] : []),
    ...lasting.map((l) => {
      if (asBuilt(l) && l.id === "amnesty") return "• Amnesty is 1 per cycle: you can't buy a second one while you hold one or have already used one this cycle.";
      const period = l.scope === "cycle" ? "per Madden cycle" : "ever";
      const n = limitValue(l.limit, 1);
      const value = l.limit === "season" ? "the season number" : Array.isArray(l.limit) ? "set by season" : `${n}`;
      const owned = l.counts === "both" ? ": items you hold, bought or used all count before you can buy another" : "";
      return `• ${l.label}: ${value}${l.counts === "purchases" ? " bought" : ""} ${period}${owned}.`;
    }),
  ];
}

const DEFAULT_FOOT = "Speed, strength and Throw Power come from the Steroid and the Bulking Diet.";

/** The OTA picture's words about the ones with no cap per rating. "XL" at the end of a name is how the built-in ones are named. */
export function uncappedNote(ota: readonly { label: string; perRating: number | null }[]): string {
  const uncapped = ota.filter((o) => o.perRating == null);
  if (!uncapped.length) return "";
  if (ota.every((o) => (o.perRating == null) === /\bXL$/.test(o.label))) return " The XL versions have no cap per rating.";
  return ` No cap per rating: ${uncapped.map((o) => o.label).join(", ")}.`;
}

/** Everything the guide's pictures show, for `season` (the current one; 0 before the first starts). */
export function buildStoreInfo(season: number, catalog: Catalog = DEFAULT_CATALOG): StoreInfo {
  const s = Math.max(0, Math.floor(season) || 0);
  // what a member can buy: hidden and deleted items aren't, nor yet the ones held on the site
  const onSale = listedItems(catalog).filter((i) => forSale(i) && i.holding === "ub");
  const points = onSale.flatMap((i) => (i.effect.kind === "points" ? [{ item: i, e: i.effect }] : []));
  const allowed = catalog.otaAttributes.map((code) => ({ code, name: RATING_NAMES[code] ?? code }));
  const excluded = Object.entries(RATING_NAMES).filter(([code]) => !catalog.otaAttributes.includes(code)).map(([code, name]) => ({ code, name }));
  const boosts = onSale.filter((i) => i.effect.kind === "fixed" && i.effect.choices.some((c) => Object.keys(c.add).some((code) => !catalog.otaAttributes.includes(code))));
  const usual = boosts.map((i) => i.key).sort().join() === "bulking,steroid";
  return {
    season: s,
    groups: catalog.groups.map((g) => ({
      key: g.key, label: g.label,
      items: onSale.filter((i) => i.group === g.key).map((i) => ({ key: i.key, label: i.label, price: i.price, limit: limitOf(i, s, catalog), effect: effectOf(i) })),
    })).filter((g) => g.items.length),
    ota: points.map(({ item, e }) => {
      const olOnly = isLineOnly(e.positions);
      const who = [
        e.positions && !olOnly ? `${e.positions.join(", ")} only` : "",
        e.seasonCap ? "" : "no season cap",
        attributesOf(e, catalog).join() === catalog.otaAttributes.join() ? "" : "its own ratings",
      ].filter(Boolean).join(" · ");
      return { key: item.key, label: item.label, price: item.price, points: e.points, perRating: e.perAttribute, olOnly, ...(who ? { who } : {}) };
    }),
    otaMaxPlayers: points.length ? Math.min(OTA_MAX_PLAYERS, Math.max(...points.map((p) => p.e.maxPlayers))) : OTA_MAX_PLAYERS,
    olPositions: OL_POSITIONS.filter((p) => p !== "OL"),
    // seasons past the last one in the table keep its cap, so the last tile is the current one from then on
    caps: catalog.seasonCaps.map((cap, i) => ({ season: i + 1, cap, current: s >= 1 && Math.min(s, catalog.seasonCaps.length) === i + 1 })),
    allowed, excluded,
    rules: ruleLines(catalog),
    ratingsFoot: usual ? DEFAULT_FOOT : boosts.length ? `Some of the others come from ${andWords(boosts.map((i) => i.label))}.` : "",
  };
}

/** Where the text rules point: the site and the channels. Any of the channels may be unknown. */
export type GuideLinks = { base: string; slug: string; trackerId?: string; purchasesId?: string };

/** The text rules (the last post), with the numbers from the rules. Links are wrapped in <> so Discord shows no preview. */
export function guideText(l: GuideLinks, info?: Pick<StoreInfo, "rules">): string {
  const site = `<${l.base}/l/${l.slug}/store>`, calc = `<${l.base}/l/${l.slug}/archetypes>`;
  const ch = (id: string | undefined, name: string) => (id ? `<#${id}>` : `#${name}`);
  const after = [
    "",
    "**Buying and using**",
    `• On the site: the Store page ${site}. OTAs are best done in the archetype calculator ${calc} (tick Store rules).`,
    "• In Discord: `/store buy`, `/store use` and `/store inventory` (link your account with `/connect` first). For an OTA, `/store use` takes `ratings` (like `AWR+4 MCV+3`) and, to share it, `player2` and `ratings2`.",
    "• A use is recorded and waits for an admin to apply it in Madden.",
    "• Refunds: an unused item you bought in the new store (the site, the calculator or `/store buy`) can be given back for what it cost, with the Refund button on the Store page or `/store refund`. Items bought in UnbelievaBoat's own store: ask an admin.",
    `• ${ch(l.trackerId, "store-tracker")} shows everyone's counts; ${ch(l.purchasesId, "store-purchases")} announces each purchase and use.`,
  ].join("\n");
  // a long list of custom limits is cut so that the post still fits in one Discord message
  const before = ["**How the limits work**", ...(info?.rules ?? ruleLines(DEFAULT_CATALOG))].join("\n").slice(0, 1990 - after.length);
  return `${before}\n${after}`;
}

/**
 * Bump this when the guide's layout or wording changes in a way the data doesn't show (a picture drawn differently, a text fixed):
 * it is part of every post's hash, so every post is edited once on the next run and the fix reaches Discord.
 */
export const INFO_VERSION = 2;

const sha = (x: unknown) => createHash("sha1").update(JSON.stringify(x)).digest("hex").slice(0, 16);

/**
 * One hash per post, over exactly what it shows (so the season changing redraws the catalog's limits and the OTA card, not the rest).
 * Nothing is drawn or sent when these equal the saved ones.
 */
export function infoHashes(info: StoreInfo, leagueName: string, links: GuideLinks, version: number = INFO_VERSION): string[] {
  const { groups, ota, otaMaxPlayers, olPositions, caps, allowed, excluded, season } = info;
  return [
    sha({ version, leagueName, season, groups }),
    sha({ version, leagueName, season, ota, otaMaxPlayers, olPositions, caps }),
    sha({ version, leagueName, allowed, excluded, ...(info.ratingsFoot === DEFAULT_FOOT ? {} : { foot: info.ratingsFoot }) }),
    sha({ version, text: guideText(links, info) }),
  ];
}

const tk = (n: number) => `${n.toLocaleString("en-US")}`;
/** Plain-text versions of the pictures, for when one can't be drawn or attached. */
export function partText(part: InfoPart, info: StoreInfo, links: GuideLinks): string {
  if (part === "rules") return guideText(links, info);
  if (part === "catalog") {
    return [`**Store catalog** (Tickets)`, ...info.groups.flatMap((g) => [`__${g.label}__`, ...g.items.map((i) => `${i.label}: ${tk(i.price)} · ${i.limit.main} · ${i.effect}`)])].join("\n").slice(0, 1990);
  }
  if (part === "ota") {
    return [
      "**OTA rules**",
      ...info.ota.map((o) => `${o.label}: ${tk(o.price)} Tickets · ${o.points} points · ${o.perRating == null ? "no cap per rating" : `up to +${o.perRating} per rating`}${o.olOnly ? " · offensive line only" : ""}${o.who ? ` · ${o.who}` : ""}`),
      info.otaMaxPlayers > 1 ? `One OTA can be split across ${info.otaMaxPlayers} players.` : "An OTA goes on one player.",
      `Rating cap by season: ${info.caps.map((c) => `S${c.season} ${c.cap}${c.current ? " (now)" : ""}`).join(", ")}`,
    ].join("\n");
  }
  return [
    "**Ratings an OTA can raise**", info.allowed.map((a) => `${a.code} ${a.name}`).join(", "),
    `**Not allowed**: ${info.excluded.map((a) => `${a.code} ${a.name}`).join(", ")}`,
  ].join("\n").slice(0, 1990);
}
