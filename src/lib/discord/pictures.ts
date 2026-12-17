// Pictures for the bot: one place that draws a picture from data the caller already loaded, so a command's reply
// (drawn while the command is handled, then attached to the message as a file) and the signed image route
// (/api/discord/<name>, the fallback link) draw the same thing.
//
// Why files: a linked picture makes Discord fetch our image route in the background, and in a big league that
// fetch is slow (each route reloads the whole league), so Discord showed the picture and then dropped it
// (2026-12-15, EML). A picture attached to the message can't go missing that way.
import type { FileUpload } from "./api";
import type { CardLayout } from "../league/cardLayout";
import type { Game, LeagueData, Player } from "../league/types";
import { leagueAuditRules, loadCycleLeagueSources } from "../league/load";
import { getRivalries } from "../league/rivalry-load";
import { matchupRivalry } from "../league/matchupRivalry";
import { cardArtData, cardFramePath } from "../cardArtStore";
import { leagueCardLayouts } from "../cardLayoutStore";
import { cardArtFor } from "./cardArtLoad";
import { cardFrameData, renderCard } from "./cardImage";
import { cardBackProps, cardProps } from "../league/cardProps";
import { loadPickLedger } from "../league/pickLedgerLoad";
import { roundHolders } from "../league/picks";
import { nextDraftYear } from "../league/derive";
import { renderDraftOrder } from "./draftOrderImage";
import { renderMatchup } from "./matchupImage";
import { renderPack } from "./packImage";
import { matchupImageUrl } from "./cardLink";

/** What drawing a picture reads beyond the league data itself (storage and the database). A property, so tests can swap it. */
export const sources = {
  rivalries: (slug: string) => getRivalries(slug),
  cardArt: (slug: string, p: Player) => cardArtFor(slug, p),
  cardLayouts: (slug: string): Promise<Map<number, CardLayout>> => leagueCardLayouts(slug),
  cardFrameUpload: (slug: string, playerId: number) => cardArtData(slug, playerId, cardFramePath),
  auditRules: (slug: string) => leagueAuditRules(slug),
  cycleSources: (slug: string, d: LeagueData) => loadCycleLeagueSources(slug, d),
  pickLedger: (slug: string, d: LeagueData, settings?: Record<string, unknown> | null) => loadPickLedger(slug, d, settings),
};

/**
 * Draws a picture and returns it as a file to attach (embed image: `attachment://<filename>`), or undefined when it
 * can't be drawn: the caller then keeps the signed image link. Never throws.
 */
export async function drawPng(draw: () => Promise<Response>, filename: string): Promise<FileUpload | undefined> {
  try {
    const res = await draw();
    const data = Buffer.from(await res.arrayBuffer());
    if (data.length < 1000) throw new Error(`picture came back empty (${data.length} bytes)`);
    return { data, filename, contentType: "image/png" };
  } catch (e) {
    console.error(`${filename} picture failed`, e);
    return undefined;
  }
}

/** The embed image URL for a picture: the attached file when it was drawn, else the signed link. */
export const attached = (file: FileUpload | undefined, link: () => string) => (file ? `attachment://${file.filename}` : link());

/**
 * The /tws picture for a game (the matchup chart, or the box score for a finished game) with the user vs user strip.
 * `riv`: the rivalry data when the caller has it (undefined: load it; null: no strip). No data, no strip: the picture still draws.
 */
export async function matchupPicture(slug: string, d: LeagueData, g: Game, leagueName: string, riv?: Awaited<ReturnType<typeof getRivalries>>) {
  const away = d.teams.find((t) => t.id === g.away), home = d.teams.find((t) => t.id === g.home);
  if (!away || !home) throw new Error(`game ${g.id} has no teams`);
  if (riv === undefined) riv = await sources.rivalries(slug).catch(() => null);
  let strip = null;
  try { strip = riv ? matchupRivalry(riv, g, away, home, d.teams) : null; } catch { /* the picture still draws without the strip */ }
  return renderMatchup(d, g, away, home, leagueName, strip);
}

/** A player's card: the front, or front and back side by side ("both"). Reads his art, the league's card layouts and any uploaded border. */
export async function cardPicture(slug: string, d: LeagueData, p: Player, side: "front" | "both") {
  const [{ art, cutout }, layouts] = await Promise.all([sources.cardArt(slug, p), sources.cardLayouts(slug)]);
  const layout = layouts.get(p.id);
  const frameArt = await cardFrameData(layout, () => sources.cardFrameUpload(slug, p.id));
  const props = { ...cardProps(d, slug, p, d.teams.find((t) => t.id === p.team)), ...(side === "both" ? cardBackProps(d, p) : {}), layout, frameArt };
  return renderCard(props, art, cutout, side);
}

/** A pack's cards side by side. */
export async function packPicture(slug: string, d: LeagueData, players: Player[]) {
  if (!players.length) throw new Error("no cards in the pack");
  const [arts, layouts] = await Promise.all([Promise.all(players.map((p) => sources.cardArt(slug, p))), sources.cardLayouts(slug)]);
  const frames = await Promise.all(players.map((p) => cardFrameData(layouts.get(p.id), () => sources.cardFrameUpload(slug, p.id))));
  return renderPack(slug, d, players, arts, layouts, frames);
}

/** The audit rules and cycle sources the /playabilityrec model reads (same for the reply and the route). Each is optional: a failed load means defaults. */
export async function abilityRecInputs(slug: string, d: LeagueData) {
  const [rules, cycleSources] = await Promise.all([
    sources.auditRules(slug).catch(() => undefined),
    sources.cycleSources(slug, d).catch(() => undefined),
  ]);
  return { rules, cycleSources };
}

/**
 * The matchup picture for a game-channel post (the opening message, and the box score once the game is final), drawn here
 * so the post carries it as a file: `files` to upload with the message, `image` for the embed (attachment://matchup-<game>.png,
 * or the signed link when drawing failed, and then `files` is empty), `link` for the signed link itself (what to send when Discord refuses
 * the upload: see dcWithFiles). `riv`: load it once per pass and hand it in.
 * Edits of a post must send these files again (a PATCH with files replaces the old attachment) or `attachments: []`
 * when there are none, so the message never points at a file it no longer has.
 */
export async function gamePicture(slug: string, d: LeagueData, g: Game, o: { appUrl: string; leagueName?: string; riv?: Awaited<ReturnType<typeof getRivalries>> }): Promise<{ files: FileUpload[]; image: string; link: () => string }> {
  const file = await drawPng(() => matchupPicture(slug, d, g, o.leagueName || slug.toUpperCase(), o.riv), `matchup-${g.id}.png`);
  const link = () => matchupImageUrl(o.appUrl, slug, g.id, d.pulledAt);
  return { files: file ? [file] : [], image: attached(file, link), link };
}

/**
 * Who holds each team's round-1 pick in the next draft (the site's Draft page year): the pick tracker's ledger
 * (picks.ts), the same source as the Draft page's "Held by" and /picks. null when the ledger can't be trusted (no trade log, or a
 * failed load): the picture still draws, with no pick shown as traded and a note saying so.
 */
export async function draftOrderOwners(lg: { slug: string; settings?: Record<string, unknown> | null }, d: LeagueData): Promise<Map<number, number> | null> {
  const ledger = await sources.pickLedger(lg.slug, d, lg.settings).catch((e) => { console.error("draft order pick ledger failed", e); return null; });
  return ledger ? roundHolders(ledger, nextDraftYear(d), 1, d.teams) : null;
}

/** The /draftorder picture: round 1 of the next draft (the site's Draft page order) with each traded pick under its new holder. */
export async function draftOrderPicture(lg: { slug: string; name: string; settings?: Record<string, unknown> }, d: LeagueData, owners?: Map<number, number> | null) {
  return renderDraftOrder(d, lg.name, owners === undefined ? await draftOrderOwners(lg, d) : owners);
}
