// /players as a picture (Nick, 2026-11-30: the text list was "a little messy with just words").
// Team + no group: the roster rank and every group's rank on top, then a depth chart in two columns
// (offense left, defense and specialists right), practice squad at the bottom.
// Team + group: the group's players on the left, all 32 teams ranked in that group on the right.
// No team: the league's top (or bottom) 25. Satori (next/og): flexbox and inline styles only.
// Also /expiring with no team (renderExpiring): the same rows, with each player's projected ask.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { ImageResponse } from "next/og";
import type { Player, Team } from "../league/types";
import { DEV_LABEL } from "../league/types";
import { heightText, money } from "../league/format";
import { cardFonts } from "./cardImage";
import { Badge, logoOf } from "./matchupImage";
import { BACKUP_WEIGHT, sortMissingWord, sortOrderWords, sortValue } from "./posGroups";
import type { PlayersView } from "./playersView";
import type { ExpiringView } from "./expiringView";

const W = 1000, PAD = 32, ROW = 34, SEC = 40, ASK = 108;
const BG = "#070a14", PANEL = "#0d1324", LINE = "#222a44", INK = "#eceff8", SOFT = "#8a93b2", GOLD = "#ffd54a";

// Dev trait art (public/dev, the same icons as the bot's emojis), loaded once.
let devArt: Promise<(string | undefined)[]> | null = null;
function devIcons() {
  devArt ??= Promise.all(["normal", "star", "superstar", "xfactor"].map((n) =>
    readFile(path.join(process.cwd(), "public/dev", `${n}.png`)).then((b) => `data:image/png;base64,${b.toString("base64")}`).catch(() => undefined)));
  return devArt;
}

/** Rank tiers: top 8 green, 9–16 teal, 17–24 amber, bottom 8 red. */
function tier(rank: number, of: number) {
  const q = (rank - 1) / Math.max(of, 1);
  return q < 0.25 ? "#2fbf71" : q < 0.5 ? "#3aa6b9" : q < 0.75 ? "#e0a030" : "#e0504a";
}
/** OVR chip color. */
function ovrColor(o: number) {
  return o >= 90 ? GOLD : o >= 80 ? "#2fbf71" : o >= 70 ? "#3e8bff" : o >= 60 ? "#8a93b2" : "#5a6280";
}

const shortName = (p: Player, max: number) => {
  const full = `${p.first} ${p.last}`;
  return full.length <= max ? full : `${p.first[0]}. ${p.last}`;
};

type RowOpts = { width: number; num?: number; teamAbbr?: string; logo?: { t: Team; src?: string }; rating?: { short: string; key: string }; dev: (string | undefined)[]; nameMax: number; compact?: boolean;
  /** Projected ask per year (null: can't be priced). Given, it takes the years-left column's place. */
  ask?: number | null };

function PlayerRow({ p, o }: { p: Player; o: RowOpts }) {
  const yl = p.contract.yearsLeft;
  const rv = o.rating ? sortValue(p, o.rating.key) : null;
  const flag = p.ir ? "IR" : p.injury > 0 ? `${p.injury}W` : "";
  return (
    <div style={{ display: "flex", alignItems: "center", width: o.width, height: ROW, borderBottom: `1px solid ${LINE}`, fontSize: 21, fontWeight: 700 }}>
      {o.num != null && <span style={{ width: 34, color: SOFT, fontSize: 19 }}>{o.num}</span>}
      {o.logo && <div style={{ width: 34, display: "flex" }}><Badge t={o.logo.t} logo={o.logo.src} size={26} /></div>}
      <span style={{ width: 50, color: SOFT, fontSize: 18 }}>{p.pos}</span>
      <div style={{ flex: 1, display: "flex", alignItems: "center", gap: 6, overflow: "hidden" }}>
        <span style={{ whiteSpace: "nowrap", overflow: "hidden" }}>{shortName(p, o.nameMax)}</span>
        {flag && <span style={{ fontSize: 14, fontWeight: 800, padding: "1px 5px", borderRadius: 4, backgroundColor: p.ir ? "#e0504a" : "#e0a030", color: "#140a06" }}>{flag}</span>}
      </div>
      {o.teamAbbr && <span style={{ width: 52, color: SOFT, fontSize: 18 }}>{`${o.teamAbbr}${p.ps ? "·PS" : ""}`}</span>}
      {o.rating && (
        <span style={{ width: 70, display: "flex", justifyContent: "flex-end", alignItems: "baseline", gap: 4 }}>
          <span style={{ fontSize: 14, color: SOFT }}>{o.rating.short}</span>
          <span style={{ fontSize: 23, fontWeight: 800, color: INK }}>{rv == null ? "–" : o.rating.key === "height" ? heightText(rv) : rv}</span>
        </span>
      )}
      <div style={{ width: 52, display: "flex", justifyContent: "center" }}>
        <span style={{ width: 40, height: 26, borderRadius: 6, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 20, fontWeight: 800,
          backgroundColor: ovrColor(p.ovr), color: p.ovr >= 60 ? "#0b0f1c" : INK }}>{p.ovr}</span>
      </div>
      <div style={{ width: 28, display: "flex", justifyContent: "center" }}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        {p.dev > 0 && o.dev[p.dev] ? <img src={o.dev[p.dev]} width={22} height={22} alt="" style={{ width: 22, height: 22 }} />
          : p.dev > 0 ? <span style={{ fontSize: 13, color: SOFT }}>{DEV_LABEL[p.dev].slice(0, 2)}</span> : null}
      </div>
      <span style={{ width: 34, textAlign: "right", color: SOFT, fontSize: 18 }}>{p.age}</span>
      {!o.compact && <span style={{ width: 74, textAlign: "right", fontSize: 18 }}>{money(p.contract.capHit)}</span>}
      {!o.compact && o.ask === undefined && <span style={{ width: 34, textAlign: "right", color: SOFT, fontSize: 18 }}>{`${yl}y`}</span>}
      {o.ask !== undefined && <span style={{ width: ASK, justifyContent: "flex-end", display: "flex", color: o.ask == null ? SOFT : GOLD, fontSize: o.ask == null ? 18 : 21 }}>{o.ask == null ? "No ask" : `${money(o.ask)}/yr`}</span>}
    </div>
  );
}

function HeadRow({ width, num, logo, team, rating, compact, ask }: { width: number; num?: boolean; logo?: boolean; team?: boolean; rating?: boolean; compact?: boolean; ask?: boolean }) {
  const c = { fontSize: 14, color: SOFT, letterSpacing: 1 } as const;
  return (
    <div style={{ display: "flex", alignItems: "center", width, height: 22, fontWeight: 700, textTransform: "uppercase" }}>
      {num && <span style={{ ...c, width: 34 }}>#</span>}
      {logo && <span style={{ width: 34 }} />}
      <span style={{ ...c, width: 50 }}>Pos</span>
      <span style={{ ...c, flex: 1 }}>Player</span>
      {team && <span style={{ ...c, width: 52 }}>Team</span>}
      {rating && <span style={{ ...c, width: 70, textAlign: "right" }}>Sort</span>}
      <span style={{ ...c, width: 52, textAlign: "center" }}>OVR</span>
      <span style={{ ...c, width: 28, textAlign: "center" }}>Dev</span>
      <span style={{ ...c, width: 34, textAlign: "right" }}>Age</span>
      {!compact && <span style={{ ...c, width: 74, textAlign: "right" }}>Cap hit</span>}
      {!compact && !ask && <span style={{ ...c, width: 34, textAlign: "right" }}>Yrs</span>}
      {ask && <span style={{ ...c, width: ASK, display: "flex", justifyContent: "flex-end" }}>Ask</span>}
    </div>
  );
}

function SectionHead({ title, rank, of, width }: { title: string; rank?: number; of: number; width: number }) {
  return (
    <div style={{ display: "flex", alignItems: "flex-end", width, height: SEC, paddingBottom: 4, borderBottom: `2px solid ${LINE}` }}>
      <span style={{ fontSize: 22, fontWeight: 800, textTransform: "uppercase", letterSpacing: 1 }}>{title}</span>
      {rank != null && <span style={{ marginLeft: "auto", fontSize: 18, fontWeight: 800, padding: "1px 8px", borderRadius: 5, backgroundColor: tier(rank, of), color: "#0b0f1c" }}>{`#${rank} of ${of}`}</span>}
    </div>
  );
}

export async function renderPlayers(v: PlayersView, leagueName: string) {
  const dev = await devIcons();
  const t = v.team;
  const of = v.d.teams.length;
  // OVR and age already have their own columns, so no extra sort column for them.
  const rating = v.sort && v.sort.key !== "ovr" && v.sort.key !== "age" ? { short: v.sort.short, key: v.sort.key } : undefined;
  const meta = v.league
    ? `${v.league.total} rostered players match · ${sortOrderWords(v.sort)}${v.league.unrated ? ` · ${v.league.unrated} without ${sortMissingWord(v.sort?.key)} left out` : ""}`
    : `${v.active} on the active roster${v.dev != null ? ` (${DEV_LABEL[v.dev]} only)` : ""} · avg ${v.avgOvr} OVR · ${money(v.capHits)} in cap hits`;

  // ---------- header ----------
  const teamLogo = t ? await logoOf(t) : undefined;
  const HEAD = 128;
  const header = (
    <div style={{ display: "flex", alignItems: "center", gap: 18, height: HEAD, padding: `0 ${PAD}px`, borderBottom: `2px solid ${LINE}`,
      backgroundImage: t ? `linear-gradient(90deg, ${t.primary}77, ${PANEL} 60%)` : `linear-gradient(90deg, #6d4dff33, ${PANEL} 55%)` }}>
      {t && <Badge t={t} logo={teamLogo} size={84} />}
      <div style={{ display: "flex", flexDirection: "column" }}>
        <span style={{ fontSize: 22, fontWeight: 700, color: SOFT, textTransform: "uppercase", letterSpacing: 1 }}>{t ? `${t.city} ${t.name}${t.user ? ` · ${t.user}` : ""}` : leagueName}</span>
        <span style={{ fontSize: 48, fontWeight: 800, lineHeight: 1, textTransform: "uppercase" }}>{t ? v.title : v.title.replace(/^League /, "")}</span>
        <span style={{ fontSize: 19, fontWeight: 700, color: SOFT, marginTop: 4 }}>{meta}</span>
      </div>
    </div>
  );

  let body: React.ReactElement;
  let bodyH: number;

  if (!t) {
    // ---------- league-wide list ----------
    const rows = v.sections[0].players;
    const teams = new Map(v.d.teams.map((x) => [x.id, x]));
    const used = [...new Set(rows.map((p) => p.team))].map((id) => teams.get(id)).filter((x): x is Team => Boolean(x));
    const logos = new Map(await Promise.all(used.map(async (x) => [x.id, await logoOf(x)] as const)));
    const width = W - PAD * 2;
    body = (
      <div style={{ display: "flex", flexDirection: "column", padding: `10px ${PAD}px 0` }}>
        <HeadRow width={width} num logo team rating={Boolean(rating)} />
        {rows.length === 0 && <span style={{ fontSize: 24, color: SOFT, padding: "20px 0" }}>Nobody matches.</span>}
        {rows.map((p, k) => {
          const pt = teams.get(p.team);
          return <PlayerRow key={p.id} p={p} o={{ width, num: k + 1, teamAbbr: pt?.abbr || "FA", logo: pt ? { t: pt, src: logos.get(pt.id) } : undefined, rating, dev, nameMax: 26 }} />;
        })}
      </div>
    );
    bodyH = 10 + 22 + Math.max(rows.length, 2) * ROW;
  } else if (v.board) {
    // ---------- one group + the league board ----------
    const BOARD_W = 300, GAP = 26, LIST_W = W - PAD * 2 - BOARD_W - GAP, BR = 26;
    const rows = v.sections[0].players;
    const me = v.board.find((r) => r.t.id === t.id)!;
    const hi = v.board[0].score, lo = v.board[v.board.length - 1].score;
    const span = Math.max(hi - lo, 1);
    const listH = SEC + 6 + 22 + Math.max(rows.length, 1) * ROW + (v.ps.length ? SEC + 22 + v.ps.length * ROW : 0);
    const boardH = 96 + v.board.length * BR + 44;
    body = (
      <div style={{ display: "flex", padding: `12px ${PAD}px 0`, gap: GAP }}>
        <div style={{ display: "flex", flexDirection: "column", width: LIST_W }}>
          <SectionHead title={v.numbered ? `${v.group!.label} by ${v.sort!.short}` : "Depth chart"} of={of} width={LIST_W} />
          <div style={{ height: 6 }} />
          <HeadRow width={LIST_W} num={v.numbered} rating={Boolean(rating)} />
          {rows.length === 0 && <span style={{ fontSize: 22, color: SOFT, padding: "12px 0" }}>{`No${v.dev != null ? ` ${DEV_LABEL[v.dev]}` : ""} ${v.group!.name} on the active roster.`}</span>}
          {rows.map((p, k) => <PlayerRow key={p.id} p={p} o={{ width: LIST_W, num: v.numbered ? k + 1 : undefined, rating, dev, nameMax: 20 }} />)}
          {v.ps.length > 0 && <SectionHead title="Practice squad" of={of} width={LIST_W} />}
          {v.ps.length > 0 && <HeadRow width={LIST_W} rating={Boolean(rating)} />}
          {v.ps.map((p) => <PlayerRow key={p.id} p={p} o={{ width: LIST_W, rating, dev, nameMax: 20 }} />)}
        </div>
        <div style={{ display: "flex", flexDirection: "column", width: BOARD_W, padding: "10px 12px", borderRadius: 10, backgroundColor: PANEL, border: `1px solid ${LINE}` }}>
          <span style={{ fontSize: 16, fontWeight: 700, color: SOFT, textTransform: "uppercase", letterSpacing: 1 }}>{`League rank · ${v.group!.name}`}</span>
          <div style={{ display: "flex", alignItems: "baseline", gap: 8, height: 54 }}>
            <span style={{ fontSize: 50, fontWeight: 800, lineHeight: 1, color: tier(me.rank, of) }}>{`#${me.rank}`}</span>
            <span style={{ fontSize: 20, fontWeight: 700, color: SOFT }}>{`of ${of} · score ${me.score.toFixed(1)}`}</span>
          </div>
          {v.board.map((r) => {
            const mine = r.t.id === t.id;
            const len = Math.max(6, Math.round(((r.score - lo) / span) * 120) + 6);
            return (
              <div key={r.t.id} style={{ display: "flex", alignItems: "center", height: BR, fontSize: 17, fontWeight: 700, borderRadius: 4,
                backgroundColor: mine ? "rgba(255,213,74,.16)" : "transparent", color: mine ? GOLD : INK }}>
                <span style={{ width: 30, textAlign: "right", color: mine ? GOLD : SOFT, paddingRight: 6 }}>{r.rank}</span>
                <span style={{ width: 46 }}>{r.t.abbr}</span>
                <div style={{ width: 132, display: "flex" }}>
                  <div style={{ width: len, height: 12, borderRadius: 3, backgroundImage: mine ? `linear-gradient(90deg, ${GOLD}, ${GOLD})` : `linear-gradient(90deg, ${r.t.primary}, ${r.t.secondary})`, border: "1px solid rgba(255,255,255,.18)" }} />
                </div>
                <span style={{ marginLeft: "auto", paddingRight: 4 }}>{r.score.toFixed(1)}</span>
              </div>
            );
          })}
          <span style={{ fontSize: 14, fontWeight: 700, color: SOFT, marginTop: 8, lineHeight: 1.2 }}>
            {`Score: ${v.boardNote} (backups count ${BACKUP_WEIGHT === 0.25 ? "¼" : BACKUP_WEIGHT}). Active roster; an empty spot counts as 40.`}
          </span>
        </div>
      </div>
    );
    bodyH = 12 + Math.max(listH, boardH);
  } else {
    // ---------- whole roster: rank strip + depth chart ----------
    const r = v.roster!;
    const COL = (W - PAD * 2 - 24) / 2;
    const STRIP = 118;
    const strip = (
      <div style={{ display: "flex", alignItems: "stretch", gap: 10, height: STRIP, padding: `14px ${PAD}px 10px` }}>
        <div style={{ display: "flex", flexDirection: "column", justifyContent: "center", width: 190, padding: "0 14px", borderRadius: 10, backgroundColor: PANEL, border: `2px solid ${tier(r.rank, r.of)}` }}>
          <span style={{ fontSize: 15, fontWeight: 700, color: SOFT, textTransform: "uppercase", letterSpacing: 1 }}>Roster rank</span>
          <div style={{ display: "flex", alignItems: "baseline", gap: 6 }}>
            <span style={{ fontSize: 50, fontWeight: 800, lineHeight: 1, color: tier(r.rank, r.of) }}>{`#${r.rank}`}</span>
            <span style={{ fontSize: 19, fontWeight: 700, color: SOFT }}>{`of ${r.of}`}</span>
          </div>
          <span style={{ fontSize: 15, fontWeight: 700, color: SOFT }}>{`starters avg ${r.avg.toFixed(1)}`}</span>
        </div>
        {r.groups.map(({ g, rank, avg }) => (
          <div key={g.key} style={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", borderRadius: 10, backgroundColor: PANEL, border: `1px solid ${LINE}` }}>
            <span style={{ fontSize: 17, fontWeight: 800, color: SOFT }}>{g.name}</span>
            <span style={{ fontSize: 32, fontWeight: 800, lineHeight: 1.05, color: tier(rank, r.of) }}>{`#${rank}`}</span>
            <span style={{ fontSize: 14, fontWeight: 700, color: SOFT }}>{avg.toFixed(1)}</span>
          </div>
        ))}
      </div>
    );
    // Two columns: offense left, defense and specialists right (or a sorted list split in half).
    let left: { title: string; rank?: number; players: Player[]; start: number }[], right: typeof left;
    if (v.numbered) {
      const all = v.sections[0].players, half = Math.ceil(all.length / 2);
      left = [{ title: v.sections[0].title, players: all.slice(0, half), start: 0 }];
      right = [{ title: "​", players: all.slice(half), start: half }];
    } else {
      const off = new Set(["qb", "rb", "wr", "te", "ol"]);
      left = v.sections.filter((s) => off.has(s.key || "")).map((s) => ({ ...s, start: 0 }));
      right = v.sections.filter((s) => !off.has(s.key || "")).map((s) => ({ ...s, start: 0 }));
    }
    const colH = (secs: typeof left) => secs.reduce((a, s) => a + SEC + 22 + s.players.length * ROW + 10, 0);
    const column = (secs: typeof left) => (
      <div style={{ display: "flex", flexDirection: "column", width: COL }}>
        {secs.map((s) => (
          <div key={s.title + s.start} style={{ display: "flex", flexDirection: "column", marginBottom: 10 }}>
            <SectionHead title={s.title} rank={s.rank} of={of} width={COL} />
            <HeadRow width={COL} num={v.numbered} rating={Boolean(rating)} compact={v.numbered} />
            {s.players.map((p, k) => <PlayerRow key={p.id} p={p} o={{ width: COL, num: v.numbered ? s.start + k + 1 : undefined, rating, dev, nameMax: 18, compact: v.numbered }} />)}
          </div>
        ))}
      </div>
    );
    // Practice squad: compact chips, 4 to a line.
    const PS_LINE = 32, perLine = 4;
    const psLines = Math.ceil(v.ps.length / perLine);
    const psH = v.ps.length ? SEC + 8 + psLines * PS_LINE : 0;
    const psBlock = v.ps.length ? (
      <div style={{ display: "flex", flexDirection: "column", padding: `0 ${PAD}px` }}>
        <SectionHead title={`Practice squad (${v.ps.length})`} of={of} width={W - PAD * 2} />
        <div style={{ display: "flex", flexWrap: "wrap", marginTop: 8 }}>
          {v.ps.map((p) => (
            <div key={p.id} style={{ display: "flex", alignItems: "center", gap: 6, width: (W - PAD * 2) / perLine, height: PS_LINE, fontSize: 18, fontWeight: 700 }}>
              <span style={{ color: SOFT, width: 40 }}>{p.pos}</span>
              <span style={{ whiteSpace: "nowrap", overflow: "hidden", maxWidth: 140 }}>{shortName(p, 14)}</span>
              <span style={{ color: ovrColor(p.ovr), fontWeight: 800 }}>{p.ovr}</span>
            </div>
          ))}
        </div>
      </div>
    ) : null;
    const colsH = Math.max(colH(left), colH(right), ROW);
    body = (
      <div style={{ display: "flex", flexDirection: "column" }}>
        {strip}
        <div style={{ display: "flex", gap: 24, padding: `6px ${PAD}px 0`, height: colsH + 6 }}>
          {column(left)}
          {column(right)}
        </div>
        {psBlock}
      </div>
    );
    bodyH = STRIP + 6 + colsH + psH;
  }

  const FOOT = 52;
  const height = Math.round(HEAD + bodyH + FOOT);
  const node = (
    <div style={{ width: W, height, display: "flex", flexDirection: "column", backgroundColor: BG, color: INK, fontFamily: "Barlow Condensed" }}>
      {header}
      {body}
      <div style={{ display: "flex", marginTop: "auto", height: FOOT, alignItems: "center", padding: `0 ${PAD}px`, fontSize: 17, fontWeight: 700, color: SOFT }}>
        {`${leagueName} · ${v.d.season.year}${t && !v.board ? " · roster rank: every group's starters (backups count ¼), weighted by starters" : ""}${v.sort && t ? ` · sorted by ${v.sort.label}, ${sortOrderWords(v.sort)}` : ""}`}
      </div>
    </div>
  );
  return new ImageResponse(node, { width: W, height, fonts: await cardFonts(), headers: { "cache-control": "public, max-age=600, s-maxage=3600" } });
}

/** /expiring with no team: the league's top 25 expiring contracts, each with his projected ask. */
export async function renderExpiring(v: ExpiringView, leagueName: string) {
  const dev = await devIcons();
  const teams = new Map(v.d.teams.map((x) => [x.id, x]));
  const used = [...new Set(v.rows.map(({ p }) => p.team))].map((id) => teams.get(id)!);
  const logos = new Map(await Promise.all(used.map(async (x) => [x.id, await logoOf(x)] as const)));
  const width = W - PAD * 2;
  const HEAD = 128, FOOT = 52;
  const height = HEAD + 10 + 22 + v.rows.length * ROW + FOOT;
  const node = (
    <div style={{ width: W, height, display: "flex", flexDirection: "column", backgroundColor: BG, color: INK, fontFamily: "Barlow Condensed" }}>
      <div style={{ display: "flex", flexDirection: "column", justifyContent: "center", height: HEAD, padding: `0 ${PAD}px`, borderBottom: `2px solid ${LINE}`, backgroundImage: `linear-gradient(90deg, #6d4dff33, ${PANEL} 55%)` }}>
        <span style={{ fontSize: 22, fontWeight: 700, color: SOFT, textTransform: "uppercase", letterSpacing: 1 }}>{leagueName}</span>
        <span style={{ fontSize: 48, fontWeight: 800, lineHeight: 1, textTransform: "uppercase" }}>Expiring contracts</span>
        <span style={{ fontSize: 19, fontWeight: 700, color: SOFT, marginTop: 4 }}>{`Top ${v.rows.length} by overall · ${v.total} player${v.total === 1 ? "" : "s"} in the last year of their deal`}</span>
      </div>
      <div style={{ display: "flex", flexDirection: "column", padding: `10px ${PAD}px 0` }}>
        <HeadRow width={width} num logo team ask />
        {v.rows.map(({ p, ask }, k) => {
          const t = teams.get(p.team)!;
          return <PlayerRow key={p.id} p={p} o={{ width, num: k + 1, teamAbbr: t.abbr, logo: { t, src: logos.get(t.id) }, dev, nameMax: 26, ask: ask?.apy ?? null }} />;
        })}
      </div>
      <div style={{ display: "flex", marginTop: "auto", height: FOOT, alignItems: "center", padding: `0 ${PAD}px`, fontSize: 17, fontWeight: 700, color: SOFT }}>
        {`${leagueName} · ${v.d.season.year} · Ask: projected per year on a new deal, the same estimate as /contract`}
      </div>
    </div>
  );
  return new ImageResponse(node, { width: W, height, fonts: await cardFonts(), headers: { "cache-control": "public, max-age=600, s-maxage=3600" } });
}
