// /help [topic] [command] (Nick, 2026-11-18: "helps users with set up or anything they may not understand").
//  - /help                 every command, grouped, one line each
//  - /help topic:<pick>    a walkthrough (getting started, server setup, markets, trades…)
//  - /help command:<name>  one command: what it does, where it works, who can run it, its options
// The command list and option text come straight from COMMANDS (commands.ts), so a new command shows up
// here without touching this file; it lands under "Other" until it's added to a group below.
// Answers are private and static, so the route replies at once (no "thinking…").
import { BRAND, EPHEMERAL, type Embed, type Message } from "./api";
import { COMMANDS } from "./commands";
import { HELP_TOPICS } from "./helpTopics";
import { BOT_INVITE_URL } from "./invite";
import { VOTES_NEEDED } from "./tradeChannels";

const APP_URL = (process.env.APP_URL || "https://cfm-manager-delta.vercel.app").replace(/\/$/, "");
const USER_INSTALL_URL = "https://discord.com/oauth2/authorize?client_id=1570587209743073343&integration_type=1&scope=applications.commands";

type Opt = { type: number; name: string; description: string; required?: boolean; options?: Opt[] };
type Cmd = { name: string; description: string; options?: Opt[]; default_member_permissions?: string; contexts?: number[] };
const ALL = COMMANDS as Cmd[];
/** /web: the main site's link, posted for everyone in the chat, with a button to open it. */
export function webReply() {
  return {
    content: APP_URL,
    components: [{ type: 1, components: [{ type: 2, style: 5, label: "Open CFM Manager", url: APP_URL }] }],
    allowed_mentions: { parse: [] as string[] },
  };
}

const byName = (n: string) => ALL.find((c) => c.name === n.replace(/^\//, "").trim().toLowerCase());

// The overview's groups, in order. Commands missing from every group go under "Other".
const GROUPS: [string, string[]][] = [
  ["🚀 Start here", ["help", "web", "myleague", "connect", "league"]],
  ["🏈 Players and teams", ["player", "playabilityrec", "compare", "gamelog", "yearlog", "contract", "amnesty", "team", "players", "rookie", "expiring"]],
  ["💰 Cap", ["cap"]],
  ["📊 Games and stats", ["freemiss", "tws", "scores", "schedule", "streamlink", "live", "redzone", "standings", "playoffs", "draftorder", "power", "rivalry", "stats", "funfact", "sync"]],
  ["🔁 Trades", ["trade", "tradeblock", "picks"]],
  ["🎟️ Markets", ["kickoff", "balance", "bets", "stakes", "leaderboard"]],
  ["🛒 Store and redemptions", ["store", "redeem"]],
  ["🔎 Rules and audits", ["rules", "audit"]],
  ["🃏 Packs", ["pack", "packs"]],
  ["🛠️ Server setup (Manage Server)", ["link", "unlink", "notify"]],
  ["🛡️ League admins", ["gamechannels", "set", "cpugame", "activitychannels", "draftchannels", "draft", "draftsync", "frenzychannels", "frenzysync", "marketchannels", "marketupdate", "tradechannels", "transactionchannels", "auditchannels", "storetracker", "packchannels", "marketmode", "prizerules", "betcap", "economy", "payouts", "verifykickoff", "voidbets", "repostvoids", "suspendbet", "floater", "redemptionchannels", "redemptionupdate", "redeemalert", "wheelassign", "wheeldouble", "wheelbust"]],
  ["🎬 Bot owner", ["alertvideo", "removealertvideo"]],
];

/** Who can run a command, from how it's registered and its description's "Admins:" / "Bot owner only:" prefix. */
function whoCanRun(c: Cmd): string {
  if (/^bot owner only/i.test(c.description)) return "Only the bot's owner (and only people with Manage Server can see it)";
  if (/^admins:/i.test(c.description)) return "League admins: anyone with the server's role named **admin**";
  if (c.default_member_permissions) return "People with **Manage Server** in this Discord";
  return "Anyone";
}
function whereItWorks(c: Cmd): string {
  return c.contexts && !c.contexts.includes(1)
    ? "Only in a Discord server the bot was added to (and linked with /link)"
    : "Anywhere: league servers, other servers, DMs and group DMs (with the bot added to your account)";
}
const cleanDesc = (d: string) => { const t = d.replace(/^(admins|bot owner only):\s*/i, ""); return t.charAt(0).toUpperCase() + t.slice(1); };
const optLine = (o: Opt) => `• \`${o.name}\`${o.required ? " (required)" : ""}: ${o.description}`;

// Extra tips for commands where the one-line description isn't enough.
export const TIPS: Record<string, string> = {
  streamlink: "`/streamlink link:twitch.tv/yourname` links your stream to your Discord (Kick and YouTube @handle links work too); `link:remove` clears it. If your Discord is linked with /connect, it also shows on your team's row on the site's Live tab. Admins can add `team:` to set a team's.",
  live: "Posts your stream link in the channel, saying whether you're live. Link it first with /streamlink.",
  redzone: "Lists everyone in the league streaming right now with links. The site's Live tab has them all embedded.",
  help: "`/help topic:Getting started` is the place to begin. `/help command:cap` explains one command.",
  myleague: "Use the part after /l/ in your league's web address, e.g. `/myleague league:ncl`. Run it with no league to see or clear yours. A linked server always uses its own league instead.",
  connect: "Open the link while signed in to the site. Linking lets you use /league, bet in the Markets, and manage your own team's trade block and nicknames.",
  league: "Example: `/league league:ncl player:Patrick Mahomes`. Pick the league first, then fill **one** box (player, tws, stats, team, cap, contract or more). The week, year, group, rating and order boxes add to it.",
  players: "Leave team empty for the league-wide top 25 (e.g. `/players group:WR rating:Speed`). Leave group empty for every position. Pick a rating (Overall, Height, Weight, Age, Speed, Throw Power…) and/or an order to sort best to worst or worst to best (Height: tallest or shortest first; Weight: heaviest or lightest first; Age: oldest or youngest first); A team with no group shows its roster rank and every group's rank; a team plus a group shows all 32 teams ranked in that group (starters, plus backups at a quarter weight). Add `dev` for only Normal, Star, Superstar or X-Factor players (e.g. `/players dev:X-Factor`).",
  expiring: "Leave team empty for a picture of the league's top 25 players set to expire, by overall, each with his projected ask. Add `team:` for one team's top 10 with contract details.",
  rookie: "Leave everything empty for the league's top 10 rookies. Add `group` for one position group (e.g. `/rookie group:WR`), `team` for that team's whole class, and `year` for a past draft class. They all combine.",
  player: "Start typing and pick the name from the list. The reply is the player's card, front and back.",
  playabilityrec: "Fill in `player:` for his chart: each unlocked slot with what he has, what to equip and keep, swap, upgrade, fill or fix, then what works together, what to watch, small boosts and his upgrade path. Fill in `team:` for its whole lineup: each player's abilities, which are new or moved, how abilities on different players help each other, and gaps. `show:` narrows it to Offense, Defense or one position group. A long whole team comes as an Offense and a Defense picture. If you fill in both, the player wins. The pairing bonuses between players are our estimates. Picks match the site's Team Abilities tab. Normal and Star players have no slots. `scheme:` biases toward Pass, Run, Zone, Man or Blitz.",
  cap: "`/cap team:BUF year:2028` focuses that season. `/cap year:2028` with no team lists every team's projected space. `/cap player:` posts a picture of one player instead: his contract by year, what cutting or trading him costs, his share of the team's cap and, with 1-2 years left, his next deal. In `/league`, fill the `cap` box (or pick League cap space under `more`) and the `player` box.",
  schedule: "Leave it empty for this week's games (scores once they're final, kickoffs if set). Pick a team for its whole season, byes and playoffs included; ▶ marks this week.",
  tws: "Leave week empty for this week's matchup. Playoffs: week 19 Wild Card, 20 Divisional, 21 Conference, 22 Super Bowl.",
  stats: "Start typing the category and pick one (passing yards, sacks, punts, net punting average…). Add `by:Teams` to rank every team by its season total (e.g. `/stats category:Sacks by:Teams`); with a team picked too, that team is highlighted. Or set `by:` to a position group for the top 10 among players now at that position (e.g. `/stats category:Sacks by:DL`); add a team for just that team's. Regular season only. For players, rate stats (completion %, passer rating, YPC, FG %, punt average, net punting average) need a minimum number of attempts to qualify.",
  draftorder: "A picture of round 1 of the next draft, ordered from the standings (worst record first, then the NFL's tiebreakers). A pick that changed hands shows the team that holds it now and, in parentheses, whose pick it was: `DAL (via NYG)`. Traded picks come from trades logged on the site (approved proposals, picks a commissioner added to a trade, imported trades); EA's export doesn't list picks, so a trade made only in Madden won't show.",
  rivalry: "Pick a user (the gamertags Madden shows; you can also type a team or a name). Alone: his record against every other user over the whole cycle (every season this league has kept). Add `vs` for just those two users, with a chart: every game's margin, head-to-head stats (points, yards, turnovers, 3rd down, red zone…), record by season and the latest games. Users, not teams: each game counts for whoever ran each side then. Simmed games (EA sims, /set forces, disconnects) aren't in the record; they're noted as *sim wins/losses. Games against CPU teams don't count. Each league is separate, even with the same people in it.",
  power: "Leave team empty for all 32 teams as a chart (rank, movement since last week, power score, rank by week). Pick a team for its breakdown: this season's numbers, every earlier league season and how much each still counts. Each season is rated on who you beat: wins and losses only, weighed by how good each opponent is (no stats; games against CPU teams and simmed games don't count). Seasons are 80% (this season half, earlier seasons split the other half evenly) and roster overall 20%. History follows the user: a new user doesn't inherit the team's old seasons. Simmed games (EA sims and /set forces) don't count. Full list on the site's Power Rankings tab.",
  sync: "Pulls from EA now instead of waiting for the schedule. Once every 15 minutes per league; usually takes 2–4 minutes.",
  trade: "Opens a private builder: pick the teams, add players and picks, check the score, then submit it to #trade-proposals for the admins to vote on.",
  picks: "Madden doesn't export pick trades, so the site tracks them: picks in approved trades move once the trade shows up in a sync (picks-only trades when approved). The site's Draft page shows each team's picks; a commissioner fixes anything else under Admin, Draft.",
  tradeblock: "Anyone can look things up. To list one of your own players: `action:Add a player player:<name> note:<what you want>`.",
  kickoff: "Set it when you've scheduled your game in chat, e.g. `/kickoff time:sat 7pm`. Betting on the game closes then. If it's postponed, `/kickoff team:Bears remove:true` takes the kickoff off so betting stays open.",
  link: "Use the part after /l/ in your league's web address, e.g. `/link league:ncl`. One league per server, and the league must be public.",
  notify: "Pick a channel to get a post each time the league advances. Run it with no channel to turn it off.",
  rules: "Leave `section` empty for the list of sections, or start typing to pick one. They're the same rules as the site's Rules page.",
  audit: "Pick abilities, games or players; add a team to check just that team. Results post in the Audits category for everyone.",
  gamechannels: "Each week you pick gets its own category; other weeks stay. Leave year and week empty for this week. Run it again for a week to refresh it. `action:Remove` with a week deletes just that week's category. After a sync, each finished game gets its box score posted in its channel, and the channel closes 12 hours later (the category goes once every game in it is closed). When the league advances, the earlier weeks' categories are deleted at the next sync, channels and all.",
  cpugame: "For a force where the opponent's team is set to auto and played as a CPU game. Run it in the game's channel (or pick `game`) and choose the `user` who's playing; they need /connect and must run one of the two teams. It posts the league's rules for playing the CPU there. When the game syncs as played, only that user's side is checked (CPU stat limits, catches and play calling), playoffs and forced games included, and violations post in the game channel and #game-audits. It doesn't change who got credit for playing or a miss (`/set` does that). Run it again to change who's marked (a final game is checked again); `action:Remove` or `/set remove` takes the mark off. Posts already made stay.",
  set: "`/set force` picks a game channel (any week), then Force Win, Force Loss or Force Sim (win and loss also need the team). For activity, a Force Win counts as a game played for the winner's user and a miss for the other; pick `activity` to choose differently. Force Sim credits nobody unless `activity` is picked. `/set sim` marks a game that won't be played: both users get a miss, its bets come back and /audit skips it for per-game rules. `/set disconnect` marks a game that disconnected and won't be replayed: both users get a game played, its bets are voided, and `winner` adds -disconnect-win-<team> to the channel name. `/set played` is for a game both users played that EA didn't report before the advance: both get a game played and bets stand. `/set remove` takes any of these marks back off. In the playoffs, what counts for activity follows the league's Activity playoffs choice (Admin → Activity on the site).",
  draftchannels: "Makes (or finds) a **Draft** category with #draft, #draftskips and #draftrecap: everyone can read them, only the bot posts. #draft has the draft's date and the Attending / Missing buttons (they appear once a date is set), #draftskips has every pick of all 7 rounds in order with skips, and #draftrecap gets each user team's draft class when an admin runs /draftsync after the draft. Set the date with /draft set or in Admin → Draft, where you can also set the time per pick, the reminders and who gets tagged, and check and save the pick order. `action:Remove` deletes the channels and keeps the settings.",
  draftsync: "Run it once the draft has finished in Madden (EA doesn't export players while it runs). It does the same full pull as /sync, without the 15-minute wait, then posts each user team's class in #draftrecap and says what it found. Nothing else posts them: other syncs only hold the class until you run this. It works from the end of the playoffs until the class is posted, and needs /draftchannels (or /draft set) to have been run before the draft.",
  frenzychannels: "Any time of year: makes a **Free Agency Frenzy** category with #free-agents and #fa-signings, which only the bot posts in, each with a note. Nothing is pulled from EA and they stay empty until an admin runs /frenzysync as free agency starts, which fills these channels. If the channels already exist, empty or last year's, it changes nothing. `action:Remove` deletes them.",
  frenzysync: "Run it as free agency starts, after the re-signs. It does the same full pull as /sync, without the 15-minute wait, then fills the channels /frenzychannels set up, or makes a **Free Agency Frenzy** category that only the bot posts in: #free-agents (the top 50 free agents, one card each with Madden's ask, kept in order as they sign) and #fa-signings (each signing from then on, with the team and the contract). Both update after every sync and stop when the draft class is in. Running it again wipes both channels and starts over. `action:Remove` deletes them.",
  draft: "`/draft set date:1/16 time:8pm` (US Eastern) sets or moves the draft. The first time, members are tagged in #draft and the date goes on the server's events; moving it edits the post and the event and tags them again, and answers are kept. The bot needs the **Create Events** permission for the event.",
  activitychannels: "Makes the bot-only #activity-tracker-week, counting from the current week. Played games post after every sync; after each advance a wrap-up lists /set forces (the `activity` team gets a game played) and every other game, which counts as played for both users unless an admin sets Force Sim on it (a miss for both). Playoff weeks follow the Activity playoffs choice (Admin → Activity). Season totals stay at the top. A league with Tickets can also switch on #activity-payouts (Admin → Activity on the site, off by default): each user's payout for the season, projected until the playoffs are over, then admins can pay everyone with its **Pay all unpaid** button. Only users who still run a team in the league are paid; on the site an admin can mark what gamertag a renamed user now plays as, or that someone has left. Weekly bonuses (clean week, Canadian clean week, extreme early advance) are on the same tab, which can also switch on a congratulations post in the news channel with a **Pay bonus** button for admins.",
  store: "`/store inventory`: your Tickets, items held and limits used. `/store buy item:<start typing>`: shows the price and your Tickets, then Confirm or Cancel. `/store refund item:<start typing>`: give back an unused item bought in the new store (site, calculator or /store buy) for what it cost, after you confirm; items from UnbelievaBoat's own store need an admin. `/store use item player`: use something you hold on a player of your own team (Steroid also needs `choice`, Rookie Name, Throwing Motion and Long Snapper need a `note`); you confirm first and an admin applies it in Madden. OTAs need `ratings` (like `AWR+4 MCV+3`; the + is optional) and can be shared with a second player of your team (`player2`, `ratings2`); you see each rating before and after on the confirmation. The Store page and the archetype calculator do the same with pickers. Link your Discord with /connect first. Every purchase and use made this way or on the site is posted in #store-purchases. Same limits as the site.",
  freemiss: "Shows the free misses you're holding (wheel spins, holiday events). Left alone, one is used by itself on your next miss (a playoff miss too, where the league counts those). You can instead use one on an old missed game from any season of this cycle: pick the season, then confirm. It adds back that season's pay for the miss (the league's amount per miss; an admin pays it if the season was already paid) and counts for your No Miss streak (which can raise a streak bonus) and the activity charts. Only an admin can undo it, and not once a payment has included what it added. Link your Discord with /connect first. Replies are private.",
  redeem: "Special redemptions, the same as the site's Redeem page, in any league (no store needed). `/redeem pick event`: the event's options as buttons; choose one, then Confirm. The pick is final. `/redeem use item player`: use something from your pick on a player of your own team. OTAs need `ratings` (like `AWR+4 MCV+3`) and can be shared with a second player (`player2`, `ratings2`); an OTA-XL can be used as an OL-OTA-XL (`as`); the Steroid needs `choice`; Mini Steroid / Special Bulk need how many (`mini`, `bulk`); custom items need a `note`. You see exactly what will be queued before you confirm, and an admin applies it in Madden. `/redeem mine`: what you picked, used and left, the deadline and what's waiting. Link your Discord with /connect first. Replies are private.",
  storetracker: "Makes (or finds) a **Store** category, moves UnbelievaBoat's #store-audit-log (or the `channel` you pick) and #store-tracker into it, makes #store-purchases there (the bot posts every purchase and use made on the site or with /store), and makes #store-guide at the top (prices, limits, OTA rules and caps, allowed ratings; the bot keeps it up to date; a channel named #store is left alone). #buy-items and #self-checkout stay. Needs Manage Channels, else nothing changes. Everyone can read these channels, only the bot posts. It charts each member's store purchases (the \"buy item\" lines) per item per season: finished seasons once, the current one edited every 15 minutes. Red cells are over a limit (Steroid and Bulking 1 per season, SS/XF up to the season number, Amnesty 1 per cycle).",
  redemptionchannels: "Makes (or finds) a **Redemption** category with #redemption-info, #redemption-log, #redemption-tracker and #redemption-completed: everyone can read them, only the bot posts. Make **#admin-redemptions** yourself first (the bot must see and post in it): it is used as the admins' queue, with Applied and Cancel buttons, and its permissions are never changed. Also makes (or finds) #spins, where everyone who sees the category can talk; the bot posts nothing there. Nothing about any event is posted; /redemptionupdate does that.",
  redemptionupdate: "Empty: refreshes the info and tracker posts of every live redemption event. `event:` a draft publishes it first (members see it on the site), then posts it. `redraw: True` also edits the admins' and completed posts of uses already made, so they show the exact edits. Events are made on the site: Admin, Redemptions tab.",
  redeemalert: "Pick a published redemption event. Posts up to two messages in #redemption-log: one lists everyone who still has unused items from it, with what's left and the use-by, tagging their team role (the member when they can't be placed on a team or the team has no role); one tags every team that hasn't redeemed, with the time picking closes: the team role, else its manager (a team with no role and no linked Discord is only named). A team that isn't matched to a site account counts as redeemed when a pick holder has its role; else it is tagged with \"ignore this if you've already redeemed\", or listed as one that can't be checked. Nobody has to redeem on a wheel, so a wheel only gets the first. It only posts, so running it again tags people again. The reply, private to you, says what went out.",
  wheelassign: "The wheel is spun outside the bot. After a member rolls, give them the reward it landed on: `user`, then `reward` (listed with its roll numbers) or `roll` (the number itself). `wheel` can be left out when only one is posted. One reward per member on each wheel; to change it, cancel it on the site's Wheels page first. The items go to their inventory (no limits; no rating caps unless the wheel follows the store's OTA caps) and they use them with `/redeem use` or on the site. #redemption-log and the wheel's tracker post say who got what. Wheels are made and posted on the site: Admin, Redemptions tab, Wheels.",
  wheeldouble: "For a won coin flip: every item of the member's wheel reward is doubled. Only before the wheel's use-by week has passed, only while the member has never used anything from that wheel (a cancelled use counts), and once: after a double or a bust it's final.",
  wheelbust: "For a lost coin flip: the member's wheel reward is wiped. Only before the wheel's use-by week has passed, only while the member has never used anything from that wheel (a cancelled use counts), and once: after a double or a bust it's final.",
  marketchannels: "Deletes and rebuilds the whole Markets category. Use /marketupdate to just refresh it.",
  bets: "Alone: your open bets, privately, with Cancel / Cash out buttons. week: narrows them to that week's games. show:Settled lists your settled bets (✅ won, ❌ lost, ↩️ void) with your record, net and any prize: this week by default, week: for another week this season, year: for a whole season (a year on its own switches to settled), or both for one week of that season.",
  stakes: "Run it inside a game's channel (a /gamechannels channel or its Markets channel) for that game's bets: where the money is on the game line, every game-line and prop bet with its stake, price and result, and who won or lost the most once it settles. Or pick a `team` (this week's game) and a `week` to look up any earlier game this season. Voided bets show as ↩️; cancelled ones aren't listed. Everyone in the channel sees the reply.",
  leaderboard: "Sort by the week's winnings (the latest week with results, or pick one with week), the season's, or all years. board:Loser board shows who's furthest down and the 10 worst single bets. Net = what came back minus what was bet; a bet counts once it settles (cancelled and voided bets don't count). Option B leagues also show the Ticket prizes won.",
  suspendbet: "Pick a player (and a week; default this week). Every player-prop bet on him that week is voided: open bets get their stake back, settled ones are reversed. He's pulled from that week's props (the next man up gets them) and nobody can bet his lines. If he'd have started, the odds adjust for new bets: his team's game line drops by how much worse his backup is (QB counts most), the backup is priced as the starter, and teammates' and opponents' props shift (a backup QB means fewer passing yards and more INTs). Bets already placed keep their price. lift:True takes it back; voided bets stay void. His award and leader futures aren't touched.",
  voidbets: "Run it inside the game's channel (a /gamechannels channel or its Markets channel). Every bet on that game, its game line and all its player props, is voided: open bets get their stake back, and bets that already settled are reversed (a win's payout is taken back, everyone gets their stake). Betting on the game closes. The bets stay in the public log, marked void.",
  betcap: "Run it with no numbers to see the current caps. 0 means no cap.",
  economy: "Run it with no numbers to see the current settings. Whole percents, e.g. `cut:5`.",
};
const TOPIC_OF: Record<string, string> = {
  link: "setup", unlink: "setup", notify: "setup", gamechannels: "setup", set: "setup", cpugame: "audits", activitychannels: "setup", draftchannels: "setup", draft: "setup", draftsync: "setup", frenzychannels: "setup", frenzysync: "setup", marketchannels: "markets", marketupdate: "markets",
  tradechannels: "trades", transactionchannels: "setup", auditchannels: "audits", storetracker: "setup", redemptionchannels: "setup", redemptionupdate: "setup", redeemalert: "setup", wheelassign: "setup", wheeldouble: "setup", wheelbust: "setup", packchannels: "packs", betcap: "markets",
  economy: "markets", payouts: "markets", verifykickoff: "markets", voidbets: "markets", repostvoids: "markets", suspendbet: "markets", kickoff: "markets", balance: "markets", bets: "markets", stakes: "markets", leaderboard: "markets",
  trade: "trades", tradeblock: "trades", picks: "trades", audit: "audits", rules: "audits", pack: "packs", packs: "packs", myleague: "start", connect: "start",
  league: "lookups", schedule: "lookups", player: "lookups", playabilityrec: "lookups", cap: "lookups", tws: "lookups", stats: "lookups",
};
const topicLabel = (k: string) => HELP_TOPICS.find(([v]) => v === k)?.[1] ?? k;

function overview(): Embed {
  const seen = new Set<string>();
  const fields = GROUPS.map(([name, names]) => {
    const cmds = names.map(byName).filter((c): c is Cmd => Boolean(c));
    cmds.forEach((c) => seen.add(c.name));
    return { name, value: cmds.map((c) => `\`/${c.name}\` ${cleanDesc(c.description)}`).join("\n").slice(0, 1024) };
  }).filter((f) => f.value);
  const other = ALL.filter((c) => !seen.has(c.name));
  if (other.length) fields.push({ name: "➕ Other", value: other.map((c) => `\`/${c.name}\` ${cleanDesc(c.description)}`).join("\n").slice(0, 1024) });
  // Discord caps a whole embed at 6,000 characters; trim the longest groups' lines to names only if needed.
  let total = fields.reduce((n, f) => n + f.name.length + f.value.length, 0);
  for (const f of [...fields].sort((a, b) => b.value.length - a.value.length)) {
    if (total <= 5200) break;
    const short = f.value.split("\n").map((l) => l.split(" ")[0]).join(" ");
    total -= f.value.length - short.length;
    f.value = short;
  }
  return {
    title: "CFM Manager bot: commands",
    url: APP_URL,
    color: BRAND,
    description: "New here? Try `/help topic:Getting started`.\nStuck on one command? `/help command:<name>` explains it.",
    fields,
    footer: { text: "Only you can see this. Names autocomplete: start typing and pick from the list." },
  };
}

function commandHelp(name: string): Embed | null {
  const c = byName(name);
  if (!c) return null;
  const opts = c.options || [];
  const subs = opts.filter((o) => o.type === 1);
  const fields: { name: string; value: string; inline?: boolean }[] = [
    { name: "Who can run it", value: whoCanRun(c) },
    { name: "Where it works", value: whereItWorks(c) },
  ];
  if (subs.length) {
    fields.push({ name: "Pick one", value: subs.map((s) => `• \`/${c.name} ${s.name}\`: ${s.description}${s.options?.length ? ` (options: ${s.options.map((o) => o.name).join(", ")})` : ""}`).join("\n").slice(0, 1024) });
  } else if (opts.length) {
    fields.push({ name: "Options", value: opts.map(optLine).join("\n").slice(0, 1024) });
  } else {
    fields.push({ name: "Options", value: "None, just run it." });
  }
  if (TIPS[c.name]) fields.push({ name: "Tip", value: TIPS[c.name].slice(0, 1024) });
  if (TOPIC_OF[c.name]) fields.push({ name: "More", value: `\`/help topic:${topicLabel(TOPIC_OF[c.name])}\`` });
  return { title: `/${c.name}`, color: BRAND, description: cleanDesc(c.description), fields, footer: { text: "Only you can see this." } };
}

function topicHelp(key: string): Embed | null {
  const T: Record<string, string> = {
    start: [
      `**1. Get your league on the site.** Someone in the league signs in at ${APP_URL}, connects their EA account and picks the league. It gets a page at \`${APP_URL.replace(/^https?:\/\//, "")}/l/<name>\`; the part after /l/ is the league's **web address**, used below.`,
      "**2. Point the bot at your league.**",
      "• In your league's Discord: someone with Manage Server runs `/link league:<web address>`. Everyone's commands there then use that league.",
      `• Anywhere else (DMs, group chats, other servers): [add the bot to your own account](${USER_INSTALL_URL}), then run \`/myleague league:<web address>\`.`,
      "**3. Link your Discord to your site account** with `/connect`. You need this to bet in the Markets, use `/league` for every league you're in, and manage your own team (trade block, nicknames).",
      "**4. Try it:** `/player`, `/cap team:<your team>`, `/tws team:<your team>`, `/standings`.",
      "Server admins: see `/help topic:Setting up a server (admins)`.",
    ].join("\n"),
    setup: [
      `**1. Add the bot.** Someone with Manage Server opens [this invite](${BOT_INVITE_URL}) and picks the server. Keep its permissions: it needs **Manage Channels** and **Manage Roles** to build the bot-only categories.`,
      "**2. Make an `admin` role.** Create a role named **admin** and give it to your league admins; it needs no Discord permissions. That role is what \"admins\" means for this bot. Until a server has one, its Discord Administrators count instead.",
      "**3. Link the league:** `/link league:<web address>`. One league per server; the league must be public.",
      "**4. Advance alerts:** `/notify channel:#announcements` posts every time the league advances.",
      "**5. Optional categories** (admins). Each builds its own category; run it again to repair, or add `action:Remove` to delete it:",
      "• `/gamechannels`: a category per week with a channel per game, tagging both teams' roles",
      "• `/marketchannels`: the Markets (bet buttons, futures, payouts)",
      "• `/tradechannels`: trade proposals, admin votes, approvals",
      "• `/transactionchannels`: scores, injuries, rating changes, cuts, trades",
      "• `/auditchannels`: rule audit results",
      "• `/packchannels`: card packs only work in there",
      "• `/redemptionchannels`: special redemptions (info, log, tracker, completed)",
      "• `/draftchannels`: the draft (date and attendance, every pick in order, draft class recaps)",
      "• `/draftsync`: after the draft, pull the class from EA now and post the recaps",
      "• `/frenzychannels`: make the Free Agency Frenzy channels ahead of time (empty until `/frenzysync`)",
      "• `/frenzysync`: when free agency starts, fill the Frenzy channels (top free agents and signings)",
      "Every admin command is also on the site's league **Admin** page.",
    ].join("\n"),
    lookups: [
      "**Names autocomplete.** Start typing a player or team and pick from the list; typed names that aren't picked often won't match.",
      "• `/player`: the player's card, front and back (ratings, stats, contract)",
      "• `/playabilityrec`: a chart of a player's recommended ability stack (keep, swap, upgrade, fill or fix for each slot), what works together and what to watch, small rating boosts that would change it, and his XP/Store upgrade path. Pick `team` (and `show` for a side or position group) for a team's whole lineup instead",
      "• `/contract`: what he'll likely ask for on his next deal",
      "• `/amnesty`: his full contract, then the new contract the commissioner sets so cutting him costs exactly 50% of today's penalty: all in one season, or 25% + 25% over two",
      "• `/team`: a team · `/players team group dev rating order`: players by dev trait, sorted by any rating, height, weight or age, best to worst or worst to best. Leave team empty for the whole league (top 25)",
      "• `/cap team year`: cap space now and in future seasons; `/cap year:2028` alone lists every team. `/cap player` is a picture of one player's contract and cap situation",
      "• `/tws team week`: this week's matchup or a past game. Playoff weeks: 19 Wild Card, 20 Divisional, 21 Conference, 22 Super Bowl",
      "• `/stats category team`: top 10 in a stat (`by:Teams` ranks every team)",
      "• `/power team`: power rankings as a chart, this season plus every earlier season (a team shows its breakdown)",
      "• `/rivalry user vs`: a user's record against every other user this cycle, or two users head to head as a chart (sims noted with *, not counted)",
      "• `/scores`, `/schedule`, `/standings`, `/playoffs`, `/rookie`, `/expiring`, `/funfact`",
      "**Another league?** `/league league:<pick> player:<name>` looks things up in any league you're in, from any Discord. Pick the league first, then fill one box.",
      "**Data looks old?** `/sync` pulls from EA now (once every 15 minutes).",
    ].join("\n"),
    markets: [
      "**Prices are chances.** 40% means it happens about 4 times in 10. Prices move with what members bet, so betting early gets a better price.",
      "**To bet:** run `/connect` once, then tap a bet button in the Markets channels (or bet on the site's Markets tab). Each game channel's bets and cancels are posted in its **Bets** thread (the thread link is under the header).",
      "• `/balance`: what you have free to bet. `/bets`: your open bets, with Cancel / Cash out buttons; `/bets show:Settled` your settled bets (this week, or pick `week:` / `year:`)",
      "• `/stakes`: the bets on a game. Run it in the game's channel, or add `team` (and `week`) for an earlier game",
      "• `/leaderboard sort board`: the betting leaderboard as a chart (week's, season's or all-time winnings), or the loser board",
      "• Game and prop bets can be cancelled until kickoff. Season-long bets (Super Bowl, divisions, awards) can be cashed out instead, less a small fee",
      "• Nobody can bet on their own game (either side) or against their own team",
      "**Kickoff:** when you schedule your game, set it with `/kickoff time:sat 7pm`. Betting on it closes then. If a game is postponed, remove the kickoff with `/kickoff team:Bears remove:true` and betting stays open until a new one is set. Admins can fix a wrong one after with `/verifykickoff`; bets placed after the real kickoff are voided. Before the game is final, `/verifykickoff team:Bears remove:true` takes a kickoff off (verified or not).",
      "**Admins:** `/marketchannels` builds the channels, `/marketupdate` refreshes them, `/betcap` and `/economy` set limits and the house rules, `/payouts` posts the payouts report.",
      `Full guide, including UnbelievaBoat Tickets: the **Setup guide** link at the bottom of the site's Markets tab.`,
    ].join("\n"),
    trades: [
      "**Proposing:** agree a trade with the other manager, then run `/trade` (or use the site's Trade Tool). Pick both teams, add players and picks, check the score and cap impact, then submit.",
      `**Voting:** it posts in #trade-proposals, where only admins can vote. ${VOTES_NEEDED} approvals passes it (${VOTES_NEEDED} rejections fails it). Passed trades post in the approvals channel, where anyone can comment.`,
      "**Making it official:** do the trade in Madden. Once a sync picks it up, it posts in the trade transactions channel.",
      "**Draft picks:** `/picks` shows who holds which picks. Picks in approved trades move on their own; anything else a commissioner records on the site under Admin, Draft.",
      "**Trade block:** `/tradeblock` shows who's available, by team and/or position. Managers list their own players with `action:Add a player player:<name> note:<what you want>`.",
      "Admins set up the channels with `/tradechannels`. Add `admin_channel:` (e.g. a private #trade-chat) to also post each proposal there with the same vote buttons; a vote in either spot counts once and updates both.",
    ].join("\n"),
    audits: [
      "**`/audit` checks the league's rules** and posts the results in the Audits category for everyone:",
      "• `/audit abilities`: banned and limited abilities, team ability caps and duplicates",
      "• `/audit games`: catch limits, play calling, stat limits (also against the CPU) and padding rules in played games (sims skipped), plus season catch share and pass/rush TD split (sims count)",
      "• `/audit players`: position changes (allowed moves, timing, moving back), roster size, cap space, and this week's cuts, trades, signings and name changes",
      "Each league sets its own numbers and turns rules on or off; every result lists the rules it checked. 🚫 breaks a rule, ⚠️ will if it holds (or, for a season limit, is within 5 points of it), 🕓 waits for an admin to approve or reject it on the site, 🔎 is one the data can't settle, so an admin checks it.",
      "Add `team:` to check just one team.",
      "**Admins:** `/auditchannels` makes the category. The rules are edited on the site: league **Admin** → Rules. `/rules` shows them.",
      "**Forced game against the CPU:** an admin runs `/cpugame user:<who's playing>` in the game's channel, and that user's side is checked against the CPU rules when it syncs.",
    ].join("\n"),
    packs: [
      "**`/pack`** opens 5 random cards from the league's rostered players. Rarity follows dev trait: X-Factors are the rarest (about 1 card in 100).",
      "Each card scores points (more for rarer and higher-rated players), and the pack gets a luck label from Bricks to Insane.",
      "**`/packs`** shows the craziest packs ever pulled, your own best, and the odds.",
      "If an admin ran `/packchannels`, packs only work in the Packs category.",
    ].join("\n"),
    trouble: [
      "**A command doesn't show up.** New commands can take a few minutes; restarting Discord helps. If others in a server can't see any commands, the bot was probably only added to someone's own account: someone with Manage Server needs to add it to the server (`/help topic:Setting up a server (admins)`).",
      "**\"No league set.\"** In a league server, an admin runs `/link`. Anywhere else, run `/myleague league:<web address>`.",
      "**\"Only people with the admin role…\"** Ask a league admin, or have the server create a role named **admin**.",
      "**Can't link: the league is private.** Only public leagues can be linked to Discord.",
      "**A name isn't found.** Pick it from the autocomplete list instead of typing it all out.",
      "**The data looks out of date.** The league syncs on a schedule after it advances; `/sync` pulls now (once every 15 minutes).",
      "**Can't bet.** Run `/connect` first. Betting closes at kickoff, and you can't bet on your own game.",
      "**\"This interaction failed\" or \"Something went wrong.\"** Try again in a minute; Discord gives the bot only a few seconds.",
      "Still stuck? Ask in your league chat, or tell the league's commissioner.",
    ].join("\n"),
  };
  const body = T[key];
  if (!body) return null;
  return { title: topicLabel(key), url: APP_URL, color: BRAND, description: body.slice(0, 4000), footer: { text: "Only you can see this. /help for every command." } };
}

/** The /help reply: always private. */
export function helpReply(opts: { topic?: string; command?: string }): Message {
  const embeds: Embed[] = [];
  let note = "";
  if (opts.topic) {
    const e = topicHelp(opts.topic);
    if (e) embeds.push(e);
  }
  if (opts.command) {
    const e = commandHelp(opts.command);
    if (e) embeds.push(e);
    else note = `There's no \`/${opts.command.replace(/^\//, "")}\` command. Here's everything the bot can do:`;
  }
  if (!embeds.length) embeds.push(overview());
  return { content: note || undefined, embeds, flags: EPHEMERAL, allowed_mentions: { parse: [] } };
}

/** /help command:<typing…> — every command name, filtered by what's typed. */
export function helpAutocomplete(q: string): { name: string; value: string }[] {
  const n = q.replace(/^\//, "").trim().toLowerCase();
  return ALL
    .filter((c) => !n || c.name.includes(n) || c.description.toLowerCase().includes(n))
    .sort((a, b) => Number(!a.name.startsWith(n)) - Number(!b.name.startsWith(n)) || a.name.localeCompare(b.name))
    .slice(0, 25)
    .map((c) => ({ name: `/${c.name}: ${cleanDesc(c.description)}`.slice(0, 100), value: c.name }));
}
