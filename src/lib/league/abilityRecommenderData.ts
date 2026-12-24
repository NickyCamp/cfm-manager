// Server-only builder for the Team Ability Stack Recommender.
// Computes per-slot eligibility (from abilities.ts / abilities-data.json), league
// statistical-leader benchmarks, ClutchTrait matchup counters, and league audit rules
// on the server, returning a slim payload to the interactive Client Component.

import { ABILITIES, abilityKey, archetypeScores, clutchTraitUrl, eligibleAbilitySlots, slotInfo, type Ability } from "./abilities";
import { auditAbilities, bannedReasonForPlayer, normAbility, parseAbilityRules, type AuditRules, type LimitRule } from "./audit";
import { seasonTotals, type Totals } from "./derive";
import { RATING_KEYS, RATING_SHORT } from "./ratings";
import type { LeagueData, Player, StatLine, Team } from "./types";
import type { PrevPlayer } from "./prevSeason";
import type { SeasonAbility, SeasonName } from "./seasonStats";
import type {
  CandidateAbility, CurrentViolation, LimitRuleInput, RecommenderPlayer, SchemeTag, Side, SlotCurrent, TeamAbilityPlanInput,
} from "./abilityRecommender";

export type CycleSeasonSnapshot = {
  year: number;
  lines: StatLine[];
  /** Optional archived abilities snapshot for that season (captured from 2028 onward). */
  abilities?: Record<string, SeasonAbility[]>;
  /** Optional archived player names/positions for players no longer on current rosters. */
  names?: Record<string, SeasonName>;
};

export type CycleLeagueSource = {
  slug: string;
  label: string;
  data: LeagueData;
  pastSeasons?: CycleSeasonSnapshot[];
};

const STAMINA_IDX = RATING_KEYS.indexOf("staminaRating");
const AWARENESS_IDX = RATING_KEYS.indexOf("awareRating");

const OFFENSE_POS = new Set(["QB", "HB", "FB", "WR", "TE", "LT", "LG", "C", "RG", "RT"]);
const SPECIAL_POS = new Set(["K", "P", "LS"]);
const sideOf = (pos: string): Side => (OFFENSE_POS.has(pos) ? "offense" : SPECIAL_POS.has(pos) ? "special" : "defense");

function cohortOf(pos: string): string {
  if (pos === "LEDG" || pos === "REDG" || pos === "LE" || pos === "RE") return "EDGE";
  if (pos === "LT" || pos === "LG" || pos === "C" || pos === "RG" || pos === "RT") return "OL";
  if (pos === "MIKE" || pos === "WILL" || pos === "SAM" || pos === "MLB" || pos === "LOLB" || pos === "ROLB") return "LB";
  if (pos === "FS" || pos === "SS") return "S";
  return pos;
}

const STARTER_SLOTS: Record<string, number> = {
  QB: 1, HB: 1, FB: 1, WR: 3, TE: 1, LT: 1, LG: 1, C: 1, RG: 1, RT: 1,
  LEDG: 1, REDG: 1, DT: 2, MIKE: 1, WILL: 1, SAM: 1, CB: 3, FS: 1, SS: 1, K: 1, P: 1,
};

// Positional leverage for allocating scarce 1-per-roster limited abilities & active X-Factors.
const POS_LEVERAGE: Record<string, number> = {
  QB: 1.25, LEDG: 1.2, REDG: 1.2, CB: 1.15, WR: 1.15, LT: 1.08, RT: 1.08,
  FS: 1.08, SS: 1.08, DT: 1.08, HB: 1.1, TE: 1.05, MIKE: 1.05, WILL: 1.02, SAM: 1.02,
  LG: 0.96, RG: 0.96, C: 0.96, FB: 0.45, K: 0.35, P: 0.3,
};

type ScoreTotals = Pick<
  Totals,
  "gp" | "py" | "ptd" | "pint" | "ry" | "rtd" | "rbt" | "rc" | "rcy" | "rctd" | "rcyac"
  | "tk" | "sk" | "int" | "pd" | "ff" | "fgm" | "xpm" | "pnt20" | "pntnet"
>;

function statScoreFor(cohort: string, t: ScoreTotals | undefined): number {
  if (!t || t.gp === 0) return 0;
  switch (cohort) {
    case "QB": return Math.max(0, t.py + t.ry * 1.2 + (t.ptd + t.rtd) * 50 - t.pint * 40);
    case "HB": return t.ry + t.rcy * 0.7 + (t.rtd + t.rctd) * 40 + t.rbt * 6;
    case "WR":
    case "TE": return t.rcy + t.rctd * 45 + t.rc * 3 + t.rcyac * 0.25;
    case "EDGE": return t.sk * 3.5 + t.ff * 2.5 + t.tk * 0.25 + t.int * 3;
    case "DT": return t.sk * 3.5 + t.ff * 2.5 + t.tk * 0.4;
    case "LB": return t.tk + t.sk * 8 + t.int * 22 + t.ff * 10 + t.pd * 4;
    case "CB": return t.int * 28 + t.pd * 6 + t.tk * 0.4;
    case "S": return t.int * 26 + t.pd * 6 + t.sk * 6 + t.tk * 0.6 + t.ff * 8;
    case "K": return t.fgm * 3 + t.xpm * 0.5;
    case "P": return t.pnt20 * 4 + t.pntnet * 0.05;
    default: return 0;
  }
}

function prevStatScoreFor(cohort: string, prev: PrevPlayer | undefined): number {
  if (!prev || !prev.n) return 0;
  const per = (k: keyof PrevPlayer["s"]) => (prev.s[k] || 0) / prev.n;
  switch (cohort) {
    case "QB": return Math.max(0, per("py") + per("ry") * 1.2 + (per("ptd") + per("td")) * 50 - per("pint") * 40);
    case "HB": return per("ry") + per("rcy") * 0.7 + per("td") * 40;
    case "WR":
    case "TE": return per("rcy") + per("td") * 45 + per("rc") * 3;
    case "EDGE":
    case "DT": return per("sk") * 3.5;
    case "LB": return per("sk") * 8;
    default: return 0;
  }
}

function shortStatLine(cohort: string, t: Totals | undefined): string | null {
  if (!t || t.gp === 0) return null;
  const fmt1 = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1));
  switch (cohort) {
    case "QB": return `${t.py.toLocaleString()} yds, ${t.ptd} TD${t.ry >= 100 ? `, ${t.ry} rush` : ""}`;
    case "HB": return `${t.ry.toLocaleString()} rush, ${t.rtd + t.rctd} TD`;
    case "WR":
    case "TE": return `${t.rcy.toLocaleString()} yds, ${t.rctd} TD`;
    case "EDGE":
    case "DT": return `${fmt1(t.sk)} sck, ${t.tk} tkl`;
    case "LB": return `${t.tk} tkl${t.sk ? `, ${fmt1(t.sk)} sck` : ""}${t.int ? `, ${t.int} INT` : ""}`;
    case "CB":
    case "S": return `${t.int} INT, ${t.pd} PD, ${t.tk} tkl`;
    default: return null;
  }
}

function leaderTag(cohort: string, p: Player, t: Totals | undefined): string {
  const shortName = `${p.first[0]}. ${p.last}`;
  if (!t || t.gp === 0) return `${shortName} (${p.ovr} OVR)`;
  const fmt1 = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1));
  switch (cohort) {
    case "QB": return `${shortName} (${t.py.toLocaleString()} yds, ${t.ptd} TD)`;
    case "HB": return `${shortName} (${t.ry.toLocaleString()} yds, ${t.rtd + t.rctd} TD)`;
    case "WR":
    case "TE": return `${shortName} (${t.rcy.toLocaleString()} yds, ${t.rctd} TD)`;
    case "EDGE":
    case "DT": return `${shortName} (${fmt1(t.sk)} sck)`;
    case "LB": return `${shortName} (${t.tk} tkl${t.sk ? `, ${fmt1(t.sk)} sck` : ""}${t.int ? `, ${t.int} INT` : ""})`;
    case "CB":
    case "S": return `${shortName} (${t.int} INT, ${t.pd} PD)`;
    default: return `${shortName} (${p.ovr} OVR)`;
  }
}

function deriveSchemeTags(a: Ability): SchemeTag[] {
  const tags = new Set<SchemeTag>();
  const text = `${a.title} ${(a.effects || []).join(" ")} ${(a.triggers || []).join(" ")}`.toLowerCase();

  // Offense tags
  if (/pass|throw|deadeye|gunslinger|fearless|gambit|bazooka|dots|route|catch|slot|deep|mid|short|acrobat|3rddown|doubleme|redzone|protector|allday|protected|setfeet|pocket|dashing|sideline|inside|matchup/.test(text)) {
    tags.add("pass");
  }
  if (/run|rush|tackle|truck|stiff|juke|spin|evasive|tank|balance|joystick|phenom|freight|truzz|bulldozer|bruiser|armbar|nasty|puller|postup|matador|vanguard|honorary|reachforit|leapfrog/.test(text)) {
    tags.add("run");
  }
  // Defense tags
  if (/zone|flatzone|midzone|deepinzone|deepoutzone|deepzone|lurker|lurkartist|pickartist|zonehawk|universalcoverage|acrobat|menace/.test(text)) {
    tags.add("zone");
  }
  if (/man|routeko|insideshade|outsideshade|onestepahead|benchpress|chuckout|shutdown|bottleneck|press|universalcoverage|ontheball|menace/.test(text)) {
    tags.add("man");
  }
  if (/blockingdef|edgethreat|doubleornothing|quickjump|passcommitted|underpressure|unpredictable|eltoro|bogo|instantrebate|interiorthreat|defensiverally|speedster|unstoppableforce|blitz|dualthreat|extracredit|nooutsiders|insidestuff|outmyway|rush/.test(text)) {
    tags.add("blitz");
  }
  return [...tags];
}

function matchLimitRule(title: string, rules: LimitRule[]): LimitRule | null {
  const t = normAbility(title);
  for (const r of rules) {
    for (const n of r.names) {
      const p = normAbility(n);
      if (p.endsWith("*") ? t.startsWith(p.slice(0, -1)) : p === t) return r;
    }
  }
  return null;
}

function totalsFromStatLines(lines: StatLine[]): Map<number, ScoreTotals> {
  const m = new Map<number, ScoreTotals>();
  const gamesByP = new Map<number, Set<number>>();
  for (const l of lines) {
    let t = m.get(l.p);
    if (!t) {
      t = {
        gp: 0, py: 0, ptd: 0, pint: 0,
        ry: 0, rtd: 0, rbt: 0,
        rc: 0, rcy: 0, rctd: 0, rcyac: 0,
        tk: 0, sk: 0, int: 0, pd: 0, ff: 0,
        fgm: 0, xpm: 0, pnt20: 0, pntnet: 0,
      };
      m.set(l.p, t);
      gamesByP.set(l.p, new Set());
    }
    const gs = gamesByP.get(l.p)!;
    if (!gs.has(l.g)) { gs.add(l.g); t.gp++; }
    t.py += l.py || 0; t.ptd += l.ptd || 0; t.pint += l.pint || 0;
    t.ry += l.ry || 0; t.rtd += l.rtd || 0; t.rbt += l.rbt || 0;
    t.rc += l.rc || 0; t.rcy += l.rcy || 0; t.rctd += l.rctd || 0; t.rcyac += l.rcyac || 0;
    t.tk += l.tk || 0; t.sk += l.sk || 0; t.int += l.int || 0; t.pd += l.pd || 0; t.ff += l.ff || 0;
    t.fgm += l.fgm || 0; t.xpm += l.xpm || 0; t.pnt20 += l.pnt20 || 0; t.pntnet += l.pntnet || 0;
  }
  return m;
}

function formatYearRange(years: number[]): string {
  const uniq = [...new Set(years)].sort((a, b) => a - b);
  if (!uniq.length) return "";
  if (uniq.length === 1) return String(uniq[0]);
  return `${uniq[0]}–${uniq[uniq.length - 1]}`;
}

export function buildTeamAbilityPlanInput(
  d: LeagueData,
  team: Team,
  slug: string,
  auditRules: AuditRules,
  cycleSources?: CycleLeagueSource[],
): TeamAbilityPlanInput {
  const parsed = parseAbilityRules(auditRules.abilities);
  const limitRuleInputs: LimitRuleInput[] = parsed.limited.map((r, i) => ({
    id: `lim-${i}`,
    label: r.label,
    keys: r.names.map((n) => abilityKey(n)),
    max: r.max,
    perSide: r.perSide,
  }));
  const limitByOrig = new Map(parsed.limited.map((r, i) => [r, limitRuleInputs[i]]));

  // Current audit violations on this team (banned + duplicate limited)
  const auditRes = auditAbilities(d, auditRules, team.id);
  const violations: CurrentViolation[] = auditRes.findings.map((f) => ({
    rule: f.rule,
    text: f.text.replace(/\*\*/g, ""),
    playerIds: f.players || [],
  }));

  // 1. Current league stats (for player stat lines) and opposing-team ability counts (for ClutchTrait matchup counters)
  const totals = seasonTotals(d);
  const activeLeague = d.players.filter((p) => !p.gone && p.team && !p.ps);

  const oppAbilityCount = new Map<string, number>();
  for (const p of activeLeague) {
    if (p.dev < 2 || p.team === team.id) continue;
    for (const a of p.abilities) {
      const k = abilityKey(a.title);
      oppAbilityCount.set(k, (oppAbilityCount.get(k) || 0) + 1);
    }
  }

  // 2. Build cycle-long, cross-league statistical-leader ability benchmarks per cohort
  const sources: CycleLeagueSource[] = cycleSources && cycleSources.length > 0
    ? (cycleSources.some((s) => s.slug === slug) ? cycleSources : [{ slug, label: slug.toUpperCase(), data: d }, ...cycleSources])
    : [{ slug, label: slug.toUpperCase(), data: d }];
  const multiLeague = sources.length > 1;

  type CohortSample = {
    sc: number;
    ovr: number;
    label: string;
    abilities: { title: string; tier: string }[];
    playerForBan?: Player;
  };
  const cohortPlayers = new Map<string, CohortSample[]>();
  const cohortAbilityCount = new Map<string, Map<string, number>>();
  const scopeParts: string[] = [];

  for (const src of sources) {
    const srcTotals = src.data === d ? totals : seasonTotals(src.data);
    const srcCurYear = src.data.season.year;
    const srcTeamById = new Map(src.data.teams.map((t) => [t.id, t]));
    const srcActive = src.data.players.filter((p) => !p.gone && p.team && !p.ps);
    const srcPlayerById = new Map(src.data.players.map((p) => [p.id, p]));

    const pastSnapshots = (src.pastSeasons || []).filter((ps) => ps.year !== srcCurYear && ps.lines.length > 0);
    const snapTotals = pastSnapshots.map((ps) => ({
      ps,
      age: Math.max(1, srcCurYear - ps.year),
      weight: srcCurYear - ps.year <= 1 ? 0.8 : srcCurYear - ps.year === 2 ? 0.55 : 0.4,
      totals: totalsFromStatLines(ps.lines),
    }));
    const hasPrevYearSnap = snapTotals.some((x) => x.ps.year === srcCurYear - 1);
    const hasPrevSummary = !hasPrevYearSnap && Boolean(src.data.prevSeason?.players);

    const yearsUsed = [srcCurYear, ...snapTotals.map((x) => x.ps.year), ...(hasPrevSummary && src.data.prevSeason ? [src.data.prevSeason.year] : [])];
    scopeParts.push(`${src.label} (${formatYearRange(yearsUsed)})`);

    // 2a. Archived seasons that captured their own exact abilities snapshot (2028+ going forward):
    //     score each season's top producers directly against the exact abilities they had that year.
    for (const st of snapTotals) {
      if (!st.ps.abilities || !Object.keys(st.ps.abilities).length) continue;
      for (const [pidStr, abs] of Object.entries(st.ps.abilities)) {
        if (!abs.length) continue;
        const pid = Number(pidStr);
        const curP = srcPlayerById.get(pid);
        const nm = st.ps.names?.[pidStr];
        const pos = curP?.pos || nm?.[2];
        if (!pos) continue;
        const cohort = cohortOf(pos);
        if (cohort === "OL" || cohort === "FB") continue;
        const t = st.totals.get(pid);
        if (!t || t.gp === 0) continue;
        const perGame = statScoreFor(cohort, t) / t.gp;
        const sc = perGame * Math.min(1.35, 0.55 + Math.sqrt(Math.min(t.gp, 17)) * 0.16) * st.weight;
        if (sc <= 0) continue;
        const shortName = curP ? `${curP.first[0]}. ${curP.last}` : nm ? `${nm[0][0]}. ${nm[1]}` : `#${pid}`;
        const list = cohortPlayers.get(cohort) || [];
        list.push({
          sc,
          ovr: curP?.ovr ?? 85,
          label: `${shortName} (${src.label} ${st.ps.year})`,
          abilities: abs,
          playerForBan: curP,
        });
        cohortPlayers.set(cohort, list);
      }
    }

    // 2b. Current season + cycle-long production from pre-ability-snapshot seasons (e.g. 2026 & 2027)
    const statOnlySnaps = snapTotals.filter((x) => !x.ps.abilities || !Object.keys(x.ps.abilities).length);
    for (const p of srcActive) {
      if (p.dev < 2) continue;
      const cohort = cohortOf(p.pos);
      const cohortCnt = cohortAbilityCount.get(cohort) || new Map<string, number>();
      const seenAb = new Set<string>();
      for (const a of p.abilities) {
        const k = abilityKey(a.title);
        if (seenAb.has(k)) continue;
        seenAb.add(k);
        cohortCnt.set(k, (cohortCnt.get(k) || 0) + 1);
      }
      cohortAbilityCount.set(cohort, cohortCnt);
      if (!p.abilities.length) continue;
      const tCur = srcTotals.get(p.id);
      let sc = 0;

      if (cohort === "OL" || cohort === "FB") {
        const tm = srcTeamById.get(p.team);
        const offRankBonus = tm?.ranks?.offYds ? Math.max(0, 33 - tm.ranks.offYds) * 1.4 : 15;
        sc = p.ovr * 1.5 + offRankBonus;
      } else {
        // Weighted per-game average across current season + all archived stat-only cycle seasons
        let num = 0, den = 0;
        if (tCur && tCur.gp > 0) {
          const perGame = statScoreFor(cohort, tCur) / tCur.gp;
          const gpw = Math.min(tCur.gp, 17) * 1.0;
          num += perGame * gpw;
          den += gpw;
        }
        for (const st of statOnlySnaps) {
          const tp = st.totals.get(p.id);
          if (!tp || tp.gp === 0) continue;
          const perGame = statScoreFor(cohort, tp) / tp.gp;
          const gpw = Math.min(tp.gp, 17) * st.weight;
          num += perGame * gpw;
          den += gpw;
        }
        if (hasPrevSummary) {
          const prev = src.data.prevSeason?.players?.[String(p.id)];
          if (prev && prev.n > 0) {
            const perGame = prevStatScoreFor(cohort, prev);
            const gpw = Math.min(prev.n, 17) * 0.8;
            num += perGame * gpw;
            den += gpw;
          }
        }
        sc = den > 0
          ? (num / den) * Math.min(1.35, 0.55 + Math.sqrt(den) * 0.16)
          : Math.max(0, p.ovr - 70) * 0.3;
      }

      const tag = multiLeague
        ? `${leaderTag(cohort, p, tCur).replace(/\)$/, `, ${src.label})`)}`
        : leaderTag(cohort, p, tCur);
      const list = cohortPlayers.get(cohort) || [];
      list.push({ sc, ovr: p.ovr, label: tag, abilities: p.abilities, playerForBan: p });
      cohortPlayers.set(cohort, list);
    }
  }

  // Average per-cohort adoption per league so cross-position counts (e.g. OL Run Protector)
  // never inflate TE/skill-position counts, and the sqrt(leagueCount) curve stays calibrated
  // whether 1 or 2 leagues are pooled.
  const avgCohortAbilityCount = new Map<string, Map<string, number>>();
  for (const [cohort, map] of cohortAbilityCount) {
    const avgMap = new Map<string, number>();
    for (const [k, cnt] of map) {
      avgMap.set(k, Math.max(1, Math.round(cnt / sources.length)));
    }
    avgCohortAbilityCount.set(cohort, avgMap);
  }

  // cohort -> abilityKey -> { rawWeight, leaders[] }
  const statMeta = new Map<string, Map<string, { weight: number; leaders: string[] }>>();
  const topPerCohort = 24 * sources.length;
  for (const [cohort, list] of cohortPlayers) {
    list.sort((a, b) => b.sc - a.sc || b.ovr - a.ovr);
    const topN = list.slice(0, Math.min(list.length, topPerCohort));
    const maxSc = topN[0]?.sc || 1;
    const map = new Map<string, { weight: number; leaders: string[] }>();

    topN.forEach(({ sc, label, abilities, playerForBan }, rankIdx) => {
      // Combine gentle rank decay (top producers matter most) and relative stat production
      const rankWeight = 1 / Math.pow(rankIdx + 1, 0.35);
      const statRatio = maxSc > 0 ? 0.45 + 0.55 * Math.sqrt(Math.max(0, sc) / maxSc) : 0.7;
      const w = rankWeight * statRatio;

      const seenOnPlayer = new Set<string>();
      for (const a of abilities) {
        const k = abilityKey(a.title);
        if (seenOnPlayer.has(k)) continue;
        seenOnPlayer.add(k);
        // Never reward abilities that are banned for this player
        if (playerForBan && bannedReasonForPlayer(playerForBan, a.title, parsed.banned)) continue;
        const entry = map.get(k) || { weight: 0, leaders: [] };
        // Slightly higher weight when the top producer runs it at Gold/Silver/X-Factor
        const tierMult = a.tier === "Gold" || a.tier === "X-Factor" ? 1.15 : a.tier === "Silver" ? 1.05 : 0.95;
        entry.weight += w * tierMult;
        if (entry.leaders.length < 3 && !entry.leaders.includes(label)) entry.leaders.push(label);
        map.set(k, entry);
      }
    });

    // Normalize weights to 0..100 per kind (X-Factor vs Superstar separately so XF and SS scores stay comparable)
    let maxSs = 0, maxXf = 0;
    for (const [k, v] of map) {
      const ab = ABILITIES[k];
      if (ab?.kind === "X-Factor") { if (v.weight > maxXf) maxXf = v.weight; }
      else { if (v.weight > maxSs) maxSs = v.weight; }
    }
    for (const [k, v] of map) {
      const ab = ABILITIES[k];
      const denom = ab?.kind === "X-Factor" ? (maxXf || 1) : (maxSs || 1);
      v.weight = Math.round((v.weight / denom) * 100);
    }
    statMeta.set(cohort, map);
  }

  // 3. Precompute ClutchTrait matchup counter scores across all abilities
  const rawCounter = new Map<string, { score: number; top: string[] }>();
  let maxCounter = 1;
  for (const a of Object.values(ABILITIES)) {
    if (!a.matchups?.length) continue;
    const hits = a.matchups
      .map((mk) => ({ mk, title: ABILITIES[mk]?.title || mk, count: oppAbilityCount.get(mk) || 0 }))
      .filter((x) => x.count > 0)
      .sort((x, y) => y.count - x.count);
    const sum = hits.reduce((acc, x) => acc + x.count, 0);
    if (sum > maxCounter) maxCounter = sum;
    rawCounter.set(a.key, {
      score: sum,
      top: hits.slice(0, 2).map((x) => `${x.title} (${x.count})`),
    });
  }

  // 4. Identify team's active roster depth chart (to determine projected starters)
  const activeTeam = d.players.filter((p) => !p.gone && p.team === team.id && !p.ps);
  const starterIds = new Set<number>();
  const byExactPos = new Map<string, Player[]>();
  for (const p of activeTeam) {
    const arr = byExactPos.get(p.pos) || [];
    arr.push(p);
    byExactPos.set(p.pos, arr);
  }
  for (const [pos, arr] of byExactPos) {
    arr.sort((a, b) => b.ovr - a.ovr || b.dev - a.dev);
    const nStarters = STARTER_SLOTS[pos] ?? 1;
    arr.slice(0, nStarters).forEach((p) => starterIds.add(p.id));
  }
  // Identify slot CBs: CBs whose primary archetype is Slot, or the #3 CB on the depth chart (nickel SLCB)
  const slotCbIds = new Set<number>();
  const cbs = byExactPos.get("CB") || [];
  cbs.forEach((p, idx) => {
    const sc = archetypeScores(p);
    const primarySlot = Boolean(sc && sc.Slot != null && sc.Slot >= (sc.Man ?? 0) && sc.Slot >= (sc.Zone ?? 0));
    if (primarySlot || idx === 2) slotCbIds.add(p.id);
  });

  // 5. Build RecommenderPlayer entries for every active SS / X-Factor player on this team
  const elitePlayers = activeTeam.filter((p) => p.dev >= 2);
  let hasRatings = false;

  const players: RecommenderPlayer[] = elitePlayers.map((p) => {
    if (p.ratings?.length) hasRatings = true;
    const cohort = cohortOf(p.pos);
    const side = sideOf(p.pos);
    const starter = starterIds.has(p.id);
    const lev = POS_LEVERAGE[p.pos] ?? 1.0;
    const ovrFactor = Math.max(0.5, 0.65 + (p.ovr - 70) / 35);
    const starterFactor = starter ? 1.0 : 0.45;
    const devFactor = p.dev === 3 ? 1.08 : 1.0;
    const priority = Math.round(lev * ovrFactor * starterFactor * devFactor * 100) / 100;

    const { xf, numbered } = slotInfo(p);
    const slots: SlotCurrent[] = [];
    if (p.dev === 3 && xf && !xf.locked) {
      const k = xf.title ? abilityKey(xf.title) : "";
      const banned = xf.title ? bannedReasonForPlayer(p, xf.title, parsed.banned) ?? undefined : undefined;
      slots.push({ n: 0, ovr: 0, title: xf.title || "", key: k, tier: xf.title ? "X-Factor" : "", banned });
    }
    const lockedOvrs: number[] = [];
    for (const s of numbered) {
      if (s.locked) { lockedOvrs.push(s.ovr); continue; }
      const k = s.title ? abilityKey(s.title) : "";
      const banned = s.title ? bannedReasonForPlayer(p, s.title, parsed.banned) ?? undefined : undefined;
      slots.push({ n: s.n, ovr: s.ovr, title: s.title || "", key: k, tier: s.title ? s.tier : "", banned });
    }

    const slotEligs = eligibleAbilitySlots(p);
    const cohortStats = statMeta.get(cohort);
    const candidates: CandidateAbility[] = [];

    for (const se of slotEligs) {
      const a = se.ability;
      // Filter out any ability banned for this player (including conditional rules like Bazooka < 96 THP)
      if (bannedReasonForPlayer(p, a.title, parsed.banned)) continue;
      const lim = matchLimitRule(a.title, parsed.limited);
      const limitRuleId = lim ? (limitByOrig.get(lim)?.id ?? null) : null;
      const sm = cohortStats?.get(a.key);
      const ct = rawCounter.get(a.key);
      const nextHint = se.next
        ? `${se.next.tier}${se.next.estimated ? " (estimated)" : ""} needs ${se.next.missing.map((m) => `${m.label}${m.min ? ` ${m.min}` : ""}${m.have != null ? ` (has ${m.have})` : ""}`).join(", ")}`
        : null;
      const nextUpgrade = se.next
        ? {
            tier: se.next.tier,
            estimated: se.next.estimated,
            missing: se.next.missing
              .filter((m) => m.key && m.key !== "slot" && m.min > 0)
              .map((m) => ({
                key: m.key!,
                label: m.label,
                short: RATING_SHORT[m.key!] || (m.key === "OVR" ? "OVR" : m.label),
                min: m.min,
                have: m.have,
                delta: m.have != null ? Math.max(0, m.min - m.have) : m.min,
              })),
          }
        : null;

      candidates.push({
        key: a.key,
        title: a.title,
        kind: a.kind === "X-Factor" ? "X-Factor" : "Superstar",
        ctUrl: clutchTraitUrl(a),
        slotTiers: se.slotTiers,
        nextHint,
        nextUpgrade: nextUpgrade && nextUpgrade.missing.length > 0 ? nextUpgrade : null,
        triggers: a.triggers || [],
        effects: a.effects || [],
        schemeTags: deriveSchemeTags(a),
        limitRuleId,
        statScore: sm?.weight ?? 0,
        topLeaders: sm?.leaders ?? [],
        counterScore: ct ? Math.round((ct.score / maxCounter) * 100) : 0,
        counters: ct?.top ?? [],
        leagueCount: avgCohortAbilityCount.get(cohort)?.get(a.key) || 0,
      });
    }

    return {
      id: p.id,
      name: `${p.first} ${p.last}`,
      pos: p.pos,
      cohort,
      side,
      ovr: p.ovr,
      dev: p.dev as 2 | 3,
      jersey: p.jersey,
      age: p.age,
      starter,
      ...(slotCbIds.has(p.id) ? { slotCb: true } : {}),
      stamina: p.ratings?.[STAMINA_IDX] || null,
      awareness: p.ratings?.[AWARENESS_IDX] || null,
      priority,
      statLine: shortStatLine(cohort, totals.get(p.id)),
      slots,
      lockedOvrs,
      candidates,
    };
  });

  return {
    slug,
    teamAbbr: team.abbr,
    teamName: `${team.city} ${team.name}`,
    seasonLabel: `${d.season.year} ${d.season.title}`,
    metaScope: scopeParts.join(" + "),
    hasRatings,
    rules: limitRuleInputs,
    violations,
    players,
  };
}
