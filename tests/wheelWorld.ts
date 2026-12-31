// The wheel tests' world: the real database adapters over a small in-memory client (with the rules migration 0037 adds, which
// wheelSql.test.ts checks against the real SQL), a Discord that keeps its messages and can fail on demand, and the three commands.
// Not a test file. No network, no database; every id and name is made up.
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { wheelCmd, type WheelCmdDeps, type WheelInteraction } from "../src/lib/discord/wheelCommands";
import { leftoverPosts, postEvent, postWheelFlip, postWheelReward, type PostDeps } from "../src/lib/discord/redemptionTracker";
import { cancelRedemption } from "../src/lib/redemptions/actions";
import { redemptionCron, type CronDeps } from "../src/lib/redemptions/cron";
import { grantQueueDb, grantUseDb, loadEvents, redemptionDb, redemptionPostDb } from "../src/lib/redemptions/db";
import { afterPickCancelled } from "../src/lib/redemptions/hooks";
import { cancelGrantUse } from "../src/lib/redemptions/queue";
import type { RedemptionChannels } from "../src/lib/redemptions/types";
import { useGrant, type UseGrantInput } from "../src/lib/redemptions/use";
import { postWheel, updateWheel, type WheelDb } from "../src/lib/redemptions/wheelActions";
import { wheelDb } from "../src/lib/redemptions/wheelDb";
import type { SeasonNow } from "../src/lib/redemptions/wheel";
import type { PlayerInfo } from "../src/lib/store/eligibility";

export const LEAGUE = "league-a";
export const ADMIN = "100000000000000009";
export const ME = "100000000000000001";
export const YOU = "100000000000000002";
const BOT = "900000000000000099";
export const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const WHEEL = uuid(100), BIG = uuid(101), SMALL = uuid(102), STEROID = uuid(103), OTA = uuid(104);
export const SPECIAL = uuid(1), SPECIAL_OPTION = uuid(2), SPECIAL_ITEM = uuid(3);

export type Row = Record<string, unknown>;
export type DbFault = (table: string, op: "select" | "insert" | "update" | "delete" | "rpc", cols: string) => { code: string; message: string } | null | undefined;

/** Supabase's query builder, as far as these reads and writes use it, over rows in memory. */
export function fakeClient(tables: Record<string, Row[]>, fault: { now: DbFault | null }, now: () => Date) {
  let ids = 500;
  const from = (table: string) => {
    const rows = (tables[table] ??= []);
    const tests: ((r: Row) => boolean)[] = [];
    let change: Row | null = null, added: Row | null = null, removing = false, window: [number, number] | null = null, cols = "";
    const sorts: { col: string; asc: boolean }[] = [];
    const run = () => {
      const op = added ? "insert" : change ? "update" : removing ? "delete" : "select";
      const broke = fault.now?.(table, op, cols);
      if (broke) return { data: null, count: null, error: broke };
      if (added) {
        const row: Row = { id: uuid(++ids), status: table === "redemption_uses" ? "pending" : "active", needs_review: false, redeemed_at: now().toISOString(), log_message_id: null, flip: null, queue_message_id: null, completed_message_id: null, ...structuredClone(added) };
        if (table === "redemptions") {
          const event = tables.redemption_events.find((e) => e.id === row.event_id)!;
          if (!event.published_at) return { data: null, count: null, error: { code: "RD001", message: "draft" } };
          if (event.kind === "wheel" && !row.assigned_by) return { data: null, count: null, error: { code: "RD002", message: "admin only" } };
          if (rows.some((r) => r.status === "active" && r.event_id === row.event_id && r.discord_user_id === row.discord_user_id)) return { data: null, count: null, error: { code: "23505", message: "duplicate" } };
        }
        rows.push(row);
        return { data: null, count: null, error: null };
      }
      let hit = rows.filter((r) => tests.every((t) => t(r)));
      if (removing) for (const r of hit) rows.splice(rows.indexOf(r), 1);
      if (change) hit.forEach((r) => Object.assign(r, structuredClone(change!)));
      for (const s of [...sorts].reverse()) hit = [...hit].sort((a, b) => String(a[s.col] ?? "").localeCompare(String(b[s.col] ?? "")) * (s.asc ? 1 : -1));
      if (window) hit = hit.slice(window[0], window[1] + 1);
      // as the real database: no more than 1,000 rows come back to one read
      return { data: structuredClone(hit.slice(0, 1000)), count: hit.length, error: null };
    };
    const q = {
      select: (list?: string) => { cols = list ?? ""; return q; },
      insert: (row: Row) => { added = row; return q; },
      update: (patch: Row) => { change = patch; return q; },
      delete: () => { removing = true; return q; },
      eq: (col: string, v: unknown) => { tests.push((r) => (r[col] && typeof r[col] === "object" ? isDeepStrictEqual(r[col], JSON.parse(String(v))) : r[col] === v)); return q; },
      neq: (col: string, v: unknown) => { tests.push((r) => r[col] !== v); return q; },
      is: (col: string, v: unknown) => { tests.push((r) => (r[col] ?? null) === v); return q; },
      in: (col: string, list: unknown[]) => { tests.push((r) => list.includes(r[col])); return q; },
      not: (col: string) => { tests.push((r) => r[col] != null); return q; },
      lte: (col: string, v: string) => { tests.push((r) => String(r[col] ?? "") <= v); return q; },
      order: (col: string, o?: { ascending?: boolean }) => { sorts.push({ col, asc: o?.ascending !== false }); return q; },
      range: (a: number, b: number) => { window = [a, b]; return q; },
      limit: (n: number) => { window = [0, n - 1]; return q; },
      maybeSingle: async () => { const r = run(); return { data: r.data?.[0] ?? null, error: r.error }; },
      then: (done: (x: ReturnType<typeof run>) => unknown) => Promise.resolve(run()).then(done),
    };
    return q;
  };
  const rpc = async (name: string, a: Record<string, unknown>) => {
    const broke = fault.now?.(name, "rpc", "");
    if (broke) return { data: null, error: broke };
    const picked = (id: unknown) => tables.redemptions.some((r) => r.event_id === id);
    if (name === "redemption_unpublish_event") {
      if (picked(a.p_event)) return { data: "redeemed", error: null };
      Object.assign(tables.redemption_events.find((e) => e.id === a.p_event)!, { published_at: null });
      return { data: "ok", error: null };
    }
    assert.equal(name, "redemption_save_wheel");
    let event = tables.redemption_events.find((e) => e.id === a.p_event && e.kind === "wheel");
    if (a.p_event && !event) return { data: { status: "not_found" }, error: null };
    if (event && a.p_options && picked(event.id)) return { data: { status: "locked" }, error: null };
    const moved = Boolean(event) && event!.use_by_week !== a.p_week;
    if (moved && event!.use_by != null) return { data: { status: "closed" }, error: null };
    if (moved && event!.published_at && a.p_season == null) return { data: { status: "changed" }, error: null };
    // 0038 (wheelCapsSql.test.ts checks the real one): the caps of a posted wheel stay
    if (event?.published_at && a.p_caps != null && a.p_caps !== Boolean(event.apply_rating_caps)) return { data: { status: "caps_locked" }, error: null };
    if (!event) {
      event = { league_id: a.p_league, id: uuid(++ids), kind: "wheel", opens_at: now().toISOString(), closes_at: now().toISOString(), use_by: null, published_at: null, info_message_ids: null, redemption_options: [] };
      tables.redemption_events.push(event);
    } else if (moved) Object.assign(event, { use_by_season: a.p_season ?? event.use_by_season });
    Object.assign(event, { title: a.p_title, use_by_week: a.p_week, apply_rating_caps: a.p_caps ?? event.apply_rating_caps ?? false });
    if (a.p_options) {
      event.redemption_options = (a.p_options as { label: string; roll_min: number; roll_max: number; items: Row[] }[]).map((o, n) => ({
        id: uuid(++ids), position: n + 1, label: o.label, roll_min: o.roll_min, roll_max: o.roll_max,
        redemption_option_items: o.items.map((i, m) => ({ id: uuid(++ids), position: m + 1, ...i })),
      }));
    }
    return { data: { status: "ok", id: event.id }, error: null };
  };
  return () => ({ from, rpc }) as never;
}

export const item = (id: string, position: number, grant_key: string, label: string, qty: number) => ({ id, position, grant_key, label, qty, special: null });
export const wheelRow = (over: Row = {}): Row => ({
  league_id: LEAGUE, id: WHEEL, kind: "wheel", title: "Spin Night", opens_at: "2026-12-01T00:00:00.000Z", closes_at: "2026-12-01T00:00:00.000Z", use_by: null,
  use_by_week: 10, use_by_season: null, published_at: null, info_message_ids: null,
  redemption_options: [
    { id: BIG, position: 1, label: "Jackpot", roll_min: 1, roll_max: 10, redemption_option_items: [item(STEROID, 1, "steroid", "Steroid", 2)] },
    { id: SMALL, position: 2, label: "Consolation", roll_min: 11, roll_max: 20, redemption_option_items: [item(OTA, 1, "ota_xl", "OTA-XL", 1)] },
  ],
  ...over,
});
export const specialRow = (over: Row = {}): Row => ({
  league_id: LEAGUE, id: SPECIAL, kind: "special", title: "Draft Day", opens_at: "2026-12-01T00:00:00.000Z", closes_at: "2027-01-08T00:00:00.000Z", use_by: null,
  published_at: "2026-12-01T00:00:00.000Z", info_message_ids: null,
  redemption_options: [{ id: SPECIAL_OPTION, position: 1, label: "Option A", redemption_option_items: [item(SPECIAL_ITEM, 1, "steroid", "Steroid", 2)] }],
  ...over,
});

type Msg = { channel: string; content: string; timestamp: string; author?: string };
/** How a Discord call goes wrong: a status, "throw" (no answer, nothing arrived) or "arrives" (a post lands, then no answer). */
export type Failure = number | "throw" | "arrives";

export function fakeDiscord(now: () => Date = () => new Date()) {
  const messages = new Map<string, Msg>();
  const calls: { method: string; path: string }[] = [];
  let next = 7000000000000;
  const rules: { method: string; channel: string; how: Failure }[] = [];
  const reply = (status: number, data: unknown = {}) => ({ ok: status >= 200 && status < 300, status, data: data as Row });
  const dc = async (method: string, path: string, body?: unknown) => {
    calls.push({ method, path });
    const channel = /^\/channels\/([^/?]+)/.exec(path)?.[1] ?? "";
    const rule = rules.find((r) => (r.method === method || r.method === "*") && (r.channel === channel || r.channel === "*"));
    if (rule && rule.how !== "arrives") {
      if (rule.how === "throw") throw new Error("Discord didn't answer");
      return reply(rule.how);
    }
    if (path === "/users/@me") return reply(200, { id: BOT });
    if (/\/messages\?limit=\d+$/.test(path)) return reply(200, [...messages].filter(([, m]) => m.channel === channel).reverse().map(([id, m]) => ({ id, content: m.content, timestamp: m.timestamp, author: { id: m.author ?? BOT } })));
    const id = /\/messages\/([^/]+)$/.exec(path)?.[1] ?? "";
    if (method === "POST") {
      const made = String(++next);
      messages.set(made, { channel, content: (body as { content: string }).content, timestamp: now().toISOString() });
      if (rule?.how === "arrives") throw new Error("Discord didn't answer");
      return reply(200, { id: made });
    }
    if (messages.get(id)?.channel !== channel) return reply(404);
    if (method === "DELETE") messages.delete(id);
    else if (method === "PATCH") messages.set(id, { ...messages.get(id)!, content: (body as { content: string }).content });
    return reply(200);
  };
  const inChannel = (channel: string) => [...messages].filter(([, m]) => m.channel === channel).map(([id, m]) => ({ id, ...m }));
  return {
    dc, messages, calls, inChannel,
    /** A message someone else typed. */
    say: (channel: string, content: string, author: string) => { messages.set(String(++next), { channel, content, author, timestamp: now().toISOString() }); },
    fail: (method: string, channel: string, how: Failure) => { rules.push({ method, channel, how }); },
    heal: () => { rules.length = 0; },
  };
}

export const CFG: RedemptionChannels = {
  guildId: "900000000000000001", infoChannelId: "C-info", logChannelId: "C-log", trackerChannelId: "C-track", completedChannelId: "C-done", queueChannelId: "C-queue",
};

export const player = (id: number, pos: string, dev = 0): PlayerInfo => ({ id, name: `Player ${id}`, pos, dev, ratings: { AWR: 90, CAT: 98, SPD: 80 } });
export const ROSTER = [player(1, "WR"), player(2, "QB")];
export const roster = () => new Map(ROSTER.map((p) => [p.id, p] as const));

export const interaction = (name: string, options: Record<string, unknown>, focused?: string): WheelInteraction => ({
  member: { user: { id: ADMIN }, roles: [] }, guild_id: CFG.guildId,
  data: { name, options: Object.entries(options).map(([n, value]) => ({ name: n, value, ...(n === focused ? { focused: true } : {}) })) },
});

/** `posted`: the wheel is already live, for season 2027's Week 10. */
export function world(o: { events?: Row[]; posted?: boolean; cfg?: RedemptionChannels | null; season?: SeasonNow | null } = {}) {
  const clock = { at: new Date("2026-12-10T12:00:00.000Z") };
  const now = () => clock.at;
  const events = o.events ?? [wheelRow(o.posted === false ? {} : { published_at: "2026-12-02T00:00:00.000Z", use_by_season: 2027 })];
  const tables: Record<string, Row[]> = { redemption_events: events, redemptions: [], redemption_uses: [], store_uses: [], leagues: [{ id: LEAGUE, slug: "test", last_synced_at: null, starts: [], settings: {} }] };
  const fault: { now: DbFault | null } = { now: null };
  const client = fakeClient(tables, fault, now);
  const discord = fakeDiscord(now);
  const logs: string[] = [];
  let turn: Promise<unknown> = Promise.resolve();
  const state: { season: SeasonNow | null; data: "ok" | "none" | "throw" } = { season: o.season === undefined ? { year: 2027, stage: 1, week: 3 } : o.season, data: "ok" };
  const cfg = o.cfg === undefined ? CFG : o.cfg;
  const settings = { value: {} as Record<string, unknown> };
  const posts: PostDeps = {
    leftovers: (leagueId, change) => leftoverPosts(leagueId, change, async (_l, mutate) => {
      const next = mutate(structuredClone(settings.value));
      if (next) settings.value = next;
      return { ok: true, changed: Boolean(next), settings: settings.value };
    }),
    channels: async () => (cfg ? { slug: "test", name: "Test League", cfg } : null),
    draw: async () => ({ data: Buffer.alloc(10), filename: "redemption.png", contentType: "image/png" }),
    db: () => redemptionPostDb(LEAGUE, client),
    dc: discord.dc as PostDeps["dc"],
    // one run at a time, as the league's posting lock keeps them
    serial: (_l, work) => { const next = turn.then(work); turn = next.catch(() => {}); return next; },
    base: "https://example.test",
    now,
    log: (m) => logs.push(m),
  };
  // store_locks, in memory: one holder per member (the adapters' own lock goes to the real database)
  const held = new Map<string, string>();
  const locks = {
    lock: async (id: string, request: string) => { if (held.has(id)) return "busy" as const; held.set(id, request); return "ok" as const; },
    unlock: async (id: string, request: string) => { if (held.get(id) === request) held.delete(id); },
  };
  const db: WheelDb = { ...wheelDb(LEAGUE, client), ...locks };
  const rdb = { ...redemptionDb(LEAGUE, client), ...locks };
  const useDb = { ...grantUseDb(LEAGUE, client), ...locks, pending: async () => [], applied: async () => [] };
  const cmdDeps: WheelCmdDeps = {
    isAdmin: async () => true,
    db: async () => db,
    events: () => loadEvents(LEAGUE, {}, client),
    linked: async () => true,
    now,
    season: async () => (state.data === "ok" ? state.season : null),
    assigned: (leagueId, eventId, discordId, by) => postWheelReward(leagueId, eventId, discordId, by, posts),
    flipped: (leagueId, redemptionId, by) => postWheelFlip(leagueId, redemptionId, by, posts),
  };
  const run = (name: string, options: Record<string, unknown>) => wheelCmd({ id: LEAGUE, slug: "test" }, interaction(name, options), cmdDeps);
  const season = () => cmdDeps.season("test");
  /** An admin saves the wheel's title and week on the site. */
  const edit = (useByWeek: number, title = "Spin Night") => updateWheel(db, WHEEL, { title, useByWeek }, ADMIN, season);
  const assign = (member = ME, options: Record<string, unknown> = { reward: BIG }) => run("wheelassign", { user: member, ...options });
  const double = (member = ME) => run("wheeldouble", { user: member });
  const bust = (member = ME) => run("wheelbust", { user: member });
  const picks = (member = ME) => tables.redemptions.filter((r) => r.discord_user_id === member);
  const active = (member = ME) => picks(member).find((r) => r.status === "active");
  let n = 0;
  /** The member uses one of an item of their reward on their WR. */
  const use = (over: Partial<UseGrantInput> = {}) => useGrant(useDb, now, {
    discordId: ME, eventId: WHEEL, optionItemId: STEROID, requestId: uuid(900 + ++n), players: [{ id: 1 }], choice: "thp", roster: roster(), starts: [],
    season: state.data === "ok" ? state.season : null, ...over, // as site.ts passes it
  });
  /** An admin cancels a waiting use (the queue's Cancel). */
  const cancelUse = (messageId: string) => cancelGrantUse({ db: grantQueueDb(LEAGUE, client), now }, { requestId: messageId.replace("grant:", ""), by: ADMIN });
  /** An admin cancels the reward on the site. */
  const cancel = async (member = ME) => {
    const id = String(active(member)!.id);
    const r = await cancelRedemption(rdb, now(), { redemptionId: id, by: ADMIN, requestId: uuid(800 + ++n) });
    if (r.ok) await afterPickCancelled({ leagueId: LEAGUE, redemptionId: id, by: ADMIN }, posts);
    return r;
  };
  const post = async (eventId = String(tables.redemption_events[0].id)) => {
    const r = await postWheel(db, now(), state.season, { eventId, by: ADMIN });
    if (r.ok) await postEvent(LEAGUE, r.id, posts);
    return r;
  };
  const cronDeps: CronDeps = {
    client,
    data: async () => {
      if (state.data === "throw") throw new Error("storage is down");
      return state.data === "none" || !state.season ? null : { players: [], season: state.season };
    },
    season: async () => {
      if (state.data === "throw") throw new Error("storage is down");
      return state.data === "ok" ? state.season : null;
    },
    posts, now, log: (m) => logs.push(m),
  };
  const cron = () => redemptionCron({ deadline: now().getTime() + 60_000 }, cronDeps);
  const event = (id = WHEEL) => tables.redemption_events.find((e) => e.id === id)!;
  const tracker = () => discord.inChannel("C-track").map((m) => m.content).join("\n");
  const logLines = () => discord.inChannel("C-log").map((m) => m.content);
  return { clock, now, tables, client, fault, discord, logs, state, posts, db, rdb, useDb, cmdDeps, run, assign, double, bust, picks, active, use, cancelUse, cancel, post, cron, cronDeps, event, tracker, logLines, settings, locks, season, edit };
}
