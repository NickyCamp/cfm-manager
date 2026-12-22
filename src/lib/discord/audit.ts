// /audit abilities | games | players [team] [public] (Nick, 2026-11-18): checks the league's rules,
// which a commissioner edits on the site (Admin → Rule audits). The checks are in league/audit.ts,
// the rules document in league/rules.ts.
import type { LeagueData } from "../league/types";
import type { LeagueHistory } from "../league/history";
import { auditAbilities, auditGames, auditPlayers, describeRules, type AuditResult, type Finding, type PlayerAuditExtras } from "../league/audit";
import { rulesFrom } from "../league/rules";
import { clip, type Embed, type Message } from "./api";

export const AUDIT_KINDS = {
  abilities: "Abilities: banned abilities and limited-ability duplicates",
  games: "Games: catches, TD split, play calling and padding rules (user games)",
  players: "Players: position changes, roster size and cap space",
} as const;
export type AuditKind = keyof typeof AUDIT_KINDS;

const TITLE: Record<AuditKind, string> = { abilities: "🎖️ Ability audit", games: "🏈 Game audit", players: "🔀 Player audit" };
const MAX_DESC = 3900;

export function runAudit(kind: AuditKind, d: LeagueData, h: LeagueHistory | null, settings: Record<string, unknown> | null | undefined, teamId?: number, extras?: PlayerAuditExtras): AuditResult {
  const { rules, note } = rulesFrom(settings);
  const r = kind === "abilities" ? auditAbilities(d, rules, teamId) : kind === "games" ? auditGames(d, rules, teamId) : auditPlayers(d, h, rules, teamId, extras);
  return { ...r, notes: note ? [note, ...r.notes] : r.notes, about: describeRules(rules, kind) };
}

const ICON: Record<Finding["severity"], string> = { violation: "🚫", watch: "⚠️", review: "🔎" };
const RANK: Record<Finding["severity"], number> = { violation: 0, watch: 1, review: 2 };
const REVIEW_HEAD = "\n**🔎 To review (an admin decides)**";

export function auditMessage(kind: AuditKind, r: AuditResult, d: LeagueData, o: { url: (p?: string) => string; footer: { text: string }; team?: string }): Message {
  const teams = new Map(d.teams.map((t) => [t.id, t]));
  // Violations and watch items by team, then the ones an admin has to decide, as their own group.
  const grouped = (list: Finding[]) => {
    const byTeam = new Map<number, Finding[]>();
    for (const f of list) (byTeam.get(f.team) || byTeam.set(f.team, []).get(f.team)!).push(f);
    return [...byTeam.entries()].sort(([a, x], [b, y]) =>
      y.filter((f) => f.severity === "violation").length - x.filter((f) => f.severity === "violation").length
      || (teams.get(a)?.abbr || "").localeCompare(teams.get(b)?.abbr || ""));
  };
  const main = r.findings.filter((f) => f.severity !== "review");
  const review = r.findings.filter((f) => f.severity === "review");
  const violations = main.filter((f) => f.severity === "violation").length;
  const watch = main.length - violations;
  const onTeams = new Set(r.findings.map((f) => f.team)).size;

  const counts = [violations || !review.length ? `**${violations} violation${violations === 1 ? "" : "s"}**` : "**No violations**",
    ...(watch ? [`${watch} to watch`] : []), ...(review.length ? [`${review.length} to review`] : [])];
  const head = r.findings.length ? `${counts.join(" · ")} on ${onTeams} team${onTeams === 1 ? "" : "s"}` : "✅ **No rule breaks found.**";
  const about = r.about?.length ? clip(`**Rules checked**\n${r.about.map((a) => `-# • ${a}`).join("\n")}`, 1100) : "";
  const footNotes = clip(r.notes.map((n) => `_${n}_`).join("\n"), 900);
  const budget = MAX_DESC - footNotes.length - about.length - 160;

  /** Team blocks up to `room` characters; returns the lines and how many findings made it in. */
  const blocks = (list: Finding[], room: number) => {
    const out: string[] = [];
    let used = 0, shown = 0;
    outer: for (const [tid, fs] of grouped(list)) {
      const t = teams.get(tid);
      const block = [`\n**${t ? `${t.abbr} ${t.name}` : "Unknown team"}**${t?.user ? ` · ${t.user}` : ""}`];
      for (const f of fs.sort((a, b) => RANK[a.severity] - RANK[b.severity])) block.push(`${ICON[f.severity]} ${f.rule}: ${f.text}`);
      for (let i = 0; i < block.length; i++) {
        if (used + block[i].length + 1 > room) break outer;
        out.push(block[i]); used += block[i].length + 1;
        if (i) shown++;
      }
    }
    return { out, used, shown };
  };
  // Keep some room for the review group so a long violation list can't push it out.
  const reserve = review.length ? Math.min(blocks(review, Infinity).used + REVIEW_HEAD.length, Math.floor(budget * 0.3)) : 0;
  const first = blocks(main, budget - head.length - reserve);
  const second = review.length ? blocks(review, budget - head.length - first.used - REVIEW_HEAD.length) : { out: [], used: 0, shown: 0 };
  const parts: string[] = [head, ...first.out];
  if (second.out.length) parts.push(REVIEW_HEAD, ...second.out);
  const shown = first.shown + second.shown;
  if (shown < r.findings.length) parts.push(`\n…and ${r.findings.length - shown} more. Narrow it with the team option, or see them all on the site.`);
  if (about) parts.push(`\n${about}`);
  if (footNotes) parts.push(`\n${footNotes}`);
  const embed: Embed = {
    title: `${TITLE[kind]}${o.team ? ` · ${o.team}` : ""}`,
    url: o.url(`/admin/audit?k=${kind}`),
    description: parts.join("\n"),
    color: violations ? 0xd64545 : watch || review.length ? 0xf2c200 : 0x2e9e5b,
    footer: { text: `${o.footer.text} · rules: Admin → Rule audits` },
  };
  return { embeds: [embed], allowed_mentions: { parse: [] } };
}
