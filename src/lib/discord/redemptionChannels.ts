// /redemptionchannels: the Redemption category with #redemption-info, #redemption-log, #redemption-tracker and #redemption-completed
// (public, read-only, the bot posts: the Store category's permissions), and the admins' own #admin-redemptions, which is adopted by name
// and never made, moved or re-permissioned; and #spins, members' own channel for their wheel spins (Nick, 2026-12-29): adopted by name or
// made writable, and the bot posts nothing in it. It only sets up channels: events are surprises, so it posts nothing about any of them.
// Running it again finds everything and makes nothing. The ids are kept in leagues.settings.redemption.
import { findQueueChannel, lockTracker, publicReadOnly, realChannelDeps, type Chan, type StoreChannelDeps } from "./storeTracker";
import { discordOf, leagueBySlug, type LinkedLeague } from "./links";
import { LOCK_UNREAD, withLeagueLock } from "./lock";
import { updateLeagueSettings } from "@/lib/leagueSettings";
import type { RedemptionChannels } from "@/lib/redemptions/types";

export const REDEMPTION_CATEGORY_NAME = "Redemption";
export const REDEMPTION_QUEUE_NAMES = ["admin-redemptions"];
export const SPINS_NAME = "spins";
const SPINS_TOPIC = "Comment your named spins here.";
const VIEW = BigInt(1 << 10), TALK = BigInt(1 << 11) | BigInt(1 << 16); // send messages, read history
type Overwrite = { id: string; type: number; allow: string; deny: string };

/** The category's permissions, with everyone who can see it able to read and talk. A role the category hides it from is left as it is. */
export function spinsOverwrites(category: readonly Overwrite[], guildId: string): Overwrite[] {
  const all = category.some((o) => o.id === guildId) ? category : [...category, { id: guildId, type: 0, allow: "0", deny: "0" }];
  return all.map((o) => {
    const everyone = o.id === guildId, allow = BigInt(o.allow || "0"), deny = BigInt(o.deny || "0");
    if (!everyone && !(allow & VIEW)) return { id: o.id, type: o.type, allow: String(allow), deny: String(deny) };
    return { id: o.id, type: o.type, allow: String(everyone ? allow | TALK : allow), deny: String(deny & ~TALK) };
  });
}

type Key = "infoChannelId" | "logChannelId" | "trackerChannelId" | "completedChannelId";
const CHANNELS: { key: Key; name: string; topic: string }[] = [
  { key: "infoChannelId", name: "redemption-info", topic: "What can be redeemed and when. Posted and kept up to date by the bot; everyone can read it." },
  { key: "logChannelId", name: "redemption-log", topic: "Every redemption pick and use. Posted by the bot; everyone can read it." },
  { key: "trackerChannelId", name: "redemption-tracker", topic: "Who has redeemed what, and what each member has left. Kept up to date by the bot; everyone can read it." },
  { key: "completedChannelId", name: "redemption-completed", topic: "Each redeemed item an admin has applied, with the member tagged. Posted by the bot; everyone can read it." },
];

export type SetupDeps = StoreChannelDeps & {
  league(slug: string): Promise<LinkedLeague | null>;
  save(leagueId: string, cfg: RedemptionChannels): Promise<{ ok: boolean; error?: string }>;
  /** Not while the bot is posting in these channels, nor twice at once. */
  serial<T>(leagueId: string, busy: T, work: () => Promise<T>): Promise<T>;
};
const realSetupDeps = (): SetupDeps => ({
  ...realChannelDeps,
  league: leagueBySlug,
  save: (leagueId, cfg) => updateLeagueSettings(leagueId, (s) => { s.redemption = cfg; return s; }),
  serial: (leagueId, busy, work) => withLeagueLock(leagueId, "redemption", busy, work, { unread: LOCK_UNREAD as typeof busy }),
});

const BUSY = "The Redemption channels are busy (another command, or something is being posted). Try again in a minute.";

export async function redemptionChannelsCmd(slug: string, deps: SetupDeps = realSetupDeps()): Promise<string> {
  const lg = await deps.league(slug);
  if (!lg) return "This league isn't linked to a Discord server (/link).";
  const guildId = discordOf(lg)?.guildId;
  if (!guildId) return "This league isn't linked to a Discord server yet (an admin runs /link there).";
  return deps.serial(lg.id, BUSY, async () => {
    const fresh = (await deps.league(slug)) || lg;
    const old = fresh.settings?.redemption as RedemptionChannels | undefined;
    return setUp(fresh.id, guildId, old?.guildId === guildId ? old : null, deps); // ids from another server mean nothing here
  }).catch((e) => { console.error("redemptionchannels command failed", e); return `Setting up the Redemption channels failed: ${(e as Error).message}`; });
}

async function setUp(leagueId: string, guildId: string, here: RedemptionChannels | null, deps: SetupDeps): Promise<string> {
  const list = await deps.dc("GET", `/guilds/${guildId}/channels`);
  if (!list.ok) return `Discord said ${list.status} listing the server's channels.`;
  const chans = (Array.isArray(list.data) ? list.data : []) as unknown as Chan[];
  const text = chans.filter((c) => c.type === 0);
  const done: string[] = [];
  const stop = (what: string, r: { status: number; data: Record<string, unknown> }) =>
    `I couldn't ${what}: ${r.status === 403 ? "the bot needs the Manage Channels permission in this server" : `Discord said ${r.status}${r.data?.message ? ` (${String(r.data.message)})` : ""}`}. Nothing else was changed${done.length ? ` (already done: ${done.join("; ")})` : ""}.`;

  // the category: the saved one whatever it is called now; else by name, any case (the one that already holds our channels wins when there
  // are several). It is only made when a channel has to be.
  const ours = new Set(CHANNELS.map((c) => here?.[c.key]).filter(Boolean));
  const cats = chans.filter((c) => c.type === 4);
  const named = cats.filter((c) => c.name.toLowerCase() === REDEMPTION_CATEGORY_NAME.toLowerCase());
  let categoryId = (cats.find((c) => c.id === here?.categoryId) || named.find((c) => text.some((t) => t.parent_id === c.id && ours.has(t.id))) || named[0])?.id;
  let categoryMade = false;

  // a channel we made (its id is saved) is ours and is locked again; one only found by name in the category may be someone's own: it is
  // used with its permissions left as they are
  const adoptedIds = new Set(here?.adoptedChannelIds || []);
  const ids = {} as Record<Key, string>;
  const made: string[] = [], adopted: string[] = [], notes: string[] = [];
  for (const ch of CHANNELS) {
    const saved = here?.[ch.key] ? text.find((c) => c.id === here[ch.key]) : undefined;
    if (saved) {
      if (!adoptedIds.has(saved.id)) {
        const bad = await lockTracker(guildId, saved.id, ch.name, deps);
        if (bad) notes.push(bad);
      }
      ids[ch.key] = saved.id;
      continue;
    }
    const found = categoryId ? text.find((c) => c.name === ch.name && c.parent_id === categoryId) : undefined;
    if (found) {
      adoptedIds.add(found.id);
      adopted.push(`<#${found.id}>`);
      ids[ch.key] = found.id;
      continue;
    }
    if (!categoryId) {
      const r = await deps.dc("POST", `/guilds/${guildId}/channels`, { name: REDEMPTION_CATEGORY_NAME, type: 4 });
      if (!r.ok) return stop(`make the ${REDEMPTION_CATEGORY_NAME} category`, r);
      categoryId = String(r.data.id);
      categoryMade = true;
      done.push(`made the ${REDEMPTION_CATEGORY_NAME} category`);
    }
    const body = { name: ch.name, type: 0, parent_id: categoryId, topic: ch.topic };
    const lock = await deps.lock(guildId);
    let r = await deps.dc("POST", `/guilds/${guildId}/channels`, { ...body, permission_overwrites: publicReadOnly(lock, guildId) });
    // never a create without overwrites: it would take the category's permissions, which may be private
    if (!r.ok && r.status === 403) r = await deps.dc("POST", `/guilds/${guildId}/channels`, { ...body, permission_overwrites: publicReadOnly(lock, guildId, true) });
    if (!r.ok) return stop(`make #${ch.name} (it needs Manage Channels, and the permissions it gives)`, r);
    ids[ch.key] = String(r.data.id);
    made.push(`<#${ids[ch.key]}>`);
    done.push(`made #${ch.name}`);
  }

  // #spins: one that exists (the saved one, or one of that name) is used as it is, never moved or re-permissioned. A failure only adds a
  // note: the other channels are set up all the same
  let spinsId = here?.spinsChannelId ? text.find((c) => c.id === here.spinsChannelId)?.id : undefined;
  let spinsFound = false, spinsMade = false, spinsRefused = false;
  if (!spinsId) {
    const named = text.filter((c) => c.name === SPINS_NAME);
    spinsId = (named.find((c) => c.parent_id === categoryId) ?? named[0])?.id;
    spinsFound = Boolean(spinsId);
  }
  if (!spinsId) {
    const failed = (why: string) => notes.push(`I couldn't make #${SPINS_NAME} (${why}). The other Redemption channels are set up; run /redemptionchannels again.`);
    const why = (r: { status: number }) => (r.status === 403 ? "the bot needs the Manage Channels permission" : `Discord said ${r.status}`);
    try {
      if (!categoryId) {
        const r = await deps.dc("POST", `/guilds/${guildId}/channels`, { name: REDEMPTION_CATEGORY_NAME, type: 4 });
        if (!r.ok) failed(why(r));
        else { categoryId = String(r.data.id); categoryMade = true; }
      }
      if (categoryId) {
        const body = { name: SPINS_NAME, type: 0, parent_id: categoryId, topic: SPINS_TOPIC };
        const own = (chans.find((c) => c.id === categoryId) as { permission_overwrites?: Overwrite[] } | undefined)?.permission_overwrites ?? [];
        let r = await deps.dc("POST", `/guilds/${guildId}/channels`, { ...body, permission_overwrites: spinsOverwrites(own, guildId) });
        // overwrites Discord won't let the bot set: the channel then takes the category's own, which may not let members talk
        if (!r.ok && r.status === 403) {
          console.error(`redemptionchannels: Discord refused the permissions of #spins in server ${guildId}; made with the category's own`);
          spinsRefused = true;
          r = await deps.dc("POST", `/guilds/${guildId}/channels`, body);
        }
        if (r.ok) { spinsId = String(r.data.id); spinsMade = true; }
        else failed(why(r));
      }
    } catch (e) {
      console.error("redemptionchannels: making #spins failed", e);
      failed((e as Error).message);
    }
  }

  // the admins' channel is theirs: found, never made, moved or locked
  const queue = findQueueChannel(text, here?.queueChannelId, REDEMPTION_QUEUE_NAMES);
  const cfg: RedemptionChannels = {
    guildId, ...(categoryId ? { categoryId } : {}), ...ids,
    ...(queue ? { queueChannelId: queue.id } : {}),
    ...(spinsId ? { spinsChannelId: spinsId } : {}),
    ...(adoptedIds.size ? { adoptedChannelIds: [...adoptedIds].filter((id) => Object.values(ids).includes(id)) } : {}),
  };
  const saved = await deps.save(leagueId, cfg);
  if (!saved.ok) return `Couldn't save the Redemption channels' settings: ${saved.error}`;

  return [
    "The Redemption channels are set up. Nothing about any event was posted.",
    categoryId ? `Redemption category: <#${categoryId}> (${categoryMade ? "made" : "already there"}).` : "",
    `<#${ids.infoChannelId}> (what can be redeemed), <#${ids.logChannelId}>, <#${ids.trackerChannelId}> and <#${ids.completedChannelId}>.`,
    made.length ? `Made ${made.join(", ")}: everyone can read, only the bot posts.` : "",
    adopted.length ? `Using existing ${adopted.join(", ")} (found by name); permissions left as they are, so check that everyone can read them and only the bot posts.` : "",
    !spinsId ? "" : spinsRefused && spinsMade ? `Made <#${spinsId}>, but Discord refused the channel's permissions; check that members can send messages in #spins.`
      : spinsMade ? `Made <#${spinsId}>: members can talk there about their spins. The bot posts nothing in it.`
      : spinsFound ? `Using the existing <#${spinsId}> (found by name); its permissions and place were left as they are.` : `<#${spinsId}>: members' channel for their spins.`,
    ...notes,
    queue
      ? `The admins' redemption queue is <#${queue.id}>: each use of a redeemed item is posted there with Applied and Cancel buttons. I left its permissions and place as they are; the bot needs to see and post in it.`
      : `I couldn't find #${REDEMPTION_QUEUE_NAMES[0]}, so uses aren't posted for the admins in Discord yet (they are on the site's Redemption queue page). Make the channel, let the bot see and post in it, and run /redemptionchannels again.`,
    "Run /redemptionupdate to post the events that are live, or to publish a draft.",
  ].filter(Boolean).join("\n");
}
