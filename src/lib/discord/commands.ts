// The bot's slash commands, as Discord's API wants them.
// .github/workflows/discord-commands.yml registers these with Discord whenever
// this file changes on main (scripts/discord/register.ts), so editing this list
// is all it takes to add or change a command.

import { ALERT_EVENTS } from "./api";

import { DISCORD_POS_GROUPS } from "./posGroups";
import { AUDIT_KINDS } from "./audit";
import { HELP_TOPICS } from "./helpTopics";
import { SCHEME_CHOICES } from "./abilityRec";
import { SHOW_CHOICES } from "./lineupRec";

const SUB_COMMAND = 1, STRING = 3, CHANNEL = 7, INTEGER = 4, ATTACHMENT = 11, BOOLEAN = 5, USER = 6;
const MANAGE_SERVER = String(1 << 5);

// Where a command can be used. Server setup commands need the bot added to the
// server; everything else also works when someone installs the bot to their own
// account (user install) — in DMs, group DMs and other servers.
const SERVER_ONLY = { integration_types: [0], contexts: [0] };
const ANYWHERE = { integration_types: [0, 1], contexts: [0, 1, 2] };

const player = { type: STRING, name: "player", description: "Start typing a name", required: true, autocomplete: true };
const group = (required: boolean) => ({ type: STRING, name: "group", description: "Position group (OL, DL, DB…)", required, choices: DISCORD_POS_GROUPS.map((g) => ({ name: g.name, value: g.key })) });
const rating = { type: STRING, name: "rating", description: "Sort by a rating, height, weight or age: Overall, Height, Age, Speed… (start typing)", required: false, autocomplete: true };
// Dev trait filter for /players (Nick, 2026-11-27). Values are EA's devTrait numbers.
const dev = { type: STRING, name: "dev", description: "Only one development trait: Normal, Star, Superstar or X-Factor", required: false, choices: [{ name: "Normal", value: "0" }, { name: "Star", value: "1" }, { name: "Superstar", value: "2" }, { name: "X-Factor", value: "3" }] };
const order = { type: STRING, name: "order", description: "Best to worst (default) or worst to best", required: false, choices: [{ name: "Best to worst", value: "desc" }, { name: "Worst to best", value: "asc" }] };
const team = (required: boolean) => ({ type: STRING, name: "team", description: "Start typing a team", required, autocomplete: true });
// /stats by (Nick, 2026-11-22): rank teams by their season total instead of players.
// Position groups (2026-12-21): the top 10 among one group's players.
const STATS_BY = { type: STRING, name: "by", description: "Players (top 10, default), Teams (ranked by total) or one position group's top 10", required: false,
  choices: [{ name: "Players", value: "players" }, { name: "Teams", value: "teams" }, ...DISCORD_POS_GROUPS.map((g) => ({ name: g.name, value: g.key }))] };

// /league's "more" box: the commands that don't have a box of their own (they read the player/team/week/year boxes).
export const LEAGUE_MORE: [string, string][] = [
  ["standings", "Standings"], ["playoffs", "Playoff picture"], ["draftorder", "Round 1 draft order (traded picks marked)"], ["power", "Power rankings (team box for one team)"], ["scores", "Scores (week box)"], ["schedule", "Schedule (team or week box)"], ["cap", "League cap space (year box) or a player (player box)"],
  ["playabilityrec", "Ability stack (player box) or team lineup (team box, group box)"], ["gamelog", "Game log (player box, year box)"], ["yearlog", "Stats by year (player box)"], ["rookie", "Top rookies (team, group, year boxes)"], ["expiring", "Expiring contracts (team box for one team)"], ["funfact", "Fun fact (player or team box)"], ["pack", "Open a pack"],
  ["packs", "Pack leaderboard"], ["sync", "Sync now (pull from EA)"], ["info", "League info and links"],
];

const PLAIN = [
  {
    // /help (Nick, 2026-11-18): every command, a walkthrough topic, or one command explained. Private reply.
    name: "help",
    description: "How to use the bot: every command, setup walkthroughs, or one command explained",
    ...ANYWHERE,
    options: [
      { type: STRING, name: "topic", description: "A walkthrough: getting started, server setup, markets, trades…", required: false, choices: HELP_TOPICS.map(([value, name]) => ({ name, value })) },
      { type: STRING, name: "command", description: "One command explained (start typing its name)", required: false, autocomplete: true },
    ],
  },
  // /web (Nick, 2026-11-18): just posts the link to the main site. Public reply.
  { name: "web", description: "Post the link to the CFM Manager website", ...ANYWHERE },
  // /rules [section]: the league's rules, as on the site's Rules page. Public reply.
  {
    name: "rules",
    description: "The league's rules: the list of sections, or one of them",
    ...ANYWHERE,
    options: [{ type: STRING, name: "section", description: "One section (start typing its name)", required: false, autocomplete: true }],
  },
  {
    name: "link",
    description: "Connect this Discord server to a CFM Manager league",
    default_member_permissions: MANAGE_SERVER,
    ...SERVER_ONLY,
    options: [{ type: STRING, name: "league", description: "The league's web address, e.g. ncl (from cfm-manager…/l/ncl)", required: true }],
  },
  { name: "unlink", description: "Disconnect this server from its league", default_member_permissions: MANAGE_SERVER, ...SERVER_ONLY },
  {
    name: "notify",
    description: "Post a message when the league advances; leave empty to turn off",
    default_member_permissions: MANAGE_SERVER,
    ...SERVER_ONLY,
    options: [{ type: CHANNEL, name: "channel", description: "Where to post advance alerts", required: false, channel_types: [0, 5] }],
  },
  {
    name: "alertvideo",
    description: "Bot owner only: upload a video that plays with an update or a rule break (e.g. over the cap)",
    default_member_permissions: MANAGE_SERVER,
    ...SERVER_ONLY,
    options: [
      { type: STRING, name: "event", description: "When to post it", required: true, choices: Object.entries(ALERT_EVENTS).map(([value, name]) => ({ name, value })) },
      { type: ATTACHMENT, name: "video", description: "The video (MP4/MOV/WebM, up to 10 MB)", required: true },
    ],
  },
  {
    name: "removealertvideo",
    description: "Bot owner only: stop playing the video for an update or a rule break",
    default_member_permissions: MANAGE_SERVER,
    ...SERVER_ONLY,
    options: [{ type: STRING, name: "event", description: "Which update", required: true, choices: Object.entries(ALERT_EVENTS).map(([value, name]) => ({ name, value })) }],
  },
  {
    name: "myleague",
    description: "Set your own league, used in DMs, group DMs and servers that aren't linked",
    ...ANYWHERE,
    options: [{ type: STRING, name: "league", description: "The league's web address, e.g. ncl; leave empty to see or clear yours", required: false }],
  },
  { name: "player", description: "A player's ratings, contract and cap hit by year", ...ANYWHERE, options: [player] },
  {
    name: "playabilityrec",
    description: "Best ability stack for a player, or the whole lineup for a team, a side or a position group",
    ...ANYWHERE,
    // A player gives his chart; a team gives its lineup (the show box narrows it). Both: the player wins.
    options: [
      { ...player, required: false, description: "One player's chart (start typing a name)" },
      { ...team(false), description: "Or a team's lineup (start typing a team)" },
      { type: STRING, name: "show", description: "With a team: the whole team (default), a side or one position group", required: false, choices: SHOW_CHOICES },
      { type: STRING, name: "scheme", description: "Optional scheme bias (Balanced by default)", required: false, choices: SCHEME_CHOICES },
    ],
  },
  { name: "contract", description: "What a player will likely ask for on his next deal", ...ANYWHERE, options: [player] },
  // /gamelog + /yearlog (Nick, 2026-11-24): the player page's Stats tab in Discord.
  {
    name: "gamelog",
    description: "A player's game-by-game log for a season (league seasons, or his real NFL seasons 2004-2025)",
    ...ANYWHERE,
    options: [player, { type: STRING, name: "year", description: "Season (pick after the player; default: his latest)", required: false, autocomplete: true }],
  },
  // /compare (Nick, 2026-11-28): two players side by side like Stathead, by stats (a season or totals) or by ratings.
  {
    name: "compare",
    description: "Compare two players side by side, by stats (a season or career totals) or by Madden ratings",
    ...ANYWHERE,
    options: [
      { ...player, name: "player1", description: "First player (start typing a name)" },
      { ...player, name: "player2", description: "Second player (start typing a name)" },
      { type: STRING, name: "by", description: "Stats (default) or Madden ratings", required: false,
        choices: [{ name: "Stats", value: "stats" }, { name: "Madden ratings", value: "ratings" }] },
      { type: STRING, name: "stats", description: "Season stats (default) or career totals", required: false,
        choices: [{ name: "Season", value: "season" }, { name: "Career totals (league)", value: "career" }, { name: "Career totals + real NFL seasons", value: "all" }] },
      { type: STRING, name: "year", description: "Season for season stats (default: the current season); league years or real NFL years", required: false, autocomplete: true },
    ],
  },
  { name: "yearlog", description: "A player's stats year by year: every league season, then real NFL seasons", ...ANYWHERE, options: [player] },
  // /amnesty (Nick, 2026-11-20): his full contract, then the new contract that makes a cut cost exactly 50%.
  { name: "amnesty", description: "50% amnesty: a player's contract and the rebuilt deal: 50% in 1 season, or 25% + 25% over 2", ...ANYWHERE, options: [player] },
  {
    name: "cap",
    description: "Cap space now and projected; a team for its breakdown, or a player for his contract picture",
    ...ANYWHERE,
    options: [
      team(false),
      { ...player, required: false, description: "A player's contract and cap picture instead (start typing a name)" },
      { type: INTEGER, name: "year", description: "Season, e.g. 2028 (this season and the next 4); not used for a player", required: false, min_value: 2000, max_value: 2100 },
    ],
  },
  { name: "team", description: "A team's record, cap space and best players", ...ANYWHERE, options: [team(true)] },
  {
    name: "players",
    description: "Players by team, position group or dev trait, sorted by rating, height, weight or age",
    ...ANYWHERE,
    options: [{ ...team(false), description: "Start typing a team; leave empty for the whole league" }, group(false), dev, rating, order],
  },
  { name: "expiring", description: "Top 25 expiring contracts league-wide, or a team's top 10 with the team box", ...ANYWHERE, options: [{ ...team(false), description: "Start typing a team; leave empty for the league's top 25" }] },
  { name: "rookie", description: "Top 10 rookies by overall, or a team's whole class; filter by position group and/or draft year", ...ANYWHERE, options: [team(false), { ...group(false), description: "Only rookies in one position group (QB, WR, OL, DL…)" }, { type: INTEGER, name: "year", description: "Draft class year, e.g. 2027 (default: the newest class)", required: false, min_value: 2000, max_value: 2100 }] },
  {
    name: "tws",
    description: "A team's game: this week's matchup with ranks, or a past (or preseason) week's score and stats",
    ...ANYWHERE,
    options: [team(true), { type: INTEGER, name: "week", description: "Week 1-18; playoffs: 19 Wild Card, 20 Divisional, 21 Conference, 22 Super Bowl", required: false, min_value: 1, max_value: 22 }, { type: INTEGER, name: "preseason", description: "A preseason week (1-4) instead of a regular-season week", required: false, min_value: 1, max_value: 4 }],
  },
  { name: "pack", description: "Open a pack of 5 league player cards (X-Factors are the rarest)", ...ANYWHERE },
  { name: "packs", description: "Pack leaderboard: most points from pulls, plus your own stats and the odds", ...ANYWHERE },
  {
    name: "funfact",
    description: "A random fun fact about a player or team from this season's numbers (or leave empty)",
    ...ANYWHERE,
    options: [{ ...player, required: false }, team(false)],
  },
  {
    name: "stats",
    description: "Stat leaders this regular season (passing yards, sacks…): top 10 players, or every team ranked",
    ...ANYWHERE,
    options: [
      { type: STRING, name: "category", description: "Which stat (start typing: passing yards, sacks, punts…)", required: true, autocomplete: true },
      { ...team(false), description: "Players: just this team's players. Teams: highlight this team in the ranking" },
      STATS_BY,
    ],
  },
  { name: "sync", description: "Pull the latest league data from EA now (once every 15 minutes per league)", ...ANYWHERE },
  { name: "standings", description: "Division standings", ...ANYWHERE },
  { name: "playoffs", description: "Playoff picture with NFL tiebreakers", ...ANYWHERE },
  // /draftorder: round 1 of the next draft as a picture, traded picks in parentheses.
  { name: "draftorder", description: "Round 1 draft order as a picture, with traded picks marked (via the original team)", ...ANYWHERE },
  // /power (Nick, 2026-12-07): every season's stats plus earlier seasons, as a chart.
  { name: "power", description: "Power rankings chart: this season's stats plus every earlier season; pick a team for its breakdown", ...ANYWHERE, options: [{ ...team(false), description: "One team's breakdown (start typing); leave empty for all 32" }] },
  // /leaderboard (Nick, 2026-12-08): betting leaderboard by week / season / all years, or the loser board, as a chart.
  { name: "leaderboard", description: "Betting leaderboard chart: this week's, the season's or all-time winnings, or the loser board", ...ANYWHERE, options: [
    { type: STRING, name: "sort", description: "Week's winnings (default), season's winnings or all years", required: false,
      choices: [{ name: "Week's winnings", value: "week" }, { name: "Season's winnings", value: "season" }, { name: "All years", value: "all" }] },
    { type: STRING, name: "board", description: "Winners (default) or the loser board: who's furthest down and the worst single bets", required: false,
      choices: [{ name: "Winners", value: "winners" }, { name: "Loser board", value: "losers" }] },
    { type: INTEGER, name: "week", description: "A week number (default: the latest week with results). Playoffs: 19-22", required: false, min_value: 1, max_value: 22 },
    { type: INTEGER, name: "season", description: "A season, e.g. 2028 (default: this season)", required: false, min_value: 2000, max_value: 2100 },
  ] },
  // /stakes (Nick, 2026-12-10): the wagers on one game. In a game channel: that game. Or a team (and week) for any game this season.
  { name: "stakes", description: "The bets on a game: run in a game channel, or pick a team (and week) for earlier games", ...ANYWHERE, options: [
    { ...team(false), description: "A team: shows its game (this week unless you add a week)" },
    { type: INTEGER, name: "week", description: "Week 1-18 (playoffs 19 WC, 20 Div, 21 Conf, 22 SB); needs a team", required: false, min_value: 1, max_value: 22 },
  ] },
  // /rivalry (Nick, 2026-12-07): a user's record vs every other user this cycle (this league only), or two users
  // head to head with a chart. Sims aren't in the record; they're noted with an asterisk.
  { name: "rivalry", description: "A user's record vs every other user this cycle; pick a second user for their head-to-head chart", ...ANYWHERE, options: [
    { type: STRING, name: "user", description: "A user (start typing a gamertag or team)", required: true, autocomplete: true },
    { type: STRING, name: "vs", description: "Optional: a second user for just their head-to-head (with a chart)", required: false, autocomplete: true },
  ] },
  {
    // Streams (Nick, 2026-11-22): /streamlink links yours, /live posts yours, /redzone lists who's live.
    name: "streamlink",
    description: "Link your stream (Twitch, Kick or YouTube) to your Discord; empty shows yours",
    ...ANYWHERE,
    options: [
      { type: STRING, name: "link", description: "e.g. twitch.tv/yourname, kick.com/yourname, youtube.com/@you; \"remove\" clears it", required: false },
      { ...team(false), description: "Admins: set or check a team's stream instead" },
    ],
  },
  {
    name: "live",
    description: "Post your stream in the channel (link it first with /streamlink)",
    ...ANYWHERE,
  },
  {
    name: "redzone",
    description: "Everyone in the league who's live and streaming right now",
    ...ANYWHERE,
  },
  {
    // /schedule (Nick, 2026-11-19): empty = this week's games (scores once final); a team = its whole season.
    name: "schedule",
    description: "This week's games and scores, or pick a team for its whole season schedule",
    ...ANYWHERE,
    options: [
      team(false),
      { type: INTEGER, name: "week", description: "Without a team: week 1-18; playoffs 19 Wild Card, 20 Divisional, 21 Conference, 22 Super Bowl", required: false, min_value: 1, max_value: 22 },
    ],
  },
  {
    name: "scores",
    description: "Scores for a week (default: the latest week with a final)",
    ...ANYWHERE,
    options: [{ type: INTEGER, name: "week", description: "Regular-season week number", required: false, min_value: 1, max_value: 18 }],
  },
];

export const COMMANDS = [
  ...PLAIN,
  // "Admins" = the server's own role named "admin" (Nick, 2026-11-14). Discord can't limit a command to a
  // role by name, so these show for everyone and src/lib/discord/admin.ts checks the role when they run.
  // /league league:<pick> <box>:<value>: the everyday commands for any league you're in, from any Discord
  // (Nick, 2026-11-14), e.g. /league league:eml27 player:Patrick Mahomes or tws:Eagles. Fill one box;
  // names come from the picked league.
  {
    name: "league",
    description: "Any league you're in, from any Discord: pick the league, then player, tws, stats…",
    ...ANYWHERE,
    options: [
      { type: STRING, name: "league", description: "Start typing: every league you're in (link your account with /connect)", required: true, autocomplete: true },
      { type: STRING, name: "player", description: "A player's card (start typing a name); with the cap box, his contract and cap picture", required: false, autocomplete: true },
      { type: STRING, name: "tws", description: "A team's game this week (or the week box): start typing a team", required: false, autocomplete: true },
      { type: STRING, name: "stats", description: "Top 10 in a stat this season (add the team box for one team)", required: false, autocomplete: true },
      { type: STRING, name: "team", description: "A team's page (start typing a team); add the group box for one position group", required: false, autocomplete: true },
      { type: STRING, name: "cap", description: "A team's cap space by year (year box: one season; player box: a player's picture)", required: false, autocomplete: true },
      { type: STRING, name: "contract", description: "What a player will likely ask for on his next deal", required: false, autocomplete: true },
      { type: STRING, name: "more", description: "Standings, playoffs, scores, schedule, rookies, expiring deals, fun fact, packs, league info", required: false, choices: LEAGUE_MORE.map(([value, name]) => ({ name, value })) },
      { ...group(false), description: "Players (or rookies) in one position group (OL, DL, DB…); with the team box, just that team" },
      { ...rating, description: "Sort players by a rating (start typing); add team or group to narrow it" },
      { ...order, description: "With rating: best to worst (default) or worst to best" },
      { ...dev, description: "Players of one dev trait (Normal, Star, Superstar, X-Factor); add team or group to narrow it" },
      { ...STATS_BY, description: "For stats: Players (top 10, default), Teams (ranked by total) or a position group" },
      { type: INTEGER, name: "week", description: "For tws/scores: week 1-18; tws playoffs 19 WC, 20 Div, 21 Conf, 22 SB", required: false, min_value: 1, max_value: 22 },
      { type: INTEGER, name: "preseason", description: "For tws: a preseason week (1-4) instead of a regular-season week", required: false, min_value: 1, max_value: 4 },
      { type: INTEGER, name: "year", description: "For cap: season, e.g. 2028; rookies: draft class; game log: season", required: false, min_value: 2000, max_value: 2100 },
    ],
  },

  { name: "marketchannels", description: "Admins: delete and rebuild the Markets category from scratch (payouts channel kept)", ...SERVER_ONLY },
  // Nick, 2026-12-08: "an admin can put in a game chat /voidbets and it voids all bets on that game so users get their chips back when it becomes a sim"
  {
    name: "repostvoids",
    description: "Admins: re-post recent voids or admin payouts in #transactions, tagging each member",
    ...SERVER_ONLY,
    options: [
      { type: INTEGER, name: "hours", description: "How far back to look (default 1, max 48)", required: false, min_value: 1, max_value: 48 },
      { type: STRING, name: "match", description: "Only entries whose reason or admin name contains this, e.g. admin payout", required: false },
    ],
  },
  { name: "voidbets", description: "Admins: run in a game channel to void every bet on that game (stakes come back)", ...SERVER_ONLY },
  // Nick, 2026-12-08: "/suspendbet ... void all bets including that player individually and remove them from props for that week because they got suspended"
  {
    name: "suspendbet", description: "Admins: a player is suspended: void his prop bets and pull him from that week's props", ...SERVER_ONLY,
    options: [
      player,
      { type: INTEGER, name: "week", description: "Week of the suspension: 1-18, playoffs 19 WC, 20 Div, 21 Conf, 22 SB (default: this week)", required: false, min_value: 1, max_value: 22 },
      { type: BOOLEAN, name: "lift", description: "Take the suspension back: he's in that week's props again (voided bets stay void)", required: false },
    ],
  },
  // Nick, 2026-12-09: floaters have no team but bet for bragging rights (leaderboard yes, Ticket prizes/payouts no)
  {
    name: "floater", description: "Admins: let someone with no team bet for bragging rights (no Ticket prizes or payouts)", ...SERVER_ONLY,
    options: [
      { type: STRING, name: "action", description: "Add, Remove or List (default: List)", required: false, choices: [{ name: "Add", value: "add" }, { name: "Remove", value: "remove" }, { name: "List", value: "list" }] },
      { type: USER, name: "user", description: "The person to add or remove", required: false },
    ],
  },
  { name: "marketupdate", description: "Admins: refresh every Markets channel with the latest odds, bets and lines", ...SERVER_ONLY },
  {
    // /set (Nick, 2026-11-19): force a result on one of this week's games, or take it back.
    name: "set",
    description: "Admins: Force Win, Force Loss or Force Sim on a game in your game channel categories",
    ...SERVER_ONLY,
    options: [
      {
        type: SUB_COMMAND, name: "force", description: "Force Win, Force Loss or Force Sim on a game channel",
        options: [
          { type: STRING, name: "game", description: "A game channel from your game channel categories (start typing a team)", required: true, autocomplete: true },
          { type: STRING, name: "result", description: "Force Win, Force Loss or Force Sim", required: true, choices: [{ name: "Force Win", value: "win" }, { name: "Force Loss", value: "loss" }, { name: "Force Sim", value: "sim" }] },
          { type: STRING, name: "team", description: "For Force Win/Loss: the team that gets the win or the loss", required: false, autocomplete: true },
          { type: STRING, name: "activity", description: "Whose user played (default: the Force Win team / the team that beat a Force Loss). Or Both teams", required: false, autocomplete: true },
        ],
      },
      {
        // Nick, 2026-11-19: "the game disconnected but both users who played get credit for playing even if the game sims"
        type: SUB_COMMAND, name: "disconnect", description: "The game disconnected and won't be replayed: both users get credit for playing it",
        options: [
          { type: STRING, name: "game", description: "A game channel from your game channel categories (start typing a team)", required: true, autocomplete: true },
          // Nick, 2026-11-22: optional, for tracking the winner admins set in game; both users still get credit
          { type: STRING, name: "winner", description: "Optional: the team admins set to win in game (tracking only; both users still get credit)", required: false, autocomplete: true },
        ],
      },
      {
        // Nick, 2026-11-24: "a /set sim if a game isn't going to be played and both users should get a miss"
        type: SUB_COMMAND, name: "sim", description: "The game won't be played: it sims and both users get a miss",
        options: [{ type: STRING, name: "game", description: "A game channel from your game channel categories (start typing a team)", required: true, autocomplete: true }],
      },
      {
        // Nick, 2026-11-22: a game played after the last sync but before the advance showed as unknown in activity
        type: SUB_COMMAND, name: "played", description: "EA didn't report it before the advance: both users played this game (bets stand)",
        options: [{ type: STRING, name: "game", description: "A game channel from your game channel categories (start typing a team)", required: true, autocomplete: true }],
      },
      {
        type: SUB_COMMAND, name: "remove", description: "Remove a Force, Sim, Disconnect or Played mark set earlier on a game",
        options: [{ type: STRING, name: "game", description: "A game with a Force on it", required: true, autocomplete: true }],
      },
    ],
  },
  {
    // /cpugame (Nick): a forced user plays the opponent's team (on auto) against the CPU; their side is audited.
    name: "cpugame",
    description: "Admins: mark who's playing the CPU in a game, post the vs-CPU rules and audit them",
    ...SERVER_ONLY,
    options: [
      { type: USER, name: "user", description: "The user playing the CPU (they run one of the two teams)", required: false },
      { type: STRING, name: "game", description: "Leave empty in the game's channel; else pick the game (start typing a team)", required: false, autocomplete: true },
      { type: STRING, name: "action", description: "Leave empty to mark the game; Remove takes the mark off (posts stay)", required: false, choices: [{ name: "Remove", value: "remove" }] },
    ],
  },
  {
    name: "gamechannels",
    description: "Admins: a new category per week (e.g. 2027 - Week 1) with a channel per game; empty = this week",
    ...SERVER_ONLY,
    options: [
      { type: INTEGER, name: "year", description: "Season, e.g. 2027 (only the current season's schedule is loaded)", required: false, min_value: 2000, max_value: 2100 },
      { type: INTEGER, name: "week", description: "Week 1-18; playoffs: 19 Wild Card, 20 Divisional, 21 Conference, 22 Super Bowl", required: false, min_value: 1, max_value: 22 },
      { type: STRING, name: "action", description: "Leave empty to build/refresh that week; Remove deletes that week's category", required: false, choices: [{ name: "Remove", value: "remove" }] },
    ],
  },
  {
    name: "picks",
    description: "Who holds which draft picks (the league's pick tracker): one team, or every traded pick",
    ...ANYWHERE,
    options: [team(false), { type: INTEGER, name: "year", description: "Only one draft, e.g. 2029", required: false, min_value: 2000, max_value: 2100 }],
  },
  {
    name: "tradeblock",
    description: "Who's on the trade block, by team and/or position; managers add or remove their players",
    ...ANYWHERE,
    options: [
      team(false),
      { type: STRING, name: "position", description: "Position group (QB, WR, OL, DL…)", required: false, choices: DISCORD_POS_GROUPS.map((g) => ({ name: g.name, value: g.key })) },
      { type: STRING, name: "action", description: "Managers: add or remove one of your players (fill the player box)", required: false, choices: [{ name: "Add a player", value: "add" }, { name: "Remove a player", value: "remove" }] },
      { ...player, required: false, description: "With action: the player to add or remove" },
      { type: STRING, name: "note", description: "With Add: what you're looking for, e.g. 2nd round pick or a CB", required: false, max_length: 100 },
    ],
  },
  {
    // /audit abilities | games | players (Nick, 2026-11-18). Rules are edited on the site: Admin → Rules.
    name: "audit",
    // the subcommands' descriptions are AUDIT_KINDS (audit.ts); a change there needs registering too
    description: "Check the league's rules; results post in the Audits category for everyone",
    ...SERVER_ONLY,
    options: Object.entries(AUDIT_KINDS).map(([name, description]) => ({
      type: SUB_COMMAND, name, description,
      options: [team(false)],
    })),
  },
  {
    // /activitychannels (Nick, 2026-11-19): #activity-tracker-week, games played and missed per user.
    name: "activitychannels",
    description: "Admins: make #activity-tracker-week, tracking each user's games played and missed",
    ...SERVER_ONLY,
    options: [
      { type: STRING, name: "action", description: "Leave empty to make, repair or catch it up; Remove deletes it and its counts", required: false, choices: [{ name: "Remove", value: "remove" }] },
    ],
  },
  {
    // /draftchannels and /draft set (Nick, 2026-12-31): the Draft category (draft.ts). Also on the site: Admin → Draft.
    name: "draftchannels",
    description: "Admins: make the Draft channels: date and attendance, every pick in order, class recaps",
    ...SERVER_ONLY,
    options: [
      { type: STRING, name: "action", description: "Leave empty to make or repair them; Remove deletes the Draft channels", required: false, choices: [{ name: "Remove", value: "remove" }] },
    ],
  },
  {
    // /draftsync (Nick, 2026-12-31): pull the draft class as soon as the draft is done (draftSync.ts).
    name: "draftsync",
    description: "Admins: after the draft, pull the class from EA now and post the recaps",
    ...SERVER_ONLY,
  },
  {
    // /frenzychannels (Nick, 2027-01-01): the Frenzy channels ahead of time, empty until /frenzysync (frenzySync.ts).
    name: "frenzychannels",
    description: "Admins: make the Free Agency Frenzy channels ahead of time, empty until /frenzysync",
    ...SERVER_ONLY,
    options: [
      { type: STRING, name: "action", description: "Leave empty to make them; Remove deletes the Frenzy channels", required: false, choices: [{ name: "Remove", value: "remove" }] },
    ],
  },
  {
    // /frenzysync (Nick, 2026-12-31): Free Agency Frenzy's channels (frenzySync.ts). Run it as free agency starts.
    name: "frenzysync",
    description: "Admins: free agency starts: pull from EA now and make the Frenzy channels",
    ...SERVER_ONLY,
    options: [
      { type: STRING, name: "action", description: "Leave empty to start (wipes last year's); Remove deletes the Frenzy channels", required: false, choices: [{ name: "Remove", value: "remove" }] },
    ],
  },
  {
    name: "draft",
    description: "Admins: set the date and time of the draft, US Eastern",
    ...SERVER_ONLY,
    options: [{
      type: SUB_COMMAND, name: "set", description: "Admins: set or move the draft's date and time, US Eastern",
      options: [
        { type: STRING, name: "date", description: "e.g. 1/16, jan 16 or 2027-01-16", required: true },
        { type: STRING, name: "time", description: "US Eastern, e.g. 8pm or 20:30", required: true },
      ],
    }],
  },
  {
    // /freemiss (Nick, 2026-12-30): put a held free miss on an old missed game (freeMiss.ts). Replies are private; only admins undo.
    name: "freemiss",
    description: "Your free misses: see what you're holding, or use one on an old missed game",
    ...SERVER_ONLY,
  },
  {
    // /store (Nick, 2026-12-16, store rebuild phase 4): the site's store from Discord. Replies are private; Confirm buttons do the work.
    name: "store",
    description: "The league store: your Tickets and items, buy, refund, or use items on your own players",
    ...SERVER_ONLY,
    options: [
      { type: SUB_COMMAND, name: "inventory", description: "Your Tickets, the items you hold and how much of each limit you've used" },
      { type: SUB_COMMAND, name: "buy", description: "Buy an item with Tickets (you confirm first)", options: [
        { type: STRING, name: "item", description: "Start typing an item", required: true, autocomplete: true },
        { type: INTEGER, name: "quantity", description: "How many to buy (1 if left out)", required: false, min_value: 1 },
      ] },
      { type: SUB_COMMAND, name: "refund", description: "Refund an unused item you bought in the new store (you confirm first)", options: [
        { type: STRING, name: "item", description: "An item you can refund", required: true, autocomplete: true },
      ] },
      { type: SUB_COMMAND, name: "use", description: "Use an item you hold on a player of your team (OTAs too: say the ratings)", options: [
        { type: STRING, name: "item", description: "An item you hold", required: true, autocomplete: true },
        { type: STRING, name: "player", description: "A player on your team", required: true, autocomplete: true },
        { type: STRING, name: "choice", description: "Only for an item with more than one option (the Steroid): what it does", required: false, autocomplete: true },
        { type: STRING, name: "note", description: "Only for Rookie Name, Throwing Motion and Long Snapper: what you want done", required: false, max_length: 300 },
        { type: STRING, name: "ratings", description: "OTAs: the ratings and points for this player, like AWR+4 MCV+3", required: false, max_length: 120 },
        { type: STRING, name: "player2", description: "OTAs: a second player of your team to share the points with", required: false, autocomplete: true },
        { type: STRING, name: "ratings2", description: "OTAs: the ratings and points for the second player, like ZCV+2", required: false, max_length: 120 },
      ] },
    ],
  },
  {
    // /redeem (Nick, 2026-12-21, redemptions phase 4): the site's Redeem page from Discord. Replies are private; Confirm buttons do the work.
    name: "redeem",
    description: "Special redemptions: pick an option, use your items, see what you hold",
    ...SERVER_ONLY,
    options: [
      { type: SUB_COMMAND, name: "pick", description: "Pick one option of an open event (you confirm first; the pick is final)", options: [
        { type: STRING, name: "event", description: "An event that's open for picking", required: true, autocomplete: true },
      ] },
      { type: SUB_COMMAND, name: "use", description: "Use an item from your pick on a player of your team (you confirm first)", options: [
        { type: STRING, name: "item", description: "An item you hold", required: true, autocomplete: true },
        { type: STRING, name: "as", description: "OTA-XL only: use it as a regular OTA-XL (if left out) or as an OL-OTA-XL", required: false, choices: [{ name: "OTA-XL", value: "ota_xl" }, { name: "OL-OTA-XL (12 points, offensive linemen)", value: "ol_ota_xl" }] },
        { type: STRING, name: "player", description: "A player on your team (a custom item may not need one)", required: false, autocomplete: true },
        { type: STRING, name: "ratings", description: "OTAs: the ratings and points for this player, like AWR+4 MCV+3", required: false, max_length: 120 },
        { type: STRING, name: "player2", description: "OTAs: a second player of your team to share the points with", required: false, autocomplete: true },
        { type: STRING, name: "ratings2", description: "OTAs: the ratings and points for the second player, like ZCV+2", required: false, max_length: 120 },
        { type: STRING, name: "choice", description: "Only for an item with more than one option (the Steroid): what it does", required: false, autocomplete: true },
        { type: INTEGER, name: "mini", description: "Mini Steroid / Special Bulk: how many Mini Steroids", required: false, min_value: 0, max_value: 99 },
        { type: INTEGER, name: "bulk", description: "Mini Steroid / Special Bulk: how many Special Bulks", required: false, min_value: 0, max_value: 99 },
        { type: STRING, name: "note", description: "Custom items (and Rookie Name, Throwing Motion, Long Snapper): what you want done", required: false, max_length: 300 },
      ] },
      { type: SUB_COMMAND, name: "mine", description: "What you picked, what's left, when it expires and what's waiting for an admin" },
    ],
  },
  {
    // Special redemptions (Nick, 2026-12-21): the Discord channels, and pushing an event live. Nothing about a draft is ever posted.
    name: "redemptionchannels",
    description: "Admins: make the Redemption channels (info, log, tracker, completed). Posts no events",
    ...SERVER_ONLY,
  },
  {
    name: "redemptionupdate",
    description: "Admins: refresh the redemption posts, or publish a draft event and post it",
    ...SERVER_ONLY,
    options: [
      { type: STRING, name: "event", description: "A draft to publish now (or a live event). Empty: only refresh the live ones", required: false, autocomplete: true },
      { type: BOOLEAN, name: "redraw", description: "Also edit the admins' and completed posts of uses already made", required: false },
    ],
  },
  {
    // /redeemalert (Nick, 2026-12-31): posts and tags only, in #redemption-log (redeemAlert.ts).
    name: "redeemalert",
    description: "Admins: tag who hasn't redeemed, and who still has unused redeemed items",
    ...SERVER_ONLY,
    options: [
      { type: STRING, name: "event", description: "A published redemption event", required: true, autocomplete: true },
    ],
  },
  {
    // Wheel redemptions (Nick, 2026-12-29): the wheel is spun outside the bot; these record what came of it (wheelCommands.ts).
    name: "wheelassign",
    description: "Admins: give a member the wheel reward their roll landed on",
    ...SERVER_ONLY,
    options: [
      { type: USER, name: "user", description: "The member who rolled", required: true },
      { type: STRING, name: "wheel", description: "A posted wheel (leave out when only one is posted)", required: false, autocomplete: true },
      { type: STRING, name: "reward", description: "The reward their roll landed on, listed with its roll numbers", required: false, autocomplete: true },
      { type: INTEGER, name: "roll", description: "Or the number they rolled, instead of picking the reward", required: false, min_value: 0, max_value: 10000 },
    ],
  },
  {
    name: "wheeldouble",
    description: "Admins: coin flip won, double a member's unused wheel reward",
    ...SERVER_ONLY,
    options: [
      { type: USER, name: "user", description: "The member who flipped", required: true },
      { type: STRING, name: "wheel", description: "A posted wheel (leave out when only one is posted)", required: false, autocomplete: true },
    ],
  },
  {
    name: "wheelbust",
    description: "Admins: coin flip lost, wipe a member's unused wheel reward",
    ...SERVER_ONLY,
    options: [
      { type: USER, name: "user", description: "The member who flipped", required: true },
      { type: STRING, name: "wheel", description: "A posted wheel (leave out when only one is posted)", required: false, autocomplete: true },
    ],
  },
  {
    // /storetracker (Nick, 2026-12-16): #store-tracker, each member's store purchases per season from the store audit log.
    name: "storetracker",
    description: "Admins: make the Store category: #store-guide (the guide), #store-tracker, #store-purchases",
    ...SERVER_ONLY,
    options: [
      { type: CHANNEL, name: "channel", description: "UnbelievaBoat's store log, if it isn't named #store-audit-log", required: false, channel_types: [0] },
      { type: STRING, name: "action", description: "Leave empty to set up or catch up; Remove deletes #store-tracker (counted purchases are kept)", required: false, choices: [{ name: "Remove", value: "remove" }] },
    ],
  },
  {
    name: "auditchannels",
    description: "Admins: make the bot-only Audits category (ability, game and player audits)",
    ...SERVER_ONLY,
    options: [
      { type: STRING, name: "action", description: "Leave empty to make or repair it; Remove deletes the Audits category", required: false, choices: [{ name: "Remove", value: "remove" }] },
    ],
  },
  { name: "trade", description: "Build a trade step by step (teams, players, picks), see its score and submit it", ...SERVER_ONLY },
  {
    name: "tradechannels",
    description: "Admins: make the Trades category: proposals (admins vote), approvals, transactions",
    ...SERVER_ONLY,
    options: [
      { type: STRING, name: "action", description: "Leave empty to make it; Remove deletes the Trades category", required: false, choices: [{ name: "Remove", value: "remove" }, { name: "Admin copy off", value: "adminoff" }] },
      { type: CHANNEL, name: "admin_channel", description: "Admins-only channel that also gets each proposal with the vote buttons", required: false, channel_types: [0] },
    ],
  },
  {
    name: "transactionchannels",
    description: "Admins: make the bot-only Transactions category (scores, injuries, ratings, cuts, trades…)",
    ...SERVER_ONLY,
    options: [
      { type: STRING, name: "action", description: "Empty: make or repair it. Repost history: post all saved moves again. Remove: delete it", required: false, choices: [{ name: "Repost history", value: "history" }, { name: "Remove", value: "remove" }] },
    ],
  },
  {
    name: "packchannels",
    description: "Admins: make the Packs category; /pack and /packs then only work in there",
    ...SERVER_ONLY,
    options: [
      { type: STRING, name: "action", description: "Leave empty to make it; Remove deletes it (packs work anywhere again)", required: false, choices: [{ name: "Remove", value: "remove" }] },
    ],
  },
  { name: "connect", description: "Link your Discord to your CFM Manager account (for betting league Tickets)", ...ANYWHERE },
  { name: "balance", description: "Your Tickets free to bet: UnbelievaBoat balance, open bets and results not added yet", ...SERVER_ONLY },
  // /bets (Nick, 2026-12-08): open bets by default; show:Settled lists settled bets (this week unless week/year given)
  { name: "bets", description: "Your open bets with cancel buttons, or your settled bets by week or year", ...SERVER_ONLY, options: [
    { type: STRING, name: "show", description: "Open bets (default) or settled bets", required: false,
      choices: [{ name: "Open bets", value: "open" }, { name: "Settled bets", value: "settled" }] },
    { type: INTEGER, name: "week", description: "Only this week number (settled default: this week). Playoffs: 19-22", required: false, min_value: 1, max_value: 22 },
    { type: INTEGER, name: "year", description: "Settled bets from this season, e.g. 2028 (alone: the whole season)", required: false, min_value: 2000, max_value: 2100 },
  ] },
  {
    name: "betcap",
    description: "Admins: cap each bet and each user's total per Madden week (0 = no cap); empty = show caps",
    ...SERVER_ONLY,
    options: [
      { type: INTEGER, name: "per_bet", description: "Most one bet can be (Tickets, or $ in play money); 0 = no cap", required: false, min_value: 0, max_value: 100000000 },
      { type: INTEGER, name: "per_user", description: "Most one user can bet in one Madden week, all bets together; 0 = no cap", required: false, min_value: 0, max_value: 100000000 },
    ],
  },
  {
    name: "prizerules",
    description: "Admins: Option B weekly balance, prize scale and bet limits; empty = show them",
    ...SERVER_ONLY,
    options: [
      { type: INTEGER, name: "weekly", description: "Chips each member gets per game week (default 10,000)", required: false, min_value: 1000, max_value: 1000000 },
      { type: INTEGER, name: "cap", description: "Most Tickets one person can win per week, in steps of 500 (default 15,000)", required: false, min_value: 500, max_value: 1000000 },
      { type: STRING, name: "scale", description: "How much harder each prize step gets", required: false, choices: [{ name: "Straight line", value: "line" }, { name: "Harder at the top (default)", value: "harder" }, { name: "Much harder at the top", value: "steep" }] },
      { type: INTEGER, name: "top", description: "Profit needed for the biggest prize (default 9,000); 0 = grows with the weekly balance", required: false, min_value: 0, max_value: 10000000 },
      { type: INTEGER, name: "min_bet", description: "Smallest bet in chips (default 100); 0 = none", required: false, min_value: 0, max_value: 1000000 },
      { type: INTEGER, name: "per_prop", description: "Most chips per member on one player prop, all lines (default 1,000); 0 = none", required: false, min_value: 0, max_value: 1000000 },
      { type: INTEGER, name: "per_game", description: "Most chips per member on one game, lines and props (default 2,500); 0 = none", required: false, min_value: 0, max_value: 1000000 },
    ],
  },
  {
    name: "marketmode",
    description: "Admins: A = bet real Tickets, B = weekly 10k balance with Ticket prizes; empty = show",
    ...SERVER_ONLY,
    options: [
      { type: STRING, name: "option", description: "A (bet real Tickets) or B (weekly play balance, profit → Ticket prize)", required: false, choices: [{ name: "A: bet real Tickets", value: "A" }, { name: "B: weekly 10k balance, Ticket prizes", value: "B" }] },
    ],
  },
  {
    name: "economy",
    description: "Admins: the house cut of winnings, lowest price and cash-out fee (in %); empty = show them",
    ...SERVER_ONLY,
    options: [
      { type: INTEGER, name: "cut", description: "% of a winning bet's profit kept by the house (default 5)", required: false, min_value: 0, max_value: 50 },
      { type: INTEGER, name: "floor", description: "Lowest price a bet can buy at, in % (default 3: long shots pay at most 33x)", required: false, min_value: 0, max_value: 20 },
      { type: INTEGER, name: "cashout_fee", description: "% kept when a futures bet is cashed out (default 2)", required: false, min_value: 0, max_value: 50 },
    ],
  },
  { name: "payouts", description: "Admins: post the payouts report now (normally posted after each advance)", ...SERVER_ONLY },
  {
    name: "verifykickoff",
    description: "Admins: set a game's real kickoff (late bets void once final), or remove one before it's final",
    ...SERVER_ONLY,
    options: [
      team(true),
      { type: STRING, name: "time", description: "When it really kicked off, e.g. 9pm, sat 7pm, yesterday 8:30pm, 2h ago (with date: just the time)", required: false },
      { type: STRING, name: "date", description: "Exact date it kicked off, e.g. 12/9, dec 9 or 2026-12-09 (then time is the time of day)", required: false },
      { type: INTEGER, name: "week", description: "Week 1-18 (19 Wild Card … 22 Super Bowl); default: the team's latest finished game", required: false, min_value: 1, max_value: 22 },
      { type: STRING, name: "timezone", description: "Time zone you typed the time in (default Eastern)", required: false, choices: [{ name: "Eastern", value: "ET" }, { name: "Central", value: "CT" }, { name: "Mountain", value: "MT" }, { name: "Pacific", value: "PT" }] },
      { type: BOOLEAN, name: "remove", description: "Remove this game's kickoff (verified or not) before it's final: betting reopens until it's played", required: false },
    ],
  },
  {
    name: "kickoff",
    description: "Set when betting closes on your game this week (its kickoff); leave time empty to see this week's",
    ...SERVER_ONLY,
    options: [
      team(false),
      { type: STRING, name: "time", description: "e.g. 9pm, tomorrow 8:30pm, sat 7pm, in 45m, now (with date: just the time, e.g. 8:30pm)", required: false },
      { type: STRING, name: "date", description: "Exact date, e.g. 12/14, dec 14 or 2026-12-14 (then time is the time of day)", required: false },
      { type: STRING, name: "week", description: "Which game: this week's (default) or next week's", required: false, choices: [{ name: "This week", value: "this" }, { name: "Next week", value: "next" }] },
      { type: STRING, name: "timezone", description: "Time zone you typed the time in (default Eastern)", required: false, choices: [{ name: "Eastern", value: "ET" }, { name: "Central", value: "CT" }, { name: "Mountain", value: "MT" }, { name: "Pacific", value: "PT" }] },
      { type: BOOLEAN, name: "remove", description: "Remove this game's kickoff (postponed): betting stays open until a new one is set", required: false },
    ],
  },
];
