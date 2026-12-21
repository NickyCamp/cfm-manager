// What changed on one player between two syncs: individual ratings, traits and abilities.
// Pure. The sync worker saves it per sync (table player_changes, migration 0023), the Discord
// Transactions posts (txPosts.ts) print it, and the player page's Changes tab merges it with the
// transaction log (history.ts) into one timeline, so Discord and the site always agree.
import { RATING_KEYS } from "./ratings";
import type { Player } from "./types";
import { weekKey, weekOrder, type TxEvent, type TxWeek } from "./history";

/**
 * Ratings left out of the diff. Confidence moves with every game, so it would add a line to nearly every
 * sync and bury the rest. Discord has always left it out, and the site's Changes tab follows it.
 */
export const SKIP_RATINGS = new Set(["confRating"]);

/** A rating or trait that changed, by EA's key name (never by array index, so a later reorder can't corrupt saved history). */
export type KeyChange = { k: string; from: number; to: number };
/** An ability at a tier: gained (from null), lost (to null) or moved tier (both set). A tier EA left blank is "". */
export type AbilityChange = { title: string; from: string | null; to: string | null };
export type PlayerChange = { ratings: KeyChange[]; traits: KeyChange[]; abilities: AbilityChange[] };

export const hasChanges = (c: PlayerChange) => c.ratings.length > 0 || c.traits.length > 0 || c.abilities.length > 0;

const TRAIT_LABEL: Record<string, string> = {
  bigHitTrait: "Big Hitter", clutchTrait: "Clutch", coverBallTrait: "Covers Ball", dLBullRushTrait: "DL Bull Rush", dLSpinTrait: "DL Spin",
  dLSwimTrait: "DL Swim", dropOpenPassTrait: "Drops Open Passes", feetInBoundsTrait: "Feet In Bounds", fightForYardsTrait: "Fights For Yards",
  highMotorTrait: "High Motor", hPCatchTrait: "High-Point Catch", lBStyleTrait: "LB Style", penaltyTrait: "Penalty", playBallTrait: "Plays Ball",
  posCatchTrait: "Possession Catch", predictTrait: "Predictable", qBStyleTrait: "QB Style", sensePressureTrait: "Senses Pressure",
  sidelineCatchTrait: "Sideline Catch", stripBallTrait: "Strips Ball", throwAwayTrait: "Throws Ball Away", tightSpiralTrait: "Tight Spiral",
  yACCatchTrait: "YAC Catch",
};
/** "someNewThingTrait" → "Some New Thing" for any trait EA adds that isn't named above. */
export const traitLabel = (k: string) =>
  TRAIT_LABEL[k] || k.replace(/Trait$/, "").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^./, (c) => c.toUpperCase()).replace(/\b([A-Z]) (?=[A-Z]\b)/g, "$1");

/** A trait that only goes on or off (Madden stores true/false as 1/0), as opposed to a numeric one like a QB style. */
export const traitOnOff = (c: Pick<KeyChange, "from" | "to">) => (c.from === 0 || c.from === 1) && (c.to === 0 || c.to === 1);

/**
 * Ratings (in RATING_KEYS order), traits (in the new sync's trait order) and abilities (new ones and tier
 * changes in the new order, then lost ones) that differ between two builds of the same player.
 * Traits are matched by key: EA can add or reorder them between syncs.
 */
export function diffPlayer(a: Player, b: Player, prevTraitKeys: string[] = [], nextTraitKeys: string[] = []): PlayerChange {
  const out: PlayerChange = { ratings: [], traits: [], abilities: [] };
  if (a.ratings && b.ratings) {
    RATING_KEYS.forEach((k, i) => {
      const from = a.ratings![i], to = b.ratings![i];
      if (from == null || to == null || from === to || SKIP_RATINGS.has(k)) return;
      out.ratings.push({ k, from, to });
    });
  }
  if (a.traits && b.traits && prevTraitKeys.length && nextTraitKeys.length) {
    nextTraitKeys.forEach((k, i) => {
      const j = prevTraitKeys.indexOf(k);
      if (j < 0) return;
      const from = a.traits![j], to = b.traits![i];
      if (from == null || to == null || from === to) return;
      out.traits.push({ k, from, to });
    });
  }
  const was = new Map(a.abilities.map((x) => [x.title, x.tier])), now = new Map(b.abilities.map((x) => [x.title, x.tier]));
  for (const [title, tier] of now) {
    if (!was.has(title)) out.abilities.push({ title, from: null, to: tier });
    else if (was.get(title) !== tier) out.abilities.push({ title, from: was.get(title) as string, to: tier });
  }
  for (const [title, tier] of was) if (!now.has(title)) out.abilities.push({ title, from: tier, to: null });
  return out;
}

/** Sync time the way the Discord footers print it: "Dec 20, 9:14 PM ET". */
export const syncTime = (at: string) =>
  `${new Date(at).toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })} ET`;

// ---------- saved rows (table player_changes) ----------

/** One row of player_changes: everything that changed on one player in one sync. */
export type ChangeRow = {
  player_id: number;
  at: string; // the sync's pulledAt
  wk_year: number; wk_stage: number; wk_week: number; wk_title: string;
  ratings: KeyChange[]; traits: KeyChange[]; abilities: AbilityChange[];
};

type Synced = { pulledAt: string; season: { year: number; stage: number; week: number; title: string }; players: Player[]; traitKeys?: string[] };

/**
 * The rows to save for a sync: every player in both builds (rostered or not, so a player's own page shows
 * everything) with a rating, trait or ability change. `prev` must already be on the new team ids.
 * Nothing when there is no earlier sync or the pull is the same one.
 */
export function changeRows(prev: Synced | null, next: Synced): ChangeRow[] {
  if (!prev || prev.pulledAt === next.pulledAt) return [];
  const before = new Map(prev.players.filter((p) => !p.gone).map((p) => [p.id, p]));
  const { year, stage, week, title } = next.season;
  const rows: ChangeRow[] = [];
  for (const b of next.players) {
    const a = before.get(b.id);
    if (b.gone || !a) continue;
    const c = diffPlayer(a, b, prev.traitKeys || [], next.traitKeys || []);
    if (hasChanges(c)) rows.push({ player_id: b.id, at: next.pulledAt, wk_year: year, wk_stage: stage, wk_week: week, wk_title: title, ...c });
  }
  return rows;
}

/** A missing table by Postgres' or PostgREST's code alone (not by wording: a missing column reads the same). */
export const missingByCode = (e: { code?: string } | null | undefined) => e?.code === "42P01" || e?.code === "PGRST205";

// ---------- the player page's timeline ----------

export type TimelineItem =
  | ({ type: "rating" } & KeyChange)
  | ({ type: "trait" } & KeyChange)
  | ({ type: "ability" } & AbilityChange)
  | { type: "ovr"; from: number; to: number }
  | { type: "dev"; from: number; to: number }
  | { type: "position"; from: string; to: string };

/** Everything one sync detected (or, with `at` null, changes the log has no sync time for). */
export type TimelineGroup = { at: string | null; items: TimelineItem[] };
export type TimelineWeek = { key: string; wk: TxWeek; groups: TimelineGroup[] };

const ms = (at: string | null) => (at ? Date.parse(at) : NaN);

// ---------- by league year ----------

/** The league years a timeline has changes in, newest first. Years come from each week's own wk.year, never a calendar date (EA reuses ids and the league year isn't the calendar year). */
export const playerYears = (weeks: TimelineWeek[]): number[] => [...new Set(weeks.map((w) => w.wk.year))].sort((a, b) => b - a);

/** The year to show: the one asked for if the player has changes in it, otherwise the newest. Null when there are none. */
export function pickYear(years: number[], asked?: string | string[] | null): number | null {
  const s = Array.isArray(asked) ? asked[0] : asked;
  const n = s && /^\d{1,5}$/.test(s) ? Number(s) : NaN;
  return years.includes(n) ? n : years[0] ?? null;
}

/** Just one league year's weeks, in the order they came. */
export const weeksInYear = (weeks: TimelineWeek[], year: number): TimelineWeek[] => weeks.filter((w) => w.wk.year === year);

/**
 * What one league year came to: for each thing that moved, where it stood at the start of the year and where it
 * ended, as ordinary timeline items (so the page prints them like the log's own lines). Takes one year's weeks
 * (weeksInYear). Reads oldest first (league week, then sync time; a group with no time counts as earliest in its
 * week, since only older imported log entries lack one) and takes the first `from` and the last `to`.
 * Anything that ended where it started (up then back down, an ability gained then lost) is left out.
 * Overall, development and position come from the transaction log and ratings, traits and abilities from the saved
 * rows, so either can be missing for a year (a failed save loses that sync's detail) and the rest still reads.
 * Order: overall, development, position, ratings (biggest net move first), traits, abilities.
 */
export function yearSummary(weeks: TimelineWeek[]): TimelineItem[] {
  const first = new Map<string, TimelineItem>(), last = new Map<string, TimelineItem>(), order: string[] = [];
  const oldestFirst = [...weeks].sort((a, b) => weekOrder(a.wk) - weekOrder(b.wk));
  for (const w of oldestFirst) {
    const t = (at: string | null) => (Number.isNaN(ms(at)) ? -Infinity : ms(at));
    const groups = [...w.groups].sort((x, y) => (t(x.at) === t(y.at) ? 0 : t(x.at) < t(y.at) ? -1 : 1));
    for (const g of groups) {
      for (const it of g.items) {
        const key = it.type === "rating" || it.type === "trait" ? `${it.type}:${it.k}` : it.type === "ability" ? `ability:${it.title}` : it.type;
        if (!first.has(key)) { first.set(key, it); order.push(key); }
        last.set(key, it);
      }
    }
  }
  const net: TimelineItem[] = [];
  for (const key of order) {
    const a = first.get(key)!, b = last.get(key)!;
    if (a.type === "ability" && b.type === "ability") {
      if (a.from !== b.to) net.push({ type: "ability", title: a.title, from: a.from, to: b.to });
    } else if (a.type === "position" && b.type === "position") {
      if (a.from !== b.to) net.push({ type: "position", from: a.from, to: b.to });
    } else if (a.type !== "ability" && a.type !== "position" && b.type !== "ability" && b.type !== "position" && a.from !== b.to) {
      net.push({ ...b, from: a.from, to: b.to });
    }
  }
  const move = (x: TimelineItem) => (x.type === "rating" ? Math.abs(x.to - x.from) : 0);
  const rank: Record<TimelineItem["type"], number> = { ovr: 0, dev: 1, position: 2, rating: 3, trait: 4, ability: 5 };
  return net.map((x, i) => ({ x, i })).sort((p, q) => rank[p.x.type] - rank[q.x.type] || move(q.x) - move(p.x) || p.i - q.i).map((e) => e.x);
}

/**
 * One player's changes, newest league week first, newest sync first inside a week (a sync time the log
 * doesn't have goes last). Saved rows give ratings, traits and abilities; the transaction log gives the
 * overall, development and position changes, which it keeps as one entry per league week under the
 * first sync that saw them. Inside a sync: ratings (biggest move first), traits, abilities, then
 * overall, development, position.
 */
export function playerTimeline(playerId: number, rows: ChangeRow[], events: Pick<TxEvent, "kind" | "at" | "wk" | "p" | "change" | "move">[]): TimelineWeek[] {
  const weeks = new Map<string, { wk: TxWeek; groups: Map<string, { t: number; rank: Record<TimelineItem["type"], TimelineItem[]> }> }>();
  const group = (wk: TxWeek, at: string | null) => {
    const k = weekKey(wk);
    let w = weeks.get(k);
    if (!w) weeks.set(k, (w = { wk, groups: new Map() }));
    const t = ms(at), gk = Number.isNaN(t) ? "none" : String(t);
    let g = w.groups.get(gk);
    if (!g) w.groups.set(gk, (g = { t, rank: { rating: [], trait: [], ability: [], ovr: [], dev: [], position: [] } }));
    return g;
  };
  for (const r of rows) {
    if (r.player_id !== playerId) continue;
    const g = group({ year: r.wk_year, stage: r.wk_stage, week: r.wk_week, title: r.wk_title }, r.at);
    for (const x of r.ratings || []) g.rank.rating.push({ type: "rating", ...x });
    for (const x of r.traits || []) g.rank.trait.push({ type: "trait", ...x });
    for (const x of r.abilities || []) g.rank.ability.push({ type: "ability", ...x });
  }
  for (const e of events) {
    if (e.p !== playerId) continue;
    if (e.kind === "rating" && e.change) group(e.wk, e.at).rank.ovr.push({ type: "ovr", from: e.change[0], to: e.change[1] });
    else if (e.kind === "dev" && e.change) group(e.wk, e.at).rank.dev.push({ type: "dev", from: e.change[0], to: e.change[1] });
    else if (e.kind === "position" && e.move) group(e.wk, e.at).rank.position.push({ type: "position", from: e.move[0], to: e.move[1] });
  }
  const size = (x: TimelineItem) => (x.type === "rating" || x.type === "trait" ? Math.abs(x.to - x.from) : 0);
  return [...weeks.entries()]
    .sort(([, x], [, y]) => weekOrder(y.wk) - weekOrder(x.wk))
    .map(([key, w]) => ({
      key, wk: w.wk,
      groups: [...w.groups.values()]
        // newest first; a group with no time goes last
        .sort((x, y) => (Number.isNaN(x.t) ? 1 : 0) - (Number.isNaN(y.t) ? 1 : 0) || (Number.isNaN(x.t) ? 0 : y.t - x.t))
        .map((g): TimelineGroup => ({
          at: Number.isNaN(g.t) ? null : new Date(g.t).toISOString(),
          items: [
            ...[...g.rank.rating].sort((a, b) => size(b) - size(a)),
            ...g.rank.trait, ...g.rank.ability, ...g.rank.ovr, ...g.rank.dev, ...g.rank.position,
          ],
        })),
    }));
}
