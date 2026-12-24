// /playabilityrec with a team: the recommended lineup for a whole team, one side, or one position group.
// Same engine, rules and settings as the player chart (abilityRec.ts), so a player's row here agrees with
// his own chart. lineupRecModel() does the work once; the embed (lineupRecEmbed) and the picture
// (lineupRecImage.tsx) both read the model.
import type { Embed } from "./api";
import { clip, hexColor } from "./api";
import {
  recommendTeamAbilities, type PlannerControls, type PlayerRecommendation, type SlotRecommendation, type TeamRecommendation,
} from "@/lib/league/abilityRecommender";
import { buildTeamAbilityPlanInput } from "@/lib/league/abilityRecommenderData";
import { DEFAULT_AUDIT_RULES } from "@/lib/league/audit";
import {
  LINEUP_FILTER_LABEL, LINEUP_SENTENCES_IN_CHART, lineupFilterParam, isSpecialTeams, lineupSentences, lineupView, lineupViewWhere, parseLineupFilter, shortPlayerName, slotChange,
  type LineupFilter, type LineupSentence, type LineupView, type SlotChange,
} from "@/lib/league/lineupView";
import type { Team } from "@/lib/league/types";
import type { PlayerAbilityRecView, SchemeChoice } from "./abilityRec";

/** The `show` option: the whole team, a side, or one position group. Values are what the link and the site carry. */
export const SHOW_CHOICES: { name: string; value: string }[] = [
  { name: "Whole team", value: "team" },
  { name: "Offense", value: "offense" },
  { name: "Defense", value: "defense" },
  ...(["QB", "RB", "WR", "TE", "OL", "DL", "LB", "DB"] as const).map((g) => ({ name: g, value: g.toLowerCase() })),
];

export type AbilityRecRequest =
  /** A player was picked: his chart (today's behavior), whatever else was filled in. */
  | { mode: "player" }
  | { mode: "team"; filter: LineupFilter }
  /** A team was picked with a `show` value that is not a choice. */
  | { mode: "badshow" }
  /** Neither a player nor a team. */
  | { mode: "none" };

/** What /playabilityrec was asked for. The player wins when both are given. */
export function abilityRecRequest(player: unknown, team: unknown, show: unknown): AbilityRecRequest {
  const has = (v: unknown) => v != null && String(v).trim() !== "";
  if (has(player)) return { mode: "player" };
  if (!has(team)) return { mode: "none" };
  const filter = parseLineupFilter(show);
  return filter ? { mode: "team", filter } : { mode: "badshow" };
}

export const NO_REQUEST_TEXT = "Pick a player for his ability stack, or a team for its whole lineup. Add `show:` to see just one side or position group.";
export const BAD_SHOW_TEXT = "Pick what to show: Whole team, Offense, Defense, or one position group (QB, RB, WR, TE, OL, DL, LB, DB).";

// ---------------------------------------------------------------- view model

/** How a slot's ability changes: "keep" stays as it is; the others are shown with a word on the chip. */
export type ChipState = SlotChange;
export const CHIP_STATE_WORD: Record<Exclude<ChipState, "keep">, string> = { new: "NEW", up: "UP", move: "MOVE", fix: "FIX" };

export type LineupChip = {
  slotN: number;
  title: string;
  /** Bronze, Silver, Gold, Single or X-Factor. */
  tier: string;
  state: ChipState;
  limited: boolean;
  /** The tier's requirements are estimated. */
  estimated?: boolean;
};

export type LineupRow = {
  id: number;
  pos: string;
  name: string;
  ovr: number;
  dev: number;
  /** "Starter", "Backup" or "Slot CB". */
  role: string;
  changes: number;
  chips: LineupChip[];
};

/** One picture's worth: a whole team, a side, or a group, with the links, gaps and starters with no slots that go with it. */
export type LineupPart = {
  /** "all" for one picture, or "off", "def" and (when a kicker or punter has slots) "st" when the whole team is drawn as several. */
  id: LineupPartId;
  title: string;
  filter: LineupFilter;
  changes: number;
  rows: LineupRow[];
  sentences: LineupSentence[];
  /** Link sentences beyond the ones shown. */
  moreLinks: number;
  gaps: string[];
  /** Starters with no ability slots, "P. Name (QB 84)". */
  noSlots: string[];
};

export type LineupPartId = "all" | "off" | "def" | "st";

export type LineupRecModel = {
  kind: "lineup";
  team: Team;
  teamLabel: string;
  filter: LineupFilter;
  filterLabel: string;
  scheme: SchemeChoice;
  /** Words for the scheme actually applied ("Pass-heavy"), or null for Balanced. */
  schemeLabel: string | null;
  color: number;
  /** The site's Team Abilities tab with the same filter. */
  link: string;
  /** Changes and players across everything the filter shows. */
  changes: number;
  playerCount: number;
  /** Players with at least one change. */
  changedPlayers: number;
  /** Links that help teammates in the whole recommendation. */
  linkCount: number;
  metaScope: string | undefined;
  rec: TeamRecommendation;
  /** The picture as one part (everything the filter shows). */
  whole: LineupPart;
  /** The same lineup as Offense, Defense and (if anyone is on special teams) Special teams parts, for the whole team only. Together they hold every player once. */
  split: LineupPart[] | null;
};

function chipOf(s: SlotRecommendation): LineupChip | null {
  const r = s.recommended;
  if (!r) return null;
  return { slotN: s.slotN, title: r.title, tier: s.slotN === 0 ? "X-Factor" : r.tier, state: slotChange(s), limited: Boolean(r.limitRuleId), ...(r.estimated ? { estimated: true } : {}) };
}

function rowOf(r: PlayerRecommendation): LineupRow {
  const p = r.player;
  return {
    id: p.id, pos: p.pos, name: shortPlayerName(p.name), ovr: p.ovr, dev: p.dev,
    role: p.slotCb ? "Slot CB" : p.starter ? "Starter" : "Backup",
    changes: r.changeCount,
    chips: [...r.slots].sort((a, b) => a.slotN - b.slotN).map(chipOf).filter((c): c is LineupChip => c !== null),
  };
}

function partOf(team: TeamRecommendation, filter: LineupFilter, id: LineupPartId, title: string, view: LineupView = lineupView(team, filter)): LineupPart {
  const all = lineupSentences(team, view, Infinity);
  return {
    id, title, filter,
    changes: view.changes,
    rows: view.players.map(rowOf),
    sentences: all.slice(0, LINEUP_SENTENCES_IN_CHART),
    moreLinks: Math.max(0, all.length - LINEUP_SENTENCES_IN_CHART),
    gaps: view.gaps.map((g) => g.text),
    noSlots: view.noSlots.map((r) => `${shortPlayerName(r.player.name)} (${r.player.pos} ${r.player.ovr})`),
  };
}

const SCHEME_LABEL: Record<SchemeChoice, string> = { balanced: "Balanced", pass: "Pass-heavy", run: "Run-heavy", zone: "Zone", man: "Man", blitz: "Blitz" };

/**
 * The lineup for one team. It uses the Discord settings (limited abilities for starters only), the same as the
 * player chart, so a player's picks here are the picks in his own chart.
 */
export function lineupRecModel(v: Pick<PlayerAbilityRecView, "d" | "slug" | "rules" | "cycleSources" | "url"> & { team: Team; filter: LineupFilter; scheme?: SchemeChoice }): LineupRecModel {
  const { d, team, filter, slug } = v;
  const scheme = v.scheme ?? "balanced";
  const input = buildTeamAbilityPlanInput(d, team, slug, v.rules ?? DEFAULT_AUDIT_RULES, v.cycleSources);
  const controls: PlannerControls = {
    offenseScheme: scheme === "pass" || scheme === "run" ? scheme : "balanced",
    defenseScheme: scheme === "zone" || scheme === "man" || scheme === "blitz" ? scheme : "balanced",
    locks: {},
    startersOnlyLimited: true,
  };
  const rec = recommendTeamAbilities(input, controls);
  const whole = partOf(rec, filter, "all", LINEUP_FILTER_LABEL[filter]);
  const split: LineupPart[] | null = filter === "team"
    ? [
      partOf(rec, "offense", "off", "Offense"),
      partOf(rec, "defense", "def", "Defense"),
      ...(rec.players.some(isSpecialTeams) ? [partOf(rec, "team", "st", "Special teams", lineupViewWhere(rec, "team", isSpecialTeams, false))] : []),
    ]
    : null;
  const show = filter === "team" ? "" : `&show=${lineupFilterParam(filter)}`;
  return {
    kind: "lineup",
    team,
    teamLabel: `${team.city} ${team.name}`,
    filter,
    filterLabel: LINEUP_FILTER_LABEL[filter],
    scheme,
    schemeLabel: scheme === "balanced" ? null : SCHEME_LABEL[scheme],
    color: hexColor(team.primary),
    link: v.url(`/teams/${team.abbr.toLowerCase()}?tab=abilities${show}`),
    changes: whole.changes,
    playerCount: whole.rows.length,
    changedPlayers: whole.rows.filter((r) => r.changes > 0).length,
    linkCount: rec.lineupLinks.length,
    metaScope: input.metaScope,
    rec,
    whole,
    split,
  };
}

// ---------------------------------------------------------------- embed

/** Which pictures the reply carries: one, or an offense and a defense picture when the whole team does not fit in one. */
export type LineupPictures = LineupPartId[];

/**
 * The embed(s) for a team lineup: a linked title, up to three short lines, the picture and a footer. When the
 * lineup is drawn as two pictures, a second embed with the same link carries the second one (Discord shows
 * embeds that share a link as one gallery).
 */
export function lineupRecEmbeds(
  m: LineupRecModel,
  pictures: LineupPictures,
  footer: Embed["footer"],
  imageUrl: (part: LineupPartId, version: string) => string,
  version: string,
): Embed[] {
  const c = m.changes;
  const lines = [
    `${m.teamLabel} · ${m.filterLabel}${m.schemeLabel ? ` · Scheme: **${m.schemeLabel}**` : ""}`,
    c === 0
      ? `**No changes** for ${m.playerCount} player${m.playerCount === 1 ? "" : "s"}.`
      : `**${c} change${c === 1 ? "" : "s"}** across ${m.changedPlayers} of ${m.playerCount} player${m.playerCount === 1 ? "" : "s"}.`,
  ];
  if (pictures.length > 1) {
    const names = (m.split ?? []).filter((p) => pictures.includes(p.id)).map((p) => p.title);
    lines.push(`-# Shown as ${pictures.length} pictures (${names.join(", ")}) so the text stays readable.`);
  }
  else if (m.whole.noSlots.length) lines.push(`-# No ability slots yet: ${clip(m.whole.noSlots.join(", "), 200)}.`);
  const foot = [footer?.text, m.metaScope ? `Meta: ${m.metaScope}` : "", "Tap title for the team planner"].filter(Boolean).join(" · ");
  const first: Embed = {
    title: `${m.teamLabel} · Ability Lineup`,
    url: m.link,
    color: m.color,
    description: lines.join("\n"),
    image: { url: imageUrl(pictures[0], version) },
    footer: { text: clip(foot, 2000) },
  };
  const rest: Embed[] = pictures.slice(1).map((p) => ({ url: m.link, image: { url: imageUrl(p, version) } }));
  return [first, ...rest];
}
