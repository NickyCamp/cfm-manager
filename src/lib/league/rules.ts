// A league's rules as one document (Nick, 2026-12-22): named presets (Classic, NCL, Relaxed, Strict),
// every rule with its own on/off and numbers. A league starts from a preset and can change any setting;
// its saved version is what counts. Stored in leagues.settings.rules. Pure: the checks are in audit.ts.
//
// Classic is the audit as it was before these documents, and what a league with nothing saved gets.
// NCL's rules apply to the NCL league because its settings.rules holds that preset
// (supabase/scripts/set_ncl_rules.sql).
//
// rulesFrom(settings): settings.rules if it reads cleanly, else the older settings.audit carried over
// onto Classic, else Classic. It never throws: a bad saved document only costs a note on the audit.
//
// AuditRules is the older, smaller shape the Rule audits editor and the ability recommender use; it is
// derived from the document (toAuditRules).

export const ABILITY_TIERS = ["Bronze", "Silver", "Gold", "X-Factor"] as const;
export type AbilityTier = (typeof ABILITY_TIERS)[number];

/** Per-player game caps: the stats a player's line in one game has (StatLine field in `field`). */
export const CAP_STATS = {
  passYds: { field: "py", label: "passing yards" },
  passTds: { field: "ptd", label: "passing TDs" },
  rushYds: { field: "ry", label: "rushing yards" },
  rushTds: { field: "rtd", label: "rushing TDs" },
  recYds: { field: "rcy", label: "receiving yards" },
  recTds: { field: "rctd", label: "receiving TDs" },
  sacks: { field: "sk", label: "sacks" },
  ints: { field: "int", label: "interceptions" },
} as const;
export type CapStat = keyof typeof CAP_STATS;

export type DuplicateScope = "team" | "side" | "group";

export type LeagueRules = {
  /** The preset it started from ("classic", "ncl", "relaxed", "strict" or "custom"). Settings below are what counts. */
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
    /** In a game, neither pass plays (attempts + sacks) nor runs can be more than this share. */
    playCall: { on: boolean; share: number };
    /** Count games whose sim status the site never saw (null) as user games. */
    includeUnknown: boolean;
    includePlayoffs: boolean;
  };
  /** Active roster size, practice squad not counted. */
  roster: { on: boolean; size: number };
  /** Lowest cap space allowed, in dollars. */
  cap: { on: boolean; min: number };
  padding: {
    blowout: { on: boolean; margin: number };
    playerCaps: { on: boolean; caps: Partial<Record<CapStat, number>> };
    /** Kept for later: nothing checks it yet (the league data has no play-by-play). */
    lateLead: { on: boolean; lead: number };
    /** Written rules only. */
    text: string;
  };
  /** Free-text rules nothing checks, shown as written. */
  sections: { title: string; body: string }[];
};

// ---------- presets ----------

const NCL_BANNED = [
  "Omaha", "Film Study", "Mind Reader", "Backyard QB", "Backyard HB", "Backyard WR", "Backyard TE",
  "Bazooka unless THP 96", "Field General",
].join("\n");

const NCL_LIMITED = [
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

/** The position changes every league had before rules documents (Classic). */
const CLASSIC_CHANGES = [
  "OL <-> OL",
  "LB <-> LB",
  "EDGE <-> EDGE",
  "S <-> S",
  "DT -> EDGE",
  "EDGE -> DT if WT >= 280",
  "S -> CB if WT <= 210",
  "CB -> S if AGE >= 30 and SPD <= 87",
].join("\n");

/** NCL's allowed position changes (Nick, 2026-12-22). A CB under 30 moving to S has to be approved by an
 *  admin. K and P can't change: nothing lists them. */
const NCL_CHANGES = [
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

const NCL_SECTIONS: LeagueRules["sections"] = [
  {
    title: "Depth Chart/Formation Sub Rules",
    body: [
      "Whatever position a player is, he must be on your depth chart/formation subs at that position, at any of the slots.",
      "- Example A: Cannot have CB as backup S.",
      "- Example B: Cannot sub in a CB at Slot Safety in Big Nickel.",
      "",
      "The following groups are the only exceptions, where you can have players \"out of position\" in your depth chart:",
      "- OL are interchangeable",
      "- SAM - MIKE - WILL",
      "- DE and DT unless DE is under 280 lbs",
      "- S at SubLB on Depth Chart if 87 speed or slower and 205+ lbs (1 S at SubLB max)",
      "- RB/TE at FB if 86 speed or lower",
      "- FB at TE if 86 speed or lower",
      "- TE at SlotWR",
      "- non-K at K/KOS, if their KPW is 85+",
      "",
      "The following are allowed as formation subs, not allowed on depth chart:",
      "- 6th OL in at TE (must block, cannot run route)",
      "- Sub in DT at FB in Goal Line formation",
    ].join("\n"),
  },
  {
    title: "Bulking Diet Plan",
    body: [
      "Bulking Diet Plan is available in the store:",
      "- +10 lbs, -1 Speed, +2 Strength",
      "- Can only be applied to each player once per season",
    ].join("\n"),
  },
  {
    title: "Long Snapper School",
    body: [
      "Long Snapper School (store):",
      "- Turns any rookie TE or OL into a LS",
      "- Changes his natural position to LS",
      "- Upgrades Long Snap to 80",
    ].join("\n"),
  },
];

const PADDING_NUMBERS: Partial<Record<CapStat, number>> = {
  passYds: 450, passTds: 6, rushYds: 250, rushTds: 4, recYds: 200, recTds: 4, sacks: 5, ints: 4,
};

/** The audit as it was before rules documents (Nick, 2026-11-18): the fallback for a league with nothing
 *  saved. The newer checks are off; their numbers are only there to start from. */
const CLASSIC: LeagueRules = {
  preset: "classic",
  abilities: {
    banned: { on: true, text: NCL_BANNED },
    limited: { on: true, text: NCL_LIMITED },
    teamCaps: { on: false, total: null, perTier: null, perSide: null },
    duplicates: { on: false, max: 1, scope: "team" },
  },
  positions: {
    on: true,
    changes: CLASSIC_CHANGES,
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
    playCall: { on: false, share: 0.8 },
    includeUnknown: true,
    includePlayoffs: false,
  },
  roster: { on: false, size: 53 },
  cap: { on: false, min: 0 },
  padding: {
    blowout: { on: false, margin: 35 },
    playerCaps: { on: false, caps: PADDING_NUMBERS },
    lateLead: { on: false, lead: 17 },
    text: "",
  },
  sections: [],
};

/** NCL's rules (Nick, 2026-12-22): Classic's ability and catch / TD rules, plus play calling, roster and
 *  cap, the newer position rules and the written sections. Padding rules and team ability caps are off. */
const NCL: LeagueRules = {
  ...CLASSIC,
  preset: "ncl",
  positions: {
    on: true,
    changes: NCL_CHANGES,
    lastWeek: 10,
    eliteOnce: false,
    resignStage: { on: true, eliteBlockedIfMovedEarlier: true },
    moveBack: { on: true, requireRules: true, newArrivalException: true },
    longSnapper: { on: true },
  },
  games: { ...CLASSIC.games, playCall: { on: true, share: 0.8 } },
  roster: { on: true, size: 53 },
  cap: { on: true, min: 0 },
  sections: NCL_SECTIONS,
};

/**
 * Looser than NCL: a short banned list and no per-roster limits; position changes to Week 14, no re-sign
 * block for SS/XF, going back to an old position is free the next season; catches 12+ at 60% and 50% for
 * the season, TDs 85/15, play calling 85/15. Roster 53 and cap $0 stay. No padding rules.
 */
const RELAXED: LeagueRules = {
  ...NCL,
  preset: "relaxed",
  abilities: {
    banned: { on: true, text: ["Omaha", "Film Study", "Mind Reader"].join("\n") },
    limited: { on: false, text: NCL_LIMITED },
    teamCaps: { on: false, total: null, perTier: null, perSide: null },
    duplicates: { on: false, max: 2, scope: "side" },
  },
  positions: {
    ...NCL.positions,
    lastWeek: 14,
    resignStage: { on: false, eliteBlockedIfMovedEarlier: false },
    moveBack: { on: true, requireRules: false, newArrivalException: true },
  },
  games: {
    catchGame: { on: true, catches: 12, share: 0.6 },
    seasonCatch: { on: true, share: 0.5 },
    tdSplit: { on: true, passShare: 0.85 },
    playCall: { on: true, share: 0.85 },
    includeUnknown: true,
    includePlayoffs: false,
  },
  sections: [],
};

/**
 * Tighter than NCL: NCL's lists plus 30 abilities a team (4 X-Factor) and no ability more than twice;
 * position changes to Week 6, no traded-or-signed exception; catches 45% in a game and 35% for the season,
 * TDs 75/25, play calling 75/25, playoffs included; win margin 35 and per-player game caps on.
 */
const STRICT: LeagueRules = {
  ...NCL,
  preset: "strict",
  abilities: {
    banned: { on: true, text: NCL_BANNED },
    limited: { on: true, text: NCL_LIMITED },
    teamCaps: { on: true, total: 30, perTier: { "X-Factor": 4 }, perSide: null },
    duplicates: { on: true, max: 2, scope: "team" },
  },
  positions: {
    ...NCL.positions,
    lastWeek: 6,
    moveBack: { on: true, requireRules: true, newArrivalException: false },
  },
  games: {
    catchGame: { on: true, catches: 10, share: 0.45 },
    seasonCatch: { on: true, share: 0.35 },
    tdSplit: { on: true, passShare: 0.75 },
    playCall: { on: true, share: 0.75 },
    includeUnknown: true,
    includePlayoffs: true,
  },
  padding: {
    blowout: { on: true, margin: 35 },
    playerCaps: { on: true, caps: PADDING_NUMBERS },
    lateLead: { on: false, lead: 17 },
    text: "",
  },
  sections: [],
};

export const RULE_PRESETS = { classic: CLASSIC, ncl: NCL, relaxed: RELAXED, strict: STRICT };
export type PresetKey = keyof typeof RULE_PRESETS;
export const isPreset = (x: unknown): x is PresetKey => typeof x === "string" && Object.prototype.hasOwnProperty.call(RULE_PRESETS, x);
/** A fresh copy of a preset, safe to change. */
export const presetRules = (key: PresetKey): LeagueRules => structuredClone(RULE_PRESETS[key]);

// ---------- reading a saved document ----------

type Obj = Record<string, unknown>;
const isObj = (x: unknown): x is Obj => Boolean(x) && typeof x === "object" && !Array.isArray(x);
const shown = (x: unknown) => (JSON.stringify(x) ?? String(x)).slice(0, 40);
const TEXT_MAX = 8000;

/**
 * Reads a rules document. A setting it doesn't have comes from the preset it names (else Classic), so a
 * rule added later doesn't break saved documents; a setting of the wrong kind or out of range is an error.
 */
export function parseRules(input: unknown): { ok: true; rules: LeagueRules; note?: string } | { ok: false; errors: string[] } {
  if (!isObj(input)) return { ok: false, errors: ["The rules aren't a rules document."] };
  const errors: string[] = [];
  const out = presetRules(isPreset(input.preset) ? input.preset : "classic");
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

  if (input.preset !== undefined) out.preset = str(input, "preset", "custom", 40, "Preset");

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
  g.playCall = { on: bool(pc, "on", g.playCall.on, "Play-calling split: on"), share: num(pc, "share", g.playCall.share, 0.5, 1, "Play-calling split: share") };
  g.includeUnknown = bool(ga, "includeUnknown", g.includeUnknown, "Game rules: count unknown sim status");
  g.includePlayoffs = bool(ga, "includePlayoffs", g.includePlayoffs, "Game rules: include the playoffs");

  const ro = group(input, "roster", "Roster size");
  out.roster = { on: bool(ro, "on", out.roster.on, "Roster size: on"), size: num(ro, "size", out.roster.size, 1, 100, "Roster size: players", true) };
  const ca = group(input, "cap", "Cap space");
  out.cap = { on: bool(ca, "on", out.cap.on, "Cap space: on"), min: num(ca, "min", out.cap.min, -1e9, 1e9, "Cap space: minimum dollars") };

  const pa = group(input, "padding", "Stat padding");
  const pad = out.padding;
  const bl = group(pa, "blowout", "Blowout margin");
  pad.blowout = { on: bool(bl, "on", pad.blowout.on, "Blowout margin: on"), margin: num(bl, "margin", pad.blowout.margin, 1, 200, "Blowout margin: points", true) };
  const pl = group(pa, "playerCaps", "Player game caps");
  pad.playerCaps.on = bool(pl, "on", pad.playerCaps.on, "Player game caps: on");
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

  if (input.sections !== undefined) {
    const list = input.sections;
    if (!Array.isArray(list) || list.length > 20) errors.push("Written sections should be a list of at most 20.");
    else {
      out.sections = list.map((x, i) => {
        const s = isObj(x) ? x : {};
        if (!isObj(x)) errors.push(`Written section ${i + 1} should have a title and a body.`);
        return { title: str(s, "title", "", 100, `Written section ${i + 1}: title`), body: str(s, "body", "", TEXT_MAX, `Written section ${i + 1}: body`) };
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

/** What the Rule audits editor shows: the lists as written, on or off. */
export const editorRules = (r: LeagueRules): AuditRules => view(r, r.abilities.banned.text, r.abilities.limited.text);

/** `cur` with the editor's fields put in; everything the editor doesn't have stays. */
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
  const r = withAuditRules(presetRules("classic"), a);
  r.preset = "custom";
  return r;
}

/** settings.audit (before rules documents) carried over field by field; anything missing or unreadable is Classic's. */
function migrate(audit: Obj): LeagueRules {
  const base = editorRules(RULE_PRESETS.classic);
  const part = (k: string): Obj => (isObj(audit[k]) ? (audit[k] as Obj) : {});
  const a = part("abilities"), p = part("positions"), g = part("games");
  const str = (x: unknown, d: string) => (typeof x === "string" ? x.slice(0, TEXT_MAX) : d);
  const num = (x: unknown, lo: number, hi: number, d: number) => (typeof x === "number" && x >= lo && x <= hi ? x : d);
  const bool = (x: unknown, d: boolean) => (typeof x === "boolean" ? x : d);
  const r = withAuditRules(presetRules("classic"), {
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
  if (JSON.stringify(r) !== JSON.stringify(RULE_PRESETS.classic)) r.preset = "custom";
  return r;
}

/** The league's rules, with a note for the audit when the saved document couldn't be used as written. */
export function rulesFrom(settings: Record<string, unknown> | null | undefined): { rules: LeagueRules; note?: string } {
  const audit = isObj(settings?.audit) ? (settings.audit as Obj) : null;
  const fallback = () => (audit ? migrate(audit) : presetRules("classic"));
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
export const DEFAULT_AUDIT_RULES: AuditRules = toAuditRules(RULE_PRESETS.classic);

export const auditRulesOf = (settings: Record<string, unknown> | null | undefined): AuditRules => toAuditRules(rulesOf(settings));

// ---------- saving from the editor ----------

/** settings.rules is there but can't be read, so saving or resetting would throw it away. */
export const unreadableRules = (settings: Record<string, unknown> | null | undefined) => settings?.rules != null && !parseRules(settings.rules).ok;

/** The Rule audits editor's save, on `settings`. `merge` puts the editor's fields over what applies now.
 *  Returns what was saved, or null (nothing changed) for an unreadable document that isn't to be replaced. */
export function saveEditorRules(settings: Record<string, unknown>, merge: (cur: AuditRules) => AuditRules, replaceUnreadable: boolean): AuditRules | null {
  if (unreadableRules(settings) && !replaceUnreadable) return null;
  const cur = rulesOf(settings);
  const rules = withAuditRules(cur, merge(editorRules(cur)));
  settings.rules = rules;
  settings.audit = toAuditRules(rules);
  return editorRules(rules);
}

/** Reset: back to the preset the league started from (NCL keeps NCL's rules), else the site's default
 *  (nothing saved). False (nothing changed) for an unreadable document that isn't to be replaced. */
export function resetRules(settings: Record<string, unknown>, replaceUnreadable: boolean): boolean {
  if (unreadableRules(settings) && !replaceUnreadable) return false;
  const named = isObj(settings.rules) ? settings.rules.preset : undefined;
  const preset = isPreset(named) ? named : rulesOf(settings).preset;
  if (isPreset(preset) && preset !== "classic") {
    settings.rules = presetRules(preset);
    settings.audit = toAuditRules(presetRules(preset));
  } else {
    delete settings.rules;
    delete settings.audit;
  }
  return true;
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
