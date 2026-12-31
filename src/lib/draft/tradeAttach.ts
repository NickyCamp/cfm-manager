// A pick the tracker has with the wrong team because a synced trade was recorded without it (Nick, 2026-12-31): the
// admin picks the trade, and the pick is added to that trade's picks (settings.tradePicks), where the Transactions tab,
// the tracker, later drafts and the 1st-round limit all read it from. Pure.
import { tradeKey, type TradePicks, type TxEvent } from "../league/history";
import { buildPickLedger, parsePickText, pickId, teamFromText, type PickMove } from "../league/picks";
import type { LeagueData } from "../league/types";

const ORDINAL = ["", "1st", "2nd", "3rd", "4th", "5th", "6th", "7th"];
/** The same limit as the Transactions tab's editor (trade-picks route). */
const MAX_PER_SIDE = 10;

export type SyncedTrade = { key: string; teams: number[]; when: string; what: string };

const synced = (events: TxEvent[]) => {
  const out = new Map<string, TxEvent[]>();
  for (const e of events) if (e.kind === "trade" && !e.deal) out.set(tradeKey(e), [...(out.get(tradeKey(e)) || []), e]);
  return out;
};

/** The trades the syncs found, newest first, in words. */
export function syncedTrades(d: LeagueData, events: TxEvent[], tradePicks: TradePicks = {}, limit = 200): SyncedTrade[] {
  const abbr = (id: number) => d.teams.find((t) => t.id === id)?.abbr || "?";
  return [...synced(events)].sort((a, b) => (b[1][0].at || "").localeCompare(a[1][0].at || "")).slice(0, limit).map(([key, list]) => {
    const teams = [...new Set(list.flatMap((e) => [e.from || 0, e.to || 0]))].filter(Boolean);
    const { wk, at } = list[0];
    const date = at ? new Date(at).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "America/New_York" }) : "";
    const got = teams.map((t) => `${abbr(t)} got ${[...list.filter((e) => e.to === t).map((e) => `${e.pos} ${e.name}`), ...(tradePicks[key]?.[String(t)] || [])].join(", ") || "picks not listed"}`);
    return { key, teams, when: [`${wk.year} ${wk.title}`, date].filter(Boolean).join(", "), what: got.join("; ") };
  });
}

/** `o`'s pick of round `r` in the `y` draft goes to `to`, as part of the trade `trade`. */
export type Attach = { y: number; r: number; o: number; to: number; trade: string };
export type Attached = { ok: true; tradePicks: TradePicks; trades: string[] } | { ok: false; error: string };

export function attachPicks(i: { d: LeagueData; events: TxEvent[]; tradePicks: TradePicks; moves: PickMove[]; list: Attach[] }): Attached {
  const { d, events, moves, list } = i;
  const trades = synced(events);
  const abbr = (id: number) => d.teams.find((t) => t.id === id)?.abbr || "?";
  const ledger = (tradePicks: TradePicks) => buildPickLedger({ d, events, tradePicks, moves });
  const holder = (tradePicks: TradePicks, a: Attach) => ledger(tradePicks).picks.get(pickId(a.y, a.r, a.o))?.owner ?? a.o;
  const name = (a: Attach) => `${abbr(a.o)}'s ${a.y} ${ORDINAL[a.r]}`;
  const next: TradePicks = structuredClone(i.tradePicks);
  const changed = new Set<string>();
  const teams = new Set(d.teams.map((t) => t.id));
  const years = ledger(next).years;
  for (const a of list) {
    if (!years.includes(a.y) || !Number.isInteger(a.r) || a.r < 1 || a.r > 7 || !teams.has(a.o) || !teams.has(a.to)) return { ok: false, error: "One of the picks isn't valid. Reload the page." };
    const events_ = trades.get(a.trade);
    if (!events_) return { ok: false, error: "That trade isn't in the transaction log." };
    const from = holder(next, a);
    if (from === a.to) continue; // the tracker already has it there
    const pair = [events_[0].from || 0, events_[0].to || 0];
    if (!pair.includes(from) || !pair.includes(a.to)) return { ok: false, error: `That trade isn't between ${abbr(from)} and ${abbr(a.to)}.` };
    const side = (next[a.trade] ??= {});
    // the same pick listed the wrong way round on this trade is taken off
    side[from] = (side[from] || []).filter((text) => {
      const p = parsePickText(text);
      return !(p && p.y === a.y && p.r === a.r && (p.via ? teamFromText(d.teams, p.via) : a.to) === a.o);
    });
    if (!side[from].length) delete side[from];
    changed.add(a.trade);
    if (holder(next, a) === a.to) continue;
    const plain = `${a.y} ${ORDINAL[a.r]} round pick`, via = `${plain} (via ${abbr(a.o)})`;
    // the Transactions tab writes a team's own pick without "via"; named when that wouldn't find the right one
    const text = [...(a.o === from ? [plain] : []), via].find((t) => holder({ ...next, [a.trade]: { ...side, [a.to]: [...(side[a.to] || []), t] } }, a) === a.to);
    if (!text) return { ok: false, error: `${name(a)} wouldn't end up with ${abbr(a.to)} from that trade: a later recorded move takes it elsewhere.` };
    if ((side[a.to] || []).length >= MAX_PER_SIDE) return { ok: false, error: `That trade already lists ${MAX_PER_SIDE} picks for ${abbr(a.to)}.` };
    side[a.to] = [...(side[a.to] || []), text];
  }
  // one pick's change mustn't have undone another's
  const lost = list.find((a) => holder(next, a) !== a.to);
  if (lost) return { ok: false, error: `${name(lost)} wouldn't end up with ${abbr(lost.to)}: the picks chosen here get in each other's way.` };
  for (const key of changed) if (!Object.keys(next[key] ?? {}).length) delete next[key];
  return { ok: true, tradePicks: next, trades: [...changed] };
}
