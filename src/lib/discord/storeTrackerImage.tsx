// The store-tracker chart (#store-tracker): one picture per season, a row per member, a column per store item
// grouped Physical / Development / Training / Customization / Cap, then Other and Tickets spent.
// Same look as the activity charts (activityImage.tsx). Over-limit cells are red with the count; the rule breaches,
// the "Other" names and the price mismatches are listed under the table.
import { ImageResponse } from "next/og";
import type { Team } from "../league/types";
import { OTHER_KEY } from "../store/items";
import { DEFAULT_CATALOG } from "../store/catalogDoc/defaults";
import { orderedItems } from "../store/catalogDoc/lookup";
import type { Catalog, CatalogItem } from "../store/catalogDoc/types";
import type { Report } from "../store/report";
import { cardFonts } from "./cardImage";
import { Badge, logoOf } from "./matchupImage";

const BG = "#070a14", PANEL = "#0d1324", LINE = "#222a44", INK = "#eceff8", SOFT = "#8a93b2", DIM = "#3a4466";
const COUNT_BG = "#1f7a4d", OVER_BG = "#8a2230", DANGER = "#ff7a85", WARN = "#ffb547";
const ROW = 40, COL = 76, W_BADGE = 40, W_NAME = 230, W_TEAM = 64, W_OTHER = 76, W_TICKETS = 120;

export type StoreChartInput = {
  leagueName: string;
  report: Report;
  /** A finished season ("final"), or the current one ("updated <time>"). */
  final: boolean;
  /** The "updated" time as shown (current season). */
  updated?: string;
  teams: Map<string, Team>;
  /** The league's catalog: the columns and their groups (the built-in one when left out). */
  catalog?: Catalog;
};

/** One line saying why a purchase counts in a season other than the one it was bought in. */
export function movedLine(season: number, m: Report["moved"][number]): string {
  return m.kind === "startday"
    ? `Counted in season ${season} (bought on season ${m.fromSeason}'s start day): ${m.name} ${m.item} x${m.qty}`
    : `Counted from season ${m.fromSeason} (bought ${m.daysEarly} day${m.daysEarly === 1 ? "" : "s"} before season ${season}): ${m.name} ${m.item} x${m.qty}`;
}

/** One line saying a use counts in a season other than the one it was made in. */
export function movedUseLine(season: number, m: NonNullable<Report["movedUses"]>[number]): string {
  return `Counted in season ${season} (used on season ${m.fromSeason}'s start day): ${m.name} ${m.item} x${m.qty}`;
}

/** Lines under the table: early buys counted from the last season, breaches, Other names, price mismatches (each cut to fit one line, the rest counted). */
export function footerLines(r: Report, max = 150): { text: string; color: string }[] {
  const cut = (s: string) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
  const out: { text: string; color: string }[] = [];
  if (r.usesMode) out.push({ text: cut("Number = used this season (red when over a limit). +N = bought and still held. Limits are judged on uses."), color: SOFT });
  const more = (n: number, shown: number) => (n > shown ? ` (+${n - shown} more)` : "");
  // with uses known the limits are judged on uses, so where a purchase was counted no longer matters
  const moved = r.usesMode ? [] : r.moved;
  const mv = moved.slice(0, 6);
  for (const m of mv) out.push({ text: cut(movedLine(r.season, m)), color: SOFT });
  if (moved.length > mv.length) out.push({ text: `…and ${moved.length - mv.length} more counted in season ${r.season} from another season's purchases`, color: SOFT });
  const mu = (r.movedUses || []).slice(0, 6);
  for (const m of mu) out.push({ text: cut(movedUseLine(r.season, m)), color: SOFT });
  if ((r.movedUses || []).length > mu.length) out.push({ text: `…and ${(r.movedUses || []).length - mu.length} more uses counted in season ${r.season} from the next season's start day`, color: SOFT });
  const nt = (r.notes || []).slice(0, 5);
  for (const n of nt) out.push({ text: cut(n), color: WARN });
  if ((r.notes || []).length > nt.length) out.push({ text: `…and ${(r.notes || []).length - nt.length} more teams without one person holding their role`, color: WARN });
  const br = r.breaches.slice(0, 8);
  for (const b of br) out.push({ text: cut(`Over the limit: ${b}`), color: DANGER });
  if (r.breaches.length > br.length) out.push({ text: `…and ${r.breaches.length - br.length} more over the limit`, color: DANGER });
  if (r.other.length) {
    const o = r.other.slice(0, 10).map((x) => `${x.name} x${x.lines}`);
    out.push({ text: cut(`Other (not in the store list): ${o.join(" · ")}${more(r.other.length, o.length)}`), color: SOFT });
  }
  if (r.mismatches.length) {
    const m = r.mismatches.slice(0, 6).map((x) => `${x.item} ${x.amount.toLocaleString("en-US")}`);
    out.push({ text: cut(`Price mismatch (counted as 1, marked *): ${m.join(" · ")}${more(r.mismatches.length, m.length)}`), color: WARN });
  }
  return out;
}

/** The chart's columns, group by group: every built-in item, plus a deleted one or one a league added only when this season has some of it. */
export function chartColumns(r: Report, catalog: Catalog = DEFAULT_CATALOG): CatalogItem[] {
  const counted = (key: string) => r.rows.some((x) => x.counts[key] || x.used?.[key] || x.held?.[key]);
  const shown = orderedItems(catalog).filter((i) => (!i.archived && i.holding === "ub") || counted(i.key));
  return catalog.groups.flatMap((g) => shown.filter((i) => i.group === g.key));
}

export async function renderStoreChart(o: StoreChartInput): Promise<ImageResponse> {
  const { report: r } = o;
  const catalog = o.catalog ?? DEFAULT_CATALOG;
  const cols = chartColumns(r, catalog);
  const W = 64 + W_BADGE + W_NAME + W_TEAM + cols.length * COL + W_OTHER + W_TICKETS;
  const lines = footerLines(r, Math.floor((W - 64) / 9));
  const teams = [...new Set(r.rows.map((x) => x.teamAbbr).filter((x): x is string => Boolean(x)))].map((a) => o.teams.get(a)).filter((t): t is Team => Boolean(t));
  const logos = new Map(await Promise.all(teams.map(async (t) => [t.abbr, await logoOf(t).catch(() => undefined)] as const)));
  const HEAD = 112, GROUP = 30, COLHEAD = 58, FOOT = lines.length ? lines.length * 28 + 24 : 16;
  const height = HEAD + GROUP + COLHEAD + Math.max(1, r.rows.length) * ROW + FOOT;
  const cell = (w: number, child: React.ReactNode, opts: { left?: boolean; bold?: boolean; color?: string; size?: number } = {}) => (
    <div style={{ width: w, display: "flex", justifyContent: opts.left ? "flex-start" : "center", alignItems: "center", fontSize: opts.size || 22, fontWeight: opts.bold ? 800 : 600, color: opts.color || INK, overflow: "hidden" }}>{child}</div>
  );
  const count = (key: string, row: Report["rows"][number], w: number) => {
    if (r.usesMode) {
      // used (big, red when over a limit) with what is still held beside it (small); a dot when neither
      const u = row.used?.[key] || 0, h = row.held?.[key] || 0;
      if (!u && !h) return <div key={key} style={{ width: w, display: "flex", justifyContent: "center", color: DIM, fontSize: 20 }}>·</div>;
      return (
        <div key={key} style={{ width: w, display: "flex", justifyContent: "center", alignItems: "center" }}>
          {u > 0 && <div style={{ display: "flex", minWidth: 32, justifyContent: "center", padding: "2px 6px", borderRadius: 6, backgroundColor: row.over.includes(key) ? OVER_BG : COUNT_BG, fontSize: 22, fontWeight: 800 }}>{u}</div>}
          {h > 0 && <div style={{ display: "flex", marginLeft: u > 0 ? 3 : 0, fontSize: 17, fontWeight: 700, color: SOFT }}>{`+${h}${row.mismatch.includes(key) ? "*" : ""}`}</div>}
        </div>
      );
    }
    const n = row.counts[key] || 0;
    if (!n) return <div key={key} style={{ width: w, display: "flex", justifyContent: "center", color: DIM, fontSize: 20 }}>·</div>;
    const over = row.over.includes(key);
    return (
      <div key={key} style={{ width: w, display: "flex", justifyContent: "center" }}>
        <div style={{ display: "flex", minWidth: 44, justifyContent: "center", padding: "2px 8px", borderRadius: 6, backgroundColor: over ? OVER_BG : COUNT_BG, fontSize: 22, fontWeight: 800 }}>{`${n}${row.mismatch.includes(key) ? "*" : ""}`}</div>
      </div>
    );
  };
  const node = (
    <div style={{ width: W, height, display: "flex", flexDirection: "column", backgroundColor: BG, color: INK, fontFamily: "Barlow Condensed" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", height: HEAD, padding: "0 32px", borderBottom: `2px solid ${LINE}`, backgroundImage: `linear-gradient(90deg, #1f7a4d44, ${PANEL} 60%)` }}>
        <div style={{ display: "flex", flexDirection: "column" }}>
          <span style={{ fontSize: 20, fontWeight: 700, color: SOFT, textTransform: "uppercase", letterSpacing: 1 }}>{`${o.leagueName} · ${r.usesMode ? "Store uses and holdings" : "Store purchases from the audit log"}`}</span>
          <span style={{ fontSize: 46, fontWeight: 800, lineHeight: 1.05, textTransform: "uppercase" }}>{`Season ${r.season} ${r.usesMode ? "store use" : "store purchases"}`}</span>
        </div>
        <div style={{ display: "flex", padding: "6px 16px", borderRadius: 6, backgroundColor: o.final ? COUNT_BG : "transparent", border: `2px solid ${o.final ? COUNT_BG : LINE}`, fontSize: 24, fontWeight: 800, textTransform: "uppercase", color: o.final ? INK : SOFT }}>
          {o.final ? "Final" : `Updated ${o.updated || ""}`}
        </div>
      </div>
      <div style={{ display: "flex", padding: "0 32px", height: GROUP, alignItems: "center", borderBottom: `1px solid ${LINE}` }}>
        <div style={{ width: W_BADGE + W_NAME + W_TEAM, display: "flex" }} />
        {catalog.groups.filter((g) => cols.some((c) => c.group === g.key)).map((g) => {
          const n = cols.filter((c) => c.group === g.key).length;
          return <div key={g.key} style={{ width: n * COL, height: GROUP, display: "flex", justifyContent: "center", alignItems: "center", borderLeft: `2px solid ${LINE}`, fontSize: 18, fontWeight: 800, color: SOFT, textTransform: "uppercase", letterSpacing: 1 }}>{g.label}</div>;
        })}
      </div>
      <div style={{ display: "flex", padding: "0 32px", height: COLHEAD, alignItems: "center", borderBottom: `2px solid ${LINE}` }}>
        <div style={{ width: W_BADGE, display: "flex" }} />
        <div style={{ width: W_NAME, display: "flex", fontSize: 18, fontWeight: 700, color: SOFT, textTransform: "uppercase" }}>Member</div>
        <div style={{ width: W_TEAM, display: "flex", justifyContent: "center", fontSize: 18, fontWeight: 700, color: SOFT, textTransform: "uppercase" }}>Team</div>
        {cols.map((c) => <div key={c.key} style={{ width: COL, display: "flex", justifyContent: "center", textAlign: "center", padding: "0 3px", fontSize: 16, lineHeight: 1.05, fontWeight: 700, color: SOFT, textTransform: "uppercase" }}>{c.label.length > 24 ? `${c.label.slice(0, 23)}…` : c.label}</div>)}
        <div style={{ width: W_OTHER, display: "flex", justifyContent: "center", fontSize: 16, fontWeight: 700, color: SOFT, textTransform: "uppercase" }}>Other</div>
        <div style={{ width: W_TICKETS, display: "flex", justifyContent: "center", textAlign: "center", fontSize: 16, lineHeight: 1.05, fontWeight: 700, color: SOFT, textTransform: "uppercase" }}>Tickets spent</div>
      </div>
      <div style={{ display: "flex", flexDirection: "column", padding: "0 32px" }}>
        {r.rows.length === 0 && <div style={{ display: "flex", height: ROW, alignItems: "center", color: SOFT, fontSize: 22 }}>No members yet.</div>}
        {r.rows.map((row, i) => {
          const team = row.teamAbbr ? o.teams.get(row.teamAbbr) : undefined;
          const bought = row.tickets > 0 || Object.values(row.used || {}).some((n) => n > 0);
          return (
            <div key={i} style={{ display: "flex", height: ROW, alignItems: "center", borderBottom: `1px solid ${LINE}`, backgroundColor: bought ? "#1f7a4d18" : "transparent" }}>
              {cell(W_BADGE, team ? <Badge t={team} logo={logos.get(team.abbr)} size={30} /> : "")}
              {cell(W_NAME, row.name || "Unknown member", { left: true, bold: true, color: bought ? INK : SOFT })}
              {cell(W_TEAM, row.teamAbbr || "—", { color: SOFT })}
              {cols.map((c) => count(c.key, row, COL))}
              {count(OTHER_KEY, row, W_OTHER)}
              {cell(W_TICKETS, row.tickets > 0 ? row.tickets.toLocaleString("en-US") : "·", { bold: row.tickets > 0, color: row.tickets > 0 ? INK : DIM })}
            </div>
          );
        })}
      </div>
      {lines.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", padding: "12px 32px 0", gap: 0 }}>
          {lines.map((l, i) => <div key={i} style={{ display: "flex", height: 28, fontSize: 19, fontWeight: 600, color: l.color }}>{l.text}</div>)}
        </div>
      )}
    </div>
  );
  return new ImageResponse(node, { width: W, height, fonts: await cardFonts() });
}
