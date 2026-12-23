// /redemptionchannels: the Redemption category with #redemption-info, #redemption-log, #redemption-tracker and #redemption-completed
// (public, read-only, the bot posts: the Store category's permissions), and the admins' own #admin-redemptions, which is adopted by name
// and never made, moved or re-permissioned. It only sets up channels: events are surprises, so it posts nothing about any of them.
// Running it again finds everything and makes nothing. The ids are kept in leagues.settings.redemption.
import { findQueueChannel, lockTracker, publicReadOnly, realChannelDeps, type Chan, type StoreChannelDeps } from "./storeTracker";
import { discordOf, leagueBySlug, type LinkedLeague } from "./links";
import { LOCK_UNREAD, withLeagueLock } from "./lock";
import { updateLeagueSettings } from "@/lib/leagueSettings";
import type { RedemptionChannels } from "@/lib/redemptions/types";

export const REDEMPTION_CATEGORY_NAME = "Redemption";
export const REDEMPTION_QUEUE_NAMES = ["admin-redemptions"];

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

  // the admins' channel is theirs: found, never made, moved or locked
  const queue = findQueueChannel(text, here?.queueChannelId, REDEMPTION_QUEUE_NAMES);
  const cfg: RedemptionChannels = {
    guildId, ...(categoryId ? { categoryId } : {}), ...ids,
    ...(queue ? { queueChannelId: queue.id } : {}),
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
    ...notes,
    queue
      ? `The admins' redemption queue is <#${queue.id}>: each use of a redeemed item is posted there with Applied and Cancel buttons. I left its permissions and place as they are; the bot needs to see and post in it.`
      : `I couldn't find #${REDEMPTION_QUEUE_NAMES[0]}, so uses aren't posted for the admins in Discord yet (they are on the site's Redemptions admin page). Make the channel, let the bot see and post in it, and run /redemptionchannels again.`,
    "Run /redemptionupdate to post the events that are live, or to publish a draft.",
  ].filter(Boolean).join("\n");
}
