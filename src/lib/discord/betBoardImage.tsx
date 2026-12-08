// /leaderboard as a picture (Nick, 2026-12-08): the betting leaderboard (week / season / all years) and the
// loser board (members furthest down, then the biggest single losing bets). Satori (next/og), same dark style
// as /power and /stats.
import { ImageResponse } from "next/og";
import type { Team } from "../league/types";
import { fmtAmt, losers, unitName, type BetBoard, type BoardRow } from "../league/betBoard";
import { cardFonts } from "./cardImage";
import { Badge, logoOf } from "./matchupImage";

const W = 1000;
const BG = "#070a14", PANEL = "#0d1324", LINE = "#222a44", INK = "#eceff8", SOFT = "#8a93b2";
const UP = "#2fd69c", DOWN = "#ff4d63", GOLD = "#ffd54a";
const MEDAL = ["#ffd54a", "#d7deea", "#d08a4a"];
const SORT_LABEL = { week: "Week", season: "Season", all: "All-time" } as const;

function Who({ r, team, logo }: { r: { name: string; team: string }; team?: Team; logo?: string }) {
  return team
    ? <Badge t={team} logo={logo} size={36} />
    : <div style={{ width: 36, height: 36, borderRadius: 18, display: "flex", alignItems: "center", justifyContent: "center", backgroundColor: "#1b2340", color: SOFT, fontSize: 16, fontWeight: 800 }}>{(r.name[0] || "?").toUpperCase()}</div>;
}

/** Bar from a zero line: wins grow right in green, losses grow left in red. */
function NetBar({ net, max, width }: { net: number; max: number; width: number }) {
  const half = Math.round(width / 2);
  const len = max > 0 ? Math.max(net ? 4 : 0, Math.round((Math.abs(net) / max) * (half - 4))) : 0;
  const pos = net >= 0;
  return (
    <div style={{ width, height: 22, display: "flex", alignItems: "center", position: "relative" }}>
      <div style={{ position: "absolute", left: half - 1, top: 0, width: 2, height: 22, backgroundColor: LINE }} />
      <div style={{ position: "absolute", left: pos ? half + 1 : half - 1 - len, top: 3, width: len, height: 16, borderRadius: 5,
        backgroundImage: pos ? `linear-gradient(90deg, ${UP}88, ${UP})` : `linear-gradient(90deg, ${DOWN}, ${DOWN}88)` }} />
    </div>
  );
}

export async function renderBetBoard(b: BetBoard, leagueName: string, teams: Team[], loser = false) {
  const byAbbr = new Map(teams.map((t) => [t.abbr, t]));
  const rows: BoardRow[] = loser ? losers(b).slice(0, 10) : b.rows.slice(0, 20);
  const worst = loser ? b.worst.slice(0, 8) : [];
  const usedTeams = [...new Set([...rows.map((r) => r.team), ...worst.map((w) => w.team)])].map((a) => byAbbr.get(a)).filter(Boolean) as Team[];
  const logos = new Map(await Promise.all(usedTeams.map(async (t) => [t.abbr, await logoOf(t)] as const)));
  const prize = b.currency === "chips" && b.rows.some((r) => r.prize > 0);
  const unit = unitName(b.currency);
  // bars scale to the biggest swing, but never less than a real bet's worth, so a 1-chip loss doesn't draw a full bar
  const max = Math.max(b.currency === "usd" ? 25 : 2_500, ...rows.map((r) => Math.abs(r.net)));
  const R = 48, WR = 62;
  const height = 168 + Math.max(1, rows.length) * R + (loser ? 70 + Math.max(1, worst.length) * WR : 0) + 60;
  const BAR = 260;
  const accent = loser ? DOWN : UP;

  const node = (
    <div style={{ width: W, height, display: "flex", flexDirection: "column", backgroundColor: BG, color: INK, fontFamily: "Barlow Condensed" }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "24px 32px", borderBottom: `2px solid ${LINE}`,
        backgroundImage: `linear-gradient(90deg, ${accent}40, ${PANEL} 60%)` }}>
        <div style={{ display: "flex", flexDirection: "column" }}>
          <span style={{ fontSize: 22, fontWeight: 700, color: SOFT, textTransform: "uppercase", letterSpacing: 1 }}>{`${leagueName} · Markets · ${b.title}`}</span>
          <span style={{ fontSize: 56, fontWeight: 800, lineHeight: 1, textTransform: "uppercase" }}>{loser ? "Loser Board" : `${SORT_LABEL[b.sort]} Winnings`}</span>
        </div>
        <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", fontSize: 20, fontWeight: 700, color: SOFT }}>
          <span>{`${b.totals.bets.toLocaleString("en-US")} settled bets`}</span>
          <span>{`${fmtAmt(b.totals.staked, b.currency, false)}${unit ? ` ${unit}` : ""} wagered · ${b.totals.members} members`}</span>
        </div>
      </div>

      <div style={{ display: "flex", alignItems: "center", padding: "10px 32px 4px", fontSize: 15, fontWeight: 700, color: SOFT, textTransform: "uppercase", letterSpacing: 1 }}>
        <span style={{ width: 96 }} />
        <span style={{ width: 300 }}>{loser ? "Furthest down" : "Member"}</span>
        <span style={{ width: BAR }}>{`Net${unit ? ` (${unit})` : ""}`}</span>
        <span style={{ width: 150, display: "flex", justifyContent: "flex-end" }}>Total</span>
        {prize && <span style={{ width: 120, display: "flex", justifyContent: "flex-end", color: GOLD }}>Prize (Tickets)</span>}
      </div>
      <div style={{ display: "flex", flexDirection: "column", padding: "0 32px" }}>
        {rows.length ? rows.map((r, i) => (
          <div key={r.user} style={{ display: "flex", alignItems: "center", height: R, borderBottom: `1px solid ${LINE}` }}>
            <div style={{ width: 38, height: 38, borderRadius: 19, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 21, fontWeight: 800,
              backgroundColor: loser ? (i === 0 ? DOWN : "rgba(255,255,255,.07)") : MEDAL[i] || "rgba(255,255,255,.07)", color: !loser && i < 3 ? "#1a1406" : INK }}>{i + 1}</div>
            <div style={{ width: 58, display: "flex", justifyContent: "center" }}><Who r={r} team={byAbbr.get(r.team)} logo={logos.get(r.team)} /></div>
            <div style={{ width: 300, display: "flex", flexDirection: "column" }}>
              <span style={{ fontSize: 25, fontWeight: 800, lineHeight: 1.05, whiteSpace: "nowrap" }}>{r.name.slice(0, 22)}</span>
              <span style={{ fontSize: 16, fontWeight: 700, color: SOFT, whiteSpace: "nowrap" }}>{`${r.team ? `${r.team} · ` : ""}${r.won}-${r.lost}${r.push ? `-${r.push}` : ""} · ${r.bets} bet${r.bets === 1 ? "" : "s"}${r.staked ? ` · ${Math.round((r.net / r.staked) * 100)}% ROI` : ""}`}</span>
            </div>
            <NetBar net={r.net} max={max} width={BAR} />
            <span style={{ width: 150, display: "flex", justifyContent: "flex-end", fontSize: 28, fontWeight: 800, color: r.net > 0 ? UP : r.net < 0 ? DOWN : SOFT }}>{fmtAmt(r.net, b.currency)}</span>
            {prize && <span style={{ width: 120, display: "flex", justifyContent: "flex-end", fontSize: 21, fontWeight: 800, color: r.prize ? GOLD : SOFT }}>{r.prize ? Math.round(r.prize).toLocaleString("en-US") : "–"}</span>}
          </div>
        )) : (
          <div style={{ display: "flex", height: R, alignItems: "center", fontSize: 22, color: SOFT }}>{loser ? "Nobody is down in this range." : "No settled bets in this range yet."}</div>
        )}
      </div>

      {loser && (
        <div style={{ display: "flex", flexDirection: "column", padding: "0 32px" }}>
          <div style={{ display: "flex", alignItems: "flex-end", height: 60, paddingBottom: 6, fontSize: 20, fontWeight: 800, letterSpacing: 2, color: DOWN, textTransform: "uppercase", borderBottom: `1px solid ${LINE}` }}>Worst single bets</div>
          {worst.length ? worst.map((w, i) => (
            <div key={`${w.user}-${w.market}-${w.outcome}-${w.side}-${i}`} style={{ display: "flex", alignItems: "center", height: WR, borderBottom: `1px solid ${LINE}` }}>
              <span style={{ width: 40, fontSize: 22, fontWeight: 800, color: SOFT }}>{String(i + 1)}</span>
              <div style={{ width: 50, display: "flex" }}><Who r={w} team={byAbbr.get(w.team)} logo={logos.get(w.team)} /></div>
              <div style={{ width: 640, display: "flex", flexDirection: "column" }}>
                <span style={{ fontSize: 22, fontWeight: 800, lineHeight: 1.1, whiteSpace: "nowrap" }}>{`${w.name.slice(0, 18)}: ${w.pick}`.slice(0, 70)}</span>
                <span style={{ fontSize: 16, fontWeight: 700, color: SOFT, whiteSpace: "nowrap" }}>{`${w.where ? `${w.where.slice(0, 48)} · ` : ""}${fmtAmt(w.staked, b.currency, false)} at ${w.price}%${w.settled ? "" : " · cashed out"}`}</span>
              </div>
              <span style={{ flex: 1, display: "flex", justifyContent: "flex-end", fontSize: 28, fontWeight: 800, color: DOWN }}>{fmtAmt(w.net, b.currency)}</span>
            </div>
          )) : <div style={{ display: "flex", height: WR, alignItems: "center", fontSize: 22, color: SOFT }}>No losing bets in this range.</div>}
        </div>
      )}

      <div style={{ display: "flex", marginTop: "auto", padding: "12px 32px 18px", fontSize: 17, fontWeight: 700, color: SOFT }}>
        {`Net = what came back − what was bet, on settled, cancelled and voided bets (open bets count once they settle)${prize ? " · Prize = Tickets won from weekly profit" : ""}`}
      </div>
    </div>
  );
  return new ImageResponse(node, { width: W, height, fonts: await cardFonts() });
}
