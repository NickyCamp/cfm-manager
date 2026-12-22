// A league's rules in plain words, for members: what the public Rules page (/l/<slug>/rules) and /rules in Discord show.
// First the limits from the settings (only the rules that are on, worded from their numbers, matching what audit.ts and
// auditLog.ts check), then the written sections in order. Pure: rulesLoad.ts reads the league and its store catalog.

import { parseAbilityRules, parsePositionRules } from "./audit";
import { money, heightText } from "./format";
import { RATING_LABEL, RATING_SHORT } from "./ratings";
import { ABILITY_TIERS, CAP_STATS, TITLE_MAX, type CapStat, type LeagueRules } from "./rules";

/** `checked`: built from the settings (every line is one rule); else a written section, its lines as typed. */
export type RulesSection = { title: string; lines: string[]; checked?: true };

/** The written section the store's items are listed under. */
export const STORE_SECTION = /^store items\b/i;

const pct = (x: number) => `${Math.round(x * 1000) / 10}%`;
const list = (xs: string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

// ---------- abilities ----------

type Cond = ReturnType<typeof parsePositionRules>["rules"][number]["conds"][number];

const RATING_BY_SHORT = new Map(Object.entries(RATING_SHORT).map(([key, short]) => [short, (RATING_LABEL[key] || short).toLowerCase()]));

/** "weighs 280 lbs or more", to follow "if he". */
function condWords(c: Cond): string {
  const say = (atLeast: string, atMost: string, over: string, under: string, exact: string) =>
    ({ ">=": atLeast, "<=": atMost, ">": over, "<": under, "=": exact })[c.op];
  const v = c.value;
  if (c.term === "WT") return say(`weighs ${v} lbs or more`, `weighs ${v} lbs or less`, `weighs more than ${v} lbs`, `weighs less than ${v} lbs`, `weighs ${v} lbs`);
  if (c.term === "HT") { const h = heightText(v); return say(`is ${h} or taller`, `is ${h} or shorter`, `is taller than ${h}`, `is shorter than ${h}`, `is ${h}`); }
  if (c.term === "AGE") return say(`is ${v} or older`, `is ${v} or younger`, `is older than ${v}`, `is younger than ${v}`, `is ${v}`);
  const what = c.term === "OVR" ? "overall" : RATING_BY_SHORT.get(c.term) || c.term;
  return say(`has ${v} ${what} or higher`, `has ${v} ${what} or lower`, `has more than ${v} ${what}`, `has less than ${v} ${what}`, `has ${v} ${what}`);
}

function abilityLines(r: LeagueRules): string[] {
  const out: string[] = [];
  const { banned, limited, teamCaps, duplicates } = r.abilities;
  const rules = parseAbilityRules({ banned: banned.on ? banned.text : "", limited: limited.on ? limited.text : "" });
  const ability = (n: string) => (n.endsWith("*") ? `any ability starting with "${n.slice(0, -1).trim()}"` : n);
  if (rules.banned.length) {
    out.push(`Banned abilities: ${rules.banned.map((b) => `${ability(b.name)}${b.unless ? ` (allowed only if he ${condWords(b.unless)})` : ""}`).join(", ")}.`);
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
    out.push(`Limited abilities, ${how}: ${names.join(", ")}.`);
  }
  if (teamCaps.on) {
    if (teamCaps.total != null) out.push(`A team may have at most ${teamCaps.total} ${teamCaps.total === 1 ? "ability" : "abilities"}, practice squad included.`);
    for (const tier of ABILITY_TIERS) {
      const max = teamCaps.perTier?.[tier];
      if (max != null) out.push(`A team may have at most ${max} ${tier} ${max === 1 ? "ability" : "abilities"}.`);
    }
    for (const side of ["offense", "defense"] as const) {
      const max = teamCaps.perSide?.[side];
      if (max != null) out.push(`A team may have at most ${max} ${max === 1 ? "ability" : "abilities"} on ${side}.`);
    }
  }
  if (duplicates.on) {
    const per = duplicates.scope === "team" ? "per team" : duplicates.scope === "side" ? "per side of the ball" : "per position group";
    out.push(`The same ability may be equipped at most ${duplicates.max === 1 ? "once" : `${duplicates.max} times`} ${per}. Limited abilities follow their own limit.`);
  }
  return out;
}

// ---------- position changes ----------

/** One allowed-moves line in words; a line that can't be read is shown as written. */
function moveLine(line: string): string {
  const { rules, errors } = parsePositionRules(line);
  const m = line.match(/^([A-Za-z]+)\s*(<->|->|→|↔)\s*([A-Za-z]+)/);
  if (errors.length || !rules.length || !m) return line;
  const a = m[1].toUpperCase(), b = m[3].toUpperCase(), both = m[2] === "<->" || m[2] === "↔";
  const move = a === b ? `Any ${a} position to another ${a} position` : both ? `${a} and ${b}, either way` : `${a} to ${b}`;
  // "or" gives one rule per side; a two-way line has each of them twice
  const ways = [...new Set(rules.map((x) => x.conds.map(condWords).join(" and ")))].filter(Boolean);
  const cond = ways.length ? ` if he ${ways.join(", or ")}` : "";
  const note = rules[0].approval;
  const approval = note == null ? "" : `${cond ? ", and" : ", if"} an admin approves it${note === "must be approved after submission" ? "" : ` (${note})`}`;
  return `${move}${cond}${approval}.`;
}

function positionLines(r: LeagueRules): string[] {
  const p = r.positions;
  if (!p.on) return [];
  const out = [p.lastWeek >= 18 ? "Positions can be changed in the offseason, the preseason and the regular season. Changes are closed in the playoffs."
    : p.lastWeek >= 1 ? `Positions can be changed in the offseason, the preseason and through Week ${p.lastWeek} of the regular season. Changes are closed after that, including the playoffs.`
      : "Positions can be changed only in the offseason and the preseason."];
  const moves = p.changes.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  if (moves.length) out.push(...moves.map((l) => `Allowed: ${moveLine(l)}`), "No other position change is allowed.");
  else out.push("No position changes are allowed.");
  if (p.eliteOnce) out.push("A Superstar or X-Factor may change position only once per season (free agency through the re-sign stage).");
  if (p.resignStage.on && p.resignStage.eliteBlockedIfMovedEarlier) {
    out.push(`A Superstar or X-Factor who changed position between free agency and Week ${p.lastWeek} can't change again at the re-sign stage, which lasts until the offseason's first free-agent signing.`);
  }
  if (p.moveBack.on) {
    out.push(p.moveBack.requireRules ? "Going back to an original position needs that change's requirements at the time." : "A player may go back to his original position in a later season.");
    if (p.moveBack.newArrivalException) out.push("A player just traded for or signed may go back to his original position before his new team plays.");
  }
  if (p.longSnapper.on) out.push("A rookie TE or offensive lineman may move to long snapper with the store's Long Snapper School.");
  return out;
}

// ---------- games ----------

function gameLines(r: LeagueRules): string[] {
  const g = r.games, pad = r.padding;
  const out: string[] = [];
  if (g.catchGame.on) out.push(`No player may have ${g.catchGame.catches} or more catches and more than ${pct(g.catchGame.share)} of his team's catches in a game.`);
  if (g.seasonCatch.on) out.push(`No player may have more than ${pct(g.seasonCatch.share)} of his team's catches over the season.`);
  if (g.tdSplit.on) out.push(`Passing touchdowns may be at most ${pct(g.tdSplit.passShare)} of a team's passing and rushing touchdowns for the season.`);
  if (g.playCall.on) out.push(`In a game, neither pass plays (attempts and sacks) nor runs may be more than ${pct(g.playCall.share)} of a team's plays.`);
  if (pad.blowout.on) out.push(`No user may win a game by more than ${pad.blowout.margin} points.`);
  if (pad.playerCaps.on) {
    const where = pad.playerCaps.scope === "vsCpuPlayed" ? "When playing the CPU" : "In a game";
    const caps = (Object.entries(pad.playerCaps.caps) as [CapStat, number][]).map(([k, v]) => `${v} ${CAP_STATS[k].label}`);
    if (caps.length) out.push(`${where}, each player may have at most ${list(caps)}.`);
    if (pad.playerCaps.teamPoints != null) out.push(`${where}, a user may score at most ${pad.playerCaps.teamPoints} points.`);
  }
  if (pad.lateLead.on) out.push(`No late-lead aggression when ahead by ${pad.lateLead.lead} or more (not checked by the site).`);
  out.push(...pad.text.split(/\r?\n/).map((l) => l.trim().replace(/^-\s+/, "")).filter(Boolean));
  return out;
}

// ---------- roster, cap and the transaction log ----------

function rosterLines(r: LeagueRules): string[] {
  const out: string[] = [];
  if (r.roster.on) out.push(`User teams must have exactly ${r.roster.size} players on the active roster in the regular season and playoffs. Injured reserve counts; the practice squad doesn't.`);
  if (r.cap.on) out.push(`User teams' cap space must be at least ${money(r.cap.min)}${r.cap.window.from === "regular" ? " from the first regular-season game until the offseason" : " at all times"}.`);
  return out;
}

function transactionLines(r: LeagueRules): string[] {
  const out: string[] = [];
  const { cuts, trades, signings, skillPoints } = r;
  if (cuts.on) {
    const star = cuts.elite ? ", or any Superstar or X-Factor," : "";
    if (cuts.offseason.on) out.push(`In the offseason and preseason, cutting a player rated ${cuts.offseason.ovr} OVR or higher${star} needs permission.`);
    if (cuts.season.on && cuts.lastWeek >= 1) out.push(`Through Week ${cuts.lastWeek}, cutting a player rated ${cuts.season.ovr} OVR or higher${star} needs permission.`);
    if (cuts.late.on) out.push(`After Week ${cuts.lastWeek}, every cut needs permission${cuts.elite ? ", and a Superstar or X-Factor can't be cut at all" : ""}.`);
  }
  if (trades.on) {
    out.push(trades.window.on ? `Trades are made from the start of free agency through Week ${trades.window.lastWeek}.` : "Trades follow the game's NFL trade deadline.");
    if (trades.seasonLimit.on) out.push(`Trades: ${trades.seasonLimit.max} per season, picks-only trades don't count.`);
    if (trades.firstRounders.on) out.push(`A team may hold at most ${trades.firstRounders.max} 1st-round picks in one draft.`);
    if (trades.noFlip.on) out.push("A player you traded for can't be traded or cut in the same season.");
    if (trades.reacquire.on) out.push("A player you traded away can't be traded for again until after the next draft (or a later draft, if a pick in that deal was for it), or signed before offseason free agency.");
  }
  if (signings.on) {
    if (signings.resignCut.on) out.push("A player you cut can't be re-signed that season. If cut in the offseason, not until the stage advances.");
    if (signings.preseason.on) out.push(`At most ${signings.preseason.max} free agents signed in Preseason Week 1 may still be on your roster after it.`);
  }
  if (r.names.on) out.push("No player name changes, except a rookie renamed with the store's Rookie Name item.");
  if (skillPoints.on) {
    for (const l of skillPoints.limits) out.push(`From season ${l.season}, no player may go into Week ${l.week} with ${l.points} or more unspent skill points (not checked by the site).`);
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
    ["Ability limits", abilityLines(rules)],
    ["Position change limits", positionLines(rules)],
    ["Game limits", gameLines(rules)],
    ["Roster and cap limits", rosterLines(rules)],
    ["Transaction limits", transactionLines(rules)],
  ] as const).filter(([, lines]) => lines.length).map(([title, lines]): RulesSection => ({ title, lines: [...lines], checked: true }));
  const written = rules.sections.filter((s) => s.title.trim() || s.body.trim()).map((s): RulesSection => {
    const title = s.title.trim() || "Untitled";
    const lines = bodyLines(s.body);
    if (STORE_SECTION.test(title)) {
      const extra = opts.store?.length ? opts.store.map((l) => `- ${l}`) : opts.storeNote ? [opts.storeNote] : [];
      if (extra.length) lines.push(...(lines.length ? [""] : []), ...extra);
    }
    return { title, lines };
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

export type RulesBlock = { list: boolean; lines: string[] };
/** A section's lines as paragraphs and bullet lists: every line of a checked one is a bullet; a written one's "- " lines are. */
export function rulesBlocks(s: RulesSection): RulesBlock[] {
  const out: RulesBlock[] = [];
  let open = false; // the last block can take more
  for (const line of s.lines) {
    if (!line.trim()) { open = false; continue; }
    const bullet = s.checked ? line : /^\s*[-•]\s+(.*)$/.exec(line)?.[1];
    const last = out[out.length - 1];
    if (bullet === undefined) out.push({ list: false, lines: [line] });
    else if (open && last?.list) last.lines.push(bullet);
    else out.push({ list: true, lines: [bullet] });
    open = true;
  }
  return out;
}
