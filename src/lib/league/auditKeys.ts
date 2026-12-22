// A stable name for each audit finding, so the automatic posts (discord/autoAudit.ts) only send what's new.
// A key is a short hash of ids, never of names. What goes into it:
//
//   - a finding with an id (the transaction-log ones): the audit kind and that id;
//   - anything else: kind, severity (a season total's "watch" and its final "violation" are both news), rule,
//     team (its abbreviation: EA can renumber team ids), the players' ids, and the part of the finding that
//     says which one it is: the ability, the side or position group, the game and stat, or the position move
//     (an approval's own key). Counts, ratings, percentages and money are left out, so a finding that only
//     moves its numbers keeps its key.
//   - team-wide ability caps also leave the players out: any roster move would change them.
//
// The "which one" part is read from the finding's words (the rule names and texts in audit.ts). Pure.

import { createHash } from "node:crypto";
import type { AuditResult, Finding } from "./audit";

const TEAM_WIDE = new Set(["Team ability cap", "Ability tier cap", "Ability side cap"]);

const bold = (text: string) => text.match(/\*\*(.+?)\*\*/)?.[1] ?? "";
const sideOf = (text: string) => text.match(/ on (offense|defense|special teams)\b/)?.[1] ?? text.match(/ in the (\S+) group\b/)?.[1] ?? "";
const gameOf = (text: string) => text.match(/(?:Wk \d+|Wild Card|Divisional|Conference|Super Bowl) [^\s;]+ @ [^\s;(]+/)?.[0] ?? "";
/** A position change finding starts "name (CB → S, 2028 Week 3): …". */
const moveOf = (text: string) => text.match(/\(([A-Za-z]+ → [A-Za-z]+, \d{4} [^()]*)\)/)?.[1] ?? "";

/** A finding about a move in the log, which stays listed into the next season. */
export const isMoveFinding = (f: Finding) => !f.id && Boolean(f.approval || moveOf(f.text));

function which(f: Finding): string {
  if (f.approval) return f.approval.key;
  switch (f.rule) {
    case "Banned ability":
    case "Ability tier cap": return bold(f.text);
    case "Limited ability":
    case "Duplicate ability": return `${bold(f.text)}|${sideOf(f.text)}`;
    case "Ability side cap": return sideOf(f.text);
    case "Team ability cap":
    case "Roster size":
    case "Cap space":
    case "Pass/rush TD split":
    case "Season catch share": return "";
    case "Catches in a game":
    case "Blowout margin":
    case "Team points cap": return gameOf(f.text);
    case "Play-calling split": return `${gameOf(f.text)}|${f.text.match(/% (passing|running)\b/)?.[1] ?? ""}`;
    case "Player game cap": return `${gameOf(f.text)}|${f.text.match(/: -?\d+ (.+?) in /)?.[1] ?? ""}`;
    // a move, else (a rule added since) its words without the numbers
    default: return moveOf(f.text) || f.text.replace(/\d+(?:\.\d+)?/g, "#");
  }
}

/** `team`: the finding's team abbreviation. */
export function findingKey(kind: AuditResult["kind"], f: Finding, team: string): string {
  const parts = f.id ? [kind, f.id]
    : [kind, f.severity, f.rule, team, TEAM_WIDE.has(f.rule) ? "" : [...(f.players || [])].sort((a, b) => a - b).join(","), which(f)];
  return createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 12);
}
