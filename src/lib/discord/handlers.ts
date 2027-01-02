// What each slash command answers. Everything reads the same league data file
// and helpers the website uses, so the bot and the site always agree.
import { getLeagueDataWithNicknames as getLeagueData } from "@/lib/nicknameStore";
import { forgetLeagueData, getLeagueHistory, leagueHasNoData, pastYears } from "@/lib/league/load";
import { leagueShort, playerSeasons, seasonKey, seasonLabel, seasonLog, seasonRow, seasonsWithGames, totalsText, type SeasonRow } from "@/lib/league/playerSeasons";
import { realSeasonList } from "@/lib/league/realStats";
import type { Game, LeagueData, Player, Team } from "@/lib/league/types";
import { devMark, devName, loadDevEmojis } from "@/lib/discord/devEmoji";
import { loadPickLedger } from "@/lib/league/pickLedgerLoad";
import { ownersKey, picksGone, teamPicks, type PickLedger } from "@/lib/league/picks";
import { nextDraftYear } from "@/lib/league/derive";
import {
  capSeason,
  capYears, fullName, gamesForWeek, inferredDeadCap, record, seasonTotals, streakText,
  teamCapProjection, teamPlayers, weekTitle, defaultScoresWeek,
} from "@/lib/league/derive";
import { capSpace, capUnknown, money } from "@/lib/league/format";
import { projectPlayer, projectionNote } from "@/lib/league/projection";
import { leagueCap } from "@/lib/league/cap";
import { playoffPicture, recText } from "@/lib/league/playoffs";
import { askCapHits, recommend } from "@/lib/league/recommend";
import { askCapFor, expiringAsks, expiringPlayers, expiringView, marketOf } from "./expiringView";
import { standInArt } from "@/lib/league/headshots";
import { abilityRecImageUrl, abilityRecLineupImageUrl, amnestyImageUrl, capCardImageUrl, cardImageUrl, compareImageUrl, draftOrderImageUrl, expiringImageUrl, logImageUrl, matchupImageUrl, packImageUrl, playersImageUrl, playoffsImageUrl, powerImageUrl, standingsImageUrl, statsImageUrl } from "./cardLink";
import { getPowerRankings } from "../league/power-load";
import { renderPower, renderPowerTeam } from "./powerImage";
import { attached, abilityRecInputs, cardPicture, draftOrderOwners, draftOrderPicture, drawPng, matchupPicture, packPicture } from "./pictures";
import { renderGameLog, renderYearLog } from "./logImage";
import { renderCompare } from "./compareImage";
import { renderStats, renderTeamStats } from "./statsImage";
import { renderAmnesty } from "./amnestyImage";
import { renderCapCard } from "./capCardImage";
import { capCardView, ordinal, savedText, splitText, type CapCardView, type CapMove } from "./capCardView";
import { renderExpiring, renderPlayers } from "./playersImage";
import { abilityRecMetrics, renderAbilityRec } from "./abilityRecImage";
import { lineupPictures, renderLineupRec } from "./lineupRecImage";
import { PLAYOFF_LEGEND, playoffsTitle, renderPlayoffs, renderStandings } from "./standingsImage";
import { renderBetBoard } from "./betBoardImage";
import { getGameStakes, type GameStakes } from "@/lib/gameStakesLoad";
import { stakesEmbed } from "./stakes";
import { abilityRecModel, abilityRecVersion, parseSchemeChoice, playerAbilityRecEmbed } from "./abilityRec";
import { abilityRecRequest, BAD_SHOW_TEXT, lineupRecEmbeds, lineupRecModel, NO_REQUEST_TEXT } from "./lineupRec";
import { lineupFilterParam } from "@/lib/league/lineupView";
import { describeBet, getBetBoard, getMySettledBets, type MySettled } from "@/lib/betBoardLoad";
import { fmtAmt, losers, unitName, type BetBoard, type BoardSort } from "@/lib/league/betBoard";
import { findPerson, getRivalries } from "../league/rivalry-load";
import { headToHead, recText as rRec, simText, vsEveryone, type RivalPerson } from "../league/rivalry";
import { renderRivalry, weekText } from "./rivalryImage";
import { ODDS, PACK_SIZE, RARITY, cardPoints, luckLabel, openPack, packHits, type PackUser, type TopPack } from "./packs";
import { loadPackStats, recordPack } from "./packStore";
import { DISCORD_POS_GROUPS, findSortRating, sortRankWord, sortRatingChoices, type DiscordPosGroup, type PlayerSort } from "./posGroups";
import { rookiesEmbed } from "./rookies";
import { draftChannelsCmd, setDraftDate } from "./draft";
import { draftSyncCmd } from "./draftSync";
import { frenzyChannelsCmd, frenzySyncCmd } from "./frenzySync";
import { playersKey, playersView, type PlayersQuery, type PlayersView } from "./playersView";
import { comparePlayers, seasonKeyFor, type CompareBy, type CompareView } from "./compare";
import { resolveStatCat, statCatChoices, statLeaders, type StatCat } from "./stats";
import { pickFact, playerFacts, remember, teamFacts } from "./funfacts";
import { mergeQuips, resolveQuipsWild, type QuipMemory } from "./factFormat";
import { randomInt } from "node:crypto";
import { currentGame, edges, gameInWeek, gameLeaders, gameTable, sideTable, teamStats, weekIndex } from "./matchup";
import { amnestyMoney, amnestyPlan, amnestyRecipe } from "@/lib/league/amnesty";
import { amnestyInput, buildAmnestyData } from "@/lib/league/amnestyData";
import { ALERT_EVENTS, BRAND, EPHEMERAL, MAX_VIDEO_BYTES, appOwnerIds, clip, hexColor, postToChannel, type AlertEvent, type Embed, type FileUpload, type Message } from "./api";
import { supabaseAdmin } from "@/lib/supabase/server";
import { betCaps, cancelValue, closeTimes, closeTimeOf, closeTimesStrict, KICKOFF_UNREAD, economyOf, isCommissioner, isFutures, isMember, fmtET, kickoffPermission, kickoffRemoveProblem, marketsForDiscord, marketsShared, memberNames, clearCloseTime, setCloseTime, teamsOfUser, ticketsAvailable, verifyKickoff, verifiedRemoveProblem, prizeState, voidGameBets, voidPlayerPropBets, saveSuspension } from "@/lib/marketStore";
import { marketBook, priceIndex, withAwardPlayers } from "@/lib/league/markets";
import { booksOf, DEFAULT_PRIZE_RULES, gameIdOf, marketModeOf, openPrizeBooks, PRIZE_CURVES, PRIZE_STEP, PRIZE_UNIT, prizeBook, prizeFor, prizeRulesOf, prizeThreshold, rulesForBook, rulesForWeek, type PrizeCurve } from "@/lib/marketMode";
import { kickoffProblem, parseKickoff, parseKickoffDate, parseKickoffPast, parseKickoffPastDate, teamGameThisWeek, TIMEZONES } from "@/lib/kickoff";
import { bookKey, discordOfUser, LINK_UNREAD, makeLinkToken, ticketsConfig, userForDiscord } from "@/lib/tickets";
import { refreshMarketGuide, postPayoutsNow, rebuildMarketChannels, refreshGame, syncMarketChannels, marketGameOfChannel } from "./marketChannels";
import { isLeagueAdmin, notAdmin } from "./admin";
import { activeFloater, addFloater, isFloater, leagueFloaters, removeFloater } from "@/lib/floaters";
import { discordStreams, parseLink, writeDiscordStream, writeStreamLink } from "@/lib/streamStore";
import { activeLinks, liveStatus, PLATFORM_NAME, streamUrl, type LiveInfo, type StreamLink } from "@/lib/streams";
import { AUDIT_KINDS, auditMessage, runAudit, type AuditKind } from "./audit";
import { NOT_CHECKED } from "@/lib/league/audit";
import { auditChannelsCmd, postAudit, type AuditChannelsState } from "./auditChannels";
import { hasLongSnapperMoves, hasRenames, longSnapperPlayers, rookieNamePlayers } from "@/lib/league/longSnapper";
import { rulesFrom } from "@/lib/league/rules";
import { rulesChoices, rulesCmd } from "./rulesCommand";
import { updateLeagueSettings } from "@/lib/leagueSettings";
import { refreshGameChannelMessage, removeGameChannels, syncGameChannels } from "./gameChannels";
import { gameOfChannel, removeForce, setChoices, setForce, setGameChoicesFast } from "./forceResult";
import { cpuGameCmd } from "./cpuGame";
import { after } from "next/server";
import { activityChannelsCmd } from "./activity";
import { storeTrackerCmd } from "./storeTracker";
import { realEnv as storeEnv, storeAutocomplete, storeCmd } from "./storeCommands";
import { redemptionChannelsCmd } from "./redemptionChannels";
import { isWheelCommand, wheelChoices, wheelCmd } from "./wheelCommands";
import { redemptionEventChoices, redemptionUpdateCmd } from "./redemptionCommands";
import { alertEventChoices, redeemAlertCmd } from "./redeemAlert";
import { realEnv as redeemEnv, redeemAutocomplete, redeemCmd } from "./redeemCommands";
import { freeMissCmd } from "./freeMiss";
import { tradeChannelsCmd } from "./tradeChannels";
import { txChannelsCmd } from "./txChannels";
import { packChannelProblem, packChannelsCmd } from "./packChannels";
import { tradeBuilderStart } from "./tradeBuilder";
import { blockStateOf, setManualBlock, tradeBlockEmbed } from "./tradeBlock";
import { MANUAL_COOLDOWN_MS, requestSync, waitForRun } from "@/lib/sync";
import { supabaseAdmin as admin2 } from "@/lib/supabase/server";
import { clearMarketChannels, discordOf, leagueBySlug, leagueForGuild, leagueForUser, leaguesForDiscordUser, setDiscord, setUserLeague, type LinkedLeague } from "./links";

/** How many players/teams /funfact remembers recent facts for, per league. */
const FUNFACT_SUBJECTS = 80;

type Option = { name: string; type: number; value?: string | number | boolean; focused?: boolean; options?: Option[] };
export type Interaction = {
  type: number;
  id: string;
  application_id: string;
  token: string;
  guild_id?: string;
  member?: { user: { id: string; username: string; global_name?: string | null }; permissions?: string; roles?: string[] };
  user?: { id: string; username: string; global_name?: string | null };   // set instead of member in DMs
  context?: number;                           // 0 server, 1 bot DM, 2 group DM / other DM
  channel_id?: string;
  channel?: { id: string; type: number; parent_id?: string | null };
  forced?: LinkedLeague;                      // set by /league: run the command for this league instead
  data?: { name: string; options?: Option[]; resolved?: { attachments?: Record<string, { url: string; filename: string; size: number; content_type?: string }>; users?: Record<string, { id: string; username: string; global_name?: string | null; bot?: boolean }>; members?: Record<string, { nick?: string | null }> } };
};

const userId = (i: Interaction) => i.member?.user.id || i.user?.id || "";

/** The server's league if this server is linked, otherwise the person's own league (/myleague). */
async function resolveLeague(i: Interaction): Promise<{ lg: LinkedLeague; via: "server" | "user" } | null> {
  if (i.forced) return { lg: i.forced, via: "user" };
  if (i.guild_id) {
    const lg = await leagueForGuild(i.guild_id);
    if (lg) return { lg, via: "server" };
  }
  const uid = userId(i);
  const lg = uid ? await leagueForUser(uid) : null;
  return lg ? { lg, via: "user" } : null;
}

/** /audit has subcommands: their options sit one level down. Lift them up and keep the subcommand's name. */
function flattenSub(i: Interaction): Interaction & { sub?: string } {
  const s = i.data?.options?.[0];
  if (!i.data || s?.type !== 1) return i;
  return { ...i, sub: s.name, data: { ...i.data, options: s.options || [] } };
}

const opt = (i: Interaction, name: string) => i.data?.options?.find((o) => o.name === name)?.value;
const reply = (text: string, ephemeral = true): Message => ({ content: text, flags: ephemeral ? EPHEMERAL : undefined });
const MANAGE_SERVER = BigInt(1 << 5), ADMIN = BigInt(1 << 3);
const canManage = (i: Interaction) => {
  const p = BigInt(i.member?.permissions || "0");
  return (p & MANAGE_SERVER) !== BigInt(0) || (p & ADMIN) !== BigInt(0);
};

// ---------- lookups ----------

const norm = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9 ]/g, "").trim();

function searchPlayers(d: LeagueData, q: string, limit = 25): Player[] {
  const n = norm(q);
  const live = d.players.filter((p) => !p.gone);
  if (!n) return [...live].sort((a, b) => b.ovr - a.ovr).slice(0, limit);
  const scored = live.flatMap((p) => {
    const full = norm(`${p.first} ${p.last}`), last = norm(p.last), nick = p.nick ? norm(p.nick) : "";
    const s = full === n || (nick && nick === n) ? 0 : last === n ? 1 : full.startsWith(n) || (nick && nick.startsWith(n)) ? 2 : last.startsWith(n) ? 3 : full.includes(n) || (nick && nick.includes(n)) ? 4 : -1;
    return s < 0 ? [] : [{ p, s }];
  });
  return scored.sort((a, b) => a.s - b.s || b.p.ovr - a.p.ovr).slice(0, limit).map((x) => x.p);
}

function findPlayer(d: LeagueData, value: unknown): Player | undefined {
  const s = String(value ?? "");
  if (/^\d+$/.test(s)) {
    const byId = d.players.find((p) => String(p.id) === s);
    if (byId) return byId;
  }
  return searchPlayers(d, s, 1)[0];
}

function findTeam(d: LeagueData, value: unknown): Team | undefined {
  const n = norm(String(value ?? ""));
  if (!n) return undefined;
  return d.teams.find((t) => String(t.id) === n)
    || d.teams.find((t) => norm(t.abbr) === n || norm(t.name) === n || norm(t.city) === n || norm(`${t.city} ${t.name}`) === n)
    || d.teams.find((t) => norm(`${t.city} ${t.name} ${t.abbr}`).includes(n));
}

const teamOf = (d: LeagueData, id: number) => d.teams.find((t) => t.id === id);
const teamLabel = (t: Team | undefined) => (t ? `${t.city} ${t.name}` : "Free agent");

// ---------- /gamelog, /yearlog (Nick, 2026-11-24) ----------

/** The year box: this league's seasons (current + kept past ones), then his real NFL seasons. Cheap: no stat files. */
async function gamelogYears(lg: LinkedLeague, d: LeagueData, player: unknown, q: string) {
  const p = player ? findPlayer(d, player) : undefined;
  const league = leagueShort(lg.name, lg.slug);
  const years = [d.season.year, ...(await pastYears(lg.slug, d))];
  const out = years.map((y) => ({ name: `${y} ${league}`, value: String(y) }));
  if (p) for (const y of realSeasonList(p)) out.push({ name: `${y} NFL (real games)`, value: `nfl-${y}` });
  const n = norm(q);
  return out.filter((c) => !n || norm(c.name).includes(n)).slice(0, 25);
}

const shortWeek = (w: string) => w.replace(/^Preseason Week /, "Pre ").replace(/^Week /, "Wk ").replace("Conference Championship", "Conf").replace("Conference", "Conf");
const MAX_DESC = 3900;

/** Fits lines into an embed description, noting how many were left off. */
function fitLines(lines: string[]) {
  const out: string[] = [];
  let len = 0;
  for (const [k, l] of lines.entries()) {
    if (len + l.length + 1 > MAX_DESC) { out.push(`…and ${lines.length - k} more on the site`); break; }
    out.push(l);
    len += l.length + 1;
  }
  return out.join("\n");
}

async function gameLogCmd(lg: LinkedLeague, d: LeagueData, p: Player, year: unknown, url: (path?: string) => string, footer: Embed["footer"], base?: string): Promise<Message> {
  const seasons = await playerSeasons(lg.slug, d, p);
  const league = leagueShort(lg.name, lg.slug);
  const want = String(year ?? "").trim().toLowerCase();
  const withGames = seasonsWithGames(seasons, p);
  // A typed or /league year: a league season with that year first, else his real NFL season.
  const s = want
    ? seasons.find((x) => seasonKey(x) === want) ?? seasons.find((x) => seasonKey(x) === `nfl-${want.replace(/\D/g, "")}`)
      ?? seasons.find((x) => String(x.year) === want.replace(/\D/g, ""))
    : withGames[0];
  const t = teamOf(d, p.team);
  const others = withGames.map((x) => seasonLabel(x, league)).join(", ");
  if (!s || !withGames.includes(s)) {
    return reply(`${fullName(p)} has no games logged${want ? ` in ${want.startsWith("nfl-") ? `${want.slice(4)} NFL` : want}` : ""}.${others ? ` Seasons with games: ${others}.` : ""}`);
  }
  const log = seasonLog(s, p);
  const row = seasonRow(s, p);
  const head = [
    row ? `**Regular season:** ${row.t.gp} GP${row.team ? ` (${row.team})` : ""} · ${totalsText(row.t)}` : "",
    s.kind === "nfl" ? "_Real NFL games (nflverse)._" : s.d.partialStats ? `_${s.d.partialStats}_` : "",
    "",
  ].filter((x, k) => x || k === 2);
  const lines = log.map((r) => `**${shortWeek(r.week)}** ${r.opp} · ${r.result}${r.simmed ? " (sim)" : ""} · ${r.line}`);
  const otherSeasons = withGames.filter((x) => x !== s).map((x) => seasonLabel(x, league));
  // The picture (logImage.tsx), drawn here and attached; the text version stays for tests and if there's no base URL.
  if (base) {
    const file = await drawPng(() => renderGameLog(d, p, s, league), "gamelog.png");
    return { file, embeds: [{
      title: `${fullName(p)} · ${seasonLabel(s, league)} game log`,
      url: url(`/players/${p.id}?tab=log&season=${seasonKey(s)}`),
      color: hexColor(t?.primary),
      description: otherSeasons.length ? `Other seasons: ${otherSeasons.join(", ")}` : undefined,
      image: { url: attached(file, () => logImageUrl(base, lg.slug, p.id, seasonKey(s), d.pulledAt)) },
      footer,
    }] };
  }
  return { embeds: [{
    title: `${fullName(p)} · ${seasonLabel(s, league)} game log`,
    url: url(`/players/${p.id}?tab=log&season=${seasonKey(s)}`),
    color: hexColor(t?.primary),
    description: fitLines([...head, ...lines]),
    footer: { text: `${footer?.text ?? ""}${withGames.length > 1 ? ` · other seasons: ${withGames.filter((x) => x !== s).map((x) => seasonLabel(x, league)).join(", ")}` : ""}`.slice(0, 2000) },
  }] };
}

async function yearLogCmd(lg: LinkedLeague, d: LeagueData, p: Player, url: (path?: string) => string, footer: Embed["footer"], base?: string): Promise<Message> {
  const seasons = await playerSeasons(lg.slug, d, p);
  const league = leagueShort(lg.name, lg.slug);
  const rows = seasons.map((s) => seasonRow(s, p)).filter((r): r is SeasonRow => Boolean(r));
  if (!rows.length) return reply(`${fullName(p)} has no regular-season games logged yet.`);
  const t = teamOf(d, p.team);
  if (base) {
    const file = await drawPng(() => renderYearLog(d, p, seasons, league), "yearlog.png");
    return { file, embeds: [{
      title: `${fullName(p)} · stats by year`,
      url: url(`/players/${p.id}?tab=log`),
      color: hexColor(t?.primary),
      description: "Use `/gamelog` for any season's games.",
      image: { url: attached(file, () => logImageUrl(base, lg.slug, p.id, "career", d.pulledAt)) },
      footer,
    }] };
  }
  const lines = rows.flatMap((r) => [
    `**${seasonLabel(r.s, league)}**${r.team ? ` · ${r.team}` : ""} · ${r.t.gp} GP${r.note ? " · _partial season_" : ""}`,
    totalsText(r.t),
    "",
  ]);
  return { embeds: [{
    title: `${fullName(p)} · stats by year`,
    url: url(`/players/${p.id}?tab=log`),
    color: hexColor(t?.primary),
    description: fitLines([`_Regular season. ${league} seasons first, then real NFL seasons. \`/gamelog\` for any season's games._`, "", ...lines]),
    footer,
  }] };
}

// ---------- /compare (Nick, 2026-11-28) ----------

/** The year box: this league's seasons, then the real NFL seasons either player has. */
async function compareYears(lg: LinkedLeague, d: LeagueData, p1: unknown, p2: unknown, q: string) {
  const league = leagueShort(lg.name, lg.slug);
  const years = [d.season.year, ...(await pastYears(lg.slug, d))];
  const out = years.map((y) => ({ name: `${y} ${league}`, value: String(y) }));
  const players = [p1, p2].map((x) => (x ? findPlayer(d, x) : undefined)).filter((p): p is Player => Boolean(p));
  const nfl = [...new Set(players.flatMap((p) => realSeasonList(p)))].sort((a, b) => b - a);
  for (const y of nfl) out.push({ name: `${y} NFL (real games)`, value: `nfl-${y}` });
  const n = norm(q);
  return out.filter((c) => !n || norm(c.name).includes(n)).slice(0, 25);
}

async function compareCmd(i: Interaction, lg: LinkedLeague, d: LeagueData, url: (path?: string) => string, footer: Embed["footer"], base: string): Promise<Message> {
  const a = findPlayer(d, opt(i, "player1")), b = findPlayer(d, opt(i, "player2"));
  if (!a || !b) return reply(`No player by that name${!a && !b ? " (either box)" : ""}. Pick both from the list as you type.`);
  if (a.id === b.id) return reply("Pick two different players.");
  const by: CompareBy = opt(i, "by") === "ratings" ? "ratings" : "stats";
  const year = String(opt(i, "year") ?? "").trim() || undefined;
  // A year with no stats choice means that season; totals ignore the year.
  const view = (["season", "career", "all"].includes(String(opt(i, "stats"))) ? opt(i, "stats") : "season") as CompareView;
  const league = leagueShort(lg.name, lg.slug);
  let key = String(d.season.year);
  if (by === "stats" && view === "season" && year) {
    const [sa, sb] = await Promise.all([playerSeasons(lg.slug, d, a), playerSeasons(lg.slug, d, b)]);
    const k = seasonKeyFor(d, sa, sb, year);
    if (!k) return reply(`Neither player has a ${year} season. League seasons: ${[d.season.year, ...(await pastYears(lg.slug, d))].join(", ")}; real NFL seasons run 2004-2025.`);
    key = k;
  }
  const c = await comparePlayers(lg.slug, d, league, a, b, by, view, key);
  if (typeof c === "string") return reply(c);
  const ta = teamOf(d, a.team), tb = teamOf(d, b.team);
  const [ea, eb] = c.edges;
  const lead = ea === eb ? `Even: ${ea} rows each` : `**${ea > eb ? fullName(a) : fullName(b)}** wins ${Math.max(ea, eb)} rows to ${Math.min(ea, eb)}`;
  const ignored = by === "stats" && view !== "season" && year ? ` · year ignored for totals` : by === "ratings" && (year || opt(i, "stats")) ? " · stats options ignored for ratings" : "";
  const file = await drawPng(() => renderCompare(lg.slug, d, a, b, c), "compare.png");
  return { file, embeds: [{
    title: `${fullName(a)} vs ${fullName(b)}`,
    color: hexColor((ea >= eb ? ta : tb)?.primary),
    description: [
      `[${fullName(a)}](${url(`/players/${a.id}`)}) · ${a.pos} · ${ta?.abbr ?? "FA"}  vs  [${fullName(b)}](${url(`/players/${b.id}`)}) · ${b.pos} · ${tb?.abbr ?? "FA"}`,
      `${c.title} · ${lead}${ignored}`,
    ].join("\n"),
    image: { url: attached(file, () => compareImageUrl(base, lg.slug, a.id, b.id, by, by === "ratings" ? "season" : view, key, `${d.pulledAt}|${a.nick ?? ""}|${b.nick ?? ""}`)) },
    footer,
  }] };
}

// /power (Nick, 2026-12-07): power rankings as a picture; a team gets its breakdown.
async function powerCmd(i: Interaction, lg: LinkedLeague, d: LeagueData, url: (path?: string) => string, footer: Embed["footer"], base: string): Promise<Message> {
  const v = opt(i, "team");
  const t = v != null && v !== "" ? findTeam(d, v) : undefined;
  if (v != null && v !== "" && !t) return reply("No team by that name.");
  const pr = await getPowerRankings(lg.slug);
  if (!pr) return reply(`${lg.name} hasn't finished its first sync yet.`);
  const hy = pr.historyYears;
  const hist = hy.length ? `history ${hy.length === 1 ? hy[0] : `${hy.at(-1)}–${hy[0]}`}` : "no earlier seasons saved yet";
  const mix = `${pr.weights.current ? `this season ${Math.round(pr.weights.current * 100)}% · ` : ""}${hy.length ? `history ${Math.round(pr.weights.history * 100)}% · ` : ""}roster ${Math.round(pr.weights.roster * 100)}%`;
  const v2 = `${d.pulledAt}|${hy.join(",")}`;
  if (t) {
    const r = pr.rows.find((x) => x.team.id === t.id);
    if (!r) return reply("That team isn't in the rankings.");
    const move = r.prev == null || r.prev === r.rank ? "" : r.prev > r.rank ? ` (up ${r.prev - r.rank})` : ` (down ${r.rank - r.prev})`;
    const file = await drawPng(() => renderPowerTeam(pr, r, lg.name), "power.png");
    return { file, embeds: [{
      title: `Power Rankings: #${r.rank} ${t.city} ${t.name}`, url: url("/power"), color: hexColor(t.primary), footer,
      description: `**${r.score}** power · ${r.tier}${move} · ${pr.year} ${pr.asOf}${r.note ? `\n${r.note}` : ""}`,
      image: { url: file ? "attachment://power.png" : powerImageUrl(base, lg.slug, t.id, v2) },
    }] };
  }
  const top = pr.rows.slice(0, 3).map((r) => `**${r.rank}.** ${r.team.city} ${r.team.name} (${r.score})`).join(" · ");
  const file = await drawPng(() => renderPower(pr, lg.name), "power.png");
  return { file, embeds: [{
    title: `Power Rankings · ${pr.year} ${pr.asOf}`, url: url("/power"), color: BRAND, footer,
    description: `${top}\n-# ${mix} · ${hist} · \`/power team:\` for one team's breakdown`,
    image: { url: file ? "attachment://power.png" : powerImageUrl(base, lg.slug, undefined, v2) },
  }] };
}

// /leaderboard (Nick, 2026-12-08): the betting leaderboard as a chart, sorted by the week's, season's or all-time
// winnings, or the loser board (who's furthest down, then the worst single bets).
async function leaderboardCmd(i: Interaction, lg: LinkedLeague, d: LeagueData, url: (path?: string) => string, footer: Embed["footer"]): Promise<Message> {
  const sort = (["week", "season", "all"].includes(String(opt(i, "sort"))) ? String(opt(i, "sort")) : "week") as BoardSort;
  const loser = opt(i, "board") === "losers";
  const wq = opt(i, "week"), sq = opt(i, "season");
  const week = wq != null && wq !== "" ? weekIndex(Number(wq)) : null;
  const season = sq != null && sq !== "" ? Number(sq) : undefined;
  let b: BetBoard;
  try { b = await getBetBoard({ leagueId: lg.id, slug: lg.slug, d, sort, season, week }); }
  catch (e) { console.error("leaderboard", (e as Error).message); return reply("Couldn't load the betting leaderboard right now. Try again in a minute."); }
  const q = new URLSearchParams({ sort: b.sort, ...(loser ? { board: "losers" } : {}), ...(b.sort !== "all" ? { season: String(b.season) } : {}), ...(b.sort === "week" && b.week != null ? { week: String(b.week + 1) } : {}) });
  const link = url(`/markets/leaderboard?${q}`);
  const list = loser ? losers(b) : b.rows;
  const unit = unitName(b.currency);
  const lines = list.slice(0, 5).map((r, k) => `${loser ? "📉" : ["🥇", "🥈", "🥉"][k] ?? `**${k + 1}.**`} ${r.name}${r.team ? ` (${r.team})` : ""} **${fmtAmt(r.net, b.currency)}**${unit ? ` ${unit}` : ""} · ${r.won}-${r.lost}${r.prize && !loser ? ` · 🏆 ${Math.round(r.prize).toLocaleString("en-US")} Tickets` : ""}`);
  const title = loser ? `Loser Board · ${b.title}` : `${b.sort === "week" ? "Week's" : b.sort === "season" ? "Season's" : "All-time"} winnings · ${b.title}`;
  const empty = !list.length && !(loser && b.worst.length);
  const desc = empty
    ? (loser ? "Nobody is down in this range. 🎉" : "No settled bets in this range yet. Bets count once their game is played and settles (cancelled and voided bets don't count).")
    : `${lines.join("\n")}${loser && b.worst[0] ? `\n💀 Worst bet: ${b.worst[0].name}, ${b.worst[0].pick} (**${fmtAmt(b.worst[0].net, b.currency)}**)` : ""}`;
  const other = `-# \`sort:\` week / season / all years · \`board:Loser board\` · \`week:\` any week`;
  const file = empty ? undefined : await drawPng(() => renderBetBoard(b, lg.name, d.teams, loser), "leaderboard.png");
  return {
    embeds: [{ title, url: link, color: loser ? 0xff4d63 : 0x2fd69c, footer, description: `${desc}\n${other}`, ...(file ? { image: { url: "attachment://leaderboard.png" } } : {}) }],
    ...(file ? { file } : {}),
  };
}

// /stakes (Nick, 2026-12-10): "if you post /stakes in a game chat it pulls that game's wager summary, or you can choose
// a team and week to see past wager summaries for the game involving that team". Public, like the bets themselves.
async function stakesCmd(i: Interaction, lg: LinkedLeague, d: LeagueData, url: (path?: string) => string, footer: Embed["footer"]): Promise<Message> {
  const tv = opt(i, "team"), wq = opt(i, "week");
  const hasTeam = tv != null && tv !== "", hasWeek = wq != null && wq !== "";
  let g: Game | undefined;
  if (hasTeam) {
    const t = findTeam(d, tv);
    if (!t) return reply("No team by that name.");
    let stage = 1, week: number;
    if (hasWeek) week = weekIndex(Number(wq));
    else if (d.season.stage === 1) week = d.season.week;
    else { const p = defaultScoresWeek(d); stage = p.stage; week = p.week; }
    g = gameInWeek(d, t, week, stage) ?? undefined;
    if (!g) return reply(`${teamLabel(t)} ${hasWeek ? `has no game in ${weekTitle(d, stage, week)}` : "has no game this week"} (a bye?). Try another \`week:\`.`);
  } else if (hasWeek) {
    return reply("Add a `team:` with the week: `/stakes team:Eagles week:8`. (Inside a game's channel, just `/stakes`.)");
  } else {
    const gid = gameOfChannel(lg, d, i.channel_id)?.id ?? (await marketGameOfChannel(lg.slug, i.channel_id));
    g = gid != null ? d.games.find((x) => x.id === gid) : undefined;
    if (!g) return reply("Run `/stakes` inside a game's channel, or pick a `team:` (and a `week:` for an earlier game): `/stakes team:Eagles week:8`.");
  }
  let st: GameStakes;
  try { st = await getGameStakes({ leagueId: lg.id, slug: lg.slug, d, gameId: g.id }); }
  catch (e) { console.error("stakes", (e as Error).message); return reply("Couldn't load the bets on that game right now. Try again in a minute."); }
  const kick = (await closeTimes(lg.id, d.season.year).catch(() => null))?.get(g.id);
  return { embeds: [stakesEmbed({ d, g, ...st, closeAt: kick?.closeAt, closeText: kick ? fmtET(kick.closeAt) : undefined, url: url(`/markets/game-${g.id}`), footer })] };
}

// /rivalry (Nick, 2026-12-07): one user vs every other user over the whole cycle (this league only), or two
// users head to head with a chart. Users, not teams; sims aren't in the record, they're noted with *.

/** The user boxes: every current user's gamertag (with team and name), then former users from the activity sheet. */
function rivalryChoices(lg: LinkedLeague, d: LeagueData, q: string, other: unknown): { name: string; value: string }[] {
  const act = lg.settings?.activity as { seed?: { teamNames?: Record<string, string>; rows?: { name: string; team: string; ea?: string | null; left?: boolean }[] };
    admin?: { sheet?: { rows: { name: string; team: string; ea?: string | null; left?: boolean }[] }; names?: Record<string, string>; display?: Record<string, string> } } | undefined;
  const nameOf = (tag: string, abbr: string) => act?.admin?.display?.[tag.toLowerCase()] || act?.admin?.names?.[tag.toLowerCase()] || act?.seed?.teamNames?.[abbr];
  const out: { name: string; value: string; key: string }[] = [];
  for (const t of [...d.teams].filter((x) => x.user).sort((a, b) => a.user.localeCompare(b.user))) {
    const n = nameOf(t.user, t.abbr);
    out.push({ name: `${t.user} · ${t.abbr}${n && n.toLowerCase() !== t.user.toLowerCase() ? ` · ${n}` : ""}`, value: t.user, key: `${t.user} ${t.abbr} ${t.city} ${t.name} ${n ?? ""}` });
  }
  for (const r of (act?.admin?.sheet?.rows ?? act?.seed?.rows ?? []).filter((x) => x.left)) {
    const v = r.ea || `name:${r.name.replace(/\*$/, "")}`;
    if (out.some((o) => o.value.toLowerCase() === v.toLowerCase())) continue;
    out.push({ name: `${r.ea || r.name.replace(/\*$/, "")} · former ${r.team}${r.ea ? ` · ${r.name.replace(/\*$/, "")}` : ""}`, value: v, key: `${r.ea ?? ""} ${r.name} ${r.team}` });
  }
  const n = norm(q), skip = String(other ?? "").toLowerCase();
  return out.filter((o) => (!n || norm(o.key).includes(n)) && o.value.toLowerCase() !== skip).slice(0, 25).map((o) => ({ name: o.name.slice(0, 100), value: o.value.slice(0, 100) }));
}

const personLabel = (p: RivalPerson) => `**${p.tag}**${[p.team, p.name].filter(Boolean).length ? ` (${[p.team, p.name].filter(Boolean).join(" · ")}${p.current ? "" : " · former"})` : p.current ? "" : " (former)"}`;

async function rivalryCmd(i: Interaction, lg: LinkedLeague, d: LeagueData, footer: Embed["footer"]): Promise<Message> {
  const r = await getRivalries(lg.slug);
  if (!r) return reply(`${lg.name} hasn't finished its first sync yet.`);
  const uq = String(opt(i, "user") ?? ""), vq = String(opt(i, "vs") ?? "");
  const a = findPerson(r, d, uq);
  if (!a) return reply(`No user called **${uq}** in ${lg.name}. Start typing and pick from the list.`);
  const span = r.years.length ? (r.years.length === 1 ? String(r.years[0]) : `${r.years[0]}–${r.years.at(-1)}`) : String(r.year);
  const unknownNote = r.unknown ? ` · ${r.unknown} older game${r.unknown === 1 ? "" : "s"} left out (user not known)` : "";
  const foot = { text: `${footer?.text ? `${footer.text} · ` : ""}${lg.name} only · ${span}${unknownNote}` };
  const ta = d.teams.find((t) => t.abbr === a.team);

  if (vq) {
    const b = findPerson(r, d, vq);
    if (!b) return reply(`No user called **${vq}** in ${lg.name}. Start typing and pick from the list.`);
    if (b.key === a.key) return reply("Pick two different users.");
    const h = headToHead(a, b, r.games);
    if (!h.games.length) return { embeds: [{ title: `Rivalry: ${a.tag} vs ${b.tag}`, color: hexColor(ta?.primary), footer: foot,
      description: `${personLabel(a)} and ${personLabel(b)} haven't played each other in ${lg.name} yet (user vs user games, ${span}).` }] };
    const played = h.rec.w + h.rec.l + h.rec.t;
    const lead = h.rec.w > h.rec.l ? `**${a.tag} leads ${rRec(h.rec)}**` : h.rec.l > h.rec.w ? `**${b.tag} leads ${h.rec.l}-${h.rec.w}${h.rec.t ? `-${h.rec.t}` : ""}**` : played ? `**Even at ${rRec(h.rec)}**` : "**No played games yet**";
    const sims = simText(h.sim);
    const cur = h.current && h.current.n >= 2 ? `${h.current.who === a.key ? a.tag : b.tag} has won ${h.current.n} straight` : "";
    const po = h.playoff.w + h.playoff.l + h.playoff.t ? `Playoffs: ${a.tag} ${rRec(h.playoff)}` : "";
    const file = await drawPng(() => renderRivalry(d, h, lg.name), "rivalry.png");
    const lines = [
      `${personLabel(a)} vs ${personLabel(b)}`,
      `${lead}${sims ? ` · *${a.tag}: ${sims}` : ""}`,
      [po, cur].filter(Boolean).join(" · "),
      // no picture: the latest games as text instead
      ...(file ? [] : [...h.games].reverse().slice(0, 8).map((g) => {
        const ab = (id: number) => d.teams.find((t) => t.id === id)?.abbr ?? "?";
        const x = g.home.user === a.key ? g.res : 1 - g.res;
        return `${g.year} ${weekText(g.week)}: ${ab(g.away.team)} ${g.away.pts} @ ${ab(g.home.team)} ${g.home.pts} · ${x === 1 ? a.tag : x === 0 ? b.tag : "tie"}${g.sim ? " *sim" : ""}`;
      })),
      sims ? "-# * Sims (EA sims, /set forces, disconnects) aren't in the record." : "",
    ].filter(Boolean);
    return { ...(file ? { file } : {}), embeds: [{
      title: `Rivalry: ${a.tag} vs ${b.tag}`, color: hexColor(ta?.primary), footer: foot,
      description: lines.join("\n").slice(0, 4000),
      ...(file ? { image: { url: "attachment://rivalry.png" } } : {}),
    }] };
  }

  // one user vs everyone
  const v = vsEveryone(a, r.people, r.games);
  const row = (x: (typeof v.rows)[number]) => {
    const played = x.rec.w + x.rec.l + x.rec.t;
    const s = simText(x.sim);
    const recPart = played ? `**${rRec(x.rec)}**` : s ? "0-0" : "never played";
    return `${personLabel(x.opp)}: ${recPart}${s ? ` · *${s}` : ""}`;
  };
  const cur = v.rows.filter((x) => x.opp.current), former = v.rows.filter((x) => !x.opp.current);
  const totSims = simText(v.sim);
  const desc = [
    `Overall vs users: **${rRec(v.total)}**${totSims ? ` · *${totSims}` : ""}`,
    "",
    ...cur.map(row),
    ...(former.length ? ["", "**Former users**", ...former.map(row)] : []),
    "",
    `-# Users, not teams: each game counts for whoever ran each side then. CPU games don't count.${totSims ? " * Sims (EA sims, /set forces, disconnects) aren't in the record." : ""} \`/rivalry vs:\` for a head-to-head chart.`,
  ].join("\n");
  return { embeds: [{ title: `Rivalries: ${a.tag}${a.name ? ` (${a.name})` : ""} vs everyone`, color: hexColor(ta?.primary), footer: foot, description: desc.slice(0, 4096) }] };
}

// ---------- /league: the same commands for any league you're in ----------

const LEAGUE_PICK_CMDS = new Set(["player", "playabilityrec", "gamelog", "yearlog", "contract", "cap", "team", "players", "rookie", "expiring", "tws", "stats", "funfact", "standings", "playoffs", "draftorder", "power", "scores", "schedule", "pack", "packs", "sync", "info"]);
// Boxes that are a command themselves, and which plain-command option their value becomes.
const BOX_CMDS: [box: string, cmd: string, as: string][] = [["tws", "tws", "team"], ["stats", "stats", "category"], ["cap", "cap", "team"], ["contract", "contract", "player"], ["player", "player", "player"], ["team", "team", "team"]];
// Which helper boxes each command also reads.
const EXTRA: Record<string, string[]> = { players: ["group", "dev", "rating", "order"], tws: ["week", "preseason"], stats: ["team", "by"], power: ["team"], cap: ["year", "player"], scores: ["week"], schedule: ["team", "week"], rookie: ["team", "group", "year"], expiring: ["team"], funfact: ["player", "team"], gamelog: ["player", "year"], yearlog: ["player"], playabilityrec: ["player", "team", "show", "group", "scheme"] };

/**
 * /league league:<slug> <box>:<value> …  →  the plain command with its own options, plus the picked league.
 * The "more" box wins, then tws, stats, cap, contract, player, team; nothing filled shows the league's info.
 */
function unwrapLeague(i: Interaction): { cmd: string; pick: string; focused?: string; inner: Interaction } | null {
  if (i.data?.name !== "league") return null;
  const opts = (i.data.options || []).filter((o) => o.value !== "" && o.value != null || o.focused);
  const get = (n: string) => opts.find((o) => o.name === n);
  const pick = String(get("league")?.value ?? "").trim();
  if (i.type === 4) {
    // Autocomplete: tws/cap list teams, contract lists players, all from the picked league.
    const f = opts.find((o) => o.focused);
    const as = BOX_CMDS.find(([box]) => box === f?.name)?.[2] || f?.name || "";
    const inner = f ? [{ ...f, name: as }] : [];
    return { cmd: "", pick, focused: f?.name, inner: { ...i, data: { ...i.data, name: "league", options: inner } } };
  }
  const more = String(get("more")?.value ?? "");
  const box = more ? undefined : BOX_CMDS.find(([b]) => get(b));
  // The team box plus the group, rating or order box = that team's players (/players).
  // The group, dev, rating or order box alone = league-wide /players.
  const listing = get("group") || get("dev") || get("rating") || get("order");
  const cmd = more || ((!box || box[0] === "team") && listing ? "players" : box?.[1]) || "info";
  const own = box ? [{ ...get(box[0])!, name: box[2] }] : [];
  const extra = opts.filter((o) => (EXTRA[cmd] || []).includes(o.name) && !own.some((x) => x.name === o.name));
  return { cmd, pick, inner: { ...i, data: { ...i.data, name: cmd, options: [...own, ...extra] } } };
}

const slugOf = (raw: string) => raw.toLowerCase().replace(/^.*\/l\//, "").replace(/[/?#].*$/, "").trim();

/** The picked league, if it's one of this person's leagues (by slug or name). */
async function pickedLeague(i: Interaction, pick: string): Promise<{ lg?: LinkedLeague; mine: LinkedLeague[]; connected: boolean }> {
  const { leagues: mine, connected } = await leaguesForDiscordUser(userId(i), i.guild_id);
  const n = slugOf(pick);
  const lg = n ? mine.find((l) => l.slug === n) || mine.find((l) => norm(l.name) === norm(pick)) : undefined;
  return { lg, mine, connected };
}

// ---------- autocomplete ----------

export async function autocomplete(i: Interaction): Promise<{ name: string; value: string }[]> {
  const asked = i; // /store reads its own subcommand, so it gets the interaction as Discord sent it
  i = flattenSub(i);
  // The rating box (/players, /league): the same list for every league, no league needed.
  const fr = i.data?.options?.find((o) => o.focused);
  if (fr?.name === "rating") return sortRatingChoices(String(fr.value ?? ""));
  // The stat category box (/stats category, /league stats): the same list for every league too.
  if ((fr?.name === "category" && i.data?.name === "stats") || (fr?.name === "stats" && i.data?.name === "league")) return statCatChoices(String(fr.value ?? ""));
  const w = unwrapLeague(i);
  if (w) {
    if (w.focused === "league") {
      // The league picker: every league this person is in, the one this server is linked to marked.
      const { leagues } = await leaguesForDiscordUser(userId(i), i.guild_id);
      const n = norm(w.pick);
      return leagues
        .filter((l) => !n || norm(`${l.name} ${l.slug}`).includes(n))
        .slice(0, 25)
        .map((l) => ({ name: `${l.name} (${l.slug})${l.why === "server" ? " · this server" : ""}`.slice(0, 100), value: l.slug }));
    }
    // Player/team names come from the picked league (nothing until one is picked).
    const { lg } = w.pick ? await pickedLeague(i, w.pick) : { lg: undefined };
    return lg ? autocomplete({ ...w.inner, forced: lg }) : [];
  }
  const found = await resolveLeague(i);
  const lg = found?.lg;
  if (!lg) return [];
  // /rules' section box: from the saved settings alone
  if (i.data?.name === "rules") return rulesChoices(lg, String(i.data.options?.find((o) => o.focused)?.value ?? ""));
  // /store's boxes: the catalog, what you hold and your own team's players (nothing here needs the whole league's data)
  if (i.data?.name === "store") return storeAutocomplete(asked, lg.slug, storeEnv(""), found.via);
  // /redeem's boxes: live events, what you hold and your own team's players (never a draft)
  if (i.data?.name === "redeem") return redeemAutocomplete(asked, lg.slug, redeemEnv(""), found.via);
  // /redemptionupdate's event box: admins in the league's own server only (it names drafts)
  if (i.data?.name === "redemptionupdate") return found.via === "server" ? redemptionEventChoices(asked, lg.id, String(i.data.options?.find((o) => o.focused)?.value ?? "")) : [];
  // /redeemalert's event box: published events, for admins in the league's own server
  if (i.data?.name === "redeemalert") return found.via === "server" ? alertEventChoices(asked, lg.id, String(i.data.options?.find((o) => o.focused)?.value ?? "")) : [];
  // the wheel commands' boxes: posted wheels and their rewards, for admins in the league's own server
  if (isWheelCommand(i.data?.name)) return found.via === "server" ? wheelChoices(lg.id, asked) : [];
  // /set's and /cpugame's game box: answer from the saved game channels, not the (slow to load) league data.
  const gameBox = i.data?.name === "set" || i.data?.name === "cpugame";
  if (gameBox && i.data?.options?.find((o) => o.focused)?.name === "game") {
    void getLeagueData(lg.slug).catch(() => null); // warm it for the team/activity boxes and the command
    const fast = await setGameChoicesFast(lg, (i as { sub?: string }).sub, String(i.data.options.find((o) => o.focused)?.value ?? ""));
    if (fast) return fast;
  }
  const d = await getLeagueData(lg.slug);
  if (!d) return [];
  const focused = i.data?.options?.find((o) => o.focused);
  const q = String(focused?.value ?? "");
  if (gameBox) return setChoices(lg, d, (i as { sub?: string }).sub, focused?.name || "", q, opt(i, "game"));
  if (focused?.name === "year" && i.data?.name === "gamelog") return gamelogYears(lg, d, opt(i, "player"), q);
  if (focused?.name === "year" && i.data?.name === "compare") return compareYears(lg, d, opt(i, "player1"), opt(i, "player2"), q);
  if (i.data?.name === "rivalry" && (focused?.name === "user" || focused?.name === "vs")) return rivalryChoices(lg, d, q, opt(i, focused.name === "vs" ? "user" : "vs"));
  if (focused?.name === "team") {
    const n = norm(q);
    return [...d.teams]
      .filter((t) => !n || norm(`${t.city} ${t.name} ${t.abbr}`).includes(n))
      .sort((a, b) => a.city.localeCompare(b.city))
      .slice(0, 25)
      .map((t) => ({ name: `${t.city} ${t.name} (${t.abbr})`, value: t.abbr }));
  }
  return searchPlayers(d, q).map((p) => ({
    name: `${fullName(p)} · ${p.pos} · ${p.ovr} OVR · ${teamOf(d, p.team)?.abbr || "FA"}`.slice(0, 100),
    value: String(p.id),
  }));
}

// ---------- commands ----------

export async function runCommand(i: Interaction, base: string): Promise<Message> {
  await loadDevEmojis(i.application_id);
  const w = unwrapLeague(i);
  if (w) {
    // /league league:<pick> command:<cmd> … (any league you're in, from any Discord)
    const { lg, mine, connected } = await pickedLeague(i, w.pick);
    if (!lg) {
      const list = mine.map((l) => `\`${l.slug}\` ${l.name}`).join("\n");
      return reply([
        w.pick ? `**${w.pick}** isn't one of your leagues.` : "Pick a league.",
        list ? `Your leagues:\n${list}` : "No leagues found for you.",
        connected ? "" : "Run `/connect` to link your Discord to your CFM Manager account, and every league you're in shows up here.",
      ].filter(Boolean).join("\n"));
    }
    if (!LEAGUE_PICK_CMDS.has(w.cmd)) return reply("Pick something from the list.");
    if (w.cmd === "scores" && Number(opt(w.inner, "week")) > 18) return reply("Scores go by regular-season week, 1 to 18.");
    i = { ...w.inner, forced: lg };
  }
  const name = i.data?.name || "";
  if (name === "myleague") return myLeague(i, base);
  if (name === "connect") {
    const who = i.member?.user || i.user;
    if (!who) return reply("Couldn't tell who you are.");
    const t = makeLinkToken(who.id, who.global_name || who.username);
    return reply(`Open this link while signed in to CFM Manager to link **${who.global_name || who.username}** (it works for 15 minutes, just for you):\n${base}/link-discord?t=${t}`);
  }
  const VIDEO_CMDS = ["alertvideo", "removealertvideo"];
  if (name === "link" || name === "unlink" || name === "notify" || VIDEO_CMDS.includes(name)) {
    if (!i.guild_id || i.context !== undefined && i.context !== 0) return reply("That command sets up a server. In DMs, use `/myleague` instead.");
    if (name === "link") return link(i, base);
    if (name === "unlink") return unlink(i);
  }

  const found = await resolveLeague(i);
  if (!found) {
    return reply(i.guild_id
      ? `No league set. Run \`/myleague league:<web address>\` to pick yours (the part after /l/ in ${base}/l/…), or a server admin can \`/link\` this server.`
      : `No league set. Run \`/myleague league:<web address>\` to pick yours (the part after /l/ in ${base}/l/…).`);
  }
  const { lg, via } = found;
  if (name === "notify" || VIDEO_CMDS.includes(name)) {
    if (via !== "server") return reply("Link this server first with `/link league:<web address>`.");
    return name === "notify" ? notify(i, lg) : alertVideo(i, lg);
  }

  if (name === "sync") return syncCmd(i, lg, base);
  if (name === "draftsync") {
    if (via !== "server") return reply("Run this in the league's own Discord server (linked with `/link`).");
    return draftSyncCmd(i, lg, base); // checks the admin role itself
  }
  if (name === "frenzysync" || name === "frenzychannels") {
    if (via !== "server") return reply("Run this in the league's own Discord server (linked with `/link`).");
    const remove = opt(i, "action") === "remove";
    return name === "frenzysync" ? frenzySyncCmd(i, lg, base, remove) : frenzyChannelsCmd(i, lg, remove); // both check the admin role themselves
  }
  if (isWheelCommand(name)) { // no league data needed
    if (via !== "server") return reply("Run this in the league's own Discord server (linked with `/link`).");
    return reply(await wheelCmd(lg, i)); // checks the admin role itself
  }
  if (name === "draftchannels" || name === "draft") { // reads the league itself
    if (via !== "server") return reply("Run this in the league's own Discord server (linked with `/link`).");
    if (!(await isLeagueAdmin(i))) return reply(notAdmin(i));
    if (name === "draftchannels") return reply(await draftChannelsCmd(lg.slug, opt(i, "action") === "remove"));
    const f = flattenSub(i);
    if (f.sub !== "set") return reply("Use `/draft set` with a date and a time.");
    return reply((await setDraftDate(lg.slug, String(opt(f, "date") ?? ""), String(opt(f, "time") ?? ""))).message);
  }
  if (name === "rules") return rulesCmd(lg, String(opt(i, "section") ?? ""), { base, seesStore: via === "server" }); // no league data needed
  if (name === "prizerules") { // no league data needed: the rules can be set before the first sync
    if (via !== "server") return reply("Run this in the league's own Discord server (linked with `/link`).");
    if (!(await isLeagueAdmin(i))) return reply(notAdmin(i));
    const r = await prizeRulesCmd(i, lg);
    await refreshMarketGuide(lg.slug).catch(() => {});
    return reply(r, false);
  }

  const d = await getLeagueData(lg.slug);
  if (!d) return reply(`${lg.name} hasn't finished its first sync yet. Try again in a few minutes.`);
  const url = (path = "") => `${base}/l/${lg.slug}${path}`;
  const footer = { text: `${lg.name} · ${d.season.year} ${d.season.title}` };

  switch (name) {
    case "player": {
      const p = findPlayer(d, opt(i, "player"));
      if (!p) return reply("No player by that name. Pick one from the list as you type.");
      return playerCmd(lg, d, p, url, footer, base);
    }
    case "playabilityrec": return abilityRecCmd(i, lg, d, url, footer, base);
    case "compare": return compareCmd(i, lg, d, url, footer, base);
    case "gamelog":
    case "yearlog": {
      const p = findPlayer(d, opt(i, "player"));
      if (!p) return reply("No player by that name. Pick one from the list as you type.");
      return name === "gamelog" ? gameLogCmd(lg, d, p, opt(i, "year"), url, footer, base) : yearLogCmd(lg, d, p, url, footer, base);
    }
    case "amnesty": {
      const p = findPlayer(d, opt(i, "player"));
      return p ? amnestyCmd(lg, d, p, url, footer, base) : reply("No player by that name. Pick one from the list as you type.");
    }
    case "contract": {
      const p = findPlayer(d, opt(i, "player"));
      return p ? { embeds: [contractEmbed(d, p, url, footer)] } : reply("No player by that name. Pick one from the list as you type.");
    }
    case "cap": {
      // A player: his contract and cap picture, in place of the team or league view (the year box doesn't apply).
      const pv = opt(i, "player");
      if (pv != null && pv !== "") {
        const p = findPlayer(d, pv);
        return p ? playerCapCmd(lg, d, p, url, footer, base) : reply("No player by that name. Pick one from the list as you type.");
      }
      const years = capYears(d);
      const y = Number(opt(i, "year")) || years[0];
      if (!years.includes(y)) return reply(`Pick a season from ${years[0]} to ${years[years.length - 1]}.`);
      const v = opt(i, "team");
      if (v != null && v !== "") {
        const t = findTeam(d, v);
        if (!t) return reply("No team by that name.");
        const { embed, over } = teamCapEmbed(d, t, url, footer, y);
        // Under water in the season shown: the league's over-the-cap video plays with it.
        const video = over ? discordOf(lg)?.videos?.overcap : undefined;
        return { embeds: [embed], video };
      }
      return { embeds: [leagueCapEmbed(d, url, footer, y)] };
    }
    case "team": {
      const t = findTeam(d, opt(i, "team"));
      return t ? { embeds: [teamEmbed(d, t, url, footer)] } : reply("No team by that name.");
    }
    case "players": {
      // Team optional: empty = every rostered player in the league (Nick, 2026-11-18).
      const tv = opt(i, "team");
      const t = tv != null && tv !== "" ? findTeam(d, tv) : undefined;
      if (tv != null && tv !== "" && !t) return reply("No team by that name.");
      const gv = String(opt(i, "group") ?? "");
      const g = gv ? DISCORD_POS_GROUPS.find((x) => x.key === gv) : undefined;
      if (gv && !g) return reply("Pick a position group (QB, RB, WR, TE, OL, DL, LB, DB, CB, S or K/P), or leave it empty for the whole roster.");
      const rv = String(opt(i, "rating") ?? ""), ov = String(opt(i, "order") ?? "");
      let sort: PlayerSort | undefined;
      if (rv || ov) {
        const r = findSortRating(rv);
        if (!r) return reply(`No rating called **${rv}**. Start typing in the rating box and pick one from the list.`);
        sort = { ...r, dir: ov === "asc" ? "asc" : "desc" };
      }
      // Dev trait filter (Nick, 2026-11-27): 0 Normal, 1 Star, 2 Superstar, 3 X-Factor.
      const dv = String(opt(i, "dev") ?? "");
      const dev = dv !== "" && /^[0-3]$/.test(dv) ? Number(dv) : undefined;
      if (dv !== "" && dev == null) return reply("Pick a dev trait: Normal, Star, Superstar or X-Factor.");
      const q: PlayersQuery = { teamId: t?.id, group: g?.key, dev, sort: sort ? { key: sort.key, dir: sort.dir } : undefined };
      const v = playersView(d, q);
      if (!v) return reply("No team by that name.");
      return playersPictureCmd(lg, d, q, v, url, footer, base);
    }
    case "rookie": {
      const v = opt(i, "team");
      let t: Team | undefined;
      if (v != null && v !== "") {
        t = findTeam(d, v);
        if (!t) return reply("No team by that name.");
      }
      const gv = String(opt(i, "group") ?? "");
      const g = gv ? DISCORD_POS_GROUPS.find((x) => x.key === gv) : undefined;
      if (gv && !g) return reply("Pick a position group (QB, RB, WR, TE, OL, DL, LB, DB, CB, S or K/P), or leave it empty for every position.");
      const y = Number(opt(i, "year")) || undefined;
      return { embeds: [rookiesEmbed(d, t, url, footer, y, g)] };
    }
    case "expiring": {
      const v = opt(i, "team");
      // No team: the league's top 25 as a picture (Nick, 2026-12-27).
      if (v == null || v === "") return expiringLeagueCmd(lg, d, url, footer, base);
      const t = findTeam(d, v);
      if (!t) return reply("No team by that name.");
      return { embeds: [expiringEmbed(d, t, url, footer)] };
    }
    case "tws": {
      const t = findTeam(d, opt(i, "team"));
      if (!t) return reply("No team by that name.");
      const w = Number(opt(i, "week")) || 0, pre = Number(opt(i, "preseason")) || 0;
      if (w && pre) return reply("Pick either a week or a preseason week, not both.");
      return twsCmd(lg, d, t, url, footer, base, w || undefined, pre || undefined);
    }
    case "marketchannels": {
      if (via !== "server") return reply("Run this in the league's own Discord server (linked with `/link`).");
      if (!(await isLeagueAdmin(i))) return reply(notAdmin(i));
      return reply(await rebuildMarketChannels(lg.slug));
    }
    case "marketupdate": {
      if (via !== "server") return reply("Run this in the league's own Discord server (linked with `/link`).");
      if (!(await isLeagueAdmin(i))) return reply(notAdmin(i));
      const st = lg.settings?.marketChannels as { categoryId?: string } | undefined;
      if (!st?.categoryId) return reply("Set up the Markets category first with /marketchannels.");
      return reply(await syncMarketChannels(lg.slug));
    }
    case "voidbets": {
      // Nick, 2026-12-08: an admin runs it in a game's channel when the game sims; everyone gets their chips back
      if (via !== "server") return reply("Run this in the league's own Discord server (linked with `/link`).");
      if (!(await isLeagueAdmin(i))) return reply(notAdmin(i));
      const gid = gameOfChannel(lg, d, i.channel_id)?.id ?? (await marketGameOfChannel(lg.slug, i.channel_id));
      const g = gid != null ? d.games.find((x) => x.id === gid) : undefined;
      if (!g) return reply("Run /voidbets inside the game's channel: one of your /gamechannels game channels, or the game's channel in the Markets category.");
      const who = i.member?.user || i.user;
      const name = who ? who.global_name || who.username : "admin";
      const tn = (id: number) => { const t = d.teams.find((x) => x.id === id); return t ? t.name : "?"; };
      const title = `${tn(g.away)} at ${tn(g.home)}`;
      let r: Awaited<ReturnType<typeof voidGameBets>>;
      try { r = await voidGameBets({ leagueId: lg.id, season: d.season.year, gameId: g.id, by: { kind: "discord", id: who?.id || "", name } }); }
      catch (e) { return reply(`Couldn't void all the bets on ${title}: ${(e as Error).message.replace(/\.$/, "")}. Some may already be refunded: run /voidbets again to finish.`); }
      after(() => refreshGame(lg.slug, g.id).catch((e) => console.error("voidbets refresh", (e as Error).message)));
      const n = r.open + r.settled;
      const unit = r.tickets ? "Tickets" : "chips";
      const lines = r.back.map((b) => `• **${b.user}**: ${b.amount >= 0 ? "+" : "−"}${Math.abs(b.amount).toLocaleString("en-US")} ${unit}`);
      const head = `🚫 **${name}** voided every bet on **${title}** (it simmed or won't be played). Betting on this game is closed.`;
      if (!n) return reply(`${head}\nThere were no bets on it.`, false);
      return reply([head, `${n} bet${n === 1 ? "" : "s"} voided; stakes come back${r.settled ? " (bets that had already settled were reversed: winnings taken back, stakes returned)" : ""}${r.tickets ? ". Tickets go in the next payouts report" : ""}:`, ...lines.slice(0, 40), lines.length > 40 ? `…and ${lines.length - 40} more` : ""].filter(Boolean).join("\n"), false);
    }
    case "repostvoids": {
      // 2026-12-09: an admin payout was written straight to the database, so nothing was posted in #transactions
      if (via !== "server") return reply("Run this in the league's own Discord server (linked with `/link`).");
      if (!(await isLeagueAdmin(i))) return reply(notAdmin(i));
      const { repostVoids } = await import("./voidPosts");
      let n: number;
      try { n = await repostVoids(lg.id, Number(opt(i, "hours")) || 1, String(opt(i, "match") ?? "").trim() || undefined); }
      catch (e) { console.error("repost voids", lg.slug, (e as Error).message); return reply("Couldn't read the void log just now, so nothing was posted. Try again in a minute."); }
      return reply(n ? `Posted ${n} void/payout entr${n === 1 ? "y" : "ies"} in #transactions, tagging each member.` : "No matching entries in that time window.");
    }
    case "suspendbet": {
      // Nick, 2026-12-08: a suspended player's prop bets for that week are voided and he's pulled from that week's props
      if (via !== "server") return reply("Run this in the league's own Discord server (linked with `/link`).");
      if (!(await isLeagueAdmin(i))) return reply(notAdmin(i));
      const p = findPlayer(d, opt(i, "player"));
      if (!p) return reply("Pick a player from the list.");
      const wn = Number(opt(i, "week")) || 0;
      const wk = wn ? weekIndex(wn) : d.season.stage === 1 ? d.season.week : 0;
      const wkName = weekTitle(d, 1, wk);
      const pName = `${p.first} ${p.last}`;
      const team = teamOf(d, p.team);
      const g = team ? gameInWeek(d, team, wk) : null;
      const who = i.member?.user || i.user;
      const name = who ? who.global_name || who.username : "admin";
      const tn = (id: number) => teamOf(d, id)?.name ?? "?";
      const where = g ? `${tn(g.away)} at ${tn(g.home)}` : team ? `${team.name} (no game that week)` : "free agent";
      const refresh = () => { if (g) after(() => refreshGame(lg.slug, g.id).catch((e) => console.error("suspendbet refresh", (e as Error).message))); };
      // how the game's win chances moved (the model's starting point; members' bets still move the price from there)
      const lineMove = async () => {
        if (!g || g.final) return "";
        try {
          const d2 = await getLeagueData(lg.slug);
          const pOf = (x: LeagueData) => marketBook(x).markets.find((m) => m.key === `game-${g.id}`)?.outcomes.find((o) => o.id === String(p.team))?.p;
          const a0 = pOf(d), a1 = d2 ? pOf(d2) : undefined;
          if (a0 == null || a1 == null || Math.abs(a0 - a1) < 0.005) return "";
          const pc = (x: number) => `${Math.round(x * 100)}%`;
          return `\n📉 ${team?.name ?? "His team"}'s chance to win: ${pc(a0)} → ${pc(a1)} (model odds; bets already placed keep their price, new bets get the new line, and the futures that sim this game move with it).`;
        } catch { return ""; }
      };
      const was = Boolean(d.suspended?.[String(wk)]?.includes(p.id));
      if (opt(i, "lift") === true) {
        if (!was) return reply(`${pName} isn't suspended for ${wkName}.`);
        try { await saveSuspension(lg.id, d.season.year, wk, p.id, null); }
        catch (e) { return reply(`Couldn't lift the suspension: ${(e as Error).message}. Try again.`); }
        forgetLeagueData(lg.slug, { changed: true });
        refresh();
        return reply(`✅ **${name}** lifted **${pName}**'s ${wkName} suspension. His props for **${where}** are back and the odds go back to normal. Bets voided by the suspension stay void.${await lineMove()}`, false);
      }
      try { await saveSuspension(lg.id, d.season.year, wk, p.id, `${name} (discord ${who?.id || "?"})`); }
      catch (e) { return reply(`Couldn't save the suspension: ${(e as Error).message}. Nothing changed; try again.`); }
      forgetLeagueData(lg.slug, { changed: true });
      // every game that week, in case he changed teams after bets were placed
      const weekGames = d.games.filter((x) => x.stage === 1 && x.week === wk).map((x) => x.id);
      let r: Awaited<ReturnType<typeof voidPlayerPropBets>>;
      try { r = await voidPlayerPropBets({ leagueId: lg.id, gameIds: weekGames, playerId: p.id, by: { name }, why: `${pName} was suspended for ${wkName}` }); }
      catch (e) { refresh(); return reply(`${pName} is suspended for ${wkName} (his props are off the board), but voiding his bets failed: ${(e as Error).message.replace(/\.$/, "")}. Run /suspendbet again to finish.`); }
      refresh();
      const n = r.open + r.settled;
      const unit = r.tickets ? "Tickets" : "chips";
      const lines = r.back.map((b) => `• **${b.user}**: ${b.amount >= 0 ? "+" : "−"}${Math.abs(b.amount).toLocaleString("en-US")} ${unit}`);
      const head = `🚫 **${name}** suspended **${pName}** (${team?.abbr ?? "FA"} ${p.pos}) for **${wkName}**${was ? " (already on file)" : ""}. His player props for **${where}** are off the board.${await lineMove()}`;
      if (!n) return reply(`${head}\nThere were no bets on his props.`, false);
      return reply([head, `${n} bet${n === 1 ? "" : "s"} on him voided; stakes come back${r.settled ? " (bets that had already settled were reversed: winnings taken back, stakes returned)" : ""}${r.tickets ? ". Tickets go in the next payouts report" : ""}:`, ...lines.slice(0, 40), lines.length > 40 ? `…and ${lines.length - 40} more` : ""].filter(Boolean).join("\n"), false);
    }
    case "set": {
      if (via !== "server") return reply("Run this in the league's own Discord server (linked with `/link`).");
      if (!(await isLeagueAdmin(i))) return reply(notAdmin(i));
      const f = flattenSub(i);
      const who = i.member?.user || i.user;
      const by = who ? `${who.global_name || who.username} (discord ${who.id})` : "discord";
      if (f.sub === "remove") return reply(await removeForce(lg, d, { game: opt(f, "game") }));
      if (f.sub === "disconnect") return reply(await setForce(lg, d, { game: opt(f, "game"), kind: "dc", team: opt(f, "winner"), by }));
      if (f.sub === "played") return reply(await setForce(lg, d, { game: opt(f, "game"), kind: "played", team: null, by }));
      // /set sim (Nick, 2026-11-24): the game won't be played; a Force Sim with no activity, so both users get a miss
      if (f.sub === "sim") return reply(await setForce(lg, d, { game: opt(f, "game"), kind: "sim", team: null, by }));
      if (f.sub === "force") return reply(await setForce(lg, d, { game: opt(f, "game"), kind: opt(f, "result"), team: opt(f, "team"), activity: opt(f, "activity"), by }));
      return reply("Use `/set force`, `/set sim`, `/set disconnect`, `/set played` or `/set remove`.");
    }
    case "cpugame": {
      if (via !== "server") return reply("Run this in the league's own Discord server (linked with `/link`).");
      if (!(await isLeagueAdmin(i))) return reply(notAdmin(i));
      return reply(await cpuGameCmd(lg, d, { user: opt(i, "user"), game: opt(i, "game"), action: opt(i, "action"), channelId: i.channel_id, by: userId(i) }, { base }));
    }
    case "gamechannels": {
      if (via !== "server") return reply("Run this in the league's own Discord server (linked with `/link`).");
      if (!(await isLeagueAdmin(i))) return reply(notAdmin(i));
      const pick = { year: Number(opt(i, "year")) || undefined, week: Number(opt(i, "week")) || undefined };
      if (opt(i, "action") === "remove") return reply(await removeGameChannels(lg.slug, pick));
      return reply(await syncGameChannels(lg.slug, pick));
    }
    case "trade": {
      if (via !== "server") return reply("Run /trade in the league's own Discord server (linked with `/link`).");
      return { ...(await tradeBuilderStart(lg)), flags: EPHEMERAL };
    }
    case "tradeblock": return tradeBlockCmd(i, lg, d, footer);
    case "picks": {
      const v = opt(i, "team");
      const t = v != null && v !== "" ? findTeam(d, v) : null;
      if (v && !t) return reply("No team by that name.");
      const l = await loadPickLedger(lg.slug, d, lg.settings).catch(() => null);
      if (!l) return reply("Couldn't load the pick tracker.");
      return { embeds: [picksEmbed(d, l, t ?? null, Number(opt(i, "year")) || null, url, footer)] };
    }
    case "activitychannels": {
      if (via !== "server") return reply("Run this in the league's own Discord server (linked with `/link`).");
      if (!(await isLeagueAdmin(i))) return reply(notAdmin(i));
      return reply(await activityChannelsCmd(lg.slug, opt(i, "action") === "remove"));
    }
    case "store": {
      if (via !== "server") return reply("Run /store in the league's own Discord server (linked with `/link`).");
      return storeCmd(i, lg.slug, storeEnv(base));
    }
    case "freemiss": {
      if (via !== "server") return reply("Run /freemiss in the league's own Discord server (linked with `/link`).");
      return freeMissCmd(i, lg.slug);
    }
    case "redeem": {
      if (via !== "server") return reply("Run /redeem in the league's own Discord server (linked with `/link`).");
      return redeemCmd(i, lg.slug, redeemEnv(base));
    }
    case "storetracker": {
      if (via !== "server") return reply("Run this in the league's own Discord server (linked with `/link`).");
      if (!(await isLeagueAdmin(i))) return reply(notAdmin(i));
      const ch = opt(i, "channel");
      return reply(await storeTrackerCmd(lg.slug, { channelId: ch ? String(ch) : undefined, remove: opt(i, "action") === "remove" }));
    }
    case "redemptionchannels": {
      if (via !== "server") return reply("Run this in the league's own Discord server (linked with `/link`).");
      if (!(await isLeagueAdmin(i))) return reply(notAdmin(i));
      return reply(await redemptionChannelsCmd(lg.slug));
    }
    case "redemptionupdate": {
      if (via !== "server") return reply("Run this in the league's own Discord server (linked with `/link`).");
      if (!(await isLeagueAdmin(i))) return reply(notAdmin(i));
      const ev = opt(i, "event");
      return reply(await redemptionUpdateCmd(lg.id, { eventId: ev ? String(ev) : undefined, by: userId(i), redraw: opt(i, "redraw") === true }));
    }
    case "redeemalert": {
      if (via !== "server") return reply("Run this in the league's own Discord server (linked with `/link`).");
      if (!(await isLeagueAdmin(i))) return reply(notAdmin(i));
      return reply(await redeemAlertCmd(lg.id, String(opt(i, "event") ?? "")));
    }
    case "auditchannels": {
      if (via !== "server") return reply("Run this in the league's own Discord server (linked with `/link`).");
      if (!(await isLeagueAdmin(i))) return reply(notAdmin(i));
      return reply(await auditChannelsCmd(lg.slug, opt(i, "action") === "remove"));
    }
    case "audit": {
      // Anyone can run it; the results go to the matching channel in the Audits category for everyone to see.
      if (via !== "server") return reply("Run this in the league's own Discord server (linked with `/link`).");
      const f = flattenSub(i);
      const kind = f.sub as AuditKind;
      if (!(kind in AUDIT_KINDS)) return reply("Pick abilities, games or players.");
      const tv = opt(f, "team");
      let t: Team | undefined;
      if (tv != null && tv !== "") {
        t = findTeam(d, tv);
        if (!t) return reply("No team by that name.");
      }
      const h = kind === "players" ? await getLeagueHistory(lg.slug).catch(() => null) : null;
      // the player audit's Long Snapper and Rookie Name exceptions look in the store records, only when needed
      const longSnapper = hasLongSnapperMoves(h) ? await longSnapperPlayers(supabaseAdmin(), lg.id) : null;
      const rookieName = hasRenames(h) ? await rookieNamePlayers(supabaseAdmin(), lg.id) : null;
      const r = runAudit(kind, d, h, lg.settings, t?.id, { longSnapper, rookieName });
      const msg = auditMessage(kind, r, d, { url, footer, team: t ? `${t.city} ${t.name}` : undefined });
      const posted = await postAudit(lg, kind, msg, `<@${userId(i)}>`);
      if ("error" in posted) return { ...msg, content: `Couldn't post in the Audits category (${posted.error}), so here are the results:`, flags: undefined };
      const v = r.findings.filter((x) => x.severity === "violation").length;
      const count = (s: string) => r.findings.filter((x) => x.severity === s).length;
      const watch = count("watch"), approval = count("approval"), review = count("review");
      if (r.notChecked) return reply(`Posted in <#${posted.channelId}>. ${NOT_CHECKED}`);
      return reply(`Posted in <#${posted.channelId}>: ${v ? `${v} violation${v === 1 ? "" : "s"}` : "no rule breaks"}${watch ? `, ${watch} to watch` : ""}${approval ? `, ${approval} waiting for approval` : ""}${review ? `, ${review} for an admin to review` : ""}.`);
    }
    case "tradechannels": {
      if (via !== "server") return reply("Run this in the league's own Discord server (linked with `/link`).");
      if (!(await isLeagueAdmin(i))) return reply(notAdmin(i));
      const act = opt(i, "action");
      const adminCh = act === "adminoff" ? "off" : (opt(i, "admin_channel") as string | undefined);
      return reply(await tradeChannelsCmd(lg.slug, act === "remove", adminCh ? String(adminCh) : undefined));
    }
    case "transactionchannels": {
      if (via !== "server") return reply("Run this in the league's own Discord server (linked with `/link`).");
      if (!(await isLeagueAdmin(i))) return reply(notAdmin(i));
      const act = opt(i, "action");
      return reply(await txChannelsCmd(lg.slug, act === "remove" ? "remove" : act === "history" ? "history" : null, `discord:${i.member?.user?.id || i.user?.id || "?"}`));
    }
    case "kickoff": {
      if (via !== "server") return reply("Kickoff times can only be set in the league's own Discord server (linked with `/link`).");
      return kickoff(i, lg, d, url);
    }
    case "verifykickoff": {
      if (via !== "server") return reply("Run this in the league's own Discord server (linked with `/link`).");
      if (!(await isLeagueAdmin(i))) return reply(notAdmin(i));
      return verifyKickoffCmd(i, lg, d, url);
    }
    case "economy": {
      if (via !== "server") return reply("Run this in the league's own Discord server (linked with `/link`).");
      if (!(await isLeagueAdmin(i))) return reply(notAdmin(i));
      { const r = await economyCmd(i, lg); await refreshMarketGuide(lg.slug).catch(() => {}); return reply(r, false); }
    }
    case "marketmode": {
      if (via !== "server") return reply("Run this in the league's own Discord server (linked with `/link`).");
      if (!(await isLeagueAdmin(i))) return reply(notAdmin(i));
      const r = await marketModeCmd(i, lg);
      await refreshMarketGuide(lg.slug).catch(() => {});
      return reply(r, false);
    }
    case "betcap": {
      if (via !== "server") return reply("Run this in the league's own Discord server (linked with `/link`).");
      if (!(await isLeagueAdmin(i))) return reply(notAdmin(i));
      { const r = await betCapCmd(i, lg); await refreshMarketGuide(lg.slug).catch(() => {}); return reply(r, false); }
    }
    case "payouts": {
      if (via !== "server") return reply("Run this in the league's own Discord server (linked with `/link`).");
      if (!(await isLeagueAdmin(i))) return reply(notAdmin(i));
      return reply(await postPayoutsNow(lg.slug));
    }
    case "floater": {
      // Nick, 2026-12-09: people with no team who bet for bragging rights: same rules, on the leaderboard, no payouts
      if (via !== "server") return reply("Run this in the league's own Discord server (linked with `/link`).");
      if (!(await isLeagueAdmin(i))) return reply(notAdmin(i));
      return floaterCmd(i, lg);
    }
    case "balance": return balanceCmd(i, lg);
    case "bets": return betsCmd(i, lg, d, url);
    case "packchannels": {
      if (via !== "server") return reply("Run this in the league's own Discord server (linked with `/link`).");
      if (!(await isLeagueAdmin(i))) return reply(notAdmin(i));
      return reply(await packChannelsCmd(lg.slug, opt(i, "action") === "remove"));
    }
    case "pack":
    case "packs": {
      // In the linked server, packs stay in the Packs category (/packchannels). The interactions route
      // normally catches this first and answers privately; this is the backup if that check was slow.
      if (i.guild_id) {
        const problem = packChannelProblem(await leagueForGuild(i.guild_id), i.guild_id, i.channel);
        if (problem) return reply(problem);
      }
      return name === "pack" ? openPackReply(i, lg, d, base, url, footer) : { embeds: [await packsLeaderboard(i, lg, d, footer)] };
    }
    case "funfact": {
      const pv = opt(i, "player"), tv = opt(i, "team");
      let p = pv != null && pv !== "" ? findPlayer(d, pv) : undefined;
      let t = !p && tv != null && tv !== "" ? findTeam(d, tv) : undefined;
      if (pv && !p) return reply("No player by that name. Pick one from the list as you type.");
      if (tv && !pv && !t) return reply("No team by that name.");
      if (!p && !t) {
        // Surprise me: a random team, or a random rostered player who has played this season.
        const pool = d.players.filter((x) => !x.gone && x.team && !x.ps && x.ovr >= 75);
        if (pool.length && randomInt(3) > 0) p = pool[randomInt(pool.length)];
        else t = d.teams[randomInt(d.teams.length)];
      }
      const facts = p ? playerFacts(d, p) : teamFacts(d, t!);
      // Skip what this player/team got recently (any wording), remembered in leagues.settings.
      const subject = p ? `p${p.id}` : `t${t!.id}`;
      const recentAll = (lg.settings?.funfactRecent || {}) as Record<string, string[]>;
      let f = pickFact(facts, Array.isArray(recentAll[subject]) ? recentAll[subject] : []);
      if (f) {
        const next = remember(recentAll[subject] || [], f, facts.length);
        // Fill in the quips, skipping ones the league saw recently.
        const q = await resolveQuipsWild(f.text, (lg.settings?.funfactQuips || {}) as QuipMemory);
        f = { ...f, text: q.text };
        await updateLeagueSettings(lg.id, (s) => {
          s.funfactQuips = mergeQuips(s.funfactQuips as QuipMemory | undefined, q.used);
          const cur = { ...((s.funfactRecent as Record<string, string[]>) || {}) };
          delete cur[subject]; // re-insert last so the oldest subjects drop off first
          cur[subject] = next;
          const keys = Object.keys(cur);
          for (const k of keys.slice(0, Math.max(0, keys.length - FUNFACT_SUBJECTS))) delete cur[k];
          s.funfactRecent = cur;
          return s;
        }).then((r) => { if (!r.ok) console.error("fun fact memory not saved", lg.slug, r.error); }, () => {});
      }
      // Nick, 2026-11-18: every player fact has a small special chance of this instead.
      if (p && f && randomInt(100) < 4) f = { text: `${fullName(p)} had accident today. Number 2.`, weight: 0 };
      const who = p ? fullName(p) : `${t!.city} ${t!.name}`;
      const color = hexColor((p ? teamOf(d, p.team) : t)?.primary);
      if (!f) return { embeds: [{ title: `Fun fact: ${who}`, color, footer, description: "Not even enough here to roast yet. That alone is embarrassing. Check back after a few games." }] };
      return { embeds: [{
        title: `🤓 Fun fact: ${who}`, url: url(p ? `/players/${p.id}` : `/teams/${t!.abbr.toLowerCase()}`), color, footer: { text: `${footer.text} · /funfact again for another (${facts.length} on file)` },
        description: f.text,
      }] };
    }
    case "stats": {
      const cat = resolveStatCat(opt(i, "category"));
      if (!cat) return reply("I don't know that stat. Start typing (passing yards, sacks, punts…) and pick one from the list.");
      const v = opt(i, "team");
      const t = v != null && v !== "" ? findTeam(d, v) : undefined;
      if (v != null && v !== "" && !t) return reply("No team by that name.");
      const by = opt(i, "by"); // "teams", a position group's key, or players (anything else)
      return statsPictureCmd(lg, d, cat, t, by === "teams", url, footer, base, DISCORD_POS_GROUPS.find((g) => g.key === by));
    }
    case "standings": return standingsCmd(lg, d, url, footer, base);
    case "playoffs": return playoffsCmd(lg, d, url, footer, base);
    case "draftorder": return draftOrderCmd(lg, d, url, footer, base);
    case "power": return powerCmd(i, lg, d, url, footer, base);
    case "leaderboard": return leaderboardCmd(i, lg, d, url, footer);
    case "stakes": return stakesCmd(i, lg, d, url, footer);
    case "rivalry": return rivalryCmd(i, lg, d, footer);
    case "streamlink": return streamLinkCmd(i, lg, d, url);
    case "live": return liveCmd(i, lg, d);
    case "redzone": return redzoneCmd(lg, d, url, footer);
    case "schedule": {
      // /schedule (Nick, 2026-11-19): empty = this week's games with scores; a team = its whole season.
      const tv = opt(i, "team");
      const kick = await closeTimes(lg.id, d.season.year).catch(() => new Map<number, { closeAt: string }>());
      if (tv != null && tv !== "") {
        const t = findTeam(d, tv);
        return t ? { embeds: [teamScheduleEmbed(d, t, kick, url, footer)] } : reply("No team by that name.");
      }
      const w = Number(opt(i, "week"));
      let pick = w ? { stage: 1, week: weekIndex(w) } : { stage: d.season.stage, week: d.season.week };
      if (!w && !gamesForWeek(d, pick.stage, pick.week).some((g) => g.home && g.away)) pick = defaultScoresWeek(d);
      return { embeds: [weekScheduleEmbed(d, pick.stage, pick.week, kick, url, footer)] };
    }
    case "scores": {
      const w = Number(opt(i, "week"));
      const pick = w ? { stage: 1, week: w - 1 } : defaultScoresWeek(d);
      return { embeds: [scoresEmbed(d, pick.stage, pick.week, url, footer)] };
    }
    case "info":
    case "league": {
      // From /league: one of your own leagues, open to anyone (the old admin-only /league info is folded in here).
      if (!i.forced && i.guild_id && !(await isLeagueAdmin(i))) return reply(notAdmin(i));
      const ch = via === "server" ? discordOf(lg)?.channelId : null;
      return {
        embeds: [{
          title: lg.name, url: url(), color: BRAND, footer,
          description: [
            `**${d.season.year} ${d.season.title}** · data from ${new Date(d.pulledAt).toUTCString().replace(" GMT", " UTC")}`,
            `[Standings](${url("/standings")}) · [Cap](${url("/cap")}) · [Contract tool](${url("/contracts")}) · [Playoffs](${url("/playoffs")}) · [Draft](${url("/draft")})`,
            i.forced ? "Picked with `/league`." : via === "user" ? "This is your league (`/myleague`)." : ch ? `This server's league. Updates post in <#${ch}>.` : "This server's league. Updates aren't posting anywhere yet (`/notify`).",
          ].join("\n"),
        }],
      };
    }
  }
  return reply("I don't know that command yet.");
}

async function link(i: Interaction, base: string): Promise<Message> {
  if (!canManage(i)) return reply("Only people with **Manage Server** can link this server.");
  const raw = String(opt(i, "league") || "").trim().toLowerCase();
  const slug = raw.replace(/^.*\/l\//, "").replace(/[/?#].*$/, "");
  const lg = await leagueBySlug(slug);
  if (!lg) return reply(`No league at **${slug}**. Use the part after /l/ in the league's address, e.g. \`ncl\` for ${base}/l/ncl.`);
  if (!lg.is_public) return reply(`${lg.name} is private, so it can't be shown in Discord.`);
  // Linking decides which server's "admin" role runs the league's bot commands (/betcap, /economy,
  // /verifykickoff, payouts) and which server's UnbelievaBoat balances its Tickets bets use, and it moves
  // the league away from any server it was linked to. So it takes a member of the league (matched through
  // /connect), not just Manage Server in whatever server the command was run in.
  const linker = await linkedUser(i);
  if (linker === undefined) return reply(LINK_UNREAD);
  if (!linker || !(await isMember(lg.id, linker).catch(() => false))) {
    return reply(`Only members of **${lg.name}** can link it to a Discord server. ${linker ? "Your CFM Manager account isn't in that league: add it from Connect EA on the site first." : "Run `/connect` first to link your Discord to your CFM Manager account, then run `/link` again."}`);
  }
  const current = await leagueForGuild(i.guild_id!);
  if (current && current.id !== lg.id) await setDiscord(current.id, null);
  // If the league was linked to another server, it moves here (and that server's update channel is dropped).
  const prev = discordOf(lg);
  const keepChannel = prev && prev.guildId === i.guild_id ? prev.channelId ?? null : null;
  // Moving to another server: forget the old server's Markets channels so the next /marketchannels builds them here.
  if (prev && prev.guildId !== i.guild_id) {
    // stops here if it couldn't be saved: linking on would leave the old server's channel ids behind
    const cleared = await clearMarketChannels(lg.id).then(() => true, (e: Error) => { console.error("link: old channels not cleared", lg.slug, e.message); return false; });
    if (!cleared) return reply("Couldn't save, so nothing was linked. Run `/link` again.");
  }
  await setDiscord(lg.id, { guildId: i.guild_id!, channelId: keepChannel, linkedBy: i.member?.user.id, linkedAt: new Date().toISOString() });
  return reply(`Linked to **${lg.name}** (${base}/l/${lg.slug}). Try \`/player\`, \`/cap\` or \`/playoffs\`. To get updates after each sync, run \`/notify channel:#your-channel\`.`, false);
}

async function myLeague(i: Interaction, base: string): Promise<Message> {
  const uid = userId(i);
  if (!uid) return reply("Couldn't tell who you are.");
  const raw = String(opt(i, "league") || "").trim().toLowerCase();
  if (!raw) {
    const cur = await leagueForUser(uid);
    return reply(cur ? `Your league is **${cur.name}** (${base}/l/${cur.slug}). Run \`/myleague league:<web address>\` to change it, or \`/myleague league:none\` to clear it.` : "You haven't picked a league. Run `/myleague league:<web address>`.");
  }
  if (raw === "none" || raw === "clear") {
    await setUserLeague(uid, null);
    return reply("Cleared your league.");
  }
  const slug = raw.replace(/^.*\/l\//, "").replace(/[/?#].*$/, "");
  const lg = await leagueBySlug(slug);
  if (!lg) return reply(`No league at **${slug}**. Use the part after /l/ in the league's address, e.g. \`ncl\` for ${base}/l/ncl.`);
  if (!lg.is_public) return reply(`${lg.name} is private, so it can't be shown in Discord.`);
  await setUserLeague(uid, lg.id);
  return reply(`Your league is now **${lg.name}**. \`/player\`, \`/cap\` and the rest use it in DMs, group DMs and any server that isn't linked to its own league.`);
}

async function unlink(i: Interaction): Promise<Message> {
  if (!canManage(i)) return reply("Only people with **Manage Server** can unlink this server.");
  const lg = await leagueForGuild(i.guild_id!);
  if (!lg) return reply("This server isn't linked to a league.");
  await setDiscord(lg.id, null);
  return reply(`Unlinked from **${lg.name}**.`, false);
}

async function notify(i: Interaction, lg: LinkedLeague): Promise<Message> {
  if (!canManage(i)) return reply("Only people with **Manage Server** can change where updates post.");
  const cur = discordOf(lg)!;
  const channel = opt(i, "channel");
  if (!channel) {
    await setDiscord(lg.id, { ...cur, channelId: null });
    return reply("League updates are off. Run `/notify channel:#channel` to turn them back on.", false);
  }
  const token = process.env.DISCORD_BOT_TOKEN;
  if (token) {
    const err = await postToChannel(token, String(channel), {
      embeds: [{ color: BRAND, title: `${lg.name} updates will post here`, description: "A message each time the league advances to a new week." }],
    });
    if (err) return reply(err);
  }
  await setDiscord(lg.id, { ...cur, channelId: String(channel) });
  return reply(`**${lg.name}** advance alerts will post in <#${channel}>.`);
}

async function alertVideo(i: Interaction, lg: LinkedLeague): Promise<Message> {
  // Only the bot's owner (whoever owns the app in the Discord developer portal) can add or remove clips.
  const token = process.env.DISCORD_BOT_TOKEN;
  if (!token) return reply("Alert videos aren't set up on the server yet.");
  if (!(await appOwnerIds(token)).includes(userId(i))) return reply("Only the bot's owner can add or remove alert videos.");
  const event = String(opt(i, "event")) as AlertEvent;
  if (!(event in ALERT_EVENTS)) return reply("Pick one of the listed events.");
  const label = ALERT_EVENTS[event].toLowerCase();
  const cur = discordOf(lg)!;
  const videos = { ...(cur.videos || {}) };
  const db = supabaseAdmin().storage.from("league-data");
  const attId = i.data?.name === "removealertvideo" ? undefined : opt(i, "video");
  if (i.data?.name === "alertvideo" && !attId) return reply("Attach the video in the `video` box.");

  if (!attId) {
    const old = videos[event];
    if (!old) return reply(`No video is set for when ${label}.`);
    delete videos[event];
    await setDiscord(lg.id, { ...cur, videos });
    await db.remove([old.path]).catch(() => {});
    return reply(`Removed the video for when ${label}.`);
  }

  const att = i.data?.resolved?.attachments?.[String(attId)];
  if (!att) return reply("Couldn't read that attachment. Try uploading it again.");
  const type = (att.content_type || "").split(";")[0];
  if (!type.startsWith("video/")) return reply("That isn't a video file. Use an MP4, MOV or WebM.");
  if (att.size > MAX_VIDEO_BYTES) return reply(`That video is ${(att.size / 1048576).toFixed(1)} MB. Discord lets bots post up to 10 MB, so trim or compress it first.`);
  const res = await fetch(att.url, { signal: AbortSignal.timeout(30_000) }).catch(() => null);
  const bytes = res?.ok ? await res.arrayBuffer().catch(() => null) : null;
  if (!bytes) return reply("Couldn't download the video from Discord. Try again.");
  const data = Buffer.from(bytes);
  const ext = (att.filename.match(/\.([a-z0-9]{2,4})$/i)?.[1] || "mp4").toLowerCase();
  const path = `${lg.slug}/discord/${event}.${ext}`;
  const up = await db.upload(path, data, { contentType: type, upsert: true });
  if (up.error) return reply(`Couldn't save the video: ${up.error.message}`);
  const old = videos[event];
  if (old && old.path !== path) await db.remove([old.path]).catch(() => {});
  videos[event] = { path, filename: att.filename, contentType: type, size: data.length, setAt: new Date().toISOString() };
  await setDiscord(lg.id, { ...cur, videos });

  // An audit event's clip plays with the audit posts, not in the update channel: say where.
  const audit = auditPlace(lg, event);
  // Show it once in the update channel so everyone sees what it'll look like.
  if (cur.channelId) {
    const err = await postToChannel(token, cur.channelId, { embeds: [{ color: BRAND, title: `🎬 New alert video: ${label}`, description: audit ? `This plays in ${audit.where} from now on.` : "This plays with that update from now on." }] }, { data, filename: att.filename, contentType: type });
    if (err) return reply(`Saved, but the test post failed: ${err}`);
    if (audit) return reply(`Saved. It'll play in ${audit.where} every time ${label}.${audit.todo} I posted it in <#${cur.channelId}> once so you can see it.`);
    return reply(`Saved. It'll post in <#${cur.channelId}> every time ${label}. I posted it there once so you can see it.`);
  }
  if (audit) return reply(`Saved. It'll play in ${audit.where} every time ${label}.${audit.todo}`);
  return reply(`Saved. It'll post every time ${label}, once updates are on: run \`/notify channel:#channel\`.`);
}

/** Where an audit event's clip plays, and what's still to do before it can (no channel saved, automatic audit posts
 *  off). Null: not an audit event. */
function auditPlace(lg: LinkedLeague, event: AlertEvent): { where: string; todo: string } | null {
  if (event === "overcap" || event === "trade" || event === "advance") return null;
  const kind = event === "ability" ? "abilities" : "games";
  const id = (lg.settings?.auditChannels as AuditChannelsState | undefined)?.channels?.[kind];
  const channel = id ? `<#${id}>` : kind === "abilities" ? "#ability-audits" : "#game-audits";
  // /cpugame checks one game for these, whether or not the automatic posts are on
  const cpu = event === "playcall" || event === "blowout" || event === "catches" || event === "statcap";
  const off = rulesFrom(lg.settings).rules.autoAudit.on ? ""
    : ` Automatic audit posts are off, so ${cpu ? "only `/cpugame` checks post it" : "it won't play"} until they're turned on in Admin → Rules.`;
  const also = cpu ? " (and in the game's channel for a `/cpugame` game)" : event === "seasonrule" ? " (once the regular season is over)" : "";
  const make = id ? "" : ` There's no ${channel} channel saved yet: run \`/auditchannels\` (or \`/audit\`) once.`;
  return { where: `the automatic audit posts in ${channel}${also}`, todo: `${make}${off}` };
}

// ---------- packs ----------

const RARITY_COLOR = [0x9a6a3a, 0xc9d1e0, 0xf2c200, 0xe0115f];
const displayName = (i: Interaction) => {
  const u = i.member?.user || i.user;
  return u?.global_name || u?.username || "Someone";
};

async function openPackReply(i: Interaction, lg: LinkedLeague, d: LeagueData, base: string, url: Url, footer: Footer): Promise<Message> {
  const uid = userId(i);
  if (!uid) return reply("Couldn't tell who you are.");
  const cards = openPack(d);
  if (!cards.length) return reply("This league has no players to pull yet.");
  const pts = cards.map(cardPoints);
  const total = pts.reduce((a, b) => a + b, 0);
  const top = cards[cards.length - 1];
  const name = displayName(i);
  // Stats are extra: if they can't be saved, the pack still opens.
  let u: PackUser | null = null, place = 0;
  try {
    ({ user: u, place } = await recordPack(lg.id, uid, {
      name, points: total, legendaries: cards.filter((c) => c.dev === 3).length,
      bestPull: `${fullName(top)} (${RARITY[top.dev].name}, ${top.ovr})`, hits: packHits(cards), at: new Date().toISOString(),
    }));
  } catch (e) {
    console.error(`pack stats ${lg.slug}: ${(e as Error).message}`);
  }
  const league = footer.text.split(" · ")[0];
  const placeText = !u ? "Couldn't save your stats for this one."
    : place === 1 ? `🏆 The craziest pack ever pulled in ${league}!`
    : place && place <= 10 ? `Pack #${place} all-time in ${league}.`
    : `Your best pack: ${u.best} pts.`;

  const lines = cards.map((p, k) => {
    const r = RARITY[p.dev];
    return `${r.emoji} **${r.name}** · ${p.pos} [${fullName(p)}](${url(`/players/${p.id}`)}) · ${p.ovr} · ${teamOf(d, p.team)?.abbr || "FA"} · **+${pts[k]}**`;
  });
  const file = await drawPng(() => packPicture(lg.slug, d, cards), "pack.png");
  return {
    file,
    embeds: [{
      title: `${name} opened a pack: ${luckLabel(total)}`,
      color: RARITY_COLOR[top.dev] ?? BRAND,
      description: `${lines.join("\n")}\n\nPack total: **${total} pts** · ${placeText}`,
      image: { url: attached(file, () => packImageUrl(base, lg.slug, cards.map((c) => c.id))) },
      footer: { text: u ? `${name}: ${u.packs} pack${u.packs === 1 ? "" : "s"} opened · /packs for the leaderboard` : "/packs for the leaderboard" },
    }],
  };
}

async function packsLeaderboard(i: Interaction, lg: LinkedLeague, d: LeagueData, footer: Footer): Promise<Embed> {
  const uid = userId(i);
  let top: TopPack[], me: PackUser | null;
  try {
    ({ top, me } = await loadPackStats(lg.id, uid || ""));
  } catch (e) {
    console.error(`pack stats ${lg.slug}: ${(e as Error).message}`);
    return { title: "Craziest packs pulled", color: BRAND, footer, description: "Pack stats aren't available right now. Try again in a bit." };
  }
  const medal = ["🥇", "🥈", "🥉"];
  const board = top.slice(0, 10).map((t, k) => `${medal[k] || `**${k + 1}.**`} **${t.points} pts** · ${t.name} · ${luckLabel(t.points)}${t.hits ? `\n-# ${t.hits}` : ""}`);
  const myPlace = top.findIndex((t) => t.uid === uid) + 1;
  const counts = [0, 1, 2, 3].map((dev) => d.players.filter((p) => !p.gone && p.team && !p.ps && p.dev === dev).length);
  const odds = RARITY.map((r, k) => `${r.emoji} ${r.name} (${devName(k)}): ${(ODDS[k] / 10).toFixed(0)}% per card · ${r.points} pts · ${counts[k]} in the set`).join("\n");
  return {
    title: "Craziest packs pulled", color: BRAND, footer,
    description: board.join("\n") || "Nobody has opened a pack yet. Run `/pack`!",
    fields: [
      ...(me ? [{ name: "You", value: `Best pack ${me.best} pts${myPlace ? ` (#${myPlace} on the board)` : ""}${me.bestPull ? ` · top card ${me.bestPull}` : ""} · ${me.packs} packs opened${me.legendaries ? ` · ${me.legendaries}× 🟥` : ""}` }] : []),
      { name: `Odds (${PACK_SIZE} cards a pack)`, value: `${odds}\n-# Each card also gets +1 per 5 overall over 70 (up to +5), and 99s count double.` },
    ],
  };
}

// ---------- embeds ----------

type Url = (path?: string) => string;
type Footer = { text: string };

function statLine(d: LeagueData, p: Player): string | null {
  const t = seasonTotals(d, (l) => l.p === p.id).get(p.id);
  if (!t || !t.gp) return null;
  const n = (v: number) => v.toLocaleString("en-US");
  const parts: string[] = [];
  if (t.pa) parts.push(`${n(t.pc)}/${n(t.pa)}, ${n(t.py)} pass yds, ${t.ptd} TD, ${t.pint} INT`);
  if (t.ra >= 10 || (t.ra && !t.pa)) parts.push(`${n(t.ra)} rush, ${n(t.ry)} yds, ${t.rtd} TD`);
  if (t.rc) parts.push(`${t.rc} rec, ${n(t.rcy)} yds, ${t.rctd} TD`);
  if (t.tk || t.sk || t.int) parts.push(`${t.tk} tkl, ${t.sk} sacks, ${t.int} INT${t.pd ? `, ${t.pd} PD` : ""}`);
  if (t.fga) parts.push(`${t.fgm}/${t.fga} FG, long ${t.fglng}`);
  if (t.pnt) parts.push(`${t.pnt} punts, ${(t.pnty / t.pnt).toFixed(1)} avg`);
  return `${t.gp} games · ${parts.join(" · ") || "no stats yet"}`;
}

function capByYear(d: LeagueData, p: Player): string {
  if (!p.contract.length || !p.team) return "";
  const pr = projectPlayer(p, capSeason(d), leagueCap(d.teams));
  const ys = capYears(d).filter((y) => pr.hits[y] != null || pr.dead[y]);
  if (!ys.length) return "";
  const rows = ys.map((y) => `${y}: **${money(pr.hits[y] ?? 0)}**${pr.dead[y] ? ` (+${money(pr.dead[y])} void)` : ""}`);
  return `${rows.join("\n")}\n-# ${projectionNote(pr)}`;
}

function playerEmbed(d: LeagueData, p: Player, url: Url, footer: Footer): Embed {
  const t = teamOf(d, p.team);
  const c = p.contract;
  const flags = [p.ps && "Practice squad", p.ir && "IR", p.injury > 0 && `Injured (${p.injury} wk)`].filter(Boolean).join(" · ");
  const fields: Embed["fields"] = [];
  if (c.length && p.team) {
    fields.push({ name: "Contract", value: `${c.length} yrs, ${money(c.salary + c.bonus)} (${money(c.bonus)} bonus)\n${c.yearsLeft} year${c.yearsLeft === 1 ? "" : "s"} left`, inline: true });
    fields.push({ name: `${capSeason(d)} cap hit`, value: `**${money(c.capHit)}**\nCut: saves ${money(c.releaseSavings)}, ${money(c.releasePenalty)} dead`, inline: true });
    const cy = capByYear(d, p);
    if (cy) fields.push({ name: "Cap hit by year", value: cy });
  } else if (p.desired?.salary) {
    fields.push({ name: "Asking", value: `${p.desired.length} yr${p.desired.length === 1 ? "" : "s"}, ${money(p.desired.salary)} salary + ${money(p.desired.bonus)} bonus`, inline: true });
  }
  const s = statLine(d, p);
  if (s) fields.push({ name: `${d.season.year} regular season`, value: s });
  if (p.abilities.length) fields.push({ name: "Abilities", value: p.abilities.map((a) => `${a.title} (${a.tier})`).join(", ") });
  const img = standInArt(p);
  return {
    title: fullName(p), url: url(`/players/${p.id}`), color: hexColor(t?.primary), footer,
    description: [`**${p.pos} · ${teamLabel(t)}**${p.jersey ? ` · #${p.jersey}` : ""}`, `${p.ovr} OVR · ${devName(p.dev)} · Age ${p.age} · ${p.yearsPro ? `${p.yearsPro} yrs pro` : "Rookie"}`, flags].filter(Boolean).join("\n"),
    fields,
    thumbnail: img ? { url: img } : undefined,
  };
}

function contractEmbed(d: LeagueData, p: Player, url: Url, footer: Footer): Embed {
  const market = marketOf(d);
  const me = market.find((m) => m.id === p.id)!;
  const r = recommend(me, market, d.askCal, askCapFor(d, capSeason(d) + p.contract.yearsLeft));
  const t = teamOf(d, p.team);
  const embed: Embed = { title: `${fullName(p)}: next contract`, url: url(`/contracts?player=${p.id}`), color: hexColor(t?.primary), footer };
  if (!r) return { ...embed, description: `No contract model for ${p.pos}.` };
  const comps = r.comps.map((x) => `${x.n} (${x.ovr}, age ${x.age}) ${x.len} yr${x.len === 1 ? "" : "s"}, ${money(x.apy)}/yr`).join("\n");
  const peers = r.peers.slice(0, 4).map((m) => `${m.n} (${m.ovr}, age ${m.age}) ${money((m.c[2] + m.c[3]) / m.c[0])}/yr`).join("\n");
  return {
    ...embed,
    description: `${p.pos} · ${p.ovr} OVR · Age ${p.age} · ${teamLabel(t)}`,
    fields: [
      { name: "Likely ask", value: `**${r.length} yrs, ${money(r.total)}**\n${money(r.apy)}/yr · ${money(r.bonus)} bonus`, inline: true },
      ...(p.desired?.salary ? [{ name: "Madden's in-game ask", value: `${p.desired.length} yrs, ${money(p.desired.salary + p.desired.bonus)}`, inline: true }] : []),
      ...(comps ? [{ name: "Recent extensions like his", value: comps }] : []),
      ...(peers ? [{ name: "Current deals at his level", value: peers }] : []),
    ],
  };
}

/**
 * /amnesty (Nick, 2026-11-20): his whole contract, then the contract the commissioner sets so a cut
 * costs exactly half of Madden's penalty today, as 1 year (all this season) or 2 years (half now,
 * half next season). Same math as Admin › Amnesty on the site (lib/league/amnesty.ts).
 */
function amnestyEmbed(d: LeagueData, p: Player, url: Url, footer: Footer, image?: string): Embed {
  const ad = buildAmnestyData(d);
  const ap = ad.players.find((x) => x.id === p.id);
  const t = teamOf(d, p.team);
  const embed: Embed = {
    title: `${fullName(p)}: 50% amnesty`, url: url(`/admin/amnesty?player=${p.id}`), color: hexColor(t?.primary), footer,
    ...(image ? { image: { url: image } } : {}),
  };
  if (!ap || !p.team) return { ...embed, description: `${p.pos} · ${p.ovr} OVR · free agent: nothing to amnesty.` };
  const y0 = ad.year;
  const plan = amnestyPlan(amnestyInput(ap), { year: y0 });
  if (plan.pen <= 0) return { ...embed, description: `${p.pos} · ${teamLabel(t)}\n${plan.flags[0]?.text ?? "Nothing to amnesty."}` };
  const r2 = amnestyRecipe(plan.target, 2, y0);
  const m = amnestyMoney;
  // The picture carries the detail; the text is the short version (and what notifications show).
  return {
    ...embed,
    description: [
      `${p.pos} · ${teamLabel(t)} · dead if cut today **${money(plan.pen)}** → amnesty **${m(plan.target)}**`,
      `**Option 1:** 1 yr, bonus ${m(plan.target)}, salary $0 → ${m(plan.target)} in ${y0}`,
      `**Option 2:** 2 yrs, bonus ${m(plan.target)}, salary $0 → ${m(r2.split[0])} in ${y0} + ${m(r2.split[1])} in ${y0 + 1}`,
      "-# Commissioner: Edit Player › Contract, check the card's penalty, then his manager cuts him.",
    ].join("\n"),
  };
}

/**
 * /cap player (Nick, 2027-01-01): the title and one line over his picture. full: no picture (it couldn't be drawn
 * or Discord refused the upload), so everything the picture shows goes in words.
 */
function playerCapEmbed(d: LeagueData, p: Player, v: CapCardView, url: Url, footer: Footer, image: string, full: boolean): Embed {
  const t = v.team;
  const c = v.contract;
  const head = `${p.pos} · ${teamLabel(t)} · ${p.ovr} OVR · ${devName(p.dev)} · Age ${p.age}`;
  const now = c ? `${v.year} cap hit **${money(c.capHit)}** · ${c.yearsLeft} year${c.yearsLeft === 1 ? "" : "s"} left`
    : !t ? "Free agent: no contract." : p.ps ? "Practice squad: EA shows no contract money." : "EA shows no current contract.";
  const embed: Embed = { title: `${fullName(p)}: contract and cap`, url: url(`/players/${p.id}`), color: hexColor(t?.primary), footer, image: { url: image } };
  if (!full) return { ...embed, description: `${head}\n${now}` };
  const fields: NonNullable<Embed["fields"]> = [];
  if (c) {
    const rows = c.seasons.map((s) => `${s.year}: **${money(s.hit)}**${s.dead ? ` (+${money(s.dead)} void)` : ""}${s.projected ? " proj." : ""}`);
    fields.push({ name: "Contract by year", value: [`${c.length} yr${c.length === 1 ? "" : "s"}, ${money(c.total)} (${money(c.bonus)} bonus)`, ...rows, `-# ${c.note}`].join("\n") });
  }
  const move = (m: CapMove) => `${m.kind === "cut" ? "Cut" : "Trade"} in ${m.year}: **${money(m.now + m.later)} dead** (${splitText(m)}) · ${savedText(m)}`;
  if (v.moves.length) {
    const wait = v.waiting.length ? [`Less dead money if you wait until ${v.waiting[0].year} (projected):`, ...v.waiting.map(move)] : [];
    fields.push({ name: "Cut / trade now", value: [...v.moves.map(move), ...wait].join("\n") });
  }
  if (v.context) {
    const x = v.context;
    fields.push({ name: "Team cap", value: [
      x.share ? `${x.share.pct.toFixed(1)}% of the ${v.year} cap` : "",
      x.rank ? `${ordinal(x.rank.rank)} highest ${v.year} cap hit of ${x.rank.of} at ${p.pos}` : "",
      ...x.room.map((r) => `${t!.abbr} room ${r.year}${r.projected ? " proj." : ""}: ${r.space == null ? "**unknown**" : `**${money(r.space)}**`}`),
      x.fromContracts ? "-# From contracts: EA sent no standings for this team." : "",
    ].filter(Boolean).join("\n") });
  }
  if (v.ask) {
    const { rec, madden } = v.ask;
    fields.push({ name: "Next deal estimate", value: `**${rec.length} yr${rec.length === 1 ? "" : "s"}, ${money(rec.total)}**\n${money(rec.apy)}/yr · ${money(rec.bonus)} bonus${madden ? `\nMadden's in-game ask: ${madden.length} yr${madden.length === 1 ? "" : "s"}, ${money(madden.total)}` : ""}` });
  }
  return { ...embed, description: c ? head : `${head}\n${now}`, fields };
}

/** /cap player: the picture; without it (it can't be drawn, or Discord refuses the upload) the same in words. */
async function playerCapCmd(lg: LinkedLeague, d: LeagueData, p: Player, url: Url, footer: Footer, base: string): Promise<Message> {
  const view = capCardView(d, p);
  const file = await drawPng(() => renderCapCard(d, p, lg.name, view), "capcard.png");
  const link = () => capCardImageUrl(base, lg.slug, p.id, d.pulledAt);
  const asText = (): Message => ({ embeds: [playerCapEmbed(d, p, view, url, footer, attached(undefined, link), true)] });
  return file ? { file, embeds: [playerCapEmbed(d, p, view, url, footer, attached(file, link), false)], fileFallback: asText } : asText();
}

/** A team's cap, focused on one season (this season by default). over: negative space that season. */
function teamCapEmbed(d: LeagueData, t: Team, url: Url, footer: Footer, year = capSeason(d)): { embed: Embed; over: boolean } {
  const pr = teamCapProjection(d, t);
  const roster = teamPlayers(d, t.id);
  const focus = pr.totals.find((y) => y.year === year) || pr.totals[0];
  const now = focus.year === capSeason(d);
  const unknown = capUnknown(t.cap), borrowed = !unknown && Boolean(t.cap.fromContracts);
  const over = !unknown && focus.space < 0;
  const years = pr.totals.map((y, i) => {
    const row = `${y.year}${i && !y.capSet ? " proj." : ""}: ` + (unknown ? `space **unknown** (${money(y.committed)} committed, ${y.players} signed)` : `**${money(y.space)}** space (${money(y.committed)} of ${money(y.cap)}, ${y.players} signed)`);
    return y.year === focus.year ? `▶ ${row}` : row;
  });
  // The biggest cap hits in the season shown.
  const hits = pr.rows
    .map((r) => ({ p: r.p, hit: now ? r.p.contract.capHit : (r.hits[focus.year] || 0) + (r.dead[focus.year] || 0) }))
    .filter((r) => r.hit > 0).sort((a, b) => b.hit - a.hit).slice(0, 5)
    .map((r) => `${fullName(r.p)} (${r.p.pos}) ${money(r.hit)}`);
  const expiring = now
    ? roster.filter((p) => !p.ps && p.contract.yearsLeft <= 1).sort((a, b) => b.contract.capHit - a.contract.capHit)
    : pr.rows.filter((r) => r.hits[focus.year] != null && r.hits[focus.year + 1] == null).map((r) => r.p);
  const label = `${focus.year}${focus.capSet ? "" : " (projected)"}`;
  const embed: Embed = {
    title: `${teamLabel(t)}: ${label} cap`, url: url(`/teams/${t.abbr.toLowerCase()}?tab=cap`), color: over ? 0xff4d63 : hexColor(t.primary), footer,
    description: unknown
      ? `Cap space for ${label} is **unknown**: EA sent no standings (${money(focus.committed)} committed, ${focus.players} players signed).`
      : (over
        ? `🚨 **${money(focus.space)}** in ${label}. That's ${money(-focus.space)} over a ${money(focus.cap)} cap with ${focus.players} players signed.`
        : `**${money(focus.space)}** in space for ${label} (${money(focus.committed)} of ${money(focus.cap)}, ${focus.players} players signed).`)
        + (borrowed ? "\n-# From contracts: EA sent no standings for this team." : ""),
    fields: [
      { name: "Cap space by year", value: years.join("\n") + (now || unknown ? "" : `\n-# ${capNote(pr.totals)}`) },
      { name: `Biggest cap hits, ${focus.year}`, value: hits.join("\n") || "—", inline: true },
      { name: `Expiring after ${focus.year} (${expiring.length})`, value: expiring.slice(0, 5).map((p) => `${fullName(p)}${now ? ` ${money(p.contract.capHit)}` : ""}`).join("\n") || "None", inline: true },
      ...(now && !t.cap.fromContracts ? [{ name: "Dead money", value: money(inferredDeadCap(t, roster)), inline: true }] : []),
    ],
  };
  return { embed, over };
}

/** Footnote on how future seasons' cap space is worked out. */
function capNote(totals: { year: number; cap: number; capSet: boolean }[]): string {
  const set = totals.slice(1).filter((t) => t.capSet && t.cap > 0);
  const known = set.map((t) => `${t.year} uses Madden's actual ${money(t.cap)} cap. `).join("");
  return `From current contracts. ${known}${set.length ? "Later seasons assume" : "Assumes"} the cap grows $15M a season.`;
}

function leagueCapEmbed(d: LeagueData, url: Url, footer: Footer, year = capSeason(d)): Embed {
  // A team with no cap to go by is listed apart: it has no space to rank, and is never "over".
  const unknown = d.teams.filter((t) => capUnknown(t.cap));
  const known = d.teams.filter((t) => !capUnknown(t.cap));
  if (!known.length) {
    return { title: year === capSeason(d) ? "Cap space" : `${year} cap space`, url: url(year === capSeason(d) ? "/cap" : `/cap?year=${year}`), color: BRAND, footer, description: "Cap space is **unknown** right now: EA sent no standings for this league." };
  }
  const unknownField = unknown.length ? [{ name: "Unknown (EA sent no standings)", value: unknown.map((t) => t.abbr).join(", ") }] : [];
  if (year !== capSeason(d)) {
    // One future season: every team's projected space, most room first.
    const rows = known.map((t) => ({ t, y: teamCapProjection(d, t).totals.find((x) => x.year === year)! })).sort((a, b) => b.y.space - a.y.space);
    const line = (r: (typeof rows)[number]) => `\`${r.t.abbr.padEnd(3)}\` ${money(r.y.space)}${r.t.cap.fromContracts ? " (from contracts)" : ""} · ${r.y.players} signed`;
    const over = rows.filter((r) => r.y.space < 0);
    return {
      title: `${year} cap space${rows[0]?.y.capSet ? "" : " (projected)"}`, url: url(`/cap?year=${year}`), color: BRAND, footer,
      fields: [
        { name: "Most room", value: rows.slice(0, 8).map(line).join("\n") },
        { name: "Least room", value: rows.slice(-8).map(line).join("\n") },
        ...(over.length ? [{ name: `Over the cap in ${year}`, value: over.map((r) => `${teamLabel(r.t)} (${money(r.y.space)})`).join("\n") }] : []),
        ...unknownField,
        { name: "\u200b", value: `-# ${capNote(teamCapProjection(d, known[0]).totals)}` },
      ],
    };
  }
  const rows = known.map((t) => ({ t, next: teamCapProjection(d, t).totals[1] })).sort((a, b) => b.t.cap.available - a.t.cap.available);
  const line = (r: (typeof rows)[number]) => `\`${r.t.abbr.padEnd(3)}\` ${capSpace(r.t.cap)} now${r.t.cap.fromContracts ? " (from contracts)" : ""} · ${money(r.next.space)} in ${r.next.year}`;
  const over = rows.filter((r) => r.t.cap.available < 0);
  return {
    title: "Cap space", url: url("/cap"), color: BRAND, footer,
    fields: [
      { name: "Most room", value: rows.slice(0, 8).map(line).join("\n") },
      { name: "Least room", value: rows.slice(-8).map(line).join("\n") },
      ...(over.length ? [{ name: "Over the cap", value: over.map((r) => `${teamLabel(r.t)} (${money(r.t.cap.available)})`).join("\n") }] : []),
      ...unknownField,
    ],
  };
}

function teamEmbed(d: LeagueData, t: Team, url: Url, footer: Footer): Embed {
  const roster = teamPlayers(d, t.id).filter((p) => !p.ps);
  const best = [...roster].sort((a, b) => b.ovr - a.ovr).slice(0, 6).map((p) => `${p.pos} ${fullName(p)} **${p.ovr}**${devMark(p.dev)}`);
  const next = d.games.find((g) => !g.final && (g.home === t.id || g.away === t.id) && g.home && g.away);
  const opp = next ? teamOf(d, next.home === t.id ? next.away : next.home) : undefined;
  // Dev trait counts on the active roster (Nick, 2026-11-19). EA's data has rookies' real dev, not Madden's hidden one.
  const devs = [0, 0, 0, 0];
  for (const p of roster) devs[p.dev ?? 0]++;
  const devLine = devs.map((n, k) => `${devName(k)} **${n}**`).join(" · ");
  return {
    title: teamLabel(t), url: url(`/teams/${t.abbr.toLowerCase()}`), color: hexColor(t.primary), footer,
    description: `${t.user ? `Run by **${t.user}**` : "CPU team"} · ${t.division} · ${t.ovr} OVR`,
    fields: [
      { name: "Record", value: `${record(t)} (${streakText(t.rec.streak)})\nDiv ${recText(t.rec.divW, t.rec.divL, t.rec.divT)} · PF ${t.rec.pf} PA ${t.rec.pa}`, inline: true },
      { name: "Cap space", value: `${capSpace(t.cap)}${t.cap.fromContracts ? " (from contracts)" : ""}\n${roster.length} on the active roster`, inline: true },
      ...(next && opp ? [{ name: "Next game", value: `${weekTitle(d, next.stage, next.week)}: ${next.home === t.id ? "vs" : "@"} ${teamLabel(opp)}`, inline: true }] : []),
      { name: "Dev traits", value: devLine },
      { name: "Best players", value: best.join("\n") || "—" },
    ],
  };
}

/** /players (Nick, 2026-11-30: the text list was "a little messy with just words"): a short caption with the
 *  rank, and the list itself as a picture (playersImage.tsx). Without an image URL (preview.ts) the caption
 *  gets a plain list instead. What's shown is worked out once in playersView.ts. */
function playersEmbed(v: PlayersView, url: Url, footer: Footer, image?: string): Embed {
  const t = v.team;
  const lines: string[] = [];
  if (v.board && t) {
    const me = v.board.find((r) => r.t.id === t.id)!;
    lines.push(`**League rank: #${me.rank} of ${v.board.length}** in ${v.group!.name} · score ${me.score.toFixed(1)} (starters avg ${me.avg.toFixed(1)} OVR)`);
  } else if (v.roster) {
    const r = v.roster;
    const best = [...r.groups].sort((a, b) => a.rank - b.rank).slice(0, 2), worst = [...r.groups].sort((a, b) => b.rank - a.rank)[0];
    lines.push(`**Roster rank: #${r.rank} of ${r.of}** · best ${best.map((x) => `${x.g.name} #${x.rank}`).join(", ")} · weakest ${worst.g.name} #${worst.rank}`);
  } else if (v.league) {
    lines.push(`${sortRankWord(v.sort)} ${v.sections[0].players.length} of ${v.league.total} rostered players by ${v.sort!.label}.`);
  }
  if (!image) {
    // Plain list (no picture).
    for (const s of v.sections) {
      lines.push("", `**${s.title}**${s.rank ? ` (#${s.rank})` : ""}`);
      s.players.forEach((p, k) => lines.push(`${v.numbered ? `${k + 1}. ` : ""}${p.pos} ${fullName(p)} **${p.ovr}**${devMark(p.dev)}${!t ? ` · ${teamOf(v.d, p.team)?.abbr || "FA"}` : ""}`));
    }
    if (v.ps.length) lines.push("", `**Practice squad:** ${v.ps.map((p) => `${p.pos} ${fullName(p)} ${p.ovr}`).join(", ")}`);
  }
  let description = lines.join("\n");
  if (description.length > 4000) description = `${description.slice(0, 3990)}…`;
  return {
    title: t ? `${teamLabel(t)}: ${v.title}` : v.title,
    url: t ? url(`/teams/${t.abbr.toLowerCase()}`) : url("/players"), color: t ? hexColor(t.primary) : BRAND, footer,
    description: description || undefined,
    ...(image ? { image: { url: image } } : {}),
  };
}

/** /expiring team: the team's 10 best players (by OVR) in the last year of their deal, with the projected ask
 *  (same extension-based recommendation as /contract and the Contract tool) and Madden's in-game ask when exported. */
function expiringEmbed(d: LeagueData, t: Team, url: Url, footer: Footer): Embed {
  const all = expiringPlayers(d, t.id);
  const top = all.slice(0, 10);
  const askFor = expiringAsks(d);
  const lines = top.map((p, k) => {
    const r = askFor(p);
    const head = `**${k + 1}.** ${p.pos} [${fullName(p)}](${url(`/players/${p.id}`)}) · **${p.ovr}** · age ${p.age}${devMark(p.dev)} · now ${money(p.contract.capHit)}`;
    const ds = p.desired && p.desired.length > 0 && p.desired.salary + p.desired.bonus > 0
      ? ` · Madden: ${money((p.desired.salary + p.desired.bonus) / p.desired.length)}/yr, ${p.desired.length} yrs` : "";
    const ask = r
      ? `-# Ask: **${money(r.apy)}/yr** · ${r.length} yr${r.length === 1 ? "" : "s"}, ${money(r.total)} (${money(r.bonus)} bonus)${ds}`
        + `\n-# Cap hit: ${askCapHits(r, capSeason(d) + p.contract.yearsLeft).map((h) => `${h.year} ${money(h.capHit)}`).join(" · ")}`
      : `-# Ask: not enough similar signed players to price a deal${ds}`;
    return `${head}\n${ask}`;
  });
  const freed = all.reduce((a, p) => a + p.contract.capHit, 0);
  const more = all.length > top.length ? `\n\n+${all.length - top.length} more on the [team page](${url(`/teams/${t.abbr.toLowerCase()}?tab=cap&view=expiring`)}).` : "";
  return {
    title: `${teamLabel(t)}: expiring contracts`,
    url: url(`/teams/${t.abbr.toLowerCase()}?tab=cap&view=expiring`),
    color: hexColor(t.primary), footer,
    description: top.length
      ? `${all.length} player${all.length === 1 ? "" : "s"} in the last year of his deal, ${money(freed)} of cap this season. Top 10 by overall:\n\n${lines.join("\n")}${more}`
      : `Nobody on the ${teamLabel(t)} is in the last year of his deal.`,
  };
}

// /rookie's embed lives in rookies.ts, so the draft recap (draftRun.ts) posts the same content.
export { rookiesEmbed };

/** The game /tws means: a preseason week, a regular-season/playoff week, or (neither) this week's game, else the next one. */
function twsGame(d: LeagueData, t: Team, weekNum?: number, preWeek?: number): { game: Game | null | undefined; bye: boolean } {
  // Preseason (Madden stage 0): week index = week - 1. Only games synced during the preseason are in the data.
  if (preWeek) return { game: gameInWeek(d, t, preWeek - 1, 0), bye: false };
  if (weekNum) return { game: gameInWeek(d, t, weekIndex(weekNum)), bye: false };
  return currentGame(d, t);
}

/** /tws: the matchup picture (chart for an unplayed game, box score for a finished one) drawn here and attached to a short
 *  caption. If drawing fails the embed links the signed image route instead. `riv`: the rivalry data when the caller has it. */
async function twsCmd(lg: LinkedLeague, d: LeagueData, t: Team, url: Url, footer: Footer, base: string, weekNum?: number, preWeek?: number, riv?: Parameters<typeof matchupPicture>[4]): Promise<Message> {
  const { game } = twsGame(d, t, weekNum, preWeek);
  const file = game ? await drawPng(() => matchupPicture(lg.slug, d, game, lg.name, riv), `matchup-${game.id}.png`) : undefined;
  return { file, embeds: [twsEmbed(d, t, url, footer, weekNum, { base, slug: lg.slug, file: file?.filename }, preWeek)] };
}

/** pic: when given, the reply is a short caption plus the chart image instead of text tables. `file`: the drawn picture's
 *  filename (attached to the message); without it the image is the signed link to /api/discord/matchup. */
function twsEmbed(d: LeagueData, t: Team, url: Url, footer: Footer, weekNum?: number, pic?: { base: string; slug: string; file?: string }, preWeek?: number): Embed {
  const { game, bye } = twsGame(d, t, weekNum, preWeek);
  if (!game) {
    if (preWeek) return { title: `${teamLabel(t)}: ${weekTitle(d, 0, preWeek - 1)}`, color: hexColor(t.primary), footer, description: `No ${t.abbr} preseason game that week in the site's data (not scheduled, or not synced while the league was in the preseason).` };
    if (weekNum) return { title: `${teamLabel(t)}: ${weekTitle(d, 1, weekIndex(weekNum))}`, color: hexColor(t.primary), footer, description: `No ${t.abbr} game that week (a bye, or not scheduled yet).` };
  }
  if (!game) return { title: `${teamLabel(t)}: no game scheduled`, color: hexColor(t.primary), footer, description: `Nothing left on the ${teamLabel(t)} schedule this season.` };
  const home = teamOf(d, game.home)!, away = teamOf(d, game.away)!;
  const opp = game.home === t.id ? away : home;
  const stats = teamStats(d);
  const ts = stats.get(t.id), os = stats.get(opp.id);
  const wk = weekTitle(d, game.stage, game.week);
  const rec = (x: Team) => `${record(x)}${x.rec.streak ? `, ${streakText(x.rec.streak)}` : ""}`;
  const lines = [
    bye ? `**${t.abbr} has no game this week.** Next up:` : "",
    `**${away.city} ${away.name}** (${rec(away)}) @ **${home.city} ${home.name}** (${rec(home)})`,
    game.final ? `Final: ${away.abbr} ${game.as}, ${home.abbr} ${game.hs}${game.simmed ? " (sim)" : ""} · [box score](${url(`/games/${game.id}`)})` : "",
    [away, home].map((x) => (x.user ? `${x.abbr}: ${x.user}` : `${x.abbr}: CPU`)).join(" · "),
  ].filter(Boolean);
  // Earlier meetings this season.
  const met = d.games.filter((g) => g.final && g.id !== game.id && g.stage === 1 && ((g.home === t.id && g.away === opp.id) || (g.home === opp.id && g.away === t.id)));
  if (met.length) lines.push(`Other meetings: ${met.map((g) => `${teamOf(d, g.away)?.abbr} ${g.as} @ ${teamOf(d, g.home)?.abbr} ${g.hs} (${weekTitle(d, g.stage, g.week)})`).join("; ")}`);
  const embed: Embed = { title: `${wk}: ${t.abbr} vs ${opp.abbr}`, url: url(`/teams/${t.abbr.toLowerCase()}?tab=schedule`), color: hexColor(t.primary), footer, description: lines.join("\n") };
  if (pic) {
    // The chart carries the matchup or box score; the text keeps only what the picture doesn't show.
    const caption = [
      bye ? `**${t.abbr} has no game this week.** Next up:` : "",
      game.final ? `[Box score](${url(`/games/${game.id}`)})` : `[Game page](${url(`/games/${game.id}`)})`,
      met.length ? `Other meetings: ${met.map((g) => `${teamOf(d, g.away)?.abbr} ${g.as} @ ${teamOf(d, g.home)?.abbr} ${g.hs} (${weekTitle(d, g.stage, g.week)})`).join("; ")}` : "",
    ].filter(Boolean);
    if (!game.final) {
      const e = ts && os ? edges(t, ts, opp, os) : [];
      if (e.length) caption.push(e.join("\n"));
    }
    return { ...embed, url: url(`/games/${game.id}`), description: caption.join("\n"), image: { url: pic.file ? `attachment://${pic.file}` : matchupImageUrl(pic.base, pic.slug, game.id, d.pulledAt) } };
  }
  // A finished game: the box score instead of the season matchup.
  if (game.final) {
    const table = gameTable(d, game, away, home);
    embed.url = url(`/games/${game.id}`);
    embed.fields = [
      ...(table ? [{ name: "Team stats", value: table }] : []),
      { name: `${away.abbr} leaders`, value: gameLeaders(d, game, away), inline: true },
      { name: `${home.abbr} leaders`, value: gameLeaders(d, game, home), inline: true },
    ];
    if (!table) embed.fields.unshift({ name: "Team stats", value: "No team stats for this game (simmed games before syncing started can be missing)." });
    return embed;
  }
  if (!ts || !os) return { ...embed, fields: [{ name: "Matchup stats", value: "Not enough games played yet this season." }] };
  const e = edges(t, ts, opp, os);
  embed.fields = [
    { name: `${t.abbr} offense vs ${opp.abbr} defense`, value: sideTable(t, ts, opp, os) },
    { name: `${opp.abbr} offense vs ${t.abbr} defense`, value: sideTable(opp, os, t, ts) },
    ...(e.length ? [{ name: "Biggest mismatches", value: e.join("\n") }] : []),
    { name: "\u200b", value: `-# Per game, ${d.season.year} regular season + playoffs (${t.abbr} ${ts.gp} games, ${opp.abbr} ${os.gp}). #1 = best in the league. Turnovers: given up on offense, forced on defense. Sacks: allowed on offense, made on defense.` },
  ];
  return embed;
}

function statsEmbed(d: LeagueData, cat: StatCat, t: Team | undefined, url: Url, footer: Footer): Embed {
  const { rows, total } = statLeaders(d, cat, t?.id);
  const medal = ["🥇", "🥈", "🥉"];
  const lines = rows.map((r) => {
    const p = r.player;
    const who = p ? `[${fullName(p)}](${url(`/players/${p.id}`)})` : "Unknown player";
    const team = t ? "" : ` · ${teamOf(d, r.team)?.abbr || "FA"}`;
    return `${medal[r.rank - 1] || `\`${String(r.rank).padStart(2)}.\``} ${p?.pos || ""} ${who}${team} · **${r.value}**${r.detail ? ` (${r.detail})` : ""}`;
  });
  const scope = t ? `${t.city} ${t.name}` : "League";
  return {
    title: `${scope} leaders: ${cat.label}`,
    url: url("/leaders"),
    color: t ? hexColor(t.primary) : BRAND,
    footer,
    description: (lines.join("\n") || "Nobody has a stat in this category yet.")
      + `\n\n-# ${d.season.year} regular season${cat.minNote ? ` · minimum ${cat.minNote}` : ""}${total > rows.length ? ` · ${total} players qualify` : ""}`,
  };
}

// Pictures drawn here and attached (2026-12-15): /player, /stats, /amnesty, /playabilityrec. Each draws from the data the
// command already loaded and attaches the PNG; if drawing fails the embed keeps the signed link to its /api/discord route.

/** /player: the card, front and back side by side, with a one-line caption. */
async function playerCmd(lg: LinkedLeague, d: LeagueData, p: Player, url: Url, footer: Footer, base: string): Promise<Message> {
  const t = teamOf(d, p.team);
  const flags = [p.ps && "practice squad", p.ir && "IR", p.injury > 0 && `injured ${p.injury} wk`].filter(Boolean).join(" · ");
  const file = await drawPng(() => cardPicture(lg.slug, d, p, "both"), `card-${p.id}.png`);
  return { file, embeds: [{
    title: fullName(p), url: url(`/players/${p.id}`), color: hexColor(t?.primary), footer,
    description: `${p.pos} · ${teamLabel(t)} · ${p.ovr} OVR · ${devName(p.dev)}${flags ? ` · ${flags}` : ""}`,
    image: { url: attached(file, () => cardImageUrl(base, lg.slug, p.id, "both", `${d.pulledAt}|${p.nick ?? ""}`)) },
  }] };
}

/** /stats: the league's (or one team's) leaders, optionally one position group's, or every team ranked (by:Teams, 2026-11-22; the team box just highlights that team). */
async function statsPictureCmd(lg: LinkedLeague, d: LeagueData, cat: StatCat, t: Team | undefined, byTeam: boolean, url: Url, footer: Footer, base: string, group?: DiscordPosGroup): Promise<Message> {
  const file = await drawPng(() => (byTeam ? renderTeamStats(d, cat, t, lg.name) : renderStats(d, cat, t, lg.name, group)), "stats.png");
  const link = () => statsImageUrl(base, lg.slug, cat.key, t?.id, byTeam, d.pulledAt, group?.key);
  const title = byTeam ? `Team leaders: ${cat.label}` : `${t ? `${t.city} ${t.name}` : "League"}${group ? ` ${group.name}` : ""} leaders: ${cat.label}`;
  return { file, embeds: [{ title, url: url("/leaders"), color: t ? hexColor(t.primary) : BRAND, footer, image: { url: attached(file, link) } }] };
}

/** /players: the list as a picture under a short caption. Nothing on the message edits it later (no page buttons), so the one file is all it needs. */
async function playersPictureCmd(lg: LinkedLeague, d: LeagueData, q: PlayersQuery, v: PlayersView, url: Url, footer: Footer, base: string): Promise<Message> {
  const file = await drawPng(() => renderPlayers(v, lg.name), "players.png");
  return { file, embeds: [playersEmbed(v, url, footer, attached(file, () => playersImageUrl(base, lg.slug, playersKey(q), d.pulledAt)))] };
}

/** /expiring with no team: the league's top 25 expiring contracts as a picture. If it can't be drawn (or Discord
 *  refuses the upload) the list goes as text, with the signed image link. Nobody expiring: a text reply, no picture. */
async function expiringLeagueCmd(lg: LinkedLeague, d: LeagueData, url: Url, footer: Footer, base: string): Promise<Message> {
  const v = expiringView(d);
  const embed: Embed = { title: "League: expiring contracts", url: url("/players?exp=1"), color: BRAND, footer };
  if (!v.total) return { embeds: [{ ...embed, description: "Nobody on a team is in the last year of his deal." }] };
  const file = await drawPng(() => renderExpiring(v, lg.name), "expiring.png");
  const link = () => expiringImageUrl(base, lg.slug, d.pulledAt);
  const caption = `Top ${v.rows.length} of ${v.total} player${v.total === 1 ? "" : "s"} in the last year of their deal, by overall. Add \`team:\` for one team.`;
  // The list in words, for when there's no attached picture.
  const list = () => v.rows.map(({ p, ask }, k) =>
    `${k + 1}. ${p.pos} ${fullName(p)} **${p.ovr}**${devMark(p.dev)} · ${teamOf(d, p.team)!.abbr} · age ${p.age} · now ${money(p.contract.capHit)} · ${ask ? `ask ${money(ask.apy)}/yr` : "no ask"}`).join("\n");
  const asText = (): Message => ({ embeds: [{ ...embed, description: clip(`${caption}\n\n${list()}`, 4096), image: { url: attached(undefined, link) } }] });
  return file ? { file, embeds: [{ ...embed, description: caption, image: { url: attached(file, link) } }], fileFallback: asText } : asText();
}

/** /amnesty: the contract chart (not for a free agent, who has nothing to amnesty). */
async function amnestyCmd(lg: LinkedLeague, d: LeagueData, p: Player, url: Url, footer: Footer, base: string): Promise<Message> {
  const file = p.team ? await drawPng(() => renderAmnesty(d, p, lg.name), "amnesty.png") : undefined;
  return { file, embeds: [amnestyEmbed(d, p, url, footer, p.team ? attached(file, () => amnestyImageUrl(base, lg.slug, p.id, d.pulledAt)) : undefined)] };
}

/**
 * /playabilityrec: a player's chart, or a team's lineup. A team lineup can be several pictures (Offense, Defense, Special
 * teams): each is attached as its own file (lineup-<part>.png) and each embed points at its own attachment.
 */
async function abilityRecCmd(i: Interaction, lg: LinkedLeague, d: LeagueData, url: Url, footer: Footer, base: string): Promise<Message> {
  // A player: his chart. A team: its lineup (the show box picks the whole team, a side or a position group).
  // Both: the player wins. /league has no show box, so its group box stands in for it.
  const ask = abilityRecRequest(opt(i, "player"), opt(i, "team"), opt(i, "show") ?? opt(i, "group"));
  if (ask.mode === "none") return reply(NO_REQUEST_TEXT);
  if (ask.mode === "badshow") return reply(BAD_SHOW_TEXT);
  const scheme = parseSchemeChoice(opt(i, "scheme"));
  const { rules, cycleSources } = await abilityRecInputs(lg.slug, d);
  if (ask.mode === "team") {
    const t = findTeam(d, opt(i, "team"));
    if (!t) return reply("No team by that name.");
    const model = lineupRecModel({ d, team: t, filter: ask.filter, slug: lg.slug, rules, cycleSources, scheme, url });
    // The whole team is one picture when it fits, else an Offense, a Defense and a Special teams picture (lineupRecImage.tsx)
    const pictures = lineupPictures(await abilityRecMetrics(), model).map((x) => x.id);
    const show = lineupFilterParam(ask.filter);
    const drawn = await Promise.all(pictures.map((part) => drawPng(async () => (await renderLineupRec(model, part)) ?? Promise.reject(new Error(`no ${part} picture`)), `lineup-${part}.png`)));
    const files = drawn.filter((f): f is FileUpload => Boolean(f));
    // Each part uses its own file when it was drawn; one that failed keeps its signed link.
    const imageUrl = (part: string, v: string) => attached(drawn[pictures.indexOf(part as (typeof pictures)[number])], () => abilityRecLineupImageUrl(base, lg.slug, t.id, show, scheme, part, v));
    return { files, embeds: lineupRecEmbeds(model, pictures, footer, imageUrl, abilityRecVersion({ d, rules, cycleSources })) };
  }
  const p = findPlayer(d, opt(i, "player"));
  if (!p) return reply("No player by that name. Pick one from the list as you type.");
  // A chart picture with a short text summary; Normal/Star players get the short text reply (no picture).
  const model = abilityRecModel({ d, p, slug: lg.slug, rules, cycleSources, scheme, url, footer });
  const file = model.kind === "full" ? await drawPng(() => renderAbilityRec(lg.slug, model, p), `abilityrec-${p.id}.png`) : undefined;
  const imageUrl = (v: string) => attached(file, () => abilityRecImageUrl(base, lg.slug, p.id, scheme, v));
  return { file, embeds: [playerAbilityRecEmbed({ d, p, slug: lg.slug, rules, cycleSources, scheme, url, footer, imageUrl, model })] };
}

// /standings and /playoffs (Nick, 2026-12-15): pictures like /power, a short embed around them.
// The picture is drawn here and attached; if that fails the embed links the signed image route instead.
async function standingsCmd(lg: LinkedLeague, d: LeagueData, url: Url, footer: Footer, base: string): Promise<Message> {
  const file = await drawPng(() => renderStandings(d, lg.name), "standings.png");
  return { file, embeds: [standingsEmbed(url, footer, file ? "attachment://standings.png" : standingsImageUrl(base, lg.slug, d.pulledAt))] };
}

async function playoffsCmd(lg: LinkedLeague, d: LeagueData, url: Url, footer: Footer, base: string): Promise<Message> {
  const file = await drawPng(() => renderPlayoffs(d, lg.name), "playoffs.png");
  return { file, embeds: [playoffsEmbed(d, url, footer, file ? "attachment://playoffs.png" : playoffsImageUrl(base, lg.slug, d.pulledAt))] };
}

// /draftorder: round 1 of the next draft as a picture; a traded pick shows its holder and "(via <original team>)".
async function draftOrderCmd(lg: LinkedLeague, d: LeagueData, url: Url, footer: Footer, base: string): Promise<Message> {
  const owners = await draftOrderOwners(lg, d);
  const link = () => ({ embeds: [draftOrderEmbed(d, url, footer, draftOrderImageUrl(base, lg.slug, `${d.pulledAt}|${owners ? ownersKey(owners) : "untracked"}`))] });
  const file = await drawPng(() => draftOrderPicture(lg, d, owners), "draftorder.png");
  return file ? { file, embeds: [draftOrderEmbed(d, url, footer, "attachment://draftorder.png")], fileFallback: link } : link();
}

function draftOrderEmbed(d: LeagueData, url: Url, footer: Footer, image: string): Embed {
  return { title: `${nextDraftYear(d)} Draft order · Round 1`, url: url("/draft"), color: BRAND, footer, image: { url: image } };
}

function standingsEmbed(url: Url, footer: Footer, image: string): Embed {
  return { title: "Standings", url: url("/standings"), color: BRAND, footer, image: { url: image } };
}

function playoffsEmbed(d: LeagueData, url: Url, footer: Footer, image: string): Embed {
  return {
    title: playoffsTitle(playoffPicture(d)), url: url("/playoffs"), color: BRAND, footer, image: { url: image },
    description: `-# ${PLAYOFF_LEGEND}. NFL tiebreakers; tie notes on the site.`,
  };
}

function scoresEmbed(d: LeagueData, stage: number, week: number, url: Url, footer: Footer): Embed {
  const games = gamesForWeek(d, stage, week).filter((g) => g.home && g.away);
  const name = (id: number) => teamOf(d, id)?.abbr || "TBD";
  const lines = games.map((g) => {
    if (!g.final) return `${name(g.away)} @ ${name(g.home)} · not played yet`;
    const awayWon = g.as > g.hs;
    const a = `${name(g.away)} ${g.as}`, h = `${name(g.home)} ${g.hs}`;
    return `${awayWon ? `**${a}**` : a} @ ${!awayWon && g.hs !== g.as ? `**${h}**` : h}${g.simmed ? " · sim" : ""}`;
  });
  return { title: `Scores: ${weekTitle(d, stage, week)}`, url: url("/scores"), color: BRAND, footer, description: lines.join("\n") || "No games this week." };
}

// ---------- /schedule (Nick, 2026-11-19) ----------
type Kickoffs = Map<number, { closeAt: string }>;

/** One week: every game, the score once it's final, otherwise records and the kickoff on file. */
function weekScheduleEmbed(d: LeagueData, stage: number, week: number, kick: Kickoffs, url: Url, footer: Footer): Embed {
  const games = gamesForWeek(d, stage, week).filter((g) => g.home && g.away);
  const lines = games.map((g) => {
    const a = teamOf(d, g.away), h = teamOf(d, g.home);
    const an = a?.abbr || "TBD", hn = h?.abbr || "TBD";
    if (g.final) {
      const awayWon = g.as > g.hs, tie = g.as === g.hs;
      const x = `${an} ${g.as}`, y = `${hn} ${g.hs}`;
      return `${awayWon ? `**${x}**` : x} @ ${!awayWon && !tie ? `**${y}**` : y} · final${g.simmed ? " (sim)" : ""}`;
    }
    const k = kick.get(g.id);
    return `${an} (${a ? record(a) : "-"}) @ ${hn} (${h ? record(h) : "-"}) · ${k ? `⏰ ${fmtET(k.closeAt)}` : "no kickoff set"}`;
  });
  const done = games.filter((g) => g.final).length;
  const head = games.length ? `${done} of ${games.length} game${games.length === 1 ? "" : "s"} final.` : "";
  return { title: `Schedule: ${d.season.year} ${weekTitle(d, stage, week)}`, url: url("/scores"), color: BRAND, footer, description: [head, ...lines].filter(Boolean).join("\n") || "No games this week." };
}

/** One team's whole season: every regular-season week (byes included) and any playoff games, with results. */
function teamScheduleEmbed(d: LeagueData, t: Team, kick: Kickoffs, url: Url, footer: Footer): Embed {
  const mine = d.games.filter((g) => g.stage === 1 && g.home && g.away && (g.home === t.id || g.away === t.id));
  const regWeeks = [...new Set(d.games.filter((g) => g.stage === 1 && g.week < 18).map((g) => g.week))].sort((a, b) => a - b);
  const byWeek = new Map(mine.map((g) => [g.week, g]));
  const weeks = [...new Set([...regWeeks, ...mine.map((g) => g.week)])].sort((a, b) => a - b);
  const lines = weeks.map((wk) => {
    const now = d.season.stage === 1 && d.season.week === wk ? "▶ " : "";
    const label = wk < 18 ? `Wk ${wk + 1}` : weekTitle(d, 1, wk);
    const g = byWeek.get(wk);
    if (!g) return `${now}${label} · Bye`;
    const home = g.home === t.id;
    const opp = teamOf(d, home ? g.away : g.home);
    const vs = `${home ? "vs" : "@"} ${opp?.abbr || "TBD"}`;
    if (g.final) {
      const us = home ? g.hs : g.as, them = home ? g.as : g.hs;
      const res = us > them ? "W" : us < them ? "L" : "T";
      return `${now}${label} · ${vs} · **${res} ${us}-${them}**${g.simmed ? " (sim)" : ""}`;
    }
    const k = kick.get(g.id);
    return `${now}${label} · ${vs}${opp ? ` (${record(opp)})` : ""}${k ? ` · ⏰ ${fmtET(k.closeAt)}` : ""}`;
  });
  return {
    title: `${t.city} ${t.name}: ${d.season.year} schedule`, url: url(`/teams/${t.abbr.toLowerCase()}`), color: hexColor(t.primary), footer,
    description: [`Record ${record(t)} · ${t.division}`, "", ...lines].join("\n").slice(0, 4000) || "No games on the schedule.",
  };
}

/** For scripts/discord/preview.ts: the embeds without Discord or the database. */
export const _preview = { expiringLeagueCmd, expiringEmbed, playersPictureCmd, compareCmd, twsCmd, playerCmd, statsPictureCmd, abilityRecCmd, amnestyCmd, gameLogCmd, yearLogCmd, openPackReply, playersEmbed, playersView, statsEmbed, twsEmbed, playerEmbed, playerAbilityRecEmbed, contractEmbed, teamCapEmbed, leagueCapEmbed, teamEmbed, standingsEmbed, playoffsEmbed, scoresEmbed, weekScheduleEmbed, teamScheduleEmbed, amnestyEmbed, autocompletePlayers: searchPlayers };

// ---------- /kickoff: when betting closes on a game (Nick, 2026-11-13) ----------
// The two teams' managers (linked with /connect) or an admin can set it; once it has
// passed only an admin can change it. Every change is kept and shown publicly.
async function kickoff(i: Interaction, lg: LinkedLeague, d: LeagueData, url: (p?: string) => string): Promise<Message> {
  if (!(await marketsShared())) return reply("League betting isn't switched on yet (the commissioner needs to run the markets setup in Supabase).");
  const tv = opt(i, "team");
  const timeRaw = String(opt(i, "time") ?? "").trim();
  const dateRaw = String(opt(i, "date") ?? "").trim();
  const remove = opt(i, "remove") === true;
  if (remove && (timeRaw || dateRaw)) return reply("Use either remove or a time, not both.");
  let closes: Awaited<ReturnType<typeof closeTimesStrict>>;
  try { closes = await closeTimesStrict(lg.id, d.season.year); }
  catch (e) { console.error("kickoff read", lg.id, (e as Error).message); return reply(KICKOFF_UNREAD); }
  const name = (t?: Team) => (t ? `${t.city} ${t.name}` : "TBD");
  const teams = new Map(d.teams.map((t) => [t.id, t]));
  const line = (g: (typeof d.games)[number]) => {
    const c = closes.get(g.id);
    const status = g.final ? "final" : c ? (Date.parse(c.closeAt) <= Date.now() ? `closed ${fmtET(c.closeAt)}` : `closes **${fmtET(c.closeAt)}** (set by ${c.by})`) : "no kickoff set";
    return `${teams.get(g.away)?.abbr ?? "?"} @ ${teams.get(g.home)?.abbr ?? "?"}: ${status}`;
  };
  if (!tv) {
    if (remove) return reply("Pick a team too, e.g. `/kickoff team:Bears remove:true`.");
    if (timeRaw || dateRaw) return reply("Pick a team too, e.g. `/kickoff team:Bears time:9pm`.");
    const inWeek = (w: number) => d.games.filter((g) => g.stage === d.season.stage && g.week === w && g.home && g.away);
    const week = inWeek(d.season.week), next = inWeek(d.season.week + 1);
    if (!week.length && !next.length) return reply("No games this week.");
    const parts = [`**Kickoffs, ${d.season.title}**`, week.length ? week.map(line).join("\n") : "No games this week."];
    if (next.length) parts.push("**Next week** (use `week:next` to set one)", next.map(line).join("\n"));
    return reply(`${clip(parts.join("\n"), 1800)}\n${url("/markets?cat=games")}`, false);
  }
  const t = findTeam(d, tv);
  if (!t) return reply("No team by that name.");
  const wk = String(opt(i, "week") ?? "this");
  const g = teamGameThisWeek(d, t.id, wk === "next" ? 1 : 0) ?? (wk === "this" && !teamGameThisWeek(d, t.id) ? teamGameThisWeek(d, t.id, 1) : undefined);
  const problem = kickoffProblem(d, g);
  if (problem) return reply(problem);
  if (dateRaw && !timeRaw) return reply("Add the time of day too, e.g. `/kickoff team:Bears date:12/14 time:8:30pm`.");
  if (!timeRaw && !remove) return reply(line(g!), false);
  const found = await linkedUser(i), caller = found ?? null;
  const denied = kickoffPermission({
    admin: await isLeagueAdmin(i), userTeam: caller ? await teamsOfUser(lg.id, caller).catch(() => null) : null,
    homeAbbr: teams.get(g!.home)?.abbr || "", awayAbbr: teams.get(g!.away)?.abbr || "", current: closes.get(g!.id),
  });
  // an admin passes without the link; anyone else is told it couldn't be checked, not that they aren't linked
  if (denied) return reply(found === undefined ? LINK_UNREAD : notAdmin(i, caller ? denied : `${denied} If you run one of these teams, link your Discord first with /connect.`));
  if (remove) {
    // a postponed game: log a removal so the game is open until played or a new kickoff is set (permission is the same as changing it)
    const was = closes.get(g!.id);
    const cant = kickoffRemoveProblem(was, Boolean(g!.final));
    if (cant) return reply(cant);
    const by = i.member?.user || i.user;
    try { await clearCloseTime(lg.id, d.season.year, g!.id, { kind: "discord", id: by?.id || "", name: by?.global_name || by?.username || "Discord user" }); }
    catch (e) { return reply((e as Error).message); }
    const rid = g!.id;
    after(async () => { await refreshGameChannelMessage(lg.slug, rid); await refreshGame(lg.slug, rid).catch((e) => console.error("kickoff refresh", (e as Error).message)); });
    return reply(`🕒 Kickoff removed for **${name(teams.get(g!.away))} at ${name(teams.get(g!.home))}** (was ${fmtET(was!.closeAt)}). Betting stays open until the game is played or a new kickoff is set. Removed by ${by?.global_name || by?.username || "Discord user"}; logged publicly. ${url(`/markets/game-${g!.id}`)}`, false);
  }
  const tz = TIMEZONES[String(opt(i, "timezone") ?? "ET")] || TIMEZONES.ET;
  const when = dateRaw ? parseKickoffDate(dateRaw, timeRaw, tz) : parseKickoff(timeRaw, tz);
  if (!when && dateRaw) return reply("I couldn't read that date and time (or it's in the past or more than two weeks out). Try `date:12/14 time:8:30pm`, `date:dec 14 time:8pm` or `date:2026-12-14 time:20:30`.");
  if (!when) return reply("I couldn't read that time. Try `9pm`, `tomorrow 8:30pm`, `sat 7pm`, `in 45m` or `now` (within the next two weeks).");
  const who = i.member?.user || i.user;
  await setCloseTime(lg.id, d.season.year, g!.id, when, { kind: "discord", id: who?.id || "", name: who?.global_name || who?.username || "Discord user" });
  // refresh the game channel after the reply goes out: it rebuilds the market book and edits every bet line, which can outlast the interaction
  const gid = g!.id;
  after(async () => { await refreshGameChannelMessage(lg.slug, gid); await refreshGame(lg.slug, gid).catch((e) => console.error("kickoff refresh", (e as Error).message)); });
  const now = when.getTime() <= Date.now() + 60_000;
  return reply(`${now ? "🔒 Betting is now **closed**" : "⏰ Betting closes"} on **${name(teams.get(g!.away))} at ${name(teams.get(g!.home))}**${now ? "" : ` at **${fmtET(when)}**`} (game and player-prop markets). Set by ${who?.global_name || who?.username}; logged publicly. ${url(`/markets/game-${g!.id}`)}`, false);
}

// ---------- /verifykickoff: an admin checks a finished game's real kickoff (Nick, 2026-11-14) ----------
// Records the verified kickoff and voids every bet (and cancel) on that game placed at or after it.
async function verifyKickoffCmd(i: Interaction, lg: LinkedLeague, d: LeagueData, url: (p?: string) => string): Promise<Message> {
  if (!(await marketsShared())) return reply("League betting isn't switched on yet.");
  const t = findTeam(d, opt(i, "team"));
  if (!t) return reply("No team by that name.");
  const wk = Number(opt(i, "week")) || 0;
  const g = wk ? gameInWeek(d, t, weekIndex(wk))
    : [...d.games].filter((x) => x.stage === 1 && (x.final || x.week <= d.season.week) && (x.home === t.id || x.away === t.id)).sort((a, b) => b.week - a.week)[0] || null;
  if (!g) return reply(wk ? "That team has no game that week." : "That team has no game yet.");
  const remove = opt(i, "remove") === true;
  const timeRaw = String(opt(i, "time") ?? "").trim();
  if (remove && (timeRaw || String(opt(i, "date") ?? "").trim())) return reply("Use either remove or a time, not both.");
  if (remove) {
    let current: Awaited<ReturnType<typeof closeTimeOf>>;
    try { current = await closeTimeOf(lg.id, d.season.year, g.id); }
    catch (e) { console.error("kickoff read", lg.id, (e as Error).message); return reply(KICKOFF_UNREAD); }
    const cant = verifiedRemoveProblem(current, Boolean(g.final));
    if (cant) return reply(cant);
    const by = i.member?.user || i.user;
    try { await clearCloseTime(lg.id, d.season.year, g.id, { kind: "discord", id: by?.id || "", name: by?.global_name || by?.username || "Admin" }); }
    catch (e) { return reply((e as Error).message); }
    const teams = new Map(d.teams.map((x) => [x.id, x]));
    after(async () => { await refreshGameChannelMessage(lg.slug, g.id); await refreshGame(lg.slug, g.id).catch((e) => console.error("verifykickoff remove refresh", (e as Error).message)); });
    return reply(`🕒 Kickoff removed for **${teams.get(g.away)?.abbr} @ ${teams.get(g.home)?.abbr}** (was ${fmtET(current!.closeAt)}${current!.kind === "verified" ? ", verified" : ""}). Betting is open again until the game is played or a new kickoff is set. Removed by ${by?.global_name || by?.username || "Admin"}; logged publicly. ${url(`/markets/game-${g.id}`)}`, false);
  }
  if (!timeRaw) return reply("Add the time it really kicked off (e.g. `time:9pm`), or `remove:true` to take the kickoff off.");
  const tz = TIMEZONES[String(opt(i, "timezone") ?? "ET")] || TIMEZONES.ET;
  const dateRaw = String(opt(i, "date") ?? "").trim();
  const when = dateRaw ? parseKickoffPastDate(dateRaw, timeRaw, tz) : parseKickoffPast(timeRaw, tz);
  if (!when) return reply(dateRaw ? "I couldn't read that date and time (it has to have already happened, within the last 3 weeks). Try `date:12/9 time:9pm` or `date:dec 9 time:8:30pm`." : "I couldn't read that time. Try `9pm`, `sat 7pm`, `yesterday 8:30pm`, `2h ago`, or pick a `date` (the real kickoff, in the last 3 weeks).");
  let books: Awaited<ReturnType<typeof booksOf>>;
  try { books = await booksOf(lg.slug); }
  catch (e) { console.error("verify tickets setting", (e as Error).message); return reply("Couldn't read the league's Tickets setting, so nothing was changed. Try again in a minute."); }
  const who = i.member?.user || i.user;
  const r = await verifyKickoff({ leagueId: lg.id, season: d.season.year, d, book: marketBook(d), gameId: g.id, kickoff: when, ...books, by: { kind: "discord", id: who?.id || "", name: who?.global_name || who?.username || "Admin" } });
  // the channel's kickoff line and the lines: also when something after the record went wrong
  const refresh = () => {
    const work = async () => { await refreshGameChannelMessage(lg.slug, g.id); await refreshGame(lg.slug, g.id).catch((e) => console.error("verifykickoff refresh", (e as Error).message)); };
    try { after(work); } catch { void work(); } // no request to wait for (tests)
  };
  if (!r.ok) { if (r.recorded) refresh(); return reply(r.error); }
  const teams = new Map(d.teams.map((x) => [x.id, x]));
  const game = `${teams.get(g.away)?.abbr} @ ${teams.get(g.home)?.abbr}`;
  if (!g.final) {
    refresh();
    return reply(`✅ Kickoff for **${game}** set to **${fmtET(when)}** (verified). The game isn't final yet, so ${r.pending ? `**${r.pending} bet${r.pending === 1 ? " was" : "s were"} placed after it**; run \`/verifykickoff\` again once the game is final and synced to void ${r.pending === 1 ? "it" : "them"}` : "no bets were placed after it so far; run `/verifykickoff` again once it's final if any show up"}.`, false);
  }
  if (!r.voided.length) return reply(`✅ Kickoff for **${game}** verified as **${fmtET(when)}**. No bets were placed after it.`, false);
  const names = await memberNames([...new Set(r.voided.map((v) => v.user_id))]);
  const lines = r.voided.slice(0, 15).map((v) => `• ${names.get(v.user_id) || "Member"}: ${v.kind === "buy" ? "bet" : "cancel"} ${Math.round(Number(v.qty))} ${v.side === "yes" ? "Yes" : "No"} (${v.market_key}) at ${fmtET(v.created_at)}`);
  return reply(`⛔ Kickoff for **${game}** verified as **${fmtET(when)}**. Voided ${r.voided.length} bet${r.voided.length === 1 ? "" : "s"} placed after it:\n${lines.join("\n")}${r.voided.length > 15 ? `\n…and ${r.voided.length - 15} more` : ""}\nThe corrections show up in the next payouts report (and in the trade log: ${url("/markets/activity")}).`, false);
}

// ---------- /balance and /bets (Tickets) ----------
/** /picks: one team's picks by draft (own, acquired, traded away), or every pick that changed hands. */
function picksEmbed(d: LeagueData, l: PickLedger, t: Team | null, year: number | null, url: (p?: string) => string, footer: { text: string }) {
  const R = ["", "1st", "2nd", "3rd", "4th", "5th", "6th", "7th"];
  const abbr = (id: number) => d.teams.find((x) => x.id === id)?.abbr || "?";
  const years = year ? l.years.filter((y) => y === year) : l.years;
  if (!years.length) return { title: "Draft picks", description: `The tracker covers the ${l.years.join(", ")} drafts.`, footer };
  if (t) {
    const held = teamPicks(l, t.id), gone = picksGone(l, t.id);
    const fields = years.map((y) => {
      const own = held.filter((p) => p.y === y && p.o === t.id).map((p) => p.r);
      const extra = held.filter((p) => p.y === y && p.o !== t.id).map((p) => `+ ${R[p.r]} (via ${abbr(p.o)})`);
      const out = gone.filter((p) => p.y === y).map((p) => `~~${R[p.r]}~~ → ${abbr(p.owner)}`);
      return { name: `${y} draft (${held.filter((p) => p.y === y).length} picks)`, value: [own.length ? `Own: ${own.map((r) => R[r]).join(", ")}` : "None of its own", ...extra, ...out].join("\n").slice(0, 1024), inline: true };
    });
    return { title: `${t.city} ${t.name}: draft picks`, url: url(`/draft?team=${t.abbr.toLowerCase()}`), color: hexColor(t.primary), fields, footer };
  }
  const moved = [...l.picks.values()].filter((p) => years.includes(p.y) && p.owner !== p.o).sort((a, b) => a.y - b.y || a.r - b.r || abbr(a.o).localeCompare(abbr(b.o)));
  const lines = moved.map((p) => `${p.y} ${R[p.r]} (${abbr(p.o)}) → **${abbr(p.owner)}**`);
  return {
    title: "Draft picks that changed hands",
    url: url("/draft"),
    description: (lines.length ? lines.join("\n") : "No picks have changed hands in these drafts.").slice(0, 4000),
    fields: l.notes.length ? [{ name: "⚠️ For a commissioner to check", value: l.notes.slice(0, 5).map((n) => `• ${n}`).join("\n").slice(0, 1024) }] : [],
    footer: { text: `${footer.text} · add team: for one team's full list` },
  };
}

/** /tradeblock: the list (team/position filters), or a manager adding/removing one of his players. */
async function tradeBlockCmd(i: Interaction, lg: LinkedLeague, d: LeagueData, footer: Footer): Promise<Message> {
  const action = String(opt(i, "action") ?? "");
  const tv = opt(i, "team"), gv = String(opt(i, "position") ?? "");
  const group = gv ? DISCORD_POS_GROUPS.find((g) => g.key === gv) : undefined;
  if (!action) {
    let t: Team | undefined;
    if (tv != null && tv !== "") { t = findTeam(d, tv); if (!t) return reply("No team by that name."); }
    if (opt(i, "player") != null) return reply("To add or remove a player, pick an action too: `/tradeblock action:Add a player player:<name>`.");
    return { embeds: [tradeBlockEmbed(d, lg.slug, blockStateOf(lg.settings), { teamId: t?.id, group }, footer)] };
  }
  const p = findPlayer(d, opt(i, "player"));
  if (!p) return reply("Pick the player too (start typing his name in the player box).");
  if (!p.team || p.gone) return reply(`${fullName(p)} isn't on a team, so he can't go on the trade block.`);
  const t = teamOf(d, p.team);
  // Same lock as nicknames: the person running his team (EA account linked to their Discord with /connect).
  // Admins can do CPU teams' players, and can take anyone off (cleanup).
  const found = await linkedUser(i), caller = found ?? null;
  const mine = caller ? await teamsOfUser(lg.id, caller).catch(() => [] as string[]) : [];
  const manager = Boolean(t && mine.some((a) => a.toLowerCase() === t.abbr.toLowerCase()));
  const admin = !manager && (await isLeagueAdmin(i));
  const allowed = manager || (admin && (!t?.user || action === "remove"));
  if (!allowed) {
    if (found === undefined) return reply(LINK_UNREAD);
    return reply(notAdmin(i, caller
      ? `Only the person running the ${teamLabel(t)} can put their players on or off the trade block.`
      : `Only the person running the ${teamLabel(t)} can do that. If that's you, link your Discord first with /connect.`));
  }
  const who = `<@${userId(i)}>`;
  const r = await setManualBlock(lg, d, p, action === "add", { by: `discord:${userId(i)}`, who, note: String(opt(i, "note") ?? "") });
  return reply(r.ok ? r.text : r.error);
}

/** The site account the caller linked; null: none; undefined: it couldn't be checked. */
async function linkedUser(i: Interaction): Promise<string | null | undefined> {
  return userForDiscord(userId(i)).catch((e: Error) => { console.error("linked account", e.message); return undefined; });
}
async function floaterCmd(i: Interaction, lg: LinkedLeague): Promise<Message> {
  const action = String(opt(i, "action") || "list");
  if (action === "list") {
    const all = Object.values(await leagueFloaters(lg.id)).filter(activeFloater);
    if (!all.length) return reply(`${lg.name} has no floaters. Add one with \`/floater action:Add user:@someone\`.`);
    return reply([`🎈 **Floaters in ${lg.name}** (bet for bragging rights: same rules, on the leaderboard, no Ticket prizes or payouts)`,
      ...all.map((f) => `• <@${f.discord}> since ${fmtET(f.stints[f.stints.length - 1].since)}`)].join("\n"));
  }
  const target = String(opt(i, "user") || "");
  if (!target) return reply("Pick the member with `user:`.");
  const u = i.data?.resolved?.users?.[target];
  if (u?.bot) return reply("Bots can't be floaters.");
  const name = i.data?.resolved?.members?.[target]?.nick || u?.global_name || u?.username || "Floater";
  const who = i.member?.user || i.user;
  try {
    const r = action === "remove"
      ? await removeFloater({ leagueId: lg.id, discordId: target, name })
      : await addFloater({ leagueId: lg.id, leagueName: lg.name, discordId: target, name, by: who?.id || "" });
    return r.ok ? reply(r.text, false) : reply(r.error);
  } catch (e) {
    return reply(`Couldn't change that: ${(e as Error).message}. Nothing may have changed; try again.`);
  }
}

async function balanceCmd(i: Interaction, lg: LinkedLeague): Promise<Message> {
  // Nick, 2026-12-06: what you can bet, what's riding on open bets, and what you'd win (and, in Option B,
  // the Ticket prize that corresponds to it).
  const mi = await marketModeOf(lg.slug);
  const uid = await linkedUser(i);
  if (uid === undefined) return reply(LINK_UNREAD);
  if (!uid) return reply("Link your Discord to your CFM Manager account first: run /connect.");
  const d = await getLeagueData(lg.slug);
  if (!d) return reply("No league data yet.");
  const eco = await economyOf(lg.id).catch(() => ({ cut: 0, floor: 0, cashoutFee: 0 }));
  const n = (x: number) => Math.round(x).toLocaleString("en-US");
  const winPay = (qty: number, cost: number, unit: number) => qty * unit - Math.max(0, qty * unit - cost) * eco.cut;
  if (mi.mode === "prize") {
    const books = openPrizeBooks(d);
    if (!books.length) return reply("No game weeks are open for betting right now.");
    const st = await prizeState(lg.id, d, uid, true, priceIndex(marketBook(d)));
    const floater = await isFloater(lg.id, uid).catch(() => false); // bragging rights only: no prize lines
    const { data: pos, error } = await admin2().from("market_positions").select("season, qty, cost").eq("league_id", lg.id).in("season", books).eq("user_id", uid);
    if (error) { console.error("balance", lg.id, error.message); return reply("Couldn't read your bets right now. Try again in a minute."); }
    const fields = (st.prize?.weeks || []).map((w) => {
      const mine = (pos || []).filter((p) => Number(p.season) === w.book);
      // every open bet winning adds its profit on top of the prize profit so far
      const best = Math.round(w.profit + mine.reduce((a, p) => a + winPay(Number(p.qty), Number(p.cost), PRIZE_UNIT) - Number(p.cost), 0));
      return {
        name: `🗓️ ${w.title}`,
        value: [
          w.unknown === "balance" ? "⚠️ Couldn't read your balance just now. Try again in a minute." : `💰 **${n(w.cash)}** chips to bet${w.inBets ? ` · 🎯 ${n(w.inBets)} in ${mine.length} bet${mine.length === 1 ? "" : "s"}` : ""}`,
          w.unknown === "profit" ? "⚠️ Couldn't work out your prize profit just now. Try again in a minute." : w.unknown ? "" : `📈 Prize profit so far: **${w.profit >= 0 ? "+" : "−"}${n(Math.abs(w.profit))}**${floater ? "" : ` → 🏆 **${n(w.prize)} Tickets**`}`,
          !w.unknown && mine.length ? `🚀 If every open bet hits: **+${n(Math.max(0, best))}**${floater ? "" : ` → 🏆 **${n(prizeFor(best, rulesForBook(st.prize!.rules, w.book)))} Tickets**`}` : "",
          floater || w.unknown ? "" : w.next ? `-# Next step: ${n(w.next.tickets)} Tickets at +${n(w.next.need)} more profit` : `-# You're at the ${n(st.prize!.rules.cap)}-Ticket weekly cap`,
        ].filter(Boolean).join("\n"),
        inline: false,
      };
    });
    return { embeds: [{ title: floater ? "🎈 Your weekly balances (floater)" : "🎲 Your weekly balances", color: 0x3e8bff, fields,
      footer: { text: floater
        ? `${n(st.prize!.rules.start)} chips per game week · floaters play for the leaderboard only: no Ticket prizes`
        : `${n(st.prize!.rules.start)} chips per game week · profit → Ticket prize (500–${n(st.prize!.rules.cap)}) once the week's games are final` } }], flags: EPHEMERAL };
  }
  const cfg = mi.tickets;
  if (!cfg) return reply("This league bets play money on the site, not Tickets.");
  const disc = await discordOfUser(uid).catch(() => null);
  try {
    const b = await ticketsAvailable(lg.id, uid, cfg, disc?.id || userId(i));
    const { data: pos, error } = await admin2().from("market_positions").select("qty, cost").eq("league_id", lg.id).eq("season", bookKey(d.season.year, true)).eq("user_id", uid);
    if (error) throw new Error(error.message);
    const staked = (pos || []).reduce((a, p) => a + Number(p.cost), 0);
    const ifAll = (pos || []).reduce((a, p) => a + winPay(Number(p.qty), Number(p.cost), 100), 0);
    return {
      embeds: [{
        title: "🎟️ Your Tickets", color: 0x2e7d32,
        fields: [
          { name: "💰 Free to bet", value: `**${n(Math.min(b.ub, b.available))}** Tickets`, inline: true },
          { name: "🏦 UnbelievaBoat", value: `${n(b.ub)} Tickets`, inline: true },
          { name: "⏳ Winnings not added yet", value: `${b.pending >= 0 ? "+" : "−"}${n(Math.abs(b.pending))}`, inline: true },
          { name: "🎯 Open bets", value: pos?.length ? `${pos.length} bet${pos.length === 1 ? "" : "s"}, ${n(staked)} staked` : "None", inline: true },
          { name: "🚀 If every open bet hits", value: pos?.length ? `pays **${n(ifAll)}** (+${n(ifAll - staked)} profit${eco.cut > 0 ? " after the house cut" : ""})` : "—", inline: true },
        ],
        footer: { text: "Stakes leave UnbelievaBoat when you bet · cancels and cash-outs come straight back · admins add winnings from #previous-week-payouts" },
      }],
      flags: EPHEMERAL,
    };
  } catch (e) {
    console.error("ticket balance", lg.id, (e as Error).message);
    return reply("Couldn't check your Tickets balance right now. Try again in a minute.");
  }
}
/** The "🎟️ My bets" button on game channels, #futures and #market-feed ("mkmy"): the same private list as /bets.
 *  (Private replies vanish when you leave the channel, so this is the way back to a Cancel button.) */
export async function myBets(i: Interaction, base: string): Promise<Message> {
  const lg = i.guild_id ? await leagueForGuild(i.guild_id) : null;
  if (!lg) return reply("This server isn't linked to a league (/link).");
  const d = await getLeagueData(lg.slug);
  if (!d) return reply("No league data yet.");
  return betsCmd(i, lg, d, (path = "") => `${base}/l/${lg.slug}${path}`);
}
async function betsCmd(i: Interaction, lg: LinkedLeague, d: LeagueData, url: (p?: string) => string): Promise<Message> {
  const uid = await linkedUser(i);
  if (uid === undefined) return reply(LINK_UNREAD);
  if (!uid) return reply("Link your Discord to your CFM Manager account first: run /connect.");
  // week: filters whichever list was asked for (Open bets is the default). A year with no show: means history.
  const show = opt(i, "show"), wq = opt(i, "week"), yq = opt(i, "year");
  const hasY = yq != null && yq !== "";
  if (show === "settled" || (show !== "open" && hasY)) return settledBetsCmd(i, lg, d, uid, url);
  if (hasY && Number(yq) !== d.season.year) return reply(`Open bets are only for the ${d.season.year} season. Use \`show:Settled\` for earlier seasons.`);
  const week = wq != null && wq !== "" ? weekIndex(Number(wq)) : null;
  const weekLabel = week == null ? "" : weekTitle(d, 1, week);
  const mi = await marketModeOf(lg.slug);
  const tickets = Boolean(mi.tickets);
  const prize = mi.mode === "prize";
  const key = bookKey(d.season.year, tickets);
  // Option B keeps each game week in its own book, so a chosen week is that book (even one no longer open for betting)
  const books = !prize ? [key] : week != null ? [prizeBook(d.season.year, week)] : openPrizeBooks(d);
  const { data, error } = await admin2().from("market_positions").select("season, market_key, outcome_id, side, qty, cost").eq("league_id", lg.id).in("season", books.length ? books : [key]).eq("user_id", uid);
  if (error) { console.error("bets", lg.id, error.message); return reply("Couldn't read your bets right now. Try again in a minute."); }
  // otherwise all bets share one book: a week keeps that week's game and prop bets (futures have no week)
  const inWeek = new Set(d.games.filter((g) => g.stage === 1 && g.week === week).map((g) => g.id));
  const pos = (data || []).filter((p) => { if (week == null || prize) return true; const gid = gameIdOf(p.market_key); return gid != null && inWeek.has(gid); });
  if (!pos.length) return reply(week == null ? `You have no open bets. ${url("/markets")}` : `You have no open bets for ${weekLabel}. For settled ones use \`/bets show:Settled week:${wq}\`. ${url("/markets")}`);
  const view = await marketsForDiscord(lg.slug, marketBook(d), d.season.year, d.season, d);
  const raw = marketBook(d);
  const eco = await economyOf(lg.id).catch(() => undefined);
  const n = (x: number) => (tickets ? `${Math.round(x).toLocaleString("en-US")} Tickets` : prize ? `${Math.round(x).toLocaleString("en-US")} chips` : `$${x.toFixed(2)}`);
  const lines: string[] = [];
  const buttons: Record<string, unknown>[] = [];
  for (const [ix, p] of pos.slice(0, 20).entries()) {
    const m = view?.book.markets.find((x) => x.key === p.market_key);
    const o = m?.outcomes.find((x) => x.id === p.outcome_id);
    const shut = !m || m.closed || m.settled || o?.state !== "open";
    const rawM = withAwardPlayers(raw, d, [[p.market_key, p.outcome_id]]).markets.find((x) => x.key === p.market_key);
    const ext = (ids: string[]) => withAwardPlayers(raw, d, ids.map((id) => [p.market_key, id] as [string, string])).markets.find((x) => x.key === p.market_key);
    const back = !shut && rawM ? await cancelValue(lg.id, Number(p.season), rawM, p.outcome_id, p.side, { qty: Number(p.qty), cost: Number(p.cost) }, tickets, ext, eco, prize ? PRIZE_UNIT : undefined).catch(() => null) : null;
    const fut = isFutures(p.market_key);
    // an earlier week's game is gone from the book: name the bet from the schedule
    const old = m ? null : describeBet(d, { book: Number(p.season), market: p.market_key, outcome: p.outcome_id, side: p.side });
    const what = old ? `${old.pick} (${old.where})` : `${p.side === "yes" ? "Yes" : "No"} · ${o?.label ?? p.outcome_id} (${m?.title})`;
    lines.push(`**${ix + 1}.** ${what} · ${Math.round(Number(p.qty))} for ${n(Number(p.cost))}${o?.state === "open" ? ` · now ${Math.round((p.side === "yes" ? o.p : 1 - o.p) * 100)}%` : ""}${shut ? " · locked" : back != null ? ` · ${fut ? "cash out" : "cancel"} → ${n(back)}` : ""}`);
    if (!shut && buttons.length < 20) buttons.push({ type: 2, style: 4, label: `${fut ? "Cash out" : "Cancel"} #${ix + 1}`, custom_id: `mkc|${p.market_key}|${p.outcome_id}|${p.side}`.slice(0, 100) });
  }
  const rows = [];
  for (let k = 0; k < buttons.length; k += 5) rows.push({ type: 1, components: buttons.slice(k, k + 5) });
  return {
    content: `**Your open bets${week == null ? "" : ` · ${weekLabel}`}**${pos.length > 20 ? ` (first 20 of ${pos.length})` : ""}\n${lines.join("\n")}\nGame and prop bets cancel for what they cost (or what they're worth now, if less) until kickoff. Futures cash out at what they're worth now, less the cash-out fee. ${url("/markets")}`,
    flags: EPHEMERAL,
    components: rows,
  };
}

// /bets show:Settled (Nick, 2026-12-08): "settled bets the user played, with an option for week and year, if no
// timing options are chosen do the current week". With show:Settled: week alone = that week this season; year alone = that whole
// season; both = that week of that season. Cancelled bets aren't listed; voided ones are, as a push.
async function settledBetsCmd(i: Interaction, lg: LinkedLeague, d: LeagueData, uid: string, url: (p?: string) => string): Promise<Message> {
  const wq = opt(i, "week"), yq = opt(i, "year");
  const hasW = wq != null && wq !== "", hasY = yq != null && yq !== "";
  const season = hasY ? Number(yq) : d.season.year;
  const week = hasW ? weekIndex(Number(wq)) : hasY ? null : d.season.week;
  let r: Awaited<ReturnType<typeof getMySettledBets>>;
  try { r = await getMySettledBets({ leagueId: lg.id, slug: lg.slug, d, userId: uid, season, week }); }
  catch (e) { console.error("bets settled", (e as Error).message); return { content: "Couldn't load your settled bets right now. Try again in a minute.", flags: EPHEMERAL }; }
  const range = week == null ? `${season} season` : `${r.weekTitle(season, week)}${season !== d.season.year ? ` ${season}` : ""}`;
  const unit = unitName(r.currency);
  const amt = (x: number, sign = true) => `${fmtAmt(x, r.currency, sign)}${unit ? ` ${unit}` : ""}`;
  if (!r.bets.length) {
    const tip = week === d.season.week && !hasW && !hasY ? " Bets show here once their game is played and settles. Try `week:` or `year:` for earlier ones." : "";
    return { content: `**Your settled bets · ${range}**\nNone.${tip}${r.prize ? `\n🏆 Prize: **${Math.round(r.prize).toLocaleString("en-US")} Tickets**` : ""}`, flags: EPHEMERAL };
  }
  const won = r.bets.filter((b) => b.net > 0.005).length, lost = r.bets.filter((b) => b.net < -0.005).length, push = r.bets.length - won - lost;
  const net = r.bets.reduce((s, b) => s + b.net, 0), staked = r.bets.reduce((s, b) => s + b.staked, 0);
  const head = [
    `**Your settled bets · ${range}**`,
    `${won}-${lost}${push ? `-${push}` : ""} · ${amt(staked, false)} bet · net **${amt(net)}**${r.prize ? ` · 🏆 prize **${Math.round(r.prize).toLocaleString("en-US")} Tickets**` : ""}`,
  ].join("\n");
  const line = (b: MySettled) => {
    const icon = b.net > 0.005 ? "✅" : b.net < -0.005 ? "❌" : "↩️";
    const res = b.net > 0.005 || b.net < -0.005 ? `**${amt(b.net)}**` : "void, stake back";
    const where = b.where && week == null ? ` · ${b.where}` : b.where ? ` · ${b.where.split(" · ").slice(1).join(" · ") || b.where}` : "";
    return `${icon} ${b.pick}${where} · ${amt(b.staked, false)} at ${b.price}% → ${res}`;
  };
  // Discord messages stop at 2,000 characters: list as many as fit, newest week last
  const foot = `\n-# \`/bets show:Settled week: year:\` for other weeks · ${url("/markets/activity")}`;
  const lines: string[] = [];
  let len = head.length + foot.length + 40;
  for (const b of r.bets) {
    const l = line(b).slice(0, 220);
    if (len + l.length + 1 > 1990) break;
    lines.push(l); len += l.length + 1;
  }
  const more = r.bets.length - lines.length;
  return { content: `${head}\n${lines.join("\n")}${more ? `\n…and ${more} more` : ""}${foot}`, flags: EPHEMERAL };
}

// ---------- /prizerules (Nick, 2026-12-06): Option B's weekly balance, prize cap and scale ----------
async function prizeRulesCmd(i: Interaction, lg: LinkedLeague): Promise<string> {
  const weekly = opt(i, "weekly"), cap = opt(i, "cap"), scale = opt(i, "scale"), top = opt(i, "top");
  const minBet = opt(i, "min_bet"), perProp = opt(i, "per_prop"), perGame = opt(i, "per_game");
  const changed = [weekly, cap, scale, top, minBet, perProp, perGame].some((x) => x != null);
  const n = (x: number) => Math.round(x).toLocaleString("en-US");
  if (changed) {
    // without knowing which weeks are open and bet in, a new weekly amount would change balances already in play
    const NOT_SAVED = "Couldn't save that. Try again.";
    const book = (await getLeagueData(lg.slug).catch(() => null));
    // null is also what a failed read gives: only storage saying there's no file yet means no week is open
    if (!book && !(await leagueHasNoData(lg.slug))) return NOT_SAVED;
    const open = book ? openPrizeBooks(book) : [];
    // weeks people have already bet in keep their balance; the new weekly amount starts with the next fresh week
    const { data: used, error } = open.length ? await admin2().from("market_wallets").select("season").eq("league_id", lg.id).in("season", open) : { data: [] as { season: number }[], error: null };
    if (error) { console.error("prizerules", lg.slug, error.message); return NOT_SAVED; }
    const r = await updateLeagueSettings(lg.id, (settings) => {
      const before = prizeRulesOf(settings);
      const starts = { ...((settings.prizeWeekStart as Record<string, number>) || {}) };
      for (const u of used || []) if (!starts[String(u.season)]) starts[String(u.season)] = before.start;
      settings.prizeWeekStart = starts;
      const cur = { ...((settings.prizeRules as Record<string, unknown>) || {}) };
      if (weekly != null) cur.start = Math.round(Number(weekly));
      if (cap != null) cur.cap = Math.max(PRIZE_STEP, Math.floor(Number(cap) / PRIZE_STEP) * PRIZE_STEP);
      if (scale != null && String(scale) in PRIZE_CURVES) cur.curve = String(scale) as PrizeCurve;
      if (top != null) cur.top = Math.max(0, Math.round(Number(top)));
      if (minBet != null) cur.minBet = Math.max(0, Math.round(Number(minBet)));
      if (perProp != null) cur.perProp = Math.max(0, Math.round(Number(perProp)));
      if (perGame != null) cur.perGame = Math.max(0, Math.round(Number(perGame)));
      settings.prizeRules = cur;
      return settings;
    });
    if (!r.ok) return `Couldn't save that: ${r.error}`;
  }
  const fresh = changed ? (await admin2().from("leagues").select("settings").eq("id", lg.id).maybeSingle()).data?.settings as Record<string, unknown> | undefined : lg.settings;
  const rules = prizeRulesOf(fresh || lg.settings);
  const steps = Math.floor(rules.cap / PRIZE_STEP);
  const pick = [1, Math.ceil(steps / 3), Math.ceil((2 * steps) / 3), steps].filter((k, ix, a) => k >= 1 && a.indexOf(k) === ix);
  const who = i.member?.user.global_name || i.member?.user.username || "An admin";
  const isDefault = (Object.keys(DEFAULT_PRIZE_RULES) as (keyof typeof DEFAULT_PRIZE_RULES)[]).every((k) => rules[k] === DEFAULT_PRIZE_RULES[k]);
  const lim = (x: number, what: string) => (x ? `**${n(x)} chips** ${what}` : `no limit ${what}`);
  return [
    changed ? `🏆 **${who}** changed the Option B prize rules.` : `**Option B prize rules**${isDefault ? " (defaults)" : ""}`,
    `• Weekly balance: **${n(rules.start)} chips** per member per game week`,
    `• Prize cap: **${n(rules.cap)} Tickets** per person per week (steps of ${PRIZE_STEP})`,
    `• Scale: **${PRIZE_CURVES[rules.curve].label}**${rules.top ? `, +${n(rules.top)} for the top prize` : ", growing with the weekly balance"}: ${pick.map((k) => `+${n(prizeThreshold(k, rules))} → ${n(k * PRIZE_STEP)}`).join(" · ")}`,
    `• Bet limits: ${rules.minBet ? `min **${n(rules.minBet)}** a bet` : "no minimum"} · ${lim(rules.perProp, "per player prop (all its lines)")} · ${lim(rules.perGame, "per game (lines and props together)")}`,
    `• Playoffs: ${([[18, "Wild Card"], [19, "Divisional"], [20, "Conference"], [22, "Super Bowl"]] as const).map(([w, name]) => { const r = rulesForWeek(rules, w); return `${name} ${r.top ? `+${n(r.top)}` : "scaled"} for ${n(r.cap)}, ${r.perProp ? n(r.perProp) : "no limit"} per prop, ${r.perGame ? n(r.perGame) : "no limit"} per game`; }).join(" · ")}`,
    `• Lowest price and house cut: /economy (a 10% floor keeps long shots to 10x).`,
    changed ? "-# A new weekly amount starts with the next game week nobody has bet in yet; the cap and scale apply to every prize not paid yet, the bet limits to new bets. #how-it-works is updated." : "-# Change with /prizerules weekly:… cap:… scale:… top:… min_bet:… per_prop:… per_game:… (any of them).",
  ].join("\n");
}

// ---------- /marketmode (Nick, 2026-12-06): Option A (real Tickets) or Option B (weekly prizes) ----------
async function marketModeCmd(i: Interaction, lg: LinkedLeague): Promise<string> {
  const pick = opt(i, "option");
  const who = i.member?.user.global_name || i.member?.user.username || "An admin";
  const pr = prizeRulesOf(lg.settings);
  const describe = (m: string) => m === "prize"
    ? `**Option B: weekly prizes.** Everyone gets ${pr.start.toLocaleString("en-US")} chips per game week to bet games and props; a week's profit turns into a Ticket prize (500 to ${pr.cap.toLocaleString("en-US")}, ${PRIZE_CURVES[pr.curve].label.toLowerCase()}) in #previous-week-payouts. Season-long markets are picks. Change these with /prizerules.`
    : m === "tickets" ? "**Option A: real Tickets.** Bets stake members' UnbelievaBoat Tickets; winnings go in #previous-week-payouts."
      : "**Play money** (Tickets aren't set up for this league).";
  if (!pick) return `The Markets are on ${describe((await marketModeOf(lg.slug)).mode)}\n-# Change with /marketmode option:A or option:B.`;
  const mode = pick === "B" ? "prize" : "tickets";
  const r = await updateLeagueSettings(lg.id, (settings) => {
    const cur = { ...((settings.tickets as Record<string, unknown>) || {}) };
    cur.mode = mode;
    if (mode === "tickets") cur.enabled = true;
    cur.field = cur.field === "bank" ? "bank" : "cash";
    settings.tickets = cur;
    return settings;
  });
  if (!r.ok) return `Couldn't save that: ${r.error}`;
  const now = await marketModeOf(lg.slug);
  const warn = mode === "tickets" && now.mode !== "tickets" ? "\n⚠️ Tickets betting needs UnbelievaBoat access for this server (setup page step 5), so the Markets stay on play money until that's done." : "";
  return `🔁 **${who}** switched the Markets to ${describe(mode)}${warn}\nBets already placed keep going: they settle and pay the way they were placed. Run /marketupdate to refresh the channels.`;
}

// ---------- /betcap (Nick, 2026-11-14): per-bet and per-member-per-market caps ----------
async function betCapCmd(i: Interaction, lg: LinkedLeague): Promise<string> {
  const tickets = Boolean(await ticketsConfig(lg.slug).catch(() => null));
  const perBet = opt(i, "per_bet"), perUser = opt(i, "per_user");
  const fmt = (n: number | null) => (n == null ? "no cap" : tickets ? `${n.toLocaleString("en-US")} Tickets` : `$${n.toLocaleString("en-US")}`);
  if (perBet != null || perUser != null) {
    const r = await updateLeagueSettings(lg.id, (settings) => {
      const cur = { ...((settings.betCaps as Record<string, unknown>) || {}) };
      if (perBet != null) cur.perBet = Number(perBet) || null;          // 0 → no cap
      if (perUser != null) cur.perUserWeek = Number(perUser) || null;
      settings.betCaps = cur;
      return settings;
    });
    if (!r.ok) return `Couldn't save that: ${r.error}`;
  }
  const c = await betCaps(lg.id, tickets);
  const who = i.member?.user.global_name || i.member?.user.username || "An admin";
  return `${perBet != null || perUser != null ? `🔒 **${who}** set the bet caps.` : "**Bet caps**"}\n• Per bet: **${fmt(c.perBet)}**\n• Per user per Madden week (all their bets that week; cancels and cash-outs give room back; resets when the league advances): **${fmt(c.perUserWeek)}**\n-# Applies to new bets on the site and in Discord. Change with /betcap per_bet:… per_user:… (0 = no cap).`;
}

// ---------- /economy (Nick, 2026-11-14): house cut, price floor, cash-out fee ----------
async function economyCmd(i: Interaction, lg: LinkedLeague): Promise<string> {
  const cut = opt(i, "cut"), floor = opt(i, "floor"), fee = opt(i, "cashout_fee");
  const changed = cut != null || floor != null || fee != null;
  if (changed) {
    const r = await updateLeagueSettings(lg.id, (settings) => {
      const cur = { ...((settings.economy as Record<string, unknown>) || {}) };
      if (cut != null) cur.cut = Number(cut) / 100;
      if (floor != null) cur.floor = Number(floor) / 100;
      if (fee != null) cur.cashoutFee = Number(fee) / 100;
      settings.economy = cur;
      return settings;
    });
    if (!r.ok) return `Couldn't save that: ${r.error}`;
  }
  const e = await economyOf(lg.id);
  const pct = (x: number) => `${Math.round(x * 1000) / 10}%`;
  const who = i.member?.user.global_name || i.member?.user.username || "An admin";
  return `${changed ? `🏦 **${who}** changed the house rules.` : "**House rules**"}
• House cut: **${pct(e.cut)}** of a winning bet's profit (a bet that pays 1,000 on a 400 stake keeps ${Math.round(600 * (1 - e.cut)).toLocaleString("en-US")} of the 600 profit)
• Lowest price: **${pct(e.floor)}**${e.floor > 0 ? ` (a long shot pays at most ${Math.floor(1 / e.floor)}x)` : ""}
• Futures cash-out fee: **${pct(e.cashoutFee)}**
• Always on: nobody can bet on their own game (either team or its props), or against their own team.
-# Change with /economy cut:… floor:… cashout_fee:… (whole percents).`;
}

// /sync (Nick, 2026-11-16): the site's "Sync now" from Discord. Same full pull and the same 15-minute
// cooldown per league (requestSync), so it can't be spammed between the site and the bot. The reply is
// public so the chat sees it, then edited when the run finishes (a large league takes over 5 min; the
// interactions route allows 600 s, so we wait up to ~9.5 min and otherwise leave it at "started").
async function syncCmd(i: Interaction, lg: LinkedLeague, base: string): Promise<Message> {
  const who = i.member?.user || i.user;
  const name = who ? who.global_name || who.username : "someone";
  const url = `${base}/l/${lg.slug}`;
  // Sync with the asker's own EA account when their Discord is linked to a site account (/connect) that has one.
  const siteUser = who?.id ? await userForDiscord(who.id).catch(() => null) : null;
  const r = await requestSync(lg.slug, { minGapMs: MANUAL_COOLDOWN_MS, mode: "full", by: `discord:${who?.id || ""}`, userId: siteUser });
  if (!r.started) {
    if (r.reason === "recent") {
      const mins = Math.max(1, Math.ceil(((r.nextAt || Date.now()) - Date.now()) / 60_000));
      return reply(`**${lg.name}** synced or was asked to sync in the last 15 minutes. Try again in ${mins} min.`, false);
    }
    if (r.reason === "not-configured") return reply("On-demand syncing isn't set up on the site yet (GITHUB_DISPATCH_TOKEN), so the league syncs on its schedule.", false);
    return reply("Couldn't start the sync. Try again in a few minutes.", false);
  }
  const startedAt = Date.now();
  const started = `🔄 **${lg.name}** sync started by ${name}. Pulling from EA, usually 2–6 minutes…`;
  return {
    content: started,
    followUp: async () => {
      const run = await waitForRun(lg.id, startedAt, startedAt + 570_000);
      if (!run?.finished_at) return { content: `${started}\nStill running; the site updates when it's done. ${url}` };
      if (run.result === "failed") return { content: `⚠️ **${lg.name}** sync failed (EA may be down or the login expired). Try again later, or check the league page: ${url}` };
      const secs = Math.round((Date.parse(run.finished_at) - Date.parse(run.started_at)) / 1000);
      return {
        content: run.result === "unchanged"
          ? `✅ **${lg.name}** is up to date: nothing changed in EA since the last sync (${secs}s). ${url}`
          : `✅ **${lg.name}** synced (${secs}s). New data shows on the site within ~2 minutes and in bot commands right after. ${url}`,
      };
    },
  };
}

// ---------- /streamlink, /live, /redzone: league members' streams (Nick, 2026-11-22; see src/lib/streams.ts) ----------
// /streamlink link:…  links your stream to your Discord (and your team's row on the site, if the bot knows your team).
// /live               posts your own stream for everyone (live or not).
// /redzone            everyone in the league who's streaming right now.

/** The caller's team, from the site account their Discord is linked to (/connect). */
async function callerTeam(i: Interaction, lg: LinkedLeague, d: LeagueData): Promise<{ siteUser: string | null; team?: Team; unread: boolean }> {
  const found = await linkedUser(i), siteUser = found ?? null;
  const mine = siteUser ? await teamsOfUser(lg.id, siteUser).catch(() => [] as string[]) : [];
  return { siteUser, team: d.teams.find((x) => x.user && mine.some((a) => a.toLowerCase() === x.abbr.toLowerCase())), unread: found === undefined };
}
const discordName = (i: Interaction) => { const w = i.member?.user || i.user; return w?.global_name || w?.username || "Discord user"; };

/** /streamlink [link] [team]: save, "remove", or (empty) show your stream link. Admins can add team: to set a team's. */
async function streamLinkCmd(i: Interaction, lg: LinkedLeague, d: LeagueData, url: (p?: string) => string): Promise<Message> {
  const raw = String(opt(i, "link") ?? "").trim();
  const removing = /^(remove|none|clear|delete)$/i.test(raw);
  const tv = opt(i, "team");
  const { siteUser, team: myTeam, unread } = await callerTeam(i, lg, d);

  // an admin setting a team's link
  if (tv != null && tv !== "") {
    const t = findTeam(d, tv);
    if (!t) return reply("No team by that name.");
    const current = activeLinks(lg.settings, d.teams).get(t.id);
    if (!raw) return reply(current ? `**${t.city} ${t.name}** stream: ${streamUrl(current)}` : `**${t.city} ${t.name}** has no stream link yet.`);
    const admin = (await isLeagueAdmin(i).catch(() => false)) || (siteUser ? await isCommissioner(lg.id, siteUser).catch(() => false) : false);
    if (t.id !== myTeam?.id && !admin) return reply(unread ? LINK_UNREAD : notAdmin(i, "Only league admins can set another team's stream. To link your own, leave the team empty."));
    const r = await writeStreamLink(lg.slug, d, t.id, removing ? "" : raw);
    if (r.error) return reply(r.error);
    return reply(r.link ? `✅ **${t.city} ${t.name}** streams at ${streamUrl(r.link)}.` : `Removed the stream link for **${t.city} ${t.name}**.`);
  }

  const id = userId(i);
  const current = discordStreams(lg.settings).get(id) ?? (myTeam ? activeLinks(lg.settings, d.teams).get(myTeam.id) : undefined);
  if (!raw) return reply(current ? `Your stream: ${streamUrl(current)}. Change it with \`/streamlink link:…\`, or \`/streamlink link:remove\`.` : "You haven't linked a stream yet. Use `/streamlink link:twitch.tv/yourname` (Kick and YouTube @handle links work too).");
  if (unread) return reply(LINK_UNREAD); // saved now, it would be saved without their team
  if (removing) {
    const r = await writeDiscordStream(lg.slug, id, null);
    if (r.error) return reply(r.error);
    if (myTeam) await writeStreamLink(lg.slug, d, myTeam.id, "");
    return reply("Removed your stream link.");
  }
  const p = await parseLink(raw);
  if (!p.link) return reply(p.error!);
  const entry = { ...p.link, name: discordName(i), user: myTeam?.user || "", teamId: myTeam?.id, setAt: new Date().toISOString() };
  const r = await writeDiscordStream(lg.slug, id, entry);
  if (r.error) return reply(r.error);
  if (myTeam) await writeStreamLink(lg.slug, d, myTeam.id, raw);
  return reply(`✅ Linked ${streamUrl(entry)} (${PLATFORM_NAME[entry.platform]}) to your Discord${myTeam ? ` and the **${myTeam.city} ${myTeam.name}**` : ""}. Post it any time with \`/live\`; \`/redzone\` shows everyone who's live.`
    + (myTeam ? ` It's on the site's Live tab too: ${url("/live")}` : " Run `/connect` too, so it shows on your team's row on the site."));
}

/** The game a team plays this week, as "vs KC" / "at KC". */
function weekLabel(d: LeagueData, teamId: number | undefined): string {
  if (!teamId) return "";
  const g = d.games.find((x) => x.stage === d.season.stage && x.week === d.season.week && x.home && x.away && (x.home === teamId || x.away === teamId));
  const opp = g && d.teams.find((t) => t.id === (g.home === teamId ? g.away : g.home));
  return opp ? `${g!.home === teamId ? "vs" : "at"} ${opp.abbr}` : "";
}
const watchUrl = (l: StreamLink, info?: LiveInfo) => (l.platform === "youtube" && info?.videoId ? `https://youtube.com/watch?v=${info.videoId}` : streamUrl(l));

/** /live: posts the caller's own stream in the channel (plain link, so Discord shows its preview). */
async function liveCmd(i: Interaction, lg: LinkedLeague, d: LeagueData): Promise<Message> {
  const { team, unread } = await callerTeam(i, lg, d);
  const mine = discordStreams(lg.settings).get(userId(i));
  const l: StreamLink | undefined = mine ?? (team ? activeLinks(lg.settings, d.teams).get(team.id) : undefined);
  if (!l && unread) return reply(LINK_UNREAD);
  if (!l) return reply("Link your stream first: `/streamlink link:twitch.tv/yourname` (Kick and YouTube @handle links work too).");
  const teamId = mine?.teamId ?? team?.id;
  const t = teamId ? d.teams.find((x) => x.id === teamId) : undefined;
  const info = (await liveStatus(lg.slug, new Map([[-1, l]]), { fresh: true })).get(-1);
  const who = `**${discordName(i)}**${t ? ` (${t.abbr}${weekLabel(d, t.id) ? ` ${weekLabel(d, t.id)}` : ""})` : ""}`;
  const link = watchUrl(l, info);
  if (info?.live) {
    const watch = info.viewers != null ? ` · ${info.viewers.toLocaleString()} watching` : "";
    return { content: `🔴 ${who} is live on ${PLATFORM_NAME[l.platform]}${watch}${info.title ? `\n> ${info.title.slice(0, 150)}` : ""}\n${link}` };
  }
  return { content: `📺 ${who}'s stream on ${PLATFORM_NAME[l.platform]}${info?.checked ? " (not live right now)" : ""}:\n${link}` };
}

/** /redzone: everyone in the league streaming right now (public). Team rows from the site plus Discord-linked streams. */
async function redzoneCmd(lg: LinkedLeague, d: LeagueData, url: (p?: string) => string, footer: Footer): Promise<Message> {
  type Row = { link: StreamLink; label: string; teamId?: number };
  const rows = new Map<number, Row>();
  const seen = new Set<string>();
  for (const [teamId, l] of activeLinks(lg.settings, d.teams)) {
    const t = d.teams.find((x) => x.id === teamId)!;
    rows.set(teamId, { link: l, label: `${t.abbr} · ${t.user}`, teamId });
    seen.add(`${l.platform}:${l.channel}`);
  }
  let n = 0;
  for (const [, l] of discordStreams(lg.settings)) {
    if (seen.has(`${l.platform}:${l.channel}`)) continue;
    seen.add(`${l.platform}:${l.channel}`);
    const t = l.teamId ? d.teams.find((x) => x.id === l.teamId) : undefined;
    rows.set(-(++n), { link: l, label: t ? `${t.abbr} · ${l.name}` : l.name, teamId: t?.id });
  }
  if (!rows.size) return reply("Nobody has linked a stream yet. Link yours with `/streamlink link:twitch.tv/yourname`.", false);
  const live = await liveStatus(lg.slug, new Map([...rows].map(([k, r]) => [k, r.link])), { fresh: true });
  const lines: string[] = [];
  for (const [k, r] of rows) {
    const info = live.get(k);
    if (!info?.live) continue;
    const vs = weekLabel(d, r.teamId);
    const watch = info.viewers != null ? ` · ${info.viewers.toLocaleString()} watching` : "";
    lines.push(`🔴 **${r.label}**${vs ? ` (${vs})` : ""}: [${PLATFORM_NAME[r.link.platform]}](${watchUrl(r.link, info)})${watch}${info.title ? `\n> ${info.title.slice(0, 100)}` : ""}`);
  }
  const unchecked = [...live.values()].filter((x) => !x.checked).length;
  const embed: Embed = {
    title: lines.length ? `🚨 Red Zone: ${lines.length} live now` : "Red Zone: nobody's live right now",
    url: url("/live"),
    color: lines.length ? 0xd4202a : BRAND,
    description: (lines.length ? lines.join("\n").slice(0, 3900) : `${rows.size} stream${rows.size === 1 ? "" : "s"} linked. Check back when games kick off.`)
      + (unchecked ? `\n\n_${unchecked} stream${unchecked === 1 ? "" : "s"} couldn't be checked._` : "")
      + `\nWatch them all on the site: ${url("/live")}`,
    footer,
  };
  return { embeds: [embed] };
}
