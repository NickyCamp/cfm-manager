// League rule audits (Nick, 2026-11-18): "/audit abilities", "/audit games" and "/audit players" in
// Discord, plus the Audit page in the site's admin panel, where a commissioner edits the rules.
//
// The rules are a document per league (rules.ts: LeagueRules, with presets); every rule has an on/off
// and its numbers, and only the ones turned on run. Ability and position rules are short text, one rule
// per line, so any league can write its own:
//
//   Banned abilities           Omaha
//                              Bazooka unless THP 96        (allowed when the rating is 96+)
//                              Backyard*                    (* = anything starting with "Backyard")
//   Limited abilities          Route Technician             (1 per roster)
//                              Acrobat (per side)           (1 on offense and 1 on defense)
//                              Edge Threat / Edge Threat Elite   (1 between them)
//                              Juke Box max 2
//   Position changes allowed   OL <-> OL
//                              EDGE -> DT if WT >= 280
//                              CB -> S if AGE >= 30 or SPD <= 87
//                              CB -> S (needs approval)     (an admin approves or rejects each one)
//
// Findings: "violation" breaks a rule, "watch" will if it holds (season totals) or is a season total close to
// its limit (NEAR), "approval" waits for an admin to approve or reject it, "review" is one the data can't
// settle, so an admin checks it.
//
// The transaction-log rules (cuts, trades, signings, name changes) are in auditLog.ts.
//
// What EA's export can't show, so nothing here checks it: depth charts and formation subs, what a store
// item did in Madden (the Bulking Diet), position changes made before 2026-11-18 (the transaction log
// only started recording them then), unspent skill points, play calling by half, and anything else that
// needs play-by-play (late-lead aggression).

import type { LeagueData, Player, StatLine, Team } from "./types";
import { RATING_KEYS, RATING_SHORT } from "./ratings";
import type { LeagueHistory, TradePicks, TxEvent, TxWeek } from "./history";
import type { PickMove } from "./picks";
import { logFindings, describeLogRules } from "./auditLog";
import { cycleOf, firstSignings, RESIGN_TITLE, stageOf } from "./txStage";
import { money } from "./format";
import { eaSimmedOf } from "./simSeen";
import { ABILITY_TIERS, approvalKey, CAP_STATS, fromAuditRules, playGrace, toAuditRules, type AuditRules, type CapStat, type DuplicateScope, type LeagueRules, type RuleApprovals } from "./rules";

export { DEFAULT_AUDIT_RULES, auditRulesOf, type AuditRules, type LeagueRules } from "./rules";
export { firstSignings } from "./txStage";

/** The checks take the league's rules document, or the older AuditRules (which has none of the newer checks). */
const full = (r: LeagueRules | AuditRules): LeagueRules => ("preset" in r ? r : fromAuditRules(r));

// ---------- parsing ----------

export const normAbility = (s: string) => s.toLowerCase().replace(/[^a-z0-9*]/g, "");
const matches = (pattern: string, title: string) => {
  const p = normAbility(pattern), t = normAbility(title);
  return p.endsWith("*") ? t.startsWith(p.slice(0, -1)) : p === t;
};

/** Condition terms: WT, HT, AGE, OVR or a short rating name (SPD, THP…). */
const TERM = new Map<string, (x: { wt: number; ht: number; age: number; ovr?: number; r?: number[] }) => number | undefined>([
  ["WT", (x) => x.wt], ["HT", (x) => x.ht], ["AGE", (x) => x.age], ["OVR", (x) => x.ovr],
  ...RATING_KEYS.map((k, i) => [RATING_SHORT[k] || k, (x: { r?: number[] }) => x.r?.[i]] as const),
]);
type Cond = { term: string; op: ">=" | "<=" | ">" | "<" | "="; value: number };
const condText = (c: Cond) => `${c.term} ${c.op} ${c.value}`;
const condsText = (cs: Cond[]) => cs.map(condText).join(" and ");

function parseConds(text: string, errors: string[], line: string): Cond[] {
  const out: Cond[] = [];
  for (const part of text.split(/\s+and\s+|,/i).map((x) => x.trim()).filter(Boolean)) {
    // "THP 96" alone means 96 or more
    const m = part.match(/^([A-Za-z]+)\s*(>=|<=|=>|=<|>|<|=)?\s*(\d+(?:\.\d+)?)\+?$/);
    if (!m || !TERM.has(m[1].toUpperCase())) { errors.push(`"${line}": can't read "${part}" (use e.g. WT >= 280, SPD <= 87, AGE >= 30)`); continue; }
    const op = !m[2] ? ">=" : ({ "=>": ">=", "=<": "<=" } as Record<string, Cond["op"]>)[m[2]] || (m[2] as Cond["op"]);
    out.push({ term: m[1].toUpperCase(), op, value: Number(m[3]) });
  }
  return out;
}
const test = (c: Cond, v: number | undefined) =>
  v == null ? true : c.op === ">=" ? v >= c.value : c.op === "<=" ? v <= c.value : c.op === ">" ? v > c.value : c.op === "<" ? v < c.value : v === c.value;

const lines = (text: string) => text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));

/** unless: allowed when every one holds. unread: it had an "unless" that couldn't be read, so it's a plain ban. */
export type BannedRule = { name: string; unless?: Cond[]; unread?: true };
export type LimitRule = { names: string[]; max: number; perSide: boolean; label: string };

export function parseAbilityRules(r: AuditRules["abilities"]) {
  const errors: string[] = [];
  const banned: BannedRule[] = lines(r.banned).map((l) => {
    const m = l.match(/^(.*?)\s+unless\s+(.+)$/i);
    if (!m) return { name: l };
    const before = errors.length;
    const unless = parseConds(m[2], errors, l);
    if (!unless.length && errors.length === before) errors.push(`"${l}": nothing to read after "unless"`);
    // a condition that can't be read: the ban stands without it (never a looser exception) and the line is reported
    return errors.length > before ? { name: m[1].trim(), unread: true } : { name: m[1].trim(), unless };
  });
  const limited: LimitRule[] = lines(r.limited).map((l) => {
    let s = l;
    const perSide = /\((?:per side|each side|1 offense,? 1 defense)\)/i.test(s);
    s = s.replace(/\([^)]*\)/g, "").trim();
    let max = 1;
    const mm = s.match(/\s+max\s+(\d+)$/i);
    if (mm) { max = Math.max(1, Number(mm[1])); s = s.slice(0, mm.index).trim(); }
    const names = s.split(/\s*\/\s*/).map((x) => x.trim()).filter(Boolean);
    return { names, max, perSide, label: names.join(" / ") };
  }).filter((x) => x.names.length);
  return { banned, limited, errors };
}

export const POS_GROUPS: Record<string, string[]> = {
  OL: ["LT", "LG", "C", "RG", "RT"], OT: ["LT", "RT"], OG: ["LG", "RG"], IOL: ["LG", "C", "RG"],
  LB: ["MIKE", "WILL", "SAM", "MLB", "LOLB", "ROLB"], OLB: ["WILL", "SAM", "LOLB", "ROLB"],
  EDGE: ["LEDG", "REDG", "LE", "RE"], DE: ["LEDG", "REDG", "LE", "RE"], DL: ["LEDG", "REDG", "LE", "RE", "DT"],
  S: ["FS", "SS"], DB: ["CB", "FS", "SS"], RB: ["HB"],
};
const posSet = (x: string) => POS_GROUPS[x.toUpperCase()] || [x.toUpperCase()];

/** conds all have to hold ("or" makes one rule per side). approval: set when fitting it isn't enough and an
 *  admin has to approve the move (the note to show). */
export type ChangeRule = { from: string[]; to: string[]; conds: Cond[]; text: string; approval?: string };
const APPROVAL_SUFFIX = /\s+(?:\(\s*needs approval(?:\s*:\s*(.*?))?\s*\)|needs approval)$/i;

export function parsePositionRules(text: string) {
  const errors: string[] = [];
  const rules: ChangeRule[] = [];
  for (const l of lines(text)) {
    const ap = l.match(APPROVAL_SUFFIX);
    const m = (ap ? l.slice(0, ap.index) : l).match(/^([A-Za-z]+)\s*(<->|->|→|↔)\s*([A-Za-z]+)(?:\s+if\s+(.+))?$/i);
    if (!m) { errors.push(`"${l}": write it like DT -> EDGE, OL <-> OL or EDGE -> DT if WT >= 280`); continue; }
    let alts = m[4] ? m[4].split(/\s+or\s+/i).map((x) => parseConds(x, errors, l)) : [[]];
    // an unreadable side of an "or" mustn't turn into "always allowed"
    if (alts.some((c) => c.length)) alts = alts.filter((c) => c.length);
    const a = posSet(m[1]), b = posSet(m[3]);
    const approval = ap ? { approval: ap[1]?.trim() || "must be approved after submission" } : {};
    for (const conds of alts) {
      rules.push({ from: a, to: b, conds, text: l, ...approval });
      if (m[2] === "<->" || m[2] === "↔") rules.push({ from: b, to: a, conds, text: l, ...approval });
    }
  }
  return { rules, errors };
}

// ---------- results ----------

/** approval: the move an admin can approve or reject (its key in settings.ruleApprovals), and the answer if given.
 *  once: a transaction-log finding, listed only in the week it was first seen; id names that occurrence, the same
 *  on every run, so it can be posted exactly once. */
export type Finding = { team: number; severity: "violation" | "watch" | "approval" | "review"; rule: string; text: string; players?: number[]; approval?: { key: string; status?: "rejected" }; once?: true; id?: string };
/** The logged move a position finding is about (approvalKey: player, from, to and when), for the automatic posts
 *  (auditKeys.ts). Kept beside the findings so what the audits return stays as it was. */
export const findingMoves = new WeakMap<Finding, string>();
/** The game a per-game finding is in, kept beside the findings for the same reason: /cpugame posts one game's
 *  findings, and the automatic posts leave marked games to it. */
export const findingGames = new WeakMap<Finding, number>();
/** A move an admin approved: no finding any more, kept so it can be shown and undone. */
/** `by` is the admin's user id ("" unknown): the audit's own words never name them. */
export type Approved = { team: number; key: string; text: string; by: string };
/** about: the rules that were checked, in words (describeRules), for whoever shows the result. */
/** notChecked: the rules weren't run (the games audit outside the season), so no findings doesn't mean no rule breaks. */
export type AuditResult = { kind: "abilities" | "games" | "players"; findings: Finding[]; notes: string[]; checked: string; about?: string[]; approved?: Approved[]; notChecked?: true };

const OFFENSE = new Set(["QB", "HB", "FB", "WR", "TE", "LT", "LG", "C", "RG", "RT"]);
const SPECIAL = new Set(["K", "P", "LS"]);
const sideOf = (pos: string) => (OFFENSE.has(pos) ? "offense" : SPECIAL.has(pos) ? "special teams" : "defense");
const name = (p: Pick<Player, "first" | "last">) => `${p.first} ${p.last}`;
const pct = (x: number) => `${Math.round(x * 1000) / 10}%`;

/** While the regular season runs (stage 1, a game of it still to play), the season limits (catch share, pass/rush TD split) also list who is this close
 *  under one, as a share: 5 percentage points (Nick, 2026-12-28). */
export const NEAR = 0.05;
/** Ends a near item's words; auditKeys.ts knows one from an over-limit finding by it. */
export const NEAR_LIMIT = `within ${NEAR * 100} points of the limit`;
/** At the limit or less than NEAR under it. The margin is for float error: 0.35 - 0.05 comes out just under 0.3,
 *  and a share exactly NEAR under the limit isn't near. */
const nearLimit = (share: number, limit: number) => share <= limit && share - (limit - NEAR) > 1e-9;

const rosterOf = (d: LeagueData, teamId?: number) => d.players.filter((p) => !p.gone && p.team && (!teamId || p.team === teamId));

/** Returns a short reason string if `title` is banned for `p`, or null if legal. */
export function bannedReasonForPlayer(p: Player, title: string, banned: BannedRule[]): string | null {
  const b = banned.find((x) => matches(x.name, title));
  if (!b) return null;
  if (!b.unless) return `Banned (${b.name})`;
  if (meets(p, b.unless)) return null;
  return `Banned unless ${condsText(b.unless)} (has ${b.unless.map((c) => `${b.unless!.length > 1 ? `${c.term} ` : ""}${valueOf(p, c) ?? "?"}`).join(", ")})`;
}

const valueOf = (p: Player, c: Cond) => TERM.get(c.term)?.({ wt: p.weight, ht: p.height, age: p.age, ovr: p.ovr, r: p.ratings });
const meets = (p: Player, conds: Cond[]) => conds.every((c) => test(c, valueOf(p, c)));

/** Position groups for the duplicate-ability limit. */
const DUP_GROUPS: [string, string[]][] = [
  ["QB", ["QB"]], ["RB", ["HB", "FB"]], ["WR", ["WR"]], ["TE", ["TE"]], ["OL", POS_GROUPS.OL],
  ["DL", POS_GROUPS.DL], ["LB", POS_GROUPS.LB], ["DB", POS_GROUPS.DB], ["K/P", ["K", "P", "LS"]],
];
const bucketOf = (scope: DuplicateScope, pos: string) =>
  scope === "team" ? "" : scope === "side" ? sideOf(pos) : DUP_GROUPS.find(([, p]) => p.includes(pos))?.[0] ?? pos;

type Held = { p: Player; a: Player["abilities"][number] };
const holder = (h: Held) => `${name(h.p)} (${h.p.pos}, ${h.a.title}${h.p.ps ? ", PS" : ""})`;

/** Team-wide ability caps and the duplicate limit, for one team's roster. */
function abilityCaps(t: number, roster: Player[], r: LeagueRules["abilities"], limited: LimitRule[]): Finding[] {
  const out: Finding[] = [];
  const all: Held[] = roster.flatMap((p) => p.abilities.map((a) => ({ p, a })));
  const add = (rule: string, hs: Held[], text: string) => out.push({ team: t, severity: "violation", rule, players: [...new Set(hs.map((h) => h.p.id))], text });
  if (r.teamCaps.on) {
    const { total, perTier, perSide } = r.teamCaps;
    if (total != null && all.length > total) add("Team ability cap", all, `${all.length} abilities on the roster (limit ${total}, practice squad included)`);
    for (const tier of ABILITY_TIERS) {
      const max = perTier?.[tier];
      const hs = all.filter((h) => h.a.tier === tier);
      if (max != null && hs.length > max) add("Ability tier cap", hs, `${hs.length} **${tier}** abilities (limit ${max}): ${hs.map(holder).join(", ")}`);
    }
    for (const side of ["offense", "defense"] as const) {
      const max = perSide?.[side];
      const hs = all.filter((h) => sideOf(h.p.pos) === side);
      if (max != null && hs.length > max) add("Ability side cap", hs, `${hs.length} abilities on ${side} (limit ${max})`);
    }
  }
  if (r.duplicates.on) {
    const { max, scope } = r.duplicates;
    const same = new Map<string, Held[]>();
    for (const h of all) {
      if (limited.some((l) => l.names.some((n) => matches(n, h.a.title)))) continue; // its own line rules it
      const k = `${normAbility(h.a.title)}:${bucketOf(scope, h.p.pos)}`;
      (same.get(k) || same.set(k, []).get(k)!).push(h);
    }
    for (const hs of same.values()) {
      if (hs.length <= max) continue;
      const bucket = bucketOf(scope, hs[0].p.pos);
      add("Duplicate ability", hs, `${hs.length}× **${hs[0].a.title}**${scope === "side" ? ` on ${bucket}` : scope === "group" ? ` in the ${bucket} group` : ""} (limit ${max}): ${hs.map((h) => `${name(h.p)} (${h.p.pos}${h.p.ps ? ", PS" : ""})`).join(", ")}`);
    }
  }
  return out;
}

export function auditAbilities(d: LeagueData, input: LeagueRules | AuditRules, teamId?: number): AuditResult {
  const rules = full(input);
  const { banned, limited, errors } = parseAbilityRules(toAuditRules(rules).abilities);
  const findings: Finding[] = [];
  const byTeam = new Map<number, Player[]>();
  for (const p of rosterOf(d, teamId)) (byTeam.get(p.team) || byTeam.set(p.team, []).get(p.team)!).push(p);
  for (const [t, roster] of byTeam) {
    for (const p of roster) {
      for (const a of p.abilities) {
        const b = banned.find((x) => matches(x.name, a.title));
        if (!b) continue;
        if (b.unless && meets(p, b.unless)) continue;
        const has = b.unless?.map((c) => `${c.term} ${valueOf(p, c) ?? "?"}`).join(", ");
        findings.push({
          team: t, severity: "violation", rule: "Banned ability", players: [p.id],
          text: `${name(p)} (${p.pos}${p.ps ? ", PS" : ""}) has **${a.title}**${b.unless ? ` with ${has} (needs ${condsText(b.unless)})` : ""}`,
        });
      }
    }
    for (const rule of limited) {
      const holders = roster.flatMap((p) => p.abilities.filter((a) => rule.names.some((n) => matches(n, a.title))).map((a) => ({ p, a })));
      const groups = rule.perSide ? ["offense", "defense", "special teams"].map((s) => [s, holders.filter((h) => sideOf(h.p.pos) === s)] as const) : [["", holders] as const];
      for (const [side, hs] of groups) {
        if (hs.length <= rule.max) continue;
        findings.push({
          team: t, severity: "violation", rule: "Limited ability", players: hs.map((h) => h.p.id),
          text: `${hs.length}× **${rule.label}**${side ? ` on ${side}` : ""} (limit ${rule.max}): ${hs.map((h) => `${name(h.p)} (${h.p.pos}${h.a.title !== rule.names[0] && rule.names.length > 1 ? `, ${h.a.title}` : ""}${h.p.ps ? ", PS" : ""})`).join(", ")}`,
        });
      }
    }
    findings.push(...abilityCaps(t, roster, rules.abilities, limited));
  }
  const notes = errors.length ? [`Rules that couldn't be read: ${errors.join("; ")}`] : [];
  return { kind: "abilities", findings, notes, checked: `${rosterOf(d, teamId).length} rostered players (practice squads included)` };
}

// ---------- position changes ----------

const weekNo = (year: number, stage: number, week: number) => year * 10_000 + stage * 100 + week;

/**
 * Has `team` played a game between the player arriving and the move? Regular season and playoffs only.
 * "unknown": the only games are in the arrival's or the move's own week, where the order can't be told
 * (unless that game still hasn't been played).
 */
function playedSince(d: LeagueData, team: number, from: TxWeek, to: TxWeek): "yes" | "no" | "unknown" {
  const a = weekNo(from.year, from.stage, from.week), b = weekNo(to.year, to.stage, to.week);
  let unsure = false;
  for (let year = from.year; year <= to.year; year++) {
    const within = (week: number) => { const n = weekNo(year, 1, week); return n >= a && n <= b; };
    const inside = (week: number) => { const n = weekNo(year, 1, week); return n > a && n < b; };
    if (year === d.season.year) {
      for (const g of d.games) {
        if (g.stage !== 1 || (g.home !== team && g.away !== team) || !within(g.week)) continue;
        if (inside(g.week)) return "yes";
        // this week's game, still to be played, can't have come before the move
        if (!(d.season.stage === 1 && g.week === d.season.week && !g.final)) unsure = true;
      }
      continue;
    }
    // A past season's schedule isn't in the data. Two regular-season weeks between them had a game;
    // one could have been the bye, and only some teams play on into the playoffs (week 18 on).
    const weeks = Array.from({ length: 23 }, (_, w) => w).filter(within);
    if (weeks.filter((w) => w < 18 && inside(w)).length >= 2) return "yes";
    if (weeks.length) unsure = true;
  }
  return unsure ? "unknown" : "no";
}

/** Was he a rookie when he moved? null: can't tell. Years pro goes up in the offseason, before the league
 *  year rolls (the same rule as markets.ts's rookieYears). */
function rookieAt(d: LeagueData, e: TxEvent, p: Player | undefined): boolean | null {
  // years pro at the sync that saw the move
  if (e.snap?.yp != null) return e.snap.yp <= (e.wk.stage === 2 ? 1 : 0);
  // older log entries: from today's years pro, the season he was a rookie in
  if (!p || p.gone || p.archived) return null;
  return d.season.year - p.yearsPro + (d.season.stage === 2 ? 1 : 0) >= e.wk.year;
}

const LS_FROM = new Set(["TE", ...POS_GROUPS.OL]);
const uniq = (xs: string[]) => [...new Set(xs)];

export type PlayerAuditExtras = {
  /** Players a Long Snapper School use was made on; null/missing: the store records couldn't be read. */
  longSnapper?: Set<number> | null;
  /** The same for the store's Rookie Name item, for renamed rookies. */
  rookieName?: Set<number> | null;
  /** Admins' answers so far (approvalsOf); missing: every move that needs one is still waiting. */
  approvals?: RuleApprovals;
  /** Recorded pick trades (settings.tradePicks and settings.pickMoves), for the 1st-round pick limit. */
  tradePicks?: TradePicks;
  pickMoves?: PickMove[];
};

function positionFindings(d: LeagueData, h: LeagueHistory | null, rules: LeagueRules["positions"], teamId: number | undefined, extras: PlayerAuditExtras) {
  const { rules: changes, errors } = parsePositionRules(rules.changes);
  const findings: Finding[] = [];
  const notes: string[] = [];
  if (errors.length) notes.push(`Rules that couldn't be read: ${errors.join("; ")}`);
  const moves = (h?.events || []).filter((e) => e.kind === "position" && e.move);
  const sorted = [...moves].sort((a, b) => String(a.at).localeCompare(String(b.at)));
  const signings = rules.resignStage.on ? firstSignings(h) : null;
  const stage = (e: TxEvent) => stageOf(e, signings);
  const cycle = (e: TxEvent) => cycleOf(e, signings);
  // the season it is now: an offseason with a signing already seen is into the next one
  const now = { wk: { year: d.season.year, stage: d.season.stage, week: d.season.week, title: d.season.title }, at: null };
  const cur = signings && d.season.stage === 2 && signings.has(d.season.year) && !RESIGN_TITLE.test(d.season.title) ? d.season.year + 1 : cycleOf(now, signings);
  // This cycle and the one before (moving back next season is checked like any other move).
  const recent = moves.filter((e) => cycle(e) >= cur - 1 && (!teamId || e.to === teamId));
  const players = new Map(d.players.map((p) => [p.id, p]));
  const lsAllowed: string[] = [];
  const approved: Approved[] = [];
  const seen = new Map<string, TxEvent[]>(); // player:cycle → moves (for the once-per-cycle rule)
  /** Moves between free agency and the last week of the same cycle, before `e`. */
  const inWindow = (earlier: TxEvent[], season: number) => earlier.filter((x) => {
    const s = stage(x);
    return cycle(x) === season && s !== "resign" && (s !== "season" || x.wk.week + 1 <= rules.lastWeek);
  });
  const moved = (list: TxEvent[]) => list.map((b) => `${b.move![0]} → ${b.move![1]} (${b.wk.title})`).join(", ");

  for (const e of [...recent].sort((a, b) => String(a.at).localeCompare(String(b.at)))) {
    const [from, to] = e.move!;
    const p = players.get(e.p);
    const who = `${e.name} (${from} → ${to}, ${e.wk.year} ${e.wk.title})`;
    const t = e.to || p?.team || 0;
    const snap = { ...(e.snap || { wt: p?.weight ?? 0, ht: p?.height ?? 0, age: e.age }), ovr: e.ovr };
    const add = (severity: Finding["severity"], rule: string, text: string, approval?: Finding["approval"]) => {
      const finding: Finding = { team: t, severity, rule, players: [e.p], text: `${who}: ${text}`, ...(approval ? { approval } : {}) };
      findingMoves.set(finding, approvalKey(e));
      findings.push(finding);
    };
    const earlier = sorted.slice(0, sorted.indexOf(e)).filter((x) => x.p === e.p);

    // Long Snapper School: a rookie TE or OL becomes a LS at any time.
    if (rules.longSnapper.on && to === "LS" && LS_FROM.has(from)) {
      const rookie = rookieAt(d, e, p);
      if (rookie !== false) {
        if (rookie && extras.longSnapper?.has(e.p)) { lsAllowed.push(who); continue; }
        add("review", "Long Snapper School", rookie == null ? "check he was a rookie with Long Snapper School"
          : extras.longSnapper ? "no Long Snapper School use found for him" : "the store records couldn't be read, so check his Long Snapper School use");
        continue;
      }
    }

    // Going back to the position he started at (as far as the log goes).
    const back = rules.moveBack.on && earlier.length > 0 && earlier[0].move![0] === to;
    let arrival: "no" | "allowed" | "unsure" = "no";
    if (back && rules.moveBack.newArrivalException) {
      const got = (h?.events || []).filter((a) => a.p === e.p && (a.kind === "trade" || a.kind === "signed") && a.to === e.to && String(a.at) <= String(e.at))
        .sort((a, b) => String(a.at).localeCompare(String(b.at))).pop();
      // only when the change away from it was made before he got here
      if (got && String(earlier[earlier.length - 1].at) <= String(got.at)) {
        const played = playedSince(d, e.to!, got.wk, e.wk);
        arrival = played === "no" ? "allowed" : played === "unknown" ? "unsure" : "no";
      }
    }
    const free = back && !rules.moveBack.requireRules && cycle(e) > cycle(earlier[earlier.length - 1]);

    // Allowed move?
    if (!free && arrival !== "allowed") {
      const fits = changes.filter((r) => r.from.includes(from) && r.to.includes(to));
      const passing = fits.filter((r) => r.conds.every((c) => test(c, TERM.get(c.term)?.(snap))));
      const got = uniq(fits.flatMap((r) => r.conds).map((c) => `${c.term} ${TERM.get(c.term)?.(snap) ?? "?"}`)).join(", ");
      const why = back ? " (going back to his original position needs this change's requirements now)" : "";
      const unsure = back && arrival === "unsure";
      const bad = (rule: string, text: string) => unsure
        ? add("review", "Position change to check", `${text}. Allowed only if his team hadn't played since it got him, and the data can't show which came first`)
        : add("violation", rule, text + why);
      if (!fits.length) bad("Position change not allowed", `no rule allows ${from} → ${to}`);
      else if (!passing.length) bad("Position change requirements", `needs ${uniq(fits.map((r) => r.conds.map(condText).join(" and "))).join(" or ")}, had ${got}`);
      else if (passing.every((r) => r.approval != null)) {
        const key = approvalKey(e);
        const answer = extras.approvals?.[key];
        const note = `${passing[0].approval} (age ${snap.age ?? "?"}, SPD ${TERM.get("SPD")?.(snap) ?? "?"})`;
        if (answer?.status === "approved") approved.push({ team: t, key, text: who, by: answer.by });
        else if (answer) add("violation", "Position change rejected", `${note}; rejected by an admin`, { key, status: "rejected" });
        else add("approval", "Position change needs approval", note, { key });
      }
    }

    // When?
    const w = e.wk, when = stage(e);
    if (when === "season" && w.week >= 18) {
      add("violation", "Position change window", "changes are closed in the playoffs");
    } else if (when === "season" && w.week + 1 > rules.lastWeek) {
      add("violation", "Position change window", `changes close after Week ${rules.lastWeek}`);
    }
    // Superstar / X-Factor: once per cycle.
    if (rules.eliteOnce && (e.dev ?? 0) >= 2) {
      const k = `${e.p}:${cycle(e)}`;
      const before = seen.get(k) || [];
      if (before.length) add("violation", "SS/XF once per season", `already moved ${moved(before)} this season`);
      seen.set(k, [...before, e]);
    }
    // Superstar / X-Factor: no second change at the re-sign stage.
    const blocks = rules.resignStage.eliteBlockedIfMovedEarlier && (e.dev ?? 0) >= 2;
    if (blocks && when === "resign") {
      const before = inWindow(earlier, cycle(e));
      // an earlier move whose own stage can't be told doesn't prove he moved inside the window
      const sure = before.filter((x) => stage(x) !== "unknown");
      if (sure.length) add("violation", "SS/XF re-sign change", `Superstar/X-Factor who already moved ${moved(sure)} between free agency and Week ${rules.lastWeek}, so he can't change again at the re-sign stage`);
      else if (before.length) add("review", "SS/XF re-sign change", `Superstar/X-Factor who moved ${moved(before)}, which may have been in free agency; then he can't change again at the re-sign stage`);
    }
    // only where the answer changes anything
    if (when === "unknown" && blocks) {
      const before = inWindow(earlier, w.year);
      add("review", "Re-sign stage or free agency", `first seen in the same sync as the first free-agent signing, so it can't be told which it was${before.length ? `; he already moved ${moved(before)}, so it isn't allowed if it was at the re-sign stage` : ""}`);
    }
  }
  notes.push(moves.length
    ? `${recent.length} position change${recent.length === 1 ? "" : "s"} checked (this season and last).`
    : "No position changes recorded yet. The site records them from each sync starting 2026-11-18, so earlier moves aren't known.");
  notes.push("Depth charts and formation subs aren't in EA's export, so those rules can't be checked here.");
  if (lsAllowed.length) notes.push(`Allowed by Long Snapper School: ${lsAllowed.join("; ")}.`);
  if (approved.length) notes.push(`Approved by an admin: ${approved.map((a) => a.text).join("; ")}.`);
  return { findings, notes, approved, checked: `${recent.length} position changes` };
}

/** Position changes, active roster size, cap space and the transaction-log rules. */
export function auditPlayers(d: LeagueData, h: LeagueHistory | null, input: LeagueRules | AuditRules, teamId?: number, extras: PlayerAuditExtras = {}): AuditResult {
  const rules = full(input);
  const pos = rules.positions.on ? positionFindings(d, h, rules.positions, teamId, extras) : null;
  const findings: Finding[] = pos?.findings ?? [];
  const notes: string[] = pos?.notes ?? ["Position change rules are turned off."];
  // roster and cap are for user teams: a CPU team has no user name in EA's data
  const teams = d.teams.filter((t) => t.user && (!teamId || t.id === teamId));
  if (rules.roster.on) {
    // Madden's rosters run past 53 outside the season, so only then
    if (d.season.stage !== 1) notes.push("Roster size is only checked during the regular season and playoffs.");
    else for (const t of teams) {
      const mine = rosterOf(d, t.id);
      const active = mine.filter((p) => !p.ps).length;
      if (mine.length && active !== rules.roster.size) {
        findings.push({ team: t.id, severity: "violation", rule: "Roster size", text: `${active} player${active === 1 ? "" : "s"} on the active roster (needs ${rules.roster.size}; practice squad not counted)` });
      }
    }
  }
  // cap.window "regular": Madden lets teams sit over the cap until the regular season starts
  if (rules.cap.on && rules.cap.window.from === "regular" && d.season.stage !== 1) {
    notes.push("Cap space is only checked from the first regular-season game until the offseason.");
  } else if (rules.cap.on) {
    // a cap worked out from contracts has no dead money in it: not enough to call a violation on
    const missing = teams.filter((t) => !t.cap.room || t.cap.fromContracts);
    for (const t of teams) {
      if (!missing.includes(t) && t.cap.available < rules.cap.min) {
        findings.push({ team: t.id, severity: "violation", rule: "Cap space", text: `${money(t.cap.available)} cap space (minimum ${money(rules.cap.min)})` });
      }
    }
    if (missing.length) notes.push(`Cap data missing for ${missing.map((t) => t.abbr).join(", ")}, so their cap space wasn't checked.`);
  }
  // a log the transaction rules can't read costs those findings only, never the rest of the audit
  try {
    const log = logFindings(d, h, rules, teamId, extras);
    findings.push(...log.findings);
    notes.push(...log.notes);
  } catch (e) {
    console.error("audit: the transaction rules failed", (e as Error).message);
    notes.push("The transaction log couldn't be read, so cuts, trades, signings and name changes weren't checked.");
  }
  return { kind: "players", findings, notes, checked: pos?.checked ?? `${teams.length} user teams`, ...(pos?.approved.length ? { approved: pos.approved } : {}) };
}

export const OUT_OF_SEASON = "Game rules are checked from Week 1 of the regular season through the Super Bowl.";
/** What's shown instead of "no rule breaks" for a result that's notChecked. */
export const NOT_CHECKED = "Game rules aren't checked right now.";

/** `cpuMarks` (/cpugame, cpuGames.ts): game id → the team whose user played it against the CPU. Such a game is checked
 *  for that side only, under the rules for playing the CPU, and only when EA reports it played (a /set force shows it
 *  simmed on the site), in the playoffs too. Season-long rules count it like any other game.
 *  `thisSeason` (/audit, the site's Audit page, the automatic posts): only the season being played (Nick, 2026-12-28).
 *  Nothing is checked outside the regular season and playoffs (the automatic posts' offseason catch-up leaves it off:
 *  autoAudit.ts), and a game of a later week than the league is in can't
 *  have been played, so a final there is left over from last season and counts as not played. /cpugame's check
 *  (cpuChecks.ts) leaves it off: it looks at one marked game, and an empty answer there reads as "no violations". */
export function auditGames(d: LeagueData, input: LeagueRules | AuditRules, teamId?: number, cpuMarks?: ReadonlyMap<number, number>, o: { thisSeason?: boolean } = {}): AuditResult {
  if (o.thisSeason && d.season.stage !== 1) return { kind: "games", findings: [], notes: [OUT_OF_SEASON], checked: "0 games", notChecked: true };
  const played = (x: LeagueData["games"][number]) => x.final && !(o.thisSeason && x.week > d.season.week);
  const rules = full(input);
  const g = rules.games, pad = rules.padding;
  const playerCaps = pad.playerCaps.on ? (Object.entries(pad.playerCaps.caps) as [CapStat, number][]) : [];
  const teamPoints = pad.playerCaps.on ? pad.playerCaps.teamPoints : null;
  const vsCpu = pad.playerCaps.scope === "vsCpuPlayed";
  const teams = new Map(d.teams.map((t) => [t.id, t]));
  const players = new Map(d.players.map((p) => [p.id, p]));
  // Season-long rules (catch share, pass/rush TD split) count every finished game, simmed or not (Nick, 2026-12-10);
  // only the per-game rules (catches in a game, play calling, padding) skip sims.
  const finals = d.games.filter((x) => x.stage === 1 && played(x) && x.home && x.away);
  const counted = (x: (typeof finals)[number]) => g.includePlayoffs || x.week < 18;
  const inScope = finals.filter(counted);
  // a /cpugame game is checked in the playoffs too, whatever the league's other games do (Nick)
  const marked = new Map<number, number>();
  for (const x of finals) { const t = cpuMarks?.get(x.id); if (t === x.home || t === x.away) marked.set(x.id, t); }
  const games = finals.filter((x) => (marked.has(x.id) ? eaSimmedOf(x) === false : counted(x) && (x.simmed === false || (x.simmed == null && g.includeUnknown))));
  const gameById = new Map(games.map((x) => [x.id, x]));
  const seasonById = new Map(inScope.map((x) => [x.id, x]));
  const human = (t: Team | undefined) => Boolean(t?.user);
  const findings: Finding[] = [];
  const unknown = games.filter((x) => x.simmed == null).length;
  const simmed = d.games.filter((x) => x.stage === 1 && played(x) && x.simmed === true && !(marked.has(x.id) && eaSimmedOf(x) === false)).length;
  const label = (id: number) => {
    const x = gameById.get(id)!;
    return `${x.week >= 18 ? ["Wild Card", "Divisional", "Conference", "", "Super Bowl"][x.week - 18] : `Wk ${x.week + 1}`} ${teams.get(x.away)?.abbr} @ ${teams.get(x.home)?.abbr}${x.simmed == null ? " (sim?)" : ""}`;
  };

  // Per team per game, and season totals per team. pass: attempts + sacks; run: rush attempts.
  type Agg = { rc: number; ptd: number; rtd: number; pass: number; run: number; byP: Map<number, number> };
  const perGame = new Map<string, Agg>(), season = new Map<number, Agg>();
  const agg = (m: Map<string | number, Agg>, k: string | number) => m.get(k) || m.set(k, { rc: 0, ptd: 0, rtd: 0, pass: 0, run: 0, byP: new Map() }).get(k)!;
  for (const l of d.lines) {
    if ((!seasonById.has(l.g) && !gameById.has(l.g)) || (teamId && l.t !== teamId)) continue;
    const user = human(teams.get(l.t)), only = marked.get(l.g);
    const targets = user && seasonById.has(l.g) ? [agg(season as Map<string | number, Agg>, l.t)] : [];
    if (gameById.has(l.g) && (only == null ? user : l.t === only)) targets.push(agg(perGame as Map<string | number, Agg>, `${l.g}:${l.t}`));
    for (const a of targets) {
      a.rc += l.rc || 0; a.ptd += l.ptd || 0; a.rtd += l.rtd || 0;
      a.pass += (l.pa || 0) + (l.psk || 0); a.run += l.ra || 0;
      if (l.rc) a.byP.set(l.p, (a.byP.get(l.p) || 0) + l.rc);
    }
  }
  /** A finding about one game. */
  const inGame = (gid: number, f: Finding) => { findingGames.set(f, gid); findings.push(f); };
  for (const [k, a] of perGame) {
    const [gid, tid] = k.split(":").map(Number);
    for (const [pid, rc] of g.catchGame.on ? a.byP : []) {
      if (rc < g.catchGame.catches || rc / a.rc <= g.catchGame.share) continue;
      const p = players.get(pid);
      inGame(gid, { team: tid, severity: "violation", rule: "Catches in a game", players: [pid], text: `${p ? name(p) : pid} (${p?.pos ?? "?"}): ${rc} of ${a.rc} catches (${pct(rc / a.rc)}) in ${label(gid)}; limit ${pct(g.catchGame.share)} at ${g.catchGame.catches}+` });
    }
  }
  const regDone = !d.games.some((x) => x.stage === 1 && x.week < 18 && x.home && x.away && !played(x));
  const sev: Finding["severity"] = regDone ? "violation" : "watch";
  // near a limit is only news while it can still be crossed: an offseason pull can list an old game as unplayed
  const running = !regDone && d.season.stage === 1;
  const tail = regDone ? "" : " so far";
  // Games behind each team's season totals, so a commissioner can see how many were sims.
  const basis = (tid: number) => {
    const mine = inScope.filter((x) => x.home === tid || x.away === tid);
    const sims = mine.filter((x) => x.simmed === true).length;
    return ` (${mine.length} game${mine.length === 1 ? "" : "s"}${sims ? `, ${sims} simmed` : ""})`;
  };
  for (const [tid, a] of season) {
    for (const [pid, rc] of g.seasonCatch.on ? a.byP : []) {
      if (a.rc < 20) continue;
      const over = rc / a.rc > g.seasonCatch.share;
      if (!over && !(running && nearLimit(rc / a.rc, g.seasonCatch.share))) continue;
      const p = players.get(pid);
      findings.push({ team: tid, severity: sev, rule: "Season catch share", players: [pid], text: `${p ? name(p) : pid} (${p?.pos ?? "?"}): ${rc} of ${a.rc} team catches (${pct(rc / a.rc)})${tail}${basis(tid)}; limit ${pct(g.seasonCatch.share)}${over ? "" : ` · ${NEAR_LIMIT}`}` });
    }
    const tds = a.ptd + a.rtd;
    const max = g.tdSplit.passShare;
    const over = a.ptd / tds > max;
    if (g.tdSplit.on && tds >= 5 && (over || (running && nearLimit(a.ptd / tds, max)))) {
      const need = Math.ceil(a.ptd * (1 - max) / max - a.rtd);
      findings.push({ team: tid, severity: sev, rule: "Pass/rush TD split", text: `${a.ptd} passing to ${a.rtd} rushing TDs (${pct(a.ptd / tds)} passing)${tail}${basis(tid)}; limit ${Math.round(max * 100)}/${Math.round(100 - max * 100)}${regDone ? "" : over ? ` · needs ${need} more rushing TD${need === 1 ? "" : "s"} at this pace` : ` · ${NEAR_LIMIT}`}` });
    }
  }
  // Play calling: either way over the share, in a played game. A game decided by blowoutMargin or more (0: never) lets
  // the loser pass, and the winner run, up to blowoutShare.
  if (g.playCall.on) {
    for (const [k, a] of perGame) {
      const [gid, tid] = k.split(":").map(Number);
      const plays = a.pass + a.run;
      if (!plays) continue;
      const passing = a.pass >= a.run;
      const share = (passing ? a.pass : a.run) / plays;
      if (share <= g.playCall.share) continue;
      const x = gameById.get(gid)!;
      // how much this team lost by (negative: won by). A tie, a missing score or a team that isn't in the game: none
      const behind = tid === x.home ? x.as - x.hs : tid === x.away ? x.hs - x.as : 0;
      const grace = playGrace(g.playCall) && Math.abs(behind) >= g.playCall.blowoutMargin && (passing ? behind > 0 : behind < 0);
      const limit = grace ? g.playCall.blowoutShare : g.playCall.share;
      if (share <= limit) continue;
      inGame(gid, { team: tid, severity: "violation", rule: "Play-calling split", text: `${pct(share)} ${passing ? "passing" : "running"} (${a.pass} pass plays, ${a.run} runs) in ${label(gid)}${grace ? ` (${behind > 0 ? "lost" : "won"} by ${Math.abs(behind)}: limit ${pct(limit)})` : `; limit ${pct(limit)} either way`}` });
    }
  }
  if (pad.blowout.on) {
    for (const x of games) {
      const margin = Math.abs(x.hs - x.as), winner = x.hs > x.as ? x.home : x.away;
      const theirs = marked.has(x.id) ? winner === marked.get(x.id) : human(teams.get(winner));
      if (margin <= pad.blowout.margin || !theirs || (teamId && winner !== teamId)) continue;
      inGame(x.id, { team: winner, severity: "violation", rule: "Blowout margin", text: `won ${label(x.id)} by ${margin} (${Math.max(x.hs, x.as)}–${Math.min(x.hs, x.as)}); limit ${pad.blowout.margin}` });
    }
  }
  // Stat limits: every game checked above, or only a user's games against the CPU that were really played
  // (sim status seen as played: a simmed or unknown one never counts, whatever includeUnknown says).
  // Who had a user is read from the game's own record. A game from before that was kept is judged on today's
  // owners, so anything found in it is only for review.
  const sides = (x: (typeof games)[number]) => x.hadUser ?? { home: human(teams.get(x.home)), away: human(teams.get(x.away)) };
  const oneUser = (x: (typeof games)[number]) => sides(x).home !== sides(x).away;
  const userIn = (x: (typeof games)[number], tid: number) =>
    marked.has(x.id) ? tid === marked.get(x.id) : !vsCpu ? human(teams.get(tid)) : tid === x.home ? sides(x).home : tid === x.away && sides(x).away;
  const sure = (x: (typeof games)[number]) => marked.has(x.id) || !vsCpu || Boolean(x.hadUser);
  const capSeverity = (x: (typeof games)[number]): Finding["severity"] => (sure(x) ? "violation" : "review");
  const unsureOwners = (x: (typeof games)[number]) => (sure(x) ? "" : " (user/CPU taken from current owners)");
  const capGames = vsCpu ? new Set(games.filter((x) => marked.has(x.id) || (x.simmed === false && oneUser(x))).map((x) => x.id)) : new Set(gameById.keys());
  const against = vsCpu ? " vs the CPU" : "";
  if (playerCaps.length) {
    for (const l of d.lines) {
      const x = gameById.get(l.g);
      if (!x || !capGames.has(l.g) || (teamId && l.t !== teamId) || !userIn(x, l.t)) continue;
      for (const [stat, max] of playerCaps) {
        const cap: { fields: readonly (keyof StatLine)[]; label: string; positions?: readonly string[] } = CAP_STATS[stat];
        const p = players.get(l.p);
        if (cap.positions && !cap.positions.includes(p?.pos ?? "")) continue;
        const v = cap.fields.reduce((n, f) => n + (l[f] || 0), 0);
        if (v <= max) continue;
        inGame(x.id, { team: l.t, severity: capSeverity(x), rule: "Player game cap", players: [l.p], text: `${p ? name(p) : l.p} (${p?.pos ?? "?"}): ${v} ${cap.label} in ${label(l.g)}${against}; limit ${max}${unsureOwners(x)}` });
      }
    }
  }
  if (teamPoints != null) {
    for (const x of games) {
      if (!capGames.has(x.id)) continue;
      for (const [tid, points] of [[x.home, x.hs], [x.away, x.as]] as const) {
        if (points <= teamPoints || !userIn(x, tid) || (teamId && tid !== teamId)) continue;
        inGame(x.id, { team: tid, severity: capSeverity(x), rule: "Team points cap", text: `scored ${points} in ${label(x.id)}${against}; limit ${teamPoints}${unsureOwners(x)}` });
      }
    }
  }
  const notes = [
    `${games.length} played game${games.length === 1 ? "" : "s"} checked for per-game rules; ${simmed} simmed game${simmed === 1 ? "" : "s"} left out of those but counted in season totals${g.includePlayoffs ? "" : " (regular season only)"}.`,
  ];
  if (unknown) notes.push(`${unknown} game${unknown === 1 ? "'s" : "s'"} sim status was never seen by a sync, so ${unknown === 1 ? "it's" : "they're"} counted as user games and marked "sim?".`);
  if (vsCpu && (playerCaps.length || teamPoints != null)) {
    const unsure = inScope.filter((x) => x.simmed == null && oneUser(x)).length;
    notes.push(`Stat limits against the CPU: ${capGames.size} played game${capGames.size === 1 ? "" : "s"} checked${unsure ? `; ${unsure} left out because it isn't known whether ${unsure === 1 ? "it was" : "they were"} played or simmed` : ""}.`);
  }
  if (marked.size) notes.push(`Marked as played vs the CPU with /cpugame: ${marked.size} game${marked.size === 1 ? "" : "s"}. Only that user's side is checked, and only when EA reports the game played.`);
  if (d.lineTeamFix?.fixed) notes.push(`${d.lineTeamFix.fixed} stat lines EA had moved to a player's new team were put back on the team he played for${d.lineTeamFix.unresolved ? ` (${d.lineTeamFix.unresolved} couldn't be placed)` : ""}.`);
  if (!regDone && (g.seasonCatch.on || g.tdSplit.on)) notes.push(`Season limits are marked ⚠️ until the regular season ends, since they apply to final numbers. Until then, players and teams within ${NEAR * 100} points of a limit are listed too.`);
  if (pad.lateLead.on) notes.push("Late-lead aggression is turned on but isn't checked: the league data has no play-by-play.");
  return { kind: "games", findings, notes, checked: `${games.length} games` };
}

/** Every ability title the rules can match: Madden 27's list plus whatever players in this league hold. */
export function knownAbilityTitles(d: LeagueData, base: string[]) {
  return [...new Set([...base, ...d.players.flatMap((p) => p.abilities.map((a) => a.title))])].sort();
}

/** Rule names that match no ability anyone knows of (likely typos). */
export function unknownAbilityNames(rules: AuditRules["abilities"], titles: string[]) {
  const { banned, limited } = parseAbilityRules(rules);
  const names = [...banned.map((b) => b.name), ...limited.flatMap((l) => l.names)];
  return names.filter((n) => !titles.some((t) => matches(n, t)));
}

const clipped = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** The rules one audit checks, in words, from the league's settings. */
export function describeRules(r: LeagueRules, kind: AuditResult["kind"]): string[] {
  const out: string[] = [];
  if (kind === "abilities") {
    const { banned, limited, teamCaps, duplicates } = r.abilities;
    const rules = parseAbilityRules(toAuditRules(r).abilities);
    if (banned.on && rules.banned.length) out.push(clipped(`Banned: ${rules.banned.map((b) => `${b.name}${b.unless ? ` (unless ${condsText(b.unless)})` : b.unread ? ` (its "unless" couldn't be read)` : ""}`).join(", ")}.`, 300));
    if (limited.on && rules.limited.length) out.push(`Limited abilities: ${rules.limited.length} roster limits from the league's list.`);
    if (teamCaps.on) {
      const caps = [
        ...(teamCaps.total != null ? [`${teamCaps.total} in all`] : []),
        ...ABILITY_TIERS.flatMap((t) => (teamCaps.perTier?.[t] != null ? [`${teamCaps.perTier[t]} ${t}`] : [])),
        ...(["offense", "defense"] as const).flatMap((s) => (teamCaps.perSide?.[s] != null ? [`${teamCaps.perSide[s]} on ${s}`] : [])),
      ];
      if (caps.length) out.push(`Abilities per team, at most: ${caps.join(", ")}.`);
    }
    if (duplicates.on) out.push(`The same ability at most ${duplicates.max} per ${duplicates.scope === "team" ? "team" : duplicates.scope === "side" ? "side of the ball" : "position group"} (limited abilities follow their own line).`);
  } else if (kind === "games") {
    const g = r.games, pad = r.padding;
    if (g.catchGame.on) out.push(`In a game, a player with ${g.catchGame.catches}+ catches has at most ${pct(g.catchGame.share)} of his team's.`);
    if (g.seasonCatch.on) out.push(`Season: no player over ${pct(g.seasonCatch.share)} of his team's catches.`);
    if (g.tdSplit.on) out.push(`Season: passing TDs at most ${pct(g.tdSplit.passShare)} of passing + rushing TDs.`);
    if (g.playCall.on) out.push(`In a game, neither pass plays (attempts + sacks) nor runs over ${pct(g.playCall.share)}${playGrace(g.playCall) ? ` (decided by ${g.playCall.blowoutMargin}+: the loser may pass, and the winner run, up to ${pct(g.playCall.blowoutShare)})` : ""}.`);
    if (pad.blowout.on) out.push(`A user wins by at most ${pad.blowout.margin}.`);
    const caps = (Object.entries(pad.playerCaps.caps) as [CapStat, number][]).map(([k, v]) => `${v} ${CAP_STATS[k].label}`);
    const where = pad.playerCaps.scope === "vsCpuPlayed" ? "a user playing the CPU (played games only)" : "a game";
    if (pad.playerCaps.on && caps.length) out.push(`Per player in ${where}, at most: ${caps.join(", ")}.`);
    if (pad.playerCaps.on && pad.playerCaps.teamPoints != null) out.push(`A team in ${where} scores at most ${pad.playerCaps.teamPoints}.`);
    if (pad.lateLead.on) out.push(`Late-lead aggression with a ${pad.lateLead.lead}+ point lead (not checked automatically).`);
    if (pad.text.trim()) out.push(clipped(`Also (not checked): ${pad.text.trim()}`, 300));
  } else {
    const p = r.positions;
    if (p.on) {
      out.push(`Position changes: free agency through Week ${p.lastWeek}, and the re-sign stage; closed in the playoffs.`);
      if (p.eliteOnce) out.push("A Superstar/X-Factor changes position once per season (free agency through the re-sign stage).");
      if (p.resignStage.on && p.resignStage.eliteBlockedIfMovedEarlier) out.push(`A Superstar/X-Factor who changed between free agency and Week ${p.lastWeek} can't change again at the re-sign stage, which lasts until the offseason's first free-agent signing.`);
      const changes = lines(p.changes).map((l) => l.replace(APPROVAL_SUFFIX, " (needs an admin's approval)"));
      out.push(clipped(changes.length ? `Allowed: ${changes.join("; ")}. Nothing else.` : "No position changes are allowed.", 400));
      if (p.moveBack.on) {
        out.push(`${p.moveBack.requireRules ? "Going back to an original position needs that change's requirements now" : "A player can go back to his original position in a later season"}${p.moveBack.newArrivalException ? "; one just traded for or signed can revert before his new team plays" : ""}.`);
      }
      if (p.longSnapper.on) out.push("A rookie TE or OL can move to LS with Long Snapper School.");
    }
    if (r.roster.on) out.push(`User teams: an active roster of ${r.roster.size} (IR counts, practice squad doesn't), regular season and playoffs.`);
    if (r.cap.on) out.push(`User teams: cap space at least ${money(r.cap.min)}${r.cap.window.from === "regular" ? ", from the first regular-season game until the offseason" : ""}.`);
    out.push(...describeLogRules(r));
  }
  return out.length ? out : ["No rules are turned on for this audit."];
}
