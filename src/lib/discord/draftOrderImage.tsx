/** @jsxRuntime automatic */
/** @jsxImportSource react */
// /draftorder as a picture: round 1 of the next draft, in the same order as the site's Draft page
// (draftOrder + roundOrder from playoffs.ts), two columns of 16 so it reads on a phone. A pick that changed hands shows
// the team that holds it now, with the team whose pick it was in muted parentheses: "DAL (via NYG)".
// Satori (next/og), same dark style as /standings.
import { ImageResponse } from "next/og";
import type { LeagueData, Team } from "../league/types";
import { DRAFT_GROUP, draftOrder, recText, roundOrder } from "../league/playoffs";
import { lineColor } from "../league/power";
import { nextDraftYear } from "../league/derive";
import { cardFonts } from "./cardImage";
import { logoOf } from "./matchupImage";

const W = 1000;
const BG = "#070a14", PANEL = "#0d1324", LINE = "#222a44", INK = "#eceff8", SOFT = "#8a93b2", GOLD = "#ffd54a";
const CACHE = { "cache-control": "public, max-age=600, s-maxage=3600" };

const PAD = 24, GAP = 16, HEAD = 160, NOTE_H = 32, FOOT = 78, ROW = 56, GROUP_H = 34;
const DOWN = "#ff4d63";

export type Logos = Map<number, string | undefined>;

export const FOOT_TEXT = "Traded picks come from trades logged on the site; EA's export doesn't list picks.";
/** Shown under the subtitle when the pick tracker couldn't be read: the order is drawn with every team on its own pick. */
export const TRACKER_DOWN = "Pick tracker unavailable: traded picks not shown.";
export const FOOT_NOTE = "Record is the team whose pick it was originally.";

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

export type DraftRow = {
  pick: number;
  group: number;
  /** the team that holds the pick now */
  team: Team;
  /** the team whose pick it was, when it has changed hands */
  via?: Team;
  /** the original team's record: the one that decides the slot */
  record: string;
};
export type DraftPicture = {
  year: number;
  rows: DraftRow[];
  subtitle: string;
  /** how the order is grouped, as the Draft page words it */
  groupLabel: (g: number) => string;
  traded: number;
  /** the pick tracker could not be read */
  unavailable: boolean;
};

/** The wording under the title: the same as the Draft page's first sentence. */
export const draftSubtitle = (realPlayoffs: boolean, throughWeek: number) =>
  realPlayoffs ? "Playoff results applied" : throughWeek ? `If the season ended today, through Week ${throughWeek}` : "No games played yet, so the order isn't set";

/**
 * Round 1 of the next draft: the Draft page's order (year + 1, as its heading says), each pick with the team that holds it.
 * owners: original team id → holder (roundHolders() in league/picks.ts, the Draft page's source too); a team missing from it holds its own pick.
 * null: the pick tracker could not be read, so no pick shows as traded and the picture says so.
 */
export function draftPicture(d: LeagueData, owners: Map<number, number> | null): DraftPicture {
  const { slots, realPlayoffs, pic } = draftOrder(d);
  const teams = new Map(d.teams.map((t) => [t.id, t]));
  const rows = roundOrder(slots, 1).map((x, i): DraftRow => {
    const holder = teams.get(owners?.get(x.c.id) ?? x.c.id) ?? x.c.team;
    return { pick: i + 1, group: x.group, team: holder, via: holder.id !== x.c.id ? x.c.team : undefined, record: recText(x.c.w, x.c.l, x.c.t) };
  });
  return {
    year: nextDraftYear(d),
    rows,
    subtitle: draftSubtitle(realPlayoffs, pic.throughWeek),
    groupLabel: (g) => (g === 2 && !realPlayoffs ? "Playoff teams (current top 7 seeds)" : DRAFT_GROUP[g]),
    traded: rows.filter((r) => r.via).length,
    unavailable: owners === null,
  };
}

/** Long nicknames are set smaller so they are never cut off; less room again when a "(via XXX)" note follows. */
const nameSize = (name: string, traded: boolean) => (traded ? (name.length <= 8 ? 25 : name.length <= 10 ? 22 : 19) : name.length <= 8 ? 28 : name.length <= 10 ? 24 : 21);

type Item = { kind: "group"; label: string } | { kind: "pick"; row: DraftRow };

/** One column's rows: a group label before the first pick of each group (and at the top, even if the group runs over from the column before). */
function columnItems(rows: DraftRow[], groupLabel: (g: number) => string): Item[] {
  const out: Item[] = [];
  rows.forEach((row, i) => {
    if (i === 0 || rows[i - 1].group !== row.group) out.push({ kind: "group", label: groupLabel(row.group) });
    out.push({ kind: "pick", row });
  });
  return out;
}
const itemsHeight = (items: Item[]) => items.reduce((h, x) => h + (x.kind === "group" ? GROUP_H : ROW), 0);

function PickRow({ row, logos, last }: { row: DraftRow; logos: Logos; last: boolean }) {
  const t = row.team, traded = Boolean(row.via);
  return (
    <div style={{ display: "flex", alignItems: "center", height: ROW, paddingRight: 12, borderBottom: last ? "none" : `1px solid ${LINE}`, backgroundColor: traded ? "rgba(255,255,255,.05)" : "transparent" }}>
      <div style={{ width: 6, height: ROW, backgroundColor: lineColor(t), marginRight: 10 }} />
      <div style={{ width: 42, height: 36, marginRight: 8, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 28, fontWeight: 800, color: row.pick === 1 ? GOLD : INK }}>{row.pick}</div>
      <div style={{ width: 38, display: "flex", marginRight: 8 }}><Badge t={t} logo={logos.get(t.id)} size={38} /></div>
      <div style={{ flex: 1, minWidth: 0, display: "flex", alignItems: "baseline", overflow: "hidden" }}>
        <span style={{ fontSize: nameSize(t.name, traded), fontWeight: 800, lineHeight: 1.1, textTransform: "uppercase", whiteSpace: "nowrap" }}>{t.name}</span>
        {row.via && <span style={{ marginLeft: 8, fontSize: 19, fontWeight: 700, color: SOFT, whiteSpace: "nowrap" }}>{`(via ${row.via.abbr})`}</span>}
      </div>
      <span style={{ display: "flex", justifyContent: "flex-end", width: 72, fontSize: 25, fontWeight: 800 }}>{row.record}</span>
    </div>
  );
}

function Column({ items, logos, width }: { items: Item[]; logos: Logos; width: number }) {
  const lastPick = items.length - 1;
  return (
    <div style={{ display: "flex", flexDirection: "column", width, backgroundColor: PANEL, border: `1px solid ${LINE}`, borderRadius: 10, overflow: "hidden", alignSelf: "flex-start" }}>
      {items.map((x, i) => x.kind === "group" ? (
        <div key={`g${i}`} style={{ display: "flex", alignItems: "center", height: GROUP_H, padding: "0 16px", fontSize: 17, fontWeight: 800, letterSpacing: 1.5, color: SOFT, textTransform: "uppercase", backgroundColor: "rgba(255,255,255,.04)", borderTop: i ? `1px solid ${LINE}` : "none", borderBottom: `1px solid ${LINE}` }}>{x.label}</div>
      ) : <PickRow key={x.row.pick} row={x.row} logos={logos} last={i === lastPick} />)}
    </div>
  );
}

/** The picture's tree and height. Pure (no fonts, no network), so a test can look inside. */
export function draftOrderNode(d: LeagueData, leagueName: string, logos: Logos, owners: Map<number, number> | null) {
  const pic = draftPicture(d, owners);
  const half = Math.ceil(pic.rows.length / 2);
  const cols = [pic.rows.slice(0, half), pic.rows.slice(half)].filter((c) => c.length).map((c) => columnItems(c, pic.groupLabel));
  const cw = Math.floor((W - 2 * PAD - GAP * (cols.length - 1)) / Math.max(1, cols.length));
  const head = HEAD + (pic.unavailable ? NOTE_H : 0);
  const height = head + 20 + Math.max(0, ...cols.map(itemsHeight)) + 2 + 24 + FOOT;
  const node = (
    <div style={{ width: W, height, display: "flex", flexDirection: "column", backgroundColor: BG, color: INK, fontFamily: "Barlow Condensed" }}>
      <div style={{ display: "flex", flexDirection: "column", justifyContent: "center", height: head, padding: "0 32px", borderBottom: `2px solid ${LINE}`, backgroundImage: "linear-gradient(90deg, #ffd54a33, #0d1324 60%)" }}>
        <span style={{ fontSize: 24, fontWeight: 700, color: SOFT, textTransform: "uppercase", letterSpacing: 1 }}>{`${leagueName} · ${d.season.year} · ${d.season.title}`}</span>
        <span style={{ fontSize: 58, fontWeight: 800, lineHeight: 1.05, textTransform: "uppercase" }}>{`${pic.year} Draft order · Round 1`}</span>
        <span style={{ fontSize: 24, fontWeight: 700, color: SOFT }}>{pic.subtitle}</span>
        {pic.unavailable && <span style={{ fontSize: 22, fontWeight: 700, color: DOWN }}>{TRACKER_DOWN}</span>}
      </div>
      <div style={{ display: "flex", gap: GAP, padding: `20px ${PAD}px 0` }}>
        {cols.map((items, i) => <Column key={i} items={items} logos={logos} width={cw} />)}
      </div>
      <div style={{ display: "flex", flexDirection: "column", marginTop: "auto", padding: "12px 32px 18px", fontSize: 19, fontWeight: 700, color: SOFT }}>
        <span style={{ display: "flex" }}>{FOOT_TEXT}</span>
        <span style={{ display: "flex" }}>{FOOT_NOTE}</span>
      </div>
    </div>
  );
  return { node, height };
}

export async function renderDraftOrder(d: LeagueData, leagueName: string, owners: Map<number, number> | null, logos?: Logos) {
  const { node, height } = draftOrderNode(d, leagueName, logos ?? (await logosFor(d.teams)), owners);
  return new ImageResponse(node, { width: W, height, fonts: await cardFonts(), headers: CACHE });
}
