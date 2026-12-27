// A league's rules in plain words, for members: what the public Rules page (/l/<slug>/rules) and /rules in Discord show.
// First the limits from the settings (only the rules that are on, worded from their numbers, matching what audit.ts and
// auditLog.ts check), then the written sections in order. Pure: rulesLoad.ts reads the league and its store catalog.

import { parseAbilityRules, parsePositionRules } from "./audit";
import { money, heightText } from "./format";
import { RATING_LABEL, RATING_SHORT } from "./ratings";
import { sectionGroup, type SectionGroup } from "./ruleGroups";
import { ABILITY_TIERS, CAP_STATS, playGrace, TITLE_MAX, type CapStat, type LeagueRules } from "./rules";

/** What the Rules page does with a checked line besides listing it: it draws "banned", "limited", "move" and "caps" lines as
 *  chips, a diagram and a table instead. "manual": the league's own words that nothing checks. "unchecked": a rule from the
 *  settings that nothing checks, which the line says itself. /rules lists every line. */
export type LinePart = "banned" | "limited" | "move" | "caps" | "manual" | "unchecked";

/** What a checked line is about: the Rules page shows it in the written section on that topic (rulesView.ts). */
export type LineTopic = "abilities" | "positions" | "roster" | "cuts" | "trades" | "resign" | "preseason" | "names" | "skillPoints" | "padding" | "playCall" | "cpu";

/** `checked`: built from the settings (every line is one rule); else a written section, its lines as typed. `group`: where
 *  the Rules page lists it (ruleGroups.ts). `parts` and `topics`: by line number. */
export type RulesSection = { title: string; lines: string[]; checked?: true; group?: SectionGroup; parts?: Record<number, LinePart>; topics?: LineTopic[] };

/** A checked section's lines as they're written, each with its part and topic. `about` changes the topic of those after. */
function draft(topic: LineTopic) {
  const lines: string[] = [], parts: Record<number, LinePart> = {}, topics: LineTopic[] = [];
  const about = (next: LineTopic) => { topic = next; };
  const add = (line: string, part?: LinePart) => { if (part) parts[lines.length] = part; topics.push(topic); lines.push(line); };
  return { lines, parts, topics, about, add };
}
type Draft = ReturnType<typeof draft>;

/** The written section the store's items are listed under. */
export const STORE_SECTION = /^store items\b/i;

const pct = (x: number) => `${Math.round(x * 1000) / 10}%`;
const list = (xs: string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

// ---------- abilities ----------

export type Cond = ReturnType<typeof parsePositionRules>["rules"][number]["conds"][number];

const RATING_BY_SHORT = new Map(Object.entries(RATING_SHORT).map(([key, short]) => [short, (RATING_LABEL[key] || short).toLowerCase()]));

/** "weighs 280 lbs or more", to follow "if he". */
export function condWords(c: Cond): string {
  const say = (atLeast: string, atMost: string, over: string, under: string, exact: string) =>
    ({ ">=": atLeast, "<=": atMost, ">": over, "<": under, "=": exact })[c.op];
  const v = c.value;
  if (c.term === "WT") return say(`weighs ${v} lbs or more`, `weighs ${v} lbs or less`, `weighs more than ${v} lbs`, `weighs less than ${v} lbs`, `weighs ${v} lbs`);
  if (c.term === "HT") { const h = heightText(v); return say(`is ${h} or taller`, `is ${h} or shorter`, `is taller than ${h}`, `is shorter than ${h}`, `is ${h}`); }
  if (c.term === "AGE") return say(`is ${v} or older`, `is ${v} or younger`, `is older than ${v}`, `is younger than ${v}`, `is ${v}`);
  const what = c.term === "OVR" ? "overall" : RATING_BY_SHORT.get(c.term) || c.term;
  return say(`has ${v} ${what} or higher`, `has ${v} ${what} or lower`, `has more than ${v} ${what}`, `has less than ${v} ${what}`, `has ${v} ${what}`);
}

function abilityLines(r: LeagueRules): Draft {
  const out = draft("abilities");
  const { banned, limited, teamCaps, duplicates } = r.abilities;
  const rules = parseAbilityRules({ banned: banned.on ? banned.text : "", limited: limited.on ? limited.text : "" });
  const ability = (n: string) => (n.endsWith("*") ? `any ability starting with "${n.slice(0, -1).trim()}"` : n);
  if (rules.banned.length) {
    out.add(`Banned abilities: ${rules.banned.map((b) => `${ability(b.name)}${b.unless ? ` (allowed only if he ${b.unless.map(condWords).join(" and ")})` : b.unread ? " (banned: its exception couldn't be read)" : ""}`).join(", ")}.`, "banned");
  }
  // one line per kind of limit
  const kinds = new Map<string, { max: number; perSide: boolean; names: string[] }>();
  for (const l of rules.limited) {
    const key = `${l.max}|${l.perSide}`;
    const kind = kinds.get(key) || kinds.set(key, { max: l.max, perSide: l.perSide, names: [] }).get(key)!;
    kind.names.push(l.names.length > 1 ? `${l.names.map(ability).join(" or ")} (counted together)` : ability(l.names[0]));
  }
  for (const { max, perSide, names } of kinds.values()) {
    const how = perSide ? `at most ${max} of each on offense and ${max} on defense` : `at most ${max} of each per team`;
    out.add(`Limited abilities, ${how}: ${names.join(", ")}.`, "limited");
  }
  if (teamCaps.on) {
    if (teamCaps.total != null) out.add(`A team may have at most ${teamCaps.total} ${teamCaps.total === 1 ? "ability" : "abilities"}, practice squad included.`);
    for (const tier of ABILITY_TIERS) {
      const max = teamCaps.perTier?.[tier];
      if (max != null) out.add(`A team may have at most ${max} ${tier} ${max === 1 ? "ability" : "abilities"}.`);
    }
    for (const side of ["offense", "defense"] as const) {
      const max = teamCaps.perSide?.[side];
      if (max != null) out.add(`A team may have at most ${max} ${max === 1 ? "ability" : "abilities"} on ${side}.`);
    }
  }
  if (duplicates.on) {
    const per = duplicates.scope === "team" ? "per team" : duplicates.scope === "side" ? "per side of the ball" : "per position group";
    out.add(`The same ability may be equipped at most ${duplicates.max === 1 ? "once" : `${duplicates.max} times`} ${per}. Limited abilities follow their own limit.`);
  }
  return out;
}

// ---------- position changes ----------

/** One allowed-moves line taken apart, or null if it can't be read. `ways`: the conditions, any one of which will do. */
export function readMove(line: string): { from: string; to: string; both: boolean; ways: Cond[][]; approval?: string } | null {
  const { rules, errors } = parsePositionRules(line);
  const m = line.match(/^([A-Za-z]+)\s*(<->|->|→|↔)\s*([A-Za-z]+)/);
  if (errors.length || !rules.length || !m) return null;
  // "or" gives one rule per side; a two-way line has each of them twice
  const ways = [...new Map(rules.map((x) => [JSON.stringify(x.conds), x.conds])).values()].filter((c) => c.length);
  return {
    from: m[1].toUpperCase(), to: m[3].toUpperCase(), both: m[2] === "<->" || m[2] === "↔", ways,
    ...(rules[0].approval == null ? {} : { approval: rules[0].approval }),
  };
}

export const APPROVAL_DEFAULT = "must be approved after submission";

/** One allowed-moves line in words; a line that can't be read is shown as written. */
export function moveLine(line: string): string {
  const x = readMove(line);
  if (!x) return line;
  const { from: a, to: b, both } = x;
  const move = a === b ? `Any ${a} position to another ${a} position` : both ? `${a} and ${b}, either way` : `${a} to ${b}`;
  const ways = x.ways.map((c) => c.map(condWords).join(" and "));
  const cond = ways.length ? ` if he ${ways.join(", or ")}` : "";
  const note = x.approval;
  const approval = note == null ? "" : `${cond ? ", and" : ", if"} an admin approves it${note === APPROVAL_DEFAULT ? "" : ` (${note})`}`;
  return `${move}${cond}${approval}.`;
}

/** The allowed moves as written, without notes and blank lines. */
export const moveTexts = (changes: string) => changes.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));

function positionLines(r: LeagueRules): Draft {
  const p = r.positions;
  const out = draft("positions");
  if (!p.on) return out;
  out.add(p.lastWeek >= 18 ? "Positions can be changed in the offseason, the preseason and the regular season. Changes are closed in the playoffs."
    : p.lastWeek >= 1 ? `Positions can be changed in the offseason, the preseason and through Week ${p.lastWeek} of the regular season. Changes are closed after that, including the playoffs.`
      : "Positions can be changed only in the offseason and the preseason.");
  const moves = moveTexts(p.changes);
  for (const l of moves) out.add(`Allowed: ${moveLine(l)}`, "move");
  out.add(moves.length ? "No other position change is allowed." : "No position changes are allowed.");
  if (p.eliteOnce) out.add("A Superstar or X-Factor may change position only once per season (free agency through the re-sign stage).");
  if (p.resignStage.on && p.resignStage.eliteBlockedIfMovedEarlier) {
    out.add(`A Superstar or X-Factor who changed position between free agency and Week ${p.lastWeek} can't change again at the re-sign stage, which lasts until the offseason's first free-agent signing.`);
  }
  if (p.moveBack.on) {
    out.add(p.moveBack.requireRules ? "Going back to an original position needs that change's requirements at the time." : "A player may go back to his original position in a later season.");
    if (p.moveBack.newArrivalException) out.add("A player just traded for or signed may go back to his original position before his new team plays.");
  }
  if (p.longSnapper.on) out.add("A rookie TE or offensive lineman may move to long snapper with the store's Long Snapper School.");
  return out;
}

// ---------- games ----------

function gameLines(r: LeagueRules): Draft {
  const g = r.games, pad = r.padding;
  const out = draft("padding");
  if (g.catchGame.on) out.add(`No player may have ${g.catchGame.catches} or more catches and more than ${pct(g.catchGame.share)} of his team's catches in a game.`);
  if (g.seasonCatch.on) out.add(`No player may have more than ${pct(g.seasonCatch.share)} of his team's catches over the season.`);
  if (g.tdSplit.on) out.add(`Passing touchdowns may be at most ${pct(g.tdSplit.passShare)} of a team's passing and rushing touchdowns for the season.`);
  out.about("playCall");
  if (g.playCall.on) {
    const grace = playGrace(g.playCall)
      ? ` In a game decided by ${g.playCall.blowoutMargin} points or more, the loser may pass, and the winner may run, up to ${pct(g.playCall.blowoutShare)}.` : "";
    out.add(`In a game, neither pass plays (attempts and sacks) nor runs may be more than ${pct(g.playCall.share)} of a team's plays.${grace}`);
  }
  out.about("padding");
  if (pad.blowout.on) out.add(`No user may win a game by more than ${pad.blowout.margin} points.`);
  if (pad.playerCaps.on) {
    out.about(pad.playerCaps.scope === "vsCpuPlayed" ? "cpu" : "padding");
    const where = pad.playerCaps.scope === "vsCpuPlayed" ? "When playing the CPU" : "In a game";
    const caps = (Object.entries(pad.playerCaps.caps) as [CapStat, number][]).map(([k, v]) => `${v} ${CAP_STATS[k].label}`);
    if (caps.length) out.add(`${where}, each player may have at most ${list(caps)}.`, "caps");
    if (pad.playerCaps.teamPoints != null) out.add(`${where}, a user may score at most ${pad.playerCaps.teamPoints} points.`, "caps");
  }
  out.about("padding");
  if (pad.lateLead.on) out.add(`No late-lead aggression when ahead by ${pad.lateLead.lead} or more (not checked by the site).`, "unchecked");
  for (const l of pad.text.split(/\r?\n/).map((x) => x.trim().replace(/^-\s+/, "")).filter(Boolean)) out.add(l, "manual");
  return out;
}

// ---------- roster, cap and the transaction log ----------

function rosterLines(r: LeagueRules): Draft {
  const out = draft("roster");
  if (r.roster.on) out.add(`User teams must have exactly ${r.roster.size} players on the active roster in the regular season and playoffs. Injured reserve counts; the practice squad doesn't.`);
  if (r.cap.on) out.add(`User teams' cap space must be at least ${money(r.cap.min)}${r.cap.window.from === "regular" ? " from the first regular-season game until the offseason" : " at all times"}.`);
  return out;
}

function transactionLines(r: LeagueRules): Draft {
  const out = draft("cuts");
  const { cuts, trades, signings, skillPoints } = r;
  if (cuts.on) {
    const star = cuts.elite ? ", or any Superstar or X-Factor," : "";
    if (cuts.offseason.on) out.add(`In the offseason and preseason, cutting a player rated ${cuts.offseason.ovr} OVR or higher${star} needs permission.`);
    if (cuts.season.on && cuts.lastWeek >= 1) out.add(`Through Week ${cuts.lastWeek}, cutting a player rated ${cuts.season.ovr} OVR or higher${star} needs permission.`);
    if (cuts.late.on) out.add(`After Week ${cuts.lastWeek}, no cuts except the listed exceptions (like replacing a suspended player), which need an admin's OK.${cuts.elite ? ` A Superstar or X-Factor can't be cut after Week ${cuts.lastWeek}.` : ""}`);
  }
  out.about("trades");
  if (trades.on) {
    out.add(trades.window.on ? `Trades are made from the start of free agency through Week ${trades.window.lastWeek}.` : "Trades follow the game's NFL trade deadline.");
    if (trades.seasonLimit.on) out.add(`Trades: ${trades.seasonLimit.max} per season, picks-only trades don't count.`);
    if (trades.firstRounders.on) out.add(`A team may hold at most ${trades.firstRounders.max} 1st-round picks in one draft.`);
    if (trades.noFlip.on) out.add("A player you traded for can't be traded or cut in the same season.");
    if (trades.reacquire.on) out.add("A player you traded away can't be traded for again until after the next draft (or a later draft, if a pick in that deal was for it), or signed before offseason free agency.");
  }
  if (signings.on) {
    out.about("resign");
    if (signings.resignCut.on) out.add("A player you cut can't be re-signed that season. If cut in the offseason, not until the stage advances.");
    out.about("preseason");
    if (signings.preseason.on) out.add(`At most ${signings.preseason.max} free agents signed in Preseason Week 1 may still be on your roster after it.`);
  }
  out.about("names");
  if (r.names.on) out.add("No player name changes, except a rookie renamed with the store's Rookie Name item.");
  out.about("skillPoints");
  if (skillPoints.on) {
    for (const l of skillPoints.limits) out.add(`From season ${l.season}, no player may go into Week ${l.week} with ${l.points} or more unspent skill points (not checked by the site).`, "unchecked");
  }
  return out;
}

// ---------- the whole thing ----------

/** A written section's body as lines, without blank lines at either end. */
function bodyLines(body: string): string[] {
  const out = body.split(/\r?\n/).map((l) => l.trimEnd());
  while (out.length && !out[0]) out.shift();
  while (out.length && !out[out.length - 1]) out.pop();
  return out;
}

/**
 * The league's rules as titled sections: the limits that are on, then the written sections. Titles are unique and at most
 * 100 characters (they are /rules' choices). `store`: the league's store items, one line each (rulesLoad.ts), listed under
 * the written "Store items" section. `storeNote`: a line under that section instead, for someone who isn't shown the items.
 */
export function rulesToText(rules: LeagueRules, opts: { store?: string[] | null; storeNote?: string } = {}): RulesSection[] {
  const checked = ([
    ["Ability limits", "abilities", abilityLines(rules)],
    ["Position change limits", "roster", positionLines(rules)],
    ["Game limits", "stats", gameLines(rules)],
    ["Roster and cap limits", "roster", rosterLines(rules)],
    ["Transaction limits", "roster", transactionLines(rules)],
  ] as const).filter(([, , d]) => d.lines.length).map(([title, group, d]): RulesSection => ({ title, lines: d.lines, checked: true, group, parts: d.parts, topics: d.topics }));
  const written = rules.sections.filter((s) => s.title.trim() || s.body.trim()).map((s): RulesSection => {
    const title = s.title.trim() || "Untitled";
    const lines = bodyLines(s.body);
    if (STORE_SECTION.test(title)) {
      const extra = opts.store?.length ? opts.store.map((l) => `- ${l}`) : opts.storeNote ? [opts.storeNote] : [];
      if (extra.length) lines.push(...(lines.length ? [""] : []), ...extra);
    }
    return { title, lines, group: sectionGroup(s) };
  });
  const seen = new Set<string>();
  return [...checked, ...written].map((s) => {
    let title = s.title.slice(0, TITLE_MAX);
    for (let n = 2; seen.has(title.toLowerCase()); n++) title = `${s.title.slice(0, TITLE_MAX - 5)} (${n})`;
    seen.add(title.toLowerCase());
    return { ...s, title };
  });
}

/** A section's id on the Rules page, for links to it. */
export const sectionAnchor = (title: string, index: number) => `r${index + 1}-${title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`;

/** `subs`: the sub-points under a line, by its number in `lines`; left out where there are none. */
export type RulesBlock = { list: boolean; lines: string[]; subs?: Record<number, string[]> };

const SUB_POINT = /^(?: {2,}| *\t[ \t]*)[-•]\s+(.*)$/;
/** The words of a line indented as a sub-point is (a bullet after two spaces or a tab). Else undefined. Whether it is one
 *  depends on what's above it (nestLines). */
export const subPoint = (line: string): string | undefined => SUB_POINT.exec(line)?.[1];

/** A written section's lines with each indented bullet settled, for the pictures, the page and the text reply alike: under
 *  the bullet above that isn't indented ("  - words", one level), or, with none in the same list, brought out to a bullet
 *  like any other, so a text indented all through stays a plain list. Other lines as typed. */
export function nestLines(lines: string[]): string[] {
  let under = false; // there's a bullet for an indented one to go under
  return lines.map((line) => {
    const sub = subPoint(line);
    if (sub !== undefined) return under ? `  - ${sub}` : line.trimStart();
    under = /^\s*[-•]\s+/.test(line); // a paragraph or a blank line ends the list
    return line;
  });
}

/** A section's lines as paragraphs and bullet lists: every line of a checked one is a bullet; a written one's "- " lines are,
 *  and its indented ones are sub-points where nestLines says so. */
export function rulesBlocks(s: RulesSection): RulesBlock[] {
  const out: RulesBlock[] = [];
  let open = false; // the last block can take more
  for (const line of s.checked ? s.lines : nestLines(s.lines)) {
    if (!line.trim()) { open = false; continue; }
    const bullet = s.checked ? line : /^\s*[-•]\s+(.*)$/.exec(line)?.[1];
    const last = out[out.length - 1];
    const sub = s.checked ? undefined : subPoint(line);
    if (sub !== undefined && last?.list) {
      const at = last.lines.length - 1;
      (last.subs ??= {})[at] = [...(last.subs[at] ?? []), sub];
    } else if (bullet === undefined) out.push({ list: false, lines: [line] });
    else if (open && last?.list) last.lines.push(bullet);
    else out.push({ list: true, lines: [bullet] });
    open = true;
  }
  return out;
}
