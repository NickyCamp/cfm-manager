// The #activity-payouts picture: the season's payout table, styled like the activity charts (activityImage.tsx).
import { ImageResponse } from "next/og";
import { starred, USED_NOTE } from "../activityPayouts/rules";
import type { Team } from "../league/types";
import { cardFonts } from "./cardImage";
import { Badge, logoOf } from "./matchupImage";

export type PayoutPictureRow = { name: string; teams: string[]; /** What's left after free misses; used: one was taken off. */ misses: number; used?: boolean; payout: number; /** "": no status to show (projected). */ status: string;
  /** The No Miss streak bonus; left out when the league has none. */ streak?: string };
export type PayoutPicture = { title: string; subtitle: string; rows: PayoutPictureRow[]; total: number; /** The cycle's final season: no amounts. */ noPayout?: boolean };

const BG = "#070a14", PANEL = "#0d1324", LINE = "#222a44", INK = "#eceff8", SOFT = "#8a93b2", WARN = "#ffb547";
const ROW = 40;
const n0 = (x: number) => Math.round(x).toLocaleString("en-US");
const tint = (status: string) => (status.startsWith("Waiting") || status.endsWith("owed") ? "#9a8a1f55" : status.startsWith("Paid") ? "#1f7a4d55" : status === "Not linked" ? "#9a3a2455" : "transparent");

export async function renderPayouts(o: PayoutPicture, teams: Team[]): Promise<Response> {
  const teamOf = (abbr: string | undefined) => teams.find((t) => t.abbr === abbr);
  const shown = [...new Set(o.rows.map((r) => teamOf(r.teams[0])).filter((t): t is Team => Boolean(t)))];
  const logos = new Map(await Promise.all(shown.map(async (t) => [t.id, await logoOf(t).catch(() => undefined)] as const)));
  const { node, width, height } = payoutChart(o, teams, logos);
  return new ImageResponse(node, { width, height, fonts: await cardFonts() });
}

/** The table as drawn. */
export function payoutChart(o: PayoutPicture, teams: Team[], logos: ReadonlyMap<number, Awaited<ReturnType<typeof logoOf>> | undefined>) {
  const withStatus = o.rows.some((r) => r.status);
  const withStreak = o.rows.some((r) => r.streak !== undefined);
  // a narrower table with the streak column, so it stays readable scaled to a phone's width
  const [user, team, status] = withStreak ? [200, 100, 300] : [240, 150, 300];
  const cols: [string, number][] = [["#", 46], ["", 40], ["User", user], ["Team", team], ["Misses", 90], ...(withStreak ? [["No Miss bonus", 210] as [string, number]] : []), ...(o.noPayout ? [] : [["Payout", 130] as [string, number]]), ...(withStatus ? [["Status", status] as [string, number]] : [])];
  const W = Math.max(900, cols.reduce((s, [, w]) => s + w, 0) + 64);
  const teamOf = (abbr: string | undefined) => teams.find((t) => t.abbr === abbr);
  const height = 120 + 44 + Math.max(1, o.rows.length) * ROW + 56 + 24;
  const cell = (w: number, child: React.ReactNode, opts: { left?: boolean; bold?: boolean; color?: string } = {}) => (
    <div style={{ width: w, display: "flex", justifyContent: opts.left ? "flex-start" : "center", alignItems: "center", fontSize: 22, fontWeight: opts.bold ? 800 : 700, color: opts.color || INK, overflow: "hidden", whiteSpace: "nowrap" }}>{child}</div>
  );
  const left = (k: number) => ["User", "Team", "Status"].includes(cols[k][0]);
  const node = (
    <div style={{ width: W, height, display: "flex", flexDirection: "column", backgroundColor: BG, color: INK, fontFamily: "Barlow Condensed" }}>
      <div style={{ display: "flex", flexDirection: "column", padding: "22px 32px", borderBottom: `2px solid ${LINE}`, backgroundImage: `linear-gradient(90deg, #1f7a4d44, ${PANEL} 60%)` }}>
        <span style={{ fontSize: 20, fontWeight: 700, color: SOFT, textTransform: "uppercase", letterSpacing: 1 }}>{o.subtitle}</span>
        <span style={{ fontSize: 46, fontWeight: 800, lineHeight: 1.05, textTransform: "uppercase" }}>{o.title}</span>
      </div>
      <div style={{ display: "flex", padding: "0 32px", height: 44, alignItems: "center", borderBottom: `2px solid ${LINE}` }}>
        {cols.map(([l, w], k) => <div key={k} style={{ width: w, display: "flex", justifyContent: left(k) ? "flex-start" : "center", fontSize: 18, fontWeight: 700, color: SOFT, textTransform: "uppercase" }}>{l}</div>)}
      </div>
      <div style={{ display: "flex", flexDirection: "column", padding: "0 32px" }}>
        {o.rows.length === 0 && <div style={{ display: "flex", height: ROW, alignItems: "center", fontSize: 22, color: SOFT }}>No games counted yet.</div>}
        {o.rows.map((r, i) => {
          const t = teamOf(r.teams[0]);
          return (
            <div key={i} style={{ display: "flex", height: ROW, alignItems: "center", borderBottom: `1px solid ${LINE}`, backgroundColor: tint(r.status) }}>
              {cell(46, String(i + 1), { color: SOFT })}
              {cell(40, t ? <Badge t={t} logo={logos.get(t.id)} size={30} /> : "")}
              {cell(user, r.name, { left: true, bold: true })}
              {cell(team, r.teams.join(", "), { left: true, color: SOFT })}
              {cell(90, starred(r.misses, Boolean(r.used)))}
              {withStreak ? cell(210, r.streak ?? "", { color: r.streak === "—" ? SOFT : r.streak === "Pending" ? WARN : INK }) : null}
              {o.noPayout ? null : cell(130, n0(r.payout), { bold: true })}
              {withStatus ? cell(status, r.status, { left: true }) : null}
            </div>
          );
        })}
      </div>
      <div style={{ display: "flex", height: 56, alignItems: "center", padding: "0 32px", borderTop: `2px solid ${LINE}`, fontSize: 28, fontWeight: 800 }}>
        <span>{o.noPayout ? "Final season: no payout" : `Total: ${n0(o.total)} Tickets`}</span>
        {o.rows.some((r) => r.used) ? <span style={{ marginLeft: "auto", fontSize: 20, fontWeight: 700, color: SOFT }}>{USED_NOTE}</span> : null}
      </div>
    </div>
  );
  return { node, width: W, height };
}
