// The store guide's pictures (#store-guide): the catalog, the OTA rules with the season caps, and the ratings an OTA can raise.
// Same look as the store-tracker chart (storeTrackerImage.tsx): dark ledger, Barlow Condensed, green plates, a header strip.
// 1000 px wide with text of 20 px and up, so a picture stays readable when Discord shrinks it on a phone. Everything shown comes
// from the StoreInfo built from the rules (src/lib/store/info.ts), so the pictures change when a price or a rule does.
import type { ReactElement, ReactNode } from "react";
import { ImageResponse } from "next/og";
import { uncappedNote, type InfoPart, type StoreInfo } from "../store/info";
import { cardFonts } from "./cardImage";

const BG = "#070a14", PANEL = "#0d1324", LINE = "#222a44", INK = "#eceff8", SOFT = "#8a93b2";
const GREEN = "#1f7a4d", RED = "#8a2230", DANGER = "#ff7a85";
export const INFO_W = 1000;
const PAD = 32, HEAD = 112;

/** What each picture is called in its header. */
export const INFO_TITLES: Record<Exclude<InfoPart, "rules">, string> = { catalog: "Store catalog", ota: "OTA rules", ratings: "Ratings an OTA can raise" };

const num = (n: number) => n.toLocaleString("en-US");
const flex = (style: Record<string, unknown>, children?: ReactNode, key?: string | number) => <div key={key} style={{ display: "flex", ...style }}>{children}</div>;

function frame(o: { title: string; leagueName: string; badge?: string; height: number; body: ReactNode }): ReactElement {
  return (
    <div style={{ width: INFO_W, height: o.height, display: "flex", flexDirection: "column", backgroundColor: BG, color: INK, fontFamily: "Barlow Condensed" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", height: HEAD, padding: `0 ${PAD}px`, borderBottom: `2px solid ${LINE}`, backgroundImage: `linear-gradient(90deg, ${GREEN}44, ${PANEL} 60%)` }}>
        <div style={{ display: "flex", flexDirection: "column" }}>
          <span style={{ fontSize: 22, fontWeight: 700, color: SOFT, textTransform: "uppercase", letterSpacing: 1 }}>{`${o.leagueName} · Store guide`}</span>
          <span style={{ fontSize: 46, fontWeight: 800, lineHeight: 1.05, textTransform: "uppercase" }}>{o.title}</span>
        </div>
        {o.badge && <div style={{ display: "flex", padding: "6px 16px", borderRadius: 6, border: `2px solid ${LINE}`, fontSize: 26, fontWeight: 800, textTransform: "uppercase", color: SOFT }}>{o.badge}</div>}
      </div>
      {o.body}
    </div>
  );
}

const section = (label: string, h = 44) => flex({ height: h, padding: `0 ${PAD}px`, alignItems: "center", backgroundColor: PANEL, borderBottom: `1px solid ${LINE}`, fontSize: 24, fontWeight: 800, color: SOFT, textTransform: "uppercase", letterSpacing: 1 }, label);

// ---------- the catalog ----------
/** Rows have a fixed height, so a league's own long name or description is cut to one line. */
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
const CAT_ROW = 74, CAT_COL = 44;
const C_PRICE = 130, C_LIMIT = 286;

function catalog(info: StoreInfo, leagueName: string): { node: ReactElement; height: number } {
  const groupHeads = info.groups.length, rows = info.groups.reduce((n, g) => n + g.items.length, 0);
  const FOOT = 64;
  const height = HEAD + CAT_COL + groupHeads * 44 + rows * CAT_ROW + FOOT;
  const head = (w: number | undefined, label: string, right = false) => flex({ ...(w ? { width: w } : { flex: 1 }), justifyContent: right ? "flex-end" : "flex-start", fontSize: 22, fontWeight: 700, color: SOFT, textTransform: "uppercase" }, label);
  const body = (
    <div style={{ display: "flex", flexDirection: "column" }}>
      {flex({ height: CAT_COL, padding: `0 ${PAD}px`, alignItems: "center", borderBottom: `2px solid ${LINE}` }, [head(undefined, "Item"), head(C_PRICE, "Price", true), flex({ width: C_LIMIT, paddingLeft: 28 }, head(undefined, "Limit"))])}
      {info.groups.map((g) => (
        <div key={g.key} style={{ display: "flex", flexDirection: "column" }}>
          {section(g.label)}
          {g.items.map((it) => (
            <div key={it.key} style={{ display: "flex", height: CAT_ROW, padding: `0 ${PAD}px`, alignItems: "center", borderBottom: `1px solid ${LINE}` }}>
              <div style={{ display: "flex", flex: 1, flexDirection: "column", overflow: "hidden" }}>
                <span style={{ fontSize: 32, fontWeight: 800, lineHeight: 1.1 }}>{clip(it.label, 34)}</span>
                <span style={{ fontSize: 23, fontWeight: 600, color: SOFT, lineHeight: 1.15 }}>{clip(it.effect, 54)}</span>
              </div>
              <div style={{ display: "flex", width: C_PRICE, justifyContent: "flex-end", fontSize: 32, fontWeight: 800 }}>{num(it.price)}</div>
              <div style={{ display: "flex", width: C_LIMIT, flexDirection: "column", paddingLeft: 28, overflow: "hidden" }}>
                <span style={{ fontSize: 26, fontWeight: 800, lineHeight: 1.1, color: it.limit.main === "No limit" ? SOFT : INK }}>{it.limit.main}</span>
                {it.limit.sub && <span style={{ fontSize: 20, fontWeight: 600, color: SOFT, lineHeight: 1.15 }}>{it.limit.sub}</span>}
              </div>
            </div>
          ))}
        </div>
      ))}
      {flex({ height: FOOT, padding: `0 ${PAD}px`, alignItems: "center", fontSize: 22, fontWeight: 600, color: SOFT }, info.rules.some((r) => r.includes("**bought**")) ? "Prices are in Tickets. Limits are per member, counted on uses unless they say bought." : "Prices are in Tickets. Limits are per member, counted on uses.")}
    </div>
  );
  return { height, node: frame({ title: INFO_TITLES.catalog, leagueName, badge: info.season >= 1 ? `Season ${info.season}` : undefined, height, body }) };
}

// ---------- the OTA rules ----------
const O_ROW = 70;
function ota(info: StoreInfo, leagueName: string): { node: ReactElement; height: number } {
  const W_ITEM = 250, W_PRICE = 120, W_PTS = 110, W_PER = 150;
  const lastCap = info.caps[info.caps.length - 1];
  const TILE_H = 132, NOTE = 112;
  const uncappedText = uncappedNote(info.ota);
  const height = HEAD + 44 + 44 + info.ota.length * O_ROW + NOTE + 44 + TILE_H + 28 + 84;
  const th = (w: number | undefined, label: string, right = false) => flex({ ...(w ? { width: w } : { flex: 1 }), justifyContent: right ? "flex-end" : "flex-start", fontSize: 22, fontWeight: 700, color: SOFT, textTransform: "uppercase" }, label);
  const body = (
    <div style={{ display: "flex", flexDirection: "column" }}>
      {section(info.ota.length === 4 ? "The four OTAs" : "OTAs")}
      {flex({ height: 44, padding: `0 ${PAD}px`, alignItems: "center", borderBottom: `2px solid ${LINE}` }, [th(W_ITEM, "OTA"), th(W_PRICE, "Price", true), th(W_PTS, "Points", true), th(W_PER, "Per rating", true), flex({ flex: 1, paddingLeft: 28 }, th(undefined, "Who"))])}
      {info.ota.map((o) => (
        <div key={o.key} style={{ display: "flex", height: O_ROW, padding: `0 ${PAD}px`, alignItems: "center", borderBottom: `1px solid ${LINE}` }}>
          <div style={{ display: "flex", width: W_ITEM, fontSize: o.label.length > 15 ? 24 : 32, lineHeight: 1.1, fontWeight: 800 }}>{clip(o.label, 34)}</div>
          <div style={{ display: "flex", width: W_PRICE, justifyContent: "flex-end", fontSize: 30, fontWeight: 800 }}>{num(o.price)}</div>
          <div style={{ display: "flex", width: W_PTS, justifyContent: "flex-end", fontSize: 30, fontWeight: 800 }}>{o.points}</div>
          <div style={{ display: "flex", width: W_PER, justifyContent: "flex-end", fontSize: 30, fontWeight: 800, color: o.perRating == null ? SOFT : INK }}>{o.perRating == null ? "No cap" : `+${o.perRating}`}</div>
          <div style={{ display: "flex", flex: 1, paddingLeft: 28, flexDirection: "column", overflow: "hidden" }}>
            <span style={{ fontSize: 26, fontWeight: 800, lineHeight: 1.1 }}>{o.olOnly ? "Offensive line only" : o.who ?? "Any position"}</span>
            {o.olOnly && <span style={{ fontSize: 20, fontWeight: 600, color: SOFT, lineHeight: 1.15 }}>{o.who ? `${info.olPositions.join(", ")} · ${o.who}` : info.olPositions.join(", ")}</span>}
          </div>
        </div>
      ))}
      <div style={{ display: "flex", flexDirection: "column", height: NOTE, padding: "14px 32px 0", fontSize: 25, fontWeight: 600, color: INK, lineHeight: 1.25 }}>
        <span>{info.otaMaxPlayers > 1 ? `One OTA can be split across ${info.otaMaxPlayers} players; the per-rating cap applies to each of them.` : "An OTA goes on one player."}</span>
        <span style={{ color: SOFT }}>{`Points go to the ratings on the next card.${uncappedText}`}</span>
      </div>
      {section("Highest an OTA can take a rating")}
      <div style={{ display: "flex", height: TILE_H, padding: "16px 32px 0", gap: 12 }}>
        {info.caps.map((c) => (
          <div key={c.season} style={{ display: "flex", flex: 1, flexDirection: "column", alignItems: "center", justifyContent: "center", height: TILE_H - 16, borderRadius: 8, border: `2px solid ${c.current ? GREEN : LINE}`, backgroundColor: c.current ? GREEN : "transparent" }}>
            <span style={{ fontSize: 22, fontWeight: 700, textTransform: "uppercase", color: c.current ? INK : SOFT }}>{`Season ${c.season}${c.season === lastCap.season ? "+" : ""}`}</span>
            <span style={{ fontSize: 58, fontWeight: 800, lineHeight: 1 }}>{c.cap}</span>
          </div>
        ))}
      </div>
      <div style={{ display: "flex", flexDirection: "column", height: 112, padding: "16px 32px 0", fontSize: 24, fontWeight: 600, color: SOFT, lineHeight: 1.25 }}>
        <span>{info.season >= 1 ? `It is season ${info.season}: the green card is today's cap.` : "No season has started yet."}</span>
        <span>{`A rating plus the points can't go over the cap. The last cap holds from season ${lastCap.season} on.`}</span>
      </div>
    </div>
  );
  return { height, node: frame({ title: INFO_TITLES.ota, leagueName, badge: info.season >= 1 ? `Season ${info.season}` : undefined, height, body }) };
}

// ---------- the ratings ----------
const R_ROW = 46, R_COLS = 3;
function ratings(info: StoreInfo, leagueName: string): { node: ReactElement; height: number } {
  const per = Math.ceil(info.allowed.length / R_COLS), exRows = Math.ceil(info.excluded.length / R_COLS);
  const cols = (items: { code: string; name: string }[], n: number, off: boolean) => (
    <div style={{ display: "flex", padding: `10px ${PAD}px` }}>
      {Array.from({ length: R_COLS }, (_, c) => (
        <div key={c} style={{ display: "flex", flex: 1, flexDirection: "column" }}>
          {items.slice(c * n, c * n + n).map((a) => (
            <div key={a.code} style={{ display: "flex", height: R_ROW, alignItems: "center", overflow: "hidden" }}>
              <div style={{ display: "flex", width: 68, justifyContent: "center", padding: "1px 0", marginRight: 10, borderRadius: 6, backgroundColor: off ? RED : GREEN, fontSize: 26, fontWeight: 800 }}>{a.code}</div>
              <span style={{ fontSize: 24, fontWeight: 600, color: off ? DANGER : INK, textDecoration: off ? "line-through" : "none", whiteSpace: "nowrap" }}>{a.name}</span>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
  const FOOT = 64;
  const height = HEAD + 44 + per * R_ROW + 20 + 44 + exRows * R_ROW + 20 + FOOT;
  const body = (
    <div style={{ display: "flex", flexDirection: "column" }}>
      {section(`Allowed: ${info.allowed.length} ratings`)}
      {cols(info.allowed, per, false)}
      {section("Not allowed")}
      {cols(info.excluded, exRows, true)}
      {flex({ height: FOOT, padding: `0 ${PAD}px`, alignItems: "center", fontSize: 22, fontWeight: 600, color: SOFT }, info.ratingsFoot)}
    </div>
  );
  return { height, node: frame({ title: INFO_TITLES.ratings, leagueName, height, body }) };
}

/** A picture's layout: the tree and the height Satori needs up front. */
export function storeInfoLayout(part: Exclude<InfoPart, "rules">, info: StoreInfo, leagueName: string): { node: ReactElement; height: number } {
  return part === "catalog" ? catalog(info, leagueName) : part === "ota" ? ota(info, leagueName) : ratings(info, leagueName);
}

export async function renderStoreInfo(part: Exclude<InfoPart, "rules">, info: StoreInfo, leagueName: string): Promise<ImageResponse> {
  const { node, height } = storeInfoLayout(part, info, leagueName);
  return new ImageResponse(node, { width: INFO_W, height, fonts: await cardFonts() });
}
