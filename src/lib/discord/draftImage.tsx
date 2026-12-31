/** @jsxRuntime automatic */
/** @jsxImportSource react */
// #draftskips as pictures: one per round (7), every pick in order in two columns so it reads on a phone. Each row: the
// overall pick, the team that holds it ("via" the team whose pick it was), its user, and a mark: SKIP, SIM or CPU.
// Same dark style as /draftorder (draftOrderImage.tsx).
import { ImageResponse } from "next/og";
import type { Board, BoardRow, Mark } from "../draft/board";
import { checkedNote } from "../draft/numbers";
import { clockText } from "../draft/state";
import type { FileUpload } from "./api";
import { cardFonts } from "./cardImage";
import { draftSubtitle, type Logos, TRACKER_DOWN } from "./draftOrderImage";
import { logoOf } from "./matchupImage";
import type { Team } from "../league/types";

const W = 1000;
const BG = "#070a14", PANEL = "#0d1324", LINE = "#222a44", INK = "#eceff8", SOFT = "#8a93b2", GOLD = "#ffd54a";
const SKIP = "#ff7a85", SKIP_ROW = "#241019", SIM = "#ffb547";

const PAD = 24, GAP = 16, HEAD = 158, NOTE_H = 32, ROW = 62, FOOT = 54;
export const BOARD_FOOT = "SKIP: can't make it, the pick is simmed. SIM: the round is simmed. CPU: computer team, picks automatically.";

/** Only what the picture fonts can draw, cut to fit its column. */
export const fitName = (s: string, max = 15) => {
  const plain = s.replace(/[^\x20-\x7eÀ-ſ]/g, "").trim();
  return plain.length > max ? `${plain.slice(0, max - 1)}…` : plain;
};

function Badge({ t, logo }: { t: Team; logo?: string }) {
  if (logo) {
    // eslint-disable-next-line @next/next/no-img-element
    return <img src={logo} width={40} height={40} alt="" style={{ width: 40, height: 40, objectFit: "contain" }} />;
  }
  return <div style={{ width: 40, height: 40, borderRadius: 40, display: "flex", backgroundColor: t.primary, border: `3px solid ${t.secondary}` }} />;
}

function Chip({ mark }: { mark: Mark }) {
  if (!mark) return <div style={{ display: "flex", width: 66 }} />;
  const look = mark === "skip" ? { backgroundColor: SKIP, color: "#2a0a10", border: `2px solid ${SKIP}` }
    : mark === "sim" ? { backgroundColor: "transparent", color: SIM, border: `2px solid ${SIM}` }
      : { backgroundColor: "transparent", color: SOFT, border: `2px solid ${LINE}` };
  return (
    <div style={{ display: "flex", justifyContent: "center", width: 66, padding: "2px 0", borderRadius: 4, fontSize: 24, fontWeight: 800, ...look }}>{mark.toUpperCase()}</div>
  );
}

function Row({ row, logo }: { row: BoardRow; logo?: string }) {
  const traded = row.owner.id !== row.orig.id;
  return (
    <div style={{ display: "flex", alignItems: "center", height: ROW - 6, marginBottom: 6, padding: "0 10px", gap: 10, borderRadius: 4, backgroundColor: row.mark === "skip" ? SKIP_ROW : PANEL }}>
      <span style={{ display: "flex", justifyContent: "flex-end", width: 46, fontSize: 30, fontWeight: 700, color: SOFT }}>{row.pick ?? "-"}</span>
      <Badge t={row.owner} logo={logo} />
      <div style={{ display: "flex", flexDirection: "column", width: 82 }}>
        <span style={{ fontSize: 32, fontWeight: 800, lineHeight: 1 }}>{row.owner.abbr}</span>
        {traded && <span style={{ fontSize: 22, fontWeight: 700, color: GOLD, lineHeight: 1 }}>via {row.orig.abbr}</span>}
      </div>
      <span style={{ display: "flex", flex: 1, fontSize: 27, fontWeight: 600, color: row.mark === "cpu" || row.mark === "sim" ? SOFT : INK, overflow: "hidden", whiteSpace: "nowrap" }}>{row.mark === "cpu" ? "" : fitName(row.user)}</span>
      <Chip mark={row.mark} />
    </div>
  );
}

/** One round's picture as a node, and its height. Exported for tests. */
export function draftBoardNode(board: Board, round: number, leagueName: string, logos: Logos, when: string) {
  const rows = board.rounds[round - 1];
  const half = Math.ceil(rows.length / 2);
  const time = board.times[round - 1];
  const height = HEAD + (board.trackerDown ? NOTE_H : 0) + half * ROW + FOOT;
  const numbers = checkedNote(board.verified?.numbers, board.rounds.flat().length);
  const order = !board.verified ? draftSubtitle(board.realPlayoffs, board.throughWeek)
    : !numbers ? "Order checked by the admins"
      : Object.keys(board.verified.numbers!).length >= board.rounds.flat().length ? "Order checked against Madden" : "Order checked by the admins, some numbers from Madden";
  const sub = [when ? `Draft ${when}` : "Date not set", order].join(" · ");
  const node = (
    <div style={{ width: W, height, display: "flex", flexDirection: "column", backgroundColor: BG, color: INK, fontFamily: "Barlow Condensed" }}>
      <div style={{ display: "flex", flexDirection: "column", padding: `16px ${PAD}px 0`, height: HEAD }}>
        <span style={{ fontSize: 24, fontWeight: 700, color: SOFT, textTransform: "uppercase", letterSpacing: 2 }}>{leagueName} · {board.year} draft board</span>
        <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between" }}>
          <span style={{ fontSize: 62, fontWeight: 800, textTransform: "uppercase" }}>Round {round}</span>
          <span style={{ fontSize: 34, fontWeight: 800, color: time ? GOLD : SIM, textTransform: "uppercase" }}>{time ? `${clockText(time)} per pick` : "Simmed"}</span>
        </div>
        <span style={{ fontSize: 24, fontWeight: 600, color: SOFT }}>{sub}</span>
      </div>
      {board.trackerDown && <div style={{ display: "flex", height: NOTE_H, padding: `0 ${PAD}px`, fontSize: 24, fontWeight: 700, color: SKIP }}>{TRACKER_DOWN}</div>}
      <div style={{ display: "flex", gap: GAP, padding: `0 ${PAD}px`, height: half * ROW }}>
        {[rows.slice(0, half), rows.slice(half)].map((col, k) => (
          <div key={k} style={{ display: "flex", flexDirection: "column", width: (W - PAD * 2 - GAP) / 2 }}>
            {col.map((r) => <Row key={r.key} row={r} logo={logos.get(r.owner.id)} />)}
          </div>
        ))}
      </div>
      <div style={{ display: "flex", justifyContent: "center", alignItems: "center", height: FOOT, fontSize: 22, fontWeight: 600, color: SOFT }}>{BOARD_FOOT}</div>
    </div>
  );
  return { node, height };
}

export async function renderDraftRound(board: Board, round: number, leagueName: string, logos: Logos, when: string) {
  const { node, height } = draftBoardNode(board, round, leagueName, logos, when);
  return new ImageResponse(node, { width: W, height, fonts: await cardFonts() });
}

/** The seven pictures, to attach to one message. Throws when one can't be drawn: a board with a round missing isn't posted. */
export async function drawDraftBoard(board: Board, leagueName: string, when: string, logos?: Logos): Promise<FileUpload[]> {
  const teams = [...new Map(board.rounds.flat().map((r) => [r.owner.id, r.owner])).values()];
  const marks = logos ?? new Map(await Promise.all(teams.map(async (t) => [t.id, await logoOf(t)] as const)));
  const files: FileUpload[] = [];
  for (let round = 1; round <= board.rounds.length; round++) {
    const res = await renderDraftRound(board, round, leagueName, marks, when);
    const data = Buffer.from(await res.arrayBuffer());
    if (data.length < 1000) throw new Error(`draft board round ${round} came back empty`);
    files.push({ data, filename: `draftboard-r${round}.png`, contentType: "image/png" });
  }
  return files;
}
