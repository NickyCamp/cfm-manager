"use client";
// Rule audits editor (/l/<slug>/admin/audit). Saves through the admin API into the league's rules document
// (leagues.settings.rules, rules.ts). It edits the older settings only; `doc` is what words the rest.
import { useRouter } from "next/navigation";
import { useState } from "react";
import type { AuditRules, LeagueRules } from "@/lib/league/audit";

const pct = (x: number) => String(Math.round(x * 1000) / 10);

export function AuditRulesForm({ slug, rules, doc, titles, unreadable }: { slug: string; rules: AuditRules; doc: LeagueRules; titles: string[]; unreadable?: string }) {
  const router = useRouter();
  const [r, setR] = useState(rules);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [g, setG] = useState({
    gameCatches: String(rules.games.gameCatches), gameShare: pct(rules.games.gameShare),
    seasonShare: pct(rules.games.seasonShare), passTdShare: pct(rules.games.passTdShare),
  });
  const ab = (k: keyof AuditRules["abilities"], v: string) => setR((x) => ({ ...x, abilities: { ...x.abilities, [k]: v } }));
  const pos = (patch: Partial<AuditRules["positions"]>) => setR((x) => ({ ...x, positions: { ...x.positions, ...patch } }));
  const gm = (patch: Partial<AuditRules["games"]>) => setR((x) => ({ ...x, games: { ...x.games, ...patch } }));
  const { positions } = doc;
  const off = ([
    [doc.abilities.banned.on, "banned abilities"], [doc.abilities.limited.on, "limited abilities"], [positions.on, "position changes"],
    [doc.games.catchGame.on, "catches in a game"], [doc.games.seasonCatch.on, "season catch share"], [doc.games.tdSplit.on, "pass/rush TD split"],
  ] as const).filter(([on]) => !on).map(([, label]) => label);

  const save = async (reset = false) => {
    // saved rules that can't be read are only overwritten on a yes
    if (unreadable && !confirm("Replace the unreadable rules? What's saved now is lost.")) return;
    const replace = unreadable ? { replaceUnreadable: true } : {};
    setBusy(true); setMsg({ ok: true, text: "Saving…" });
    const body = reset ? { action: "audit", reset: true, ...replace } : {
      ...replace,
      action: "audit",
      rules: { ...r, games: { ...r.games, gameCatches: Number(g.gameCatches), gameShare: Number(g.gameShare) / 100, seasonShare: Number(g.seasonShare) / 100, passTdShare: Number(g.passTdShare) / 100 } },
    };
    try {
      const res = await fetch(`/api/leagues/${encodeURIComponent(slug)}/admin`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const j = await res.json().catch(() => ({}));
      setMsg(res.ok ? { ok: true, text: j.text || "Saved." } : { ok: false, text: j.error || "That didn't work." });
      if (res.ok) { if (reset) window.location.reload(); else router.refresh(); }
    } catch { setMsg({ ok: false, text: "Couldn't reach the server." }); }
    finally { setBusy(false); }
  };

  return (
    <form className="admin-panel audit-form" onSubmit={(e) => { e.preventDefault(); save(); }}>
      <datalist id="ability-titles">{titles.map((t) => <option key={t} value={t} />)}</datalist>
      {unreadable && <p className="mk-msg err">{unreadable} The fields below show what&apos;s being used instead; saving or resetting replaces the unreadable rules.</p>}

      {off.length > 0 && <p className="muted small">Turned off in this league&apos;s rules, so not checked: {off.join(", ")}.</p>}

      <h4>Abilities</h4>
      <div className="audit-cols">
        <label>
          <span>Banned <span className="muted small">one per line · <code>Bazooka unless THP 96</code> allows it at 96+ · <code>Backyard*</code> matches anything starting with Backyard</span></span>
          <textarea rows={10} value={r.abilities.banned} onChange={(e) => ab("banned", e.target.value)} spellCheck={false} />
        </label>
        <label>
          <span>Limited to 1 per roster <span className="muted small"><code>Acrobat (per side)</code> = 1 on offense and 1 on defense · <code>Lurker / Lurk Artist</code> = 1 between them · <code>Juke Box max 2</code> · lines starting with # are notes</span></span>
          <textarea rows={10} value={r.abilities.limited} onChange={(e) => ab("limited", e.target.value)} spellCheck={false} />
        </label>
      </div>
      <p className="muted small">Bronze, Silver and Gold all count. Practice-squad players count toward the roster. Ability names: <input list="ability-titles" placeholder="look up a name…" aria-label="Look up an ability name" /></p>

      <h4>Position changes</h4>
      <label className="audit-wide">
        <span>Allowed moves <span className="muted small">one per line: <code>DT -&gt; EDGE</code>, <code>OL &lt;-&gt; OL</code> (both ways), <code>EDGE -&gt; DT if WT &gt;= 280</code>, <code>CB -&gt; S if AGE &gt;= 30 and SPD &lt;= 87</code>. Groups: OL, OT, OG, LB, OLB, EDGE, DL, S, DB. Checks use the player just before the move: WT, HT (inches), AGE, OVR or any rating (SPD, STR, THP…). Anything not listed is not allowed (so K/P can&apos;t change). <code>or</code> allows either condition, and ending a line with <code>(needs approval)</code> makes an admin approve or reject each such move.</span></span>
        <textarea rows={8} value={r.positions.changes} onChange={(e) => pos({ changes: e.target.value })} spellCheck={false} />
      </label>
      <div className="admin-row">
        <label>Changes allowed from free agency through Week <input inputMode="numeric" value={r.positions.lastWeek} onChange={(e) => pos({ lastWeek: Number(e.target.value.replace(/\D/g, "")) || 0 })} /></label>
        <label><input type="checkbox" checked={r.positions.eliteOnce} onChange={(e) => pos({ eliteOnce: e.target.checked })} /> Superstar / X-Factor players change once per season (free agency through the re-sign stage)</label>
      </div>
      <p className="muted small">
        Preseason and the offseason are open; the playoffs are always closed.
        {positions.resignStage.on && positions.resignStage.eliteBlockedIfMovedEarlier && ` A Superstar / X-Factor who changed between free agency and Week ${r.positions.lastWeek} can't change again at the re-sign stage, which lasts until the offseason's first free-agent signing.`}
        {positions.moveBack.on && (positions.moveBack.requireRules
          ? " Going back to an original position needs that change's requirements at the time."
          : " A player can go back to his original position in a later season.")}
        {positions.moveBack.on && positions.moveBack.newArrivalException && " One just traded for or signed can revert before his new team plays."}
        {positions.longSnapper.on && " A rookie TE or OL can move to LS with Long Snapper School."}
      </p>

      <h4>Games <span className="muted small">(user teams only; per-game rules skip simmed games, season totals count them)</span></h4>
      <div className="admin-row">
        <label>A player with <input inputMode="numeric" value={g.gameCatches} onChange={(e) => setG({ ...g, gameCatches: e.target.value })} /> + catches in a game can have at most <input inputMode="decimal" value={g.gameShare} onChange={(e) => setG({ ...g, gameShare: e.target.value })} /> % of his team&apos;s catches</label>
      </div>
      <div className="admin-row">
        <label>Season: no player over <input inputMode="decimal" value={g.seasonShare} onChange={(e) => setG({ ...g, seasonShare: e.target.value })} /> % of team catches</label>
        <label>Passing TDs at most <input inputMode="decimal" value={g.passTdShare} onChange={(e) => setG({ ...g, passTdShare: e.target.value })} /> % of passing + rushing TDs</label>
      </div>
      <div className="admin-row">
        <label><input type="checkbox" checked={r.games.includeUnknown} onChange={(e) => gm({ includeUnknown: e.target.checked })} /> Count games whose sim status the site never saw as user games</label>
        <label><input type="checkbox" checked={r.games.includePlayoffs} onChange={(e) => gm({ includePlayoffs: e.target.checked })} /> Include the playoffs</label>
      </div>

      <div className="admin-row">
        <button className="btn" disabled={busy}>{unreadable ? "Replace the unreadable rules" : "Save rules"}</button>
        <button type="button" className="btn ghost" disabled={busy} onClick={() => { if (unreadable || confirm(doc.preset === "classic" || doc.preset === "custom" ? "Put back the default rules?" : `Put back the ${doc.preset === "ncl" ? "NCL" : doc.preset} preset's rules?`)) save(true); }}>Reset to defaults</button>
        {msg && <p className={`mk-msg ${msg.ok ? "ok" : "err"}`} role="status">{msg.text}</p>}
      </div>
    </form>
  );
}
