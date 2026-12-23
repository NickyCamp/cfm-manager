"use client";
// "What if" cap planner (Nick, 2026-12-09): try cuts, restructures and signings on a team and see
// each season's cap space change before doing it in Madden. Uses the Trade Tool's cap math
// (tradeMath.ts capRows with { cut: true }: a cut charges this season's bonus share plus any guaranteed salary now,
// Madden's own savings figure, and the rest of the penalty next season) and the site's restructure rule (projection.ts). Nothing is saved.
import { useMemo, useState } from "react";
import { capRows, type TradePlayer, type TradeTeam } from "@/lib/league/tradeMath";

type Move =
  | { k: "cut"; id: number }
  | { k: "restructure"; id: number; amount: number }
  | { k: "sign"; label: string; hit: number; years: number };

const money = (n: number) => {
  const a = Math.abs(n), s = n < 0 ? "−" : "";
  return a >= 1e6 ? `${s}$${(a / 1e6).toFixed(a >= 1e8 ? 0 : 1)}M` : a >= 1e3 ? `${s}$${Math.round(a / 1e3)}K` : `${s}$${Math.round(a)}`;
};
const signed = (n: number) => (Math.round(n) === 0 ? "—" : (n > 0 ? "+" : "") + money(n));

/** A restructure turns salary X into bonus spread over n seasons (what's left of the 5-year window, at
 *  least 2): this season keeps X/n, each of the next n−1 seasons gets X/n. Returns cap space change by season. */
function restructureDelta(p: TradePlayer, x: number, years: number): number[] {
  const len = p.len ?? p.yl;
  const hasVoid = p.dead.some((v) => v > 0);
  // Madden spreads restructured money over what's left of a 5-season window from the deal's start (min(length, 5) for a plain deal);
  // a final-year deal or one that already has void years uses the full 5, so the rest lands in void years. At least 2 seasons.
  const W = (hasVoid || p.yl === 1) && len > 1 ? 5 : Math.min(len, 5);
  const n = Math.max(2, W - (len - p.yl));
  const share = x / n;
  return Array.from({ length: years }, (_, i) => (i === 0 ? x - share : i < n ? -share : 0));
}

export function CapPlanner({ team, players, years, capSet }: { team: TradeTeam; players: TradePlayer[]; years: number[]; capSet: boolean[] }) {
  const roster = useMemo(() => players.filter((p) => !p.ps && p.hits[0] > 0).sort((a, b) => b.hits[0] - a.hits[0]), [players]);
  const byId = useMemo(() => new Map(roster.map((p) => [p.id, p])), [roster]);
  const [moves, setMoves] = useState<Move[]>([]);
  const [pick, setPick] = useState<number>(roster[0]?.id ?? 0);
  const [amount, setAmount] = useState("");
  const [signHit, setSignHit] = useState("");
  const [signYears, setSignYears] = useState("3");

  const cutIds = new Set(moves.filter((m) => m.k === "cut").map((m) => (m as { id: number }).id));
  const sel = byId.get(pick);
  const salaryNow = sel ? Math.max(0, sel.hits[0] - sel.bonus[0]) : 0;

  const rows = useMemo(() => {
    const cuts = moves.filter((m): m is { k: "cut"; id: number } => m.k === "cut").map((m) => byId.get(m.id)!).filter(Boolean);
    const base = capRows(team, [], [], years);
    const cut = capRows(team, cuts, [], years, { cut: true });
    const extra = years.map(() => 0);
    for (const m of moves) {
      if (m.k === "restructure") { const p = byId.get(m.id); if (p) restructureDelta(p, m.amount, years.length).forEach((v, i) => { extra[i] += v; }); }
      if (m.k === "sign") for (let i = 0; i < Math.min(m.years, years.length); i++) extra[i] -= m.hit;
    }
    return years.map((y, i) => {
      const before = base[i].before;
      if (base[i].unknown) return { y, i, before, change: cut[i].change + extra[i], after: 0, unknown: true };
      const after = cut[i].after + extra[i];
      return { y, i, before, change: after - before, after, unknown: false };
    });
  }, [moves, team, years, byId]);

  const add = (m: Move) => setMoves((o) => [...o, m]);
  const parseMoney = (s: string) => {
    const t = s.trim().toLowerCase().replace(/[$,\s]/g, "");
    if (!t) return 0;
    const n = parseFloat(t);
    if (!Number.isFinite(n)) return 0;
    return Math.round(t.endsWith("k") ? n * 1e3 : t.endsWith("m") || n < 1000 ? n * 1e6 : n);
  };

  return (
    <section className="panel planner" aria-labelledby="planner-h">
      <h3 id="planner-h">What if</h3>
      <p className="muted small">Try moves and watch each season&apos;s cap space. Nothing here changes your team; do the moves in Madden.</p>
      {team.capUnknown && <p className="muted small">EA sent no standings for this team, so its cap space isn&apos;t known. &quot;Your moves&quot; still shows what each one changes.</p>}
      {team.fromContracts && <p className="muted small">From contracts: EA sent no standings for this team, so its cap is the league&apos;s usual one and its spend is added up from its deals.</p>}

      <div className="planner-controls">
        <label className="planner-field">
          <span>Player</span>
          <select value={pick} onChange={(e) => { setPick(Number(e.target.value)); setAmount(""); }}>
            {roster.map((p) => <option key={p.id} value={p.id} disabled={cutIds.has(p.id)}>{p.n} · {p.pos} · {money(p.hits[0])}{cutIds.has(p.id) ? " (cut)" : ""}</option>)}
          </select>
        </label>
        <div className="planner-actions">
          <button type="button" className="btn btn-quiet" disabled={!sel || cutIds.has(pick)} onClick={() => sel && add({ k: "cut", id: sel.id })}>
            Cut {sel ? <span className="muted">(dead {money(sel.pen)})</span> : null}
          </button>
          <span className="planner-inline">
            <input type="text" inputMode="decimal" placeholder={sel ? `Restructure up to ${money(salaryNow)}` : "Amount"} value={amount} onChange={(e) => setAmount(e.target.value)} aria-label="Restructure amount (e.g. 5M)" />
            <button type="button" className="btn btn-quiet" disabled={!sel || cutIds.has(pick) || !parseMoney(amount)}
              onClick={() => { if (!sel) return; add({ k: "restructure", id: sel.id, amount: Math.min(salaryNow, parseMoney(amount)) }); setAmount(""); }}>Restructure</button>
          </span>
        </div>
      </div>

      <div className="planner-controls">
        <span className="planner-inline">
          <input type="text" inputMode="decimal" placeholder="New signing: cap hit (e.g. 8M)" value={signHit} onChange={(e) => setSignHit(e.target.value)} aria-label="New signing cap hit per year" />
          <select value={signYears} onChange={(e) => setSignYears(e.target.value)} aria-label="Years">
            {[1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>{n} {n === 1 ? "year" : "years"}</option>)}
          </select>
          <button type="button" className="btn btn-quiet" disabled={!parseMoney(signHit)} onClick={() => { add({ k: "sign", label: "New signing", hit: parseMoney(signHit), years: Number(signYears) }); setSignHit(""); }}>Add signing</button>
        </span>
      </div>

      {moves.length > 0 && (
        <ul className="planner-moves">
          {moves.map((m, i) => {
            const p = m.k === "sign" ? null : byId.get(m.id);
            const text = m.k === "cut" ? `Cut ${p?.n}` : m.k === "restructure" ? `Restructure ${p?.n}: ${money(m.amount)} salary to bonus` : `${m.label}: ${money(m.hit)} a year for ${m.years} ${m.years === 1 ? "year" : "years"}`;
            return <li key={i}><span>{text}</span><button type="button" className="pl-link" onClick={() => setMoves((o) => o.filter((_, j) => j !== i))} aria-label={`Remove: ${text}`}>Remove</button></li>;
          })}
          <li><button type="button" className="pl-link" onClick={() => setMoves([])}>Clear all</button></li>
        </ul>
      )}

      <div className="tbl-wrap">
        <table className="tbl planner-tbl">
          <thead><tr><th>Season</th><th className="num">Space now</th><th className="num">Your moves</th><th className="num">Space after</th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.y}>
                <td>{r.y}{r.i > 0 && !capSet[r.i] && <span className="proj">proj.</span>}</td>
                <td className={`num ${r.before < 0 ? "neg" : ""}`}>{r.unknown ? "unknown" : money(r.before)}</td>
                <td className={`num ${r.change > 0 ? "pos" : r.change < 0 ? "neg" : "muted"}`}>{signed(r.change)}</td>
                <td className={`num strong ${r.unknown ? "" : r.after < 0 ? "neg" : "pos"}`}>{r.unknown ? "unknown" : money(r.after)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="hint">
        A cut charges this season&apos;s bonus share plus any guaranteed salary now (Madden&apos;s own savings figure) and the rest of Madden&apos;s dead money next season.
        A restructure turns salary into bonus spread over up to 5 seasons (at least 2), so it saves now and costs later; a final-year or already-voided deal spreads over up to 5 seasons, into void years.
        Signings are entered as a flat cap hit. Later seasons are projections (see Cap by year).
      </p>
    </section>
  );
}
