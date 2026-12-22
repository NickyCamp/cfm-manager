// The store guide (#store-guide, top of the Store category): the catalog, the OTA rules and the allowed ratings, built from the code that
// judges them (items.ts, rules.ts, eligibility.ts), never typed in again here. A price, a limit or a rule changed there changes the guide.
// Pure: no Discord, no database. The pictures are drawn from this (src/lib/discord/storeInfoImage.tsx) and posted by
// src/lib/discord/storeInfo.ts, which draws again only when a part's hash changes.
import { createHash } from "node:crypto";
import { BULKING_EFFECT, DEV_NAMES, DEV_RULES, STEROID_SHORT } from "./eligibility";
import { DEV_CAP_ITEMS, GROUPS, ITEM_BY_KEY, ITEMS, ONE_PER_CYCLE, ONE_PER_SEASON, type GroupKey } from "./items";
import { CYCLE_LIMIT, OL_POSITIONS, OTA_ATTRIBUTES, OTA_EXCLUDED, OTA_MAX_PLAYERS, OTA_RULES, OTA_SEASON_CAPS, seasonGroups, type OtaKey } from "./rules";
import { DEFAULT_CATALOG } from "./catalogDoc/defaults";
import { devLimit, limitValue } from "./catalogDoc/lookup";
import type { Catalog, CatalogLimit } from "./catalogDoc/types";

/** The posts in #store-guide, top to bottom: three pictures and the text rules. */
export const INFO_PARTS = ["catalog", "ota", "ratings", "rules"] as const;
export type InfoPart = (typeof INFO_PARTS)[number];

export type InfoLimit = { main: string; sub?: string };
export type InfoItem = { key: string; label: string; price: number; limit: InfoLimit; effect: string };
export type StoreInfo = {
  /** The current season (0 before the first starts). */
  season: number;
  groups: { key: GroupKey; label: string; items: InfoItem[] }[];
  ota: { key: OtaKey; label: string; price: number; points: number; perRating: number | null; olOnly: boolean }[];
  otaMaxPlayers: number;
  olPositions: string[];
  /** Season → the highest an OTA takes a rating; `current`: the season it is now. */
  caps: { season: number; cap: number; current: boolean }[];
  allowed: { code: string; name: string }[];
  excluded: { code: string; name: string }[];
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

/** What each item does, in a few words (the numbers come from the rules; the rest is the item's own `description`). Dev upgrades say from and to. */
function effectOf(key: string): string {
  const dev = DEV_RULES[key];
  if (dev) return `${DEV_NAMES[dev.from]} to ${DEV_NAMES[dev.to]}`;
  if (key === "bulking") return BULKING_EFFECT;
  if (key === "steroid") return Object.values(STEROID_SHORT).join(" or ");
  const ota = OTA_RULES[key as OtaKey];
  if (ota) return `${ota.points} rating points${ota.perAttribute == null ? ", no cap per rating" : `, up to +${ota.perAttribute} each`}`;
  return ITEM_BY_KEY.get(key)?.description ?? "";
}

function limitOf(key: string, season: number): InfoLimit {
  if (ONE_PER_SEASON.includes(key)) return { main: `${seasonGroups(Math.max(season, 1)).find((g) => g.keys.includes(key))?.limit ?? 1} per season` };
  if (DEV_CAP_ITEMS.includes(key)) return { main: devCapText(season), sub: "SS/XF limit = the season number" };
  if (ONE_PER_CYCLE.includes(key)) return { main: `${CYCLE_LIMIT} per cycle`, sub: "50% and 100% amnesty share it" };
  if (key === "ns" || key === "ns_ol") return { main: "No limit", sub: "not in the SS/XF limit" };
  return { main: "No limit" };
}

/** Everything the guide's pictures show, for `season` (the current one; 0 before the first starts). */
export function buildStoreInfo(season: number): StoreInfo {
  const s = Math.max(0, Math.floor(season) || 0);
  return {
    season: s,
    groups: GROUPS.map((g) => ({
      key: g.key, label: g.label,
      items: ITEMS.filter((i) => i.group === g.key).map((i) => ({ key: i.key, label: i.label, price: i.price, limit: limitOf(i.key, s), effect: effectOf(i.key) })),
    })).filter((g) => g.items.length),
    ota: (Object.keys(OTA_RULES) as OtaKey[]).map((key) => ({ key, label: ITEMS.find((i) => i.key === key)?.label ?? key, price: ITEMS.find((i) => i.key === key)?.price ?? 0, points: OTA_RULES[key].points, perRating: OTA_RULES[key].perAttribute, olOnly: OTA_RULES[key].olOnly })),
    otaMaxPlayers: OTA_MAX_PLAYERS,
    olPositions: OL_POSITIONS.filter((p) => p !== "OL"),
    // seasons past the last one in the table keep its cap, so the last tile is the current one from then on
    caps: OTA_SEASON_CAPS.map((cap, i) => ({ season: i + 1, cap, current: s >= 1 && Math.min(s, OTA_SEASON_CAPS.length) === i + 1 })),
    allowed: Object.entries(OTA_ATTRIBUTES).map(([code, name]) => ({ code, name })),
    excluded: Object.entries(OTA_EXCLUDED).map(([code, name]) => ({ code, name })),
  };
}

/** Where the text rules point: the site and the channels. Any of the channels may be unknown. */
export type GuideLinks = { base: string; slug: string; trackerId?: string; purchasesId?: string };

/** The text rules (the last post), with the numbers from the rules. Links are wrapped in <> so Discord shows no preview. */
export function guideText(l: GuideLinks): string {
  const site = `<${l.base}/l/${l.slug}/store>`, calc = `<${l.base}/l/${l.slug}/archetypes>`;
  const ch = (id: string | undefined, name: string) => (id ? `<#${id}>` : `#${name}`);
  return [
    "**How the limits work**",
    "• Limits count **uses**, not purchases: they are judged when an item is used, so buying early and holding it is fine.",
    "• A use on a season's start day counts for the previous season while that season still has room under its limit.",
    "• Amnesty is 1 per cycle: you can't buy a second one while you hold one or have already used one this cycle.",
    "",
    "**Buying and using**",
    `• On the site: the Store page ${site}. OTAs are best done in the archetype calculator ${calc} (tick Store rules).`,
    "• In Discord: `/store buy`, `/store use` and `/store inventory` (link your account with `/connect` first). For an OTA, `/store use` takes `ratings` (like `AWR+4 MCV+3`) and, to share it, `player2` and `ratings2`.",
    "• A use is recorded and waits for an admin to apply it in Madden.",
    "• Refunds: an unused item you bought in the new store (the site, the calculator or `/store buy`) can be given back for what it cost, with the Refund button on the Store page or `/store refund`. Items bought in UnbelievaBoat's own store: ask an admin.",
    `• ${ch(l.trackerId, "store-tracker")} shows everyone's counts; ${ch(l.purchasesId, "store-purchases")} announces each purchase and use.`,
  ].join("\n");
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
    sha({ version, leagueName, allowed, excluded }),
    sha({ version, text: guideText(links) }),
  ];
}

const tk = (n: number) => `${n.toLocaleString("en-US")}`;
/** Plain-text versions of the pictures, for when one can't be drawn or attached. */
export function partText(part: InfoPart, info: StoreInfo, links: GuideLinks): string {
  if (part === "rules") return guideText(links);
  if (part === "catalog") {
    return [`**Store catalog** (Tickets)`, ...info.groups.flatMap((g) => [`__${g.label}__`, ...g.items.map((i) => `${i.label}: ${tk(i.price)} · ${i.limit.main} · ${i.effect}`)])].join("\n").slice(0, 1990);
  }
  if (part === "ota") {
    return [
      "**OTA rules**",
      ...info.ota.map((o) => `${o.label}: ${tk(o.price)} Tickets · ${o.points} points · ${o.perRating == null ? "no cap per rating" : `up to +${o.perRating} per rating`}${o.olOnly ? " · offensive line only" : ""}`),
      `One OTA can be split across ${info.otaMaxPlayers} players.`,
      `Rating cap by season: ${info.caps.map((c) => `S${c.season} ${c.cap}${c.current ? " (now)" : ""}`).join(", ")}`,
    ].join("\n");
  }
  return [
    "**Ratings an OTA can raise**", info.allowed.map((a) => `${a.code} ${a.name}`).join(", "),
    `**Not allowed**: ${info.excluded.map((a) => `${a.code} ${a.name}`).join(", ")}`,
  ].join("\n").slice(0, 1990);
}
