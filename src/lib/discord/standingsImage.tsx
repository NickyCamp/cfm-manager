/** @jsxRuntime automatic */
/** @jsxImportSource react */
// /standings and /playoffs as pictures (Nick, 2026-12-15: "answer with a chart picture instead", same as /power).
//  - renderStandings: both conferences side by side, each division a plate of its teams: record, win %, division record, streak.
//  - renderPlayoffs: both conferences side by side: seeds 1-7 with marks, a cut line, then the teams still in the hunt.
// Satori (next/og), same dark style as /power. Team colors are the accent on each row.
import { ImageResponse } from "next/og";
import type { LeagueData, Team } from "../league/types";
import { record, standings, streakText } from "../league/derive";
import { playoffPicture, recText, type Picture, type Seed } from "../league/playoffs";
import { lineColor } from "../league/power";
import { cardFonts } from "./cardImage";
import { logoOf } from "./matchupImage";

const W = 1000;
const BG = "#070a14", PANEL = "#0d1324", LINE = "#222a44", INK = "#eceff8", SOFT = "#8a93b2";
const UP = "#2fd69c", DOWN = "#ff4d63", GOLD = "#ffd54a";
const CACHE = { "cache-control": "public, max-age=600, s-maxage=3600" };

const PAD = 24, GAP = 16, HEAD = 132, FOOT = 74, CONF_H = 56, PLATE_GAP = 14;

export type Logos = Map<number, string | undefined>;

// Same badge as matchupImage's (the team logo, or its colored abbreviation); drawn here so this file carries its own JSX runtime.
function Badge({ t, logo, size }: { t: Team; logo?: string; size: number }) {
  if (logo) {
    // eslint-disable-next-line @next/next/no-img-element
    return <img src={logo} width={size} height={size} alt="" style={{ width: size, height: size, objectFit: "contain" }} />;
  }
  return (
    <div style={{ width: size, height: size, borderRadius: size, display: "flex", alignItems: "center", justifyContent: "center", backgroundColor: t.primary, border: `${Math.round(size / 14)}px solid ${t.secondary}`, color: "#fff", fontSize: size * 0.34, fontWeight: 800 }}>{t.abbr}</div>
  );
}

async function logosFor(teams: Team[]): Promise<Logos> {
  return new Map(await Promise.all(teams.map(async (t) => [t.id, await logoOf(t)] as const)));
}

const pct3 = (x: number) => (x >= 1 ? "1.000" : x.toFixed(3).replace(/^0/, ""));
const colWidth = (n: number) => Math.floor((W - 2 * PAD - GAP * (n - 1)) / Math.max(1, n));
/** Long nicknames ("Buccaneers", "Commanders") are set smaller so they are never cut off. */
const nameSize = (name: string) => (name.length <= 8 ? 27 : name.length <= 10 ? 23 : 21);
/** The team name cell: one line, smaller for long nicknames, and cut with an ellipsis rather than silently if it still does not fit. */
function NameCell({ name }: { name: string }) {
  return (
    <div style={{ flex: 1, minWidth: 0, display: "block", fontSize: nameSize(name), fontWeight: 800, lineHeight: 1.1, textTransform: "uppercase", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{name}</div>
  );
}

export function Header({ title, sub, tint }: { title: string; sub: string; tint: string }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", justifyContent: "center", height: HEAD, padding: "0 32px", borderBottom: `2px solid ${LINE}`,
      backgroundImage: `linear-gradient(90deg, ${tint}, ${PANEL} 60%)` }}>
      <span style={{ fontSize: 24, fontWeight: 700, color: SOFT, textTransform: "uppercase", letterSpacing: 1 }}>{sub}</span>
      <span style={{ fontSize: 58, fontWeight: 800, lineHeight: 1.05, textTransform: "uppercase" }}>{title}</span>
    </div>
  );
}

export function Foot({ text }: { text: string }) {
  return <div style={{ display: "flex", marginTop: "auto", padding: "12px 32px 18px", fontSize: 19, fontWeight: 700, color: SOFT }}>{text}</div>;
}

export function ConfHead({ name }: { name: string }) {
  return (
    <div style={{ display: "flex", alignItems: "center", height: CONF_H, fontSize: 40, fontWeight: 800, letterSpacing: 2, textTransform: "uppercase", borderBottom: `3px solid ${INK}`, marginBottom: 12 }}>{name}</div>
  );
}

// ---------------------------------------------------------------- standings

const S_ROW = 56, S_HEAD = 40;
const SC = { rec: 88, pct: 60, div: 62, strk: 54 };

function StreakText({ n }: { n: number }) {
  return <span style={{ width: SC.strk, display: "flex", justifyContent: "flex-end", fontSize: 21, fontWeight: 800, color: n > 0 ? UP : n < 0 ? DOWN : SOFT }}>{n ? streakText(n) : "–"}</span>;
}

function DivPlate({ label, teams, logos }: { label: string; teams: Team[]; logos: Logos }) {
  const col = { fontSize: 16, fontWeight: 800, color: SOFT, display: "flex", justifyContent: "flex-end" } as const;
  return (
    <div style={{ display: "flex", flexDirection: "column", backgroundColor: PANEL, border: `1px solid ${LINE}`, borderRadius: 10, overflow: "hidden" }}>
      <div style={{ display: "flex", alignItems: "center", height: S_HEAD, padding: "0 12px 0 16px", borderBottom: `2px solid ${LINE}`, textTransform: "uppercase", letterSpacing: 1 }}>
        <span style={{ flex: 1, fontSize: 22, fontWeight: 800 }}>{label}</span>
        <span style={{ ...col, width: SC.rec }}>W-L</span>
        <span style={{ ...col, width: SC.pct }}>PCT</span>
        <span style={{ ...col, width: SC.div }}>DIV</span>
        <span style={{ ...col, width: SC.strk }}>STRK</span>
      </div>
      {teams.map((t, i) => (
        <div key={t.id} style={{ display: "flex", alignItems: "center", height: S_ROW, paddingRight: 12, borderBottom: i < teams.length - 1 ? `1px solid ${LINE}` : "none", backgroundColor: i === 0 ? "rgba(255,255,255,.05)" : "transparent" }}>
          <div style={{ width: 6, height: S_ROW, backgroundColor: lineColor(t), marginRight: 10 }} />
          <div style={{ width: 38, display: "flex", marginRight: 8 }}><Badge t={t} logo={logos.get(t.id)} size={38} /></div>
          <NameCell name={t.name} />
          <span style={{ width: SC.rec, display: "flex", justifyContent: "flex-end", fontSize: 28, fontWeight: 800 }}>{record(t)}</span>
          <span style={{ width: SC.pct, display: "flex", justifyContent: "flex-end", fontSize: 21, fontWeight: 700, color: SOFT }}>{pct3(t.rec.pct)}</span>
          <span style={{ width: SC.div, display: "flex", justifyContent: "flex-end", fontSize: 21, fontWeight: 700, color: SOFT }}>{recText(t.rec.divW, t.rec.divL, t.rec.divT)}</span>
          <StreakText n={t.rec.streak} />
        </div>
      ))}
    </div>
  );
}

/** The division name without its conference ("AFC East" under the AFC heading becomes "East"). */
const shortDiv = (conf: string, div: string) => (div.startsWith(`${conf} `) ? div.slice(conf.length + 1) : div);

/** The standings picture's tree and height. Pure (no fonts, no network), so a test can look inside. */
export function standingsNode(d: LeagueData, leagueName: string, logos: Logos) {
  const confs = standings(d);
  const cw = colWidth(confs.length);
  const colH = (c: (typeof confs)[number]) => CONF_H + 12 + c.divisions.reduce((a, dv) => a + S_HEAD + dv.teams.length * S_ROW + 4, 0) + PLATE_GAP * Math.max(0, c.divisions.length - 1);
  const height = HEAD + 20 + Math.max(0, ...confs.map(colH)) + FOOT;
  const node = (
    <div style={{ width: W, height, display: "flex", flexDirection: "column", backgroundColor: BG, color: INK, fontFamily: "Barlow Condensed" }}>
      <Header title="Standings" sub={`${leagueName} · ${d.season.year} · ${d.season.title}`} tint="#3e8bff44" />
      <div style={{ display: "flex", gap: GAP, padding: `20px ${PAD}px 0` }}>
        {confs.map((c) => (
          <div key={c.conf} style={{ display: "flex", flexDirection: "column", width: cw }}>
            <ConfHead name={c.conf} />
            <div style={{ display: "flex", flexDirection: "column", gap: PLATE_GAP }}>
              {c.divisions.map((dv) => <DivPlate key={dv.div} label={shortDiv(c.conf, dv.div)} teams={dv.teams} logos={logos} />)}
            </div>
          </div>
        ))}
      </div>
      <Foot text="Division leader on top · W-L-T record · DIV = division record · STRK = current streak" />
    </div>
  );
  return { node, height };
}

export async function renderStandings(d: LeagueData, leagueName: string, logos?: Logos) {
  const { node, height } = standingsNode(d, leagueName, logos ?? (await logosFor(d.teams)));
  return new ImageResponse(node, { width: W, height, fonts: await cardFonts(), headers: CACHE });
}

// ---------------------------------------------------------------- playoffs

/** Same wording as the embed's title. */
export const playoffsTitle = (pic: Pick<Picture, "regularSeasonDone" | "throughWeek">) =>
  pic.regularSeasonDone ? "Playoff seeds" : pic.throughWeek > 0 ? `Playoff picture through week ${pic.throughWeek}` : "Playoff picture";

/** The legend line the embed and the picture share. */
export const PLAYOFF_LEGEND = "* #1 seed · z division · x playoff spot · e eliminated";

const P_ROW = 58, H_ROW = 50, CUT_H = 46, HUNT_H = 34;
const MARK_COLOR: Record<string, string> = { "*": GOLD, z: UP, x: UP, e: DOWN };

/** Teams in the hunt (seed 8 on, at least three, the rest only while still alive) and the ones to list as out. */
export function huntSplit(seeds: Seed[]) {
  const rest = seeds.slice(7);
  const hunt = rest.filter((s, i) => i < 3 || s.mark !== "e").slice(0, 7);
  const shown = new Set(hunt.map((s) => s.c.id));
  const out = rest.filter((s) => !shown.has(s.c.id) && s.mark === "e");
  const more = rest.length - hunt.length - out.length;
  return { hunt, out, more };
}

/** Games behind the 7th seed, in the way a standings sheet writes it. */
export function behind(seven: Seed, s: Seed) {
  const gb = ((seven.c.pts - s.c.pts) + ((s.c.gp - s.c.pts) - (seven.c.gp - seven.c.pts))) / 2;
  if (gb <= 0) return "level";
  const whole = Math.floor(gb), half = gb - whole >= 0.5;
  return `${whole || ""}${half ? "½" : ""} GB`.trim();
}

function Mark({ mark }: { mark: string }) {
  const c = MARK_COLOR[mark];
  if (!c) return <div style={{ width: 36, height: 36, display: "flex" }} />;
  return (
    <div style={{ width: 36, height: 36, borderRadius: 4, display: "flex", alignItems: "center", justifyContent: "center", border: `2px solid ${c}`, color: c, fontSize: mark === "*" ? 34 : 26, fontWeight: 800, lineHeight: 1 }}>
      {mark === "*" ? <span style={{ display: "flex", marginTop: 8 }}>*</span> : mark}
    </div>
  );
}

export function SeedRow({ s, h, logos, last, gb }: { s: Seed; h: number; logos: Logos; last?: boolean; gb?: string }) {
  const t = s.c.team, hunt = gb != null;
  return (
    <div style={{ display: "flex", alignItems: "center", height: h, paddingRight: 12, borderBottom: last ? "none" : `1px solid ${LINE}` }}>
      <div style={{ width: 6, height: h, backgroundColor: lineColor(t), marginRight: 10 }} />
      <div style={{ width: 36, height: 36, borderRadius: 18, marginRight: 10, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 24, fontWeight: 800,
        backgroundColor: s.seed === 1 ? GOLD : hunt ? "transparent" : "rgba(255,255,255,.09)", color: s.seed === 1 ? "#1a1406" : hunt ? SOFT : INK }}>{s.seed}</div>
      <div style={{ width: 38, display: "flex", marginRight: 8 }}><Badge t={t} logo={logos.get(t.id)} size={38} /></div>
      <NameCell name={t.name} />
      {hunt && <span style={{ display: "flex", justifyContent: "flex-end", width: 70, marginRight: 10, fontSize: 20, fontWeight: 700, color: SOFT, whiteSpace: "nowrap" }}>{gb}</span>}
      <span style={{ display: "flex", justifyContent: "flex-end", width: 92, marginRight: 10, fontSize: 28, fontWeight: 800 }}>{recText(s.c.w, s.c.l, s.c.t)}</span>
      <Mark mark={s.mark} />
    </div>
  );
}

/** Lines the "Out:" text takes at the plate's width (an estimate; the text is short abbreviations). */
const outLines = (n: number) => Math.max(1, Math.ceil((n * 4 + 6) / 34));

function colHeight(seeds: Seed[]) {
  const { hunt, out, more } = huntSplit(seeds);
  const inRows = Math.min(7, seeds.length);
  let h = CONF_H + 12 + 4 + inRows * P_ROW;
  if (hunt.length) h += CUT_H + HUNT_H + hunt.length * H_ROW;
  if (out.length || more > 0) h += 14 + outLines(out.length) * 26 + (more > 0 ? 26 : 0) + 12;
  return h;
}

/** The playoff picture's tree and height. Pure, so a test can look inside. */
export function playoffsNode(d: LeagueData, leagueName: string, logos: Logos, pic: Picture = playoffPicture(d)) {
  const confs = Object.entries(pic.conf);
  const cw = colWidth(confs.length);
  const height = HEAD + 20 + Math.max(0, ...confs.map(([, s]) => colHeight(s))) + FOOT + 24;
  const node = (
    <div style={{ width: W, height, display: "flex", flexDirection: "column", backgroundColor: BG, color: INK, fontFamily: "Barlow Condensed" }}>
      <Header title={playoffsTitle(pic)} sub={`${leagueName} · ${d.season.year}`} tint="#6d4dff44" />
      <div style={{ display: "flex", gap: GAP, padding: `20px ${PAD}px 0` }}>
        {confs.map(([conf, seeds]) => {
          const { hunt, out, more } = huntSplit(seeds);
          const inn = seeds.slice(0, 7), seven = seeds[6];
          return (
            <div key={conf} style={{ display: "flex", flexDirection: "column", width: cw }}>
              <ConfHead name={conf} />
              <div style={{ display: "flex", flexDirection: "column", backgroundColor: PANEL, border: `1px solid ${LINE}`, borderRadius: 10, overflow: "hidden" }}>
                {inn.map((s, i) => <SeedRow key={s.c.id} s={s} h={P_ROW} logos={logos} last={i === inn.length - 1} />)}
                {hunt.length > 0 && (
                  <div style={{ display: "flex", alignItems: "center", height: CUT_H, padding: "0 12px", borderTop: `2px solid ${LINE}`, backgroundColor: "rgba(255,255,255,.04)" }}>
                    <div style={{ flex: 1, height: 0, borderTop: `3px dashed ${INK}` }} />
                    <span style={{ padding: "0 14px", fontSize: 22, fontWeight: 800, letterSpacing: 2, textTransform: "uppercase" }}>Playoff line</span>
                    <div style={{ flex: 1, height: 0, borderTop: `3px dashed ${INK}` }} />
                  </div>
                )}
                {hunt.length > 0 && (
                  <div style={{ display: "flex", alignItems: "center", height: HUNT_H, padding: "0 16px", fontSize: 19, fontWeight: 800, letterSpacing: 2, color: SOFT, textTransform: "uppercase", borderBottom: `1px solid ${LINE}` }}>In the hunt</div>
                )}
                {hunt.map((s, i) => <SeedRow key={s.c.id} s={s} h={H_ROW} logos={logos} last={i === hunt.length - 1 && !out.length && more <= 0} gb={behind(seven, s)} />)}
                {(out.length > 0 || more > 0) && (
                  <div style={{ display: "flex", flexDirection: "column", padding: "10px 16px 12px", borderTop: `1px solid ${LINE}`, fontSize: 21, fontWeight: 700, color: SOFT }}>
                    {out.length > 0 && <span style={{ display: "flex", flexWrap: "wrap", lineHeight: 1.25 }}><span style={{ color: DOWN, marginRight: 8 }}>Out</span>{out.map((s) => s.c.abbr).join(" ")}</span>}
                    {more > 0 && <span style={{ display: "flex", lineHeight: 1.25 }}>{`+${more} more still in the race`}</span>}
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
      <Foot text={`${PLAYOFF_LEGEND} · seeds 1-4 are division winners · level records are settled by NFL tiebreakers`} />
    </div>
  );
  return { node, height };
}

export async function renderPlayoffs(d: LeagueData, leagueName: string, logos?: Logos) {
  const { node, height } = playoffsNode(d, leagueName, logos ?? (await logosFor(d.teams)));
  return new ImageResponse(node, { width: W, height, fonts: await cardFonts(), headers: CACHE });
}
