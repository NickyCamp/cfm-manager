// Store tracker (Nick, 2026-12-16): reads UnbelievaBoat's #store-audit-log, counts each member's store purchases
// per item per season, and keeps one chart per season in #store-tracker (made in the audit log's category).
//  - Finished seasons' charts are posted once (marked final) and not touched again.
//  - The current season's chart is edited when new purchases appear.
//  - /storetracker sets it up and backfills from season 1's start; a 15-minute cron (/api/cron/store-tracker) reads
//    only the messages newer than the last one read.
//  - We only count purchases ("buy item (<name>)" lines); balances stay in UnbelievaBoat (PRODUCT.md).
//  - The parsing and counting live in src/lib/store (pure), so a site admin page can reuse them.
//  - Uses (Nick, 2026-12-16): UnbelievaBoat's /item use replies in #self-checkout are counted too (store_uses, migration 0018), and the
//    limits are judged on USES, so buying early and holding is fine. The charts show used (big) and held (small). Until the uses channel
//    is found, its table exists and its history is read, the charts count purchases only, as before.
//  - Rows are named like the activity tracker names them (team users first, by team; then buyers with no team; then members who left):
//    src/lib/store/roster.ts. A team comes from the linked site account, else the member's one Discord team role.
//
// State: leagues.settings.storeTracker (StoreTrackerState), written only when it changed. Purchases: the store_purchases
// table (migration 0017); without it the tracker is skipped with one logged error.
import { createHash } from "node:crypto";
import { getLeagueData } from "@/lib/league/load";
import type { LeagueData, Team } from "@/lib/league/types";
import { updateLeagueSettings } from "@/lib/leagueSettings";
import { fmtET } from "@/lib/marketStore";
import { supabaseAdmin } from "@/lib/supabase/server";
import { AUDIT_CHANNEL_NAME, DEFAULT_SEASON_STARTS, INFO_CHANNEL_NAME, OTHER_KEY, PURCHASES_CHANNEL_NAME, COMPLETED_CHANNEL_NAME, QUEUE_CHANNEL_NAMES, STORE_CATEGORY_NAME, TRACKER_CHANNEL_NAME } from "@/lib/store/items";
import { easternMidnight } from "@/lib/store/time";
import { loadCatalog, type LoadedCatalog } from "@/lib/store/catalogDoc/db";
import { DEFAULT_CATALOG } from "@/lib/store/catalogDoc/defaults";
import type { Catalog } from "@/lib/store/catalogDoc/types";
import { insertPurchases, insertUses, loadPurchases, loadUses, storeTableExists, usesTableExists } from "@/lib/store/db";
import { maxSnowflake, parsePurchase, snowflakeAt, type LogMessage, type Purchase } from "@/lib/store/parse";
import { buildReport, seasonOf, startDayEnd, type Member, type Report, type StoredUse } from "@/lib/store/report";
import { parseUse, type Use, type UseMessage } from "@/lib/store/uses";
import { gatherMembers, issueLines, listAllMembers, lookupsDegraded, MAX_DEGRADED_TRIES, nameMembers, resolveTeams, rosterHash, type MemberInfo } from "@/lib/store/roster";
import { discordOf, leagueBySlug, type LinkedLeague } from "./links";
import { LOCK_UNREAD, withLeagueLock } from "./lock";
import { dc, dcWithFiles } from "./rest";
import { managersByTeam, teamRolesChecked } from "./gameChannels";
import { readActivity, teamUserName, userRunTeam } from "./activity";
import { botOnly } from "./tradeChannels";
import { drawPng } from "./pictures";
import { infoDue, syncGuideStep } from "./storeInfo";
import { movedLine, movedUseLine, renderStoreChart } from "./storeTrackerImage";

export type StoreTrackerState = {
  /** Switched off (/storetracker remove, or the league moved to another server): only what must survive is kept (season starts, EA year). */
  off?: boolean;
  /** The server the channel ids belong to; a league linked to another server stops the tracker until /storetracker is run there. */
  guildId?: string;
  /** UnbelievaBoat's log channel we read. */
  auditChannelId?: string;
  /** #store-tracker: where the charts go. */
  trackerChannelId?: string;
  /** #store-purchases (phase 4): where the bot announces every purchase and use made on the site or with /store. Not needed for the tracker to run. */
  purchasesChannelId?: string;
  /** #store-completed (phase 5): where the bot says an admin applied a use, tagging the member; public and read-only like #store-purchases. */
  completedChannelId?: string;
  /** The admins' hidden queue channel (phase 5), adopted by saved id or by name (items.ts QUEUE_CHANNEL_NAMES): every new store use is posted there with Applied / Cancel buttons, and a line when a request is flagged for an admin. Its permissions and place are never changed. */
  queueChannelId?: string;
  /** #store-guide (the store guide), first in the Store category: three pictures and the text rules, edited by their message ids (storeInfo.ts). */
  infoChannelId?: string;
  infoMessageIds?: string[];
  /** What each post showed when it was last drawn (infoHashes): a part is drawn again only when its hash changes. */
  infoHashes?: string[];
  /** After a failed post or edit: not tried again before this time. */
  infoRetryAt?: string;
  /** Channels found by name and adopted (not made by the bot): /storetracker moves them but never touches their permissions. */
  adoptedChannelIds?: string[];
  /** The "Store" category holding the store channels (phase 4); on state saved before that, the audit log's old category. */
  categoryId?: string | null;
  /** #self-checkout (UnbelievaBoat's /item use replies), found by name anywhere in the server; the id is kept once found. */
  usesChannelId?: string;
  /** When /storetracker or a run last looked for the uses channel by name (it looks again each day while none is saved). */
  usesCheckedAt?: string;
  /** The last use reply read (a snowflake). */
  lastUseMessageId?: string;
  /** The uses channel has been read up to the present: until then the charts count purchases only. */
  usesCaughtUp?: boolean;
  /** The last chart drawing counted uses (limits judged on uses, used and held shown): when that changes, every chart is drawn again. */
  drawnWithUses?: boolean;
  /** The last log message read (a snowflake); the next read starts after it. */
  lastMessageId?: string;
  /** The reading has reached the present at least once: until then no chart is posted (the counts would be partial). */
  caughtUp?: boolean;
  /** When each season starts (ISO, UTC, Eastern midnight); index 0 = season 1. */
  seasonStarts: string[];
  /** The EA season year the last configured season belongs to: when EA's moves past it, a new season starts. */
  eaYear?: number;
  /** When we last compared EA's season (the league's last sync after this triggers another look). */
  eaCheckedAt?: string;
  /** Season number → its chart message. `final`: posted as finished, not touched again. */
  charts: Record<string, { messageId: string; final?: boolean }>;
  /** Seasons with purchases counted since their chart was last drawn. */
  dirty?: number[];
  /** Discord user id → the last display name seen (used when a lookup fails). */
  names?: Record<string, string>;
  /** The row-naming version the charts were last drawn with (ROSTER_VERSION): behind it, every chart is drawn again once. */
  rosterV?: number;
  /** A fingerprint of the rows' people and names at the last draw: when it changes, the current season's chart is drawn again. */
  rosterHash?: string;
  /** Runs in a row that waited for a complete member look-up before applying ROSTER_VERSION (at most MAX_DEGRADED_TRIES). */
  rosterTries?: number;
  /** The fingerprint of the league's catalog as last noted for the charts; not set while it is the built-in one. */
  catalogHash?: string;
};
type Active = StoreTrackerState & { auditChannelId: string; trackerChannelId: string };

export const readStoreTracker = (lg: Pick<LinkedLeague, "settings">) => (lg.settings?.storeTracker as StoreTrackerState | undefined) || null;
/** The state when the tracker is on (channels set, not switched off). */
export const activeTracker = (st: StoreTrackerState | null | undefined): Active | null => (st && !st.off && st.auditChannelId && st.trackerChannelId ? (st as Active) : null);
/** What survives /storetracker remove or a move to another server: the seasons, so a later set-up doesn't fold new seasons into old ones. */
export const offState = (st: StoreTrackerState): StoreTrackerState => ({
  off: true, seasonStarts: st.seasonStarts, charts: {},
  ...(st.eaYear != null ? { eaYear: st.eaYear } : {}), ...(st.eaCheckedAt ? { eaCheckedAt: st.eaCheckedAt } : {}), ...(st.names ? { names: st.names } : {}),
  ...(st.guildId ? { guildId: st.guildId } : {}), ...(st.auditChannelId ? { auditChannelId: st.auditChannelId } : {}), ...(st.purchasesChannelId ? { purchasesChannelId: st.purchasesChannelId } : {}), ...(st.queueChannelId ? { queueChannelId: st.queueChannelId } : {}), ...(st.completedChannelId ? { completedChannelId: st.completedChannelId } : {}), ...(st.adoptedChannelIds?.length ? { adoptedChannelIds: st.adoptedChannelIds } : {}),
  ...(st.infoChannelId ? { infoChannelId: st.infoChannelId } : {}), ...(st.infoMessageIds ? { infoMessageIds: st.infoMessageIds } : {}), ...(st.infoHashes ? { infoHashes: st.infoHashes } : {}),
  ...(st.lastMessageId ? { lastMessageId: st.lastMessageId } : {}), ...(st.caughtUp ? { caughtUp: true } : {}),
  ...(st.usesChannelId ? { usesChannelId: st.usesChannelId } : {}), ...(st.lastUseMessageId ? { lastUseMessageId: st.lastUseMessageId } : {}), ...(st.usesCaughtUp ? { usesCaughtUp: true } : {}),
});

/** UnbelievaBoat's /item use replies go to a channel named like this (#self-checkout). */
const USES_CHANNEL_RE = /self.?checkout/i;
const BUSY = "The store tracker is already updating (a cron run or another command). Try again in a minute.";
const MAX_PAGES = 100;     // 10,000 messages a run; the rest comes on the next run
const RUN_MS = 200_000;    // stay inside the route's 300 s
const REFRESH_MS = 30_000; // the guide after an admin's save (that route has 60 s)
const CRON_MS = 270_000;   // one deadline across every league of a cron run
/** Bump when how rows are named, ordered or counted changes (1: names from the activity tracker; 2: start-day purchases counted in the
 *  previous season, Nick 2026-12-16; 3: every user-run team's role holder on the chart, from the member list; 4: the chart shows uses
 *  and what is held): every chart (finished seasons too) is then edited once to match. */
const ROSTER_VERSION = 5; // 5: Extra OTA uses reduce held (2026-12-16)

/** "Dec 16, 3:20 PM ET". */
const shortET = (d: Date) => d.toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) + " ET";

// ---------- saving the state ----------

type Update = (mutate: (s: Record<string, unknown>) => Record<string, unknown> | null) => Promise<{ ok: boolean; error?: string }>;

/**
 * Writes the state back to leagues.settings only when it changed since the last write (the settings blob is big and is read all
 * day: leagueRowCache.ts), and never brings back a tracker that was removed or set up again meanwhile. A failed write throws.
 */
export function makeSaver(st: Active, update: Update) {
  let last = JSON.stringify(st);
  return async (): Promise<boolean> => {
    const now = JSON.stringify(st);
    if (now === last) return false;
    let blocked = false;
    const write = () => update((s) => {
      const cur = s.storeTracker as StoreTrackerState | undefined;
      if (!cur || cur.off || cur.trackerChannelId !== st.trackerChannelId || cur.auditChannelId !== st.auditChannelId) { blocked = true; return null; }
      s.storeTracker = JSON.parse(now);
      return s;
    });
    let r = await write();
    if (!r.ok) r = await write();
    if (!r.ok) throw new Error(`couldn't save the store tracker's state: ${r.error || "unknown error"}`);
    if (blocked) { console.error("store tracker: the tracker was removed or changed while it ran; its state was not written back"); return false; }
    last = now;
    return true;
  };
}

// ---------- reading the log ----------

/**
 * A purchase or use at `at` changes its season's chart, the previous season's when it was on the start day (it may count there, placePurchases /
 * placeUses), and every later season's (what is held carries on): they are all marked to be drawn again.
 */
const markDirty = (st: StoreTrackerState, at: string) => {
  const s = seasonOf(at, st.seasonStarts);
  if (s < 1) return;
  const from = s >= 2 && Date.parse(at) < startDayEnd(st.seasonStarts[s - 1]) ? s - 1 : s;
  const dirty = new Set(st.dirty || []);
  for (let n = from; n <= Math.max(s, st.seasonStarts.length); n++) dirty.add(n);
  st.dirty = [...dirty].sort((a, b) => a - b);
};

/**
 * The site's store (src/lib/store/site.ts) calls this after it records a purchase or use: the seasons it changes are marked to be drawn
 * again, and the next cron run (within 15 minutes) redraws the chart. Does nothing when the tracker is off. A run that is going on right
 * now may write its own copy of the state over this mark; the next recorded purchase or use marks it again.
 */
export async function markStoreDirty(leagueId: string, at: string): Promise<void> {
  const r = await updateLeagueSettings(leagueId, (s) => {
    const st = s.storeTracker as StoreTrackerState | undefined;
    if (!st || st.off) return null;
    const before = JSON.stringify(st.dirty || []);
    markDirty(st, at);
    return JSON.stringify(st.dirty || []) === before ? null : s;
  });
  if (!r.ok) throw new Error(r.error || "couldn't save");
}

type Page = { ok: boolean; status: number; data: unknown };
/** `catalog`: the prices and names the lines are read with (the built-in ones when left out). */
export type ReadDeps = { fetchPage: (after: string) => Promise<Page>; insert: (ps: Purchase[]) => ReturnType<typeof insertPurchases>; catalog?: Catalog };
type ReadResult = { saved: number; scanned: number; error?: string };

/**
 * Reads the log forward from the last message read, saving the purchases. A season is marked dirty (to be redrawn) and the cursor
 * moves in the same step, as soon as a page's rows are saved, so a run that stops half-way (an error, or the function cut off after
 * `persist`) still redraws the charts it changed. Never throws: a failure is returned as `error` (the next run goes on from the cursor).
 */
export async function readNew(st: StoreTrackerState, deadline: number, persist: () => Promise<unknown>, deps: ReadDeps): Promise<ReadResult> {
  let saved = 0, scanned = 0;
  try {
    let after = st.lastMessageId || snowflakeAt(Date.parse(st.seasonStarts[0]));
    const first = Date.parse(st.seasonStarts[0]);
    for (let page = 0; page < MAX_PAGES && Date.now() < deadline; page++) {
      const r = await deps.fetchPage(after);
      if (!r.ok) {
        if (r.status === 403 || r.status === 404) return { saved, scanned, error: "The bot can't read the store audit log (it needs View Channel and Read Message History there), or the channel is gone." };
        return { saved, scanned, error: `Discord said ${r.status} reading the store audit log.` };
      }
      const msgs = (Array.isArray(r.data) ? r.data : []) as LogMessage[];
      if (!msgs.length) { st.caughtUp = true; break; }
      scanned += msgs.length;
      const ps = msgs.map((m) => parsePurchase(m, deps.catalog ?? DEFAULT_CATALOG)).filter((p): p is Purchase => Boolean(p) && Date.parse(p!.boughtAt) >= first)
        .sort((a, b) => (BigInt(a.messageId) < BigInt(b.messageId) ? -1 : 1));
      const ins = await deps.insert(ps);
      if (!ins.ok) return { saved, scanned, error: ins.missingTable ? "The store_purchases table doesn't exist yet (migration 0017 hasn't been run)." : `Couldn't save purchases: ${ins.error}` };
      saved += ins.data.length;
      // every purchase on the page, not only the new ones: after a cut-off run the same page is read again and its rows already exist
      for (const p of ps) markDirty(st, p.boughtAt);
      for (const m of msgs) after = maxSnowflake(after, m.id);
      st.lastMessageId = after;
      if (msgs.length < 100) { st.caughtUp = true; break; }
      if (page % 10 === 9) await persist();
    }
    return { saved, scanned };
  } catch (e) {
    return { saved, scanned, error: `Reading the store audit log failed: ${(e as Error).message}` };
  }
}

const realDeps = (lg: LinkedLeague, st: Active, catalog: Catalog): ReadDeps => ({
  catalog,
  fetchPage: (after) => dc("GET", `/channels/${st.auditChannelId}/messages?after=${after}&limit=100`),
  insert: (ps) => insertPurchases(lg.id, ps),
});

export type UseReadDeps = { fetchPage: (after: string) => Promise<Page>; insert: (us: Use[]) => ReturnType<typeof insertUses>; catalog?: Catalog };

/** The same as readNew for #self-checkout: reads the use replies forward from the last one read and saves them (cursor `lastUseMessageId`, `usesCaughtUp`). Never throws. */
export async function readNewUses(st: StoreTrackerState, deadline: number, persist: () => Promise<unknown>, deps: UseReadDeps): Promise<ReadResult> {
  let saved = 0, scanned = 0;
  try {
    let after = st.lastUseMessageId || snowflakeAt(Date.parse(st.seasonStarts[0]));
    const first = Date.parse(st.seasonStarts[0]);
    for (let page = 0; page < MAX_PAGES && Date.now() < deadline; page++) {
      const r = await deps.fetchPage(after);
      if (!r.ok) {
        if (r.status === 403 || r.status === 404) return { saved, scanned, error: "The bot can't read the uses channel (it needs View Channel and Read Message History there), or the channel is gone." };
        return { saved, scanned, error: `Discord said ${r.status} reading the uses channel.` };
      }
      const msgs = (Array.isArray(r.data) ? r.data : []) as UseMessage[];
      if (!msgs.length) { st.usesCaughtUp = true; break; }
      scanned += msgs.length;
      const us = msgs.map((m) => parseUse(m, deps.catalog ?? DEFAULT_CATALOG)).filter((u): u is Use => Boolean(u) && Date.parse(u!.usedAt) >= first)
        .sort((a, b) => (BigInt(a.messageId) < BigInt(b.messageId) ? -1 : 1));
      const ins = await deps.insert(us);
      if (!ins.ok) return { saved, scanned, error: ins.missingTable ? "The store_uses table doesn't exist yet (migration 0018 hasn't been run)." : `Couldn't save uses: ${ins.error}` };
      saved += ins.data.length;
      for (const u of us) markDirty(st, u.usedAt);
      for (const m of msgs) after = maxSnowflake(after, m.id);
      st.lastUseMessageId = after;
      if (msgs.length < 100) { st.usesCaughtUp = true; break; }
      if (page % 10 === 9) await persist();
    }
    return { saved, scanned };
  } catch (e) {
    return { saved, scanned, error: `Reading the uses channel failed: ${(e as Error).message}` };
  }
}

const realUseDeps = (lg: LinkedLeague, st: StoreTrackerState, catalog: Catalog): UseReadDeps => ({
  catalog,
  fetchPage: (after) => dc("GET", `/channels/${st.usesChannelId}/messages?after=${after}&limit=100`),
  insert: (us) => insertUses(lg.id, us),
});

// ---------- names and members ----------

/** What Discord says about some members, one call each (one after another): display name (server nickname, else global name, else
 *  username) and roles. A lookup that fails has no name; `gone` only when Discord says the member is gone (404). */
async function lookUpMembers(guildId: string, ids: string[]): Promise<Map<string, MemberInfo>> {
  const out = new Map<string, MemberInfo>();
  for (const id of ids) {
    const r = await dc("GET", `/guilds/${guildId}/members/${id}`).catch(() => null);
    if (r?.ok) {
      const u = (r.data.user || {}) as { global_name?: string; username?: string };
      const name = String(r.data.nick || u.global_name || u.username || "");
      out.set(id, { name: name || undefined, roles: Array.isArray(r.data.roles) ? (r.data.roles as unknown[]).map(String) : [] });
    } else out.set(id, { roles: [], gone: Boolean(r && r.status === 404) });
  }
  return out;
}

/** The server's member list (needs the bot's Server Members intent), paged 1,000 at a time, one page after another. Null when it can't be read. */
const listGuildMembers = (guildId: string) =>
  listAllMembers((after) => dc("GET", `/guilds/${guildId}/members?limit=1000${after ? `&after=${after}` : ""}`));

/** What membersFor's Discord calls come to (replaceable in tests). */
export type MemberDeps = {
  listAll: (guildId: string) => Promise<Map<string, MemberInfo> | null>;
  lookUp: (guildId: string, ids: string[]) => Promise<Map<string, MemberInfo>>;
  /** Linked site accounts: team abbr (lowercase) -> Discord id. */
  managers?: (leagueId: string, teams: Team[]) => Promise<Map<string, string>>;
  /** The teams' Discord roles. */
  roles?: (guildId: string, teams: Team[]) => Promise<{ ok: boolean; roles: Map<number, string> }>;
};
const realMemberDeps: MemberDeps = { listAll: listGuildMembers, lookUp: lookUpMembers, managers: managersByTeam, roles: teamRolesChecked };

/**
 * The chart's people, named like the activity tracker names them: every user-run team's person (a linked site account, else the one
 * member holding the team's Discord role), plus anyone who bought something. One member-list fetch and one roles call per run; a
 * per-id look-up only for the buyers and linked members the list lacks. When the list can't be read (no intent, an error) it falls
 * back to per-id look-ups of the linked members and buyers, and the run counts as degraded. `notes`: user-run teams whose role has no
 * single holder (shown under the current season's chart). Never throws.
 */
async function membersFor(lg: LinkedLeague, d: LeagueData | null, guildId: string, buyers: string[], st: StoreTrackerState, deps: MemberDeps = realMemberDeps): Promise<{ members: Member[]; degraded: boolean; notes: string[] }> {
  let linkedOk = true;
  const byTeam = d ? await (deps.managers || managersByTeam)(lg.id, d.teams).catch(() => { linkedOk = false; return new Map<string, string>(); }) : new Map<string, string>();
  const linked = new Map([...byTeam].map(([abbr, id]) => [abbr.toUpperCase(), id] as const));
  const wanted = [...new Set([...linked.values(), ...buyers])];
  const { info, listOk } = await gatherMembers({ listAll: () => deps.listAll(guildId), lookUp: (ids) => deps.lookUp(guildId, ids), ids: wanted })
    .catch(() => ({ info: new Map<string, MemberInfo>(), listOk: false }));
  const act = readActivity(lg);
  const teams = d?.teams || [];
  const userTeams = new Set<string>();
  let activityOk = true;
  if (d) for (const t of teams) { try { if (userRunTeam(act, d, t)) userTeams.add(t.abbr.toUpperCase()); } catch { activityOk = false; /* a team the activity state can't read isn't user-run */ } }
  const roleOfTeam = new Map<string, string>();
  let rolesOk = true;
  if (d) {
    const found = await (deps.roles || teamRolesChecked)(guildId, teams).catch(() => ({ ok: false, roles: new Map<number, string>() }));
    rolesOk = found.ok;
    for (const t of teams) { const r = found.roles.get(t.id); if (r) roleOfTeam.set(t.abbr.toUpperCase(), r); }
  }
  const rolesOf = new Map([...info].filter(([, i]) => !i.gone).map(([id, i]) => [id, i.roles] as const));
  const { teamOf, issues } = resolveTeams({ linked, userTeams, roleOfTeam, rolesOf });
  const ids = [...new Set([...wanted, ...teamOf.keys()])];
  for (const id of ids) { const n = info.get(id)?.name; if (n && st.names?.[id] !== n) (st.names ||= {})[id] = n; }
  const team = (abbr: string) => teams.find((t) => t.abbr.toUpperCase() === abbr);
  const members = nameMembers({
    ids, info, teamOf, cached: st.names,
    teamName: (abbr) => { const t = team(abbr); return d && t ? teamUserName(act, d, t) : null; },
  });
  // "nobody holds the role" means something only when the whole member list was read
  const notes = listOk && rolesOk ? issueLines(issues, (abbr) => team(abbr)?.name || abbr) : [];
  // no league data (no teams, no roles) or an activity state we couldn't read: the names and teams may be worse than they should be
  return { members, degraded: !d || !activityOk || lookupsDegraded({ rolesOk, linkedOk, listOk, info, ids }), notes };
}

// ---------- drawing and posting ----------

/** A plain-text version of a report, for when the picture can't be drawn or attached. */
export function chartText(r: Report, final: boolean, updated?: string, catalog: Catalog = DEFAULT_CATALOG): string {
  const label = new Map<string, string>([...catalog.items.map((i) => [i.key, i.label] as [string, string]), [OTHER_KEY, "Other"]]);
  const list = (m: Record<string, number> | undefined, over: string[] = []) => Object.entries(m || {}).filter(([, n]) => n > 0).map(([k, n]) => `${n}x ${label.get(k) || k}${over.includes(k) ? " (over)" : ""}`).join(", ");
  const lines = r.rows.filter((x) => (r.usesMode ? x.tickets > 0 || Object.values(x.used || {}).some((n) => n > 0) : x.tickets > 0)).map((x) => {
    const who = `**${x.name || "Unknown"}**${x.teamAbbr ? ` (${x.teamAbbr})` : ""}`;
    if (!r.usesMode) return `${who}: ${list(x.counts, x.over)} · ${x.tickets.toLocaleString("en-US")} Tickets`;
    const used = list(x.used, x.over), held = list(x.held);
    return `${who}: used ${used || "nothing"}${held ? ` · holding ${held}` : ""} · ${x.tickets.toLocaleString("en-US")} Tickets`;
  });
  const head = `**Season ${r.season} store ${r.usesMode ? "use" : "purchases"}** (${final ? "final" : `updated ${updated}`})`;
  const body = lines.length ? lines.join("\n") : r.usesMode ? "No uses or purchases yet." : "No purchases yet.";
  const moved = [...(r.usesMode ? [] : r.moved).map((m) => movedLine(r.season, m)), ...(r.movedUses || []).map((m) => movedUseLine(r.season, m))];
  const movedText = moved.length ? `\n${moved.join("\n")}` : "";
  const roles = r.notes?.length ? `\n${r.notes.join("\n")}` : "";
  const over = r.breaches.length ? `\n**Over the limit:**\n${r.breaches.join("\n")}` : "";
  // the cut at the end drops the least important lines first
  return `${head}\n${body}${over}${movedText}${roles}`.slice(0, 1990);
}

/** How a chart message starts (its title says "store purchases", or "store use" once uses are counted): used to find a chart posted earlier. */
const CHART_TITLE = /^\*\*Season (\d+) store (?:purchases|use)\*\*/;
let botId: string | null = null;
/** Chart messages already in the channel (made by an earlier run whose saved state was lost): season → message id, newest first wins. */
async function existingCharts(st: Active): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  try {
    if (!botId) { const me = await dc("GET", "/users/@me"); botId = me.ok ? String(me.data.id) : null; }
    if (!botId) return out;
    const r = await dc("GET", `/channels/${st.trackerChannelId}/messages?limit=100`);
    if (!r.ok || !Array.isArray(r.data)) return out;
    for (const m of r.data as unknown as { id: string; content?: string; author?: { id?: string } }[]) {
      const n = m.author?.id === botId ? m.content?.match(CHART_TITLE)?.[1] : undefined;
      if (n && !out.has(Number(n))) out.set(Number(n), String(m.id));
    }
  } catch (e) { console.error("store tracker: couldn't look for earlier chart messages", (e as Error).message); }
  return out;
}

/** Posts a season's chart, or edits the message that holds it (made again if it was deleted). Returns an error text or null. */
async function postChart(st: Active, report: Report, final: boolean, leagueName: string, teams: Map<string, Team>, now: Date, adopt: () => Promise<Map<number, string>>, catalog: Catalog): Promise<string | null> {
  const n = report.season;
  const updated = final ? undefined : shortET(now);
  const content = `**Season ${n} store ${report.usesMode ? "use" : "purchases"}** · ${final ? "final" : `updated ${fmtET(now)}`}`;
  const png = await drawPng(() => renderStoreChart({ leagueName, report, final, updated, teams, catalog }), `store-season-${n}.png`);
  const textBody = { content: chartText(report, final, updated, catalog), allowed_mentions: { parse: [] as string[] } };
  const body = png ? { content, allowed_mentions: { parse: [] as string[] } } : textBody;
  const files = png ? [png] : undefined;
  // a chart posted earlier whose message id was never saved is found again instead of posted twice
  let prev = st.charts[String(n)];
  if (!prev) { const found = (await adopt()).get(n); if (found) prev = { messageId: found }; }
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

type Ctx = { lg: LinkedLeague; st: Active; data: () => Promise<LeagueData | null>; syncedAt?: string | null; now: Date; deadline: number; deps?: ReadDeps; useDeps?: UseReadDeps };

const seasonCheckDue = (st: StoreTrackerState, syncedAt: string | null | undefined) =>
  syncedAt === undefined || Boolean(syncedAt && (!st.eaCheckedAt || Date.parse(syncedAt) > Date.parse(st.eaCheckedAt)));

/** Charts that need (re)drawing: the current season's when it has none or something changed, finished seasons' until posted as final. */
function chartsToDraw(st: StoreTrackerState, now: Date): { n: number; final: boolean }[] {
  const current = seasonOf(now, st.seasonStarts), dirty = new Set(st.dirty || []), todo: { n: number; final: boolean }[] = [];
  for (let n = 1; n <= current; n++) {
    const finished = n < current, chart = st.charts[String(n)];
    if (finished ? !chart?.final || dirty.has(n) : !chart || dirty.has(n)) todo.push({ n, final: finished });
  }
  return todo;
}

/** The charts change when uses start (or stop) counting: every chart that exists is marked to be drawn again once (it edits its message). Returns whether the mode changed. */
function applyDrawMode(st: StoreTrackerState, now: Date, usesMode: boolean): boolean {
  if (Boolean(st.drawnWithUses) === usesMode) return false;
  const dirty = new Set(st.dirty || []), current = seasonOf(now, st.seasonStarts);
  for (let n = 1; n <= current; n++) if (st.charts[String(n)]) dirty.add(n);
  st.dirty = [...dirty].sort((a, b) => a - b);
  st.drawnWithUses = usesMode;
  return true;
}

/** Saved as the roster fingerprint when charts were drawn from a degraded look-up: the next complete run sees a change and redraws the current season. */
const DEGRADED_HASH = "degraded";

/**
 * Decides, from this run's member list, which charts must be drawn again for new row names (pure, edits `st`):
 *  - behind ROSTER_VERSION: every season that has a chart is marked dirty, once (finished ones too; their messages are edited);
 *  - otherwise, when the roster's fingerprint changed: the current season is marked dirty.
 * Marks go into st.dirty, so a failed edit is retried. A degraded look-up (roles or a member couldn't be read) applies nothing and
 * keeps rosterV and rosterHash where they were, so the next run tries again; after MAX_DEGRADED_TRIES runs it goes ahead anyway.
 * Returns whether it applied.
 */
function applyRoster(st: StoreTrackerState, now: Date, hash: string, degraded: boolean): boolean {
  if (degraded && (st.rosterTries ?? 0) < MAX_DEGRADED_TRIES) { st.rosterTries = (st.rosterTries ?? 0) + 1; return false; }
  delete st.rosterTries;
  const dirty = new Set(st.dirty || []), current = seasonOf(now, st.seasonStarts);
  if ((st.rosterV ?? 0) < ROSTER_VERSION) {
    for (let n = 1; n <= current; n++) if (st.charts[String(n)]) dirty.add(n);
    st.rosterV = ROSTER_VERSION;
  } else if (st.rosterHash && st.rosterHash !== hash && current >= 1) dirty.add(current);
  st.rosterHash = hash;
  st.dirty = [...dirty].sort((a, b) => a - b);
  return true;
}

/** A chart was drawn from a degraded look-up: the saved fingerprint no longer matches anything, so the next complete run redraws the
 *  current season (not marked dirty here: a look-up that never works would redraw every run). */
function markDegradedDraw(st: StoreTrackerState) { st.rosterHash = DEGRADED_HASH; }

/** The guide is only brought up to date when the league's catalog can be read: a passing failure must not put the built-in store over
 *  the league's own. Returns the notes; never throws. */
async function guideStep(st: StoreTrackerState, lg: LinkedLeague, loaded: LoadedCatalog, now: Date, save: () => Promise<unknown>, deadline?: number): Promise<string[]> {
  return loaded.ok ? syncGuideStep(st, { slug: lg.slug, name: lg.name }, now, save, deadline, undefined, loaded.catalog) : [];
}

const catalogHash = (c: Catalog) => createHash("sha1").update(JSON.stringify(c)).digest("hex").slice(0, 16);
/** Is the league's catalog another one than the current chart was drawn with? False when it can't be read. */
const catalogChanged = (st: StoreTrackerState, loaded: LoadedCatalog) => loaded.ok && catalogHash(loaded.catalog) !== (st.catalogHash ?? catalogHash(DEFAULT_CATALOG));

/** A changed catalog marks the current season's chart to be drawn again. Seen from the catalog itself, so a save made while another run
 *  held the lock (refreshStoreGuide) is picked up by the next one (edits `st`). */
function noteCatalog(st: StoreTrackerState, loaded: LoadedCatalog, now: Date): void {
  if (!loaded.ok || !catalogChanged(st, loaded)) return;
  st.catalogHash = catalogHash(loaded.catalog);
  const current = seasonOf(now, st.seasonStarts);
  if (current >= 1) st.dirty = [...new Set([...(st.dirty || []), current])].sort((a, b) => a - b);
}

/** The purchases and, when uses are on, the uses logged since the last run. Returns the notes; never throws. */
async function readLogs(st: StoreTrackerState, loaded: LoadedCatalog, slug: string, deadline: number, save: () => Promise<unknown>, deps: ReadDeps, useDeps: UseReadDeps | null): Promise<string[]> {
  const notes: string[] = [];
  // the built-in prices and names would read the league's own lines wrong, and a line once read isn't read again
  if (!loaded.ok) {
    console.error(`store tracker ${slug}: ${loaded.error} New log lines are left unread.`);
    return ["the store's settings couldn't be read, so new log lines wait for the next run"];
  }
  const read = await readNew(st, deadline, save, deps);
  if (read.saved) notes.push(`${read.saved} new purchase${read.saved === 1 ? "" : "s"}`);
  if (read.error) { console.error(`store tracker ${slug}: ${read.error}`); notes.push(read.error); }
  if (useDeps) {
    const ru = await readNewUses(st, deadline, save, useDeps);
    if (ru.saved) notes.push(`${ru.saved} new use${ru.saved === 1 ? "" : "s"}`);
    if (ru.error) { console.error(`store tracker ${slug}: ${ru.error}`); notes.push(ru.error); }
  }
  return notes;
}

/** Reads new log messages, rolls the season when EA's has moved on, and (re)draws the charts that need it. */
async function runTracker({ lg, st, data, syncedAt, now, deadline, deps, useDeps }: Ctx): Promise<string> {
  const guildId = discordOf(lg)?.guildId;
  if (!guildId) return "This league isn't linked to a Discord server yet (an admin runs /link there).";
  if (st.guildId && st.guildId !== guildId) return "The store tracker was set up in another Discord server. Run /storetracker in this one.";
  const save = makeSaver(st, (mutate) => updateLeagueSettings(lg.id, mutate));
  // never throws; the tracker reads and draws with the built-in catalog when the league's can't be read
  const loaded = await loadCatalog(lg.id);
  const catalog = loaded.ok ? loaded.catalog : DEFAULT_CATALOG;
  if (!(await storeTableExists())) {
    // the guide doesn't need the table: it is still kept up to date (and its retry wait saved), so the cron isn't woken for it every 15 minutes
    const g = await guideStep(st, lg, loaded, now, save, deadline);
    return `The store_purchases table doesn't exist yet (migration 0017 hasn't been run), so nothing was counted.${g.length ? ` ${g.join("; ")}.` : ""}`;
  }
  const notes: string[] = [];
  // no uses channel saved yet: look for it by name in the whole server, at most once a day
  if (usesLookupDue(st, now)) {
    st.usesCheckedAt = now.toISOString();
    const list = await dc("GET", `/guilds/${guildId}/channels`).catch(() => null);
    const found = list?.ok && Array.isArray(list.data) ? findUsesChannel(list.data as unknown as { id: string; name: string; type: number }[]) : undefined;
    if (found) { st.usesChannelId = found.id; notes.push(`found #${found.name}, counting uses from it`); }
  }
  // uses are optional: without the channel or the table the charts count purchases, as before
  const usesOn = Boolean(st.usesChannelId) && (await usesTableExists().catch(() => false));
  try {
    // a new season when EA's season year moves past the one the last configured season belongs to
    if (seasonCheckDue(st, syncedAt)) {
      const d = await data();
      if (d) {
        if (st.eaYear == null) st.eaYear = d.season.year;
        else if (d.season.year > st.eaYear) {
          // dated from when that year was first synced, as the Eastern day it fell on
          st.seasonStarts = [...st.seasonStarts, easternMidnight(syncedAt || now)];
          st.eaYear = d.season.year;
          notes.push(`season ${st.seasonStarts.length} started`);
        }
        const seen = syncedAt || now.toISOString();
        if (!st.eaCheckedAt || Date.parse(seen) > Date.parse(st.eaCheckedAt)) st.eaCheckedAt = seen;
      }
    }

    notes.push(...(await readLogs(st, loaded, lg.slug, deadline, save, deps || realDeps(lg, st, catalog), usesOn ? useDeps || realUseDeps(lg, st, catalog) : null)));
    noteCatalog(st, loaded, now);
    await save();

    // the store guide in #store-guide: drawn and edited only when what it shows changed (no Discord call otherwise); never throws
    notes.push(...(await guideStep(st, lg, loaded, now, save, deadline)));

    if (!st.caughtUp) {
      notes.push("still reading the older log messages; the charts are posted once it has caught up");
    } else {
      const usesMode = usesOn && Boolean(st.usesCaughtUp); // until its history is read, the charts count purchases only
      applyDrawMode(st, now, usesMode);
      let todo = chartsToDraw(st, now);
      if (todo.length || (st.rosterV ?? 0) < ROSTER_VERSION) {
        const all = await loadPurchases(lg.id);
        if (!all.ok) throw new Error(`Couldn't read the saved purchases: ${all.error}`);
        let uses: StoredUse[] | null = null;
        if (usesMode) {
          const lu = await loadUses(lg.id);
          if (!lu.ok) throw new Error(`Couldn't read the saved uses: ${lu.error}`);
          uses = lu.data;
        }
        const d = await data();
        const teams = new Map((d?.teams || []).map((t) => [t.abbr.toUpperCase(), t] as const));
        const buyers = [...new Set([...all.data.map((p) => p.discordUserId), ...(uses || []).map((u) => u.discordUserId)])];
        const { members, degraded, notes: roleNotes } = await membersFor(lg, d, guildId, buyers, st);
        // new row naming, or someone's name or team changed since the last draw: those charts are marked to be drawn again
        const applied = applyRoster(st, now, rosterHash(members, roleNotes), degraded);
        if (applied) todo = chartsToDraw(st, now);
        else if (degraded) notes.push("some member look-ups failed; charts that only need new names wait for the next run");
        const degradedDraw = degraded && !applied; // what is drawn now (new purchases) uses incomplete names
        let found: Map<number, string> | null = null;
        const adopt = async () => (found ||= await existingCharts(st));
        for (const t of todo) {
          const report = buildReport(t.n, st.seasonStarts, all.data, members, uses, catalog);
          if (!t.final && roleNotes.length) report.notes = roleNotes; // only the current season's chart
          const err = await postChart(st, report, t.final, lg.name, teams, now, adopt, catalog);
          if (err) { console.error(`store tracker ${lg.slug}: ${err}`); notes.push(err); continue; }
          st.dirty = (st.dirty || []).filter((x) => x !== t.n);
          // drawn from incomplete names or without the league's catalog: the next good run redraws the current season
          if (degradedDraw || !loaded.ok) markDegradedDraw(st);
          notes.push(`season ${t.n} chart ${t.final ? "posted as final" : "updated"}`);
          await save(); // the message id is saved right away: a later failure must not leave a chart nobody remembers
        }
      }
    }
  } catch (e) {
    console.error(`store tracker ${lg.slug} failed`, e);
    notes.push(`failed: ${(e as Error).message}`);
  } finally {
    await save().catch((e) => { console.error(`store tracker ${lg.slug}:`, (e as Error).message); notes.push(`couldn't save state: ${(e as Error).message}`); });
  }
  return notes.length ? `Store tracker: ${notes.join("; ")}.` : "Store tracker: nothing new.";
}

/** Is the newest message in a channel one we haven't read? With nothing read yet, only a message from season 1's start on counts (a channel with only older history isn't news). */
function isNewer(newest: string | undefined, last: string | undefined, firstSeasonStart: string): boolean {
  if (!newest) return false;
  return BigInt(newest) > BigInt(last || snowflakeAt(Date.parse(firstSeasonStart)));
}

/** Looks for #self-checkout again (by name, server-wide) at most once a day while none is saved, so nobody has to re-run /storetracker. */
const USES_LOOKUP_MS = 24 * 3_600_000;
function usesLookupDue(st: StoreTrackerState, now: Date): boolean {
  return !st.usesChannelId && (!st.usesCheckedAt || now.getTime() - Date.parse(st.usesCheckedAt) >= USES_LOOKUP_MS);
}
/** The uses channel among a server's channels: a text channel whose name looks like #self-checkout. */
function findUsesChannel(chans: { id: string; name: string; type: number }[]): { id: string; name: string; type: number } | undefined {
  return chans.find((c) => c.type === 0 && USES_CHANNEL_RE.test(c.name));
}

/** A cheap look (no lock, no settings write) at whether a run has anything to do: unfinished reading, charts to draw, a sync to compare, or a newer log message. */
async function needsRun(st: Active, syncedAt: string | null | undefined, now: Date, canRun = true): Promise<boolean> {
  // (the version only counts when a run can get to the charts: with no/another Discord server it returns early and never sets it)
  if (!st.caughtUp || (canRun && (st.rosterV ?? 0) < ROSTER_VERSION) || chartsToDraw(st, now).length) return true; // (chartsToDraw covers the dirty seasons that have started)
  if (syncedAt && seasonCheckDue(st, syncedAt)) return true;
  if (canRun && usesLookupDue(st, now)) return true; // time to look for #self-checkout again
  const newerThan = async (channelId: string, last: string | undefined, what: string) => {
    const r = await dc("GET", `/channels/${channelId}/messages?limit=1`).catch((e) => { console.error(`store tracker: couldn't look at the ${what}`, (e as Error).message); return null; });
    if (!r?.ok) { if (r) console.error(`store tracker: Discord said ${r.status} looking at the ${what}`); return false; }
    const newest = Array.isArray(r.data) ? (r.data as unknown as { id: string }[])[0]?.id : undefined;
    return isNewer(newest, last, st.seasonStarts[0]);
  };
  if (await newerThan(st.auditChannelId, st.lastMessageId, "audit log")) return true;
  // one more cheap look for a newer use reply (a channel the bot can't read, or no uses table, never makes a run)
  return Boolean(st.usesChannelId && (await usesTableExists().catch(() => false)) && (await newerThan(st.usesChannelId, st.lastUseMessageId, "uses channel")));
}

/** One league's run (the cron, and /storetracker after it sets up). `syncedAt`: the league's last EA sync (undefined: always check the season).
 *  `pre`: the saved state the cron already read: when there's nothing to do the run ends before taking the lock (which writes the settings). */
export async function syncStoreTracker(slug: string, syncedAt?: string | null, o: { deadline?: number; pre?: StoreTrackerState } = {}): Promise<string> {
  try {
    const lg = await leagueBySlug(slug);
    const pre = activeTracker(o.pre || (lg ? readStoreTracker(lg) : null));
    if (!lg || !pre) return "The store tracker isn't set up (/storetracker).";
    const guildId = lg ? discordOf(lg)?.guildId : undefined;
    const canRun = Boolean(guildId && (!pre.guildId || pre.guildId === guildId));
    if (o.pre && !(await needsRun(pre, syncedAt, new Date(), canRun)) && !(canRun && (await catalogDue(pre, lg)))) return "Store tracker: nothing new.";
    return await withLeagueLock(lg.id, "storetracker", BUSY, async () => {
      const fresh = await leagueBySlug(slug);
      const st = activeTracker(fresh ? readStoreTracker(fresh) : null);
      if (!fresh || !st) return "The store tracker isn't set up (/storetracker).";
      return runTracker({ lg: fresh, st, data: () => getLeagueData(slug), syncedAt, now: new Date(), deadline: Math.min(o.deadline ?? Infinity, Date.now() + RUN_MS) });
    }, { unread: LOCK_UNREAD });
  } catch (e) {
    console.error(`store tracker ${slug} failed`, e);
    return `Store tracker failed: ${(e as Error).message}`;
  }
}

/** Does a new catalog need the chart or the guide? False when the catalog can't be read (neither would be drawn from it). */
async function catalogDue(st: StoreTrackerState, lg: LinkedLeague): Promise<boolean> {
  const loaded = await loadCatalog(lg.id);
  if (!loaded.ok) return false;
  return catalogChanged(st, loaded) || (Boolean(st.infoChannelId) && infoDue(st, lg, new Date(), undefined, loaded.catalog));
}

/**
 * After an admin saves the store (api/leagues/[slug]/store/catalog): the guide is brought up to date and the current season's chart is
 * marked to be drawn again (the next cron run does it). Under the tracker's lock; when a run is already going, the next cron run sees
 * the changed catalog by itself (noteCatalog, infoDue). Nothing happens for a league without the store channels. May throw: the caller runs it in the background.
 */
export async function refreshStoreGuide(slug: string): Promise<string> {
  const lg = await leagueBySlug(slug);
  if (!lg || !activeTracker(readStoreTracker(lg))) return "no store channels";
  return withLeagueLock(lg.id, "storetracker", BUSY, async () => {
    const fresh = await leagueBySlug(slug);
    const st = activeTracker(fresh ? readStoreTracker(fresh) : null);
    const guildId = fresh ? discordOf(fresh)?.guildId : undefined;
    if (!fresh || !st || !guildId || (st.guildId && st.guildId !== guildId)) return "no store channels";
    const save = makeSaver(st, (mutate) => updateLeagueSettings(fresh.id, mutate));
    const now = new Date(), current = seasonOf(now, st.seasonStarts);
    if (current >= 1) st.dirty = [...new Set([...(st.dirty || []), current])].sort((a, b) => a - b);
    // a new catalog is worth a try right away, even while an earlier failed post is being waited out
    delete st.infoRetryAt;
    // inside the save route's 60 s: a post not started by then goes up on the next cron run
    const notes = await guideStep(st, fresh, await loadCatalog(fresh.id), now, save, Date.now() + REFRESH_MS);
    await save();
    return notes.join("; ") || "nothing to change";
  }, { unread: LOCK_UNREAD });
}

/** Holiday redemptions' part of the cron (redemptions/cron.ts) goes first and takes at most this much of the run. */
const REDEMPTION_MS = 60_000;

/** The 15-minute cron: redeemed items for every league, then every league with the tracker on, inside one overall deadline. */
export async function storeTrackerCron(db: typeof supabaseAdmin = supabaseAdmin,
  follow?: (o: { deadline: number; client: typeof supabaseAdmin }) => Promise<Record<string, string>>): Promise<Record<string, string>> {
  const deadline = Date.now() + CRON_MS;
  const out: Record<string, string> = {};
  // redemptions: the check against Madden and the posts after the close and use-by dates, for any league, with or without the store tracker (src/lib/redemptions/cron.ts)
  try {
    const { redemptionCron } = await import("@/lib/redemptions/cron");
    Object.assign(out, await redemptionCron({ deadline: Math.min(deadline, Date.now() + REDEMPTION_MS) }));
  } catch (e) { console.error("redemptions cron failed", e); }
  const { data, error } = await db().from("leagues").select("id, slug, last_synced_at, st:settings->storeTracker").not("settings->storeTracker", "is", null);
  if (error) throw new Error(`store tracker cron: couldn't list leagues: ${error.message}`);
  for (const lg of (data || []) as unknown as { id: string; slug: string; last_synced_at: string | null; st: StoreTrackerState | null }[]) {
    if (!activeTracker(lg.st)) continue;
    if (Date.now() >= deadline) { out[lg.slug] = "skipped (out of time; next run)"; continue; }
    out[lg.slug] = await syncStoreTracker(lg.slug, lg.last_synced_at || null, { deadline, pre: lg.st! });
    // applied store uses are compared with the synced ratings after each league sync (src/lib/store/verifyRun.ts); a league with nothing waiting costs one small read
    if (Date.now() < deadline) {
      try {
        const { verifyLeague } = await import("@/lib/store/verifyRun");
        const n = await verifyLeague({ id: lg.id, slug: lg.slug, lastSyncedAt: lg.last_synced_at || null, seasonStarts: lg.st!.seasonStarts || [], deadline });
        if (n) out[lg.slug] += ` Checked ${n} applied store use${n === 1 ? "" : "s"} against Madden.`;
      } catch (e) { console.error(`store verify ${lg.slug} failed`, e); }
    }
  }
  // waiting uses follow the players' ratings after a sync (src/lib/waitingUses.ts), in every league. After the checks above: what
  // one has just confirmed decides where a waiting use's numbers start
  try {
    Object.assign(out, await (follow ?? (await import("@/lib/waitingUses")).followCron)({ deadline, client: db }));
  } catch (e) { console.error("waiting uses: following the ratings failed", e); }
  return out;
}

// ---------- /storetracker ----------

const bit = (n: number) => BigInt(2) ** BigInt(n);
const VIEW = bit(10), SEND = bit(11), HISTORY = bit(16), EMBED = bit(14), ATTACH = bit(15);
const THREADS = bit(35) | bit(36) | bit(38); // create public/private threads, send in threads
type Overwrite = { id: string; type: number; allow: string; deny: string };

/**
 * #store-tracker is public and read-only (Nick, 2026-12-16: members use it to follow their own limits). These are the channel's own
 * overwrites, not a copy of the category's, so it shows even when the category is private: @everyone can view and read the history
 * but not send, start threads or post in them; the bot can view, send, attach files and embed links.
 * `lock` is botOnly()'s answer, which holds only the bits the bot has itself (Discord refuses an overwrite using a permission the bot lacks).
 * `small`: the fallback when Discord refuses that: @everyone view-only plus the bot.
 */
export function publicReadOnly(lock: Overwrite[], guildId: string, small = false): Overwrite[] {
  const bot = lock.find((o) => o.id !== guildId);
  const everyone = lock.find((o) => o.id === guildId);
  const can = bot ? BigInt(bot.allow) : ~BigInt(0); // what the bot holds
  if (small) {
    return [
      { id: guildId, type: 0, allow: String(VIEW | HISTORY), deny: String(SEND) },
      ...(bot ? [{ id: bot.id, type: 1, allow: String(VIEW | SEND), deny: "0" }] : []),
    ];
  }
  return [
    { id: guildId, type: 0, allow: String((VIEW | HISTORY) & can), deny: everyone?.deny ?? String((SEND | THREADS) & can) },
    ...(bot ? [{ id: bot.id, type: 1, allow: String((VIEW | SEND | ATTACH | EMBED) & can), deny: "0" }] : []),
  ];
}

/** What the channel set-up calls (replaceable in tests): Discord REST and the bot-only overwrites. */
export type StoreChannelDeps = { dc: typeof dc; lock: (guildId: string) => Promise<Overwrite[]> };
export const realChannelDeps: StoreChannelDeps = { dc, lock: async (guildId) => (await botOnly(guildId)) as Overwrite[] };

/** Sets a channel's overwrites to the public read-only lock (the full set, else the small one). Returns the reply when it can't. */
export async function lockTracker(guildId: string, channelId: string, name = TRACKER_CHANNEL_NAME, deps: StoreChannelDeps = realChannelDeps): Promise<string | null> {
  const lock = await deps.lock(guildId);
  let r = await deps.dc("PATCH", `/channels/${channelId}`, { permission_overwrites: publicReadOnly(lock, guildId) });
  if (!r.ok && r.status === 403) r = await deps.dc("PATCH", `/channels/${channelId}`, { permission_overwrites: publicReadOnly(lock, guildId, true) });
  return r.ok ? null : `I couldn't set #${name}'s permissions (Discord said ${r.status}); check that everyone can read it and only the bot can post.`;
}

export type Chan = { id: string; name: string; type: number; parent_id?: string | null; position?: number };

/** Is this the name of the admins' queue channel (either spelling)? */
const isQueueName = (name: string, names: readonly string[] = QUEUE_CHANNEL_NAMES) => names.includes(name.trim().toLowerCase());
/**
 * The admins' queue channel: the saved id while that channel still exists, else a text channel named like one of `names` anywhere in
 * the server (the name is distinctive, so the whole server is searched; the first by position when there are several). Never made, moved or locked.
 */
export function findQueueChannel(text: Chan[], savedId?: string, names: readonly string[] = QUEUE_CHANNEL_NAMES): Chan | undefined {
  const saved = savedId ? text.find((c) => c.id === savedId) : undefined;
  if (saved) return saved;
  return text.filter((c) => isQueueName(c.name, names)).sort((a, b) => (a.position ?? 0) - (b.position ?? 0) || (BigInt(a.id) < BigInt(b.id) ? -1 : 1))[0];
}

/** What /storetracker says about the admins' queue channel: found (left as it is) or not found (named, so it can be made). */
export function queueLine(queue: Chan | undefined): string {
  return queue
    ? `The admins' store queue is <#${queue.id}>: every new store use is posted there with Applied and Cancel buttons, and a line when a store request is flagged for an admin. I left its permissions and place as they are.`
    : `I couldn't find the admins' queue channel (#${QUEUE_CHANNEL_NAMES[0]}), so nothing is posted in Discord for the admins yet. Uses still work and the site's Store queue page (/admin/store) shows them. Make the channel (the bot needs to see and post in it) and run /storetracker again.`;
}

export type StorePlaced = { ok: true; categoryId: string; trackerId: string; purchasesId: string; completedId: string; infoId: string; /** Ids of channels adopted by name: saved so a later run still leaves their permissions alone. */ adoptedIds: string[]; lines: string[]; notes: string[] } | { ok: false; message: string };

/**
 * The Store category (Nick, 2026-12-16, phase 4): finds it by name (any case; made when missing), moves UnbelievaBoat's audit log and
 * #store-tracker into it, and makes #store-purchases there (public read-only like #store-tracker). The audit log is only moved: its
 * id and permissions stay (parent_id changes, lock_permissions false, nothing else is sent). #buy-items and #self-checkout stay where
 * they are. Running it again finds everything and makes or moves nothing.
 * The first thing Discord refuses (no Manage Channels) stops it: nothing after that is touched, and the message says what was already done.
 */
export async function placeStoreChannels(guildId: string, chans: Chan[], want: { audit: Chan; trackerId?: string; purchasesId?: string; completedId?: string; infoId?: string; adopted?: string[]; /** The admins' queue channel: never given a position here. */ queueId?: string }, deps: StoreChannelDeps = realChannelDeps): Promise<StorePlaced> {
  const text = chans.filter((c) => c.type === 0);
  const done: string[] = [];
  const stop = (what: string, r: { status: number; data: Record<string, unknown> }): StorePlaced => ({
    ok: false,
    message: `I couldn't ${what}: ${r.status === 403 ? "the bot needs the Manage Channels permission in this server" : `Discord said ${r.status}${r.data?.message ? ` (${String(r.data.message)})` : ""}`}. Nothing else was changed${done.length ? ` (already done: ${done.join("; ")})` : ""}.`,
  });

  // the category: by name, any case; the one that already holds our channels wins when there are several
  const cats = chans.filter((c) => c.type === 4 && c.name.toLowerCase() === STORE_CATEGORY_NAME.toLowerCase());
  let catId = (cats.find((c) => text.some((t) => t.parent_id === c.id && (t.id === want.audit.id || t.id === want.trackerId))) || cats[0])?.id;
  let catMade = false;
  if (!catId) {
    const r = await deps.dc("POST", `/guilds/${guildId}/channels`, { name: STORE_CATEGORY_NAME, type: 4 });
    if (!r.ok) return stop(`make the ${STORE_CATEGORY_NAME} category`, r);
    catId = String(r.data.id); catMade = true; done.push(`made the ${STORE_CATEGORY_NAME} category`);
  }
  const cat = catId;
  const auditParent = want.audit.parent_id || null; // where the audit log was before this run moves it
  const moved: string[] = [];
  /** Channels that came into the category in this run (moved in, or made): they have no place in it yet. */
  const arrivals: string[] = [];
  const move = async (c: Chan): Promise<StorePlaced | null> => {
    if ((c.parent_id || null) === cat) return null;
    const r = await deps.dc("PATCH", `/channels/${c.id}`, { parent_id: cat, lock_permissions: false }); // only where it sits: not the permissions, name or topic
    if (!r.ok) return stop(`move #${c.name} into the ${STORE_CATEGORY_NAME} category`, r);
    moved.push(`<#${c.id}>`); done.push(`moved #${c.name}`); arrivals.push(c.id);
    return null;
  };
  const notes: string[] = [];

  // the audit log (UnbelievaBoat's): moved only
  const movedAudit = await move(want.audit);
  if (movedAudit) return movedAudit;

  // #store-tracker: moved and re-locked when it exists, made here when not
  const createLocked = async (name: string, topic: string) => {
    const body = { name, type: 0, parent_id: cat, topic };
    const lock = await deps.lock(guildId);
    let r = await deps.dc("POST", `/guilds/${guildId}/channels`, { ...body, permission_overwrites: publicReadOnly(lock, guildId) });
    // never a create without overwrites: it would take the category's permissions, which may be private
    if (!r.ok && r.status === 403) r = await deps.dc("POST", `/guilds/${guildId}/channels`, { ...body, permission_overwrites: publicReadOnly(lock, guildId, true) });
    return r;
  };
  const made: string[] = [];
  // a channel we know (its id is saved) is ours: it gets the public read-only overwrites. One only found by name may be someone's own
  // (or made by hand): it is adopted (moved into the category) and its permissions are left alone, but only when it sits in the Store
  // category or beside the audit log; a same-named channel anywhere else is not ours and is left alone (a new one is made).
  const adopted: string[] = [], adoptedIds = new Set(want.adopted || []);
  let tracker = want.trackerId ? text.find((c) => c.id === want.trackerId) : undefined;
  const trackerKnown = Boolean(tracker) && !adoptedIds.has(tracker!.id);
  tracker ||= text.find((c) => c.name === TRACKER_CHANNEL_NAME && (c.parent_id || null) === cat) || text.find((c) => c.name === TRACKER_CHANNEL_NAME && (c.parent_id || null) === auditParent);
  let trackerId: string;
  if (tracker) {
    const m = await move(tracker);
    if (m) return m;
    if (trackerKnown) {
      const bad = await lockTracker(guildId, tracker.id, TRACKER_CHANNEL_NAME, deps);
      if (bad) notes.push(bad);
    } else { adoptedIds.add(tracker.id); if (!want.adopted?.includes(tracker.id)) adopted.push(`#${tracker.name}`); }
    trackerId = tracker.id;
  } else {
    const r = await createLocked(TRACKER_CHANNEL_NAME, "Each member's store purchases per season, counted from the store audit log. Posted and updated by the bot; everyone can read it.");
    if (!r.ok) return stop(`make #${TRACKER_CHANNEL_NAME} (it needs Manage Channels, and the permissions it gives)`, r);
    trackerId = String(r.data.id); made.push(`<#${trackerId}>`); done.push(`made #${TRACKER_CHANNEL_NAME}`); arrivals.push(trackerId);
  }

  // #store-purchases: every purchase and use made through the new store is announced here
  let purchases = want.purchasesId ? text.find((c) => c.id === want.purchasesId) : undefined;
  const purchasesKnown = Boolean(purchases) && !adoptedIds.has(purchases!.id);
  purchases ||= text.find((c) => c.name === PURCHASES_CHANNEL_NAME && (c.parent_id || null) === cat) || text.find((c) => c.name === PURCHASES_CHANNEL_NAME && (c.parent_id || null) === auditParent);
  let purchasesId: string;
  if (purchases) {
    const m = await move(purchases);
    if (m) return m;
    if (purchasesKnown) {
      const bad = await lockTracker(guildId, purchases.id, PURCHASES_CHANNEL_NAME, deps);
      if (bad) notes.push(bad);
    } else { adoptedIds.add(purchases.id); if (!want.adopted?.includes(purchases.id)) adopted.push(`#${purchases.name}`); }
    purchasesId = purchases.id;
  } else {
    const r = await createLocked(PURCHASES_CHANNEL_NAME, "Every store purchase and use made on the site or with /store. Posted by the bot; everyone can read it.");
    if (!r.ok) return stop(`make #${PURCHASES_CHANNEL_NAME} (it needs Manage Channels, and the permissions it gives)`, r);
    purchasesId = String(r.data.id); made.push(`<#${purchasesId}>`); done.push(`made #${PURCHASES_CHANNEL_NAME}`); arrivals.push(purchasesId);
  }

  // #store-completed: where the bot says an admin applied a use (tagging the member). Public read-only like #store-purchases. Found by saved id (ours: locked
  // again), else by name only inside the Store category (then adopted: moved nowhere, permissions left alone); a same-named channel elsewhere is not ours.
  let completed = want.completedId ? text.find((c) => c.id === want.completedId) : undefined;
  const completedKnown = Boolean(completed) && !adoptedIds.has(completed!.id);
  completed ||= text.find((c) => c.name === COMPLETED_CHANNEL_NAME && (c.parent_id || null) === cat);
  let completedId: string;
  if (completed) {
    const m = await move(completed);
    if (m) return m;
    if (completedKnown) {
      const bad = await lockTracker(guildId, completed.id, COMPLETED_CHANNEL_NAME, deps);
      if (bad) notes.push(bad);
    } else { adoptedIds.add(completed.id); if (!want.adopted?.includes(completed.id)) adopted.push(`#${completed.name}`); }
    completedId = completed.id;
  } else {
    const r = await createLocked(COMPLETED_CHANNEL_NAME, "Each store use an admin has applied, with the member tagged, and whether Madden shows it after the next sync. Posted by the bot; everyone can read it.");
    if (!r.ok) return stop(`make #${COMPLETED_CHANNEL_NAME} (it needs Manage Channels, and the permissions it gives)`, r);
    completedId = String(r.data.id); made.push(`<#${completedId}>`); done.push(`made #${COMPLETED_CHANNEL_NAME}`); arrivals.push(completedId);
  }

  // #store-guide: the guide (the catalog, the OTA rules, the allowed ratings, the text rules), first in the category. Found by saved id, or by name (#store-guide) only when it already sits in the Store category (then adopted, permissions left alone). A channel named plain "store" is never touched: a server may already have its own.
  let guide = want.infoId ? text.find((c) => c.id === want.infoId && c.name.toLowerCase() !== "store") : undefined;
  const guideKnown = Boolean(guide) && !adoptedIds.has(guide!.id);
  guide ||= text.find((c) => c.name.toLowerCase() === INFO_CHANNEL_NAME && (c.parent_id || null) === cat);
  let infoId: string, infoMade = false;
  if (guide) {
    const m = await move(guide);
    if (m) return m;
    if (guideKnown) {
      const bad = await lockTracker(guildId, guide.id, INFO_CHANNEL_NAME, deps);
      if (bad) notes.push(bad);
    } else { adoptedIds.add(guide.id); if (!want.adopted?.includes(guide.id)) adopted.push(`#${guide.name}`); }
    infoId = guide.id;
  } else {
    const r = await createLocked(INFO_CHANNEL_NAME, "How the store works: every item with its price and limit, the OTA rules, the season rating caps and the ratings an OTA can raise. Posted and kept up to date by the bot; everyone can read it.");
    if (!r.ok) return stop(`make #${INFO_CHANNEL_NAME} (it needs Manage Channels, and the permissions it gives)`, r);
    infoId = String(r.data.id); infoMade = true; made.push(`<#${infoId}>`); arrivals.push(infoId);
  }

  // #store-guide goes first in the category. Only the channels of this category are given positions (nothing outside it is reordered), keeping
  // the order they already had; the ones that arrived in this run follow. Nothing is sent when it is already first.
  // A channel named "store" is some other channel of the server's (not ours): it is never given a position either.
  const inCat = chans.filter((c) => c.type !== 4 && c.id !== infoId && !arrivals.includes(c.id) && (c.parent_id || null) === cat && c.name.toLowerCase() !== "store" && c.id !== want.queueId && !isQueueName(c.name))
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0) || (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
  const infoAt = guide?.position;
  const alreadyFirst = arrivals.length === 0 && infoAt != null && inCat.every((c) => (c.position ?? 0) > infoAt);
  if (!alreadyFirst) {
    const order = [infoId, ...inCat.map((c) => c.id), ...arrivals.filter((id) => id !== infoId)];
    const known = [...inCat.map((c) => c.position), guide?.position].filter((p): p is number => typeof p === "number");
    const base = known.length ? Math.min(...known) : 0;
    const r = await deps.dc("PATCH", `/guilds/${guildId}/channels`, order.map((id, i) => ({ id, position: base + i })));
    if (!r.ok) notes.push(`I couldn't put <#${infoId}> at the top of the category (Discord said ${r.status}); drag it up by hand.`);
  }

  const lines = [
    `Store category: <#${cat}> (${catMade ? "made" : "already there"}).`,
    moved.length ? `Moved ${moved.join(" and ")} into it (permissions unchanged).` : "",
    adopted.length ? `Adopted existing ${adopted.join(" and ")} (found by name): moved into the category if it wasn't there; its permissions are left as they are, so check that everyone can read it and only the bot posts.` : "",
    made.length ? `Made ${made.join(" and ")} there; everyone can read, only the bot posts.` : "",
    `The store guide is <#${infoId}>, first in the category (${infoMade ? "made" : "already there"}).`,
    `Every purchase and use made on the site or with /store is announced in <#${purchasesId}>; <#${completedId}> says when an admin has applied a use (tagging the member) and whether Madden shows it after the next sync. UnbelievaBoat's own store purchases are in <#${want.audit.id}>. #buy-items and #self-checkout were left where they are.`,
  ].filter(Boolean);
  return { ok: true, categoryId: cat, trackerId, purchasesId, completedId, infoId, adoptedIds: [...adoptedIds].filter((id) => id === trackerId || id === purchasesId || id === completedId || id === infoId), lines, notes };
}

/** /storetracker: find the audit log, make #store-tracker beside it, and count everything from season 1. `remove` takes the tracker down (the saved purchases and the season dates stay). */
export async function storeTrackerCmd(slug: string, opts: { channelId?: string; remove?: boolean } = {}): Promise<string> {
  const lg = await leagueBySlug(slug);
  if (!lg) return "This league isn't linked to a Discord server (/link).";
  const guildId = discordOf(lg)?.guildId;
  if (!guildId) return "This league isn't linked to a Discord server yet (an admin runs /link there).";
  return withLeagueLock(lg.id, "storetracker", BUSY, async () => {
    const fresh = (await leagueBySlug(slug)) || lg;
    const old = readStoreTracker(fresh);
    if (opts.remove) {
      const on = activeTracker(old);
      if (!on) return "The store tracker isn't set up.";
      const del = await dc("DELETE", `/channels/${on.trackerChannelId}`).catch((e) => ({ ok: false, status: 0, data: { message: (e as Error).message } as Record<string, unknown> }));
      const gone = del.ok || del.status === 404;
      const r = await updateLeagueSettings(fresh.id, (s) => { s.storeTracker = offState(on); return s; });
      if (!r.ok) return `Couldn't turn the store tracker off: ${r.error}${gone ? " (the channel was deleted)" : ""}`;
      return gone
        ? "Store tracker removed (#store-tracker and its charts). The purchases already counted and the season dates are kept; run /storetracker again to bring it back."
        : `Store tracker turned off, but I couldn't delete <#${on.trackerChannelId}> (Discord said ${del.status}${del.data?.message ? `: ${String(del.data.message)}` : ""}); delete it by hand. The purchases already counted and the season dates are kept.`;
    }

    const list = await dc("GET", `/guilds/${guildId}/channels`);
    if (!list.ok) return `Discord said ${list.status} listing the server's channels.`;
    const chans = (Array.isArray(list.data) ? list.data : []) as unknown as Chan[];
    const text = chans.filter((c) => c.type === 0);
    // channels are found by name anywhere in the server (the store channels may move to their own category); a saved id is kept while that channel exists
    const savedAudit = !opts.channelId && old && (!old.guildId || old.guildId === guildId) ? text.find((c) => c.id === old.auditChannelId) : undefined;
    const audit = opts.channelId ? text.find((c) => c.id === opts.channelId) : savedAudit || text.find((c) => c.name.toLowerCase() === AUDIT_CHANNEL_NAME);
    if (!audit) return opts.channelId ? "I can't find that channel in this server." : `I can't find a #${AUDIT_CHANNEL_NAME} channel. Run /storetracker again with \`channel:\` set to UnbelievaBoat's store log.`;

    const here = old && (!old.guildId || old.guildId === guildId) ? old : null; // channel ids from another server mean nothing here
    const on = activeTracker(here);
    // the admins' hidden queue channel is Nick's own: found, never made, moved or locked
    const queue = findQueueChannel(text, here?.queueChannelId);
    // the Store category, with the audit log and #store-tracker moved into it and #store-purchases made there; stops (changing nothing more) when Discord refuses
    const placed = await placeStoreChannels(guildId, chans, { audit, trackerId: on ? text.find((c) => c.id === on.trackerChannelId)?.id : undefined, purchasesId: here?.purchasesChannelId, completedId: here?.completedChannelId, infoId: here?.infoChannelId, adopted: here?.adoptedChannelIds, queueId: queue?.id });
    if (!placed.ok) return placed.message;
    const trackerId = placed.trackerId;
    const notes = placed.notes;

    // the same log in the same server keeps its place in the log and the chart messages; the season dates and EA year always carry over
    const savedUses = here?.usesChannelId ? text.find((c) => c.id === here.usesChannelId) : undefined;
    const uses = savedUses || text.find((c) => USES_CHANNEL_RE.test(c.name));
    const sameUses = Boolean(uses && here && here.usesChannelId === uses.id);
    const same = Boolean(here && here.auditChannelId === audit.id);
    const sameChannel = same && here!.trackerChannelId === trackerId && !here!.off;
    const st: Active = {
      guildId, auditChannelId: audit.id, trackerChannelId: trackerId, purchasesChannelId: placed.purchasesId, completedChannelId: placed.completedId, infoChannelId: placed.infoId,
      // the guide's posts stay (and are edited) while its channel is the same one
      ...(here?.infoChannelId === placed.infoId && here.infoMessageIds ? { infoMessageIds: here.infoMessageIds } : {}), ...(here?.infoChannelId === placed.infoId && here.infoHashes ? { infoHashes: here.infoHashes } : {}),
      ...(queue ? { queueChannelId: queue.id } : {}),
      ...(placed.adoptedIds.length || queue ? { adoptedChannelIds: [...placed.adoptedIds, ...(queue ? [queue.id] : [])] } : {}), categoryId: placed.categoryId,
      seasonStarts: old?.seasonStarts?.length ? old.seasonStarts : [...DEFAULT_SEASON_STARTS],
      ...(old?.eaYear != null ? { eaYear: old.eaYear } : {}), ...(old?.eaCheckedAt ? { eaCheckedAt: old.eaCheckedAt } : {}), ...(old?.names ? { names: old.names } : {}),
      ...(sameChannel && here!.rosterV ? { rosterV: here!.rosterV } : {}), ...(sameChannel && here!.rosterHash ? { rosterHash: here!.rosterHash } : {}), ...(sameChannel && here!.rosterTries ? { rosterTries: here!.rosterTries } : {}),
      ...(same && here!.lastMessageId ? { lastMessageId: here!.lastMessageId } : {}), ...(same && here!.caughtUp ? { caughtUp: true } : {}),
      ...(uses ? { usesChannelId: uses.id } : {}), ...(sameUses && here!.lastUseMessageId ? { lastUseMessageId: here!.lastUseMessageId } : {}), ...(sameUses && here!.usesCaughtUp ? { usesCaughtUp: true } : {}),
      ...(sameChannel && here!.drawnWithUses ? { drawnWithUses: true } : {}),
      charts: sameChannel ? here!.charts : {}, ...(sameChannel && here!.dirty ? { dirty: here!.dirty } : {}),
    };
    const saved = await updateLeagueSettings(fresh.id, (s) => { s.storeTracker = st; return s; });
    if (!saved.ok) return `Couldn't save the store tracker's settings: ${saved.error}`;
    const lgNow = { ...fresh, settings: { ...fresh.settings, storeTracker: st } };
    const res = await runTracker({ lg: lgNow, st, data: () => getLeagueData(slug), syncedAt: undefined, now: new Date(), deadline: Date.now() + RUN_MS });
    return [
      `Store tracker is on: <#${trackerId}>, reading <#${audit.id}> (everyone can read it, only the bot posts).`,
      ...placed.lines,
      ...notes,
      queueLine(queue),
      uses ? `Counting uses from <#${uses.id}> (UnbelievaBoat's /item use replies); limits are judged on uses.` : `I can't find a #self-checkout channel, so uses aren't counted yet (the charts count purchases). Run /storetracker again once the bot can see it.`,
      `Seasons start ${st.seasonStarts.map((s, i) => `S${i + 1} ${s.slice(0, 10)}`).join(", ")} (midnight Eastern). It counts purchases ("buy item" lines) and updates the current season's chart every 15 minutes when something new comes in.`,
      res,
    ].filter(Boolean).join("\n");
  }, { unread: LOCK_UNREAD }).catch((e) => { console.error("storetracker command failed", e); return `Store tracker failed: ${(e as Error).message}`; });
}

/** For tests. */
export const _test = { findQueueChannel, queueLine, placeStoreChannels, lockTracker, publicReadOnly, chartText, makeSaver, readNew, readNewUses, applyDrawMode, isNewer, usesLookupDue, findUsesChannel, CHART_TITLE, chartsToDraw, offState, applyRoster, ROSTER_VERSION, markDirty, membersFor, markDegradedDraw, DEGRADED_HASH, readLogs, noteCatalog, catalogChanged };
