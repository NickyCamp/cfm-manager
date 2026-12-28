// A stable name for each audit finding, so the automatic posts (discord/autoAudit.ts) only send what's new.
// A key is a short hash of ids, never of names. There are two sorts:
//
//   What happened (a game, a move, a transaction): kept for the season once posted.
//   - a position change: the move itself (player, from, to, and when it was logged), whatever the audit now says
//     about it: the same move can be a violation one season and a review the next;
//   - a transaction-log finding with an id: the audit kind and that id;
//   - a game rule: the rule, team, players, the game and, for a stat limit, the stat.
//
//   How things stand (abilities, roster, cap, season totals, 1st-round picks held): starts with "s:", and is
//   dropped once the audit no longer finds it, so the same breach made again is new.
//   - kind, severity (a season total's "watch" and its final "violation" are both news), rule, team (its
//     abbreviation: EA can renumber team ids), the players' ids, and which ability or side it is. Counts, ratings,
//     percentages and money are left out, so a finding that only moves its numbers keeps its key. Team-wide
//     ability caps also leave the players out: any roster move would change them. A season limit's "close to it"
//     item and its "over it" finding are told apart, so going near, over and near again is each news.
//
// The ability, side, game and stat are read from the finding's words (the rule names and texts in audit.ts). Pure.

import { createHash } from "node:crypto";
import { findingMoves, NEAR_LIMIT, type AuditResult, type Finding } from "./audit";

const GAME_RULES = new Set(["Catches in a game", "Blowout margin", "Team points cap", "Play-calling split", "Player game cap"]);
const TEAM_WIDE = new Set(["Team ability cap", "Ability tier cap", "Ability side cap"]);

const bold = (text: string) => text.match(/\*\*(.+?)\*\*/)?.[1] ?? "";
const sideOf = (text: string) => text.match(/ on (offense|defense|special teams)\b/)?.[1] ?? text.match(/ in the (\S+) group\b/)?.[1] ?? "";
const gameOf = (text: string) => text.match(/(?:Wk \d+|Wild Card|Divisional|Conference|Super Bowl) [^\s;]+ @ [^\s;(]+/)?.[0] ?? "";

/** A finding about a move in the log, which stays listed into the next season. */
export const isMoveFinding = (f: Finding) => findingMoves.has(f);
/** A key for how things stand, not for something that happened. */
export const isStateKey = (key: string) => key.startsWith("s:");

function which(f: Finding): string {
  switch (f.rule) {
    case "Banned ability":
    case "Ability tier cap": return bold(f.text);
    case "Limited ability":
    case "Duplicate ability": return `${bold(f.text)}|${sideOf(f.text)}`;
    case "Ability side cap": return sideOf(f.text);
    case "Team ability cap":
    case "Roster size":
    case "Cap space": return "";
    // "" for over the limit, as it has always been, so what's posted already isn't posted again
    case "Pass/rush TD split":
    case "Season catch share": return f.text.endsWith(NEAR_LIMIT) ? "near" : "";
    case "Catches in a game":
    case "Blowout margin":
    case "Team points cap": return gameOf(f.text);
    case "Play-calling split": return `${gameOf(f.text)}|${f.text.match(/% (passing|running)\b/)?.[1] ?? ""}`;
    case "Player game cap": return `${gameOf(f.text)}|${f.text.match(/: -?\d+ (.+?) in /)?.[1] ?? ""}`;
    // a rule added since: its words without the numbers
    default: return f.text.replace(/\d+(?:\.\d+)?/g, "#");
  }
}

const hash = (parts: string[]) => createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 12);

/** `team`: the finding's team abbreviation. */
export function findingKey(kind: AuditResult["kind"], f: Finding, team: string): string {
  const move = findingMoves.get(f);
  if (move) return hash([kind, "move", move]);
  // a transaction is listed once; an id without that (1st-round picks held) is how things stand
  if (f.id) return `${f.once ? "" : "s:"}${hash([kind, f.id])}`;
  const key = hash([kind, f.severity, f.rule, team, TEAM_WIDE.has(f.rule) ? "" : [...(f.players || [])].sort((a, b) => a - b).join(","), which(f)]);
  return GAME_RULES.has(f.rule) ? key : `s:${key}`;
}
