// Discord "Markets" category (Nick, 2026-11-13): the bot keeps one channel per game
// this week. Each channel opens with a header, then one message per bet line (who
// wins, every player prop) with Yes / No buttons showing the price; tapping one bets
// right from Discord (src/lib/discord/marketButtons.ts). Every bet is posted in the
// game's channel as it happens and that line's buttons update to the new price.
// Bets on season markets (Super Bowl, awards…) go to a #market-feed channel that stays.
// On each advance the old game channels are deleted and the new week's are created.
//
// Runs on the site (needs DISCORD_BOT_TOKEN): after each sync (the worker calls
// POST /api/leagues/<slug>/markets/discord), after each bet, after /kickoff, and
// from the /marketchannels command. The bot needs Manage Channels in the server.
import { createHash } from "node:crypto";
import { warmMarketBook } from "@/lib/league/marketBookCache";
import { getLeagueData } from "@/lib/league/load";
import { marketBook, marketWeekGames } from "@/lib/league/markets";
import { propLabelFromId, propResult } from "@/lib/league/props";
import { chanceText, prices, type Market } from "@/lib/league/marketTypes";
import { updateLeagueSettings } from "@/lib/leagueSettings";
import { supabaseAdmin } from "@/lib/supabase/server";
import { betCaps, closeLog, closeTimes, economyOf, fmtET, marketsForDiscord, settleFinished, type CloseRow } from "@/lib/marketStore";
import { eaSaysOver, liveWeekCached } from "@/lib/eaLive";
import { guideEntries, guideSig, type GuideEntry } from "./marketGuide";
import { betWords } from "./betText";
import { marketModeOf, prizeRulesOf, type MarketMode } from "@/lib/marketMode";
import { prizeWarning, settlePrizeBooksAndAward } from "@/lib/prizes";
import { weekReady, weekRecap } from "@/lib/marketRecap";
import { settleSnapshots, snapshotLines } from "@/lib/marketLines";
import { bookKey } from "@/lib/tickets";
import { postPayoutReport, type PayoutState } from "./payouts";
import { discordOf, leagueBySlug, type LinkedLeague } from "./links";
import { BRAND, clip, hexColor, type Embed, type FileUpload } from "./api";
import { attached, drawPng } from "./pictures";
import { renderGuideChartLink } from "./guideImage";
import { chartable, drawOddsCharts, oddsChartImageUrl, within, type OddsChartContext } from "./oddsChartData";
import { channelGone, dc, dcWithFiles, isGone, MARKETS_MAX_WAIT_MS, sleep, withMaxWait } from "./rest";
import { LOCK_UNREAD, withLeagueLock } from "./lock";
import { botAndAdmins, botOnly, botUserId, minimalLock } from "./tradeChannels";

/** True only when Discord says the channel is gone. If Discord can't say (rate limit, outage), assume it's
 *  still there: recreating on a hiccup is what leaves duplicate channels behind. */
const surelyGone = (id: string) => channelGone(id).catch(() => false);
import type { Game, LeagueData, Team } from "@/lib/league/types";
import { weekChannelPrefix, weekTitle } from "@/lib/league/derive";

const APP_URL = (process.env.APP_URL || "https://cfm-manager-delta.vercel.app").replace(/\/$/, "");

/** end: the message was written with no button left to tap. A game whose betting is over only skips a line with it. */
type Entry = { messageId: string; sig: string; end?: boolean };
/** The money a league's Markets use: Tickets (Option A), chips (Option B) or play dollars. */
type Cur = "tickets" | "chips" | "usd";
const curOf = (mode: MarketMode): Cur => (mode === "tickets" ? "tickets" : mode === "prize" ? "chips" : "usd");
const payText = (cur: Cur) => (cur === "tickets" ? "100 Tickets" : cur === "chips" ? "100 chips" : "$1");
/** name: the channel name the bot last gave it (renamed once when the "week-9-" prefix came in). */
/** kickoff: the kickoff the channel was last told about (a new or changed one gets a note, Nick 2026-12-06). */
/** threadId: the "Bets" thread started from the header message (its id is the header's id); bet and cancel posts go there (Nick, 2026-12-21). */
export type GameChannel = { channelId: string; messageId: string | null; entries?: Record<string, Entry>; name?: string; week?: number; kickoff?: string; threadId?: string };
export type MarketChannels = {
  categoryId: string;
  feedChannelId?: string;
  feedMessageId?: string | null;
  weekKey: string;
  chartsWeek?: string;   // week the odds charts were last posted in #market-feed
  payouts?: PayoutState; // #previous-week-payouts (Tickets leagues)
  guideChannelId?: string;             // #how-it-works (top): mechanics, fair play, current caps (Nick, 2026-12-06)
  guide?: Record<string, Entry>;
  guideKeys?: string;                  // the sections posted, in order (a new set reposts them all)
  futuresChannelId?: string;           // #futures: Super Bowl, divisions, awards (bet buttons)
  futures?: Record<string, Entry>;
  txChannelId?: string;                // #transactions (bottom): every bet and cancel this week
  txWeek?: string;
  recapChannelId?: string;             // #market-recap: a summary per finished game week (Nick, 2026-12-07)
  recapDone?: string[];                // weeks already summed up ("2028:7")
  locked?: string[];   // channels already set to bot-only (members can't type)
  lockRev?: number;    // the LOCK_REV the locked list was made under (a newer one locks every channel again)
  payoutsAdmins?: string; // the #previous-week-payouts channel where the "admin" role can type too (Nick, 2026-12-08)
  lockError?: string;
  games: Record<string, GameChannel>;
};

// The game channels (state.games) live in their own table, market_game_channels, one row per game
// (Nick, 2026-12-07): with a message id for every bet line they were ~190 KB of the league's settings,
// and settings is read on every Discord command and page, which ate the free Supabase egress.
// leagues.settings.marketChannels keeps everything else (category, feed, futures, guide, payouts...).
const GAMES_TABLE = "market_game_channels";
type StoredMarketChannels = Omit<MarketChannels, "games"> & { games?: Record<string, GameChannel> };

/** The league's Markets state with its game channels loaded. Games still kept in settings (before the
 *  move) are moved to the table first. Throws if the table can't be read: treating that as "no game
 *  channels" would make the next sync create duplicates and drop the saved ones. */
async function readState(lg: LinkedLeague | null | undefined): Promise<MarketChannels | undefined> {
  const stored = lg?.settings?.marketChannels as StoredMarketChannels | undefined;
  if (!lg || !stored) return undefined;
  const db = supabaseAdmin();
  if (stored.games && Object.keys(stored.games).length) await moveLegacyGames(lg.id, stored.games);
  const { data, error } = await db.from(GAMES_TABLE).select("game_id, data").eq("league_id", lg.id);
  if (error) throw new Error(`Couldn't read the Markets game channels: ${error.message}`);
  const games = Object.fromEntries((data || []).map((r) => [String(r.game_id), r.data as GameChannel]));
  return { ...stored, games };
}

async function moveLegacyGames(leagueId: string, games: Record<string, GameChannel>) {
  const now = new Date().toISOString();
  const rows = Object.entries(games).map(([game_id, data]) => ({ league_id: leagueId, game_id, data, updated_at: now }));
  // ignoreDuplicates: if the old copy couldn't be dropped last time, it must not overwrite the newer rows
  const { error } = await supabaseAdmin().from(GAMES_TABLE).upsert(rows, { ignoreDuplicates: true });
  if (error) throw new Error(`Couldn't move the Markets game channels: ${error.message}`);
  const r = await updateLeagueSettings(leagueId, (settings) => {
    const mc = settings.marketChannels as StoredMarketChannels | undefined;
    if (!mc?.games) return null;
    delete mc.games;
    return settings;
  });
  if (!r.ok) console.error("market game channels: old copy not dropped", leagueId, r.error);
}

/** Saves the whole state: the game channels to their table (rows for games no longer kept are deleted),
 *  everything else to settings.marketChannels. `state` must come from readState (games loaded).
 *  false: the settings part couldn't be saved. */
async function saveState(leagueId: string, state: MarketChannels | null): Promise<boolean> {
  const db = supabaseAdmin();
  const games = state?.games || {};
  const now = new Date().toISOString();
  const rows = Object.entries(games).map(([game_id, data]) => ({ league_id: leagueId, game_id, data, updated_at: now }));
  if (rows.length) {
    const { error } = await db.from(GAMES_TABLE).upsert(rows);
    if (error) throw new Error(`Couldn't save the Markets game channels: ${error.message}`);
  }
  let del = db.from(GAMES_TABLE).delete().eq("league_id", leagueId);
  if (rows.length) del = del.not("game_id", "in", `(${rows.map((r) => `"${r.game_id}"`).join(",")})`);
  const { error: de } = await del;
  if (de) console.error("market game channels cleanup", de.message);
  const r = await updateLeagueSettings(leagueId, (settings) => {
    if (state) { const rest: StoredMarketChannels = { ...state }; delete rest.games; settings.marketChannels = rest; } else delete settings.marketChannels;
    return settings;
  });
  if (!r.ok) console.error("market channels not saved", leagueId, r.error);
  return r.ok;
}

/** Forgets every saved game channel (the league moved servers): used by links.ts clearMarketChannels. */
export async function forgetMarketGameChannels(leagueId: string) {
  await supabaseAdmin().from(GAMES_TABLE).delete().eq("league_id", leagueId);
}

const weekKeyOf = (d: LeagueData) => `${d.season.year}:${d.season.stage}:${d.season.week}`;
/** This week's and next week's games (Nick, 2026-12-06): same set as the game markets. */
const marketGames = (d: LeagueData) => marketWeekGames(d);
/** Betting on this game is over (Nick, 2026-12-06: "closed" at the front of the channel once it's been played):
 *  final, EA says played, the kickoff on record has passed, or an admin forced it. */
const bettingOver = (slug: string, g: Game, closes?: Map<number, CloseRow>) => {
  const c = closes?.get(g.id);
  return Boolean(g.final || g.forced || g.disconnect || eaSaysOver(liveWeekCached(slug), g) || (c && Date.parse(c.closeAt) <= Date.now()));
};
/** "week-9-eagles-at-saints" (Nick, 2026-12-06: week number before the game). */
const gameChannelName = (d: LeagueData, g: Game, a?: Team, h?: Team) =>
  `${weekChannelPrefix(d, g)}-${a?.name ?? "away"}-at-${h?.name ?? "home"}`.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 90);

type Component = Record<string, unknown>;
type EntryMsg = { key: string; content: string; components: Component[] };
const btn = (label: string, style: number, custom_id: string, disabled = false): Component => ({ type: 2, style, label: clip(label, 80), custom_id, disabled });
const GREEN = 3, RED = 4, GREY = 2;
/** "🎟️ My bets": your open bets with Cancel / Cash out buttons, privately (handlers.ts myBets). */
const MY_BETS_ROW = { type: 1, components: [{ type: 2, style: 1, label: "🎟️ My bets", custom_id: "mkmy" }] };

/** One message per bet line for a game: who wins (both teams as buttons), then each player prop with Yes/No. */
function gameEntries(g: Game, markets: Market[], closed: boolean): EntryMsg[] {
  const out: EntryMsg[] = [];
  const main = markets.find((m) => m.key === `game-${g.id}`);
  if (main) {
    const shut = closed || main.closed || main.settled;
    out.push({
      key: `${main.key}|*`,
      content: `**Who wins?** ${main.outcomes.map((o) => `${o.label} ${o.state === "won" ? "✅" : o.state === "lost" ? "❌" : `**${chanceText(o.p)}**`}`).join(" · ")}`,
      // once betting closes, say so in words: a greyed-out button does nothing when tapped
      components: [{ type: 1, components: shut && main.outcomes.every((o) => o.state === "open")
        ? [btn("🔒 Betting closed at kickoff", GREY, `mkx|${main.key}|closed`, true)]
        : main.outcomes.map((o, i) => o.state !== "open" ? btn(`${o.label}: ${o.state === "won" ? "won" : "lost"}`, GREY, `mkx|${main.key}|${o.id}|${i}`, true)
        : btn(`${o.label} ${prices(o).yes}%`, i === 0 ? GREEN : RED, `mk|${main.key}|${o.id}|yes|${o.label.split(" ").pop()}`.slice(0, 100), shut)) }],
    });
  }
  for (const m of markets.filter((x) => x.key.startsWith(`props-${g.id}-`))) {
    const shut = closed || m.closed || m.settled;
    for (const o of m.outcomes) {
      const pr = prices(o);
      const result = o.state === "won" ? " ✅" : o.state === "lost" ? " ❌" : "";
      out.push({
        key: `${m.key}|${o.id}`,
        content: `**${o.label}**${result}${o.state === "open" ? ` · ${chanceText(o.p)}` : ""}${o.sub ? `\n-# ${o.sub}` : ""}`,
        components: [{ type: 1, components: o.state !== "open"
          ? [btn(o.state === "won" ? "Yes won" : "No won", GREY, `mkx|${m.key}|${o.id}`, true)]
          : shut ? [btn(`🔒 Closed at kickoff · Yes ${pr.yes}%`, GREY, `mkx|${m.key}|${o.id}|closed`, true)]
          : [btn(`Yes ${pr.yes}%`, GREEN, `mk|${m.key}|${o.id}|yes`), btn(`No ${pr.no}%`, RED, `mk|${m.key}|${o.id}|no`)] }],
      });
    }
  }
  return out;
}
/** No button on this line can be tapped. */
const isShut = (e: EntryMsg) => e.components.every((row) => (row.components as Component[]).every((c) => c.disabled));

/** A posted prop line of a game that's over whose line is no longer on the board (a player hurt in the game, or a whole
 *  group gone): the message still gets its buttons closed and, once the box score is in, its result. */
function leftLine(d: LeagueData, g: Game, key: string): EntryMsg {
  const [market, oid] = key.split("|");
  // /suspendbet refunded every bet on him that week, settled ones too: there's no result to show
  const voided = Boolean(d.suspended?.[String(g.week)]?.includes(Number(oid.split(":")[0])));
  const res = voided || g.forced || g.disconnect || d.overlaysUnread ? null : propResult(d, g.id, oid);
  const shut = voided ? btn("Void — bets refunded", GREY, `mkx|${market}|${oid}|void`, true)
    : res ? btn(res === "won" ? "Yes won" : "No won", GREY, `mkx|${market}|${oid}`, true)
    : btn("🔒 Closed at kickoff", GREY, `mkx|${market}|${oid}|closed`, true);
  return {
    key,
    content: `**${propLabelFromId(d, oid) ?? "This line"}**${res === "won" ? " ✅" : res === "lost" ? " ❌" : ""}`,
    components: [{ type: 1, components: [shut] }],
  };
}

// Short fingerprint of a message's text + buttons, so unchanged lines aren't re-sent (and the saved state stays small).
/** The text actually sent: the line plus when its odds last changed (left out of the fingerprint, so
 *  messages are only edited when the odds or buttons change). */
const stamped = (e: EntryMsg) => `${e.content}\n-# odds updated ${new Date().toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" })} ET`;
const sigOf = (e: EntryMsg) => createHash("sha1").update(JSON.stringify([e.content, e.components])).digest("base64url").slice(0, 12);

function gameEmbed(slug: string, d: LeagueData, g: Game, markets: Market[], cur: Cur): Embed {
  const teams = new Map(d.teams.map((t) => [t.id, t]));
  const h = teams.get(g.home) as Team, a = teams.get(g.away) as Team;
  const main = markets.find((m) => m.key === `game-${g.id}`);
  const props = markets.filter((m) => m.key.startsWith(`props-${g.id}-`));
  const unit = payText(cur);
  void prices;
  void props;
  const status = main?.status || "";
  return {
    title: `${a.city} ${a.name} at ${h.city} ${h.name}`,
    url: `${APP_URL}/l/${slug}/markets/game-${g.id}`,
    color: hexColor(h.primary) || BRAND,
    description: `${weekTitle(d, g.stage, g.week)} · ${status}\nEvery line below is a bet: tap **Yes** or **No**, enter how much, done. The price is the chance and moves with every bet. Each contract pays ${unit} if right.${cur === "chips" ? ` Bets come out of your ${weekTitle(d, g.stage, g.week)} chip balance (a fresh balance every game week).` : ""} Link your Discord once with /connect.`,
    footer: { text: `${a.abbr} @ ${h.abbr} · updated ${fmtET(new Date())}` },
  };
}

// ---------------------------------------------------------------- #futures (Nick, 2026-11-14)
// Under #market-feed: one message per futures market with bet controls. Super Bowl: a team picker
// per conference (select menus, 16 teams each). Divisions: a button per team. Player awards: a
// picker with the top contenders plus "Any other player…", which asks for a name, since any
// eligible player can be bet on (src/lib/league/markets.ts withAwardPlayers).
// MVP, then each conference's OPOY/DPOY/OROY/DROY (Madden splits them by conference). The 22
// position awards (QB of the Year…) are on the site only, so #futures stays readable.
const FUTURE_AWARD = /^award-(mvp|(opoy|dpoy|oroy|droy)-[a-z]+)$/;
const pctOf = (p: number) => `${p > 0 && p < 0.01 ? "<1" : Math.round(p * 100)}%`;

function futuresEntries(d: LeagueData, markets: Market[], cur: Cur): EntryMsg[] {
  const out: EntryMsg[] = [];
  const conf = new Map(d.teams.map((t) => [t.id, t.conference]));
  const abbr = new Map(d.teams.map((t) => [t.id, t.abbr]));
  const shut = (m: Market) => m.settled || Boolean(m.closed);
  const picks = cur === "chips"; // Option B: season-long markets are picks, not bets
  const pays = payText(cur);
  const open = (m: Market) => m.outcomes.filter((o) => o.state === "open").sort((a, b) => b.p - a.p);
  // a market that's closed but not settled says why (paused while prices update, or waiting for Madden's award winner)
  const head = (m: Market) => (m.settled ? `**${m.title}** · settled: ${m.outcomes.find((o) => o.state === "won")?.label ?? "—"}` : m.closed ? `**${m.title}**\n-# ⏸️ ${m.status}` : `**${m.title}**`);

  const sb = markets.find((m) => m.key === "sb");
  if (sb) {
    const top = open(sb).slice(0, 6).map((o) => `${o.label} ${pctOf(o.p)}`).join(" · ");
    const rows = ["AFC", "NFC"].map((cf) => {
      const opts = open(sb).filter((o) => conf.get(o.team ?? 0) === cf).slice(0, 25);
      return { type: 1, components: [{ type: 3, custom_id: `mksel|sb|${cf.toLowerCase()}`, placeholder: `${picks ? "Pick" : "Bet on"} an ${cf} team…`, disabled: shut(sb) || !opts.length,
        options: (opts.length ? opts : [{ id: "none", label: "—", p: 0 }]).map((o) => ({ label: clip(o.label, 100), value: o.id, description: picks ? `${pctOf(o.p)} now` : `${pctOf(o.p)} · pays ${pays} if they win it all` })) }] };
    });
    out.push({ key: "sb", content: clip(`${head(sb)}\n${top}`, 2000), components: rows });
  }
  for (const m of markets.filter((x) => x.cat === "division").sort((a, b) => a.title.localeCompare(b.title))) {
    const os = open(m);
    out.push({
      key: m.key, content: clip(`${head(m)}\n${os.map((o) => `${o.label} ${pctOf(o.p)}`).join(" · ")}`, 2000),
      components: os.length ? [{ type: 1, components: os.slice(0, 5).map((o, i) => btn(`${abbr.get(o.team ?? 0) ?? o.label} ${pctOf(o.p)}`, i === 0 ? GREEN : GREY, `mk|${m.key}|${o.id}|yes|${o.label.split(" ").pop()}`.slice(0, 100), shut(m))) }] : [],
    });
  }
  const order = ["mvp", "opoy", "dpoy", "oroy", "droy"];
  const rank = (k: string) => order.findIndex((x) => k.startsWith(`award-${x}`));
  for (const m of markets.filter((x) => FUTURE_AWARD.test(x.key)).sort((x, y) => rank(x.key) - rank(y.key) || x.key.localeCompare(y.key))) {
    const os = open(m);
    const top = os.slice(0, 5).map((o) => `${o.label} ${pctOf(o.p)}`).join(" · ");
    out.push({
      key: m.key, content: clip(`${head(m)}\n${top}${os.length ? `\nAny eligible player can be ${picks ? "picked" : "bet on"}: pick one below or tap **Any other player**.` : ""}`, 2000),
      components: shut(m) ? [] : [
        { type: 1, components: [{ type: 3, custom_id: `mksel|${m.key}`, placeholder: picks ? "Pick a contender…" : "Bet on a contender…", disabled: !os.length,
          options: (os.length ? os : [{ id: "none", label: "—", p: 0, sub: "" }]).slice(0, 25).map((o) => ({ label: clip(o.label, 100), value: o.id, description: clip(`${pctOf(o.p)}${o.sub ? ` · ${o.sub.split(" · ").slice(0, 2).join(" · ")}` : ""}`, 100) })) }] },
        { type: 1, components: [btn("Any other player…", GREY, `${picks ? "mkanyp" : "mkany"}|${m.key}`)] },
      ],
    });
  }
  if (markets.some((m) => m.cat === "posawards")) {
    out.push({ key: "posawards", content: `**Position awards**: every position's Player of the Year in each conference (QB, HB, WR, TE, OL, DL, LB, CB, S, K, P). ${picks ? "Pick" : "Bet on"} them on the site: Markets tab → Position awards.`, components: [] });
  }
  if (!picks) out.push({ key: "mybets", content: "**Your bets**: tap to see your open bets, privately, with a button to cancel or cash out each one.", components: [MY_BETS_ROW] });
  return out;
}

/** Posts or edits the #futures messages (only the ones that changed). */
async function fillFutures(d: LeagueData, markets: Market[], cur: Cur, state: MarketChannels): Promise<number> {
  if (!state.futuresChannelId) return 0;
  state.futures ||= {};
  let n = 0;
  const entries = futuresEntries(d, markets, cur);
  // markets that went away (e.g. the league-wide OPOY before the conference split): drop their messages
  const keep = new Set(entries.map((e) => e.key));
  for (const [k, have] of Object.entries(state.futures)) {
    if (keep.has(k)) continue;
    const del = await dc("DELETE", `/channels/${state.futuresChannelId}/messages/${have.messageId}`);
    if (!del.ok && !isGone(del)) continue; // Discord busy: keep the entry, delete it next time
    delete state.futures[k];
    n++;
  }
  for (const e of entries) {
    const sig = sigOf(e);
    const have = state.futures[e.key];
    if (have?.sig === sig) continue;
    const body = { content: stamped(e), components: e.components, allowed_mentions: { parse: [] } };
    const r = have ? await dc("PATCH", `/channels/${state.futuresChannelId}/messages/${have.messageId}`, body) : null;
    if (r?.ok) { have!.sig = sig; n++; continue; }
    if (r && !isGone(r)) continue; // Discord is busy: leave the message and try next time, rather than post a second copy
    const p = await dc("POST", `/channels/${state.futuresChannelId}/messages`, body);
    if (p.ok) { state.futures[e.key] = { messageId: String(p.data.id), sig }; n++; }
    await sleep(200);
  }
  return n;
}

// ---------------------------------------------------------------- bot-only (Nick, 2026-11-14; fixed 2026-11-18)
// "only the bot should be allowed to type messages in the market chats": in the Markets category and every
// channel in it, @everyone can't send messages or start/post in threads; the bot itself is explicitly allowed.
// Buttons, menus and slash commands still work (those aren't messages). Needs Manage Roles in the server.
// Discord refuses (403) an overwrite that allows or denies a permission the bot doesn't hold itself, which is
// what broke this in the new NCL server (its bot role came from an older invite without Read Message History /
// thread perms). So the overwrites come from botOnly (masked to the bot's own permissions), falling back to
// minimalLock (just "@everyone can't send").
/** Bump to lock every Markets channel again on the next sync. 2: the bot's allow now has Create Public Threads and
 *  Send Messages in Threads (the "Bets" threads); channels locked before had them denied for the bot too. */
const LOCK_REV = 2;
/** Makes these channels bot-only (skips ones already done). Returns an error to show, or "". */
export async function lockMarketChannels(guildId: string, state: MarketChannels, ids: (string | undefined)[], stopAt = Infinity): Promise<string> {
  // #previous-week-payouts: admins type there too, to run /add-money for the Pay buttons (Nick, 2026-12-08)
  const pay = state.payouts?.channelId;
  // A lock made under an older LOCK_REV is done again for every channel (the bot's own allow gained the thread bits).
  const stale = state.lockRev !== LOCK_REV;
  const lockedNow = stale ? [] : state.locked || [];
  const payDue = Boolean(pay && ids.includes(pay) && (stale || state.payoutsAdmins !== pay));
  const todo = ids.filter((id): id is string => Boolean(id) && (!lockedNow.includes(id!) || (payDue && id === pay)));
  if (!todo.length) { state.lockError = undefined; return ""; }
  if (Date.now() > stopAt) return ""; // out of time: the next run locks them (state.locked says which are done)
  // Without the bot's own id the overwrites would deny @everyone and allow nobody, locking the bot out too, and the
  // channels would be recorded as done. Skip this run: nothing is sent, state.locked stays as it was.
  if (!(await botUserId())) return "";
  if (stale) { state.lockRev = LOCK_REV; state.locked = []; state.payoutsAdmins = undefined; } // progress from here is kept in state.locked
  const done = new Set(state.locked || []);
  const full = await botOnly(guildId);
  const withAdmins = payDue ? (await botAndAdmins(guildId)).lock : full;
  let small: Awaited<ReturnType<typeof minimalLock>> | null = null;
  const put = async (id: string, ows: { id: string; type: number; allow: string; deny: string }[]) => {
    for (const o of ows) {
      const r = await dc("PUT", `/channels/${id}/permissions/${o.id}`, { type: o.type, allow: o.allow, deny: o.deny });
      if (!r.ok) return r;
    }
    return null;
  };
  for (const id of new Set(todo)) {
    if (Date.now() > stopAt) { state.locked = [...done]; return ""; } // out of time: the rest wait for the next run
    let bad = await put(id, payDue && id === pay ? withAdmins : full);
    if (!bad && payDue && id === pay) state.payoutsAdmins = pay;
    if (bad?.status === 403) bad = await put(id, (small ||= await minimalLock(guildId)));
    if (bad && !isGone(bad)) {
      const msg = bad.data?.message ? ` (Discord: ${String(bad.data.message)})` : "";
      state.lockError = bad.status === 403
        ? `Couldn't make the Markets channels bot-only${msg}. Give the CFM Manager role the **Manage Roles** permission (Server Settings → Roles), or turn off Send Messages for @everyone on the Markets category yourself, then run /marketupdate.`
        : `Discord said ${bad.status} locking a Markets channel${msg}.`;
      state.locked = [...done];
      return state.lockError;
    }
    if (!bad) done.add(id);
    await sleep(150);
  }
  state.locked = [...done];
  state.lockError = undefined;
  return "";
}

/** Keeps the category in order: #market-feed, #futures, #previous-week-payouts, game channels, #transactions last.
 *  stopAt: starts no Discord call after this time (the sync's hard stop); the next run orders them. */
async function orderMarketChannels(guildId: string, state: MarketChannels, stopAt = Infinity) {
  if (Date.now() > stopAt) return;
  const r = await dc("GET", `/guilds/${guildId}/channels`);
  if (!r.ok || !Array.isArray(r.data)) return;
  const kids = (r.data as { id: string; parent_id?: string; position: number }[]).filter((c) => c.parent_id === state.categoryId).sort((a, b) => a.position - b.position);
  const ids = new Set(kids.map((c) => c.id));
  const head = [state.guideChannelId, state.feedChannelId, state.futuresChannelId, state.payouts?.channelId, state.recapChannelId].filter((x): x is string => Boolean(x && ids.has(x)));
  const tail = state.txChannelId && ids.has(state.txChannelId) ? [state.txChannelId] : [];
  // game channels grouped by week (this week first, then next week), keeping their order within a week
  const weekOf = new Map(Object.values(state.games).map((g) => [g.channelId, g.week ?? 0]));
  const middle = kids.map((c) => c.id).filter((id) => !head.includes(id) && !tail.includes(id))
    .map((id, i) => ({ id, i, w: weekOf.get(id) ?? -1 })).sort((x, y) => x.w - y.w || x.i - y.i).map((x) => x.id);
  const want = [...head, ...middle, ...tail];
  if (want.every((id, i) => kids[i]?.id === id)) return;
  const base = kids[0]?.position ?? 0;
  if (Date.now() > stopAt) return;
  await dc("PATCH", `/guilds/${guildId}/channels`, want.map((id, i) => ({ id, position: base + i })));
}

function feedEmbed(slug: string, markets: Market[], cur: Cur): Embed {
  const pick = ["sb", "conf-afc", "conf-nfc", "award-mvp"];
  const fields = pick.map((k) => markets.find((m) => m.key === k)).filter((m): m is Market => Boolean(m)).map((m) => ({
    name: m.title,
    value: m.settled ? `Settled: ${m.outcomes.find((o) => o.state === "won")?.label ?? "—"}` : m.outcomes.filter((o) => o.state === "open").slice(0, 5).map((o) => `${o.label} · **${chanceText(o.p)}**`).join("\n") || "—",
    inline: true,
  }));
  return {
    title: "League markets",
    url: `${APP_URL}/l/${slug}/markets`,
    color: BRAND,
    description: `Season markets: Super Bowl, conferences, divisions, awards, stat leaders and win totals. Bets on them are posted here; game bets go in each game's channel.${cur === "chips" ? " In this league season-long markets are picks (no balance): pick in #futures." : cur === "tickets" ? " Contracts pay 100 Tickets." : ""}`,
    fields,
    footer: { text: `Updated ${fmtET(new Date())}` },
  };
}

async function loadAll(slug: string) {
  const d = await getLeagueData(slug);
  if (!d) return null;
  // after a sync this is the first build of the new book: share it so the site's Markets pages don't rebuild it
  await warmMarketBook(slug, d);
  const view = await marketsForDiscord(slug, marketBook(d), d.season.year, d.season, d);
  if (!view) return null;
  return { d, markets: view.book.markets, checkpoints: view.book.checkpoints, leagueId: view.leagueId, tickets: view.tickets, mode: view.mode, cur: curOf(view.mode) };
}

/** Creates/refreshes the Markets category: rolls game channels on an advance, updates every odds message. */
export async function syncMarketChannels(slug: string): Promise<string> {
  const lg = await leagueBySlug(slug);
  if (!lg) return "This league isn't linked to a Discord server (/link).";
  // withMaxWait: a 429 that asks for more than a few seconds (channel renames) is answered at once instead of slept through, so the run keeps its deadline
  return withLeagueLock(lg.id, "marketChannels", BUSY, () => withMaxWait(MARKETS_MAX_WAIT_MS, () => syncMarketChannelsNow(slug)).catch((e) => `Stopped: ${(e as Error).message}`), { unread: LOCK_UNREAD });
}
const BUSY = "The Markets channels are already being updated (a sync, or someone else's command). Give it a minute, then try again.";

/** One line of how long each phase of a sync took, for the runtime logs: "market sync ncl: load 4200 setup 61000 … total 233000".
 *  `current`: the phase still running (a run being cut off or given up on), with the time it has taken so far. */
export function phaseLine(slug: string, laps: [string, number][], total: number, current?: [string, number]): string {
  const parts = laps.map(([name, ms]) => `${name} ${Math.round(ms)}`);
  if (current) parts.push(`${current[0]} ${Math.round(current[1])}+ (still running)`);
  return `market sync ${slug}: ${parts.join(" ")}${parts.length ? " " : ""}total ${Math.round(total)}`;
}

/** Times the phases of a sync: begin("name") ends the one before it. */
function phaseClock() {
  const t0 = Date.now();
  const laps: [string, number][] = [];
  let name = "", since = t0;
  const end = () => { if (name) laps.push([name, Date.now() - since]); name = ""; };
  return {
    begin(next: string) { end(); name = next; since = Date.now(); },
    line(slug: string) { const now = Date.now(); return phaseLine(slug, laps, now - t0, name ? [name, now - since] : undefined); },
    done(slug: string) { end(); return phaseLine(slug, laps, Date.now() - t0); },
  };
}

/** Logs the phase times when a sync ends, and again if it is still running 60 s after the fill budget, near the 300 s route limit (so a run the platform kills still shows where it was). */
async function syncMarketChannelsNow(slug: string): Promise<string> {
  const clock = phaseClock();
  const watchdog = setTimeout(() => console.log(`${clock.line(slug)} (giving up soon)`), FILL_BUDGET_MS + 60_000);
  try { return await syncMarketChannelsBody(slug, clock.begin); }
  finally { clearTimeout(watchdog); console.log(clock.done(slug)); }
}

async function syncMarketChannelsBody(slug: string, phase: (name: string) => void): Promise<string> {
  phase("load");
  const lg = await leagueBySlug(slug);
  const guildId = lg ? discordOf(lg)?.guildId : null;
  if (!lg || !guildId) return "This league isn't linked to a Discord server (/link).";
  const all = await loadAll(slug);
  if (!all) return "Markets aren't set up for this league yet.";
  const { d, markets, tickets, cur, mode } = all;
  let state = (await readState(lg)) || null;
  // Two weeks of games can be ~1,800 bet lines, more than one 5-minute run can post (2026-12-06). Stop posting
  // at the budget and save; the next sync or /marketupdate carries on where this one stopped.
  const deadline = Date.now() + FILL_BUDGET_MS;
  // The end of the run (cleanup, locking, ordering) starts no new Discord call after this, so the save and the reply fit
  // in the route's 300 s even when Discord is slow (the Discord route allows more, the worker's markets route 300).
  const hardStop = deadline + END_GRACE_MS;
  phase("setup");

  // category (if it's gone, start a new one but keep the payouts channel and its Applied buttons)
  let keepPayouts: PayoutState | undefined;
  let keepRecap: { id?: string; done?: string[] } | undefined;
  if (state?.categoryId) {
    if (await channelGone(state.categoryId)) { keepPayouts = state.payouts; keepRecap = { id: state.recapChannelId, done: state.recapDone }; state = null; }
  } else if (state) { keepPayouts = state.payouts; keepRecap = { id: state.recapChannelId, done: state.recapDone }; state = null; }
  if (!state) {
    const cat = await dc("POST", `/guilds/${guildId}/channels`, { name: "Markets", type: 4 });
    if (!cat.ok) return cat.status === 403 ? "The bot needs the Manage Channels permission in this server to run the Markets category." : `Discord said ${cat.status}: ${String(cat.data.message || "")}`;
    state = { categoryId: String(cat.data.id), weekKey: "", games: {} };
    // moved, or Discord was only busy (429): keep it. Only a channel that is really gone is dropped (a new one would be a duplicate).
    const moved = async (id: string) => { const r = await dc("PATCH", `/channels/${id}`, { parent_id: state!.categoryId }); return r.ok || !isGone(r); };
    if (keepPayouts?.channelId && (await moved(keepPayouts.channelId))) state.payouts = keepPayouts;
    else if (keepPayouts) state.payouts = { since: keepPayouts.since };
    if (keepRecap?.id && (await moved(keepRecap.id))) state.recapChannelId = keepRecap.id;
    if (keepRecap?.done) state.recapDone = keepRecap.done;
  }

  // From here a throw (Discord answering a long 429 on a lookup, a database error) saves what this run made first, so a new category or channel isn't forgotten and rebuilt as a copy.
  try {
    // the feed channel for season-long markets
    // #how-it-works at the very top: the guide, with the current caps and house rules
    const guideEdits = await fillGuide(slug, lg.id, guildId, state, tickets, mode).catch((e) => { console.error("market guide", (e as Error).message); return 0; });
    if (state.feedChannelId && (await surelyGone(state.feedChannelId))) { state.feedChannelId = undefined; state.feedMessageId = null; }
    if (!state.feedChannelId) {
      const ch = await dc("POST", `/guilds/${guildId}/channels`, { name: "market-feed", type: 0, parent_id: state.categoryId, topic: `Season markets and every bet on them · ${APP_URL}/l/${slug}/markets` });
      if (ch.ok) { state.feedChannelId = String(ch.data.id); state.feedMessageId = null; }
    }
    // every sync starts #market-feed over (Nick, 2026-11-17: new posts were piling up on old ones):
    // clear it, then the odds message and this sync's charts
    let cleared = 0;
    if (state.feedChannelId) {
      cleared = await clearChannel(state.feedChannelId);
      if (cleared >= 0) state.feedMessageId = null;
    }
    if (state.feedChannelId) {
      const embed = feedEmbed(slug, markets, cur);
      const ed = state.feedMessageId ? await dc("PATCH", `/channels/${state.feedChannelId}/messages/${state.feedMessageId}`, { embeds: [embed], components: [MY_BETS_ROW] }) : null;
      if (!ed || (!ed.ok && isGone(ed))) { const m = await dc("POST", `/channels/${state.feedChannelId}/messages`, { embeds: [embed], components: [MY_BETS_ROW], allowed_mentions: { parse: [] } }); state.feedMessageId = m.ok ? String(m.data.id) : null; }
    }

    // #futures right under the feed
    if (state.futuresChannelId && (await surelyGone(state.futuresChannelId))) { state.futuresChannelId = undefined; state.futures = {}; }
    if (!state.futuresChannelId) {
      const ch = await dc("POST", `/guilds/${guildId}/channels`, { name: "futures", type: 0, parent_id: state.categoryId, topic: `Super Bowl, division and award bets: pick and bet · ${APP_URL}/l/${slug}/markets` });
      if (ch.ok) {
        state.futuresChannelId = String(ch.data.id); state.futures = {};
        await dc("POST", `/channels/${state.futuresChannelId}/messages`, { allowed_mentions: { parse: [] }, embeds: [{ title: "Futures", url: `${APP_URL}/l/${slug}/markets`, color: BRAND,
          description: cur === "chips"
            ? "Season-long **picks**: the Super Bowl, every division and the player awards. Pick a team or player below: no balance needed. Each pick is recorded with the odds and the time (your latest pick per market counts); rewards for picks are decided later. Link your Discord once with /connect."
            : `Season-long bets: the Super Bowl, every division and the player awards. Pick a team or player below, enter how much, done. Prices are chances and move with every bet and every sync; they settle at the end of the season.${cur === "tickets" ? " Contracts pay 100 Tickets." : ""} Link your Discord once with /connect.` }] });
      }
    }
    const futuresEdits = await fillFutures(d, markets, cur, state);

    // odds charts in #market-feed: reposted with every sync now that the channel is cleared first
    // (if clearing failed, only once per week as before, so they don't pile up)
    const key = weekKeyOf(d);
    let charts = 0;
    if (state.feedChannelId && (cleared >= 0 || state.chartsWeek !== key)) {
      // a failure here (a Discord upload that threw, a drawing) must not stop the run before it saves its state
      charts = await postOddsCharts(slug, d, markets, state.feedChannelId, key, { leagueId: all.leagueId, book: bookKey(d.season.year, tickets), checkpoints: all.checkpoints, leagueName: lg.name || slug.toUpperCase() })
        .catch((e) => { console.error("odds charts", (e as Error).message); return 0; });
      if (charts) state.chartsWeek = key;
    }

    // settle everything that has finished (last week's games included, even after the advance)
    phase("settle");
    const mi = await marketModeOf(slug);
    // Option A pays from the Tickets config; Option B's prizes go in the same report (guild + cash/bank)
    const cfg = mi.payout;
    // both options settle every time, so bets placed before a /marketmode switch still finish and pay the way they were placed
    const prizeFailed = await settlePrizeBooksAndAward(lg.id, d, marketBook(d)).then((r) => r.failed, (e) => { console.error("settle prize", (e as Error).message); return (e as Error).message; });
    await settleFinished(lg.id, bookKey(d.season.year, true), d, marketBook(d), true).catch((e) => console.error("settle tickets", (e as Error).message));
    if (mode === "play") await settleFinished(lg.id, d.season.year, d, marketBook(d), false).catch((e) => console.error("settle", (e as Error).message));

    // after an advance: the payouts report for the week that just ended (Tickets and Option B leagues)
    let report = "";
    // nothing was settled above while the flags couldn't be read: the report waits for a run that can
    if (cfg && !d.overlaysUnread && state.weekKey && state.weekKey !== key) {
      const r = await postPayoutReport({ slug, leagueId: lg.id, guildId, categoryId: state.categoryId, d, book: marketBook(d), tickets: cfg, prev: state.payouts, title: titleOfWeek(d, state.weekKey), prizeMode: mode === "prize", week: weekOfKey(state.weekKey), warning: prizeFailed ? prizeWarning(prizeFailed) : undefined })
        .catch((e) => ({ state: state!.payouts || {}, text: `Payouts report failed: ${(e as Error).message}` }));
      state.payouts = r.state; report = ` ${r.text}`;
    }

    // #previous-week-payouts always exists in Tickets leagues (Nick, 2026-11-14), with a placeholder until the first report
    if (cfg && state.payouts?.channelId && (await surelyGone(state.payouts.channelId))) state.payouts = { since: state.payouts.since };
    if (cfg && !state.payouts?.channelId) {
      const ch = await dc("POST", `/guilds/${guildId}/channels`, { name: "previous-week-payouts", type: 0, parent_id: state.categoryId,
        topic: `Market results to add/remove in UnbelievaBoat, then tap Applied · ${APP_URL}/l/${slug}/markets/activity` });
      if (ch.ok) {
        state.payouts = { ...(state.payouts || {}), channelId: String(ch.data.id) };
        await dc("POST", `/channels/${state.payouts.channelId}/messages`, { allowed_mentions: { parse: [] }, embeds: [{ title: "Previous week payouts", color: BRAND, url: `${APP_URL}/l/${slug}/markets/activity`,
          description: "After each advance this channel is replaced with one card per member who bet: every settled bet, their net gain or loss, a ready-to-copy UnbelievaBoat command, and a **Pay** button for admins that marks it paid and hands them the command to copy.\n\nNo report yet: the first one is posted after the next advance. Admins can post one now with `/payouts`." }] });
      }
    }

    // #market-recap (Nick, 2026-12-07): a public summary of each finished game week, under the payouts
    if (state.recapChannelId && (await surelyGone(state.recapChannelId))) state.recapChannelId = undefined;
    const finished = [...new Set(d.games.filter((g) => g.stage === 1 && g.home && g.away).map((g) => g.week))].sort((a, b) => a - b)
      .filter((w) => d.games.filter((g) => g.stage === 1 && g.week === w && g.home && g.away).every((g) => g.final || g.forced || g.disconnect));
    // no recap (or a channel seeded with "already done" weeks) without knowing which games were forced
    if (!state.recapChannelId && !d.overlaysUnread) {
      const ch = await dc("POST", `/guilds/${guildId}/channels`, { name: "market-recap", type: 0, parent_id: state.categoryId, topic: `Each week's betting: longest shots, biggest wins, upsets and who cashed them · ${APP_URL}/l/${slug}/markets/activity` });
      if (ch.ok) {
        state.recapChannelId = String(ch.data.id);
        await dc("POST", `/channels/${state.recapChannelId}/messages`, { allowed_mentions: { parse: [] }, embeds: [{ title: "Market recap", color: BRAND, url: `${APP_URL}/l/${slug}/markets/activity`,
          description: "Once every game of a week is final and settled, the bot posts that week's summary here: the longest shot that hit, the biggest win and bet, upsets and who cashed them, the week's top results and the most-bet game. Every detail is in the trade log." }] });
        // start with the latest finished week; older weeks aren't posted
        if (!state.recapDone?.length) state.recapDone = finished.slice(0, -1).map((w) => `${d.season.year}:${w}`);
      }
    }
    let recaps = 0;
    if (state.recapChannelId && !d.overlaysUnread) {
      const done = new Set(state.recapDone || []);
      for (const w of finished) {
        const k = `${d.season.year}:${w}`;
        if (done.has(k) || !(await weekReady(lg.id, d, mode, w).catch(() => false))) continue;
        const embed = await weekRecap(lg.id, d, marketBook(d), mode, w, `${APP_URL}/l/${slug}`).catch((e) => { console.error("market recap", (e as Error).message); return undefined; });
        if (embed === undefined) continue; // failed: try again next sync
        if (embed) { const r = await dc("POST", `/channels/${state.recapChannelId}/messages`, { allowed_mentions: { parse: [] }, embeds: [embed] }); if (!r.ok) continue; recaps++; }
        done.add(k);
      }
      state.recapDone = [...done].slice(-60);
    }
    // prop hit rates and calibration: snapshot open lines, record results of finished ones (marketLines.ts)
    await snapshotLines(lg.id, d, markets).catch((e) => console.error("line snapshots", (e as Error).message));
    await settleSnapshots(lg.id, d, undefined, undefined, slug).catch((e) => console.error("settle snapshots", (e as Error).message));

    phase("channels");
    const closes = await closeTimes(lg.id, d.season.year).catch(() => new Map<number, CloseRow>());
    // game channels: this week's and next week's games (Nick, 2026-12-06). On an advance only the games that
    // dropped out (last week's) are deleted; next week's channels carry over as the new current week.
    const games = marketGames(d);
    let created = 0, removed = 0;
    if (state.weekKey !== key) {
      const keep = new Set(games.map((g) => String(g.id)));
      for (const [id, gc] of Object.entries(state.games)) {
        if (keep.has(id)) continue;
        const r = await dc("DELETE", `/channels/${gc.channelId}`); if (r.ok) removed++; await sleep(250);
        delete state.games[id];
      }
      // the key stays on the ended week while its payouts report is still owed
      if (!(cfg && state.weekKey && d.overlaysUnread)) state.weekKey = key;
    }
    const teams = new Map(d.teams.map((t) => [t.id, t]));
    // create missing channels one at a time (Discord limits channel creation), then fill them in parallel
    for (const g of games) {
      let gc = state.games[String(g.id)];
      if (gc && (await surelyGone(gc.channelId))) gc = undefined as unknown as GameChannel;
      const a = teams.get(g.away), h = teams.get(g.home);
      const name = `${bettingOver(slug, g, closes) ? "closed-" : ""}${gameChannelName(d, g, a, h)}`.slice(0, 100);
      if (!gc) {
        const ch = await dc("POST", `/guilds/${guildId}/channels`, {
          name, type: 0, parent_id: state.categoryId,
          topic: `${weekTitle(d, g.stage, g.week)}: tap Yes/No on any line to bet · ${APP_URL}/l/${slug}/markets/game-${g.id}`,
        });
        if (!ch.ok) {
          await saveState(lg.id, state).catch(() => {}); // keep the channels made so far (and any new category) so the next run finds them
          return ch.status === 403 ? "The bot needs the Manage Channels permission in this server." : `Discord said ${ch.status} creating a game channel.`;
        }
        state.games[String(g.id)] = { channelId: String(ch.data.id), messageId: null, entries: {}, name, week: g.week };
        created++;
        await sleep(300);
      } else if (gc.name !== name) {
        // channels made before the week prefix: rename once (Discord allows 2 renames per channel per 10 minutes)
        const r = await dc("PATCH", `/channels/${gc.channelId}`, { name });
        if (r.ok) gc.name = name;
        gc.week = g.week;
      }
    }
    // #transactions at the bottom: every bet and cancel, a fresh channel each week
    if (state.txChannelId && (state.txWeek !== key || (await surelyGone(state.txChannelId)))) {
      if (state.txWeek !== key) await dc("DELETE", `/channels/${state.txChannelId}`);
      state.txChannelId = undefined;
    }
    if (!state.txChannelId) {
      const ch = await dc("POST", `/guilds/${guildId}/channels`, { name: "transactions", type: 0, parent_id: state.categoryId, topic: `Every bet and cancel this week · full log: ${APP_URL}/l/${slug}/markets/activity` });
      if (ch.ok) {
        state.txChannelId = String(ch.data.id); state.txWeek = key;
        await dc("POST", `/channels/${state.txChannelId}/messages`, { content: `**${d.season.year} ${d.season.title}: transactions.** Every bet and cancel this week lands here. The full log, every week, is on the site: ${APP_URL}/l/${slug}/markets/activity`, allowed_mentions: { parse: [] } });
      }
    }

    // save the channels now, so a run cut off while posting never leaves channels the next run doesn't know about
    await saveState(lg.id, state);
    await removeStrays(guildId, state).catch(() => 0);

    phase("fill");
    let edits = 0;
    const waiting = new Set<string>(); // game channels with something left for the next run
    // Channels that have never been filled go first (2026-12-10): re-pricing makes every already-posted line
    // "changed", so refreshing the current week could eat the whole budget and starve next week's new channels.
    // Ahead of those: games that are over and still have a line to close, so re-pricing can't starve the closing.
    const over = new Set(games.filter((g) => bettingOver(slug, g, closes)).map((g) => String(g.id)));
    const queue = fillOrder(games, state.games, over);
    let lastSave = Date.now();
    const filled: string[] = []; // game channels whose fill finished this run (only those are checked for stray copies)
    await Promise.all(Array.from({ length: 8 }, async () => {
      for (let g = queue.shift(); g; g = queue.shift()) {
        if (Date.now() > deadline) { waiting.add(String(g.id)); continue; }
        const r = await fillGameChannel(slug, d, g, markets, cur, state!.games[String(g.id)], deadline, closes, { threads: threadsReady(state!, state!.games[String(g.id)].channelId) });
        edits += r.n;
        if (!r.done || r.failed.size) waiting.add(String(g.id)); // a line Discord didn't take is tried again next run
        if (r.done) filled.push(String(g.id));
        if (Date.now() - lastSave > 30_000) { lastSave = Date.now(); await saveState(lg.id, state!).catch(() => {}); }
      }
    }));
    // Save now: everything after this is optional, and a run cut off there must still keep every message id it posted.
    phase("save1");
    await saveState(lg.id, state);
    // stray copies of bet lines the bot doesn't track (an old race posted two); inside the lock. Its own window up to
    // CLEANUP_STOP_BEFORE_MS before the hard stop, so locking and ordering below still have their time: the fill often uses
    // the whole budget, and a cleanup bound by the fill deadline got only seconds (2026-12-21: most channels not checked).
    phase("cleanup");
    const dup = await removeDuplicateLines(state, filled, hardStop - CLEANUP_STOP_BEFORE_MS, over).catch((e) => { console.error("duplicate lines", (e as Error).message); return { removed: 0, skipped: 0, reopened: [] as string[] }; });
    const duplicates = dup.removed;
    for (const id of dup.reopened) waiting.add(id);
    const unfinished = waiting.size;
    phase("lockorder");
    const lockErr = await lockMarketChannels(guildId, state, [state.categoryId, state.guideChannelId, state.feedChannelId, state.futuresChannelId, state.payouts?.channelId, state.recapChannelId, state.txChannelId, ...Object.values(state.games).map((g) => g.channelId)], hardStop).catch(() => "");
    await orderMarketChannels(guildId, state, hardStop).catch(() => {});
    phase("save2");
    const kept = await saveState(lg.id, state);
    return `${kept ? "" : "⚠️ Couldn't save the Markets channels; run /marketupdate again.\n"}${lockErr ? `⚠️ ${lockErr}\n` : ""}Markets category up to date: ${games.length} game channel${games.length === 1 ? "" : "s"} for ${[...new Set(games.map((g) => weekTitle(d, g.stage, g.week)))].join(" and ") || d.season.title}${created ? ` (${created} new)` : ""}${removed ? `, ${removed} old removed` : ""}, ${edits} bet line${edits === 1 ? "" : "s"} posted or updated${duplicates ? `, ${duplicates} duplicate line${duplicates === 1 ? "" : "s"} removed` : ""}, plus #how-it-works${guideEdits ? ` (${guideEdits} updated)` : ""}, #market-feed${charts ? ` (${charts} odds charts posted)` : ""}, #futures${futuresEdits ? ` (${futuresEdits} updated)` : ""}, #market-recap${recaps ? ` (${recaps} week${recaps === 1 ? "" : "s"} posted)` : ""} and #transactions.${unfinished ? `\n⏳ ${unfinished} game channel${unfinished === 1 ? " is" : "s are"} still being filled in (Discord only takes so many messages at once). The next sync finishes them, or run /marketupdate again in a minute.` : ""}${dup.skipped ? `\n⚠️ ${dup.skipped} game channel${dup.skipped === 1 ? " has" : "s have"} more untracked bet lines than tracked ones, so the duplicate cleanup left ${dup.skipped === 1 ? "it" : "them"} alone (the bot may have lost its saved message ids). /marketchannels rebuilds the category if lines look doubled.` : ""}${report}`;
  } catch (e) {
    await saveState(lg.id, state).catch(() => {});
    throw e;
  }
}

/** /marketchannels (Nick, 2026-11-14): deletes the Markets category and every channel in it, then builds
 *  it again from scratch. #previous-week-payouts is kept (moved into the new category) so admins don't
 *  lose Applied buttons they haven't tapped; anything not applied still carries into the next report. */
export async function rebuildMarketChannels(slug: string): Promise<string> {
  const lg = await leagueBySlug(slug);
  if (!lg) return "This league isn't linked to a Discord server (/link).";
  // not capped here: the delete phase must wait out a 429, or an old channel is left behind once the saved state is reset (the cap is applied around the rebuilt sync)
  return withLeagueLock(lg.id, "marketChannels", BUSY, () => rebuildMarketChannelsNow(slug).catch((e) => `Stopped: ${(e as Error).message}`), { unread: LOCK_UNREAD });
}

const REBUILD_BUSY = "Couldn't delete every old Markets channel (Discord busy); nothing was rebuilt. Try again in a minute.";

async function rebuildMarketChannelsNow(slug: string): Promise<string> {
  const lg = await leagueBySlug(slug);
  const guildId = lg ? discordOf(lg)?.guildId : null;
  if (!lg || !guildId) return "This league isn't linked to a Discord server (/link).";
  const old = await readState(lg);
  let removed = 0;
  if (old?.categoryId) {
    const keep = old.payouts?.channelId, keepRecap = old.recapChannelId;
    const r = await dc("GET", `/guilds/${guildId}/channels`);
    if (!r.ok && !isGone(r)) return REBUILD_BUSY; // can't see what's in the category: don't reset anything
    const kids = r.ok && Array.isArray(r.data) ? (r.data as { id: string; parent_id?: string }[]).filter((c) => c.parent_id === old.categoryId).map((c) => c.id) : [];
    const known = [old.guideChannelId, old.feedChannelId, old.futuresChannelId, old.txChannelId, ...Object.values(old.games || {}).map((g) => g.channelId)].filter((x): x is string => Boolean(x));
    for (const id of new Set([...kids, ...known])) {
      if (id === keep || id === keepRecap) continue;
      const del = await dc("DELETE", `/channels/${id}`);
      if (del.ok) removed++;
      else if (!isGone(del)) return REBUILD_BUSY; // Discord busy: stop before the saved state is reset, so nothing is orphaned
      await sleep(250);
    }
    if (keep) await dc("PATCH", `/channels/${keep}`, { parent_id: null });
    if (keepRecap) await dc("PATCH", `/channels/${keepRecap}`, { parent_id: null });
    await dc("DELETE", `/channels/${old.categoryId}`);
  }
  // keep only what must survive: the payouts report (and the week, so no report is posted early)
  const reset = await saveState(lg.id, old ? { categoryId: "", weekKey: "", games: {}, payouts: old.payouts, recapChannelId: old.recapChannelId, recapDone: old.recapDone } : null);
  if (!reset) return "Deleted the old Markets channels, but couldn't save that. Run /marketchannels again.";
  const text = await withMaxWait(MARKETS_MAX_WAIT_MS, () => syncMarketChannelsNow(slug));
  return `${old?.categoryId ? `Deleted the old Markets category (${removed} channel${removed === 1 ? "" : "s"}${old.payouts?.channelId ? "; #previous-week-payouts kept" : ""}) and rebuilt it. ` : ""}${text}`;
}

/** The regular-season week index in a saved week key ("2027:1:12" → 12), or null outside the regular season. */
function weekOfKey(weekKey: string): number | null {
  const [, stage, week] = weekKey.split(":").map(Number);
  return stage === 1 && Number.isFinite(week) ? week : null;
}

/** "Week 13" for a saved week key ("2027:1:12"). */
function titleOfWeek(d: LeagueData, weekKey: string) {
  const [, stage, week] = weekKey.split(":").map(Number);
  return weekTitle(d, stage, week);
}

/** /payouts: settle what's finished and post the payouts report now (replacing the last one). */
export async function postPayoutsNow(slug: string): Promise<string> {
  const lg = await leagueBySlug(slug);
  const guildId = lg ? discordOf(lg)?.guildId : null;
  if (!lg || !guildId) return "This league isn't linked to a Discord server (/link).";
  const mi = await marketModeOf(slug);
  const cfg = mi.payout;
  if (!cfg) return mi.mode === "prize" ? "Link this league to its Discord server first (/link)." : "This league doesn't bet Tickets, so there's nothing to pay out.";
  const state = await readState(lg);
  if (!state?.categoryId) return "Set up the Markets category first with /marketchannels.";
  const d = await getLeagueData(slug);
  if (!d) return "No league data yet.";
  const book = marketBook(d);
  const { failed } = await settlePrizeBooksAndAward(lg.id, d, book);
  await settleFinished(lg.id, bookKey(d.season.year, true), d, book, true);
  const r = await postPayoutReport({ slug, leagueId: lg.id, guildId, categoryId: state.categoryId, d, book, tickets: cfg, prev: state.payouts, title: `${d.season.title} (so far)`, prizeMode: mi.mode === "prize", week: d.season.stage === 1 ? d.season.week : null, warning: failed ? prizeWarning(failed) : undefined });
  // lock the new channel first (Discord calls), then save in one short step
  const scratch: MarketChannels = { ...state, payouts: r.state };
  await lockMarketChannels(guildId, scratch, [r.state.channelId]).catch(() => "");
  const saved = await updateLeagueSettings(lg.id, (settings) => {
    const st = settings.marketChannels as MarketChannels | undefined;
    if (!st) return null;
    st.payouts = r.state;
    st.locked = [...new Set([...(st.locked || []), ...(scratch.locked || [])])];
    st.lockError = scratch.lockError;
    if (scratch.payoutsAdmins) st.payoutsAdmins = scratch.payoutsAdmins;
    return settings;
  });
  if (!saved.ok) { console.error("payouts report not saved", lg.id, saved.error); return `${r.text}\n⚠️ Couldn't save that the report is up; run it again.`; }
  const st = saved.settings?.marketChannels as StoredMarketChannels | undefined;
  if (st) await orderMarketChannels(guildId, { ...st, games: state.games }).catch(() => {});
  return r.text;
}

/** Deletes every message in a channel (newest 1,000). Bulk-deletes what's under 14 days old when the
 *  bot has Manage Messages, else one by one (the bot's own posts don't need it). -1 if it couldn't read the channel. */
export async function clearChannel(channel: string): Promise<number> {
  let n = 0, bulk = true;
  for (let page = 0; page < 10; page++) {
    const r = await dc("GET", `/channels/${channel}/messages?limit=100`);
    if (!r.ok) return page ? n : -1;
    const ids = (r.data as unknown as { id: string }[]).map((m) => String(m.id));
    if (!ids.length) break;
    const cutoff = Date.now() - 13.5 * 864e5;
    const recent = ids.filter((id) => Number(BigInt(id) >> BigInt(22)) + 1420070400000 > cutoff);
    let left = ids;
    if (bulk && recent.length >= 2) {
      const b = await dc("POST", `/channels/${channel}/messages/bulk-delete`, { messages: recent });
      if (b.ok) { n += recent.length; left = ids.filter((id) => !recent.includes(id)); } else bulk = false;
    }
    let gone = 0;
    for (const id of left) { const d = await dc("DELETE", `/channels/${channel}/messages/${id}`); if (d.ok || d.status === 404) { n++; gone++; } }
    if (left.length && !gone && left.length === ids.length) break; // can't delete these (someone else's post, no Manage Messages)
    if (ids.length < 100) break;
  }
  return n;
}

/** Time for drawing the week's odds charts before the rest of the sync goes on (the sync's own deadline, FILL_BUDGET_MS, counts from its start,
 *  so a slow chart pass only shortens what the game channels get in this run: they carry on next sync). Charts not drawn by then keep the link. */
const CHART_BUDGET_MS = 45_000;

/**
 * The week's odds charts: Super Bowl + conferences (+ #1 seeds), then the 8 divisions, each drawn here and attached to the
 * post as a file (up to 10 per message, embed image attachment://odds-<key>.png). A chart that can't be drawn in time keeps
 * the link to the chart route. Returns charts posted. (Exported for tests/marketPictures.test.ts.)
 */
export async function postOddsCharts(slug: string, d: LeagueData, markets: Market[], channel: string, week: string, ctx: OddsChartContext): Promise<number> {
  const pick = (keys: string[]) => keys.map((k) => markets.find((m) => m.key === k)).filter((m): m is Market => Boolean(m));
  const groups = [
    { head: `📈 **Odds as of this sync: ${d.season.title}**\nThe title races, from the market price (moves with every bet).`, list: pick(["sb", "conf-afc", "conf-nfc", "seed1-afc", "seed1-nfc"]).filter(chartable).slice(0, 10) },
    { head: "📈 **Division races**", list: markets.filter((m) => m.cat === "division" && chartable(m)).slice(0, 10) },
  ].filter((g) => g.list.length);
  // Draw every chart first (three at a time, within the budget), then post: a Discord call never waits on a drawing.
  const all = groups.flatMap((g) => g.list);
  const drawn = await drawOddsCharts(d, all, ctx, { deadline: Date.now() + CHART_BUDGET_MS, limit: 3 });
  const fileOf = new Map(all.map((m, i) => [m, drawn[i]] as const));
  const embedOf = (m: Market, withFiles: boolean): Embed => {
    const top = m.outcomes.filter((o) => o.state !== "lost").sort((a, b) => b.p - a.p).slice(0, 4);
    return {
      title: m.title,
      url: `${APP_URL}/l/${slug}/markets/${m.key}`,
      color: BRAND,
      description: m.settled ? `Settled: **${m.outcomes.find((o) => o.state === "won")?.label ?? "—"}**` : top.map((o) => `${o.label} **${chanceText(o.p)}**`).join(" · "),
      image: { url: attached(withFiles ? fileOf.get(m) : undefined, () => oddsChartImageUrl(APP_URL, slug, m, week)) },
    };
  };
  let n = 0;
  for (const g of groups) {
    const body = (withFiles: boolean) => ({ content: g.head, embeds: g.list.map((m) => embedOf(m, withFiles)), allowed_mentions: { parse: [] } });
    const files = g.list.map((m) => fileOf.get(m)).filter((f): f is FileUpload => Boolean(f));
    // If Discord refuses the upload (the bot lacks Attach Files: 403; too big: 413) or it throws (timeout, network),
    // the same charts are posted as links instead, and the sync goes on either way.
    const r = await dcWithFiles("POST", `/channels/${channel}/messages`, body(true), files, () => body(false));
    if (r.ok) n += g.list.length;
  }
  return n;
}

/** A prop line's saved key is "<market>|<playerId>:<stat>:<strike>", and the strike moves with the model after
 *  a sync ("250+ yds" becomes "275+ yds"). Which saved line that left the board should the new line take over
 *  (edit its message instead of posting a new one at the bottom)? Same market only, so the order stays;
 *  the same player and stat first, then the same player. Never another market or another player
 *  (Nick, 2026-12-21: lines were being reposted when odds changed). */
export function pickSpare(spareKeys: string[], newKey: string): string | undefined {
  const split = (k: string) => { const i = k.indexOf("|"); return i < 0 ? [k, ""] : [k.slice(0, i), k.slice(i + 1)]; };
  const [market, oid] = split(newKey);
  const [player, stat] = oid.split(":");
  if (!player) return undefined;
  const same = spareKeys.filter((k) => split(k)[0] === market);
  const parts = (k: string) => split(k)[1].split(":");
  return same.find((k) => parts(k)[0] === player && parts(k)[1] === stat) ?? same.find((k) => parts(k)[0] === player);
}

/** The order the sync fills game channels in: games that are over with a posted line not yet closed, then channels never
 *  filled, then the rest. */
export function fillOrder<G extends { id: number }>(games: G[], channels: Record<string, GameChannel>, over: Set<string>): G[] {
  const rank = (g: G) => {
    const gc = channels[String(g.id)];
    if (over.has(String(g.id)) && Object.values(gc?.entries || {}).some((e) => !e.end)) return 0;
    return gc?.messageId ? 2 : 1;
  };
  return [...games].sort((a, b) => rank(a) - rank(b));
}

/** Header + one message per bet line; only lines whose text or price changed are touched. Returns messages written.
 *  Once betting is over, every posted line is also edited until it's known to have no button left (Entry.end), whatever
 *  its signature says; none of them is deleted. A call that fails or throws only leaves its own line for the next run.
 *  post: false = edit only (the bet path, outside the league lock): never posts or deletes a message, only
 *  edits lines that already have one, and leaves the channel name and kickoff note alone; posting, deleting and
 *  notes belong to the locked sync and admin refresh (Nick, 2026-12-21). */
export async function fillGameChannel(slug: string, d: LeagueData, g: Game, markets: Market[], cur: Cur, gc: GameChannel, deadline = Infinity, closes?: Map<number, CloseRow>, opts: { post?: boolean; threads?: boolean } = {}): Promise<{ n: number; done: boolean; failed: Set<string> }> {
  const post = opts.post !== false;
  let n = 0;
  const failed = new Set<string>(); // lines whose edit didn't go through this run
  const over = bettingOver(slug, g, closes);
  // a thrown call (timeout, network) is one line's failure: the rest still go
  const call = (method: string, path: string, body?: object) => dc(method, path, body).catch((e: Error) => {
    console.error(`${method} ${path} failed`, e.message);
    return { ok: false, status: 0, data: {} as Record<string, unknown> };
  });
  const refused = (what: string, key: string, r: { status: number; data: Record<string, unknown> }) =>
    console.error(`market line ${what} not accepted: ${key} in ${gc.channelId}, status ${r.status}, code ${String(r.data?.code ?? "none")}`);
  // the channel's name and kickoff note are posted and renamed only under the lock (the edit-only path can't)
  if (post) await channelNotes(slug, d, g, gc, closes).catch((e) => console.error("game channel notes", (e as Error).message));
  const embed = gameEmbed(slug, d, g, markets, cur);
  const ed = gc.messageId ? await call("PATCH", `/channels/${gc.channelId}/messages/${gc.messageId}`, { embeds: [embed], components: [MY_BETS_ROW] }) : null;
  if (post && (!ed || (!ed.ok && isGone(ed)))) {
    const m = await call("POST", `/channels/${gc.channelId}/messages`, { embeds: [embed], components: [MY_BETS_ROW], allowed_mentions: { parse: [] } });
    gc.messageId = m.ok ? String(m.data.id) : null; n++;
    gc.threadId = undefined; // the "Bets" thread belongs to the old header; a new one is started from this header just below
  }
  // The "Bets" thread (the link sits under the header): started here once, so it's there before the first bet. Locked
  // paths only (a thread start also puts a "started a thread" note in the channel), and a failure is just retried next sync.
  if (post && opts.threads === true && gc.messageId && !gc.threadId && Date.now() < deadline) await ensureBetsThread(slug, gc).catch((e) => console.error("bets thread", (e as Error).message));
  gc.entries ||= {};
  const main = markets.find((m) => m.key === `game-${g.id}`);
  const entries = gameEntries(g, markets, over || Boolean(main?.closed));
  const board = new Set(entries.map((e) => e.key));
  const left = Object.keys(gc.entries).filter((k) => !board.has(k) && k.startsWith(`props-${g.id}-`));
  // saved prop lines that left the board: a new line in the same market can take one over instead of posting
  const spares = [...left];
  // once betting is over they keep their own message instead, and show how they finished
  if (over) {
    entries.push(...left.map((k) => leftLine(d, g, k)));
    // lines still to be closed before any price refresh, in case Discord only takes a few edits
    const done = (e: EntryMsg) => Number(Boolean(gc.entries![e.key]?.end));
    entries.sort((a, b) => done(a) - done(b));
  }
  const held = new Set<string>(); // spares left alone this run (Discord busy): not deleted either
  for (const e of entries) {
    if (Date.now() > deadline) return { n, done: false, failed };
    const sig = sigOf(e);
    const have = gc.entries[e.key];
    // betting over: a matching signature alone isn't trusted (the message may still show its buttons)
    if (have?.sig === sig && (!over || have.end)) continue;
    if (!have && !post) continue;
    // a new line in place of one that left the board was never offered here: nothing to post once betting is over
    if (!have && over && left.length && e.key.startsWith("props-")) continue;
    const end = isShut(e) ? { end: true } : {};
    const body = { content: stamped(e), components: e.components, allowed_mentions: { parse: [] } };
    // reopening: drop the mark first, so an edit that got through without an answer can't leave a live line marked closed
    if (have && !end.end) delete have.end;
    const r = have ? await call("PATCH", `/channels/${gc.channelId}/messages/${have.messageId}`, body) : null;
    if (r?.ok) { gc.entries[e.key] = { messageId: have!.messageId, sig, ...end }; n++; continue; }
    failed.add(e.key);
    if (r) refused("edit", e.key, r);
    if (r && !isGone(r)) continue; // Discord is busy: leave the line and try next time, rather than post a second copy
    if (!post) continue; // its message is gone: the next sync posts it again
    // a line that has left the board is never posted again: once its message is deleted, forget it
    if (r && left.includes(e.key)) {
      if (r.status === 404) { delete gc.entries[e.key]; failed.delete(e.key); }
      continue;
    }
    if (!have) {
      const spare = pickSpare(spares, e.key);
      if (spare) {
        spares.splice(spares.indexOf(spare), 1);
        const old = gc.entries[spare];
        if (!end.end) delete old.end;
        const sp = await call("PATCH", `/channels/${gc.channelId}/messages/${old.messageId}`, body);
        if (sp.ok) { delete gc.entries[spare]; gc.entries[e.key] = { messageId: old.messageId, sig, ...end }; failed.delete(e.key); n++; continue; }
        refused("edit", spare, sp);
        if (!isGone(sp)) { held.add(spare); continue; } // Discord is busy: leave the spare under its old key and skip the line
        delete gc.entries[spare]; // its message is gone: post the line as a new one
      }
    }
    const p = await call("POST", `/channels/${gc.channelId}/messages`, body);
    if (p.ok) { gc.entries[e.key] = { messageId: String(p.data.id), sig, ...end }; failed.delete(e.key); n++; }
    else refused("post", e.key, p);
  }
  if (!post || over) return { n, done: true, failed }; // once betting is over no posted line is deleted
  // Lines that left the board (a player suspended with /suspendbet, or hurt since the channel was filled):
  // delete their messages so nobody taps a dead Yes/No. Only when the market itself is still there and just
  // lacks the line, so a failed or partial data load never wipes a channel.
  const live = board;
  for (const [key, have] of Object.entries(gc.entries)) {
    if (live.has(key) || held.has(key) || !key.startsWith(`props-${g.id}-`)) continue;
    if (!markets.some((m) => m.key === key.split("|")[0])) continue;
    if (Date.now() > deadline) return { n, done: false, failed };
    const r = await call("DELETE", `/channels/${gc.channelId}/messages/${have.messageId}`);
    if (r.ok || isGone(r)) { delete gc.entries[key]; n++; }
  }
  return { n, done: true, failed };
}

/** After a refresh round: is any line that still has a saved message showing older odds than the newest
 *  book? Lines whose edit failed this round (Discord busy, or the message is gone) don't count, so they
 *  can't keep the refresh going round after round. */
export function staleLines(fresh: { key: string; sig: string }[], saved: Record<string, { sig: string }> | undefined, failed: Set<string>) {
  return fresh.filter((e) => !failed.has(e.key) && saved?.[e.key] && saved[e.key].sig !== e.sig).map((e) => e.key);
}

/** One guide chart's drawing, at most (3 charts a guide, drawn one at a time, only when a message is posted or edited). */
const GUIDE_CHART_MS = 15_000;

const FILL_BUDGET_MS = 225_000; // routes allow 300s; leave room for charts, ordering and the save
const END_GRACE_MS = 45_000; // cleanup, locking and ordering start no new Discord call after FILL_BUDGET_MS + this (30 s margin before 300 s)
const CLEANUP_STOP_BEFORE_MS = 15_000; // the duplicate cleanup stops this long before the hard stop, leaving locking and ordering their time

/** Deletes text channels in the Markets category the bot has no record of (left behind by a run that was
 *  cut off before it saved). The category is bot-only, so anything unknown there is ours. */
async function removeStrays(guildId: string, state: MarketChannels): Promise<number> {
  const r = await dc("GET", `/guilds/${guildId}/channels`);
  if (!r.ok || !Array.isArray(r.data)) return 0;
  const known = new Set([state.guideChannelId, state.feedChannelId, state.futuresChannelId, state.payouts?.channelId, state.recapChannelId, state.txChannelId, ...Object.values(state.games).map((g) => g.channelId)].filter(Boolean) as string[]);
  let n = 0;
  for (const c of r.data as { id: string; parent_id?: string; type: number }[]) {
    if (c.parent_id !== state.categoryId || c.type !== 0 || known.has(c.id)) continue;
    if ((await dc("DELETE", `/channels/${c.id}`)).ok) n++;
    await sleep(250);
  }
  return n;
}

/** custom_ids the bot puts on game-channel bet lines (gameEntries: "mk|" Yes/No, "mkx|" closed/result) and the header ("mkmy"). */
const isBetLineId = (id: string) => id.startsWith("mk|") || id.startsWith("mkx|") || id === "mkmy";

/** Which of a channel's messages are stray copies of the bot's own bet lines (or header)? Only a message that
 *  (a) the bot itself posted, (b) carries buttons and nothing but bet-line buttons (every custom_id is "mk|…",
 *  "mkx|…" or "mkmy"), and (c) isn't one the channel tracks (its header or an entry). Bet announcements, kickoff
 *  notes and people's posts have no such buttons or another author, so they are never listed.
 *  `messages` are the raw objects from GET /channels/{id}/messages; returns their ids. */
export function strayBetLines(messages: { id?: unknown; author?: { id?: unknown }; components?: unknown }[], botId: string, tracked: Set<string>): string[] {
  if (!botId) return [];
  const out: string[] = [];
  for (const m of messages) {
    const id = typeof m?.id === "string" ? m.id : "";
    if (!id || tracked.has(id) || m.author?.id !== botId || !Array.isArray(m.components)) continue;
    const ids: unknown[] = [];
    let plain = true; // every control in every row has a custom_id (a link button or anything else without one: leave the message alone)
    for (const row of m.components as { components?: unknown }[]) {
      if (!row || !Array.isArray(row.components)) { plain = false; break; }
      for (const c of row.components as { custom_id?: unknown }[]) { if (typeof c?.custom_id !== "string") plain = false; ids.push(c?.custom_id); }
    }
    if (plain && ids.length && ids.every((x) => typeof x === "string" && isBetLineId(x))) out.push(id);
  }
  return out;
}

/** The messages among `messages` (raw, from GET /channels/{id}/messages) that still show a bet button someone can tap. */
export function liveBetLines(messages: { id?: unknown; components?: unknown }[]): string[] {
  return messages.filter((m) => Array.isArray(m.components) && (m.components as { components?: { custom_id?: unknown; disabled?: unknown }[] }[])
    .some((row) => row?.components?.some((c) => String(c?.custom_id).startsWith("mk|") && !c.disabled))).map((m) => String(m.id));
}

/** Deletes stray bet-line copies from game channels whose fill finished this run (called inside the league lock).
 *  Reads each channel's messages (100 a page, newest first, up to 10 pages), deletes what strayBetLines finds:
 *  bulk when 2+ are under 14 days old, one by one otherwise. Skips a channel once the deadline has passed (the
 *  next run does it) and skips everything if the bot's own id can't be read. Returns how many were removed. */
/** The saved message ids are intact when the whole channel was read and every one of them is still in it. Then any
 *  untracked bet line is a stray copy, however many there are (a channel doubled by several races can hold more
 *  copies than real lines). Otherwise many strays may mean the saved ids were lost, so the cleanup leaves it alone. */
export function savedIdsIntact(tracked: Set<string>, seen: Set<string>, wholeChannel: boolean): boolean {
  if (!wholeChannel || !tracked.size) return false;
  for (const id of tracked) if (!seen.has(id)) return false;
  return true;
}

export async function removeDuplicateLines(state: Pick<MarketChannels, "games">, gameIds: string[], deadline: number, over: Set<string> = new Set()): Promise<{ removed: number; skipped: number; reopened: string[] }> {
  const reopened: string[] = []; // games with a line saved as closed that Discord still shows with a button
  const none = { removed: 0, skipped: 0, reopened };
  const todo = gameIds.map((id) => ({ id, gc: state.games[id] })).filter((x) => Boolean(x.gc?.channelId));
  if (!todo.length || Date.now() > deadline) return none;
  const me = await dc("GET", "/users/@me");
  const botId = me.ok ? String(me.data.id || "") : "";
  if (!botId) return none;
  let n = 0, skipped = 0;
  for (const { id, gc } of todo) {
    if (Date.now() > deadline) break;
    try {
      const tracked = new Set<string>([...(gc.messageId ? [gc.messageId] : []), ...Object.values(gc.entries || {}).map((e) => e.messageId)]);
      const strays: string[] = [];
      const seen = new Set<string>();
      let before = "", cut = false, whole = false;
      for (let page = 0; page < 10; page++) {
        if (Date.now() > deadline) { cut = true; break; } // out of time mid-channel: leave it whole for the next run
        const r = await dc("GET", `/channels/${gc.channelId}/messages?limit=100${before ? `&before=${before}` : ""}`);
        if (!r.ok || !Array.isArray(r.data)) { // what was found so far is still a stray
          console.error(`channel check couldn't read ${gc.channelId}, status ${r.status}, code ${String(r.data?.code ?? "none")}`);
          break;
        }
        const msgs = r.data as unknown as { id: string; author?: { id?: unknown }; components?: unknown }[];
        if (!msgs.length) { whole = true; break; }
        for (const m of msgs) seen.add(String(m.id));
        // betting is over but Discord still shows a button on a saved line (an older refresh wrote over it): forget
        // that it was closed, so the next run edits it again
        if (over.has(id)) {
          const live = new Set(liveBetLines(msgs));
          for (const [key, e] of Object.entries(gc.entries || {})) {
            if (!e.end || !live.has(e.messageId)) continue; // one not saved as closed is edited next run anyway
            console.error(`channel check: ${key} in ${gc.channelId} was saved as closed but still has a button, editing it again`);
            gc.entries![key] = { messageId: e.messageId, sig: "" };
            if (!reopened.includes(id)) reopened.push(id);
          }
        }
        strays.push(...strayBetLines(msgs, botId, tracked));
        before = String(msgs[msgs.length - 1].id);
        if (msgs.length < 100) { whole = true; break; }
      }
      // More strays than tracked messages may mean the saved ids were lost, not that the lines are copies: then leave
      // the channel alone rather than wipe it, unless every saved id was found in the channel (see savedIdsIntact).
      if (cut) break;
      if (strays.length > tracked.size && !savedIdsIntact(tracked, seen, whole)) { skipped++; console.error("duplicate lines: skipped a channel", gc.channelId, strays.length, "untracked vs", tracked.size, "tracked"); continue; }
      n += await deleteMessages(gc.channelId, strays, deadline);
    } catch (e) { console.error("duplicate lines in a game channel", (e as Error).message); }
  }
  return { removed: n, skipped, reopened };
}

/** Deletes the given messages from a channel: bulk (2 to 100, under 14 days old) where it can, the rest one by one.
 *  A message or channel that is already gone counts as done. Returns how many were actually removed. */
async function deleteMessages(channel: string, ids: string[], deadline: number): Promise<number> {
  const cutoff = Date.now() - 13.5 * 864e5;
  const recent = ids.filter((id) => Number(BigInt(id) >> BigInt(22)) + 1420070400000 > cutoff);
  let left = ids, n = 0;
  for (let i = 0; i < recent.length && recent.length - i >= 2; i += 100) {
    const chunk = recent.slice(i, i + 100);
    if (chunk.length < 2) break;
    const b = await dc("POST", `/channels/${channel}/messages/bulk-delete`, { messages: chunk });
    if (b.ok) { n += chunk.length; left = left.filter((id) => !chunk.includes(id)); }
    else if (b.status === 404) return n; // the channel is gone
    else break; // 403 (bulk delete needs Manage Messages; deleting its own posts one by one doesn't) or busy: one by one below
  }
  for (const id of left) {
    if (Date.now() > deadline) break;
    const r = await dc("DELETE", `/channels/${channel}/messages/${id}`);
    if (r.ok || r.status === 404) n++;
    else if (isGone(r)) break; // 403: the bot can't see or touch this channel
  }
  return n;
}

// ---------------------------------------------------------------- the "Bets" thread (Nick, 2026-12-21)
// Bet and cancel announcements for a game go into a thread called "Bets", started from the channel's header message, so
// the channel itself holds only the header, the bet lines and kickoff notes. #transactions still gets its copy.

/** Where one bet's announcement goes: the game's "Bets" thread when it has one, else the game channel, else #market-feed
 *  (a bet that isn't on a game). null: nowhere to post. */
export function betTarget(gc: Pick<GameChannel, "channelId" | "threadId"> | undefined, feedChannelId?: string): { kind: "thread" | "channel" | "feed"; id: string } | null {
  if (gc?.threadId) return { kind: "thread", id: gc.threadId };
  if (gc?.channelId) return { kind: "channel", id: gc.channelId };
  if (feedChannelId) return { kind: "feed", id: feedChannelId };
  return null;
}

/** The thread id after trying to start a thread from the header message. A created thread has its own id (equal to the
 *  header's); Discord answers error 160004 ("a thread has already been created for this message") when it exists
 *  already, e.g. a second bet got there first or the saved id was lost: then the thread's id is the header's id.
 *  Anything else (no permission, a rate limit, the header is gone): null. */
export function threadIdFromCreate(r: { ok: boolean; data?: Record<string, unknown> }, headerId: string): string | null {
  if (r.ok) return r.data?.id ? String(r.data.id) : headerId;
  return Number(r.data?.code) === 160004 ? headerId : null;
}

/** Puts a thread id into a game's saved row (or takes it out, threadId undefined), only if the row still has the same
 *  channel and header message the thread was started from; the row's other fields stay as they are. null: the row
 *  moved on (a new header or channel), so nothing is written. */
export function mergeThreadId(row: GameChannel, from: { channelId: string; messageId: string | null }, threadId: string | undefined): GameChannel | null {
  if (row.channelId !== from.channelId || row.messageId !== from.messageId) return null;
  const out = { ...row };
  if (threadId) out.threadId = threadId; else delete out.threadId;
  return out;
}

/** Threads can be started in this game channel only once the bot-only lock made under the current LOCK_REV has reached it:
 *  before that the bot's own overwrite still denies Create Public Threads (the first sync after the thread change). */
export function threadsReady(state: Pick<MarketChannels, "lockRev" | "locked">, channelId: string): boolean {
  return state.lockRev === LOCK_REV && (state.locked || []).includes(channelId);
}

/** A league whose thread create was refused for permissions (403) isn't asked again for this long: every bet and every
 *  sync would otherwise retry a call that can't work until someone gives the bot's role the permission. In memory only
 *  (one server process), which is enough to stop the retries piling up. */
const NO_THREADS_MS = 10 * 60_000;
const noThreadsUntil = new Map<string, number>();
export const threadsBlocked = (key: string, now = Date.now()) => (noThreadsUntil.get(key) ?? 0) > now;
export const blockThreads = (key: string, now = Date.now()) => { noThreadsUntil.set(key, now + NO_THREADS_MS); };
export const unblockThreads = (key: string) => { noThreadsUntil.delete(key); };

/** The Discord calls announceInGame makes, so a test can stand in for them. */
type DcFn = typeof dc;
type ThreadIo = { dc: DcFn; saveThread: (threadId: string | undefined) => Promise<void> };

/** Makes sure the game has its "Bets" thread: starts one from the header (or reuses the one Discord says exists) and
 *  sets gc.threadId. `save` persists it (the bet path, outside the lock); the locked paths save the whole row later.
 *  Capped at MARKETS_MAX_WAIT_MS on a rate limit, so a bet is never held for minutes. A 403 stops further tries for
 *  `key` (the league) for 10 minutes. Returns the thread id or null. */
async function ensureBetsThread(key: string, gc: GameChannel, saveThread?: (threadId: string | undefined) => Promise<void>, call: DcFn = dc): Promise<string | null> {
  if (gc.threadId) return gc.threadId;
  if (!gc.messageId || threadsBlocked(key)) return null;
  const header = gc.messageId;
  const r = await withMaxWait(MARKETS_MAX_WAIT_MS, () => call("POST", `/channels/${gc.channelId}/messages/${header}/threads`, { name: "Bets", auto_archive_duration: 10080 }));
  const id = threadIdFromCreate(r, header);
  if (!id) { if (r.status === 403) blockThreads(key); return null; }
  gc.threadId = id;
  if (saveThread) await saveThread(id).catch((e) => console.error("bets thread save", (e as Error).message));
  return id;
}

/** Posts a bet announcement for a game into its "Bets" thread (started on the first bet if it isn't there yet).
 *  - The thread post waits out a 429 for at most MARKETS_MAX_WAIT_MS; a throw (timeout, network) counts as a failure.
 *  - Thread gone (404/403): its id is dropped and a new one started once (unless that gives back the same id).
 *  - Thread refused with 400: the saved id is stale, so it's dropped and not retried.
 *  - Any failure: the post goes to the game channel (uncapped, so an announcement is never dropped).
 *  A bet that isn't on a game goes to #market-feed. */
export async function announceInGame(key: string, gameId: number | undefined, gc: GameChannel | undefined, feedChannelId: string | undefined, body: object, io: ThreadIo): Promise<void> {
  if (gc && gameId) {
    let failedId = "";
    for (let attempt = 0; attempt < 2; attempt++) {
      try { await ensureBetsThread(key, gc, io.saveThread, io.dc); } catch (e) { console.error("bets thread", (e as Error).message); }
      const t = betTarget(gc, feedChannelId);
      if (t?.kind !== "thread" || t.id === failedId) break; // no thread, or the recreate gave back the one that just failed
      let r: Awaited<ReturnType<DcFn>>;
      try { r = await io.dc("POST", `/channels/${t.id}/messages`, body, undefined, { maxWaitMs: MARKETS_MAX_WAIT_MS }); }
      catch (e) { console.error("bets thread post", (e as Error).message); break; }
      if (r.ok) return;
      if (isGone(r)) { // deleted, or the bot can't reach it: forget it, start a new one once, else the channel
        failedId = t.id; gc.threadId = undefined;
        await io.saveThread(undefined).catch(() => {});
        continue;
      }
      if (r.status === 400) { gc.threadId = undefined; await io.saveThread(undefined).catch(() => {}); } // a stale id: later bets start fresh
      break;
    }
  }
  const t = betTarget(gc ? { channelId: gc.channelId } : undefined, feedChannelId);
  if (t) await io.dc("POST", `/channels/${t.id}/messages`, body);
}

/** Posts one bet in its game's Bets thread (or #market-feed) and refreshes that odds message. */
export async function postBet(slug: string, bet: { who: string; marketKey: string; outcomeId?: string; outcomeLabel: string; side: "yes" | "no"; kind: "buy" | "sell"; qty: number; amount: number; before: number; after: number }) {
  const lg = await leagueBySlug(slug);
  if (!lg?.settings?.marketChannels || !process.env.DISCORD_BOT_TOKEN) return;
  const state = await readState(lg);
  if (!state) return;
  const all = await loadAll(slug);
  if (!all) return;
  const m = all.markets.find((x) => x.key === bet.marketKey);
  const gameId = m?.gameId;
  const gc = gameId ? state.games[String(gameId)] : undefined;
  const channel = gc?.channelId || state.feedChannelId;
  if (!channel) return;
  // Spell out what the bet locked in (Nick, 2026-11-14): stake, the price it got, and the fixed payout.
  const unit = all.cur === "usd" ? 1 : 100;
  const fmtMoney = (n: number) => (all.cur === "tickets" ? `${Math.round(n).toLocaleString("en-US")} Tickets` : all.cur === "chips" ? `${Math.round(n).toLocaleString("en-US")} chips` : `$${n.toFixed(2)}`);
  const sidePct = (yesP: number) => Math.round((bet.side === "yes" ? yesP : 1 - yesP) * 100);
  const sideName = bet.side === "yes" ? "Yes" : "No";
  // The full bet in words (Nick, 2026-12-08): "Eagles to beat the Steelers (Yes) · Week 9 · Steelers at Eagles"
  const words = betWords(m, bet.outcomeId, bet.outcomeLabel, bet.side);
  const pickTxt = `**${words.pick}** (${sideName})`;
  const whereTxt = words.where ? ` · ${words.where}` : "";
  const what = `${pickTxt}${gc ? "" : whereTxt}`; // game channels already say which game
  const text = bet.kind === "buy"
    ? `🎟️ **${bet.who}** bet **${fmtMoney(bet.amount)}** on ${what} · ${bet.qty.toLocaleString("en-US")} contracts at **${Math.round((bet.amount / bet.qty / unit) * 100)}%** avg (was ${sidePct(bet.before)}%, now ${sidePct(bet.after)}%) · **pays ${fmtMoney(bet.qty * unit)}** if it hits (before the house cut)`
    : `↩️ **${bet.who}** ${/^(game|props)-/.test(bet.marketKey) ? "cancelled" : "cashed out"} ${bet.qty.toLocaleString("en-US")} contracts on ${what} and got back **${fmtMoney(bet.amount)}** · ${sideName} ${sidePct(bet.before)}% → ${sidePct(bet.after)}%`;
  const from = gc ? { channelId: gc.channelId, messageId: gc.messageId } : undefined;
  await announceInGame(slug, gameId, gc, state.feedChannelId, { content: clip(text, 2000), allowed_mentions: { parse: [] } },
    { dc, saveThread: async (threadId) => { if (from && gameId) await saveThreadId(lg.id, gameId, from, threadId); } });
  if (state.txChannelId) {
    const full = gc ? text.replace(pickTxt, `${pickTxt}${whereTxt}`) : text; // game posts leave out the game name
    await dc("POST", `/channels/${state.txChannelId}/messages`, { content: clip(full, 2000), allowed_mentions: { parse: [] } });
  }
  if (gc && gameId) {
    // update every line whose price moved (linked prices move the other side and the player's other lines too)
    await refreshGameSettled(slug, lg.id, gameId, gc, all);
  } else {
    if (state.feedChannelId && state.feedMessageId) await dc("PATCH", `/channels/${state.feedChannelId}/messages/${state.feedMessageId}`, { embeds: [feedEmbed(slug, all.markets, all.cur)], components: [MY_BETS_ROW] });
    if (state.futuresChannelId && futuresEntries(all.d, all.markets, all.cur).some((e) => e.key === bet.marketKey)) await refreshForMarket(slug, bet.marketKey);
  }
}

/** Refreshes one game's channel (after /kickoff, or when its betting closes). */
/** The game whose Markets channel this is, if any (for /voidbets run in a Markets game channel). */
export async function marketGameOfChannel(slug: string, channelId: string | undefined): Promise<number | undefined> {
  if (!channelId) return undefined;
  const st = await readState(await leagueBySlug(slug));
  const hit = Object.entries(st?.games || {}).find(([, gc]) => gc.channelId === channelId);
  return hit ? Number(hit[0]) : undefined;
}

/** Admin actions (/suspendbet, /kickoff, /verifykickoff, /voidbets, forcing a result, closing a game): a full
 *  refresh of one game's channel (posts new lines, deletes dead ones, renames, kickoff note), under the same
 *  league lock as the sync and the rebuild so it can't race them. If one of those is running the lines
 *  are only edited here, and that run finishes the rest. */
export async function refreshGame(slug: string, gameId: number) {
  const lg = await leagueBySlug(slug);
  if (!lg?.settings?.marketChannels || !process.env.DISCORD_BOT_TOKEN) return;
  const ran = await withLeagueLock<boolean | null>(lg.id, "marketChannels", false, async () => {
    const st = await readState(lg); // read inside the lock: a sync may have just saved it
    const gc = st?.games[String(gameId)];
    if (!st || !gc) return true;
    const all = await loadAll(slug);
    // capped like the sync: this holds the same lock, so a long 429 wait (a rename) would keep /marketupdate out for minutes
    if (all) await withMaxWait(MARKETS_MAX_WAIT_MS, () => refreshGameSettled(slug, lg.id, gameId, gc, all, true, threadsReady(st, gc.channelId)));
    return true;
  }, { unread: null });
  // false: another run holds the lock and finishes the rest. null: it couldn't be checked, so nothing says one is running.
  if (ran === null) console.error("market game channel only edited (lock not checked); the next sync posts the rest", slug, gameId);
  if (!ran) await refreshGameEdits(slug, gameId);
}

/** Edit-only refresh of one game's lines, no lock (after a bet, or a button tap): it never posts or deletes
 *  a message, so it can't double up with a sync that's mid-fill. */
async function refreshGameEdits(slug: string, gameId: number) {
  const lg = await leagueBySlug(slug);
  if (!lg?.settings?.marketChannels || !process.env.DISCORD_BOT_TOKEN) return;
  const gc = (await readState(lg))?.games[String(gameId)];
  if (!gc) return;
  const all = await loadAll(slug);
  if (!all) return;
  await refreshGameSettled(slug, lg.id, gameId, gc, all, false);
}

/** Refreshes a game channel, then checks again: if another bet moved the odds while this refresh was
 *  running (two bets close together each start one), it goes round again, so the last edit always
 *  shows the newest odds. At most 3 rounds. full: the locked admin refresh (posts, deletes, notes);
 *  otherwise edit only (Nick, 2026-12-21: the bet path isn't under the lock, so posting there doubled up with a
 *  sync that's mid-fill). */
async function refreshGameSettled(slug: string, leagueId: string, gameId: number, gc: GameChannel, first: NonNullable<Awaited<ReturnType<typeof loadAll>>>, full = false, threads = false) {
  let all = first;
  for (let round = 0; round < 3; round++) {
    const g = all.d.games.find((x) => x.id === gameId);
    if (!g) return;
    const closes = await closeTimes(leagueId, all.d.season.year).catch(() => undefined);
    const r = await fillGameChannel(slug, all.d, g, all.markets, all.cur, gc, Infinity, closes, { post: full, threads });
    if (full) await saveGameRow(leagueId, gameId, gc); else await saveEntrySigs(leagueId, gameId, gc);
    const next = await loadAll(slug);
    if (!next) return;
    const main = next.markets.find((x) => x.key === `game-${g.id}`);
    const fresh = gameEntries(g, next.markets, bettingOver(slug, g, closes) || Boolean(main?.closed));
    if (!staleLines(fresh.map((e) => ({ key: e.key, sig: sigOf(e) })), gc.entries, r.failed).length) return;
    all = next;
  }
}

/** Brings the message(s) for one market up to date (a bet button was tapped): its game channel, or #futures and the feed. */
export async function refreshForMarket(slug: string, marketKey: string) {
  const gm = /^(?:game|props)-(\d+)/.exec(marketKey);
  if (gm) return refreshGameEdits(slug, Number(gm[1])); // a button tap: edit only, no lock
  const lg = await leagueBySlug(slug);
  // #futures and the feed only: the game channels (state.games) aren't loaded or needed here
  const state = lg?.settings?.marketChannels as MarketChannels | undefined;
  if (!lg || !state || !process.env.DISCORD_BOT_TOKEN) return;
  let all = await loadAll(slug);
  for (let round = 0; all && round < 3; round++) {
    const changed = await fillFutures(all.d, all.markets, all.cur, state);
    if (state.feedChannelId && state.feedMessageId && round === 0) await dc("PATCH", `/channels/${state.feedChannelId}/messages/${state.feedMessageId}`, { embeds: [feedEmbed(slug, all.markets, all.cur)], components: [MY_BETS_ROW] });
    if (changed) await saveFutures(lg.id, state);
    const next = await loadAll(slug);
    if (!next || futuresEntries(next.d, next.markets, next.cur).every((e) => !state.futures?.[e.key] || state.futures[e.key].sig === sigOf(e))) return;
    all = next;
  }
}

/** Merges what an edit-only refresh learned into a game's saved row: a line's new signature (and whether it's closed), only if the
 *  message is still the one the row has under that key. Every other entry, and the name and kickoff, stay as the
 *  row has them (the edit-only path doesn't change those), so a sync that saved new lines in the meantime isn't undone. */
export function mergeEntrySigs(row: GameChannel, gc: GameChannel): GameChannel {
  const entries = { ...(row.entries || {}) };
  for (const [key, e] of Object.entries(gc.entries || {})) {
    const saved = entries[key];
    if (saved && saved.messageId === e.messageId) entries[key] = { messageId: e.messageId, sig: e.sig, ...(e.end ? { end: true } : {}) };
  }
  return { ...row, entries, messageId: row.messageId ?? gc.messageId };
}

/** Saves one game's new signatures without clobbering the rest of the row (the edit-only path, which isn't
 *  under the league lock). Guarded on the row's updated_at: if someone saved it in between, it reads and merges
 *  once more, then gives up quietly (the next sync heals it). */
async function saveEntrySigs(leagueId: string, gameId: number, gc: GameChannel) {
  const db = supabaseAdmin();
  for (let attempt = 0; attempt < 2; attempt++) {
    const { data: row, error: re } = await db.from(GAMES_TABLE).select("data, updated_at").eq("league_id", leagueId).eq("game_id", String(gameId)).maybeSingle();
    if (re) { console.error("market game channel read", re.message); return; }
    // no row: the channel was removed in the meantime and stays removed
    if (!row) return;
    const { data: hit, error } = await db.from(GAMES_TABLE).update({ data: mergeEntrySigs(row.data as GameChannel, gc), updated_at: new Date().toISOString() })
      .eq("league_id", leagueId).eq("game_id", String(gameId)).eq("updated_at", row.updated_at).select("game_id");
    if (error) { console.error("market game channel save", error.message); return; }
    if (hit?.length) return;
  }
}

/** Saves just a game's threadId (the bet path, outside the league lock), the same guarded way as saveEntrySigs: it reads
 *  the row, merges only the threadId (mergeThreadId: only if the row still has the same channel and header), and writes
 *  back only if nobody saved the row in between (updated_at). Tries twice, then leaves it (the next bet or sync starts
 *  from Discord's "already created" answer and saves it again). */
async function saveThreadId(leagueId: string, gameId: number, from: { channelId: string; messageId: string | null }, threadId: string | undefined) {
  const db = supabaseAdmin();
  for (let attempt = 0; attempt < 2; attempt++) {
    const { data: row, error: re } = await db.from(GAMES_TABLE).select("data, updated_at").eq("league_id", leagueId).eq("game_id", String(gameId)).maybeSingle();
    if (re) { console.error("market game channel read", re.message); return; }
    if (!row) return; // the channel was removed in the meantime and stays removed
    const merged = mergeThreadId(row.data as GameChannel, from, threadId);
    if (!merged) return; // the row has a new header or channel: this thread isn't its thread
    const { data: hit, error } = await db.from(GAMES_TABLE).update({ data: merged, updated_at: new Date().toISOString() })
      .eq("league_id", leagueId).eq("game_id", String(gameId)).eq("updated_at", row.updated_at).select("game_id");
    if (error) { console.error("market game channel save", error.message); return; }
    if (hit?.length) return;
  }
}

/** Saves one game's whole row (the locked admin refresh: nothing else writes posts or deletes meanwhile).
 *  An update, not an upsert: a game whose channel was removed in the meantime stays removed. */
async function saveGameRow(leagueId: string, gameId: number, gc: GameChannel) {
  const { error } = await supabaseAdmin().from(GAMES_TABLE).update({ data: gc, updated_at: new Date().toISOString() }).eq("league_id", leagueId).eq("game_id", String(gameId));
  if (error) console.error("market game channel save", error.message);
}

/** Saves the #futures message ids/signatures without clobbering the rest of the state. */
async function saveFutures(leagueId: string, st: MarketChannels) {
  const r = await updateLeagueSettings(leagueId, (settings) => {
    const cur = settings.marketChannels as MarketChannels | undefined;
    if (!cur || cur.futuresChannelId !== st.futuresChannelId) return null;
    cur.futures = st.futures;
    return settings;
  });
  if (!r.ok) console.error("market futures not saved", leagueId, r.error); // the next refresh or sync saves them
}

/**
 * Posts or edits one #how-it-works message, only when what it shows changed (the signature). Returns whether it wrote.
 * A chart is drawn for every post or edit and sent with it (an edit that sends files replaces the message's old attachment;
 * one that doesn't sends `attachments: []`), so the message never points at a file it no longer has. If drawing fails the
 * embed keeps the link to the chart route, and the saved signature says so ("~link") so the next sync tries the drawing again.
 */
export async function writeGuideEntry(channelId: string, guide: Record<string, Entry>, e: GuideEntry): Promise<boolean> {
  const sig = guideSig(e), have = guide[e.key];
  if (have?.sig === sig) return false;
  const file = e.chart ? await within(drawPng(() => renderGuideChartLink(e.embed.image!.url), e.chart.filename), GUIDE_CHART_MS, () => console.error(`${e.chart!.filename} picture took too long, the link stays`)) : undefined;
  const embed: Embed = file ? { ...e.embed, image: { url: attached(file, () => e.embed.image!.url) } } : e.embed;
  const body = { embeds: [embed], allowed_mentions: { parse: [] } };
  const linkBody = { embeds: [e.embed], allowed_mentions: { parse: [] } };
  // dcWithFiles: a refused (403: no Attach Files, 413, 400) or thrown upload is sent again with the link and no file
  const r = have ? await dcWithFiles("PATCH", `/channels/${channelId}/messages/${have.messageId}`, file || !e.chart ? body : { ...body, attachments: [] }, file ? [file] : undefined, () => linkBody) : null;
  // the saved signature says "~link" when the message carries the link, so the next sync tries the drawing and upload again
  if (r?.ok) { have!.sig = e.chart && (!file || r.linked) ? `${sig}~link` : sig; return true; }
  if (r && !isGone(r)) return false; // Discord is busy (or the call threw): leave it and try next time, rather than post a second copy. A refused upload was already retried with the link.
  const p = await dcWithFiles("POST", `/channels/${channelId}/messages`, body, file ? [file] : undefined, () => linkBody);
  if (!p.ok) return false;
  guide[e.key] = { messageId: String(p.data.id), sig: e.chart && (!file || p.linked) ? `${sig}~link` : sig };
  return true;
}

/** #how-it-works (Nick, 2026-12-06): made if missing, then each guide message is edited only when its text
 *  changed (caps, house rules or currency). Returns how many messages were posted or edited. */
async function fillGuide(slug: string, leagueId: string, guildId: string, state: MarketChannels, tickets: boolean, mode: MarketMode = tickets ? "tickets" : "play"): Promise<number> {
  if (state.guideChannelId && (await surelyGone(state.guideChannelId))) { state.guideChannelId = undefined; state.guide = {}; }
  if (!state.guideChannelId) {
    const ch = await dc("POST", `/guilds/${guildId}/channels`, { name: "how-it-works", type: 0, parent_id: state.categoryId,
      topic: `How the Markets work, how they stop cheating, and the current limits · ${APP_URL}/l/${slug}/markets` });
    if (!ch.ok) return 0;
    state.guideChannelId = String(ch.data.id); state.guide = {};
  }
  const [caps, eco, lgRow] = await Promise.all([betCaps(leagueId, tickets), economyOf(leagueId), leagueBySlug(slug)]);
  const entries = guideEntries({ slug, appUrl: APP_URL, tickets, caps, eco, mode, prizeRules: prizeRulesOf(lgRow?.settings) });
  state.guide ||= {};
  let n = 0;
  // a different set of sections (switching Option A/B with /marketmode): start the channel over so they stay in order
  const keys = entries.map((e) => e.key).join(",");
  if (state.guideKeys !== keys) {
    let busy = false; // a delete Discord didn't take (not "gone"): keep that entry and start over next time
    for (const [k, have] of Object.entries(state.guide)) {
      const del = await dc("DELETE", `/channels/${state.guideChannelId}/messages/${have.messageId}`);
      if (del.ok || isGone(del)) delete state.guide[k]; else busy = true;
      await sleep(250);
    }
    if (busy) return 0; // guideKeys stays old, so the next run re-keys again
    state.guide = {};
    state.guideKeys = keys;
  }
  for (const e of entries) if (await writeGuideEntry(state.guideChannelId, state.guide, e)) n++;
  return n;
}

/** Refreshes #how-it-works right after /betcap, /economy or the admin panel changes a cap or house rule. */
export async function refreshMarketGuide(slug: string): Promise<void> {
  const lg = await leagueBySlug(slug);
  const guildId = lg ? discordOf(lg)?.guildId : null;
  if (!lg || !guildId) return;
  await withLeagueLock(lg.id, "marketChannels", BUSY, async () => {
    const fresh = await leagueBySlug(slug);
    const state = await readState(fresh);
    if (!fresh || !state?.categoryId) return "";
    const mi = await marketModeOf(slug);
    const n = await withMaxWait(MARKETS_MAX_WAIT_MS, () => fillGuide(slug, fresh.id, guildId, state, Boolean(mi.tickets), mi.mode)); // capped: same lock as the sync
    if (n) await saveState(fresh.id, state);
    return "";
  });
}

/** Option B: a season-long pick, posted in #market-feed and #transactions (Nick, 2026-12-06). */
export async function postPick(slug: string, p: { who: string; marketTitle: string; outcomeLabel: string; price: number; replaced: boolean }) {
  const lg = await leagueBySlug(slug);
  const state = lg?.settings?.marketChannels as MarketChannels | undefined;
  if (!lg || !state || !process.env.DISCORD_BOT_TOKEN) return;
  const text = `🔮 **${p.who}** picked **${p.outcomeLabel}** · ${p.marketTitle} at **${Math.round(p.price * 100)}%**${p.replaced ? " (changed pick)" : ""}`;
  for (const ch of [state.feedChannelId, state.txChannelId]) if (ch) await dc("POST", `/channels/${ch}/messages`, { content: clip(text, 2000), allowed_mentions: { parse: [] } });
}

/** Keeps a Markets game channel's name and kickoff note current (Nick, 2026-12-06):
 *  - "closed-week-7-eagles-at-saints" once betting is over (played, kickoff passed, or forced);
 *  - a short note in the channel when a kickoff is set, changed or removed, so everyone sees when betting closes.
 *  Discord allows 2 renames per channel per 10 minutes; a refused rename is tried again next time. */
async function channelNotes(slug: string, d: LeagueData, g: Game, gc: GameChannel, closes?: Map<number, CloseRow>) {
  const teams = new Map(d.teams.map((t) => [t.id, t]));
  const a = teams.get(g.away), h = teams.get(g.home);
  const over = bettingOver(slug, g, closes);
  const want = `${over ? "closed-" : ""}${gameChannelName(d, g, a, h)}`.slice(0, 100);
  if (gc.name !== want) {
    const r = await dc("PATCH", `/channels/${gc.channelId}`, { name: want });
    if (r.ok) gc.name = want;
  }
  const c = closes?.get(g.id);
  if (c && c.closeAt !== gc.kickoff && !g.final) {
    const when = fmtET(c.closeAt);
    const text = c.kind === "verified"
      ? `✅ **Kickoff verified: ${when}** (by ${c.by}). Any bet placed after it is void.`
      : gc.kickoff
        ? `🕒 **Kickoff changed: ${when}** (was ${fmtET(gc.kickoff)}; set by ${c.by}). Betting on this game closes then.`
        : `🕒 **Kickoff set: ${when}** (by ${c.by}). Betting on this game closes then.`;
    const m = await dc("POST", `/channels/${gc.channelId}/messages`, { content: text, allowed_mentions: { parse: [] } });
    if (m.ok) gc.kickoff = c.closeAt;
  } else if (!c && closes && gc.kickoff && !g.final) {
    // No kickoff in force but one was posted: removed (postponed), or the load failed and the map is empty. Only a removal
    // row in the log counts, so a database blip can't post this.
    // leagueBySlug uses the server's own access (getLeagueRow reads the signed-in user's cookies, so a sync or a
    // Discord command could get nothing back and skip the note)
    const row = await leagueBySlug(slug).catch(() => null);
    const newest = row ? (await closeLog(row.id, d.season.year, g.id).catch(() => []))[0] : undefined;
    if (newest?.kind === "cleared") {
      const text = `🕒 **Kickoff removed** (was ${fmtET(gc.kickoff)}). Betting stays open until the game is played or a new kickoff is set.`;
      const m = await dc("POST", `/channels/${gc.channelId}/messages`, { content: text, allowed_mentions: { parse: [] } });
      if (m.ok) gc.kickoff = undefined;
    }
  }
}
