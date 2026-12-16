// Store tracker (Nick, 2026-12-16): reads UnbelievaBoat's #store-audit-log, counts each member's store purchases
// per item per season, and keeps one chart per season in #store-tracker (made in the audit log's category).
//  - Finished seasons' charts are posted once (marked final) and not touched again.
//  - The current season's chart is edited when new purchases appear.
//  - /storetracker sets it up and backfills from season 1's start; a 15-minute cron (/api/cron/store-tracker) reads
//    only the messages newer than the last one read.
//  - We only count purchases ("buy item (<name>)" lines); balances stay in UnbelievaBoat (PRODUCT.md).
//  - The parsing and counting live in src/lib/store (pure), so a site admin page can reuse them.
//
// State: leagues.settings.storeTracker (StoreTrackerState). Purchases: the store_purchases table (migration 0017);
// without it the tracker is skipped with one logged error.
import { getLeagueData } from "@/lib/league/load";
import type { LeagueData, Team } from "@/lib/league/types";
import { updateLeagueSettings } from "@/lib/leagueSettings";
import { fmtET } from "@/lib/marketStore";
import { supabaseAdmin } from "@/lib/supabase/server";
import { AUDIT_CHANNEL_NAME, DEFAULT_SEASON_STARTS, ITEMS, OTHER_KEY, TRACKER_CHANNEL_NAME } from "@/lib/store/items";
import { insertPurchases, loadPurchases, storeTableExists } from "@/lib/store/db";
import { maxSnowflake, parsePurchase, snowflakeAt, type LogMessage, type Purchase } from "@/lib/store/parse";
import { buildReport, seasonOf, type Member, type Report } from "@/lib/store/report";
import { discordOf, leagueBySlug, type LinkedLeague } from "./links";
import { withLeagueLock } from "./lock";
import { dc, dcWithFiles } from "./rest";
import { managersByTeam } from "./gameChannels";
import { botOnly, makeChannel } from "./tradeChannels";
import { drawPng } from "./pictures";
import { renderStoreChart } from "./storeTrackerImage";

export type StoreTrackerState = {
  /** UnbelievaBoat's log channel we read. */
  auditChannelId: string;
  /** #store-tracker: where the charts go. */
  trackerChannelId: string;
  categoryId?: string | null;
  /** The last log message read (a snowflake); the next read starts after it. */
  lastMessageId?: string;
  /** When each season starts (ISO, UTC); index 0 = season 1. */
  seasonStarts: string[];
  /** The EA season year the last configured season belongs to: when EA's moves past it, a new season starts. */
  eaYear?: number;
  /** When we last compared EA's season (the league's last sync after this triggers another look). */
  eaCheckedAt?: string;
  /** Season number → its chart message. `final`: posted as finished, not touched again. */
  charts: Record<string, { messageId: string; final?: boolean }>;
  /** Seasons with purchases counted since their chart was last drawn. */
  dirty?: number[];
};

export const readStoreTracker = (lg: Pick<LinkedLeague, "settings">) => (lg.settings?.storeTracker as StoreTrackerState | undefined) || null;

const BUSY = "The store tracker is already updating (a cron run or another command). Try again in a minute.";
const MAX_PAGES = 100;     // 10,000 messages a run; the rest comes on the next run
const RUN_MS = 200_000;    // stay inside the route's 300 s

async function save(leagueId: string, st: StoreTrackerState | null) {
  await updateLeagueSettings(leagueId, (s) => { if (st) s.storeTracker = st; else delete s.storeTracker; return s; });
}

/** "Dec 16, 3:20 PM ET". */
const shortET = (d: Date) => d.toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) + " ET";

// ---------- reading the log ----------

type ReadResult = { fresh: Purchase[]; scanned: number; error?: string };

/** Reads the log forward from the last message read, saving new purchases. Advances `st.lastMessageId` only past messages whose purchases were saved. */
async function readNew(lg: LinkedLeague, st: StoreTrackerState, deadline: number, persist: () => Promise<void>): Promise<ReadResult> {
  const fresh: Purchase[] = [];
  let scanned = 0;
  let after = st.lastMessageId || snowflakeAt(Date.parse(st.seasonStarts[0]));
  const first = Date.parse(st.seasonStarts[0]);
  for (let page = 0; page < MAX_PAGES && Date.now() < deadline; page++) {
    const r = await dc("GET", `/channels/${st.auditChannelId}/messages?after=${after}&limit=100`);
    if (!r.ok) {
      if (r.status === 403 || r.status === 404) return { fresh, scanned, error: "The bot can't read the store audit log (it needs View Channel and Read Message History there), or the channel is gone." };
      return { fresh, scanned, error: `Discord said ${r.status} reading the store audit log.` };
    }
    const msgs = (Array.isArray(r.data) ? r.data : []) as unknown as LogMessage[];
    if (!msgs.length) break;
    scanned += msgs.length;
    const ps = msgs.map(parsePurchase).filter((p): p is Purchase => Boolean(p) && Date.parse(p!.boughtAt) >= first)
      .sort((a, b) => (BigInt(a.messageId) < BigInt(b.messageId) ? -1 : 1));
    const ins = await insertPurchases(lg.id, ps);
    if (!ins.ok) return { fresh, scanned, error: ins.missingTable ? "The store_purchases table doesn't exist yet (migration 0017 hasn't been run)." : `Couldn't save purchases: ${ins.error}` };
    fresh.push(...ins.data);
    for (const m of msgs) after = maxSnowflake(after, m.id);
    st.lastMessageId = after;
    if (page % 10 === 9) await persist();
    if (msgs.length < 100) break;
  }
  return { fresh, scanned };
}

// ---------- names and members ----------

/** The Discord display names of some members (server nickname, else global name, else username). Unknown ones are left out. */
async function displayNames(guildId: string, ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const id of ids) {
    const r = await dc("GET", `/guilds/${guildId}/members/${id}`).catch(() => null);
    if (!r?.ok) continue;
    const u = (r.data.user || {}) as { global_name?: string; username?: string };
    const name = String(r.data.nick || u.global_name || u.username || "");
    if (name) out.set(id, name);
  }
  return out;
}

/** Every league user with a linked Discord (their team and Discord name), plus anyone who bought something. */
async function membersFor(lg: LinkedLeague, d: LeagueData | null, guildId: string, buyers: string[]): Promise<Member[]> {
  const byTeam = d ? await managersByTeam(lg.id, d.teams).catch(() => new Map<string, string>()) : new Map<string, string>();
  const teamOf = new Map<string, string>();
  for (const [abbr, id] of byTeam) if (!teamOf.has(id)) teamOf.set(id, abbr.toUpperCase());
  const ids = [...new Set([...teamOf.keys(), ...buyers])];
  const names = await displayNames(guildId, ids);
  return ids.map((id) => ({ discordId: id, name: names.get(id) || "Former member", teamAbbr: teamOf.get(id) }));
}

// ---------- drawing and posting ----------

/** A plain-text version of a report, for when the picture can't be drawn or attached. */
export function chartText(r: Report, final: boolean, updated?: string): string {
  const label = new Map<string, string>([...ITEMS.map((i) => [i.key, i.label] as [string, string]), [OTHER_KEY, "Other"]]);
  const lines = r.rows.filter((x) => x.tickets > 0).map((x) => {
    const bought = Object.entries(x.counts).filter(([, n]) => n > 0).map(([k, n]) => `${n}x ${label.get(k) || k}${x.over.includes(k) ? " (over)" : ""}`).join(", ");
    return `**${x.name || "Unknown"}**${x.teamAbbr ? ` (${x.teamAbbr})` : ""}: ${bought} · ${x.tickets.toLocaleString("en-US")} Tickets`;
  });
  const head = `**Season ${r.season} store purchases** (${final ? "final" : `updated ${updated}`})`;
  const body = lines.length ? lines.join("\n") : "No purchases yet.";
  const over = r.breaches.length ? `\n**Over the limit:**\n${r.breaches.join("\n")}` : "";
  return `${head}\n${body}${over}`.slice(0, 1990);
}

/** Posts a season's chart, or edits the message that holds it (made again if it was deleted). Returns an error text or null. */
async function postChart(st: StoreTrackerState, report: Report, final: boolean, leagueName: string, teams: Map<string, Team>, now: Date): Promise<string | null> {
  const n = report.season;
  const updated = final ? undefined : shortET(now);
  const content = `**Season ${n} store purchases** · ${final ? "final" : `updated ${fmtET(now)}`}`;
  const png = await drawPng(() => renderStoreChart({ leagueName, report, final, updated, teams }), `store-season-${n}.png`);
  const textBody = { content: chartText(report, final, updated), allowed_mentions: { parse: [] as string[] } };
  const body = png ? { content, allowed_mentions: { parse: [] as string[] } } : textBody;
  const files = png ? [png] : undefined;
  const prev = st.charts[String(n)];
  if (prev) {
    // an edit re-sends its files, or clears them (attachments: []) when there are none
    const r = await dcWithFiles("PATCH", `/channels/${st.trackerChannelId}/messages/${prev.messageId}`, files ? body : { ...body, attachments: [] }, files, () => ({ ...textBody, attachments: [] }));
    if (r.ok) { st.charts[String(n)] = { messageId: prev.messageId, ...(final ? { final: true } : {}) }; return null; }
    if (r.status !== 404) return `Discord said ${r.status} editing the season ${n} chart.`;
  }
  const r = await dcWithFiles("POST", `/channels/${st.trackerChannelId}/messages`, body, files, () => textBody);
  if (!r.ok) return r.status === 403 ? "The bot can't post in #store-tracker." : `Discord said ${r.status} posting the season ${n} chart.`;
  st.charts[String(n)] = { messageId: String(r.data.id), ...(final ? { final: true } : {}) };
  return null;
}

// ---------- one run ----------

type Ctx = { lg: LinkedLeague; st: StoreTrackerState; data: () => Promise<LeagueData | null>; syncedAt?: string | null; now: Date };

/** Reads new log messages, rolls the season when EA's has moved on, and (re)draws the charts that need it. */
async function runTracker({ lg, st, data, syncedAt, now }: Ctx): Promise<string> {
  const guildId = discordOf(lg)?.guildId;
  if (!guildId) return "This league isn't linked to a Discord server yet (an admin runs /link there).";
  if (!(await storeTableExists())) return "The store_purchases table doesn't exist yet (migration 0017 hasn't been run), so nothing was counted.";
  const notes: string[] = [];
  const persist = () => save(lg.id, st);
  try {
    // a new season when EA's season year moves past the one the last configured season belongs to
    if (syncedAt === undefined || (syncedAt && (!st.eaCheckedAt || Date.parse(syncedAt) > Date.parse(st.eaCheckedAt)))) {
      const d = await data();
      if (d) {
        if (st.eaYear == null) st.eaYear = d.season.year;
        else if (d.season.year > st.eaYear) {
          st.seasonStarts = [...st.seasonStarts, now.toISOString()];
          st.eaYear = d.season.year;
          notes.push(`season ${st.seasonStarts.length} started`);
        }
        st.eaCheckedAt = syncedAt || now.toISOString();
      }
    }

    const read = await readNew(lg, st, Date.now() + RUN_MS, persist);
    const dirty = new Set(st.dirty || []);
    for (const p of read.fresh) {
      const s = seasonOf(p.boughtAt, st.seasonStarts);
      if (s < 1) continue;
      dirty.add(s);
      if (st.seasonStarts[s]) dirty.add(s + 1); // an early buy over the limit may count in the next season (placePurchases)
    }
    st.dirty = [...dirty];
    if (read.fresh.length) notes.push(`${read.fresh.length} new purchase${read.fresh.length === 1 ? "" : "s"}`);

    const current = seasonOf(now, st.seasonStarts);
    const todo: { n: number; final: boolean }[] = [];
    for (let n = 1; n <= current; n++) {
      const finished = n < current, chart = st.charts[String(n)];
      if (finished ? !chart?.final || dirty.has(n) : !chart || dirty.has(n)) todo.push({ n, final: finished });
    }
    if (todo.length) {
      const all = await loadPurchases(lg.id);
      if (!all.ok) return `Couldn't read the saved purchases: ${all.error}`;
      const d = await data();
      const teams = new Map((d?.teams || []).map((t) => [t.abbr.toUpperCase(), t] as const));
      const buyers = [...new Set(all.data.filter((p) => todo.some((t) => t.n === seasonOf(p.boughtAt, st.seasonStarts))).map((p) => p.discordUserId))];
      const members = await membersFor(lg, d, guildId, buyers);
      for (const t of todo) {
        const report = buildReport(t.n, st.seasonStarts, all.data, members);
        const err = await postChart(st, report, t.final, lg.name, teams, now);
        if (err) { notes.push(err); continue; }
        dirty.delete(t.n);
        notes.push(`season ${t.n} chart ${t.final ? "posted as final" : "updated"}`);
      }
      st.dirty = [...dirty];
    }
    if (read.error) notes.push(read.error);
    return notes.length ? `Store tracker: ${notes.join("; ")}.` : "Store tracker: nothing new.";
  } finally {
    await persist().catch((e) => console.error("store tracker: couldn't save state", (e as Error).message));
  }
}

/** One league's run (the cron, and /storetracker after it sets up). `syncedAt`: the league's last EA sync (undefined: always check the season). */
export async function syncStoreTracker(slug: string, syncedAt?: string | null): Promise<string> {
  const lg = await leagueBySlug(slug);
  if (!lg || !readStoreTracker(lg)) return "The store tracker isn't set up (/storetracker).";
  return withLeagueLock(lg.id, "storetracker", BUSY, async () => {
    const fresh = await leagueBySlug(slug);
    const st = fresh ? readStoreTracker(fresh) : null;
    if (!fresh || !st) return "The store tracker isn't set up (/storetracker).";
    return runTracker({ lg: fresh, st, data: () => getLeagueData(slug), syncedAt, now: new Date() });
  }).catch((e) => `Store tracker failed: ${(e as Error).message}`);
}

/** The 15-minute cron: every league with the tracker on. */
export async function storeTrackerCron(): Promise<Record<string, string>> {
  const { data } = await supabaseAdmin().from("leagues").select("slug, last_synced_at").not("settings->storeTracker", "is", null);
  const out: Record<string, string> = {};
  for (const lg of data || []) out[lg.slug as string] = await syncStoreTracker(lg.slug as string, (lg.last_synced_at as string | null) || null);
  return out;
}

// ---------- /storetracker ----------

const bit = (n: number) => BigInt(2) ** BigInt(n);
const NO_POST = bit(11) | bit(35) | bit(36) | bit(38); // send, public/private threads, send in threads
type Overwrite = { id: string; type: number; allow: string; deny: string };

/** The audit category's own permissions, with posting taken away from everyone but the bot. */
export function botOnlyLike(category: Overwrite[], lock: Overwrite[], guildId: string): Overwrite[] {
  const out = new Map(category.map((o) => [o.id, { ...o }]));
  for (const o of out.values()) o.allow = String(BigInt(o.allow) & ~NO_POST);
  for (const l of lock) {
    const cur = out.get(l.id) || { id: l.id, type: l.type, allow: "0", deny: "0" };
    const allow = (BigInt(cur.allow) | BigInt(l.allow)) & ~BigInt(l.deny), deny = (BigInt(cur.deny) | BigInt(l.deny)) & ~BigInt(l.allow);
    out.set(l.id, { ...cur, allow: String(allow), deny: String(deny) });
  }
  void guildId;
  return [...out.values()];
}

type Chan = { id: string; name: string; type: number; parent_id?: string | null; permission_overwrites?: Overwrite[] };

/** /storetracker: find the audit log, make #store-tracker beside it, and count everything from season 1. `remove` takes the tracker down (the saved purchases stay). */
export async function storeTrackerCmd(slug: string, opts: { channelId?: string; remove?: boolean } = {}): Promise<string> {
  const lg = await leagueBySlug(slug);
  if (!lg) return "This league isn't linked to a Discord server (/link).";
  const guildId = discordOf(lg)?.guildId;
  if (!guildId) return "This league isn't linked to a Discord server yet (an admin runs /link there).";
  const old = readStoreTracker(lg);
  if (opts.remove) {
    if (!old) return "The store tracker isn't set up.";
    await dc("DELETE", `/channels/${old.trackerChannelId}`);
    await save(lg.id, null);
    return "Store tracker removed (#store-tracker and its charts). The purchases already counted are kept; run /storetracker again to bring it back.";
  }
  return withLeagueLock(lg.id, "storetracker", BUSY, async () => {
    const list = await dc("GET", `/guilds/${guildId}/channels`);
    if (!list.ok) return `Discord said ${list.status} listing the server's channels.`;
    const chans = (Array.isArray(list.data) ? list.data : []) as unknown as Chan[];
    const text = chans.filter((c) => c.type === 0);
    const audit = opts.channelId ? text.find((c) => c.id === opts.channelId) : text.find((c) => c.name.toLowerCase() === AUDIT_CHANNEL_NAME);
    if (!audit) return opts.channelId ? "I can't find that channel in this server." : `I can't find a #${AUDIT_CHANNEL_NAME} channel. Run /storetracker again with \`channel:\` set to UnbelievaBoat's store log.`;

    let trackerId = (old && text.find((c) => c.id === old.trackerChannelId)?.id)
      || text.find((c) => c.name === TRACKER_CHANNEL_NAME && (c.parent_id || null) === (audit.parent_id || null))?.id;
    let made = false, unlocked = false;
    if (!trackerId) {
      const parent = audit.parent_id ? chans.find((c) => c.id === audit.parent_id) : undefined;
      const lock = botOnlyLike(parent?.permission_overwrites || audit.permission_overwrites || [], (await botOnly(guildId)) as Overwrite[], guildId);
      const r = await makeChannel(guildId, {
        name: TRACKER_CHANNEL_NAME, type: 0, ...(audit.parent_id ? { parent_id: audit.parent_id } : {}),
        topic: "Each member's store purchases per season, counted from the store audit log. Posted and updated by the bot.",
      }, lock);
      if (!r.ok) return r.status === 403 ? `The bot couldn't make #${TRACKER_CHANNEL_NAME}: it needs Manage Channels.` : `Discord said ${r.status} making #${TRACKER_CHANNEL_NAME}.`;
      trackerId = String(r.data.id); made = true; unlocked = Boolean(r.unlocked);
    }

    const st: StoreTrackerState = old && old.auditChannelId === audit.id
      ? { ...old, trackerChannelId: trackerId, categoryId: audit.parent_id || null }
      : { auditChannelId: audit.id, trackerChannelId: trackerId, categoryId: audit.parent_id || null, seasonStarts: old?.seasonStarts || [...DEFAULT_SEASON_STARTS], eaYear: old?.eaYear, charts: old && old.trackerChannelId === trackerId ? old.charts : {} };
    if (old && old.trackerChannelId !== trackerId) st.charts = {};
    // the first set-up pins the EA season year that the latest configured season belongs to
    await save(lg.id, st);
    const res = await runTracker({ lg, st, data: () => getLeagueData(slug), syncedAt: undefined, now: new Date() });
    return [
      made ? `Store tracker is on: <#${trackerId}> (bot-only, in the same category as <#${audit.id}>).` : `Store tracker is on: <#${trackerId}> (already there), reading <#${audit.id}>.`,
      unlocked ? "The bot couldn't lock the channel, so anyone may be able to post in it: check its permissions." : "",
      `Seasons start ${st.seasonStarts.map((s, i) => `S${i + 1} ${s.slice(0, 10)}`).join(", ")}. It counts purchases ("buy item" lines) and updates the current season's chart every 15 minutes when something new comes in.`,
      res,
    ].filter(Boolean).join("\n");
  }).catch((e) => `Store tracker failed: ${(e as Error).message}`);
}

/** For tests. */
export const _test = { botOnlyLike, chartText };
