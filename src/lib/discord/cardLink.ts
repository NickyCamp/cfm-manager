// Signed links to card images (one card, or a pack of cards), so only links the
// bot hands out work: cards can carry members-only art. Signed with a key derived from EA_TOKEN_KEY.
import { createHmac, timingSafeEqual } from "node:crypto";
import { isEmlSlug } from "@/lib/league/emlIncentives";

const LINK_DAYS = 30; // Discord keeps its own copy once shown; this only has to outlast a slow first view.

function sig(slug: string, key: string, exp: number) {
  const k = process.env.EA_TOKEN_KEY?.trim();
  if (!k) throw new Error("EA_TOKEN_KEY is not set.");
  return createHmac("sha256", `discord-card:${k}`).update(`${slug}/${key}/${exp}`).digest("base64url").slice(0, 22);
}
// Links stay the same all day (2026-11-24) so a repeat of the same command gets the picture Vercel
// already drew (the image routes send s-maxage) instead of drawing it again. `v` is the data's
// version (pulledAt, plus anything else shown, like a nickname): a sync or edit gives a new link.
const DAY = 86400;
const expiry = () => (Math.floor(Date.now() / 1000 / DAY) + LINK_DAYS) * DAY;
// CARD_RENDER changes the link whenever the card's drawing or data rules change (2026-12-10: ability tiers),
// so Discord and Vercel don't keep showing the picture they already have for the old link.
const CARD_RENDER = "2026-12-10-ability-tiers";
const ver = (v?: string) => `&v=${createHmac("sha1", "v").update(`${CARD_RENDER}:${v ?? ""}`).digest("base64url").slice(0, 10)}`;

/** side "both": front and back side by side. */
export function cardImageUrl(base: string, slug: string, id: number, side: "front" | "both" = "front", v?: string) {
  const exp = expiry();
  return `${base}/api/discord/card?l=${encodeURIComponent(slug)}&p=${id}&e=${exp}&s=${sig(slug, String(id), exp)}${side === "both" ? "&side=both" : ""}${ver(v)}`;
}

export function packImageUrl(base: string, slug: string, ids: number[], v?: string) {
  const exp = expiry(), key = ids.join("-");
  return `${base}/api/discord/pack?l=${encodeURIComponent(slug)}&p=${key}&e=${exp}&s=${sig(slug, key, exp)}${ver(v)}`;
}

// MATCHUP_RENDER changes the /tws and game-channel links whenever the picture's drawing or layout changes
// (2026-12-15: the rivalry strip), so Discord and Vercel don't keep showing the old picture until the next sync.
const MATCHUP_RENDER = "2026-12-15-rivalry-1";

/** The /tws matchup or box-score picture for one game. v: the data's version (pulledAt). */
export function matchupImageUrl(base: string, slug: string, gameId: number, v?: string) {
  const exp = expiry(), key = `g${gameId}`;
  return `${base}/api/discord/matchup?l=${encodeURIComponent(slug)}&g=${gameId}&e=${exp}&s=${sig(slug, key, exp)}${ver(`${MATCHUP_RENDER}|${v ?? ""}`)}`;
}

/** What a /stats link signs. Without a position group it is the same as before groups existed, so older links still work. */
export const statsLinkKey = (cat: string, teamId?: number, byTeam = false, group?: string) =>
  `s${cat}-${teamId ?? ""}${byTeam ? "-T" : ""}${group ? `-g${group}` : ""}`;

/** The /stats chart: a category, league-wide or one team, optionally one position group (its key). */
export function statsImageUrl(base: string, slug: string, cat: string, teamId?: number, byTeam = false, v?: string, group?: string) {
  const exp = expiry(), key = statsLinkKey(cat, teamId, byTeam, group);
  return `${base}/api/discord/stats?l=${encodeURIComponent(slug)}&c=${cat}${teamId != null ? `&t=${teamId}` : ""}${byTeam ? "&b=t" : ""}${group ? `&g=${encodeURIComponent(group)}` : ""}&e=${exp}&s=${sig(slug, key, exp)}${ver(v)}`;
}

/** key: the player id, or the pack's ids joined with "-". */
export function checkCardLink(slug: string, key: string | number, exp: number, s: string) {
  if (!slug || !key || !exp || exp * 1000 < Date.now()) return false;
  const want = Buffer.from(sig(slug, String(key), exp)), got = Buffer.from(s || "");
  return want.length === got.length && timingSafeEqual(want, got);
}

/** The /amnesty picture for one player. */
export function amnestyImageUrl(base: string, slug: string, playerId: number, v?: string) {
  const exp = expiry(), key = `a${playerId}`;
  return `${base}/api/discord/amnesty?l=${encodeURIComponent(slug)}&p=${playerId}&e=${exp}&s=${sig(slug, key, exp)}${ver(v)}`;
}

/** The /cap player picture (contract and cap situation). */
export function capCardImageUrl(base: string, slug: string, playerId: number, v?: string) {
  const exp = expiry(), key = `cc${playerId}`;
  return `${base}/api/discord/capcard?l=${encodeURIComponent(slug)}&p=${playerId}&e=${exp}&s=${sig(slug, key, exp)}${ver(v)}`;
}

/** The /gamelog (season key "2027" / "nfl-2025") or /yearlog ("career") picture for one player. */
export function logImageUrl(base: string, slug: string, playerId: number, season: string, v?: string) {
  const exp = expiry(), key = `log${playerId}-${season}`;
  return `${base}/api/discord/log?l=${encodeURIComponent(slug)}&p=${playerId}&y=${encodeURIComponent(season)}&e=${exp}&s=${sig(slug, key, exp)}${ver(v)}`;
}

/** The /compare picture: two players, by stats or ratings, a span (season/career/all) and a season key. */
export function compareImageUrl(base: string, slug: string, a: number, b: number, by: string, view: string, season: string, v?: string) {
  const exp = expiry(), key = `cmp${a}-${b}-${by}-${view}-${season}`;
  return `${base}/api/discord/compare?l=${encodeURIComponent(slug)}&a=${a}&b=${b}&m=${by}&w=${view}&y=${encodeURIComponent(season)}&e=${exp}&s=${sig(slug, key, exp)}${ver(v)}`;
}

/** The /players picture. key: playersKey() from playersView.ts (team, group, dev, sort). */
export function playersImageUrl(base: string, slug: string, key: string, v?: string) {
  const exp = expiry();
  return `${base}/api/discord/players?l=${encodeURIComponent(slug)}&k=${encodeURIComponent(key)}&e=${exp}&s=${sig(slug, key, exp)}${ver(v)}`;
}

/** The /expiring picture with no team: the league's top 25. */
export function expiringImageUrl(base: string, slug: string, v?: string) {
  const exp = expiry();
  return `${base}/api/discord/expiring?l=${encodeURIComponent(slug)}&e=${exp}&s=${sig(slug, "expiring", exp)}${ver(v)}`;
}

/** The /power picture: every team, or one team's breakdown. */
export function powerImageUrl(base: string, slug: string, teamId?: number, v?: string) {
  const exp = expiry(), key = `pw${teamId ?? ""}`;
  return `${base}/api/discord/power?l=${encodeURIComponent(slug)}${teamId != null ? `&t=${teamId}` : ""}&e=${exp}&s=${sig(slug, key, exp)}${ver(v)}`;
}

// STANDINGS_RENDER changes the /standings and /playoffs links whenever their drawing or layout changes
// (2026-12-15: first pictures), so Discord and Vercel don't keep showing the old picture until the next sync.
const STANDINGS_RENDER = "2026-12-15-pictures-1";

/** The /standings picture. v: the data's version (pulledAt). */
export function standingsImageUrl(base: string, slug: string, v?: string) {
  const exp = expiry();
  return `${base}/api/discord/standings?l=${encodeURIComponent(slug)}&e=${exp}&s=${sig(slug, "stand", exp)}${ver(`${STANDINGS_RENDER}|${v ?? ""}`)}`;
}

/** The /playoffs picture. v: the data's version (pulledAt). */
export function playoffsImageUrl(base: string, slug: string, v?: string) {
  const exp = expiry();
  return `${base}/api/discord/playoffs?l=${encodeURIComponent(slug)}&e=${exp}&s=${sig(slug, "poff", exp)}${ver(`${STANDINGS_RENDER}|${v ?? ""}`)}`;
}

// DRAFT_RENDER changes the /draftorder link whenever its drawing or layout changes (2026-12-17: first picture).
const DRAFT_RENDER = "2026-12-17-draftorder-1";

/** The /draftorder picture. v: the data's version (pulledAt) and ownersKey() of who holds the picks, so a newly approved trade changes the link. */
export function draftOrderImageUrl(base: string, slug: string, v?: string) {
  const exp = expiry();
  return `${base}/api/discord/draftorder?l=${encodeURIComponent(slug)}&e=${exp}&s=${sig(slug, "draft", exp)}${ver(`${DRAFT_RENDER}|${v ?? ""}`)}`;
}

/** What a /playabilityrec link signs: the player and the scheme, so neither can be swapped on a signed link. */
export const abilityRecLinkKey = (playerId: number, scheme: string) => `ar${playerId}-${scheme}`;
// ABILITY_REC_RENDER changes the link whenever the chart's drawing or layout changes (2026-12-14: first chart).
// 2026-12-14: team lineup pictures added; picks changed (links between players), a special teams part, larger change words.
const ABILITY_REC_RENDER = "2026-12-14-chart-2";
// EML's player chart lost its Store rows (2026-12-27): new links there, so Discord doesn't keep the old picture.
// NCL's links are unchanged.
const playerChartRender = (slug: string) => (isEmlSlug(slug) ? `${ABILITY_REC_RENDER}|eml-no-store` : ABILITY_REC_RENDER);

/** The /playabilityrec chart for one player and scheme. v: abilityRecVersion() (league data, rules, meta sources, nicknames). */
export function abilityRecImageUrl(base: string, slug: string, playerId: number, scheme: string, v?: string) {
  const exp = expiry(), key = abilityRecLinkKey(playerId, scheme);
  return `${base}/api/discord/abilityrec?l=${encodeURIComponent(slug)}&p=${playerId}&m=${encodeURIComponent(scheme)}&e=${exp}&s=${sig(slug, key, exp)}${ver(`${playerChartRender(slug)}|${v ?? ""}`)}`;
}

/**
 * What a /playabilityrec team link signs: the team, what is shown (the `show` word), the scheme and which picture
 * ("all", or "off" / "def" / "st" when the whole team is several pictures), so none of them can be swapped on a signed link.
 */
export const abilityRecLineupLinkKey = (teamId: number, show: string, scheme: string, part: string) => `arl${teamId}-${show}-${scheme}-${part}`;

/** The /playabilityrec lineup picture for one team, what it shows, the scheme and the picture. v: abilityRecVersion(). */
export function abilityRecLineupImageUrl(base: string, slug: string, teamId: number, show: string, scheme: string, part: string, v?: string) {
  const exp = expiry(), key = abilityRecLineupLinkKey(teamId, show, scheme, part);
  return `${base}/api/discord/abilityrec?l=${encodeURIComponent(slug)}&t=${teamId}&g=${encodeURIComponent(show)}&m=${encodeURIComponent(scheme)}&u=${encodeURIComponent(part)}&e=${exp}&s=${sig(slug, key, exp)}${ver(`${ABILITY_REC_RENDER}|${v ?? ""}`)}`;
}
