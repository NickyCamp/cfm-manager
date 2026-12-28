// /cpugame user [game] [action:Remove] (Nick): a user with a force plays the opponent's team (on auto) as a CPU game.
// An admin runs it in that game's channel: it marks who is playing, posts the rules for playing the CPU there (the same
// picture as /rules), and the game is checked against them when it syncs (cpuChecks.ts). It changes nothing about who got
// credit for playing or a miss (/set and the activity tracker). Marking again changes who's checked, final game or not;
// what was already posted stays posted.
import { weekTitle } from "@/lib/league/derive";
import { cpuEntry, putCpuEntry, removeCpuMark, type CpuGame } from "@/lib/league/cpuGames";
import { cardsOrPlain, type RulesCard } from "@/lib/league/rulesCards";
import { leagueRulesText } from "@/lib/league/rulesLoad";
import type { LeagueData, Team } from "@/lib/league/types";
import { updateLeagueSettings } from "@/lib/leagueSettings";
import { teamsOfUser } from "@/lib/marketStore";
import { userForDiscord } from "@/lib/tickets";
import type { Message } from "./api";
import type { AuditChannelsState } from "./auditChannels";
import { cpuGameChecks, reached, recordCpuPosts } from "./cpuChecks";
import { candidates } from "./forceResult";
import { readGameChannels } from "./gameChannels";
import { leagueBySlugStrict, type LinkedLeague } from "./links";
import { rulesCmd, type RulesEnv } from "./rulesCommand";
import { dcWithFiles } from "./rest";

/** The /rules section about playing the CPU: by its title, else the card that has the stat limits. */
export const cpuCard = (cards: RulesCard[]): RulesCard | undefined => cards.find((c) => /\bcpu\b/i.test(c.title)) ?? cards.find((c) => c.caps);

/** The post in the game channel: who is playing, then that section as /rules draws it. */
export async function cpuRulesPost(lg: LinkedLeague, user: string, team: Team, env: { base: string; draw?: RulesEnv["draw"] }) {
  let rules: Message | null = null;
  try {
    const text = await leagueRulesText(lg, { seesStore: false });
    const card = cpuCard(cardsOrPlain(text.sections, text.rules));
    if (card) rules = await rulesCmd(lg, card.title, { base: env.base, draw: env.draw, load: async () => text });
  } catch (e) {
    console.error("/cpugame rules", lg.slug, (e as Error).message);
  }
  const line = `🎮 <@${user}> is playing the CPU as **${team.city} ${team.name}** (${team.abbr}) in this game. The rules for playing the CPU apply to their team, and it's checked when the game syncs.`;
  const body = (m: Message | null): Message => ({
    content: m?.embeds?.length ? line : `${line}\nThe league's rules: ${env.base}/l/${lg.slug}/rules`,
    ...(m?.embeds?.length ? { embeds: m.embeds } : {}),
    allowed_mentions: { parse: [] },
  });
  const fallback = rules?.fileFallback;
  return { message: body(rules), files: rules?.files, fallback: fallback ? () => body(fallback()) : null };
}

const NOTHING = "Nothing was changed.";

export async function cpuGameCmd(lg: LinkedLeague, d: LeagueData, a: { user: unknown; game: unknown; action?: unknown; channelId?: string; by: string }, env: { base: string; draw?: RulesEnv["draw"] }): Promise<string> {
  const list = candidates(lg, d);
  const asked = String(a.game ?? "");
  const pick = asked ? list.find((x) => String(x.g.id) === asked) : list.find((x) => a.channelId && x.channelId === a.channelId);
  if (!pick) return `Run this in a game's channel, or pick the game in the \`game\` box (it lists the games in your game channel categories). ${NOTHING}`;
  const g = pick.g;
  const away = d.teams.find((t) => t.id === g.away)!, home = d.teams.find((t) => t.id === g.home)!;
  const match = `${d.season.year} ${weekTitle(d, g.stage, g.week)}: ${away.abbr} @ ${home.abbr}`;
  const year = d.season.year;

  if (a.action === "remove") {
    let had = false;
    const r = await updateLeagueSettings(lg.id, (s) => { had = removeCpuMark(s, year, g.id); return had ? s : null; });
    if (!r.ok) { console.error("/cpugame remove not saved", lg.slug, r.error); return `Couldn't save that. ${NOTHING} Try again.`; }
    return had ? `Removed the /cpugame mark from ${match}: it's no longer checked as a vs-CPU game. Anything already posted stays posted.`
      : `${match} has no /cpugame mark. ${NOTHING}`;
  }
  if (g.stage !== 1) return `Only regular season and playoff games are audited, not ${match}. ${NOTHING}`;

  const user = String(a.user ?? "");
  if (!/^\w+$/.test(user)) return `Pick the user who's playing the CPU in the \`user\` box (or \`action:Remove\` to take the mark off). ${NOTHING}`;
  let site: string | null, abbrs: string[];
  try {
    site = await userForDiscord(user);
    abbrs = site ? (await teamsOfUser(lg.id, site)).map((x) => x.toLowerCase()) : [];
  } catch (e) {
    console.error("/cpugame team lookup", lg.slug, (e as Error).message);
    return `Couldn't check which team they run. ${NOTHING} Try again in a minute.`;
  }
  if (!site) return `<@${user}> hasn't linked their Discord with \`/connect\`, so I can't tell which team they run. ${NOTHING}`;
  const theirs = [away, home].filter((t) => abbrs.includes(t.abbr.toLowerCase()));
  if (theirs.length !== 1) return `<@${user}> ${theirs.length ? "is linked to both teams" : "doesn't run either team"} in ${match}. ${NOTHING}`;
  const team = theirs[0];

  let mark: CpuGame | undefined;
  const saved = await updateLeagueSettings(lg.id, (s) => {
    const cur = cpuEntry(s, year, g.id);
    const same = cur?.team === team.id && cur.user === user;
    // what was posted is kept whoever it was about (its keys name a team); the channel is told again about a new user
    const note = same ? cur.posted?.note : undefined;
    mark = {
      team: team.id, user, by: a.by, at: same && !cur.removed ? cur.at : new Date().toISOString(),
      ...(same && cur.card ? { card: true } : {}),
      posted: { channel: cur?.posted?.channel ?? [], audit: cur?.posted?.audit ?? [], ...(note ? { note } : {}) },
    };
    return putCpuEntry(s, year, g.id, mark);
  });
  if (!saved.ok) { console.error("/cpugame not saved", lg.slug, saved.error); return `Couldn't save that. ${NOTHING} Try again.`; }

  const out = [`<@${user}> is marked as playing the CPU as **${team.abbr}** in ${match}.`];
  const ch = pick.channelId;
  if (!ch) out.push("This game has no open channel, so the rules weren't posted, and results post in #game-audits only.");
  else if (mark!.card) out.push(`The rules are already posted in <#${ch}>.`);
  else {
    const post = await cpuRulesPost(lg, user, team, env);
    const r = await dcWithFiles("POST", `/channels/${ch}/messages`, post.message, post.files, post.fallback);
    // what actually went out: the links version when the upload was refused
    const sent = r.linked && post.fallback ? post.fallback() : post.message;
    if (!r.ok) out.push(`I couldn't post in <#${ch}> (Discord ${r.status}). The mark is saved; run \`/cpugame\` again to post the rules.`);
    else if (!sent.embeds?.length) out.push(`Only the link to the league's rules went out in <#${ch}>, not the rules themselves; run \`/cpugame\` again to retry.`);
    else {
      await recordCpuPosts(lg.id, year, g.id, { team: team.id, user }, { card: true });
      out.push(`Posted the rules for playing the CPU in <#${ch}>.`);
    }
  }
  // a read that fails says nothing about the Audits channel
  let fresh: LinkedLeague | null = null;
  try { fresh = await leagueBySlugStrict(lg.slug); }
  catch (e) { console.error("/cpugame: couldn't read the league again", lg.slug, (e as Error).message); }
  if (fresh && !(fresh.settings?.auditChannels as AuditChannelsState | undefined)?.channels?.games) out.push("There's no #game-audits channel yet: run `/auditchannels` so violations post there too.");
  if (!g.final || !reached(d, g)) out.push("Their side is checked when the game syncs.");
  else {
    const r = await cpuGameChecks(lg.slug, d, readGameChannels((fresh ?? lg).settings?.gameChannels), { only: g.id });
    out.push(`It's already final. ${r.said}`);
    if (!r.ok) out.push("Anything not posted goes out at the next sync, or run `/cpugame` again.");
  }
  return out.join(" ");
}
