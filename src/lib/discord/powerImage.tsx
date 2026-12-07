// /power as a picture (Nick, 2026-12-07: "can the results from the bot be a nice chart or graphic").
//  - renderPower: all 32 teams, rank, movement, power bar, Season / History / Roster ranks, rank-by-week sparkline.
//  - renderPowerTeam: one team: score, the three parts, a rank-by-week chart, this season's numbers, every past season.
// Satori (next/og), same dark style as /stats. Lines are inline SVG.
import { ImageResponse } from "next/og";
import type { Team } from "../league/types";
import { CURRENT_SHARE, SIM_WEIGHT, lineColor, type PowerRankings, type PowerRow } from "../league/power";
import { cardFonts } from "./cardImage";
import { Badge, logoOf } from "./matchupImage";

const W = 1000;
const BG = "#070a14", PANEL = "#0d1324", LINE = "#222a44", INK = "#eceff8", SOFT = "#8a93b2";
const UP = "#2fd69c", DOWN = "#ff4d63", CUR = "#7a5cff", HIST = "#ffb547", ROS = "#3e8bff";
const MEDAL = ["#ffd54a", "#d7deea", "#d08a4a"];
const CACHE = { "cache-control": "public, max-age=600, s-maxage=3600" };

const pct = (x: number) => `${Math.round(x * 100)}%`;
const rec = (w: number, l: number, t: number) => `${w}-${l}${t ? `-${t}` : ""}`;
const ord = (n: number) => {
  const t = n % 100, o = n % 10;
  return `${n}${t >= 11 && t <= 13 ? "th" : o === 1 ? "st" : o === 2 ? "nd" : o === 3 ? "rd" : "th"}`;
};

function Move({ r, size = 20 }: { r: PowerRow; size?: number }) {
  const d = r.prev == null ? 0 : r.prev - r.rank;
  if (!d) return <span style={{ fontSize: size, fontWeight: 700, color: SOFT }}>–</span>;
  const c = d > 0 ? UP : DOWN, a = Math.round(size * 0.6);
  // Satori's fonts have no ▲/▼, so the arrow is drawn.
  return (
    <span style={{ display: "flex", alignItems: "center", gap: 3, fontSize: size, fontWeight: 800, color: c }}>
      <svg width={a} height={a} viewBox="0 0 10 10"><polygon points={d > 0 ? "5,0 10,10 0,10" : "0,0 10,0 5,10"} fill={c} /></svg>
      {String(Math.abs(d))}
    </span>
  );
}

function Spark({ r, n, w, h }: { r: PowerRow; n: number; w: number; h: number }) {
  const pts = r.trend;
  if (pts.length < 2) return <div style={{ width: w, height: h, display: "flex" }} />;
  const pad = 4;
  const x = (i: number) => pad + (i * (w - 2 * pad)) / (pts.length - 1);
  const y = (rank: number) => pad + ((rank - 1) * (h - 2 * pad)) / Math.max(1, n - 1);
  const d = pts.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.rank).toFixed(1)}`).join(" ");
  const c = lineColor(r.team);
  return (
    <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`}>
      <line x1={pad} x2={w - pad} y1={y((n + 1) / 2)} y2={y((n + 1) / 2)} stroke={LINE} strokeWidth="1.5" strokeDasharray="4 4" />
      <path d={d} stroke={c} strokeWidth="2.6" fill="none" strokeLinejoin="round" strokeLinecap="round" />
      <circle cx={x(pts.length - 1)} cy={y(pts.at(-1)!.rank)} r="4" fill={c} />
    </svg>
  );
}

function WeightBar({ pr, width }: { pr: PowerRankings; width: number }) {
  const parts = [[pr.weights.current, CUR], [pr.weights.history, HIST], [pr.weights.roster, ROS]] as const;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6, width }}>
      <div style={{ display: "flex", height: 10, borderRadius: 5, overflow: "hidden", backgroundColor: "#141b31" }}>
        {parts.filter(([w]) => w > 0).map(([w, c]) => <div key={c} style={{ width: Math.round(w * width), height: 10, backgroundColor: c }} />)}
      </div>
      <div style={{ display: "flex", gap: 14, fontSize: 17, fontWeight: 700, color: SOFT }}>
        {pr.weights.current > 0 && <span style={{ color: "#b6a6ff" }}>{`Season ${pct(pr.weights.current)}`}</span>}
        {pr.weights.history > 0 && <span style={{ color: HIST }}>{`History ${pct(pr.weights.history)}`}</span>}
        <span style={{ color: "#8fb8ff" }}>{`Roster ${pct(pr.weights.roster)}`}</span>
      </div>
    </div>
  );
}

async function logosFor(teams: Team[]) {
  return new Map(await Promise.all(teams.map(async (t) => [t.id, await logoOf(t)] as const)));
}

/** Every team, best to worst. `mark` highlights one team. */
export async function renderPower(pr: PowerRankings, leagueName: string, mark?: number) {
  const logos = await logosFor(pr.rows.map((r) => r.team));
  const R = 50, TIER = 30, n = pr.rows.length;
  const tiers = pr.rows.filter((r, i) => i === 0 || pr.rows[i - 1].tier !== r.tier).length;
  const height = 150 + n * R + tiers * TIER + 64;
  const BAR = 200, SPARK = 120;
  const hy = pr.historyYears;
  const node = (
    <div style={{ width: W, height, display: "flex", flexDirection: "column", backgroundColor: BG, color: INK, fontFamily: "Barlow Condensed" }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "24px 32px", borderBottom: `2px solid ${LINE}`,
        backgroundImage: `linear-gradient(90deg, #7a5cff44, ${PANEL} 60%)` }}>
        <div style={{ display: "flex", flexDirection: "column" }}>
          <span style={{ fontSize: 22, fontWeight: 700, color: SOFT, textTransform: "uppercase", letterSpacing: 1 }}>{`${leagueName} · ${pr.year} · ${pr.asOf}`}</span>
          <span style={{ fontSize: 56, fontWeight: 800, lineHeight: 1, textTransform: "uppercase" }}>Power Rankings</span>
        </div>
        <WeightBar pr={pr} width={300} />
      </div>
      <div style={{ display: "flex", alignItems: "center", padding: "10px 32px 4px", fontSize: 15, fontWeight: 700, color: SOFT, textTransform: "uppercase", letterSpacing: 1 }}>
        <span style={{ width: 96 }} />
        <span style={{ width: 330 }}>Team</span>
        <span style={{ width: BAR + 50 }}>Power</span>
        <span style={{ width: 52, color: "#b6a6ff" }}>Szn</span>
        <span style={{ width: 52, color: HIST }}>Hist</span>
        <span style={{ width: 52, color: "#8fb8ff" }}>Rost</span>
        <span style={{ width: SPARK }}>Trend</span>
      </div>
      <div style={{ display: "flex", flexDirection: "column", padding: "0 32px" }}>
        {pr.rows.flatMap((r, i) => {
          const t = r.team, on = mark === t.id;
          const s = r.current.season;
          const out = [];
          if (i === 0 || pr.rows[i - 1].tier !== r.tier) {
            out.push(
              <div key={`tier-${r.tier}`} style={{ display: "flex", alignItems: "flex-end", height: TIER, paddingBottom: 3, fontSize: 16, fontWeight: 800, letterSpacing: 2, color: SOFT, textTransform: "uppercase", borderBottom: `1px solid ${LINE}` }}>{r.tier}</div>,
            );
          }
          out.push(
            <div key={t.id} style={{ display: "flex", alignItems: "center", height: R, borderBottom: `1px solid ${LINE}`, backgroundColor: on ? "rgba(122,92,255,.2)" : "transparent" }}>
              <div style={{ width: 38, height: 38, borderRadius: 19, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 22, fontWeight: 800,
                backgroundColor: MEDAL[r.rank - 1] || "rgba(255,255,255,.07)", color: r.rank <= 3 ? "#1a1406" : INK }}>{r.rank}</div>
              <div style={{ width: 58, display: "flex", justifyContent: "center" }}><Move r={r} /></div>
              <div style={{ width: 50, display: "flex" }}><Badge t={t} logo={logos.get(t.id)} size={38} /></div>
              <div style={{ width: 280, display: "flex", flexDirection: "column" }}>
                <span style={{ fontSize: 25, fontWeight: 800, lineHeight: 1.05, whiteSpace: "nowrap" }}>{`${t.city} ${t.name}`}</span>
                <span style={{ fontSize: 16, fontWeight: 700, color: SOFT, whiteSpace: "nowrap" }}>{`${s ? rec(s.w, s.l, s.t) : "0-0"}${s && s.pw + s.pl ? ` · ${s.pw}-${s.pl} playoffs` : ""} · ${t.user || "CPU"}`}</span>
              </div>
              <div style={{ width: BAR, height: 18, display: "flex", alignItems: "center", backgroundColor: "#141b31", borderRadius: 6 }}>
                <div style={{ width: Math.max(6, Math.round((r.score / 100) * BAR)), height: 18, borderRadius: 6, backgroundImage: `linear-gradient(90deg, ${t.primary}, ${lineColor(t)})`, border: "1px solid rgba(255,255,255,.22)" }} />
              </div>
              <span style={{ width: 50, fontSize: 28, fontWeight: 800, textAlign: "right", paddingRight: 8, display: "flex", justifyContent: "flex-end" }}>{r.score}</span>
              <span style={{ width: 52, fontSize: 20, fontWeight: 700, display: "flex", justifyContent: "center" }}>{s ? r.current.rank : "–"}</span>
              <span style={{ width: 52, fontSize: 20, fontWeight: 700, display: "flex", justifyContent: "center" }}>{hy.length ? r.history.rank : "–"}</span>
              <span style={{ width: 52, fontSize: 20, fontWeight: 700, display: "flex", justifyContent: "center" }}>{r.roster.rank}</span>
              <Spark r={r} n={n} w={SPARK} h={36} />
            </div>,
          );
          return out;
        })}
      </div>
      <div style={{ display: "flex", marginTop: "auto", padding: "12px 32px 18px", fontSize: 17, fontWeight: 700, color: SOFT }}>
        {`Power 50 = league average · seasons rated on who you beat (CPU games not counted, sims ${pct(SIM_WEIGHT)}) · Szn/Hist/Rost = rank in each part · history: ${hy.length ? `${hy.length === 1 ? hy[0] : `${hy.at(-1)}–${hy[0]}`}, each season an even share` : "no earlier seasons saved yet"} · trend: rank by week`}
      </div>
    </div>
  );
  return new ImageResponse(node, { width: W, height, fonts: await cardFonts(), headers: CACHE });
}

function PartBar({ label, color, weight, rank, z, detail }: { label: string; color: string; weight: number; rank: number; z: number; detail: string }) {
  const w = Math.max(10, Math.min(100, 50 + z * 22));
  return (
    <div style={{ display: "flex", alignItems: "center", height: 44 }}>
      <div style={{ width: 150, display: "flex", flexDirection: "column" }}>
        <span style={{ fontSize: 24, fontWeight: 800, color }}>{label}</span>
        <span style={{ fontSize: 15, fontWeight: 700, color: SOFT }}>{`counts ${pct(weight)}`}</span>
      </div>
      <div style={{ width: 360, height: 14, display: "flex", backgroundColor: "#141b31", borderRadius: 7 }}>
        <div style={{ width: Math.round((w / 100) * 360), height: 14, borderRadius: 7, backgroundColor: color }} />
      </div>
      <span style={{ width: 90, fontSize: 26, fontWeight: 800, display: "flex", justifyContent: "flex-end" }}>{rank ? ord(rank) : "–"}</span>
      <span style={{ flex: 1, fontSize: 18, fontWeight: 700, color: SOFT, display: "flex", justifyContent: "flex-end" }}>{detail}</span>
    </div>
  );
}

function RankChart({ r, n, w, h }: { r: PowerRow; n: number; w: number; h: number }) {
  const pts = r.trend;
  const L = 44, Rt = 16, T = 12, B = 30;
  const cw = w - L - Rt, ch = h - T - B;
  const x = (i: number) => L + (pts.length < 2 ? cw / 2 : (i * cw) / (pts.length - 1));
  const y = (rank: number) => T + ((rank - 1) * ch) / Math.max(1, n - 1);
  const c = lineColor(r.team);
  const ticks = [1, 8, 16, 24, n].filter((v, i, a) => v <= n && a.indexOf(v) === i);
  const every = Math.max(1, Math.ceil(pts.length / 12));
  const d = pts.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.rank).toFixed(1)}`).join(" ");
  const area = `${d} L${x(pts.length - 1).toFixed(1)},${(T + ch).toFixed(1)} L${x(0).toFixed(1)},${(T + ch).toFixed(1)} Z`;
  return (
    <div style={{ display: "flex", position: "relative", width: w, height: h }}>
      <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} style={{ position: "absolute", left: 0, top: 0 }}>
        {ticks.map((v) => <line key={v} x1={L} x2={w - Rt} y1={y(v)} y2={y(v)} stroke={LINE} strokeWidth="1.5" strokeDasharray={v === 1 ? "" : "4 5"} />)}
        {pts.length > 1 && <path d={area} fill={c} fillOpacity="0.12" />}
        {pts.length > 1 && <path d={d} stroke={c} strokeWidth="4" fill="none" strokeLinejoin="round" strokeLinecap="round" />}
        {pts.map((p, i) => <circle key={i} cx={x(i)} cy={y(p.rank)} r={i === pts.length - 1 ? 7 : 4} fill={i === pts.length - 1 ? c : BG} stroke={c} strokeWidth="2.5" />)}
      </svg>
      {ticks.map((v) => (
        <span key={`t${v}`} style={{ position: "absolute", left: 0, top: y(v) - 11, width: L - 10, fontSize: 17, fontWeight: 700, color: SOFT, display: "flex", justifyContent: "flex-end" }}>{ord(v)}</span>
      ))}
      {pts.map((p, i) => (i % every === 0 || i === pts.length - 1) && (
        <span key={`x${i}`} style={{ position: "absolute", left: x(i) - 24, top: T + ch + 6, width: 48, fontSize: 15, fontWeight: 700, color: SOFT, display: "flex", justifyContent: "center" }}>{p.label}</span>
      ))}
    </div>
  );
}

/** One team's breakdown. */
export async function renderPowerTeam(pr: PowerRankings, r: PowerRow, leagueName: string) {
  const t = r.team, s = r.current.season, n = pr.rows.length;
  const [logo] = await Promise.all([logoOf(t)]);
  const seasons = r.history.seasons;
  const byTeam = new Map(pr.rows.map((x) => [x.team.id, x]));
  const opp = (id: number) => { const o = byTeam.get(id); return o ? `${o.team.abbr} (${o.rank})` : "?"; };
  const r3 = (x: number) => x.toFixed(3).replace(/^0/, "");
  const stats: [string, string][] = s ? [
    ["Record", `${rec(s.w, s.l, s.t)}${s.pw + s.pl ? ` (${s.pw}-${s.pl} playoffs)` : ""}`],
    ["Vs users (counted)", rec(s.uw, s.ul, s.ut)],
    ["Results rating", s.gp ? r3(s.rating) : "–"],
    ["Opponents' rating", s.gp ? r3(s.sos) : "–"],
    ["Games vs CPU", s.cpuGames ? `${s.cpuGames} (not counted)` : "None"],
    ["Simmed games", s.sims ? `${s.sims} (count ${pct(SIM_WEIGHT)})` : "None"],
    ["Best wins", r.current.key.best.length ? r.current.key.best.map((x) => opp(x.opp)).join(", ") : "–"],
    ["Worst losses", r.current.key.worst.length ? r.current.key.worst.map((x) => opp(x.opp)).join(", ") : "–"],
    ["Roster OVR", String(r.roster.ovr)],
  ] : [["Games", "None yet"], ["Roster OVR", String(r.roster.ovr)]];
  const histShown = seasons.slice(0, 6);
  const panelH = Math.max(stats.length * 36, histShown.length * 40 + (seasons.length > histShown.length ? 30 : 0), 80) + 60;
  const height = 210 + 3 * 44 + 30 + 300 + 30 + panelH + 60;
  const c = lineColor(t);
  const node = (
    <div style={{ width: W, height, display: "flex", flexDirection: "column", backgroundColor: BG, color: INK, fontFamily: "Barlow Condensed" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 22, padding: "26px 32px", borderBottom: `2px solid ${LINE}`,
        backgroundImage: `linear-gradient(90deg, ${t.primary}88, ${PANEL} 62%)` }}>
        <div style={{ width: 70, height: 70, borderRadius: 35, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 40, fontWeight: 800,
          backgroundColor: MEDAL[r.rank - 1] || "rgba(255,255,255,.12)", color: r.rank <= 3 ? "#1a1406" : INK }}>{r.rank}</div>
        <Badge t={t} logo={logo} size={104} />
        <div style={{ display: "flex", flexDirection: "column", flex: 1 }}>
          <span style={{ fontSize: 22, fontWeight: 700, color: SOFT, textTransform: "uppercase", letterSpacing: 1 }}>{`${leagueName} power rankings · ${pr.year} · ${pr.asOf}`}</span>
          <span style={{ fontSize: 54, fontWeight: 800, lineHeight: 1, textTransform: "uppercase" }}>{`${t.city} ${t.name}`}</span>
          <div style={{ display: "flex", alignItems: "center", gap: 12, fontSize: 21, fontWeight: 700, color: SOFT, marginTop: 4 }}>
            <span style={{ color: INK }}>{r.tier}</span>
            <span>{`· ${s ? rec(s.w, s.l, s.t) : "0-0"} · ${t.user || "CPU"}`}</span>
            {r.prev != null && (r.prev !== r.rank
              ? <span style={{ display: "flex", alignItems: "center", gap: 6 }}>· <Move r={r} size={21} /><span>{`from ${ord(r.prev)}`}</span></span>
              : <span>· same as last week</span>)}
          </div>
          {r.note && <span style={{ fontSize: 20, fontWeight: 700, color: c, marginTop: 2 }}>{r.note}</span>}
        </div>
        <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end" }}>
          <span style={{ fontSize: 86, fontWeight: 800, lineHeight: 0.9 }}>{r.score}</span>
          <span style={{ fontSize: 17, fontWeight: 700, color: SOFT, textTransform: "uppercase", letterSpacing: 1 }}>Power</span>
        </div>
      </div>
      <div style={{ display: "flex", flexDirection: "column", padding: "12px 32px 0" }}>
        <PartBar label="This season" color={CUR} weight={pr.weights.current} rank={s ? r.current.rank : 0} z={r.current.z} detail={s ? `${rec(s.uw, s.ul, s.ut)} vs users · rating ${s.rating.toFixed(3).replace(/^0/, "")}` : "no games yet"} />
        <PartBar label="History" color={HIST} weight={pr.weights.history} rank={pr.historyYears.length ? r.history.rank : 0} z={r.history.z}
          detail={!t.user ? "CPU team: none" : !seasons.length && r.history.owner ? "new user: none yet" : seasons.length ? `${seasons.length} season${seasons.length > 1 ? "s" : ""} · ${r.history.playoffs} playoff trip${r.history.playoffs === 1 ? "" : "s"}${r.history.titles ? ` · ${r.history.titles} title${r.history.titles > 1 ? "s" : ""}` : ""}` : "no earlier seasons"} />
        <PartBar label="Roster" color={ROS} weight={pr.weights.roster} rank={r.roster.rank} z={r.roster.z} detail={`${r.roster.ovr} team overall`} />
      </div>
      <div style={{ display: "flex", flexDirection: "column", padding: "18px 32px 0" }}>
        <span style={{ fontSize: 20, fontWeight: 800, color: SOFT, textTransform: "uppercase", letterSpacing: 1, marginBottom: 6 }}>{`Rank by week, ${pr.year}`}</span>
        <RankChart r={r} n={n} w={W - 64} h={290} />
      </div>
      <div style={{ display: "flex", gap: 24, padding: "22px 32px 0" }}>
        <div style={{ flex: 1, display: "flex", flexDirection: "column", backgroundColor: PANEL, border: `1px solid ${LINE}`, borderRadius: 14, padding: "14px 20px" }}>
          <span style={{ fontSize: 22, fontWeight: 800, marginBottom: 6 }}>{`${pr.year} so far`}</span>
          {stats.map(([k, v]) => (
            <div key={k} style={{ display: "flex", justifyContent: "space-between", height: 36, alignItems: "center", borderBottom: `1px solid ${LINE}` }}>
              <span style={{ fontSize: 20, fontWeight: 700, color: SOFT }}>{k}</span>
              <span style={{ fontSize: 22, fontWeight: 800 }}>{v}</span>
            </div>
          ))}
        </div>
        <div style={{ flex: 1, display: "flex", flexDirection: "column", backgroundColor: PANEL, border: `1px solid ${LINE}`, borderRadius: 14, padding: "14px 20px" }}>
          <span style={{ fontSize: 22, fontWeight: 800, marginBottom: 6 }}>{`History${r.history.titles ? ` · ${r.history.titles} title${r.history.titles > 1 ? "s" : ""}` : ""}`}</span>
          {!seasons.length && t.user && <span style={{ fontSize: 20, fontWeight: 700, color: SOFT }}>{r.history.owner ? "No earlier seasons with this user yet." : "No earlier seasons saved for this league yet."}</span>}
          {r.history.owner && <span style={{ fontSize: 17, fontWeight: 700, color: SOFT, marginTop: 6 }}>{r.history.owner}</span>}
          {histShown.map((h) => (
            <div key={h.year} style={{ display: "flex", alignItems: "center", height: 40, borderBottom: `1px solid ${LINE}` }}>
              <span style={{ width: 62, fontSize: 22, fontWeight: 800, color: h.champ ? MEDAL[0] : INK }}>{h.year}</span>
              <span style={{ width: 64, fontSize: 21, fontWeight: 800 }}>{rec(h.w, h.l, h.t)}</span>
              <span style={{ flex: 1, fontSize: 19, fontWeight: 700, color: h.champ ? MEDAL[0] : SOFT }}>{h.champ ? "Won Super Bowl" : h.finish}</span>
              <span style={{ fontSize: 17, fontWeight: 700, color: SOFT }}>{`${ord(h.rank)} · ${pct(h.weight * (1 - CURRENT_SHARE))}`}</span>
            </div>
          ))}
          {seasons.length > histShown.length && <span style={{ fontSize: 17, fontWeight: 700, color: SOFT, marginTop: 6 }}>{`+${seasons.length - histShown.length} more on the site`}</span>}
        </div>
      </div>
      <div style={{ display: "flex", marginTop: "auto", padding: "12px 32px 18px", fontSize: 17, fontWeight: 700, color: SOFT }}>
        {`Power 50 = league average · simmed games count ${pct(SIM_WEIGHT)} · history: each past season's rank and its share of the seasons`}
      </div>
    </div>
  );
  return new ImageResponse(node, { width: W, height, fonts: await cardFonts(), headers: CACHE });
}
