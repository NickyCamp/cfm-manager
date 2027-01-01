// Builds the Trade Tool's data from a league (server side): every rostered player's cap
// numbers by season plus his trade grade, and every team's cap rows. Used by the Trade Tool
// page and by the Discord trade proposal, so both show the same numbers.
import type { LeagueData, Player } from "./types";
import { capSeason, committedByTeam, nextDraftYear, PROJECTION_YEARS } from "./derive";
import { bonusLeft, bonusShare, contractInput, contractLayout, isCapSet, leagueCap, projectedLeagueCap } from "./cap";
import { capFlags, capUnknown } from "./format";
import { projectPlayer } from "./projection";
import { screenBonusStart } from "./screenLine";
import { RATING_KEYS } from "./ratings";
import { draftOrder, roundOrder } from "./playoffs";
import { holdsPick, parsePickParam, playerValue, PHYSICAL, TRAIT_WEIGHTS, tradeGroup, type Pick, type TradePlayer, type TradeTeam } from "./tradeMath";

const IDX = new Map<string, number>(RATING_KEYS.map((k, i) => [k, i]));
const trait = (p: Player, key: string) => (key === "height" ? p.height : key === "weight" ? p.weight : p.ratings?.[IDX.get(key) ?? -1] ?? 0);

/** Percentile (0-100, ties share the middle rank) of v among sorted values. */
function pctOf(sorted: number[], v: number) {
  if (sorted.length <= 1) return 50;
  let lo = 0, hi = sorted.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (sorted[m] < v) lo = m + 1; else hi = m; }
  let top = lo;
  while (top < sorted.length && sorted[top] === v) top++;
  return (((lo + top - 1) / 2) / (sorted.length - 1)) * 100;
}

/**
 * Each player's user rating (UR, 1-99): his percentile among the league's players at his
 * position group on the group's weighted traits (TRAIT_WEIGHTS), each trait itself scored as a
 * percentile. Players without ratings (older data) fall back to OVR.
 */
export function gradePlayers(players: Player[]) {
  const out = new Map<number, { g: string; ur: number; phys: number }>();
  const byGroup = new Map<string, Player[]>();
  for (const p of players) {
    const g = tradeGroup(p.pos);
    if (!byGroup.has(g)) byGroup.set(g, []);
    byGroup.get(g)!.push(p);
  }
  for (const [g, ps] of byGroup) {
    const weights = Object.entries(TRAIT_WEIGHTS[g] || { ovr: 1 });
    const rated = ps.every((p) => p.ratings?.length);
    const keys = rated ? weights : [["ovr", 1] as [string, number]];
    const sorted = new Map(keys.map(([k]) => [k, ps.map((p) => (k === "ovr" ? p.ovr : trait(p, k))).sort((x, y) => x - y)]));
    const total = keys.reduce((s, [, w]) => s + w, 0);
    const comp = ps.map((p) => {
      let s = 0, phys = 0, physW = 0;
      for (const [k, w] of keys) {
        const pc = pctOf(sorted.get(k)!, k === "ovr" ? p.ovr : trait(p, k));
        s += w * pc;
        if (PHYSICAL.has(k)) { phys += w * pc; physW += w; }
      }
      return { p, c: s / total, phys: physW ? phys / physW : 0 };
    });
    const cs = comp.map((x) => x.c).sort((x, y) => x - y);
    for (const x of comp) out.set(x.p.id, { g, ur: Math.max(1, Math.min(99, Math.round(pctOf(cs, x.c)))), phys: Math.round(x.phys) });
  }
  return out;
}

const RATING = (k: string) => IDX.get(k) ?? -1;

/** owned: each team's picks from the pick tracker (pickLedgerLoad.ownedPicks); null = not tracked. */
export function buildTradeData(d: LeagueData, owned?: Map<number, { y: number; r: number; o: number }[]> | null) {
  const year = capSeason(d);
  const baseCap = leagueCap(d.teams);
  const years = Array.from({ length: PROJECTION_YEARS + 1 }, (_, i) => year + i);
  const firstDraft = nextDraftYear(d);
  const draftYears = [0, 1, 2].map((k) => firstDraft + k);

  const rostered = d.players.filter((p) => !p.gone && p.team);
  const grades = gradePlayers(rostered);
  const proj = new Map(rostered.map((p) => [p.id, projectPlayer(p, year, baseCap)]));
  const committed = committedByTeam(d, years, proj);
  const active = new Map<number, number>();
  const players: TradePlayer[] = [];
  for (const p of rostered) {
    const pr = proj.get(p.id)!;
    const c = p.contract;
    if (!p.ps) active.set(p.team, (active.get(p.team) || 0) + 1);
    // His bonus share in each season he's signed for: the deal's bonus spread over up to 5 seasons, never
    // more than what's left to charge (the penalty also covers void-year bonus after the deal ends). It runs
    // from an extension's first new year (cap.ts rule 4) only when that's known, from the league's log or a
    // recorded Madden screen (the screen wins where they disagree); a guess from the penalty keeps the spread
    // from signing. So does a restructured deal, whose money is mixed into EA's bonus.
    const L = Math.floor(c.length), el = L - c.yearsLeft;
    const ci = contractInput(p, baseCap);
    const logged = p.extension && p.extension.k < L ? contractLayout(ci, year).k : undefined;
    const known = p.restructure ? 0 : p.screen ? screenBonusStart(p.screen, logged) : logged;
    const k = known != null && known < L ? known : 0;
    const voidLeft = years.reduce((a, y) => a + (pr.dead[y] || 0), 0);
    let left = Math.max(0, c.releasePenalty - voidLeft);
    const hits = years.map((y) => Math.round(pr.hits[y] || 0));
    const bonus = years.map((y, i) => {
      const share = bonusShare(ci, L, k, el + i);
      if (!pr.hits[y] || share <= 0) return 0;
      const s = Math.min(share, hits[i], left);
      left -= s;
      return Math.round(s);
    });
    // All the bonus still to be charged: a trade leaves no more than this with the sender (the rest of the
    // penalty is guaranteed salary, which moves with the player). Counted past the seasons shown here, and
    // left open for a restructured deal (its penalty is taken as it was).
    const dead = years.map((y) => Math.round(pr.dead[y] || 0));
    const ub = p.restructure ? undefined : Math.round(Math.max(bonusLeft(ci, L, k, el), bonus.reduce((a, b) => a + b, 0) + voidLeft));
    const gr = grades.get(p.id)!;
    const base = { g: gr.g, ur: gr.ur, age: p.age, dev: p.dev, yl: c.yearsLeft, ps: p.ps };
    players.push({
      id: p.id, n: `${p.first} ${p.last}`, pos: p.pos, t: p.team, age: p.age, ovr: p.ovr, dev: p.dev, ps: p.ps,
      yl: c.yearsLeft, hits, bonus, dead, pen: c.releasePenalty, ub, len: c.length, sav: c.releaseSavings,
      g: gr.g, ur: gr.ur, v: Math.round(playerValue(base, hits[0] / baseCap) * 10) / 10,
      spd: p.ratings?.[RATING("speedRating")] ?? 0, acc: p.ratings?.[RATING("accelRating")] ?? 0, h: p.height, w: p.weight,
    });
  }

  const { slots: draftSlots, final: orderFinal } = teamDraftSlots(d, firstDraft);
  const teams: TradeTeam[] = [...d.teams].sort((a, b) => a.city.localeCompare(b.city)).map((t) => ({
    id: t.id, abbr: t.abbr, name: `${t.city} ${t.name}`, primary: t.primary, conf: t.conference, active: active.get(t.id) || 0,
    committed: committed.get(t.id)!, slot: draftSlots.get(t.id)?.[1] ?? 16, slots: draftSlots.get(t.id) ?? Array(8).fill(16),
    cap: years.map((y, i) => (i === 0 ? t.cap.room : capUnknown(t.cap) ? 0 : projectedLeagueCap(baseCap, year, y, d.knownCaps))),
    ...capFlags(t.cap),
    ...(owned ? { picks: (owned.get(t.id) || []).filter((k) => draftYears.includes(k.y)).map(({ y, r, o }) => ({ y, r, o })) } : {}),
  }));

  return { year, years, firstDraft, orderFinal, draftYears, capSet: years.map((y) => isCapSet(year, y, d.knownCaps)), players, teams };
}
export type TradeData = ReturnType<typeof buildTradeData>;

/**
 * Each team's spot in each round of the next draft: the same order as the league's Draft page
 * (playoffs.ts draftOrder: NFL rules, strength of schedule and tiebreakers; teams tied on record
 * keep round 1's order in every round, as Madden does). Nick, 2026-11-17: the trade tool had the Titans 9th while the Draft
 * page (and Madden) had them 8th; it used its own simpler order before. final = the Super Bowl has been
 * played. Once the draft has happened and no games are played yet, everyone sits mid-round.
 */
function teamDraftSlots(d: LeagueData, firstDraft: number): { slots: Map<number, number[]>; final: boolean } {
  const played = d.teams.some((t) => t.rec.w + t.rec.l + t.rec.t > 0);
  if (firstDraft > d.season.year + 1 && !played) return { slots: new Map(d.teams.map((t) => [t.id, Array(8).fill(16)])), final: false };
  const { slots: order } = draftOrder(d);
  const out = new Map<number, number[]>(d.teams.map((t) => [t.id, Array(8).fill(16)]));
  for (let r = 1; r <= 7; r++) roundOrder(order, r).forEach((x, i) => { const a = out.get(x.c.id); if (a) a[r] = i + 1; });
  const sb = d.games.find((g) => g.stage === 1 && g.week === 22 && g.final);
  return { slots: out, final: Boolean(sb) && firstDraft === d.season.year + 1 };
}

/** Parses the Trade Tool's query (?a=NYJ&b=PIT&pa=1,2&pb=3&ka=2028-1&kb=...) into sides. */
export function parseTrade(td: Pick2<TradeData, "teams" | "players">, q: Record<string, string | undefined>) {
  const ids = (s?: string) => (s || "").split(",").map(Number).filter((n) => n > 0);
  // "2028-1" automatic spot, "2028-1-12" #12 in the round, "2028-1-u" unknown; "…-PHI" another team's pick.
  // With the pick tracker on, a pick the team doesn't hold is dropped.
  const picks = (s: string | undefined, team: number | null) => {
    const t = td.teams.find((x) => x.id === team);
    const out: Pick[] = [];
    for (const x of (s || "").split(",")) {
      const k = parsePickParam(x, td.teams);
      if (k && k.o === team) delete k.o;
      if (!k || !holdsPick(t, k) || out.some((o) => o.y === k.y && o.r === k.r && o.o === k.o)) continue;
      out.push(k);
    }
    return out;
  };
  const a = td.teams.find((t) => t.abbr === q.a)?.id ?? null, b = td.teams.find((t) => t.abbr === q.b)?.id ?? null;
  const team = new Map(td.players.map((p) => [p.id, p.t]));
  return {
    a: { team: a, players: ids(q.pa).filter((id) => team.get(id) === a), picks: picks(q.ka, a) },
    b: { team: b, players: ids(q.pb).filter((id) => team.get(id) === b), picks: picks(q.kb, b) },
  };
}
type Pick2<T, K extends keyof T> = { [P in K]: T[P] };
