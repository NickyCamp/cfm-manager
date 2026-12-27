// The Rules editor's form (Admin -> Rules): the rules document with numbers as typed text (shares as percents), so a box can be
// emptied and retyped. fromForm gives back a document for checkRules, which says what's wrong; nothing is judged here. Pure.

import { KNEEL_TIMES } from "./kneelChart";
import { sectionGroup } from "./ruleGroups";
import { subPoint } from "./rulesText";
import { ABILITY_TIERS, CAP_STATS, isPreset, presetRules, RULE_PRESETS, type AbilityTier, type CapScope, type CapStat, type DuplicateScope, type LeagueRules, type PresetKey, type WrittenSection } from "./rules";

export const PRESET_LABEL: Record<PresetKey, string> = { blank: "Blank", basic: "Basic", standard: "Standard", strict: "Strict" };
export const PRESET_HINT: Record<PresetKey, string> = {
  blank: "Nothing checked and nothing written.",
  basic: "The original checks: abilities, position changes, catches and the touchdown split.",
  standard: "Adds play calling, roster and cap, stat limits against the CPU and the transaction rules.",
  strict: "Every check on except an earlier trade deadline, with tighter numbers.",
};

/** The editor's groups, in order, and the parts of the document each holds. */
export const RULE_GROUPS = [
  ["abilities", "Abilities"], ["positions", "Position changes"], ["games", "Games"], ["roster", "Roster size"], ["cap", "Cap space"],
  ["padding", "Stat padding"], ["cuts", "Cuts"], ["trades", "Trades"], ["signings", "Signings"], ["names", "Name changes"],
  ["skillPoints", "Skill points"], ["sections", "Written sections"],
] as const;
export type GroupKey = (typeof RULE_GROUPS)[number][0];

export type RulesForm = {
  preset: string;
  abilities: {
    banned: { on: boolean; text: string };
    limited: { on: boolean; text: string };
    teamCaps: { on: boolean; total: string; perTier: Record<AbilityTier, string>; offense: string; defense: string };
    duplicates: { on: boolean; max: string; scope: DuplicateScope };
  };
  positions: Omit<LeagueRules["positions"], "lastWeek"> & { lastWeek: string };
  games: {
    catchGame: { on: boolean; catches: string; share: string };
    seasonCatch: { on: boolean; share: string };
    tdSplit: { on: boolean; passShare: string };
    playCall: { on: boolean; share: string; blowoutMargin: string; blowoutShare: string };
    includeUnknown: boolean;
    includePlayoffs: boolean;
  };
  roster: { on: boolean; size: string };
  cap: { on: boolean; min: string; from: "regular" | "always" };
  padding: {
    blowout: { on: boolean; margin: string };
    playerCaps: { on: boolean; scope: CapScope; caps: Record<CapStat, string>; teamPoints: string };
    lateLead: { on: boolean; lead: string };
    text: string;
  };
  cuts: { on: boolean; offseason: { on: boolean; ovr: string }; season: { on: boolean; ovr: string }; late: { on: boolean }; lastWeek: string; elite: boolean };
  trades: {
    on: boolean;
    window: { on: boolean; lastWeek: string };
    seasonLimit: { on: boolean; max: string };
    firstRounders: { on: boolean; max: string };
    noFlip: { on: boolean };
    reacquire: { on: boolean };
  };
  signings: { on: boolean; resignCut: { on: boolean }; preseason: { on: boolean; max: string } };
  names: { on: boolean };
  skillPoints: { on: boolean; limits: { season: string; week: string; points: string }[] };
  autoAudit: { on: boolean };
  /** `times`: as typed, by the defense's timeouts (0 to 3). */
  kneelChart: { on: boolean; times: string[] };
  sections: WrittenSection[];
};

const s = (n: number | null | undefined) => (n == null ? "" : String(n));
const pc = (share: number) => String(Math.round(share * 10_000) / 100);
const record = <K extends string>(keys: readonly K[], value: (k: K) => string) => Object.fromEntries(keys.map((k) => [k, value(k)])) as Record<K, string>;
const STATS = Object.keys(CAP_STATS) as CapStat[];

export function toForm(rules: LeagueRules): RulesForm {
  const r = structuredClone(rules);
  const { teamCaps, duplicates } = r.abilities;
  const g = r.games, pad = r.padding;
  return {
    preset: r.preset,
    abilities: {
      banned: r.abilities.banned,
      limited: r.abilities.limited,
      teamCaps: {
        on: teamCaps.on, total: s(teamCaps.total), perTier: record(ABILITY_TIERS, (t) => s(teamCaps.perTier?.[t])),
        offense: s(teamCaps.perSide?.offense), defense: s(teamCaps.perSide?.defense),
      },
      duplicates: { on: duplicates.on, max: s(duplicates.max), scope: duplicates.scope },
    },
    positions: { ...r.positions, lastWeek: s(r.positions.lastWeek) },
    games: {
      catchGame: { on: g.catchGame.on, catches: s(g.catchGame.catches), share: pc(g.catchGame.share) },
      seasonCatch: { on: g.seasonCatch.on, share: pc(g.seasonCatch.share) },
      tdSplit: { on: g.tdSplit.on, passShare: pc(g.tdSplit.passShare) },
      playCall: { on: g.playCall.on, share: pc(g.playCall.share), blowoutMargin: s(g.playCall.blowoutMargin), blowoutShare: pc(g.playCall.blowoutShare) },
      includeUnknown: g.includeUnknown,
      includePlayoffs: g.includePlayoffs,
    },
    roster: { on: r.roster.on, size: s(r.roster.size) },
    cap: { on: r.cap.on, min: s(r.cap.min), from: r.cap.window.from },
    padding: {
      blowout: { on: pad.blowout.on, margin: s(pad.blowout.margin) },
      playerCaps: { on: pad.playerCaps.on, scope: pad.playerCaps.scope, caps: record(STATS, (k) => s(pad.playerCaps.caps[k])), teamPoints: s(pad.playerCaps.teamPoints) },
      lateLead: { on: pad.lateLead.on, lead: s(pad.lateLead.lead) },
      text: pad.text,
    },
    cuts: {
      ...r.cuts, lastWeek: s(r.cuts.lastWeek),
      offseason: { on: r.cuts.offseason.on, ovr: s(r.cuts.offseason.ovr) },
      season: { on: r.cuts.season.on, ovr: s(r.cuts.season.ovr) },
    },
    trades: {
      ...r.trades,
      window: { on: r.trades.window.on, lastWeek: s(r.trades.window.lastWeek) },
      seasonLimit: { on: r.trades.seasonLimit.on, max: s(r.trades.seasonLimit.max) },
      firstRounders: { on: r.trades.firstRounders.on, max: s(r.trades.firstRounders.max) },
    },
    signings: { ...r.signings, preseason: { on: r.signings.preseason.on, max: s(r.signings.preseason.max) } },
    names: r.names,
    skillPoints: { on: r.skillPoints.on, limits: r.skillPoints.limits.map((l) => ({ season: s(l.season), week: s(l.week), points: s(l.points) })) },
    autoAudit: r.autoAudit,
    kneelChart: { on: r.kneelChart.on, times: KNEEL_TIMES.map((_, n) => r.kneelChart.rows.find((x) => x.timeouts === n)?.time ?? "can't") },
    sections: r.sections,
  };
}

/** A typed number; anything else is passed on as typed, for the checks to refuse by name. */
const n = (text: string): number | string => (text.trim() !== "" && Number.isFinite(Number(text)) ? Number(text) : text);
/** A typed percent as a share of 1. */
const share = (text: string): number | string => (typeof n(text) === "number" ? Math.round(Number(text) * 100) / 10_000 : text);
/** A limit that can be left empty (no limit). */
const opt = (text: string) => (text.trim() === "" ? null : n(text));

/** The document the form holds, unchecked: give it to checkRules. */
export function fromForm(f: RulesForm): unknown {
  const { teamCaps, duplicates } = f.abilities;
  const tiers = ABILITY_TIERS.filter((t) => teamCaps.perTier[t].trim() !== "");
  const g = f.games, pad = f.padding;
  return {
    preset: f.preset,
    abilities: {
      banned: f.abilities.banned,
      limited: f.abilities.limited,
      teamCaps: {
        on: teamCaps.on,
        total: opt(teamCaps.total),
        perTier: tiers.length ? Object.fromEntries(tiers.map((t) => [t, n(teamCaps.perTier[t])])) : null,
        perSide: teamCaps.offense.trim() || teamCaps.defense.trim() ? { offense: opt(teamCaps.offense), defense: opt(teamCaps.defense) } : null,
      },
      duplicates: { on: duplicates.on, max: n(duplicates.max), scope: duplicates.scope },
    },
    positions: { ...f.positions, lastWeek: n(f.positions.lastWeek) },
    games: {
      catchGame: { on: g.catchGame.on, catches: n(g.catchGame.catches), share: share(g.catchGame.share) },
      seasonCatch: { on: g.seasonCatch.on, share: share(g.seasonCatch.share) },
      tdSplit: { on: g.tdSplit.on, passShare: share(g.tdSplit.passShare) },
      playCall: { on: g.playCall.on, share: share(g.playCall.share), blowoutMargin: n(g.playCall.blowoutMargin), blowoutShare: share(g.playCall.blowoutShare) },
      includeUnknown: g.includeUnknown,
      includePlayoffs: g.includePlayoffs,
    },
    roster: { on: f.roster.on, size: n(f.roster.size) },
    cap: { on: f.cap.on, min: n(f.cap.min), window: { from: f.cap.from, until: "offseason" } },
    padding: {
      blowout: { on: pad.blowout.on, margin: n(pad.blowout.margin) },
      playerCaps: {
        on: pad.playerCaps.on, scope: pad.playerCaps.scope,
        caps: Object.fromEntries(STATS.filter((k) => pad.playerCaps.caps[k].trim() !== "").map((k) => [k, n(pad.playerCaps.caps[k])])),
        teamPoints: opt(pad.playerCaps.teamPoints),
      },
      lateLead: { on: pad.lateLead.on, lead: n(pad.lateLead.lead) },
      text: pad.text,
    },
    cuts: {
      ...f.cuts, lastWeek: n(f.cuts.lastWeek),
      offseason: { on: f.cuts.offseason.on, ovr: n(f.cuts.offseason.ovr) },
      season: { on: f.cuts.season.on, ovr: n(f.cuts.season.ovr) },
    },
    trades: {
      ...f.trades,
      window: { on: f.trades.window.on, lastWeek: n(f.trades.window.lastWeek) },
      seasonLimit: { on: f.trades.seasonLimit.on, max: n(f.trades.seasonLimit.max) },
      firstRounders: { on: f.trades.firstRounders.on, max: n(f.trades.firstRounders.max) },
    },
    signings: { ...f.signings, preseason: { on: f.signings.preseason.on, max: n(f.signings.preseason.max) } },
    names: f.names,
    skillPoints: { on: f.skillPoints.on, limits: f.skillPoints.limits.map((l) => ({ season: n(l.season), week: n(l.week), points: n(l.points) })) },
    autoAudit: f.autoAudit,
    kneelChart: { on: f.kneelChart.on, rows: f.kneelChart.times.map((time, timeouts) => ({ timeouts, time })) },
    sections: f.sections,
  };
}

/** The template the form is exactly, whatever it says it started from; null: the league's own ("Custom").
 *  The automatic posts and kneel chart switches aren't rules, so they don't count (the chart's times do). */
export function templateOf(form: RulesForm): PresetKey | null {
  // a section's group counts by where it lands: a template saved before sections had one is still that template
  const same = (f: RulesForm) => JSON.stringify({ ...f, preset: "", autoAudit: null, kneelChart: f.kneelChart.times, sections: f.sections.map((s) => [s.title, s.body, sectionGroup(s)]) });
  const mine = same(form);
  return (Object.keys(RULE_PRESETS) as PresetKey[]).find((k) => same(toForm(RULE_PRESETS[k])) === mine) ?? null;
}

/** The template a group is put back to: the one the rules started from, else Standard. */
export const basePreset = (preset: string): PresetKey => (isPreset(preset) ? preset : "standard");

/** `form` with one group put back to its template's. The kneel chart is edited among the written sections, so goes with them. */
export function resetGroup(form: RulesForm, group: GroupKey): RulesForm {
  const base = toForm(presetRules(basePreset(form.preset)));
  return { ...form, [group]: base[group], ...(group === "sections" ? { kneelChart: base.kneelChart } : {}) };
}

/** A group's rules that have their own switch, on or off (for the group's heading). */
export function groupState(f: RulesForm, group: GroupKey): string {
  const count = (flags: boolean[]) => {
    const on = flags.filter(Boolean).length;
    return on === flags.length ? "On" : on ? `${on} of ${flags.length} on` : "Off";
  };
  switch (group) {
    case "abilities": return count([f.abilities.banned.on, f.abilities.limited.on, f.abilities.teamCaps.on, f.abilities.duplicates.on]);
    case "games": return count([f.games.catchGame.on, f.games.seasonCatch.on, f.games.tdSplit.on, f.games.playCall.on]);
    case "padding": return count([f.padding.blowout.on, f.padding.playerCaps.on, f.padding.lateLead.on]);
    case "sections": return `${f.sections.length}`;
    default: return f[group].on ? "On" : "Off";
  }
}

/**
 * The written section editor's Indent and Outdent: the lines the selection (`start` to `end`) touches, made sub-points of the
 * line above (`by` 1: two spaces before the dash, which is added if the line has none) or brought back out (-1).
 * `bulletsOnly`: lines without a dash are left alone (the Tab key, which must still leave the box from them). Gives the new
 * text and selection; null when there's nothing to change.
 */
export function indentLines(text: string, start: number, end: number, by: 1 | -1, bulletsOnly = false): { text: string; start: number; end: number } | null {
  let at = 0, from = start, to = end, changed = false;
  const out = text.split("\n").map((line) => {
    const head = at, tail = at + line.length;
    at = tail + 1;
    // a selection ending at the very start of a line doesn't take that line in
    if (tail < start || head > end || (head === end && end > start) || !line.trim()) return line;
    const sub = subPoint(line) !== undefined, bullet = /^\s*[-•]\s/.test(line);
    let next = line;
    if (by === 1 && !sub && (bullet || !bulletsOnly)) next = bullet ? `  ${line.trimStart()}` : `  - ${line.trimStart()}`;
    else if (by === -1 && sub) next = line.trimStart();
    if (next === line) return line;
    changed = true;
    const moved = next.length - line.length;
    if (head < start) from += Math.max(moved, head - start);
    else if (head === start && moved > 0 && start === end) from += moved;
    if (head < end || (head === end && start === end)) to += Math.max(moved, head - end);
    return next;
  });
  return changed ? { text: out.join("\n"), start: from, end: to } : null;
}

/** The checks speak of shares as fractions of 1; the form has percents. */
export const formErrors = (errors: string[]) => errors.map((e) =>
  e.replace(/should be a number from (0\.\d+) to 1, not (-?[\d.]+)\./, (_, lo: string, got: string) => `should be a percent from ${Number(lo) * 100} to 100, not ${Math.round(Number(got) * 10_000) / 100}.`));
