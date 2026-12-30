// A made-up league for the activity payout tests (the admin tab and #activity-payouts): the real database adapter over a small
// in-memory client with the table's unique keys, and a fake UnbelievaBoat. No network, no database; every id and name is made up.
import assert from "node:assert/strict";
import { getPayouts, postPayouts, type PayoutDeps, type PayoutView } from "../../src/lib/activityPayouts/api";
import { payoutDb } from "../../src/lib/activityPayouts/db";
import type { Sent } from "../../src/lib/activityPayouts/pay";
import type { Member, Rates } from "../../src/lib/activityPayouts/rules";
import type { ActivityState } from "../../src/lib/discord/activity";
import type { LeagueData } from "../../src/lib/league/types";
import { usesTickets } from "../../src/lib/tickets";

export const LEAGUE = "league-a", SLUG = "tst";

export type Row = Record<string, unknown>;

// ---------- the database ----------

/** `bucket`: what a user can have one row in (the season, for activity_payouts). */
export function fakeClient(o: { missing?: boolean; broken?: boolean; bucket?: (r: Row) => string } = {}) {
  const bucket = o.bucket ?? ((r: Row) => String(r.season));
  const rows: Row[] = [];
  let ids = 0;
  const failure = o.missing ? { code: "PGRST205", message: "no table" } : o.broken ? { code: "57014", message: "timeout" } : null;
  const clashes = (row: Row, others: Row[]) => row.status !== "superseded" && others.some((r) => r !== row && r.status !== "superseded" && r.league_id === row.league_id && bucket(r) === bucket(row)
    && (r.user_key === row.user_key || (row.discord_user_id != null && r.discord_user_id === row.discord_user_id)));
  const from = () => {
    const tests: ((r: Row) => boolean)[] = [];
    let change: Row | null = null, added: Row | null = null;
    const run = () => {
      if (failure) return { data: null, error: failure };
      if (added) {
        if (clashes(added, rows)) return { data: null, error: { code: "23505", message: "duplicate" } };
        const row = { id: `p${++ids}`, move_id: null, error: null, paid_at: null, paid_by: null, ...structuredClone(added) };
        rows.push(row);
        return { data: [structuredClone(row)], error: null };
      }
      const hit = rows.filter((r) => tests.every((t) => t(r)));
      if (change) {
        if (hit.some((r) => clashes({ ...r, ...change }, rows.filter((x) => x !== r)))) return { data: null, error: { code: "23505", message: "duplicate" } };
        hit.forEach((r) => Object.assign(r, structuredClone(change!)));
      }
      return { data: structuredClone(hit), error: null };
    };
    // answers on a later turn, as the network would, so two requests really overlap
    const later = <T,>(v: () => T) => new Promise<T>((r) => setImmediate(() => r(v())));
    const q = {
      select: () => q,
      insert: (r: Row) => { added = r; return q; },
      update: (p: Row) => { change = p; return q; },
      eq: (col: string, v: unknown) => { tests.push((r) => r[col] === v); return q; },
      is: (col: string, v: unknown) => { tests.push((r) => (r[col] ?? null) === v); return q; },
      order: () => q,
      range: () => q,
      single: () => later(() => { const r = run(); return { data: r.data?.[0] ?? null, error: r.error }; }),
      then: (ok: (v: unknown) => unknown, no?: (e: unknown) => unknown) => later(run).then(ok, no),
    };
    return q;
  };
  return { rows, client: () => ({ from }) as never };
}

// ---------- the league ----------

export const team = (id: number, abbr: string, user: string) => ({ id, abbr, user, city: abbr, name: abbr });
/** Weeks 0.. of the regular season: each entry is team id -> [user, "P" | "M"]. */
export function state(weeks: Record<number, [string, "P" | "M"]>[], season = 2027): ActivityState {
  return {
    categoryId: "cat", channelId: "ch", season, start: "1:0",
    games: Object.fromEntries(weeks.map((w, i) => [String(100 + i), { wk: `1:${i}`, how: "played" as const, by: Object.fromEntries(Object.entries(w).map(([t, [u, s]]) => [t, { u, s }])) }])),
    wrapped: weeks.map((_, i) => `1:${i}`),
  };
}
export const league = (over: Partial<LeagueData["season"]> = {}, teams = [team(1, "AAA", "Alpha"), team(2, "BBB", "Bravo"), team(3, "CCC", "")]) =>
  ({ season: { year: 2027, stage: 2, week: 1, title: "Offseason", secsSinceAdvance: null, ...over }, teams, games: [], weeks: [], players: [] }) as unknown as LeagueData;

/** Alpha misses 3 (on two teams), Bravo none. */
export const season2027 = () => state([
  { 1: ["Alpha", "M"], 2: ["Bravo", "P"] },
  { 1: ["Alpha", "M"], 2: ["Bravo", "P"] },
  { 3: ["Alpha", "M"], 2: ["Bravo", "P"] },
  { 3: ["Alpha", "P"] },
]);

export const member = (n: number, tag: string, linked = true): Member => ({ userId: `user-${n}`, tags: [tag], discordId: linked ? `discord-${n}` : null, discordName: linked ? `disc${n}` : "" });

export type Call = { userId: string; discordId: string; amount: number; season: number; reason: string };
export function world(o: { st?: ActivityState; d?: LeagueData; members?: Member[]; missing?: boolean; broken?: boolean; noWallet?: boolean; settings?: Record<string, unknown> } = {}) {
  const db = fakeClient(o);
  const w = {
    st: o.st ?? season2027(), d: o.d ?? league(), settings: o.settings ?? {}, rows: db.rows, calls: [] as Call[], admin: true,
    time: new Date("2027-03-01T12:00:00.000Z"), noWallet: Boolean(o.noWallet),
    /** Storage can't be asked, so `d` is only a copy from before. */
    stale: false, noData: false,
    /** A top-up holds the lock. waits: how often one was waited for. */
    held: false, waits: 0,
    answer: (async () => ({ ok: true, id: 7 })) as () => Promise<Sent>,
  };
  const deps: PayoutDeps = {
    viewer: async () => ({ userId: "admin-1", leagueId: LEAGUE }),
    isAdmin: async () => w.admin,
    adminName: async () => "Commish",
    league: async () => ({ st: w.st, d: w.noData ? null : w.d, settings: w.settings, confirmed: !w.stale }),
    members: async () => o.members ?? [member(1, "alpha"), member(2, "bravo")],
    db: payoutDb(db.client),
    wallet: async () => (w.noWallet ? null : { guildId: "guild", field: "cash" }),
    send: async (a) => {
      assert.equal(w.rows.find((r) => r.discord_user_id === a.discordId && r.season === a.season)?.status, "paying", "the row is claimed before UnbelievaBoat is called");
      w.calls.push(a);
      return w.answer();
    },
    // the real rule, over this world's settings; noWallet is a league storeWalletConfig has nothing for
    usesTickets: (slug) => usesTickets(slug, { wallet: async () => (w.noWallet ? null : {}), league: async () => ({ settings: w.settings }) }),
    saveRates: async (_l, rates: Rates) => { w.settings = { ...w.settings, activityPayout: rates }; return null; },
    saveStreak: async (_l, cfg) => { w.settings = { ...w.settings, activityStreakBonus: cfg }; return null; },
    saveChannel: async (_l, on) => { w.settings = { ...w.settings, activityPayoutPosting: on }; return null; },
    // one at a time, as the league's lock is: a second asker is told it's busy
    lock: async (_l, busy, fn) => {
      if (w.held) return busy;
      w.held = true;
      try { return await fn(); }
      finally { w.held = false; }
    },
    sleep: async () => { w.waits++; await new Promise((done) => setTimeout(done, 5)); },
    saveMark: async (_l, edit) => { edit(w.st); return null; },
    removeChannel: async () => ({}),
    now: () => w.time,
  };
  const view = async (season?: number) => {
    const r = await getPayouts(SLUG, season == null ? null : String(season), deps);
    assert.equal(r.status, 200, String(r.body.error));
    return r.body as unknown as PayoutView;
  };
  const row = async (name: string, season?: number) => (await view(season)).rows.find((r) => r.name === name)!;
  const pay = async (key: string, expect: number, kind: "pay" | "difference" = "pay", season = 2027) => postPayouts(SLUG, { op: "pay", season, key, kind, expect }, deps);
  const mark = async (key: string, expect: number, season = 2027) => postPayouts(SLUG, { op: "mark", season, key, expect }, deps);
  return { w, deps, view, row, pay, mark };
}
