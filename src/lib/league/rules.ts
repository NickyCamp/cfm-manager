// A league's rules as one document (Nick, 2026-12-22): every rule with its own on/off and numbers. A league builds its rules
// in Admin -> Rules, from scratch or starting from a template (Blank, Basic, Standard, Strict; none is one league's), and can
// change any setting; its saved version is what counts. Stored in leagues.settings.rules. Pure: the checks are in audit.ts.
//
// Basic's checks are the audit as it was before these documents, and what a league with nothing saved gets (DEFAULT_RULES).
//
// rulesFrom(settings): settings.rules if it reads cleanly, else the older settings.audit carried over onto the default,
// else the default. It never throws: a bad saved document only costs a note on the audit.
//
// AuditRules is the older, smaller shape the ability recommender uses; it is derived from the document (toAuditRules).
// The Rules editor edits the document itself (rulesForm.ts, saveRules).

import { defaultKneelChart, readKneelChart, type KneelChart } from "./kneelChart";
import { isSectionGroup, type SectionGroup } from "./ruleGroups";
import { TEMPLATE_SECTIONS } from "./templateSections";
import type { StatLine } from "./types";

export const ABILITY_TIERS = ["Bronze", "Silver", "Gold", "X-Factor"] as const;
export type AbilityTier = (typeof ABILITY_TIERS)[number];

/** Per-player game caps: the stats a player's line in one game has (the StatLine fields in `fields`, added
 *  up). `positions`: only players at these positions. */
export const CAP_STATS = {
  passYds: { fields: ["py"], label: "passing yards" },
  passTds: { fields: ["ptd"], label: "passing TDs" },
  rushYds: { fields: ["ry"], label: "rushing yards" },
  rushTds: { fields: ["rtd"], label: "rushing TDs" },
  recYds: { fields: ["rcy"], label: "receiving yards" },
  recTds: { fields: ["rctd"], label: "receiving TDs" },
  skillTds: { fields: ["rtd", "rctd"], label: "total TDs (RB/WR/TE)", positions: ["HB", "FB", "WR", "TE"] },
  sacks: { fields: ["sk"], label: "sacks" },
  ints: { fields: ["int"], label: "interceptions" },
} as const satisfies Record<string, { fields: readonly (keyof StatLine)[]; label: string; positions?: readonly string[] }>;
export type CapStat = keyof typeof CAP_STATS;

/** "all": every played game of a user team. "vsCpuPlayed": only a user against the CPU, in a game the site
 *  knows was played (never a simmed one, or one whose sim status it never saw). */
export type CapScope = "all" | "vsCpuPlayed";

export type DuplicateScope = "team" | "side" | "group";

export type LeagueRules = {
  /** The template it started from ("blank", "basic", "standard", "strict") or "custom". Only information: the settings below are
   *  what counts. */
  preset: string;
  abilities: {
    banned: { on: boolean; text: string };
    limited: { on: boolean; text: string };
    teamCaps: {
      on: boolean;
      total: number | null;
      perTier: Partial<Record<AbilityTier, number>> | null;
      perSide: { offense: number | null; defense: number | null } | null;
    };
    /** The same ability at most `max` times per team, side of the ball or position group. An ability
     *  with its own line in the limited list follows that line instead. */
    duplicates: { on: boolean; max: number; scope: DuplicateScope };
  };
  positions: {
    on: boolean;
    changes: string;
    /** Changes run from free agency through this regular-season week (1-18); the playoffs are closed. */
    lastWeek: number;
    /** Superstar / X-Factor players (dev at the time) change position once per cycle: free agency through
     *  the re-sign stage. */
    eliteOnce: boolean;
    /** Tell the re-sign stage apart from the rest of the offseason (it lasts until the first free-agent
     *  signing), and bar a Superstar / X-Factor who already changed between free agency and `lastWeek`
     *  that season from changing again in it. Off: the offseason is one open stretch. */
    resignStage: { on: boolean; eliteBlockedIfMovedEarlier: boolean };
    /** Going back to an original position. requireRules: it needs that change's requirements now
     *  (off: allowed in a later season). newArrivalException: a player just traded for or signed may
     *  revert before his new team plays a game. */
    moveBack: { on: boolean; requireRules: boolean; newArrivalException: boolean };
    /** A rookie TE or OL moved to LS with the store's Long Snapper School isn't a rule break. */
    longSnapper: { on: boolean };
  };
  games: {
    /** A player with `catches` or more in a game can't have more than `share` of his team's catches. */
    catchGame: { on: boolean; catches: number; share: number };
    /** No player over this share of his team's catches for the season. */
    seasonCatch: { on: boolean; share: number };
    /** Passing TDs can't be more than this share of passing + rushing TDs for the season. */
    tdSplit: { on: boolean; passShare: number };
    /** In a game, neither pass plays (attempts + sacks) nor runs can be more than this share. In a game decided by
     *  blowoutMargin points or more (0: never) the loser may pass, and the winner run, up to blowoutShare. */
    playCall: { on: boolean; share: number; blowoutMargin: number; blowoutShare: number };
    /** Count games whose sim status the site never saw (null) as user games. */
    includeUnknown: boolean;
    includePlayoffs: boolean;
  };
  /** Active roster size, practice squad not counted. */
  roster: { on: boolean; size: number };
  /** Lowest cap space allowed, in dollars. window.from "regular": only from the first regular-season game
   *  until the offseason (regular season and playoffs); "always": whenever the audit runs. */
  cap: { on: boolean; min: number; window: { from: "regular" | "always"; until: "offseason" } };
  padding: {
    blowout: { on: boolean; margin: number };
    /** teamPoints: most points a user team may score in a game in scope (null: no limit). */
    playerCaps: { on: boolean; scope: CapScope; caps: Partial<Record<CapStat, number>>; teamPoints: number | null };
    /** Kept for later: nothing checks it yet (the league data has no play-by-play). */
    lateLead: { on: boolean; lead: number };
    /** Written rules only. */
    text: string;
  };
  // The transaction-log rules (auditLog.ts). Their findings are for an admin to check ("review"), since
  // waivers and admin exceptions aren't in the data, and each is listed only in the week it was first seen.
  /** Cuts that need permission: in the offseason and preseason at offseason.ovr or higher, in Weeks 1 to
   *  lastWeek at season.ovr or higher (elite: any Superstar / X-Factor too), and after lastWeek any cut. */
  cuts: {
    on: boolean;
    offseason: { on: boolean; ovr: number };
    season: { on: boolean; ovr: number };
    late: { on: boolean };
    lastWeek: number;
    elite: boolean;
  };
  trades: {
    on: boolean;
    /** Trades are made from the start of free agency (the game blocks them before) through this
     *  regular-season week. */
    window: { on: boolean; lastWeek: number };
    /** Trades with a player in them, per team per season (picks-only trades don't count). */
    seasonLimit: { on: boolean; max: number };
    /** Most 1st-round picks a team can hold in one draft. */
    firstRounders: { on: boolean; max: number };
    /** No trading or cutting a player traded for that season. */
    noFlip: { on: boolean };
    /** No trading for a player traded away until after the next draft (or a later one a pick in that deal was
     *  for), and no signing him before offseason free agency. */
    reacquire: { on: boolean };
  };
  signings: {
    on: boolean;
    /** No re-signing a player the team cut that season; one cut in the offseason, until the stage advances. */
    resignCut: { on: boolean };
    /** Most free-agent signings from Preseason Week 1 a team may still have once the week is over. */
    preseason: { on: boolean; max: number };
  };
  /** A player's name changed since the last sync. */
  names: { on: boolean };
  /** From season `season`, nobody goes into Week `week` with `points` or more unspent skill points.
   *  Not checked yet: the site has no unspent-points figure for a player. */
  skillPoints: { on: boolean; limits: { season: number; week: number; points: number }[] };
  /** Not a rule: after each sync, post what the audits newly find in the Audits channels (discord/autoAudit.ts).
   *  Off in every template. */
  autoAudit: { on: boolean };
  /** The kneel-out chart shown with the mercy rule (kneelChart.ts). Not a rule the audits check. */
  kneelChart: KneelChart;
  /** Free-text rules nothing checks, shown as written. */
  sections: WrittenSection[];
};

/** `group`: the Rules page's group for it (ruleGroups.ts). Left out: the page goes by the title. */
export type WrittenSection = { title: string; body: string; group?: SectionGroup };

/** Whether a lopsided game loosens the play-calling limit at all (margin 0: never). */
export const playGrace = (p: LeagueRules["games"]["playCall"]) => p.blowoutMargin > 0 && p.blowoutShare > p.share;

// ---------- templates ----------

const BANNED = [
  "Omaha", "Film Study", "Mind Reader", "Backyard QB", "Backyard HB", "Backyard WR", "Backyard TE",
  "Bazooka unless THP 96", "Field General",
].join("\n");

const LIMITED = [
  "# Offense",
  "Route Technician", "Acrobat (per side)", "Deep Elite", "Mid Elite", "Short Elite", "Quick Jump (per side)",
  "# OL",
  "All Day", "Edge Protector", "Secure Protector",
  "# Defense",
  "Edge Threat / Edge Threat Elite", "Double Or Nothing", "Pass Committed", "One Step Ahead", "Lurker / Lurk Artist",
  "Inside Stuff", "No Outsiders", "Inside Shade", "Outside Shade",
  "Deep Zone KO", "Deep Route KO", "Deep In Zone KO", "Deep Out Zone KO", "Mid Zone KO", "Medium Route KO", "Short Route KO", "Flat Zone KO",
  "Enforcer Supreme", "Interior Threat",
].join("\n");

/** The position changes every league had before rules documents. */
const BASIC_CHANGES = [
  "OL <-> OL",
  "LB <-> LB",
  "EDGE <-> EDGE",
  "S <-> S",
  "DT -> EDGE",
  "EDGE -> DT if WT >= 280",
  "S -> CB if WT <= 210",
  "CB -> S if AGE >= 30 and SPD <= 87",
].join("\n");

/** Standard's and Strict's allowed position changes. A CB under 30 moving to S has to be approved by an admin.
 *  K and P can't change: nothing lists them. */
const STANDARD_CHANGES = [
  "OL <-> OL",
  "LB <-> LB",
  "EDGE <-> EDGE",
  "S <-> S",
  "DT -> EDGE",
  "EDGE -> DT if WT >= 280",
  "S -> CB if WT <= 210",
  "CB -> S if AGE >= 30",
  "CB -> S (needs approval)",
].join("\n");

const PADDING_NUMBERS: Partial<Record<CapStat, number>> = {
  passYds: 450, passTds: 6, rushYds: 250, rushTds: 4, recYds: 200, recTds: 4, sacks: 5, ints: 4,
};

/** The audit as it was before rules documents (Nick, 2026-11-18): what a league with nothing saved gets. The newer
 *  checks are off; their numbers are only there to start from. No written sections: the league never wrote any. */
export const DEFAULT_RULES: LeagueRules = {
  preset: "basic",
  abilities: {
    banned: { on: true, text: BANNED },
    limited: { on: true, text: LIMITED },
    teamCaps: { on: false, total: null, perTier: null, perSide: null },
    duplicates: { on: false, max: 1, scope: "team" },
  },
  positions: {
    on: true,
    changes: BASIC_CHANGES,
    lastWeek: 10,
    eliteOnce: true,
    resignStage: { on: false, eliteBlockedIfMovedEarlier: false },
    moveBack: { on: false, requireRules: true, newArrivalException: false },
    longSnapper: { on: false },
  },
  games: {
    catchGame: { on: true, catches: 10, share: 0.5 },
    seasonCatch: { on: true, share: 0.4 },
    tdSplit: { on: true, passShare: 0.8 },
    playCall: { on: false, share: 0.8, blowoutMargin: 14, blowoutShare: 0.9 },
    includeUnknown: true,
    includePlayoffs: false,
  },
  roster: { on: false, size: 53 },
  cap: { on: false, min: 0, window: { from: "always", until: "offseason" } },
  padding: {
    blowout: { on: false, margin: 35 },
    playerCaps: { on: false, scope: "all", caps: PADDING_NUMBERS, teamPoints: null },
    lateLead: { on: false, lead: 17 },
    text: "",
  },
  cuts: { on: false, offseason: { on: true, ovr: 85 }, season: { on: true, ovr: 80 }, late: { on: true }, lastWeek: 10, elite: true },
  trades: {
    on: false,
    window: { on: false, lastWeek: 10 }, // an earlier deadline is a league's own choice; the NFL's is the game's
    seasonLimit: { on: true, max: 5 },
    firstRounders: { on: true, max: 3 },
    noFlip: { on: true },
    reacquire: { on: true },
  },
  signings: { on: false, resignCut: { on: true }, preseason: { on: true, max: 3 } },
  names: { on: false },
  skillPoints: { on: false, limits: [{ season: 2, week: 2, points: 10 }, { season: 3, week: 3, points: 5 }] },
  autoAudit: { on: false },
  kneelChart: defaultKneelChart(false),
  sections: [],
};

/** Basic: the default's checks, with the generic written sections to edit, and the kneel chart under their mercy rule. */
const BASIC: LeagueRules = { ...DEFAULT_RULES, sections: TEMPLATE_SECTIONS, kneelChart: defaultKneelChart(true) };

/** Standard: the fuller set. Play calling, roster, cap, the position rules, stat limits against the CPU and the
 *  transaction-log rules. Team ability caps, duplicates, the winning margin, late leads and once-per-season elite moves stay off. */
const STANDARD: LeagueRules = {
  preset: "standard",
  abilities: {
    banned: { on: true, text: BANNED },
    limited: { on: true, text: LIMITED },
    teamCaps: { on: false, total: null, perTier: null, perSide: null },
    duplicates: { on: false, max: 1, scope: "team" },
  },
  positions: {
    on: true,
    changes: STANDARD_CHANGES,
    lastWeek: 10,
    eliteOnce: false,
    resignStage: { on: true, eliteBlockedIfMovedEarlier: true },
    moveBack: { on: true, requireRules: true, newArrivalException: true },
    longSnapper: { on: true },
  },
  games: { ...DEFAULT_RULES.games, playCall: { ...DEFAULT_RULES.games.playCall, on: true } },
  roster: { on: true, size: 53 },
  cap: { on: true, min: 0, window: { from: "regular", until: "offseason" } },
  padding: {
    blowout: { on: false, margin: 35 },
    playerCaps: { on: true, scope: "vsCpuPlayed", caps: { passYds: 405, recYds: 205, rushYds: 205, sacks: 4, ints: 4, passTds: 5, skillTds: 4 }, teamPoints: 49 },
    lateLead: { on: false, lead: 17 },
    text: "",
  },
  cuts: { ...DEFAULT_RULES.cuts, on: true },
  trades: { ...DEFAULT_RULES.trades, on: true },
  signings: { ...DEFAULT_RULES.signings, on: true },
  names: { on: true },
  skillPoints: { ...DEFAULT_RULES.skillPoints, on: true },
  autoAudit: { on: false },
  kneelChart: defaultKneelChart(true),
  sections: TEMPLATE_SECTIONS,
};

/** Strict: Standard with tighter numbers, playoff games counted, and the checks Standard leaves off turned on (not an
 *  earlier trade deadline). */
const STRICT: LeagueRules = {
  ...STANDARD,
  preset: "strict",
  abilities: {
    ...STANDARD.abilities,
    teamCaps: { on: true, total: 30, perTier: { "X-Factor": 4 }, perSide: null },
    duplicates: { on: true, max: 2, scope: "team" },
  },
  positions: { ...STANDARD.positions, lastWeek: 6, eliteOnce: true },
  games: {
    catchGame: { on: true, catches: 8, share: 0.45 },
    seasonCatch: { on: true, share: 0.35 },
    tdSplit: { on: true, passShare: 0.75 },
    playCall: { on: true, share: 0.75, blowoutMargin: 14, blowoutShare: 0.9 },
    includeUnknown: true,
    includePlayoffs: true,
  },
  padding: {
    blowout: { on: true, margin: 28 },
    playerCaps: { on: true, scope: "vsCpuPlayed", caps: { passYds: 350, recYds: 175, rushYds: 175, sacks: 3, ints: 3, passTds: 4, skillTds: 3 }, teamPoints: 42 },
    lateLead: { on: true, lead: 14 },
    text: "",
  },
  cuts: { on: true, offseason: { on: true, ovr: 80 }, season: { on: true, ovr: 75 }, late: { on: true }, lastWeek: 8, elite: true },
  trades: { on: true, window: { on: false, lastWeek: 8 }, seasonLimit: { on: true, max: 4 }, firstRounders: { on: true, max: 2 }, noFlip: { on: true }, reacquire: { on: true } },
  signings: { on: true, resignCut: { on: true }, preseason: { on: true, max: 2 } },
  skillPoints: { on: true, limits: [{ season: 2, week: 2, points: 8 }, { season: 3, week: 3, points: 4 }] },
};

/** Blank: nothing checked and nothing written, to build from scratch. The numbers are only there to start from. */
const BLANK: LeagueRules = {
  preset: "blank",
  abilities: {
    banned: { on: false, text: "" },
    limited: { on: false, text: "" },
    teamCaps: { on: false, total: null, perTier: null, perSide: null },
    duplicates: { on: false, max: 1, scope: "team" },
  },
  positions: {
    on: false,
    changes: "",
    lastWeek: 10,
    eliteOnce: false,
    resignStage: { on: false, eliteBlockedIfMovedEarlier: false },
    moveBack: { on: false, requireRules: true, newArrivalException: false },
    longSnapper: { on: false },
  },
  games: {
    catchGame: { on: false, catches: 10, share: 0.5 },
    seasonCatch: { on: false, share: 0.4 },
    tdSplit: { on: false, passShare: 0.8 },
    playCall: { on: false, share: 0.8, blowoutMargin: 14, blowoutShare: 0.9 },
    includeUnknown: true,
    includePlayoffs: false,
  },
  roster: { on: false, size: 53 },
  cap: { on: false, min: 0, window: { from: "always", until: "offseason" } },
  padding: {
    blowout: { on: false, margin: 35 },
    playerCaps: { on: false, scope: "all", caps: {}, teamPoints: null },
    lateLead: { on: false, lead: 17 },
    text: "",
  },
  cuts: { on: false, offseason: { on: false, ovr: 85 }, season: { on: false, ovr: 80 }, late: { on: false }, lastWeek: 10, elite: false },
  trades: {
    on: false,
    window: { on: false, lastWeek: 10 },
    seasonLimit: { on: false, max: 5 },
    firstRounders: { on: false, max: 3 },
    noFlip: { on: false },
    reacquire: { on: false },
  },
  signings: { on: false, resignCut: { on: false }, preseason: { on: false, max: 3 } },
  names: { on: false },
  skillPoints: { on: false, limits: [] },
  autoAudit: { on: false },
  kneelChart: defaultKneelChart(false),
  sections: [],
};

export const RULE_PRESETS = { blank: BLANK, basic: BASIC, standard: STANDARD, strict: STRICT };
export type PresetKey = keyof typeof RULE_PRESETS;
export const isPreset = (x: unknown): x is PresetKey => typeof x === "string" && Object.prototype.hasOwnProperty.call(RULE_PRESETS, x);
/** A fresh copy of a template, safe to change. */
export const presetRules = (key: PresetKey): LeagueRules => structuredClone(RULE_PRESETS[key]);

/** Ids saved documents may still name: "classic" is now Basic. Any other id that isn't a template is "custom". */
const presetId = (id: string): string => (id === "classic" ? "basic" : isPreset(id) ? id : "custom");

// ---------- reading a saved document ----------

type Obj = Record<string, unknown>;
const isObj = (x: unknown): x is Obj => Boolean(x) && typeof x === "object" && !Array.isArray(x);
const shown = (x: unknown) => (JSON.stringify(x) ?? String(x)).slice(0, 40);
export const TEXT_MAX = 8000;
export const MAX_SECTIONS = 40;
export const TITLE_MAX = 100;

/**
 * Reads a rules document. A setting it doesn't have comes from the default (what a league with nothing saved gets), where every
 * newer check is off, whatever template it names: the league may have changed it since, and a rule added later doesn't break a
 * saved document or switch itself on. A setting of the wrong kind or out of range is an error.
 */
export function parseRules(input: unknown): { ok: true; rules: LeagueRules; note?: string } | { ok: false; errors: string[] } {
  if (!isObj(input)) return { ok: false, errors: ["The rules aren't a rules document."] };
  const errors: string[] = [];
  const out = structuredClone(DEFAULT_RULES);
  out.preset = "custom";

  const group = (o: Obj, key: string, where: string): Obj => {
    const v = o[key];
    if (v === undefined) return {};
    if (isObj(v)) return v;
    errors.push(`${where} should be a group of settings, not ${shown(v)}.`);
    return {};
  };
  const bool = (o: Obj, key: string, fallback: boolean, where: string) => {
    const v = o[key];
    if (v === undefined) return fallback;
    if (typeof v === "boolean") return v;
    errors.push(`${where} should be on (true) or off (false), not ${shown(v)}.`);
    return fallback;
  };
  const num = (o: Obj, key: string, fallback: number, lo: number, hi: number, where: string, whole = false) => {
    const v = o[key];
    if (v === undefined) return fallback;
    if (typeof v === "number" && v >= lo && v <= hi && (!whole || Number.isInteger(v))) return v;
    errors.push(`${where} should be a ${whole ? "whole number" : "number"} from ${lo} to ${hi}, not ${shown(v)}.`);
    return fallback;
  };
  const numOrNull = (o: Obj, key: string, fallback: number | null, where: string): number | null => {
    if (o[key] === undefined) return fallback;
    if (o[key] === null) return null;
    return num(o, key, 0, 0, 500, where, true);
  };
  const str = (o: Obj, key: string, fallback: string, max: number, where: string) => {
    const v = o[key];
    if (v === undefined) return fallback;
    if (typeof v === "string" && v.length <= max) return v;
    errors.push(typeof v === "string" ? `${where} is too long (${v.length} characters; the most is ${max}).` : `${where} should be text, not ${shown(v)}.`);
    return fallback;
  };

  if (input.preset !== undefined) out.preset = presetId(str(input, "preset", "custom", 40, "Preset"));

  const ab = group(input, "abilities", "Abilities");
  for (const [k, label] of [["banned", "Banned abilities"], ["limited", "Limited abilities"]] as const) {
    const x = group(ab, k, label);
    out.abilities[k] = { on: bool(x, "on", out.abilities[k].on, `${label}: on`), text: str(x, "text", out.abilities[k].text, TEXT_MAX, `${label}: list`) };
  }
  const tc = group(ab, "teamCaps", "Team ability caps");
  const caps = out.abilities.teamCaps;
  caps.on = bool(tc, "on", caps.on, "Team ability caps: on");
  caps.total = numOrNull(tc, "total", caps.total, "Team ability caps: total");
  if (tc.perTier === null) caps.perTier = null;
  else if (tc.perTier !== undefined) {
    const t = group(tc, "perTier", "Team ability caps: per tier");
    caps.perTier = {};
    for (const k of Object.keys(t)) {
      if (!(ABILITY_TIERS as readonly string[]).includes(k)) errors.push(`Team ability caps: "${k.slice(0, 40)}" isn't a tier (${ABILITY_TIERS.join(", ")}).`);
      else caps.perTier[k as AbilityTier] = num(t, k, 0, 0, 500, `Team ability caps: ${k}`, true);
    }
  }
  if (tc.perSide === null) caps.perSide = null;
  else if (tc.perSide !== undefined) {
    const s = group(tc, "perSide", "Team ability caps: per side");
    caps.perSide = { offense: numOrNull(s, "offense", null, "Team ability caps: offense"), defense: numOrNull(s, "defense", null, "Team ability caps: defense") };
  }
  const du = group(ab, "duplicates", "Duplicate abilities");
  const dup = out.abilities.duplicates;
  dup.on = bool(du, "on", dup.on, "Duplicate abilities: on");
  dup.max = num(du, "max", dup.max, 1, 53, "Duplicate abilities: most of the same one", true);
  if (du.scope !== undefined) {
    if (du.scope === "team" || du.scope === "side" || du.scope === "group") dup.scope = du.scope;
    else errors.push(`Duplicate abilities: count per "team", "side" or "group", not ${shown(du.scope)}.`);
  }

  const po = group(input, "positions", "Position changes");
  const pos = out.positions;
  pos.on = bool(po, "on", pos.on, "Position changes: on");
  pos.changes = str(po, "changes", pos.changes, TEXT_MAX, "Position changes: allowed moves");
  pos.lastWeek = num(po, "lastWeek", pos.lastWeek, 0, 18, "Position changes: last week");
  pos.eliteOnce = bool(po, "eliteOnce", pos.eliteOnce, "Position changes: SS/XF once per season");
  const rs = group(po, "resignStage", "Re-sign stage changes");
  pos.resignStage = {
    on: bool(rs, "on", pos.resignStage.on, "Re-sign stage changes: on"),
    eliteBlockedIfMovedEarlier: bool(rs, "eliteBlockedIfMovedEarlier", pos.resignStage.eliteBlockedIfMovedEarlier, "Re-sign stage changes: SS/XF who already moved are barred"),
  };
  const mb = group(po, "moveBack", "Moving back");
  pos.moveBack = {
    on: bool(mb, "on", pos.moveBack.on, "Moving back: on"),
    requireRules: bool(mb, "requireRules", pos.moveBack.requireRules, "Moving back: requirements apply"),
    newArrivalException: bool(mb, "newArrivalException", pos.moveBack.newArrivalException, "Moving back: traded or signed exception"),
  };
  const ls = group(po, "longSnapper", "Long Snapper School");
  pos.longSnapper = { on: bool(ls, "on", pos.longSnapper.on, "Long Snapper School: on") };

  const ga = group(input, "games", "Game rules");
  const g = out.games;
  const cg = group(ga, "catchGame", "Catches in a game");
  g.catchGame = {
    on: bool(cg, "on", g.catchGame.on, "Catches in a game: on"),
    catches: num(cg, "catches", g.catchGame.catches, 1, 50, "Catches in a game: catches"),
    share: num(cg, "share", g.catchGame.share, 0.01, 1, "Catches in a game: share"),
  };
  const sc = group(ga, "seasonCatch", "Season catch share");
  g.seasonCatch = { on: bool(sc, "on", g.seasonCatch.on, "Season catch share: on"), share: num(sc, "share", g.seasonCatch.share, 0.01, 1, "Season catch share: share") };
  const td = group(ga, "tdSplit", "Pass/rush TD split");
  g.tdSplit = { on: bool(td, "on", g.tdSplit.on, "Pass/rush TD split: on"), passShare: num(td, "passShare", g.tdSplit.passShare, 0.01, 1, "Pass/rush TD split: passing share") };
  const pc = group(ga, "playCall", "Play-calling split");
  g.playCall = {
    on: bool(pc, "on", g.playCall.on, "Play-calling split: on"), share: num(pc, "share", g.playCall.share, 0.5, 1, "Play-calling split: share"),
    blowoutMargin: num(pc, "blowoutMargin", g.playCall.blowoutMargin, 0, 200, "Play-calling split: lopsided game points", true),
    blowoutShare: num(pc, "blowoutShare", g.playCall.blowoutShare, 0.5, 1, "Play-calling split: lopsided game share"),
  };
  g.includeUnknown = bool(ga, "includeUnknown", g.includeUnknown, "Game rules: count unknown sim status");
  g.includePlayoffs = bool(ga, "includePlayoffs", g.includePlayoffs, "Game rules: include the playoffs");

  const ro = group(input, "roster", "Roster size");
  out.roster = { on: bool(ro, "on", out.roster.on, "Roster size: on"), size: num(ro, "size", out.roster.size, 1, 100, "Roster size: players", true) };
  const ca = group(input, "cap", "Cap space");
  const win = group(ca, "window", "Cap space: when");
  const from = win.from === undefined ? out.cap.window.from : win.from;
  if (from !== "regular" && from !== "always") errors.push(`Cap space: check from "regular" (the first regular-season game) or "always", not ${shown(from)}.`);
  if (win.until !== undefined && win.until !== "offseason") errors.push(`Cap space: the window can only run until "offseason", not ${shown(win.until)}.`);
  out.cap = {
    on: bool(ca, "on", out.cap.on, "Cap space: on"), min: num(ca, "min", out.cap.min, -1e9, 1e9, "Cap space: minimum dollars"),
    window: { from: from === "regular" ? "regular" : "always", until: "offseason" },
  };

  const pa = group(input, "padding", "Stat padding");
  const pad = out.padding;
  const bl = group(pa, "blowout", "Blowout margin");
  pad.blowout = { on: bool(bl, "on", pad.blowout.on, "Blowout margin: on"), margin: num(bl, "margin", pad.blowout.margin, 1, 200, "Blowout margin: points", true) };
  const pl = group(pa, "playerCaps", "Player game caps");
  pad.playerCaps.on = bool(pl, "on", pad.playerCaps.on, "Player game caps: on");
  if (pl.scope !== undefined) {
    if (pl.scope === "all" || pl.scope === "vsCpuPlayed") pad.playerCaps.scope = pl.scope;
    else errors.push(`Player game caps: check "all" games or "vsCpuPlayed" (a user's played games against the CPU), not ${shown(pl.scope)}.`);
  }
  pad.playerCaps.teamPoints = numOrNull(pl, "teamPoints", pad.playerCaps.teamPoints, "Player game caps: team points");
  if (pl.caps !== undefined) {
    const c = group(pl, "caps", "Player game caps: caps");
    pad.playerCaps.caps = {};
    for (const k of Object.keys(c)) {
      if (!Object.prototype.hasOwnProperty.call(CAP_STATS, k)) errors.push(`Player game caps: "${k.slice(0, 40)}" isn't a stat (${Object.keys(CAP_STATS).join(", ")}).`);
      else pad.playerCaps.caps[k as CapStat] = num(c, k, 0, 0, 10_000, `Player game caps: ${CAP_STATS[k as CapStat].label}`, true);
    }
  }
  const lt = group(pa, "lateLead", "Late-lead aggression");
  pad.lateLead = { on: bool(lt, "on", pad.lateLead.on, "Late-lead aggression: on"), lead: num(lt, "lead", pad.lateLead.lead, 1, 200, "Late-lead aggression: lead", true) };
  pad.text = str(pa, "text", pad.text, TEXT_MAX, "Stat padding: written rules");

  const week = (o: Obj, key: string, fallback: number, where: string) => num(o, key, fallback, 0, 18, where, true);
  /** A part of a rule that is only on or off, or on/off with one whole number. */
  const onOff = (o: Obj, key: string, fallback: { on: boolean }, where: string) => ({ on: bool(group(o, key, where), "on", fallback.on, `${where}: on`) });
  const limit = <K extends string>(o: Obj, key: string, field: K, fallback: { on: boolean } & Record<K, number>, hi: number, where: string) => {
    const x = group(o, key, where);
    return { on: bool(x, "on", fallback.on, `${where}: on`), [field]: num(x, field, fallback[field], 0, hi, `${where}: ${field}`, true) } as { on: boolean } & Record<K, number>;
  };

  const cu = group(input, "cuts", "Cuts");
  out.cuts = {
    on: bool(cu, "on", out.cuts.on, "Cuts: on"),
    offseason: limit(cu, "offseason", "ovr", out.cuts.offseason, 99, "Cuts in the offseason and preseason"),
    season: limit(cu, "season", "ovr", out.cuts.season, 99, "Cuts in the season"),
    late: onOff(cu, "late", out.cuts.late, "Cuts after the last week"),
    lastWeek: week(cu, "lastWeek", out.cuts.lastWeek, "Cuts: last week"),
    elite: bool(cu, "elite", out.cuts.elite, "Cuts: Superstar / X-Factor"),
  };
  const tr = group(input, "trades", "Trades");
  out.trades = {
    on: bool(tr, "on", out.trades.on, "Trades: on"),
    window: limit(tr, "window", "lastWeek", out.trades.window, 18, "Trade window"),
    seasonLimit: limit(tr, "seasonLimit", "max", out.trades.seasonLimit, 100, "Trades per season"),
    firstRounders: limit(tr, "firstRounders", "max", out.trades.firstRounders, 32, "1st-round picks held"),
    noFlip: onOff(tr, "noFlip", out.trades.noFlip, "Moving on a player traded for"),
    reacquire: onOff(tr, "reacquire", out.trades.reacquire, "Getting back a traded player"),
  };
  const si = group(input, "signings", "Signings");
  out.signings = {
    on: bool(si, "on", out.signings.on, "Signings: on"),
    resignCut: onOff(si, "resignCut", out.signings.resignCut, "Re-signing a cut player"),
    preseason: limit(si, "preseason", "max", out.signings.preseason, 100, "Preseason Week 1 signings"),
  };
  out.names = onOff(input, "names", out.names, "Name changes");
  out.autoAudit = onOff(input, "autoAudit", out.autoAudit, "Automatic audit posts");
  const sp = group(input, "skillPoints", "Skill points");
  out.skillPoints.on = bool(sp, "on", out.skillPoints.on, "Skill points: on");
  if (sp.limits !== undefined) {
    const list = sp.limits;
    if (!Array.isArray(list) || list.length > 10) errors.push("Skill point limits should be a list of at most 10.");
    else {
      out.skillPoints.limits = list.map((x, i) => {
        const l = isObj(x) ? x : {};
        const where = `Skill point limit ${i + 1}`;
        if (!isObj(x) || l.season === undefined || l.week === undefined || l.points === undefined) errors.push(`${where} needs a season, a week and points.`);
        return { season: num(l, "season", 1, 1, 100, `${where}: season`, true), week: num(l, "week", 1, 1, 18, `${where}: week`, true), points: num(l, "points", 1, 1, 1000, `${where}: points`, true) };
      });
    }
  }

  // a chart that can't be read is left off, never an error that would cost the whole document (checkRules says what's wrong)
  const kneel = readKneelChart(input.kneelChart);
  out.kneelChart = kneel.errors.length ? defaultKneelChart(false) : kneel.chart;

  if (input.sections !== undefined) {
    const list = input.sections;
    if (!Array.isArray(list) || list.length > MAX_SECTIONS) errors.push(`Written sections should be a list of at most ${MAX_SECTIONS}.`);
    else {
      out.sections = list.map((x, i) => {
        const s = isObj(x) ? x : {};
        if (!isObj(x)) errors.push(`Written section ${i + 1} should have a title and a body.`);
        return {
          title: str(s, "title", "", TITLE_MAX, `Written section ${i + 1}: title`), body: str(s, "body", "", TEXT_MAX, `Written section ${i + 1}: body`),
          // only where the page shows it: one this build doesn't know is dropped, never an error that would cost the whole document
          ...(isSectionGroup(s.group) ? { group: s.group } : {}),
        };
      });
    }
  }

  if (errors.length) return { ok: false, errors };
  // the SS/XF bar is part of the re-sign stage rules: don't keep it "on" where it would do nothing
  if (!pos.resignStage.on && pos.resignStage.eliteBlockedIfMovedEarlier) {
    pos.resignStage.eliteBlockedIfMovedEarlier = false;
    return { ok: true, rules: out, note: "Re-sign stage changes are turned off, so barring a Superstar/X-Factor who already moved was turned off too." };
  }
  return { ok: true, rules: out };
}

// ---------- the older audit settings ----------

export type AuditRules = {
  abilities: { banned: string; limited: string };
  positions: {
    changes: string;
    /** Last regular-season week (1-18) a position can change in; the playoffs are always closed. */
    lastWeek: number;
    /** Superstar / X-Factor players (dev at the time) change position once per cycle. */
    eliteOnce: boolean;
  };
  games: {
    gameCatches: number;
    gameShare: number;
    seasonShare: number;
    passTdShare: number;
    includeUnknown: boolean;
    includePlayoffs: boolean;
  };
};

const view = (r: LeagueRules, banned: string, limited: string): AuditRules => ({
  abilities: { banned, limited },
  positions: { changes: r.positions.changes, lastWeek: r.positions.lastWeek, eliteOnce: r.positions.eliteOnce },
  games: {
    gameCatches: r.games.catchGame.catches, gameShare: r.games.catchGame.share, seasonShare: r.games.seasonCatch.share,
    passTdShare: r.games.tdSplit.passShare, includeUnknown: r.games.includeUnknown, includePlayoffs: r.games.includePlayoffs,
  },
});

/** What applies: a list that's turned off reads as empty (the ability recommender goes by this). */
export const toAuditRules = (r: LeagueRules): AuditRules =>
  view(r, r.abilities.banned.on ? r.abilities.banned.text : "", r.abilities.limited.on ? r.abilities.limited.text : "");

/** The lists as written, on or off. */
export const editorRules = (r: LeagueRules): AuditRules => view(r, r.abilities.banned.text, r.abilities.limited.text);

/** `cur` with the older shape's fields put in; everything it doesn't have stays. */
export function withAuditRules(cur: LeagueRules, a: AuditRules): LeagueRules {
  const r = structuredClone(cur);
  r.abilities.banned.text = a.abilities.banned;
  r.abilities.limited.text = a.abilities.limited;
  r.positions.changes = a.positions.changes;
  r.positions.lastWeek = a.positions.lastWeek;
  r.positions.eliteOnce = a.positions.eliteOnce;
  r.games.catchGame = { ...r.games.catchGame, catches: a.games.gameCatches, share: a.games.gameShare };
  r.games.seasonCatch.share = a.games.seasonShare;
  r.games.tdSplit.passShare = a.games.passTdShare;
  r.games.includeUnknown = a.games.includeUnknown;
  r.games.includePlayoffs = a.games.includePlayoffs;
  return r;
}

/** Just the older settings as a document: the checks they never had are off. For callers that hold AuditRules. */
export function fromAuditRules(a: AuditRules): LeagueRules {
  const r = withAuditRules(structuredClone(DEFAULT_RULES), a);
  r.preset = "custom";
  return r;
}

/** settings.audit (before rules documents) carried over field by field; anything missing or unreadable is the default's. */
function migrate(audit: Obj): LeagueRules {
  const base = editorRules(DEFAULT_RULES);
  const part = (k: string): Obj => (isObj(audit[k]) ? (audit[k] as Obj) : {});
  const a = part("abilities"), p = part("positions"), g = part("games");
  const str = (x: unknown, d: string) => (typeof x === "string" ? x.slice(0, TEXT_MAX) : d);
  const num = (x: unknown, lo: number, hi: number, d: number) => (typeof x === "number" && x >= lo && x <= hi ? x : d);
  const bool = (x: unknown, d: boolean) => (typeof x === "boolean" ? x : d);
  const r = withAuditRules(structuredClone(DEFAULT_RULES), {
    abilities: { banned: str(a.banned, base.abilities.banned), limited: str(a.limited, base.abilities.limited) },
    positions: {
      changes: str(p.changes, base.positions.changes),
      lastWeek: num(p.lastWeek, 0, 18, base.positions.lastWeek),
      eliteOnce: bool(p.eliteOnce, base.positions.eliteOnce),
    },
    games: {
      gameCatches: num(g.gameCatches, 1, 50, base.games.gameCatches),
      gameShare: num(g.gameShare, 0.01, 1, base.games.gameShare),
      seasonShare: num(g.seasonShare, 0.01, 1, base.games.seasonShare),
      passTdShare: num(g.passTdShare, 0.01, 1, base.games.passTdShare),
      includeUnknown: bool(g.includeUnknown, base.games.includeUnknown),
      includePlayoffs: bool(g.includePlayoffs, base.games.includePlayoffs),
    },
  });
  if (JSON.stringify(r) !== JSON.stringify(DEFAULT_RULES)) r.preset = "custom";
  return r;
}

/** The league's rules, with a note for the audit when the saved document couldn't be used as written. */
export function rulesFrom(settings: Record<string, unknown> | null | undefined): { rules: LeagueRules; note?: string } {
  const audit = isObj(settings?.audit) ? (settings.audit as Obj) : null;
  const fallback = () => (audit ? migrate(audit) : structuredClone(DEFAULT_RULES));
  if (settings?.rules == null) return { rules: fallback() };
  let errors: string[];
  try {
    const parsed = parseRules(settings.rules);
    if (parsed.ok) return { rules: parsed.rules, ...(parsed.note ? { note: parsed.note } : {}) };
    errors = parsed.errors;
  } catch (e) {
    errors = [(e as Error).message];
  }
  return {
    rules: fallback(),
    note: `The league's saved rules couldn't be read (${errors.slice(0, 2).join(" ")}), so this used ${audit ? "the earlier audit settings" : "the site's default rules"}.`,
  };
}

export const rulesOf = (settings: Record<string, unknown> | null | undefined): LeagueRules => rulesFrom(settings).rules;

/** The default rules in the older shape. */
export const DEFAULT_AUDIT_RULES: AuditRules = toAuditRules(DEFAULT_RULES);

export const auditRulesOf = (settings: Record<string, unknown> | null | undefined): AuditRules => toAuditRules(rulesOf(settings));

// ---------- saving from the editor ----------

/** settings.rules is there but can't be read, so saving would throw it away. */
export const unreadableRules = (settings: Record<string, unknown> | null | undefined) => settings?.rules != null && !parseRules(settings.rules).ok;

/** parseRules, plus what the editor needs of the written sections (each has a title of its own: the Rules page and /rules go by
 *  it) and of the kneel chart (times that can be read). */
export function checkRules(input: unknown): ReturnType<typeof parseRules> {
  const parsed = parseRules(input);
  if (!parsed.ok) return parsed;
  const errors: string[] = [...readKneelChart((input as Obj).kneelChart).errors];
  const seen = new Set<string>();
  parsed.rules.sections = parsed.rules.sections.map((s, i) => {
    const title = s.title.trim();
    if (!title) errors.push(`Written section ${i + 1} needs a title.`);
    else if (seen.has(title.toLowerCase())) errors.push(`Two written sections are called "${title}"; give one another title.`);
    seen.add(title.toLowerCase());
    return { ...s, title };
  });
  return errors.length ? { ok: false, errors } : parsed;
}

/** The same text whatever order the keys come in (Postgres jsonb reorders them). */
const stable = (x: unknown): string =>
  Array.isArray(x) ? `[${x.map(stable).join(",")}]`
    : isObj(x) ? `{${Object.keys(x).sort().map((k) => `${JSON.stringify(k)}:${stable(x[k])}`).join(",")}}`
      : JSON.stringify(x) ?? "null";

/** Which saved rules an editor was opened on: changes when what's saved changes, and for nothing else in the settings. */
export function rulesVersion(settings: Record<string, unknown> | null | undefined): string {
  const text = stable([settings?.rules ?? null, settings?.audit ?? null]);
  let h = 0x811c9dc5; // FNV-1a
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return `${(h >>> 0).toString(16)}-${text.length}`;
}

export const RULES_CONFLICT = "Someone else saved the rules since you opened them. Reload and make your changes again.";
export const RULES_UNREADABLE = "The league's saved rules can't be read, so nothing was changed. Reload the page and choose to replace them.";

export type SaveRulesResult =
  | { ok: true; rules: LeagueRules; version: string; note?: string }
  | { ok: false; code: "conflict" | "unreadable" | "invalid"; errors: string[] };

/**
 * The Rules editor's save, on `settings` (changed only when ok). `version`: rulesVersion of what the editor was opened on, so two
 * admins can't overwrite each other. A saved document that can't be read is only replaced when the admin has said so.
 * settings.audit is kept in step for anything that still reads the old shape.
 */
export function saveRules(settings: Record<string, unknown>, input: unknown, version: unknown, replaceUnreadable: boolean): SaveRulesResult {
  if (version !== rulesVersion(settings)) return { ok: false, code: "conflict", errors: [RULES_CONFLICT] };
  if (unreadableRules(settings) && !replaceUnreadable) return { ok: false, code: "unreadable", errors: [RULES_UNREADABLE] };
  const parsed = checkRules(input);
  if (!parsed.ok) return { ok: false, code: "invalid", errors: parsed.errors };
  settings.rules = parsed.rules;
  settings.audit = toAuditRules(parsed.rules);
  // automatic audit posts off: forget what was seen, so turning them on again starts quietly (discord/autoAudit.ts)
  if (!parsed.rules.autoAudit.on) delete settings.auditPosted;
  return { ok: true, rules: parsed.rules, version: rulesVersion(settings), ...(parsed.note ? { note: parsed.note } : {}) };
}

// ---------- admin approvals ----------

/** An admin's answer on a position change whose rule line says "needs approval" (leagues.settings.ruleApprovals). */
/** `by` is the admin's user id, never a name: leagues.settings is world-readable for a public league. */
export type RuleApproval = { status: "approved" | "rejected"; by: string; at: string };
export type RuleApprovals = Record<string, RuleApproval>;
/** One decision per logged move: player, from -> to, and the log entry's league year, stage, week and sync
 *  time, so the same move made again later needs its own. */
export const approvalKey = (e: { p: number; move?: [string, string]; wk: { year: number; stage: number; week: number }; at: string | null }) =>
  `${e.p}:${e.move?.[0]}->${e.move?.[1]}:${e.wk.year}.${e.wk.stage}.${e.wk.week}.${Date.parse(e.at ?? "") || 0}`;
export const APPROVAL_KEY = /^\d+:[A-Z]+->[A-Z]+:\d{4}\.\d\.\d{1,2}\.\d{1,15}$/;

/** The decisions saved so far. Anything unreadable is left out, so that move shows as still waiting. */
export function approvalsOf(settings: Record<string, unknown> | null | undefined): RuleApprovals {
  const out: RuleApprovals = {};
  const all = settings?.ruleApprovals;
  if (!isObj(all)) return out;
  for (const [key, v] of Object.entries(all)) {
    if (!APPROVAL_KEY.test(key) || !isObj(v) || (v.status !== "approved" && v.status !== "rejected")) continue;
    out[key] = { status: v.status, by: typeof v.by === "string" ? v.by.slice(0, 64) : "", at: typeof v.at === "string" ? v.at : "" };
  }
  return out;
}
