/** @jsxRuntime automatic */
/** @jsxImportSource react */
// A playoff calculator scenario as a picture: the link preview Discord shows for a scenario link, and the page's
// download. Seeds 1-7 per conference as the /playoffs picture draws them, then the bracket once games in it are picked.
// No NFL logos: the link is public, and logos are for signed-in visitors.
import { ImageResponse } from "next/og";
import { decodeScenario, openGames, regularDone, scenarioPicture, type ScData, type ScTeam } from "../league/scenario";
import { appliedPicks, bracket, BRACKET_ROUNDS, type Bracket, type Slot } from "../league/scenarioBracket";
import type { Picture } from "../league/playoffs";
import { lineColor } from "../league/power";
import { cardFonts } from "./cardImage";
import { ConfHead, Foot, Header, PLAYOFF_LEGEND, SeedRow } from "./standingsImage";

const W = 1000;
const BG = "#070a14", PANEL = "#0d1324", LINE = "#222a44", INK = "#eceff8", SOFT = "#8a93b2", GOLD = "#ffd54a";
const PAD = 24, GAP = 16, HEAD = 132, FOOT = 74, CONF_H = 56, ROW = 58;
const SIDE = 42, MATCH = 2 * SIDE + 2, COL_HEAD = 44, MATCH_GAP = 12;
const BRACKET_H = 16 + CONF_H + COL_HEAD + 6 * (MATCH + MATCH_GAP);

/** What the picture says about the scenario, and the scenario itself. A link that no longer fits draws today's picture. */
export function scenarioView(data: ScData, code: string) {
  const link = code ? decodeScenario(data, code) : null;
  const picks = link?.ok ? link.picks : {};
  const pic = scenarioPicture(data, picks);
  const tree = bracket(data, pic, link?.ok ? link.bracket : {});
  const games = openGames(data).filter((g) => picks[g.id]).length;
  const rounds = Object.keys(appliedPicks(tree)).length;
  const said = [games && `${games} ${games === 1 ? "game" : "games"} picked`, rounds && `${rounds} playoff ${rounds === 1 ? "pick" : "picks"}`].filter(Boolean).join(" · ");
  const note = link && !link.ok ? "This link is out of date: today's picture" : said || "Nothing picked: today's picture";
  return { pic, tree: tree && (rounds > 0 || regularDone(data)) ? tree : null, note };
}

function Team({ slot, id, teams, seedOf, score }: { slot: Slot; id?: number; teams: Map<number, ScTeam>; seedOf: Map<number, number>; score?: number }) {
  const t = teams.get(id ?? 0), won = Boolean(id && slot.winner === id);
  return (
    <div style={{ display: "flex", alignItems: "center", height: SIDE, paddingRight: 10, backgroundColor: won ? GOLD : "transparent", color: won ? "#1a1406" : slot.winner ? SOFT : INK }}>
      <div style={{ width: 6, height: SIDE, marginRight: 8, backgroundColor: t ? lineColor(t) : LINE }} />
      <span style={{ display: "flex", width: 24, fontSize: 18, fontWeight: 700 }}>{id ? seedOf.get(id) ?? "" : ""}</span>
      <span style={{ display: "flex", flex: 1, fontSize: 27, fontWeight: 800 }}>{t ? t.abbr : "TBD"}</span>
      {score != null && <span style={{ display: "flex", fontSize: 24, fontWeight: 800 }}>{score}</span>}
    </div>
  );
}

function Rounds({ tree, teams }: { tree: Bracket; teams: Map<number, ScTeam> }) {
  const champ = teams.get(tree.slots[12]?.winner ?? 0);
  const width = Math.floor((W - 2 * PAD - 3 * GAP) / 4);
  return (
    <div style={{ display: "flex", flexDirection: "column", padding: `16px ${PAD}px 0` }}>
      <ConfHead name={champ ? `Champion: ${champ.name}` : "Bracket"} />
      <div style={{ display: "flex", gap: GAP }}>
        {BRACKET_ROUNDS.map((label, round) => (
          <div key={label} style={{ display: "flex", flexDirection: "column", width }}>
            <span style={{ display: "flex", height: COL_HEAD, fontSize: 21, fontWeight: 800, color: SOFT, textTransform: "uppercase" }}>{round === 2 ? "Conf. title" : label}</span>
            <div style={{ display: "flex", flexDirection: "column", justifyContent: "space-around", height: 6 * (MATCH + MATCH_GAP) }}>
              {tree.slots.filter((s) => s.round === round).map((s) => (
                <div key={s.key} style={{ display: "flex", flexDirection: "column", backgroundColor: PANEL, border: `1px solid ${LINE}`, borderRadius: 8, overflow: "hidden" }}>
                  <Team slot={s} id={s.away} teams={teams} seedOf={tree.seedOf} score={s.real?.f ? s.real.as : undefined} />
                  <Team slot={s} id={s.home} teams={teams} seedOf={tree.seedOf} score={s.real?.f ? s.real.hs : undefined} />
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function Seeds({ pic }: { pic: Picture }) {
  const confs = Object.entries(pic.conf);
  const width = Math.floor((W - 2 * PAD - GAP * (confs.length - 1)) / Math.max(1, confs.length));
  return (
    <div style={{ display: "flex", gap: GAP, padding: `20px ${PAD}px 0` }}>
      {confs.map(([conf, seeds]) => (
        <div key={conf} style={{ display: "flex", flexDirection: "column", width }}>
          <ConfHead name={conf} />
          <div style={{ display: "flex", flexDirection: "column", backgroundColor: PANEL, border: `1px solid ${LINE}`, borderRadius: 10, overflow: "hidden" }}>
            {seeds.slice(0, 7).map((s, i) => <SeedRow key={s.c.id} s={s} h={ROW} logos={new Map()} last={i === Math.min(7, seeds.length) - 1} />)}
          </div>
        </div>
      ))}
    </div>
  );
}

/** The picture's tree and height. Pure (no fonts, no network), so a test can look inside. */
export function scenarioNode(data: ScData, leagueName: string, code: string) {
  const { pic, tree, note } = scenarioView(data, code);
  const teams = new Map(data.teams.map((t) => [t.id, t]));
  const rows = Math.max(0, ...Object.values(pic.conf).map((s) => Math.min(7, s.length)));
  const height = HEAD + 20 + CONF_H + 12 + 4 + rows * ROW + (tree ? BRACKET_H : 0) + FOOT + 16;
  const node = (
    <div style={{ width: W, height, display: "flex", flexDirection: "column", backgroundColor: BG, color: INK, fontFamily: "Barlow Condensed" }}>
      <Header title="Playoff scenario" sub={`${leagueName} · ${data.year} · ${note}`} tint="#6d4dff44" />
      <Seeds pic={pic} />
      {tree && <Rounds tree={tree} teams={teams} />}
      <Foot text={PLAYOFF_LEGEND} />
    </div>
  );
  return { node, height };
}

export async function renderScenario(data: ScData, leagueName: string, code: string, cacheControl: string) {
  const { node, height } = scenarioNode(data, leagueName, code);
  return new ImageResponse(node, { width: W, height, fonts: await cardFonts(), headers: { "cache-control": cacheControl } });
}
