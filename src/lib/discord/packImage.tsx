/** @jsxRuntime automatic */
/** @jsxImportSource react */
// A pack's cards side by side as one PNG, for /pack. Drawn by the interactions route (attached to the reply) and,
// as the fallback link, by /api/discord/pack; both go through packPicture (pictures.ts) so the picture is the same.
import { ImageResponse } from "next/og";
import type { CardLayout } from "../league/cardLayout";
import type { LeagueData, Player } from "../league/types";
import { cardProps } from "../league/cardProps";
import { cardFonts, cardNode, preloadOvrArt, withLogo, xfGems } from "./cardImage";

const W = 300, GAP = 16, PAD = 20;

/** Draws the cards. `arts`, `layouts` (by player id) and `frames` (each card's border image, if any) are loaded by the caller. */
export async function renderPack(
  slug: string, d: LeagueData, players: Player[],
  arts: { art?: string; cutout: boolean }[], layouts: Map<number, CardLayout>, frames: (string | undefined)[],
) {
  const n = players.length;
  await Promise.all([xfGems(), preloadOvrArt(players.map((p) => ({ ovr: p.ovr, pos: p.pos })))]);
  const props = await Promise.all(players.map((p, i) => withLogo({ ...cardProps(d, slug, p, d.teams.find((t) => t.id === p.team)), layout: layouts.get(p.id), frameArt: frames[i] })));
  return new ImageResponse(
    (
      <div style={{ display: "flex", gap: GAP, padding: PAD, backgroundColor: "#070a14", width: n * W + (n - 1) * GAP + 2 * PAD, height: Math.round(W * 1.4) + 2 * PAD }}>
        {players.map((p, i) => (
          <div key={p.id} style={{ display: "flex" }}>
            {cardNode(props[i], arts[i].art, arts[i].cutout, W)}
          </div>
        ))}
      </div>
    ),
    {
      width: n * W + (n - 1) * GAP + 2 * PAD,
      height: Math.round(W * 1.4) + 2 * PAD,
      fonts: await cardFonts(),
      headers: { "cache-control": "public, max-age=3600, s-maxage=3600" },
    },
  );
}
