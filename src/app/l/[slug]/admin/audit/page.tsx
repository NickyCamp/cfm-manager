import type { Metadata } from "next";
import type { Team } from "@/lib/league/types";
import Link from "next/link";
import { getLeagueData, getLeagueHistory } from "@/lib/league/load";
import { isCommissioner, memberNames, viewer } from "@/lib/marketStore";
import { leagueBySlug } from "@/lib/discord/links";
import {
  auditAbilities, auditGames, auditPlayers, describeRules, knownAbilityTitles, NOT_CHECKED, parseAbilityRules, parsePositionRules,
  unknownAbilityNames, type AuditResult, type Finding,
} from "@/lib/league/audit";
import { cpuMarks } from "@/lib/league/cpuGames";
import { approvalsOf, editorRules, rulesFrom } from "@/lib/league/rules";
import type { TradePicks } from "@/lib/league/history";
import type { PickMove } from "@/lib/league/picks";
import { hasLongSnapperMoves, hasRenames, longSnapperPlayers, rookieNamePlayers } from "@/lib/league/longSnapper";
import { supabaseAdmin } from "@/lib/supabase/server";
import abilitiesData from "@/lib/league/abilities-data.json";
import { ApprovalButtons } from "@/components/league/ApprovalButtons";
import { TeamBadge } from "@/components/league/bits";

export const metadata: Metadata = { title: "Rule audits" };
type Props = { params: Promise<{ slug: string }> };

// Rule audits (Nick, 2026-11-18): what /audit in Discord finds, checked against the latest sync, with the approvals.
// The rules themselves are edited in Admin -> Rules.
export default async function AuditPage({ params }: Props) {
  const { slug } = await params;
  const [v, d, h, lg] = await Promise.all([viewer(slug), getLeagueData(slug), getLeagueHistory(slug), leagueBySlug(slug)]);
  const commish = Boolean(v.leagueId && v.userId && (await isCommissioner(v.leagueId, v.userId).catch(() => false)));
  if (!commish || !d || !lg) {
    return (
      <main className="page league-page"><div className="wrap">
        <h2>Rule audits</h2>
        <p className="muted">{!v.userId ? "Sign in to see this page." : "Only the league's commissioner can use the admin panel."}</p>
      </div></main>
    );
  }
  const { rules: doc, note } = rulesFrom(lg.settings);
  const rules = editorRules(doc);
  const longSnapper = hasLongSnapperMoves(h) ? await longSnapperPlayers(supabaseAdmin(), lg.id) : null;
  const rookieName = hasRenames(h) ? await rookieNamePlayers(supabaseAdmin(), lg.id) : null;
  const base = Object.values((abilitiesData as { abilities: Record<string, { title: string }> }).abilities).map((a) => a.title);
  const titles = knownAbilityTitles(d, base);
  const unknown = unknownAbilityNames(rules.abilities, titles);
  const errors = [...parseAbilityRules(rules.abilities).errors, ...parsePositionRules(rules.positions.changes).errors];
  const results: [string, string, AuditResult][] = [
    ["abilities", "Abilities", auditAbilities(d, doc)],
    ["games", "Games", auditGames(d, doc, undefined, cpuMarks(lg.settings, d.season.year), { thisSeason: true })],
    ["players", "Players", auditPlayers(d, h, doc, undefined, {
      longSnapper, rookieName, approvals: approvalsOf(lg.settings),
      tradePicks: lg.settings?.tradePicks as TradePicks | undefined, pickMoves: lg.settings?.pickMoves as PickMove[] | undefined,
    })],
  ];
  const teams = new Map(d.teams.map((t) => [t.id, t]));
  // who approved: ids are saved, names are looked up for this (commissioner only) page
  const approvers = await memberNames([...new Set(results.flatMap(([, , r]) => r.approved?.map((a) => a.by) || []).filter(Boolean))])
    .catch(() => new Map<string, string>());

  return (
    <main className="page league-page markets-page">
      <div className="wrap">
        <h2>Rule audits</h2>
        <p className="muted" style={{ maxWidth: "72ch" }}>
          Set the league&apos;s rules in <Link href={`/l/${slug}/admin?tab=rules`}>Admin → Rules</Link>, then run <code>/audit abilities</code>, <code>/audit games</code> or <code>/audit players</code> in Discord
          (anyone can run them; the results post in the bot&apos;s Audits category, which it makes the first time). The results below use the latest sync ({d.season.year} {d.season.title}).
          {" "}<Link href={`/l/${slug}/admin?tab=more`}>Back to Admin</Link>
        </p>
        {note && <p className="mk-msg err">{note}</p>}
        {errors.length > 0 && <p className="mk-msg err">Couldn&apos;t read these rule lines: {errors.join(" · ")}</p>}
        {unknown.length > 0 && (
          <p className="mk-msg err">
            Not a Madden 27 ability we know of, and nobody in the league has it, so it can&apos;t match anything yet (check the spelling): {unknown.join(", ")}
          </p>
        )}

        <nav className="week-chips" aria-label="Audits">
          {results.map(([k, label, r]) => {
            const approval = r.findings.filter((f) => f.severity === "approval").length;
            const review = r.findings.filter((f) => f.severity === "review").length;
            return <a key={k} href={`#${k}`}>{label} <span className="muted small">{r.notChecked ? "not checked" : r.findings.length - approval - review}{approval ? ` · ${approval} to approve` : ""}{review ? ` · ${review} to review` : ""}</span></a>;
          })}
          <Link href={`/l/${slug}/admin?tab=rules`}>Edit rules</Link>
        </nav>

        {results.map(([k, label, r]) => {
          const main = r.findings.filter((f) => f.severity === "violation" || f.severity === "watch");
          const approval = r.findings.filter((f) => f.severity === "approval");
          const review = r.findings.filter((f) => f.severity === "review" && !f.once);
          const moves = r.findings.filter((f) => f.once);
          return (
            <section className="panel" id={k} key={k}>
              <h3>{label} <span className="muted small">{r.checked}</span></h3>
              <details>
                <summary className="muted small">{r.notChecked ? "Rules" : "Rules checked"}</summary>
                <ul className="muted small">{describeRules(doc, r.kind).map((x, i) => <li key={i}>{x}</li>)}</ul>
              </details>
              {r.notChecked ? <p>{NOT_CHECKED}</p> : !r.findings.length && <p>✅ No rule breaks found.</p>}
              <TeamFindings findings={main} teams={teams} slug={slug} />
              {approval.length > 0 && (
                <>
                  <h4>🕓 Needs approval <span className="muted small">approve it, or reject it and it counts as a violation</span></h4>
                  <TeamFindings findings={approval} teams={teams} slug={slug} />
                </>
              )}
              {review.length > 0 && (
                <>
                  <h4>🔎 To review <span className="muted small">the data can&apos;t settle these, so an admin checks them</span></h4>
                  <TeamFindings findings={review} teams={teams} slug={slug} />
                </>
              )}
              {moves.length > 0 && (
                <>
                  <h4>🧾 This week&apos;s transactions <span className="muted small">listed only in the week the site first saw them; an admin checks</span></h4>
                  <TeamFindings findings={moves} teams={teams} slug={slug} />
                </>
              )}
              {r.approved && (
                <>
                  <h4>✅ Approved</h4>
                  <ul className="audit-list">
                    {r.approved.map((a) => (
                      <li key={a.key}>{a.text} <span className="muted small">by {approvers.get(a.by) || "an admin"}</span> <ApprovalButtons slug={slug} id={a.key} status="approved" /></li>
                    ))}
                  </ul>
                </>
              )}
              {r.notes.map((n, i) => <p key={i} className="muted small">{n}</p>)}
            </section>
          );
        })}

      </div>
    </main>
  );
}

const ICON: Record<Finding["severity"], [string, string]> = { violation: ["🚫", "Violation"], watch: ["⚠️", "To watch"], approval: ["🕓", "Needs approval"], review: ["🔎", "To review"] };

function TeamFindings({ findings, teams, slug }: { findings: Finding[]; teams: Map<number, Team>; slug: string }) {
  const byTeam = new Map<number, Finding[]>();
  for (const f of findings) (byTeam.get(f.team) || byTeam.set(f.team, []).get(f.team)!).push(f);
  return [...byTeam.entries()].sort(([a], [b]) => (teams.get(a)?.abbr || "").localeCompare(teams.get(b)?.abbr || "")).map(([tid, list]) => (
    <div key={tid} className="audit-team">
      <h4><TeamBadge team={teams.get(tid)} size={20} /> {teams.get(tid) ? `${teams.get(tid)!.city} ${teams.get(tid)!.name}` : "Unknown team"} {teams.get(tid)?.user ? <span className="muted small">{teams.get(tid)!.user}</span> : null}</h4>
      <ul className="audit-list">
        {list.map((f, i) => (
          <li key={i} className={f.severity}>
            <span role="img" aria-label={ICON[f.severity][1]} title={ICON[f.severity][1]}>{ICON[f.severity][0]}</span> <strong>{f.rule}</strong>: {md(f.text)}
            {f.approval && <> <ApprovalButtons slug={slug} id={f.approval.key} status={f.approval.status} /></>}
          </li>
        ))}
      </ul>
    </div>
  ));
}

/** The findings use **bold** like Discord; show it as bold here too. */
function md(text: string) {
  return text.split(/\*\*(.+?)\*\*/g).map((s, i) => (i % 2 ? <strong key={i}>{s}</strong> : s));
}
