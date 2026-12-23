// What the Rules page draws: the league's rules (rulesText.ts) in groups, with the headline numbers, the season timeline,
// the position moves, the stat limits and the ability lists taken from the same settings. Only rules that are on appear.
// One card a topic: a rule from the settings is shown at the top of the written section about it, and only where the
// league has none does it keep a card of its own (with /rules's title).
// Pure: built on the server, and only words that are shown leave it (the ability lists' "#" notes don't).

import { parseAbilityRules } from "./audit";
import { heightText } from "./format";
import { SECTION_GROUPS, type SectionGroup } from "./ruleGroups";
import { TIMELINE } from "./ruleTimeline";
import { CAP_STATS, playGrace, type CapStat, type LeagueRules } from "./rules";
import type { LeagueRulesPage, StoreRow } from "./rulesLoad";
import { APPROVAL_DEFAULT, condWords, moveLine, moveTexts, readMove, rulesBlocks, sectionAnchor, STORE_SECTION, type Cond, type LinePart, type LineTopic, type RulesBlock } from "./rulesText";

export { TIMELINE };

export type Tile = { key: string; label: string; value: string; sub: string };

/** "deadline": open until a date the game sets, which the site doesn't know. */
export type SegmentState = "open" | "permit" | "closed" | "deadline";
/** `mark`: it has too few columns for its words, so the box shows this letter and the words are listed under the bar. */
export type Segment = { from: number; to: number; state: SegmentState; what: string; when: string; mark?: string };
export type Lane = { key: "positions" | "cuts" | "trades" | "signings"; label: string; segments: Segment[] };

/** `words`: the rule's longer wording, for the search. */
export type Chip = { name: string; note?: string; words?: string };
/** One allowed position move. `words`: the whole rule, as /rules says it; `from` is missing when the line can't be read. */
export type Move = { words: string; from?: string; to?: string; both?: boolean; condition?: string; approval?: string };
/** `players`: the most each player may have in one game. `points`: the most a user's team may score in one. */
export type CapTable = { title: string; players: { label: string; max: number }[]; points?: number };

/** The rules from the settings in one card. Everything here but `unchecked` is checked by the site. */
export type Checks = {
  /** The titles /rules has them under, so that searching one of those still finds them. */
  from: string[];
  blocks: RulesBlock[];
  banned?: Chip[];
  limited?: Chip[];
  moves?: Move[];
  caps?: CapTable;
  /** Rules from the settings that nothing checks, the league's own lines among them. */
  unchecked?: string[];
};
export type ViewSection = {
  id: string;
  /** Anchors of checked sections now shown in this card: /rules links to them. */
  aliases?: string[];
  title: string;
  /** Built from the settings alone: no written section is about it. */
  checked: boolean;
  checks?: Checks;
  /** The written rules. */
  blocks: RulesBlock[];
  store?: StoreRow[];
  storeNote?: string;
};
export type ViewGroup = { key: SectionGroup; label: string; sections: ViewSection[] };
export type RulesView = { note?: string; tiles: Tile[]; timeline: Lane[]; groups: ViewGroup[] };

const pct = (x: number) => Math.round(x * 1000) / 10;
const capital = (s: string) => s[0].toUpperCase() + s.slice(1);

// ---------- at a glance ----------

export function tilesOf(r: LeagueRules): Tile[] {
  const out: Tile[] = [];
  const { games: g, positions: pos, padding: pad } = r;
  if (r.roster.on) out.push({ key: "roster", label: "Active roster", value: `${r.roster.size}`, sub: "players, exactly" });
  if (g.playCall.on) {
    const split = (x: number) => `${pct(x)}/${pct(1 - x)}`;
    const grace = playGrace(g.playCall) ? `; ${split(g.playCall.blowoutShare)} if decided by ${g.playCall.blowoutMargin}+` : "";
    out.push({ key: "playCall", label: "Play calling", value: split(g.playCall.share), sub: `most pass or run in a game${grace}` });
  }
  if (r.trades.on && r.trades.seasonLimit.on) out.push({ key: "trades", label: "Trades per season", value: `${r.trades.seasonLimit.max}`, sub: "picks-only don't count" });
  if (pos.on) {
    const last = Math.floor(pos.lastWeek);
    out.push(!moveTexts(pos.changes).length ? { key: "positions", label: "Position changes", value: "None", sub: "no moves allowed" }
      : last >= 18 ? { key: "positions", label: "Position changes", value: "Week 18", sub: "open to the end of the season" }
        : last >= 1 ? { key: "positions", label: "Position changes", value: `Week ${last}`, sub: "open through" }
          : { key: "positions", label: "Position changes", value: "Preseason", sub: "closed from Week 1" });
  }
  if (g.catchGame.on) out.push({ key: "catches", label: "Catch limit", value: `${pct(g.catchGame.share)}%`, sub: `of team catches, at ${g.catchGame.catches} or more in a game` });
  else if (g.seasonCatch.on) out.push({ key: "catches", label: "Catch limit", value: `${pct(g.seasonCatch.share)}%`, sub: "of team catches over the season" });
  if (pad.playerCaps.on && pad.playerCaps.teamPoints != null) {
    out.push({ key: "points", label: pad.playerCaps.scope === "vsCpuPlayed" ? "Points vs the CPU" : "Points in a game", value: `${pad.playerCaps.teamPoints}`, sub: "most a user may score" });
  }
  return out;
}

// ---------- the season timeline ----------

/** A segment this many columns wide has room for its words. */
const WIDE_COLUMNS = 4;

const seg = (from: number, to: number, state: SegmentState, what: string, when: string): Segment => ({ from, to, state, what, when });
const weeks = (a: number, b: number) => (a === b ? `Week ${a}` : `Weeks ${a} to ${b}`);
const afterWeek = (last: number) => (last < 1 ? "Regular season and playoffs" : last >= 18 ? "Playoffs" : `${weeks(last + 1, 18)} and playoffs`);
const throughWeek = (start: string, last: number) => (last < 1 ? `${start} and preseason` : `${start} through Week ${last}`);
/** The first line after Week `last` (0: the first line of the regular season). */
const lineAfter = (last: number) => TIMELINE.week(last + 1);
const week = (n: number) => Math.min(18, Math.max(0, Math.floor(n)));

export function timelineOf(r: LeagueRules): Lane[] {
  const out: Lane[] = [];
  const { positions: pos, cuts, trades, signings } = r;

  if (pos.on) {
    const last = week(pos.lastWeek);
    out.push({
      key: "positions", label: "Position changes",
      segments: !moveTexts(pos.changes).length ? [seg(TIMELINE.offseason, TIMELINE.end, "closed", "No moves allowed", "All season")]
        : [
          seg(TIMELINE.offseason, lineAfter(last), "open", "Open", throughWeek("Offseason", last)),
          seg(lineAfter(last), TIMELINE.end, "closed", "Closed", afterWeek(last)),
        ],
    });
  }

  if (cuts.on && (cuts.offseason.on || cuts.season.on || cuts.late.on)) {
    const last = week(cuts.lastWeek);
    const at = (ovr: number) => `Permission: ${ovr}+ OVR${cuts.elite ? " or SS/XF" : ""}`;
    const free = (from: number, to: number, when: string) => seg(from, to, "open", "No permission needed", when);
    const segments: Segment[] = [
      cuts.offseason.on ? seg(TIMELINE.offseason, TIMELINE.week(1), "permit", at(cuts.offseason.ovr), "Offseason and preseason")
        : free(TIMELINE.offseason, TIMELINE.week(1), "Offseason and preseason"),
    ];
    if (last >= 1) {
      segments.push(cuts.season.on ? seg(TIMELINE.week(1), lineAfter(last), "permit", at(cuts.season.ovr), weeks(1, last))
        : free(TIMELINE.week(1), lineAfter(last), weeks(1, last)));
    }
    segments.push(cuts.late.on
      ? seg(lineAfter(last), TIMELINE.end, "permit", cuts.elite ? "No cuts (exceptions need OK), no SS/XF" : "No cuts (exceptions need OK)", afterWeek(last))
      : free(lineAfter(last), TIMELINE.end, afterWeek(last)));
    out.push({ key: "cuts", label: "Cuts", segments });
  }

  if (trades.on) {
    const last = week(trades.window.lastWeek);
    out.push({
      key: "trades", label: "Trade deadline",
      segments: trades.window.on
        ? [
          seg(TIMELINE.offseason, lineAfter(last), "open", "Trades open", throughWeek("Free agency", last)),
          seg(lineAfter(last), TIMELINE.end, "closed", "No trades", afterWeek(last)),
        ]
        : [
          seg(TIMELINE.offseason, TIMELINE.week(1), "open", "Trades open", "Free agency and preseason"),
          seg(TIMELINE.week(1), TIMELINE.playoffs, "deadline", "Until the game's NFL trade deadline", "Regular season"),
          seg(TIMELINE.playoffs, TIMELINE.end, "closed", "No trades", "Playoffs"),
        ],
    });
  }

  if (signings.on && signings.preseason.on) {
    out.push({
      key: "signings", label: "Free agent signings",
      segments: [seg(TIMELINE.preseason, TIMELINE.week(1), "permit", `Keep at most ${signings.preseason.max}`, "Preseason Week 1")],
    });
  }
  // letters, not numbers: the numbers above the bars are weeks
  let marks = 0;
  return out.map((l) => ({ ...l, segments: l.segments.map((s) => (s.to - s.from < WIDE_COLUMNS ? { ...s, mark: String.fromCharCode(65 + marks++) } : s)) }));
}

// ---------- abilities, positions, stat limits ----------

const SIGN: Record<Cond["op"], string> = { ">=": "≥", "<=": "≤", ">": ">", "<": "<", "=": "=" };
const condShort = (c: Cond) => `${c.term} ${SIGN[c.op]} ${c.term === "HT" ? heightText(c.value) : c.value}`;

export function moveOf(line: string): Move {
  const x = readMove(line);
  const words = moveLine(line);
  if (!x) return { words };
  const condition = x.ways.map((c) => c.map(condShort).join(" and ")).join(" or ");
  return {
    words, from: x.from, to: x.to, both: x.both || x.from === x.to,
    ...(condition ? { condition } : {}),
    ...(x.approval == null ? {} : { approval: x.approval === APPROVAL_DEFAULT ? "needs approval" : `needs approval: ${x.approval}` }),
  };
}

export function abilityChips(r: LeagueRules): { banned: Chip[]; limited: Chip[] } {
  const { banned, limited } = r.abilities;
  const rules = parseAbilityRules({ banned: banned.on ? banned.text : "", limited: limited.on ? limited.text : "" });
  const star = (n: string) => (n.endsWith("*") ? n.slice(0, -1).trim() : n);
  const starNote = (names: string[]) => (names.some((n) => n.endsWith("*")) ? "any starting with this" : "");
  const starWords = (names: string[]) => names.filter((n) => n.endsWith("*")).map((n) => `any ability starting with "${star(n)}"`);
  const chip = (name: string, notes: string[], words: string[]): Chip => ({
    name,
    ...(notes.filter(Boolean).length ? { note: notes.filter(Boolean).join(", ") } : {}),
    ...(words.filter(Boolean).length ? { words: words.filter(Boolean).join(", ") } : {}),
  });
  return {
    banned: rules.banned.map((b) => chip(
      star(b.name), [starNote([b.name]), b.unless ? `allowed if ${b.unless.map(condShort).join(" and ")}` : b.unread ? "exception couldn't be read" : ""],
      [...starWords([b.name]), b.unless ? `allowed only if he ${b.unless.map(condWords).join(" and ")}` : b.unread ? "banned: its exception couldn't be read" : ""],
    )),
    limited: rules.limited.map((l) => chip(
      l.names.map(star).join(" / "),
      [l.max > 1 ? `up to ${l.max}` : "", l.perSide ? "per side" : "", l.names.length > 1 ? "shared" : "", starNote(l.names)],
      [...starWords(l.names), l.names.length > 1 ? "counted together" : "", l.perSide ? "on offense and on defense" : ""],
    )),
  };
}

export function capTableOf(r: LeagueRules): CapTable | undefined {
  const { on, scope, caps, teamPoints } = r.padding.playerCaps;
  if (!on) return undefined;
  const players = (Object.keys(CAP_STATS) as CapStat[]).filter((k) => caps[k] != null).map((k) => ({ label: capital(CAP_STATS[k].label), max: caps[k]! }));
  if (!players.length && teamPoints == null) return undefined;
  return { title: scope === "vsCpuPlayed" ? "Limits when playing the CPU" : "Limits in every game", players, ...(teamPoints == null ? {} : { points: teamPoints }) };
}

// ---------- the page ----------

/** The written section each topic belongs in: the first in its group with these words in the title. */
const HOMES: Record<LineTopic, [SectionGroup, RegExp]> = {
  abilities: ["abilities", /abilit/i],
  positions: ["roster", /position/i],
  roster: ["roster", /roster|salary|\bcap\b/i],
  preseason: ["roster", /roster|salary|\bcap\b/i],
  cuts: ["roster", /\bcuts?\b|waiver/i],
  trades: ["roster", /\btrad(e|es|ing)\b/i],
  resign: ["roster", /re-?sign/i],
  names: ["roster", /\bedit|\bnames?\b/i],
  skillPoints: ["roster", /skill points?/i],
  padding: ["stats", /padding/i],
  playCall: ["game", /play.?call/i],
  cpu: ["stats", /\bcpu\b/i],
};

type CheckedLine = { text: string; part?: LinePart; from: string };

function checksOf(lines: CheckedLine[], rules: LeagueRules): Checks {
  const drawn = new Set(lines.map((l) => l.part));
  const unchecked = (l: CheckedLine) => l.part === "manual" || l.part === "unchecked";
  const out: Checks = {
    from: [...new Set(lines.map((l) => l.from))],
    // the lines that are drawn or listed by themselves aren't listed here too
    blocks: rulesBlocks({ title: "", checked: true, lines: lines.filter((l) => !l.part).map((l) => l.text) }),
  };
  // the page lists these under "Not checked by the site", so a line needn't say it again
  const rest = lines.filter(unchecked).map((l) => l.text.replace(" (not checked by the site)", ""));
  if (rest.length) out.unchecked = rest;
  if (drawn.has("banned") || drawn.has("limited")) {
    const chips = abilityChips(rules);
    if (drawn.has("banned")) out.banned = chips.banned;
    if (drawn.has("limited")) out.limited = chips.limited;
  }
  if (drawn.has("move")) out.moves = moveTexts(rules.positions.changes).map(moveOf);
  if (drawn.has("caps")) out.caps = capTableOf(rules);
  return out;
}

const push = <T>(map: Map<string, T[]>, key: string, value: T) => { map.set(key, [...(map.get(key) ?? []), value]); };

/** The page's cards in /rules's order, each with its group. */
function cardsOf(page: LeagueRulesPage): { group: SectionGroup; view: ViewSection }[] {
  // the anchors are numbered in the order /rules has them, so its links land here whatever card the lines are in
  const all = page.sections.map((s, i) => ({ s, id: sectionAnchor(s.title, i), group: s.group ?? "other" }));
  const written = all.filter((x) => !x.s.checked);
  const homeOf = (topic: LineTopic) => written.find((w) => w.group === HOMES[topic][0] && HOMES[topic][1].test(w.s.title))?.id;

  const moved = new Map<string, CheckedLine[]>(), aliases = new Map<string, string[]>(), kept = new Map<string, CheckedLine[]>();
  for (const { s, id } of all.filter((x) => x.s.checked)) {
    let first: string | undefined;
    s.lines.forEach((text, k) => {
      const line = { text, part: s.parts?.[k], from: s.title };
      const home = s.topics && homeOf(s.topics[k]);
      if (!home) return push(kept, id, line);
      first ??= home;
      push(moved, home, line);
    });
    // a section that keeps lines keeps its anchor; else the anchor goes with its first line
    if (first && !kept.has(id)) push(aliases, first, id);
  }

  return all.flatMap(({ s, id, group }) => {
    const lines = (s.checked ? kept : moved).get(id);
    if (s.checked) return lines ? [{ group, view: { id, title: s.title, checked: true, checks: checksOf(lines, page.rules), blocks: [] } }] : [];
    const view: ViewSection = { id, title: s.title, checked: false, blocks: rulesBlocks(s) };
    if (aliases.has(id)) view.aliases = aliases.get(id);
    if (lines) view.checks = checksOf(lines, page.rules);
    if (STORE_SECTION.test(s.title)) {
      if (page.store?.length) view.store = page.store;
      else if (page.storeNote) view.storeNote = page.storeNote;
    }
    return [{ group, view }];
  });
}

export function rulesView(page: LeagueRulesPage): RulesView {
  const cards = cardsOf(page);
  return {
    ...(page.note ? { note: page.note } : {}),
    tiles: tilesOf(page.rules),
    timeline: timelineOf(page.rules),
    groups: SECTION_GROUPS.map(([key, label]) => ({ key, label, sections: cards.filter((c) => c.group === key).map((c) => c.view) }))
      .filter((g) => g.sections.length),
  };
}
