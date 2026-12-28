// /audit abilities | games | players [team] [public] (Nick, 2026-11-18): checks the league's rules,
// which a commissioner edits on the site (Admin → Rules). The checks are in league/audit.ts,
// the rules document in league/rules.ts.
import type { LeagueData } from "../league/types";
import type { LeagueHistory } from "../league/history";
import { auditAbilities, auditGames, auditPlayers, describeRules, NOT_CHECKED, type AuditResult, type Finding, type PlayerAuditExtras } from "../league/audit";
import { cpuMarks } from "../league/cpuGames";
import { approvalsOf, rulesFrom } from "../league/rules";
import type { TradePicks } from "../league/history";
import type { PickMove } from "../league/picks";
import { clip, type Embed, type Message } from "./api";

export const AUDIT_KINDS = {
  abilities: "Abilities: banned abilities and limited-ability duplicates",
  games: "Games: catches, TD split, play calling and padding rules (user games)",
  players: "Players: position changes, roster size and cap space",
} as const;
export type AuditKind = keyof typeof AUDIT_KINDS;

const TITLE: Record<AuditKind, string> = { abilities: "🎖️ Ability audit", games: "🏈 Game audit", players: "🔀 Player audit" };
const MAX_DESC = 3900;
/** The audit's notes under the findings: room for every one of the games audit's at once. */
const MAX_NOTES = 1200;

/** The rules checked, as fields of their own so they take nothing from the findings: a field holds 1024
 *  characters, and what doesn't fit goes on in the next, as far as `room` (the embed stays under 6000). */
function ruleFields(about: string[], room: number, title: string) {
  const chunks: string[] = [];
  for (const line of about.map((a) => clip(`-# • ${a}`, 1024))) {
    const last = chunks[chunks.length - 1];
    if (last != null && last.length + line.length + 1 <= 1024) chunks[chunks.length - 1] = `${last}\n${line}`;
    else chunks.push(line);
  }
  const fields: { name: string; value: string }[] = [];
  for (const value of chunks) {
    if (fields.length && room < 200) break;
    const name = fields.length ? `${title} (more)` : title;
    fields.push({ name, value: fields.length ? clip(value, room - name.length) : value });
    room -= name.length + fields[fields.length - 1].value.length;
  }
  return fields;
}

/** `thisSeason` false: the games audit on everything in the data (the automatic posts' offseason catch-up). */
export function runAudit(kind: AuditKind, d: LeagueData, h: LeagueHistory | null, settings: Record<string, unknown> | null | undefined, teamId?: number, extras?: PlayerAuditExtras, o: { thisSeason?: boolean } = {}): AuditResult {
  const { rules, note } = rulesFrom(settings);
  const r = kind === "abilities" ? auditAbilities(d, rules, teamId) : kind === "games" ? auditGames(d, rules, teamId, cpuMarks(settings, d.season.year), { thisSeason: o.thisSeason ?? true })
    : auditPlayers(d, h, rules, teamId, {
      approvals: approvalsOf(settings),
      tradePicks: settings?.tradePicks as TradePicks | undefined, pickMoves: settings?.pickMoves as PickMove[] | undefined,
      ...extras,
    });
  // a league with nothing saved is on the default audit, and its posts stay as they've always been
  const saved = settings?.rules != null || settings?.audit != null;
  return { ...r, notes: note ? [note, ...r.notes] : r.notes, ...(saved ? { about: describeRules(rules, kind) } : {}) };
}

const ICON: Record<Finding["severity"], string> = { violation: "🚫", watch: "⚠️", approval: "🕓", review: "🔎" };
const RANK: Record<Finding["severity"], number> = { violation: 0, watch: 1, approval: 2, review: 3 };
/** The groups listed after the violations, each under its own heading. Transaction-log findings (once) are
 *  review items with a group of their own: they're listed only in the week they were first seen. */
const EXTRA_GROUPS: { match: (f: Finding) => boolean; head: string }[] = [
  { match: (f) => f.severity === "approval", head: "\n**🕓 Needs approval (an admin approves or rejects on the site)**" },
  { match: (f) => f.severity === "review" && !f.once, head: "\n**🔎 To review (an admin checks)**" },
  { match: (f) => f.severity === "review" && Boolean(f.once), head: "\n**🧾 This week's transactions (listed once; an admin checks)**" },
];

export function auditMessage(kind: AuditKind, r: AuditResult, d: LeagueData, o: { url: (p?: string) => string; footer: { text: string }; team?: string }): Message {
  const teams = new Map(d.teams.map((t) => [t.id, t]));
  // Violations and watch items by team, then what waits for an admin, each as its own group.
  const grouped = (list: Finding[]) => {
    const byTeam = new Map<number, Finding[]>();
    for (const f of list) (byTeam.get(f.team) || byTeam.set(f.team, []).get(f.team)!).push(f);
    return [...byTeam.entries()].sort(([a, x], [b, y]) =>
      y.filter((f) => f.severity === "violation").length - x.filter((f) => f.severity === "violation").length
      || (teams.get(a)?.abbr || "").localeCompare(teams.get(b)?.abbr || ""));
  };
  const of = (s: Finding["severity"]) => r.findings.filter((f) => f.severity === s);
  const main = r.findings.filter((f) => f.severity === "violation" || f.severity === "watch");
  const extra = EXTRA_GROUPS.map((g) => ({ ...g, list: r.findings.filter(g.match) })).filter((g) => g.list.length);
  const violations = of("violation").length, watch = of("watch").length, approval = of("approval").length, review = of("review").length;
  const onTeams = new Set(r.findings.map((f) => f.team)).size;

  const counts = [violations || !extra.length ? `**${violations} violation${violations === 1 ? "" : "s"}**` : "**No violations**",
    ...(watch ? [`${watch} to watch`] : []), ...(approval ? [`${approval} to approve`] : []), ...(review ? [`${review} to review`] : [])];
  const head = r.notChecked ? `**${NOT_CHECKED}**`
    : r.findings.length ? `${counts.join(" · ")} on ${onTeams} team${onTeams === 1 ? "" : "s"}` : "✅ **No rule breaks found.**";
  const footNotes = clip(r.notes.map((n) => `_${n}_`).join("\n"), MAX_NOTES);
  const budget = MAX_DESC - footNotes.length - 120;

  /** Team blocks up to `room` characters; returns the lines and how many findings made it in. */
  const fit = (list: Finding[], room: number) => {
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
  /** The same, giving violations the room first: while not everything fits, the last watch item listed is left out, so
   *  watch items (season totals, near a limit too) never push a violation into "…and N more". */
  const blocks = (list: Finding[], room: number) => {
    let kept = list, b = fit(kept, room);
    while (b.shown < kept.length) {
      const last = grouped(kept).flatMap(([, fs]) => fs.sort((x, y) => RANK[x.severity] - RANK[y.severity])).filter((f) => f.severity === "watch").pop();
      if (!last) break;
      kept = kept.filter((f) => f !== last);
      b = fit(kept, room);
    }
    return b;
  };
  // Keep some room for those groups so a long violation list can't push them out.
  const reserves = extra.map((g) => Math.min(blocks(g.list, Infinity).used + g.head.length, Math.floor(budget * 0.25)));
  const first = blocks(main, budget - head.length - reserves.reduce((n, x) => n + x, 0));
  const parts: string[] = [head, ...first.out];
  let used = head.length + first.used, shown = first.shown;
  extra.forEach((g, i) => {
    const later = reserves.slice(i + 1).reduce((n, x) => n + x, 0);
    const b = blocks(g.list, budget - used - g.head.length - later);
    if (!b.out.length) return;
    parts.push(g.head, ...b.out);
    used += b.used + g.head.length;
    shown += b.shown;
  });
  if (shown < r.findings.length) parts.push(`\n…and ${r.findings.length - shown} more. Narrow it with the team option, or see them all on the site.`);
  if (footNotes) parts.push(`\n${footNotes}`);
  const description = parts.join("\n");
  const embed: Embed = {
    title: `${TITLE[kind]}${o.team ? ` · ${o.team}` : ""}`,
    url: o.url(`/admin/audit?k=${kind}`),
    description,
    // 300: the title, the footer and some slack
    ...(r.about?.length ? { fields: ruleFields(r.about, 6000 - description.length - 300, r.notChecked ? "Rules" : "Rules checked") } : {}),
    color: r.notChecked ? 0x99a0a6 : violations ? 0xd64545 : watch || extra.length ? 0xf2c200 : 0x2e9e5b,
    footer: { text: `${o.footer.text} · rules: Admin → Rules` },
  };
  return { embeds: [embed], allowed_mentions: { parse: [] } };
}
