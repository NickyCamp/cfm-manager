// /rivalry user vs user as a picture (Nick, 2026-12-07: "can the results also be a chart [of] relevant stats
// for times when 2 specific users are selected?").
//  - Header: both users (gamertag, name, the team each runs now), the played record, sims apart with an asterisk.
//  - Every game as a bar: up = the first user won, down = the second, height = margin; sims hollow with *.
//  - Head-to-head stats in those games (played only): points, yards, passing, rushing, turnovers, takeaways,
//    sacks, 3rd down and red zone %, longest win streak, biggest win.
//  - Record by season, playoffs, current streak, the latest games.
// Satori (next/og), the same dark style as /power.
import { ImageResponse } from "next/og";
import type { LeagueData, Team } from "../league/types";
import { lineColor } from "../league/power";
import { otherOf, recText, resFor, sideOf, simText, type HeadToHead, type RivalGame, type RivalPerson, type SideStats } from "../league/rivalry";
import { cardFonts } from "./cardImage";
import { Badge, logoOf } from "./matchupImage";

const W = 1000;
const BG = "#070a14", PANEL = "#0d1324", LINE = "#222a44", INK = "#eceff8", SOFT = "#8a93b2";
const CACHE = { "cache-control": "public, max-age=600, s-maxage=3600" };
const ROUND: Record<number, string> = { 18: "Wild Card", 19: "Divisional", 20: "Conference", 22: "Super Bowl" };

export const weekText = (w: number) => (w >= 18 ? ROUND[w] ?? "Playoffs" : `Week ${w + 1}`);
const weekShort = (w: number) => (w >= 18 ? ({ 18: "WC", 19: "DIV", 20: "CONF", 22: "SB" } as Record<number, string>)[w] ?? "PO" : `W${w + 1}`);

function lum(hex: string) {
  const n = parseInt((hex || "#888888").replace("#", ""), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
function far(a: string, b: string) {
  const [r1, g1, b1] = lum(a), [r2, g2, b2] = lum(b);
  return Math.abs(r1 - r2) + Math.abs(g1 - g2) + Math.abs(b1 - b2) > 120;
}

function Person({ p, t, logo, color, right }: { p: RivalPerson; t?: Team; logo?: string; color: string; right?: boolean }) {
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 16, flex: 1, flexDirection: right ? "row-reverse" : "row" }}>
      {t ? <Badge t={t} logo={logo} size={92} /> : <div style={{ width: 92, height: 92, borderRadius: 46, display: "flex", backgroundColor: "#141b31" }} />}
      <div style={{ display: "flex", flexDirection: "column", alignItems: right ? "flex-end" : "flex-start", maxWidth: 260 }}>
        <span style={{ fontSize: 40, fontWeight: 800, lineHeight: 1, color }}>{p.tag}</span>
        <span style={{ fontSize: 20, fontWeight: 700, color: SOFT, marginTop: 4 }}>{[p.name, t ? t.abbr : "", p.current ? "" : "former user"].filter(Boolean).join(" · ")}</span>
      </div>
    </div>
  );
}

/** Every game: a bar up when a won, down when b won (height = margin); sims hollow. */
function Margins({ h2h, ca, cb, w, h }: { h2h: HeadToHead; ca: string; cb: string; w: number; h: number }) {
  const games = h2h.games.slice(-40);
  const L = 46, R = 10, T = 14, B = 46;
  const cw = w - L - R, ch = h - T - B, mid = T + ch / 2;
  const max = Math.max(14, ...games.map((g) => Math.abs(sideOf(g, h2h.a.key).pts - otherOf(g, h2h.a.key).pts)));
  const slot = cw / Math.max(games.length, 1);
  const bw = Math.min(34, slot * 0.7);
  const y = (m: number) => (m / max) * (ch / 2 - 4);
  let lastYear = 0;
  return (
    <div style={{ display: "flex", position: "relative", width: w, height: h }}>
      <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} style={{ position: "absolute", left: 0, top: 0 }}>
        <line x1={L} x2={w - R} y1={mid} y2={mid} stroke={LINE} strokeWidth="2" />
        {games.map((g, i) => {
          const x = resFor(g, h2h.a.key);
          const m = sideOf(g, h2h.a.key).pts - otherOf(g, h2h.a.key).pts;
          const c = x === 1 ? ca : x === 0 ? cb : SOFT;
          const hgt = Math.max(6, y(Math.abs(m) || 3));
          const cx = L + slot * i + slot / 2;
          const up = x === 1 || (x === 0.5 && m >= 0);
          return <rect key={g.id} x={cx - bw / 2} y={up ? mid - hgt : mid} width={bw} height={hgt} rx="4"
            fill={g.sim ? "none" : c} stroke={c} strokeWidth={g.sim ? 2.5 : 0} strokeDasharray={g.sim ? "5 4" : ""} />;
        })}
      </svg>
      <span style={{ position: "absolute", left: 0, top: T, width: L - 8, fontSize: 15, fontWeight: 700, color: ca, display: "flex", justifyContent: "flex-end" }}>{`+${max}`}</span>
      <span style={{ position: "absolute", left: 0, top: T + ch - 18, width: L - 8, fontSize: 15, fontWeight: 700, color: cb, display: "flex", justifyContent: "flex-end" }}>{`-${max}`}</span>
      {games.map((g, i) => {
        const cx = L + slot * i + slot / 2;
        const newYear = g.year !== lastYear;
        lastYear = g.year;
        const showWeek = slot >= 34;
        return (
          <div key={`l${g.id}`} style={{ position: "absolute", left: cx - 30, top: T + ch + 4, width: 60, display: "flex", flexDirection: "column", alignItems: "center" }}>
            {(showWeek || newYear) && <span style={{ fontSize: 14, fontWeight: 700, color: g.sim ? SOFT : INK }}>{`${showWeek ? weekShort(g.week) : ""}${g.sim ? "*" : ""}`}</span>}
            {newYear && <span style={{ fontSize: 14, fontWeight: 800, color: SOFT }}>{String(g.year)}</span>}
          </div>
        );
      })}
    </div>
  );
}

function Key({ color, text, hollow }: { color: string; text: string; hollow?: boolean }) {
  return (
    <span style={{ display: "flex", alignItems: "center", gap: 6, color }}>
      <div style={{ width: 14, height: 14, borderRadius: 3, display: "flex", backgroundColor: hollow ? "transparent" : color, border: hollow ? `2px dashed ${color}` : "none" }} />
      {text}
    </span>
  );
}

type StatRow = { label: string; a: number; b: number; fmt: (x: number) => string; lower?: boolean };

function statRows(sa: SideStats, sb: SideStats): StatRow[] {
  const per = (x: number, n: number) => (n ? x / n : 0);
  const one = (x: number) => x.toFixed(1);
  const pc = (x: [number, number]) => (x[1] ? (100 * x[0]) / x[1] : 0);
  const rows: StatRow[] = [{ label: "Points / game", a: per(sa.pts, sa.games), b: per(sb.pts, sb.games), fmt: one }];
  if (sa.tgGames && sb.tgGames) {
    rows.push(
      { label: "Total yards / game", a: per(sa.yds, sa.tgGames), b: per(sb.yds, sb.tgGames), fmt: (x) => x.toFixed(0) },
      { label: "Passing yards / game", a: per(sa.passYds, sa.tgGames), b: per(sb.passYds, sb.tgGames), fmt: (x) => x.toFixed(0) },
      { label: "Rushing yards / game", a: per(sa.rushYds, sa.tgGames), b: per(sb.rushYds, sb.tgGames), fmt: (x) => x.toFixed(0) },
      { label: "Turnovers / game", a: per(sa.turnovers, sa.tgGames), b: per(sb.turnovers, sb.tgGames), fmt: one, lower: true },
      { label: "Takeaways / game", a: per(sa.takeaways, sa.tgGames), b: per(sb.takeaways, sb.tgGames), fmt: one },
      { label: "Sacks / game", a: per(sa.sacks, sa.tgGames), b: per(sb.sacks, sb.tgGames), fmt: one },
    );
    if (sa.third[1] && sb.third[1]) rows.push({ label: "3rd down %", a: pc(sa.third), b: pc(sb.third), fmt: (x) => `${x.toFixed(0)}%` });
    if (sa.redZone[1] && sb.redZone[1]) rows.push({ label: "Red zone %", a: pc(sa.redZone), b: pc(sb.redZone), fmt: (x) => `${x.toFixed(0)}%` });
  }
  rows.push({ label: "Longest win streak", a: sa.streak, b: sb.streak, fmt: (x) => String(x) });
  return rows;
}

function StatBar({ r, ca, cb }: { r: StatRow; ca: string; cb: string }) {
  const HALF = 300;
  const tot = Math.abs(r.a) + Math.abs(r.b);
  const wa = tot ? Math.round((Math.abs(r.a) / tot) * HALF) : 0, wb = tot ? Math.round((Math.abs(r.b) / tot) * HALF) : 0;
  const aBetter = r.a !== r.b && (r.lower ? r.a < r.b : r.a > r.b), bBetter = r.a !== r.b && !aBetter;
  return (
    <div style={{ display: "flex", alignItems: "center", height: 40 }}>
      <span style={{ width: 86, fontSize: 24, fontWeight: 800, color: aBetter ? INK : SOFT, display: "flex" }}>{r.fmt(r.a)}</span>
      <div style={{ width: HALF, height: 14, display: "flex", justifyContent: "flex-end", backgroundColor: "#141b31", borderRadius: "7px 0 0 7px" }}>
        <div style={{ width: wa, height: 14, backgroundColor: ca, opacity: aBetter ? 1 : 0.45, borderRadius: "7px 0 0 7px" }} />
      </div>
      <span style={{ width: 196, fontSize: 18, fontWeight: 700, color: SOFT, display: "flex", justifyContent: "center", textTransform: "uppercase", letterSpacing: 0.5 }}>{r.label}</span>
      <div style={{ width: HALF, height: 14, display: "flex", backgroundColor: "#141b31", borderRadius: "0 7px 7px 0" }}>
        <div style={{ width: wb, height: 14, backgroundColor: cb, opacity: bBetter ? 1 : 0.45, borderRadius: "0 7px 7px 0" }} />
      </div>
      <span style={{ width: 86, fontSize: 24, fontWeight: 800, color: bBetter ? INK : SOFT, display: "flex", justifyContent: "flex-end" }}>{r.fmt(r.b)}</span>
    </div>
  );
}

function gameLine(d: LeagueData, g: RivalGame, a: RivalPerson, b: RivalPerson) {
  const ab = (id: number) => d.teams.find((t) => t.id === id)?.abbr ?? "?";
  const x = resFor(g, a.key);
  const winner = x === 1 ? a.tag : x === 0 ? b.tag : "Tie";
  const how = g.how === "force" ? "forced" : g.how === "disconnect" ? "disconnect" : "simmed";
  return { when: `${g.year} ${weekText(g.week)}`, score: `${ab(g.away.team)} ${g.away.pts} @ ${ab(g.home.team)} ${g.home.pts}`, winner, x, note: g.sim ? `* ${how}` : "" };
}

export async function renderRivalry(d: LeagueData, h2h: HeadToHead, leagueName: string) {
  const { a, b, sa, sb } = h2h;
  const ta = d.teams.find((t) => t.abbr === a.team), tb = d.teams.find((t) => t.abbr === b.team);
  const [la, lb] = await Promise.all([ta ? logoOf(ta) : undefined, tb ? logoOf(tb) : undefined]);
  const ca = ta ? lineColor(ta) : "#7a5cff";
  let cb = tb ? lineColor(tb) : "#ffb547";
  if (!far(ca, cb)) cb = far(ca, "#ffb547") ? "#ffb547" : "#3e8bff";
  const played = h2h.rec.w + h2h.rec.l + h2h.rec.t;
  const sims = h2h.sim.w + h2h.sim.l + h2h.sim.t;
  const rows = played ? statRows(sa, sb) : [];
  const recent = [...h2h.games].reverse().slice(0, 8);
  const years = h2h.bySeason;
  const big = (s: SideStats, key: string) => (s.bigWin ? `${sideOf(s.bigWin, key).pts}-${otherOf(s.bigWin, key).pts} (${s.bigWin.year} ${weekText(s.bigWin.week)})` : "–");
  const leader = h2h.rec.w > h2h.rec.l ? a : h2h.rec.l > h2h.rec.w ? b : null;
  const cur = h2h.current && h2h.current.n >= 2 ? `${h2h.current.who === a.key ? a.tag : b.tag} has won ${h2h.current.n} straight` : "";

  const height = 200 + 70 + 250 + (rows.length ? 60 + rows.length * 40 + 92 : 0) + 30 + Math.max(years.length * 34 + 70, recent.length * 38 + 60) + 10;
  const node = (
    <div style={{ width: W, height, display: "flex", flexDirection: "column", backgroundColor: BG, color: INK, fontFamily: "Barlow Condensed" }}>
      <div style={{ display: "flex", flexDirection: "column", padding: "22px 32px 18px", borderBottom: `2px solid ${LINE}`,
        backgroundImage: `linear-gradient(90deg, ${(ta?.primary ?? "#333")}77, ${PANEL} 40%, ${PANEL} 60%, ${(tb?.primary ?? "#333")}77)` }}>
        <span style={{ fontSize: 20, fontWeight: 700, color: SOFT, textTransform: "uppercase", letterSpacing: 1, display: "flex", justifyContent: "center" }}>
          {`${leagueName} rivalry · ${years.length ? (years.length === 1 ? years[0].year : `${years[0].year}–${years.at(-1)!.year}`) : "this cycle"}`}
        </span>
        <div style={{ display: "flex", alignItems: "center", marginTop: 10 }}>
          <Person p={a} t={ta} logo={la} color={ca} />
          <div style={{ display: "flex", flexDirection: "column", alignItems: "center", width: 230 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 14, fontSize: 84, fontWeight: 800, lineHeight: 1 }}>
              <span style={{ color: h2h.rec.w >= h2h.rec.l ? INK : SOFT }}>{String(h2h.rec.w)}</span>
              <span style={{ color: SOFT, fontSize: 60 }}>–</span>
              <span style={{ color: h2h.rec.l >= h2h.rec.w ? INK : SOFT }}>{String(h2h.rec.l)}</span>
            </div>
            <span style={{ fontSize: 18, fontWeight: 700, color: SOFT }}>{`${h2h.rec.t ? `${h2h.rec.t} tie${h2h.rec.t > 1 ? "s" : ""} · ` : ""}${played} played`}</span>
          </div>
          <Person p={b} t={tb} logo={lb} color={cb} right />
        </div>
        <div style={{ display: "flex", justifyContent: "center", gap: 18, marginTop: 10, fontSize: 20, fontWeight: 700, color: SOFT }}>
          <span style={{ color: leader ? (leader === a ? ca : cb) : INK }}>{leader ? `${leader.tag} leads` : played ? "Dead even" : "No played games yet"}</span>
          {sims > 0 && <span>{`* ${a.tag}: ${simText(h2h.sim)} (not counted)`}</span>}
        </div>
      </div>

      <div style={{ display: "flex", flexDirection: "column", padding: "16px 32px 0" }}>
        <span style={{ fontSize: 20, fontWeight: 800, color: SOFT, textTransform: "uppercase", letterSpacing: 1 }}>{`Every game · margin${h2h.games.length > 40 ? " (last 40)" : ""}`}</span>
        <div style={{ display: "flex", gap: 18, fontSize: 16, fontWeight: 700, color: SOFT, marginBottom: 4 }}>
          <Key color={ca} text={`Up: ${a.tag} won`} /><Key color={cb} text={`Down: ${b.tag} won`} /><Key color={SOFT} text="Dashed * = simmed, not counted" hollow />
        </div>
        <Margins h2h={h2h} ca={ca} cb={cb} w={W - 64} h={250} />
      </div>

      {rows.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", padding: "18px 32px 0" }}>
          <span style={{ fontSize: 20, fontWeight: 800, color: SOFT, textTransform: "uppercase", letterSpacing: 1, marginBottom: 6 }}>{`Head to head · ${played} played game${played === 1 ? "" : "s"}`}</span>
          {rows.map((r) => <StatBar key={r.label} r={r} ca={ca} cb={cb} />)}
          <div style={{ display: "flex", justifyContent: "space-between", marginTop: 10, fontSize: 19, fontWeight: 700 }}>
            <span style={{ display: "flex", flexDirection: "column" }}><span style={{ color: SOFT, fontSize: 16 }}>BIGGEST WIN</span><span style={{ color: ca }}>{big(sa, a.key)}</span></span>
            <span style={{ display: "flex", flexDirection: "column", alignItems: "flex-end" }}><span style={{ color: SOFT, fontSize: 16 }}>BIGGEST WIN</span><span style={{ color: cb }}>{big(sb, b.key)}</span></span>
          </div>
        </div>
      )}

      <div style={{ display: "flex", gap: 24, padding: "22px 32px 0" }}>
        <div style={{ width: 330, display: "flex", flexDirection: "column", backgroundColor: PANEL, border: `1px solid ${LINE}`, borderRadius: 14, padding: "14px 20px" }}>
          <span style={{ fontSize: 22, fontWeight: 800, marginBottom: 6 }}>{`By season (${a.tag})`}</span>
          {years.map((s) => (
            <div key={s.year} style={{ display: "flex", alignItems: "center", height: 34, borderBottom: `1px solid ${LINE}` }}>
              <span style={{ width: 70, fontSize: 21, fontWeight: 800 }}>{String(s.year)}</span>
              <span style={{ width: 70, fontSize: 21, fontWeight: 800 }}>{recText(s.rec)}</span>
              <span style={{ flex: 1, fontSize: 16, fontWeight: 700, color: SOFT }}>{simText(s.sim) ? `*${simText(s.sim)}` : ""}</span>
            </div>
          ))}
          <span style={{ fontSize: 18, fontWeight: 700, color: SOFT, marginTop: 8 }}>{`Playoffs: ${h2h.playoff.w + h2h.playoff.l + h2h.playoff.t ? recText(h2h.playoff) : "never met"}`}</span>
          {cur && <span style={{ fontSize: 18, fontWeight: 700, color: h2h.current?.who === a.key ? ca : cb }}>{cur}</span>}
        </div>
        <div style={{ flex: 1, display: "flex", flexDirection: "column", backgroundColor: PANEL, border: `1px solid ${LINE}`, borderRadius: 14, padding: "14px 20px" }}>
          <span style={{ fontSize: 22, fontWeight: 800, marginBottom: 6 }}>Latest games</span>
          {recent.map((g) => {
            const x = gameLine(d, g, a, b);
            return (
              <div key={g.id} style={{ display: "flex", alignItems: "center", height: 38, borderBottom: `1px solid ${LINE}` }}>
                <span style={{ width: 150, fontSize: 18, fontWeight: 700, color: SOFT }}>{x.when}</span>
                <span style={{ flex: 1, fontSize: 20, fontWeight: 800, color: g.sim ? SOFT : INK }}>{x.score}</span>
                <span style={{ fontSize: 18, fontWeight: 800, color: g.sim ? SOFT : x.x === 1 ? ca : x.x === 0 ? cb : INK }}>{`${x.winner}${x.note ? ` ${x.note}` : ""}`}</span>
              </div>
            );
          })}
        </div>
      </div>
      <div style={{ display: "flex", marginTop: "auto", padding: "12px 32px 18px", fontSize: 16, fontWeight: 700, color: SOFT }}>
        {`Users, not teams: each game counts for whoever ran each side then · this league only · * sims (EA sims, /set forces, disconnects) aren't in the record`}
      </div>
    </div>
  );
  return new ImageResponse(node, { width: W, height, fonts: await cardFonts(), headers: CACHE });
}
