// A made-up league for the weekly bonus tests (the Activity tab and the news post): the real database adapter over the small
// in-memory client, a fake UnbelievaBoat, and syncs that move the league a week at a time. Every id and name is made up.
import assert from "node:assert/strict";
import { getBonuses, postBonuses, type BonusDeps, type BonusView } from "../../src/lib/activityPayouts/bonusApi";
import { bonusDb } from "../../src/lib/activityPayouts/bonusDb";
import type { BonusKind } from "../../src/lib/activityPayouts/bonusRules";
import type { Sent } from "../../src/lib/activityPayouts/pay";
import type { Member } from "../../src/lib/activityPayouts/rules";
import { noteAdvance, type ActivityState } from "../../src/lib/discord/activity";
import type { LeagueData } from "../../src/lib/league/types";
import { fakeClient, LEAGUE, league, member, SLUG, type Call, type team } from "./payoutWorld";

export type Week = Record<number, [string, "P" | "M"]>;
export const CLEAN: Week = { 1: ["Alpha", "P"], 2: ["Bravo", "P"] };

/** Wrapped weeks ("stage:week"), each a list of games. */
export function season(weeks: Record<string, ["played" | "forced" | "missed" | "unknown" | "disconnect", Week][]>, over: Partial<ActivityState> = {}): ActivityState {
  let id = 100;
  const games: ActivityState["games"] = {};
  for (const [wk, list] of Object.entries(weeks)) {
    for (const [how, by] of list) games[String(id++)] = { wk, how, by: Object.fromEntries(Object.entries(by).map(([t, [u, s]]) => [t, { u, s }])) };
  }
  return { categoryId: "cat", channelId: "ch", season: 2027, start: "1:0", games, wrapped: Object.keys(weeks), ...over };
}
export const inSeason = (week: number, teams?: ReturnType<typeof team>[]) => league({ stage: 1, week }, teams);

/** Mondays and Thursdays at 9 pm Eastern. 2027-09-06 is a Monday, so its advance is 01:00Z on the 7th. */
export const MON_THU = { days: [1, 4], time: "21:00" };
export const scheduled = { activityAdvanceSchedule: MON_THU };
export const at = (day: number, hour: number) => `2027-09-${String(day).padStart(2, "0")}T${String(hour).padStart(2, "0")}:00:00.000Z`;
/** A sync that showed regular season week `week` (-1: the last preseason week). */
const shows = (week: number, pulledAt: string) => ({ ...inSeason(week), ...(week < 0 ? { season: { year: 2027, stage: 0, week: 3, title: "Preseason", secsSinceAdvance: null } } : {}), pulledAt }) as LeagueData;
export const syncs = (st: ActivityState, list: [number, string][], schedule: typeof MON_THU | null = MON_THU) => { for (const [week, when] of list) noteAdvance(st, shows(week, when), schedule); return st; };
/** Week 0 starts on Monday night, on schedule. */
export const started = (): [number, string][] => [[-1, at(6, 21)], [-1, at(7, 0)], [0, at(7, 3)]];
/** A clean week 0 that ended Tuesday, two days ahead of Thursday. */
export const flagged = () => syncs(season({ "1:0": [["played", CLEAN]] }), [...started(), [0, at(8, 0)], [1, at(8, 3)]]);

export function bonusWorld(o: { st?: ActivityState; d?: LeagueData; members?: Member[]; missing?: boolean; broken?: boolean; settings?: Record<string, unknown> } = {}) {
  const db = fakeClient({ ...o, bucket: (r) => `${r.season}|${r.week}` });
  const w = {
    st: o.st ?? season({ "1:0": [["played", CLEAN]] }), d: o.d ?? inSeason(1), settings: o.settings ?? ({} as Record<string, unknown>), rows: db.rows, calls: [] as Call[], admin: true,
    time: new Date("2027-10-01T12:00:00.000Z"), stale: false, tickets: true,
    /** Whether an early advance lock is held can't be checked. */
    unchecked: false,
    /** Someone else holds it. */
    held: false,
    answer: (async () => ({ ok: true, id: 7 })) as () => Promise<Sent>,
  };
  let answering = false;
  const deps: BonusDeps = {
    viewer: async () => ({ userId: "admin-1", leagueId: LEAGUE }),
    isAdmin: async () => w.admin,
    adminName: async () => "Commish",
    league: async () => ({ st: w.st, d: w.d, settings: w.settings, confirmed: !w.stale }),
    members: async () => o.members ?? [member(1, "alpha"), member(2, "bravo")],
    db: bonusDb(db.client),
    wallet: async () => ({ guildId: "guild", field: "cash" }),
    usesTickets: async () => w.tickets,
    // try once: whoever holds it, the other is told it's busy
    earlyLock: async (_l, busy, fn, unread) => {
      if (w.unchecked) return unread;
      if (w.held || answering) return busy;
      answering = true;
      try { return await fn(); } finally { answering = false; }
    },
    send: async (a) => {
      assert.ok(w.rows.some((r) => r.discord_user_id === a.discordId && r.status === "paying"), "the row is claimed before UnbelievaBoat is called");
      w.calls.push(a);
      return w.answer();
    },
    saveMark: async (_l, edit) => { edit(w.st); return null; },
    saveSetting: async (_l, key, value) => {
      w.settings = { ...w.settings, [key]: value };
      if (value == null) delete w.settings[key];
      return null;
    },
    now: () => w.time,
  };
  const view = async (s?: number) => {
    const r = await getBonuses(SLUG, s == null ? null : String(s), deps);
    assert.equal(r.status, 200, String(r.body.error));
    return r.body as unknown as BonusView;
  };
  const list = async (s?: number) => (await view(s)).events.map((e) => [e.week, e.kind] as const);
  const event = async (week: number, kind: BonusKind, s?: number) => (await view(s)).events.find((e) => e.week === week && e.kind === kind)!;
  const pay = (week: number, kind: BonusKind, key: string, expect: number, op: "pay" | "mark" = "pay") => postBonuses(SLUG, { op, season: 2027, week, kind, key, expect }, deps);
  const post = (input: Record<string, unknown>) => postBonuses(SLUG, input, deps);
  return { w, deps, view, list, event, pay, post };
}
