// When in the year a move in the transaction log happened: the re-sign stage, free agency or the season, and
// which season it counts toward. Used by the position rules (audit.ts) and the transaction rules (auditLog.ts).

import type { LeagueHistory, TxEvent, TxWeek } from "./history";

/** Offseason step names, if EA ever sends them (today every offseason step is just "Offseason"). */
export const RESIGN_TITLE = /re-?sign|recap|retire|pro bowl|super bowl/i;
const OPEN_TITLE = /free agen|draft/i;

/**
 * For each offseason (by league year), the first sync that showed a free-agent signing. That takes a
 * player an EARLIER offseason sync saw without a team ("released" or "expired", and no signing since),
 * now "signed" (from 0) by a team other than the one he left. Anything less doesn't end the re-sign
 * stage: a signing in the offseason's first sync (Super Bowl week, CPU signings), one whose previous team
 * isn't known (practice squads leave no release), a re-signing, or a move off another team's practice
 * squad. A sync that changed nothing isn't in the log, so it can't count as the earlier one.
 */
export function firstSignings(h: LeagueHistory | null): Map<number, string> {
  const events = (h?.events || []).filter((e) => e.at);
  const syncs = new Map<number, string[]>(); // offseason sync times by league year
  for (const e of events) if (e.wk.stage === 2) (syncs.get(e.wk.year) || syncs.set(e.wk.year, []).get(e.wk.year)!).push(e.at!);
  const gone = (e: TxEvent) => e.kind === "released" || e.kind === "expired";
  const free = new Map<number, { from: number; at: string }>(); // players without a team: whom they left
  const first = new Map<number, string>();
  // by sync, and within a sync the cut before the signing
  for (const e of [...events].sort((a, b) => a.at!.localeCompare(b.at!) || Number(gone(b)) - Number(gone(a)))) {
    if (gone(e) && e.from) free.set(e.p, { from: e.from, at: e.at! });
    if (e.kind !== "signed" && e.kind !== "trade") continue;
    const was = free.get(e.p);
    free.delete(e.p);
    if (e.kind !== "signed" || e.from || !e.to || e.wk.stage !== 2 || first.has(e.wk.year) || !was || was.from === e.to) continue;
    if (syncs.get(e.wk.year)!.some((t) => t >= was.at && t < e.at!)) first.set(e.wk.year, e.at!);
  }
  return first;
}

/**
 * Where in the year a move was seen. With no re-sign rule (`signings` null) the offseason is one open
 * stretch. With one, the re-sign stage lasts until the offseason's first free-agent signing; a move first
 * seen in that same sync is "unknown", since the order can't be told (only an SS/XF who may be barred is
 * flagged for it).
 */
export function stageOf(e: { wk: TxWeek; at: string | null }, signings: Map<number, string> | null): "season" | "resign" | "open" | "unknown" {
  const w = e.wk;
  if (w.stage === 1) return "season";
  if (w.stage !== 2 || !signings) return "open";
  if (RESIGN_TITLE.test(w.title)) return "resign";
  if (OPEN_TITLE.test(w.title)) return "open";
  const first = signings.get(w.year);
  if (!first || String(e.at) < first) return "resign";
  return e.at === first ? "unknown" : "open";
}

/** Which season a trade counts toward, for the trade rules. After the Super Bowl it's a new season (Nick,
 *  2026-12-22): every offseason trade, the re-sign stage included, is the coming season's. */
export const tradeSeasonOf = (e: { wk: TxWeek }) => (e.wk.stage === 2 ? e.wk.year + 1 : e.wk.year);

/** Which season any other move counts toward (position changes, re-signing a cut player): free agency
 *  through the next re-sign stage. */
export function cycleOf(e: { wk: TxWeek; at: string | null }, signings: Map<number, string> | null) {
  const w = e.wk;
  if (w.stage !== 2) return w.year;
  // Offseason: the re-sign stage closes the season just played; free agency onward belongs to the coming
  // one. Without a re-sign rule, only EA's step name can say it's the re-sign stage.
  const closes = signings ? stageOf(e, signings) === "resign" : RESIGN_TITLE.test(w.title);
  return closes ? w.year : w.year + 1;
}
