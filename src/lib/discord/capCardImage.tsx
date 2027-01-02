// /cap player as a picture (Nick, 2027-01-01): his contract by year, cutting or trading him, his place in the
// team's cap and (1-2 years left, or a free agent) his next deal. Narrow and large-lettered: it's read in
// Discord on a phone. Satori (next/og), same look as /amnesty. The numbers are capCardView.ts.
import { ImageResponse } from "next/og";
import type { LeagueData, Player } from "../league/types";
import { DEV_LABEL } from "../league/types";
import { money } from "../league/format";
import { capCardView, ordinal, savedText, splitText, type CapCardView, type CapMove } from "./capCardView";
import { cardFonts } from "./cardImage";
import { Badge, logoOf } from "./matchupImage";

const W = 760, PAD = 28, INNER = W - PAD * 2, GAP = 12;
const BG = "#070a14", PANEL = "#0d1324", LINE = "#222a44", INK = "#eceff8", SOFT = "#8a93b2", GOOD = "#2fd69c", BAD = "#ff4d63";
const HEADER = 152, SECTION = 64, TILE = 112, YEAR = 46, NOTE = 34, MOVE = 178, SUB = 44, ASK = 136, LINE_ONLY = 44, FOOTER = 56;

function Section({ title }: { title: string }) {
  return (
    <div style={{ height: SECTION, display: "flex", alignItems: "flex-end", paddingBottom: 10 }}>
      <span style={{ fontSize: 28, fontWeight: 800, color: SOFT, textTransform: "uppercase", letterSpacing: 1 }}>{title}</span>
    </div>
  );
}

function Tile({ label, value, sub, color }: { label: string; value: string; sub?: string; color?: string }) {
  return (
    <div style={{ flex: 1, height: TILE, display: "flex", flexDirection: "column", justifyContent: "center", padding: "0 14px", backgroundColor: PANEL, border: `1px solid ${LINE}`, borderRadius: 12 }}>
      <span style={{ fontSize: 22, fontWeight: 700, color: SOFT, textTransform: "uppercase" }}>{label}</span>
      <span style={{ fontSize: 40, fontWeight: 800, lineHeight: 1.05, color: color || INK }}>{value}</span>
      {sub && <span style={{ fontSize: 22, fontWeight: 700, color: SOFT }}>{sub}</span>}
    </div>
  );
}

function Move({ m }: { m: CapMove }) {
  return (
    <div style={{ flex: 1, height: MOVE, display: "flex", flexDirection: "column", justifyContent: "center", padding: "0 16px", backgroundColor: PANEL, border: `1px solid ${LINE}`, borderRadius: 12 }}>
      <span style={{ fontSize: 24, fontWeight: 800, color: SOFT, textTransform: "uppercase" }}>{`${m.kind === "cut" ? "Cut" : "Trade"} in ${m.year}`}</span>
      <span style={{ fontSize: 46, fontWeight: 800, lineHeight: 1.05 }}>{`${money(m.now + m.later)} dead`}</span>
      <span style={{ fontSize: 22, fontWeight: 700, color: SOFT }}>{splitText(m)}</span>
      <span style={{ fontSize: 30, fontWeight: 800, color: m.saved < 0 ? BAD : m.saved > 0 ? GOOD : INK }}>{savedText(m)}</span>
    </div>
  );
}

/** view: pass the one the command already built; the route leaves it out. */
export async function renderCapCard(d: LeagueData, p: Player, leagueName: string, view: CapCardView = capCardView(d, p)) {
  const t = view.team;
  const logo = t ? await logoOf(t) : undefined;
  const { contract: c, moves, waiting, context: x, ask } = view;
  const name = `${p.first} ${p.last}`;
  const top = Math.max(1, ...(c?.seasons.map((s) => s.hit + s.dead) ?? []));
  const BAR = 340;

  const none = !t ? "Free agent: no contract, so nothing to cut or trade." : p.ps && !c ? "Practice squad: EA shows no contract money." : "EA shows no current contract.";
  const projected = c?.seasons.some((s) => s.projected);

  const height = HEADER
    + SECTION + (c ? TILE + 10 + c.seasons.length * YEAR + (projected ? NOTE : 0) : LINE_ONLY)
    + (moves.length ? SECTION + MOVE : 0)
    + (waiting.length ? SUB + MOVE : 0)
    + (x ? SECTION + TILE * 2 + GAP + (x.fromContracts ? NOTE : 0) : 0)
    + (ask ? SECTION + ASK : 0)
    + FOOTER;

  const teamTiles = x ? [
    <Tile key="share" label={`${view.year} share of cap`} value={x.share ? `${x.share.pct.toFixed(1)}%` : "—"} sub={x.share ? `${money(c?.capHit ?? p.contract.capHit)} of ${money(x.share.cap)}` : x.room[0].space == null ? "team cap unknown" : "no cap hit"} />,
    <Tile key="rank" label={`${view.year} cap hit at ${p.pos}`} value={x.rank ? ordinal(x.rank.rank) : "—"} sub={x.rank ? `of ${x.rank.of} in the league` : "no cap hit"} />,
    ...x.room.map((r) => <Tile key={r.year} label={`${t!.abbr} room ${r.year}${r.projected ? " proj." : ""}`} value={r.space == null ? "unknown" : money(r.space)} color={r.space != null && r.space < 0 ? BAD : INK} />),
  ] : [];

  const node = (
    <div style={{ width: W, height, display: "flex", flexDirection: "column", backgroundColor: BG, color: INK, fontFamily: "Barlow Condensed" }}>
      <div style={{ height: HEADER, display: "flex", alignItems: "center", gap: 18, padding: `0 ${PAD}px`, borderBottom: `2px solid ${LINE}`, backgroundImage: `linear-gradient(90deg, ${t?.primary || "#3a4466"}66, ${PANEL} 60%)` }}>
        {t && <Badge t={t} logo={logo} size={96} />}
        <div style={{ display: "flex", flexDirection: "column", flex: 1 }}>
          <span style={{ fontSize: name.length > 20 ? 44 : 58, fontWeight: 800, lineHeight: 1, textTransform: "uppercase" }}>{name}</span>
          <span style={{ fontSize: 28, fontWeight: 700, color: INK, marginTop: 6 }}>{`${p.pos} · ${t ? t.name : "Free agent"}`}</span>
          <span style={{ fontSize: 26, fontWeight: 700, color: SOFT }}>{`${p.ovr} OVR · ${DEV_LABEL[p.dev]} · Age ${p.age}`}</span>
        </div>
      </div>

      <div style={{ display: "flex", flexDirection: "column", padding: `0 ${PAD}px`, width: W }}>
        <Section title="Contract by year" />
        {c ? (
          <div style={{ display: "flex", flexDirection: "column", width: INNER }}>
            <div style={{ display: "flex", gap: GAP, marginBottom: 10 }}>
              <Tile label="Length" value={`${c.length} yr${c.length === 1 ? "" : "s"}`} sub={`${c.yearsLeft} left`} />
              <Tile label="Total" value={money(c.total)} />
              <Tile label="Bonus" value={money(c.bonus)} />
            </div>
            {c.seasons.map((s) => (
              <div key={s.year} style={{ height: YEAR, display: "flex", alignItems: "center", borderBottom: `1px solid ${LINE}` }}>
                <span style={{ width: 76, fontSize: 30, fontWeight: 800 }}>{String(s.year)}</span>
                <div style={{ width: BAR, display: "flex", alignItems: "center" }}>
                  {s.hit > 0 && <div style={{ width: Math.max(6, Math.round((s.hit / top) * BAR)), height: 24, borderRadius: 5, backgroundColor: s.projected ? "#5b6488" : "#4fd1c5" }} />}
                  {s.dead > 0 && <div style={{ width: Math.max(6, Math.round((s.dead / top) * BAR)), height: 24, borderRadius: 5, backgroundColor: "#8a2230", marginLeft: s.hit ? 3 : 0 }} />}
                </div>
                <span style={{ width: 176, display: "flex", justifyContent: "flex-end", fontSize: 30, fontWeight: 800 }}>{s.hit ? money(s.hit) : `${money(s.dead)} void`}</span>
                <span style={{ width: INNER - 76 - BAR - 176, display: "flex", justifyContent: "flex-end", fontSize: 22, fontWeight: 700, color: SOFT }}>{s.hit && s.dead ? `+${money(s.dead)}` : s.projected ? "proj." : ""}</span>
              </div>
            ))}
            {projected && <span style={{ height: NOTE, display: "flex", alignItems: "center", fontSize: 22, fontWeight: 700, color: SOFT }}>{`proj. = projected. ${c.note}`}</span>}
          </div>
        ) : (
          <span style={{ height: LINE_ONLY, display: "flex", alignItems: "center", fontSize: 28, fontWeight: 700 }}>{none}</span>
        )}

        {moves.length > 0 && (
          <div style={{ display: "flex", flexDirection: "column", width: INNER }}>
            <Section title="Cut / trade now" />
            <div style={{ display: "flex", gap: GAP }}>{moves.map((m) => <Move key={m.kind} m={m} />)}</div>
          </div>
        )}
        {waiting.length > 0 && (
          <div style={{ display: "flex", flexDirection: "column", width: INNER }}>
            <span style={{ height: SUB, display: "flex", alignItems: "center", fontSize: 24, fontWeight: 700, color: SOFT }}>{`Less dead money if you wait until ${waiting[0].year} (projected)`}</span>
            <div style={{ display: "flex", gap: GAP }}>{waiting.map((m) => <Move key={m.kind} m={m} />)}</div>
          </div>
        )}

        {x && (
          <div style={{ display: "flex", flexDirection: "column", width: INNER }}>
            <Section title="Team cap" />
            <div style={{ display: "flex", gap: GAP, marginBottom: GAP }}>{teamTiles.slice(0, 2)}</div>
            <div style={{ display: "flex", gap: GAP }}>{teamTiles.slice(2)}</div>
            {x.fromContracts && <span style={{ height: NOTE, display: "flex", alignItems: "center", fontSize: 22, fontWeight: 700, color: SOFT }}>From contracts: EA sent no standings for this team.</span>}
          </div>
        )}

        {ask && (
          <div style={{ display: "flex", flexDirection: "column", width: INNER }}>
            <Section title="Next deal estimate" />
            <div style={{ height: ASK, display: "flex", flexDirection: "column", justifyContent: "center", padding: "0 16px", backgroundColor: PANEL, border: `1px solid ${LINE}`, borderRadius: 12 }}>
              <span style={{ fontSize: 42, fontWeight: 800, lineHeight: 1.1 }}>{`${ask.rec.length} yr${ask.rec.length === 1 ? "" : "s"}, ${money(ask.rec.total)}`}</span>
              <span style={{ fontSize: 28, fontWeight: 700 }}>{`${money(ask.rec.apy)} a year · ${money(ask.rec.bonus)} bonus`}</span>
              {ask.madden && <span style={{ fontSize: 22, fontWeight: 700, color: SOFT }}>{`Madden's in-game ask: ${ask.madden.length} yr${ask.madden.length === 1 ? "" : "s"}, ${money(ask.madden.total)}`}</span>}
            </div>
          </div>
        )}
      </div>
      <div style={{ display: "flex", height: FOOTER, marginTop: "auto", alignItems: "center", padding: `0 ${PAD}px`, fontSize: 22, fontWeight: 700, color: SOFT }}>
        {`${leagueName} · ${d.season.year} ${d.season.title}`}
      </div>
    </div>
  );
  return new ImageResponse(node, { width: W, height, fonts: await cardFonts(), headers: { "cache-control": "public, max-age=600, s-maxage=600" } });
}
