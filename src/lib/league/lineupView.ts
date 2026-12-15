// Views of a team's recommended lineup (pure, client-safe): the whole team, offense, defense, or one position
// group, with the cross-player links that touch it (lineupSynergy.ts) and a few gaps worth knowing about.

import {
  isRecommendedPositionAllowed, type PlayerRecommendation, type SlotRecommendation, type TeamRecommendation,
} from "./abilityRecommender";
import {
  DB_POS, DL_POS, LB_POS, LINEUP_RULES, OL_POS, type LineupLink, type LineupRule,
} from "./lineupSynergy";

export type LineupGroup = "QB" | "RB" | "WR" | "TE" | "OL" | "DL" | "LB" | "DB";
export type LineupFilter = "team" | "offense" | "defense" | LineupGroup;

export const LINEUP_GROUPS: readonly LineupGroup[] = ["QB", "RB", "WR", "TE", "OL", "DL", "LB", "DB"];
export const LINEUP_FILTERS: readonly LineupFilter[] = ["team", "offense", "defense", ...LINEUP_GROUPS];

/**
 * Positions in each group: the same lists DISCORD_POS_GROUPS uses for QB, RB, WR, TE, OL, DL, LB and DB
 * (a test keeps them equal; league code does not import Discord code).
 */
export const LINEUP_GROUP_POSITIONS: Readonly<Record<LineupGroup, readonly string[]>> = {
  QB: ["QB"],
  RB: ["HB", "FB"],
  WR: ["WR"],
  TE: ["TE"],
  OL: OL_POS,
  DL: DL_POS,
  LB: LB_POS,
  DB: DB_POS,
};

/** Position order inside a lineup: offense (QB, backs, receivers, line), then defense (line, backers, secondary), then the rest. */
const LINEUP_ORDER: readonly string[] = [
  "QB", "HB", "FB", "WR", "TE", "LT", "LG", "C", "RG", "RT",
  "LEDG", "LE", "DT", "RE", "REDG", "SAM", "LOLB", "MIKE", "MLB", "WILL", "ROLB", "CB", "FS", "SS",
];
const orderOf = (pos: string) => {
  const i = LINEUP_ORDER.indexOf(pos);
  return i < 0 ? LINEUP_ORDER.length : i;
};

export type LineupGap = { id: string; text: string };

export type LineupView = {
  filter: LineupFilter;
  /** Players in the filter: starters first, each half in lineup order. */
  players: PlayerRecommendation[];
  /** Links where giver or a receiver is in the filter; `reachesOutside` when another side of the link is not. */
  links: { link: LineupLink; reachesOutside: boolean }[];
  /** Starters in the filter who have no ability slots unlocked. */
  noSlots: PlayerRecommendation[];
  /** Ability changes the recommendation makes for the players in the filter. */
  changes: number;
  /** Up to 3 things the lineup lacks that the team could fill. */
  gaps: LineupGap[];
};

export const LINEUP_MAX_GAPS = 3;

/** Whether a player (by side and position) is in a filter. The site's lists and the lineup view use this one rule. */
export function playerInLineupFilter(p: { side: string; pos: string }, filter: LineupFilter): boolean {
  if (filter === "team") return true;
  if (filter === "offense" || filter === "defense") return p.side === filter;
  return LINEUP_GROUP_POSITIONS[filter].includes(p.pos);
}

const inFilter = (rec: PlayerRecommendation, filter: LineupFilter) => playerInLineupFilter(rec.player, filter);

/**
 * How a slot's pick differs from what is equipped: "new" (a swap or a fill), "up" (the same ability at a higher
 * tier), "move" (the same ability in another slot), "fix" (a rule fix) or "keep" (no change).
 */
export type SlotChange = "keep" | "new" | "up" | "move" | "fix";

export function slotChange(s: SlotRecommendation): SlotChange {
  if (!s.recommended) return "keep";
  if (s.status === "fix") return "fix";
  if (s.status === "swap" || s.status === "fill") return "new";
  if ((s.status === "keep" || s.status === "upgrade") && s.current.key !== s.recommended.key) return "move";
  return s.status === "upgrade" ? "up" : "keep";
}

/** Players in lineup order: offense before defense before special teams, starters before backups. */
function lineupOrder(a: PlayerRecommendation, b: PlayerRecommendation): number {
  const side = (r: PlayerRecommendation) => (r.player.side === "offense" ? 0 : r.player.side === "defense" ? 1 : 2);
  return Number(b.player.starter) - Number(a.player.starter)
    || side(a) - side(b)
    || orderOf(a.player.pos) - orderOf(b.player.pos)
    || b.player.priority - a.player.priority
    || b.player.ovr - a.player.ovr
    || a.player.id - b.player.id;
}

// ---------------- gaps ----------------

const rule = (id: string): LineupRule => LINEUP_RULES.find((r) => r.id === id)!;
const COVERAGE = rule("coverage-depth");
/** Most important first. */
const COVERAGE_AREA_ORDER = ["deep", "medium", "short", "flat"] as const;
const COVERAGE_AREA_WORDS: Record<string, string> = {
  deep: "deep", medium: "the medium areas", short: "the short areas", flat: "the flat",
};
const PASS_PROTECTORS = rule("pass-pro-deadeye").giverKeys!;
const DEADEYE_KEYS = new Set(rule("pass-pro-deadeye").receiverKeys!);
const COVERAGE_POSITIONS = new Set<string>([...LB_POS, ...DB_POS]);

const GAP_FILTERS: Record<string, readonly LineupFilter[]> = {
  coverage: ["team", "defense", "LB", "DB"],
  rally: ["team", "defense", "DL"],
  passpro: ["team", "offense", "OL", "QB"],
};

function heldKeys(recs: readonly PlayerRecommendation[], where: (r: PlayerRecommendation) => boolean): Set<string> {
  const out = new Set<string>();
  for (const r of recs) {
    if (!where(r)) continue;
    for (const s of r.slots) if (s.recommended) out.add(s.recommended.key);
  }
  return out;
}

/** Starters who could take `key` (it is a legal candidate in some slot at a position that may hold it). */
function couldTake(recs: readonly PlayerRecommendation[], key: string, positions?: readonly string[]): string[] {
  const out = new Set<string>();
  for (const r of recs) {
    const p = r.player;
    if (!p.starter || (positions && !positions.includes(p.pos))) continue;
    const c = p.candidates.find((x) => x.key === key);
    if (!c || !Object.keys(c.slotTiers).length) continue;
    if (!isRecommendedPositionAllowed(c.key, p.pos, c.triggers, p.slotCb)) continue;
    out.add(p.pos);
  }
  return [...out];
}

function titleOfKey(recs: readonly PlayerRecommendation[], key: string): string {
  for (const r of recs) {
    const c = r.player.candidates.find((x) => x.key === key);
    if (c) return c.title;
  }
  return key;
}

/** Gaps the team could actually fill: someone in the starting lineup is eligible for the missing ability. */
function lineupGaps(team: TeamRecommendation, filter: LineupFilter): LineupGap[] {
  const recs = team.players;
  const gaps: LineupGap[] = [];
  const starters = (r: PlayerRecommendation) => r.player.starter;

  if (GAP_FILTERS.coverage.includes(filter)) {
    const held = heldKeys(recs, (r) => starters(r) && COVERAGE_POSITIONS.has(r.player.pos));
    const heldAnywhere = heldKeys(recs, () => true);
    for (const area of COVERAGE_AREA_ORDER) {
      const keys = Object.entries(COVERAGE.areas!).filter(([, a]) => a === area).map(([k]) => k);
      if (keys.some((k) => held.has(k))) continue;
      // The first ability for this area that someone is eligible for and nobody else already holds
      for (const k of keys) {
        if (heldAnywhere.has(k)) continue;
        const who = couldTake(recs, k, COVERAGE.areaPos);
        if (!who.length) continue;
        gaps.push({ id: `coverage-${area}`, text: `Nobody covers ${COVERAGE_AREA_WORDS[area]}: ${who.join("/")} could take ${titleOfKey(recs, k)}.` });
        break;
      }
    }
  }

  if (GAP_FILTERS.rally.includes(filter)) {
    const held = heldKeys(recs, (r) => starters(r) && (DL_POS as readonly string[]).includes(r.player.pos));
    if (!held.has("defensiverally")) {
      const who = couldTake(recs, "defensiverally", DL_POS);
      if (who.length) gaps.push({ id: "rally", text: `No lineman holds Defensive Rally: ${who.join("/")} could take it.` });
    }
  }

  if (GAP_FILTERS.passpro.includes(filter)) {
    const qbHasDeadeye = recs.some((r) => starters(r) && r.player.pos === "QB" && r.slots.some((s) => s.recommended && DEADEYE_KEYS.has(s.recommended.key)));
    if (qbHasDeadeye) {
      const held = heldKeys(recs, (r) => starters(r) && (OL_POS as readonly string[]).includes(r.player.pos));
      if (!PASS_PROTECTORS.some((k) => held.has(k))) {
        const options = PASS_PROTECTORS.map((k) => ({ k, who: couldTake(recs, k, OL_POS) })).find((o) => o.who.length);
        if (options) gaps.push({ id: "passpro", text: `The QB runs a Deadeye but no lineman holds pass protection: ${options.who.join("/")} could take ${titleOfKey(recs, options.k)}.` });
      }
    }
  }
  return gaps.slice(0, LINEUP_MAX_GAPS);
}

// ---------------- the view ----------------

/** The lineup for the whole team, one side, or one position group. */
export function lineupView(team: TeamRecommendation, filter: LineupFilter): LineupView {
  return lineupViewWhere(team, filter, (r) => inFilter(r, filter), true);
}

/** Players on the special teams side (kickers and punters with slots): in the whole team, but in no side or group. */
export const isSpecialTeams = (r: PlayerRecommendation) => r.player.side !== "offense" && r.player.side !== "defense";

/**
 * A view of any set of players. `filter` names the set for the view; `withGaps` is off for sets that are not
 * a filter of their own (the special teams part of a whole team that is drawn as several pictures).
 */
export function lineupViewWhere(team: TeamRecommendation, filter: LineupFilter, where: (r: PlayerRecommendation) => boolean, withGaps: boolean): LineupView {
  const players = team.players.filter(where).sort(lineupOrder);
  const inIds = new Set(players.map((r) => r.player.id));
  const links = team.lineupLinks
    .filter((l) => inIds.has(l.giver.playerId) || l.receivers.some((id) => inIds.has(id)))
    .map((link) => ({
      link,
      reachesOutside: !inIds.has(link.giver.playerId) || link.receivers.some((id) => !inIds.has(id)),
    }));
  return {
    filter,
    players,
    links,
    noSlots: players.filter((r) => r.player.starter && r.player.slots.length === 0),
    changes: players.reduce((a, r) => a + r.changeCount, 0),
    gaps: withGaps ? lineupGaps(team, filter) : [],
  };
}

// ---------------- links as sentences (one wording for the site and the Discord chart) ----------------

/** "Patrick Mahomes" becomes "P. Mahomes" (a suffix such as Jr. stays with the last name). */
export function shortPlayerName(name: string): string {
  const parts = name.trim().split(/\s+/);
  return parts.length < 2 ? name : `${parts[0][0]}. ${parts.slice(1).join(" ")}`;
}

export type LineupSentence = {
  id: string;
  /** One plain sentence, e.g. "QB P. Smith's Inside Deadeye helps WR J. Doe (Mid In Elite): both work between the numbers." */
  text: string;
  /** What the sentence is worth to the lineup (the links it merges added up). */
  value: number;
  /** The link touches a player outside the filter. */
  reachesOutside: boolean;
  /** Every player named, giver first. */
  playerIds: number[];
};

/** How many link sentences the Discord chart shows. */
export const LINEUP_SENTENCES_IN_CHART = 6;

/**
 * The view's links as sentences, strongest first. One ability that helps several teammates is one sentence, and
 * two abilities that cover different parts of the field are one "work together" sentence.
 */
export function lineupSentences(team: TeamRecommendation, view: LineupView, max = 12): LineupSentence[] {
  const byId = new Map(team.players.map((r) => [r.player.id, r.player]));
  const who = (id: number) => {
    const p = byId.get(id);
    return p ? `${p.pos} ${shortPlayerName(p.name)}` : "a teammate";
  };
  const addTo = (list: string[], v: string) => { if (!list.includes(v)) list.push(v); };
  // Step 1: one entry per rule and giving player, with every receiving player and the abilities that help him
  type One = { rule: string; kind: string; giver: number; giverTitles: string[]; why: string; recv: Map<number, string[]>; value: number; outside: boolean };
  const ones = new Map<string, One>();
  for (const { link: l, reachesOutside } of view.links) {
    // Pocket Deadeye gives one reason for every area rule, so its links read as one sentence
    const pocket = l.giver.key === "pocketdeadeye" && l.why !== LINEUP_RULES.find((r) => r.id === l.rule)?.why;
    const id = `${pocket ? "pocket" : l.rule}|${l.giver.playerId}`;
    let o = ones.get(id);
    if (!o) {
      o = { rule: pocket ? "pocket" : l.rule, kind: LINEUP_RULES.find((r) => r.id === l.rule)?.kind ?? "support", giver: l.giver.playerId, giverTitles: [], why: l.why, recv: new Map(), value: 0, outside: false };
      ones.set(id, o);
    }
    addTo(o.giverTitles, l.giver.title);
    if (l.giver.key !== "pocketdeadeye") o.why = l.why; // Pocket's own reason is only used when nothing else is in the sentence
    for (const r of l.receivers) {
      const titles = o.recv.get(r) ?? [];
      addTo(titles, l.receiverTitle);
      o.recv.set(r, titles);
    }
    o.value += l.value;
    o.outside ||= reachesOutside;
  }
  // The receiving side as text: players that share the same abilities are named together, "TE A, WR B (Mid In Elite)"
  const recvText = (recv: Map<number, string[]>) => {
    const groups = new Map<string, { ids: number[]; titles: string[] }>();
    for (const [pid, titles] of recv) {
      const k = titles.join("|");
      const g = groups.get(k) ?? { ids: [], titles };
      g.ids.push(pid);
      groups.set(k, g);
    }
    return [...groups.values()].map((g) => `${g.ids.map(who).join(", ")} (${g.titles.join(", ")})`).join(" and ");
  };
  // Step 2: support links from different players to the same receivers under one rule read as one sentence
  type Many = { id: string; kind: string; givers: One[]; why: string; value: number; outside: boolean; recv: Map<number, string[]> };
  const manys = new Map<string, Many>();
  for (const o of ones.values()) {
    const sig = o.kind === "spread" ? `${o.rule}|${o.giver}` : `${o.rule}|${[...o.recv].map(([p, t]) => `${p}:${t.join(",")}`).sort().join(";")}`;
    const m = manys.get(sig);
    if (m) { m.givers.push(o); m.value += o.value; m.outside ||= o.outside; }
    else manys.set(sig, { id: sig, kind: o.kind, givers: [o], why: o.why, value: o.value, outside: o.outside, recv: o.recv });
  }
  const out: LineupSentence[] = [];
  for (const m of manys.values()) {
    const givers = m.givers.map((g) => `${who(g.giver)}'s ${g.giverTitles.join(" and ")}`).join(" and ");
    const plural = m.givers.length > 1 || m.givers[0].giverTitles.length > 1;
    const text = m.kind === "spread"
      ? `${givers} and ${[...m.recv].map(([p, t]) => `${who(p)}'s ${t.join(" and ")}`).join(" and ")} work together: ${m.why}.`
      : `${givers} ${plural ? "help" : "helps"} ${recvText(m.recv)}: ${m.why}.`;
    const ids = [...m.givers.map((g) => g.giver), ...m.recv.keys()];
    out.push({ id: m.id, text, value: Math.round(m.value * 10) / 10, reachesOutside: m.outside, playerIds: [...new Set(ids)] });
  }
  return out.sort((x, y) => y.value - x.value || x.id.localeCompare(y.id)).slice(0, max);
}

// ---------------- the filter as text (the Discord `show` option and the site's ?show= value) ----------------

export const LINEUP_FILTER_LABEL: Readonly<Record<LineupFilter, string>> = {
  team: "Whole team", offense: "Offense", defense: "Defense",
  QB: "QB", RB: "RB", WR: "WR", TE: "TE", OL: "OL", DL: "DL", LB: "LB", DB: "DB",
};

/** The short word a link or command carries: "team", "offense", "defense", "qb", "rb" and so on. */
export const lineupFilterParam = (f: LineupFilter): string => f.toLowerCase();

/**
 * A filter from text ("dl", "DL", "Offense"). Empty or missing means the whole team. Anything else that is not a
 * filter gives null, so a caller can say so instead of quietly showing something else.
 */
export function parseLineupFilter(raw: unknown): LineupFilter | null {
  const v = (Array.isArray(raw) ? raw[0] : raw);
  const s = String(v ?? "").trim().toLowerCase();
  if (!s) return "team";
  return LINEUP_FILTERS.find((f) => f.toLowerCase() === s) ?? null;
}
