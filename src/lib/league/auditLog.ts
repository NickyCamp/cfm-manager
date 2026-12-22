// The transaction-log rules (Nick, 2026-12-22): cuts, trades, signings and name changes, for user teams.
// Everything here is "review": waivers, admin permission and exceptions aren't in the data, so an admin
// decides. Each is listed only in the week (and offseason stage) the site first saw it, never in a later
// week's audit, and has an id that stays the same on every run so it can be posted exactly once.
// Pure; auditPlayers (audit.ts) runs it. Rules and numbers: rules.ts.
//
// What the log can't show: a move is dated by the sync that first saw it; practice-squad moves aren't
// logged; a cut and re-signing by the same team between two syncs leaves no trace.

import type { Finding, PlayerAuditExtras } from "./audit";
import { tradeKey, weekOrder, type LeagueHistory, type TradePicks, type TxEvent, type TxWeek } from "./history";
import { buildPickLedger, parsePickText, pickShort, type PickLedger, type PickStep } from "./picks";
import type { LeagueRules } from "./rules";
import { cycleOf, firstSignings, stageOf } from "./txStage";
import { DEV_LABEL, type LeagueData, type Team } from "./types";

const anyOn = (r: LeagueRules) => r.cuts.on || r.trades.on || r.signings.on || r.names.on || r.skillPoints.on;

/** One trade: its players' events, or an imported deal. */
type Trade = { id: string; wk: TxWeek; at: string | null; teams: number[]; players: TxEvent[]; hasPlayer: boolean };

function tradesIn(events: TxEvent[]): Trade[] {
  const out = new Map<string, Trade>();
  for (const e of events) {
    if (e.kind !== "trade") continue;
    const key = e.deal ? `deal:${weekOrder(e.wk)}:${JSON.stringify(e.deal)}` : e.at ? tradeKey(e) : `${weekOrder(e.wk)}:${tradeKey(e)}`;
    let t = out.get(key);
    if (!t) {
      // an imported deal can be picks only, which doesn't count toward the season limit
      const hasPlayer = !e.deal || Object.values(e.deal.got).some((items) => items.some((i) => i.name));
      t = { id: e.id, wk: e.wk, at: e.at, teams: (e.deal ? e.deal.teams : [e.from || 0, e.to || 0]).filter(Boolean), players: [], hasPlayer };
      out.set(key, t);
    }
    t.players.push(e);
    if (e.id < t.id) t.id = e.id;
  }
  return [...out.values()];
}

type Moment = { wk: TxWeek; at: string | null };
/** Seen in an earlier sync. */
const before = (a: Moment, b: Moment) => weekOrder(a.wk) < weekOrder(b.wk) || (weekOrder(a.wk) === weekOrder(b.wk) && String(a.at ?? "") < String(b.at ?? ""));
const inOrder = (a: Moment, b: Moment) => (before(a, b) ? -1 : before(b, a) ? 1 : 0);
const nth = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] || "th"}`;
const names = (list: TxEvent[]) => list.map((e) => e.name).join(", ");

export function logFindings(d: LeagueData, h: LeagueHistory | null, rules: LeagueRules, teamId: number | undefined, extras: PlayerAuditExtras) {
  const findings: Finding[] = [];
  const notes: string[] = [];
  if (!anyOn(rules)) return { findings, notes };
  const { cuts, trades, signings, skillPoints } = rules;
  if (skillPoints.on && skillPoints.limits.length) {
    notes.push("Unspent skill points aren't checked (needs data): the site doesn't get how many each player has.");
  }
  if (!cuts.on && !trades.on && !signings.on && !rules.names.on) return { findings, notes };
  if (!h) {
    notes.push("The transaction log isn't available, so cuts, trades, signings and name changes weren't checked.");
    return { findings, notes };
  }

  const teams = new Map<number, Team>(d.teams.map((t) => [t.id, t]));
  const abbr = (id: number) => teams.get(id)?.abbr ?? "?";
  /** A team the rules apply to (run by a user), and one that was asked about. */
  const checked = (id: number | undefined): id is number => Boolean(id && teams.get(id)?.user && (!teamId || id === teamId));
  const events = [...h.events].sort(inOrder);

  // "This week": the league week the latest sync is in. In the offseason, EA names every step alike, so the
  // re-sign stage and free agency onward (txStage.ts) are kept apart too.
  const signed = firstSignings(h);
  const { year, stage, week, title } = d.season;
  const resignNow = stage === 2 && stageOf({ wk: d.season, at: "9999" }, signed) === "resign";
  const isNow = (m: Moment) => m.wk.year === year && m.wk.stage === stage && m.wk.week === week
    && (stage !== 2 || (stageOf(m, signed) === "resign") === resignNow);
  const current = events.filter((e) => e.at && isNow(e));
  const season = (m: Moment) => cycleOf(m, signed);
  /** The same offseason step, as far as the data tells them apart. */
  const sameStep = (a: Moment, b: Moment) => a.wk.year === b.wk.year && a.wk.stage === b.wk.stage && a.wk.week === b.wk.week && a.wk.title === b.wk.title
    && (stageOf(a, signed) === "resign") === (stageOf(b, signed) === "resign");

  const add = (team: number, rule: string, id: string, text: string, players?: number[]) =>
    findings.push({ team, severity: "review", rule, text, once: true, id: `log:${id}`, ...(players?.length ? { players } : {}) });

  /** How he last got to `team` before `e`. */
  const arrival = (e: TxEvent, team: number) => events.filter((a) => a.p === e.p && (a.kind === "trade" || a.kind === "signed") && a.to === team && before(a, e)).pop();
  /** He left a team he'd been traded to this season: by trade or by being cut. */
  const flipped = (e: TxEvent, team: number) => {
    if (!trades.on || !trades.noFlip.on || !e.p) return;
    const got = arrival(e, team);
    if (got?.kind !== "trade" || season(got) !== season(e)) return;
    add(team, "Traded-for player moved on", `flip:${e.id}`,
      `${e.kind === "trade" ? "traded" : "cut"} ${e.name} (${e.pos}), who was traded for this season (${got.wk.title})`, [e.p]);
  };

  for (const e of current) {
    const from = e.from, to = e.to;

    // a contract that had already run out isn't a cut
    if (e.kind === "released" && checked(from) && !(e.before && e.before[1] <= 0)) {
      flipped(e, from);
      if (!cuts.on) continue;
      const elite = cuts.elite && e.dev >= 2;
      const star = cuts.elite ? " or a Superstar / X-Factor" : "";
      let why: string | null = null;
      if (e.wk.stage !== 1) {
        if (cuts.offseason.on && (e.ovr >= cuts.offseason.ovr || elite)) why = `in the offseason and preseason, cutting a player at ${cuts.offseason.ovr}+ OVR${star} needs permission`;
      } else if (e.wk.week < cuts.lastWeek) {
        if (cuts.season.on && (e.ovr >= cuts.season.ovr || elite)) why = `through Week ${cuts.lastWeek}, cutting a player at ${cuts.season.ovr}+ OVR${star} needs permission`;
      } else if (cuts.late.on) {
        why = elite ? `a Superstar / X-Factor can't be cut after Week ${cuts.lastWeek}` : `after Week ${cuts.lastWeek} every cut needs permission`;
      }
      if (!why) continue;
      const lastYear = e.wk.stage === 2 && e.before?.[1] === 1 ? " He was in his last contract year, so check it wasn't his deal running out." : "";
      add(from, "Cut needs permission", `cut:${e.id}`, `cut ${e.name} (${e.pos}, ${e.ovr} OVR, ${DEV_LABEL[e.dev] ?? "?"}) in ${e.wk.title}: ${why}.${lastYear}`, [e.p]);
    }

    if (e.kind === "trade" && checked(from)) flipped(e, from);

    if ((e.kind === "signed" || e.kind === "trade") && checked(to) && e.p) {
      if (e.kind === "signed" && signings.on && signings.resignCut.on) {
        // an offseason cut is off limits until the stage advances; any other cut for the rest of that season
        const cut = events.filter((c) => c.p === e.p && c.kind === "released" && c.from === to && before(c, e)).pop();
        if (cut && (cut.wk.stage === 2 ? sameStep(cut, e) : season(cut) === season(e))) {
          const p = d.players.find((x) => x.id === e.p);
          add(to, "Re-signed a cut player", `resign:${e.id}`, cut.wk.stage === 2
            ? `signed ${e.name} (${e.pos}), whom they cut in this same offseason stage; not allowed until the stage advances`
            : `signed ${e.name} (${e.pos}), whom they cut this season (${cut.wk.title}). Allowed only under the injury exception (signed and cut for an in-season injury, then another injury)${p?.injury ? "; he is injured now" : ""}`, [e.p]);
        }
      }
      if (trades.on && trades.reacquire.on && from !== to) {
        const gave = events.filter((t) => t.p === e.p && t.kind === "trade" && t.from === to && before(t, e)).pop();
        const traded = gave ? `whom they traded away (${gave.wk.year} ${gave.wk.title})` : "";
        // signing him once he's been cut: only barred until offseason free agency
        if (gave && e.kind === "signed" && season(gave) === season(e)) {
          add(to, "Traded player back too soon", `back:${e.id}`, `signed ${e.name} (${e.pos}), ${traded}; not allowed until offseason free agency`, [e.p]);
        }
        // trading for him: barred until after the next draft, or a later one a pick in that deal was for
        if (gave && e.kind === "trade") {
          const next = nextDraft(events, gave);
          const draft = Math.max(next, ...pickYears(gave, extras.tradePicks).map((y) => y - 1));
          if (beforeDraft(events, draft, e)) {
            add(to, "Traded player back too soon", `back:${e.id}`,
              `traded to get back ${e.name} (${e.pos}), ${traded}; not allowed until after the ${draft + 1} draft${draft > next ? " (a pick for it was in that deal)" : ""}`, [e.p]);
          }
        }
      }
    }
  }

  // ---------- trades as a whole ----------
  if (trades.on) {
    const all = tradesIn(events).sort(inOrder);
    for (const t of all) {
      if (!t.at || !isNow(t)) continue;
      for (const team of t.teams) {
        if (!checked(team)) continue;
        const sent = t.players.filter((e) => e.from === team), got = t.players.filter((e) => e.to === team);
        const what = `${sent.length ? `sent ${names(sent)}` : ""}${sent.length && got.length ? " and " : ""}${got.length ? `got ${names(got)}` : ""}` || "traded picks";
        const other = t.teams.filter((x) => x !== team).map(abbr).join(", ");
        const ids = t.players.map((e) => e.p).filter(Boolean);
        if (trades.window.on && t.wk.stage === 1 && t.wk.week >= trades.window.lastWeek) {
          add(team, "Trade window", `window:${t.id}:${abbr(team)}`, `traded with ${other} in ${t.wk.title} (${what}); trades are open from the offseason through Week ${trades.window.lastWeek}`, ids);
        }
        if (trades.seasonLimit.on && t.hasPlayer) {
          const cycle = season(t);
          const mine = all.filter((x) => x.hasPlayer && x.teams.includes(team) && season(x) === cycle);
          const no = mine.indexOf(t) + 1;
          if (no > trades.seasonLimit.max) {
            add(team, "Trades per season", `count:${t.id}:${abbr(team)}`, `${nth(no)} trade of the ${cycle} season, with ${other} (${what}); limit ${trades.seasonLimit.max}, picks-only trades not counted`, ids);
          }
        }
      }
    }
  }

  // ---------- 1st-round picks held ----------
  if (trades.on && trades.firstRounders.on) {
    let ledger: PickLedger | null = null;
    try {
      ledger = buildPickLedger({
        d, events: h.events,
        tradePicks: (extras.tradePicks ?? {}) as TradePicks,
        moves: Array.isArray(extras.pickMoves) ? extras.pickMoves : [],
      });
    } catch (e) {
      console.error("audit: couldn't work out pick ownership", (e as Error).message);
      notes.push("Draft pick ownership couldn't be worked out, so the 1st-round pick limit wasn't checked.");
    }
    if (ledger) {
      // A move recorded by hand has no league week. After the latest sync, it's this week's; before it, it
      // belongs to the week of the last logged sync before it was recorded.
      const thisWeek = (s: PickStep) => {
        if (s.wk) return isNow({ wk: s.wk, at: s.at });
        const at = Date.parse(s.at || "");
        if (!at) return false;
        if (at >= Date.parse(d.pulledAt)) return true;
        const seen = events.filter((e) => e.at && Date.parse(e.at) <= at).pop();
        return Boolean(seen && isNow(seen));
      };
      for (const team of d.teams.map((t) => t.id).filter(checked)) {
        for (const y of ledger.years) {
          const held = [...ledger.picks.values()].filter((p) => p.y === y && p.r === 1 && p.owner === team);
          if (held.length <= trades.firstRounders.max) continue;
          const got = held.flatMap((p) => p.trail.filter((s) => s.to === team)).filter(thisWeek).pop();
          if (!got) continue;
          add(team, "1st-round pick limit", `firsts:${y}:${abbr(team)}:${got.ref || got.at}`,
            `holds ${held.length} 1st-round picks in the ${y} draft (${held.map((p) => pickShort(p, team, d.teams)).join(", ")}); limit ${trades.firstRounders.max}`);
        }
      }
      notes.push("1st-round picks are counted from the pick trades recorded on the site; one that wasn't recorded isn't seen.");
    }
  }

  // ---------- free-agent signings in Preseason Week 1 ----------
  // Counted once the week is over, in Preseason Week 2: the ones a team still has then, so a CPU signing it
  // cut to make room doesn't count. A move made just before the advance is first seen by Week 2's first sync.
  if (signings.on && signings.preseason.on && stage === 0 && week === 0) notes.push("Preseason Week 1 signings are counted once the week is over.");
  if (signings.on && signings.preseason.on && stage === 0 && week === 1) {
    const inWeek = (e: TxEvent, w: number) => e.wk.year === year && e.wk.stage === 0 && e.wk.week === w;
    const firstAfter = events.find((e) => e.at && inWeek(e, 1))?.at;
    for (const team of d.teams.map((t) => t.id).filter(checked)) {
      const got = events.filter((e) => e.at && inWeek(e, 0) && e.kind === "signed" && !e.from && e.to === team);
      const kept = [...new Map(got.map((e) => [e.p || e.id, e])).values()].filter((s) => !events.some((x) =>
        s.p && x.p === s.p && x.from === team && (x.kind === "released" || x.kind === "trade") && before(s, x) && (inWeek(x, 0) || x.at === firstAfter)));
      if (kept.length <= signings.preseason.max) continue;
      add(team, "Preseason Week 1 signings", `preseason:${year}:${abbr(team)}`,
        `${kept.length} free agents signed in Preseason Week 1 and still on the roster after it (${names(kept)}); limit ${signings.preseason.max}, ones the CPU made included`, kept.map((e) => e.p).filter(Boolean));
    }
  }

  // ---------- names ----------
  if (rules.names.on) {
    const players = new Map(d.players.map((p) => [p.id, p]));
    const allowed: string[] = [];
    for (const r of h.renames || []) {
      const p = players.get(r.p);
      if (!p || !isNow(r) || !checked(p.team)) continue;
      // the store's Rookie Name item is the one exception; years pro goes up in the offseason
      const rookie = p.yearsPro <= (r.wk.stage === 2 ? 1 : 0);
      if (rookie && extras.rookieName?.has(r.p)) { allowed.push(`${r.from} → ${r.to}`); continue; }
      const why = !rookie ? "name changes aren't allowed (the store's Rookie Name item is only for rookies)"
        : extras.rookieName ? "no Rookie Name use found for him" : "the store records couldn't be read, so check his Rookie Name use";
      add(p.team, "Name changed", r.id, `${r.from} is now ${r.to} (${p.pos}); ${why}`, [r.p]);
    }
    if (allowed.length) notes.push(`Allowed by Rookie Name: ${allowed.join("; ")}.`);
  }

  notes.push(`Cuts, trades, signings and name changes are listed only in the week the site first saw them (now: ${title}). Practice-squad moves aren't logged.`);
  return { findings, notes };
}

// Drafts are named here by the league year of the offseason they're held in, so a pick for draft year N is
// made in offseason N - 1. A draft is seen when the site sees rookies arrive in that offseason.
const drafted = (events: TxEvent[], year: number, by: TxEvent) => events.some((e) => e.kind === "drafted" && e.wk.stage === 2 && e.wk.year === year && !before(by, e));
/** The first draft after `e`. */
const nextDraft = (events: TxEvent[], e: TxEvent) => (e.wk.stage === 2 && drafted(events, e.wk.year, e) ? e.wk.year + 1 : e.wk.year);
/** Is `e` before the draft of offseason `draft`? */
const beforeDraft = (events: TxEvent[], draft: number, e: TxEvent) =>
  e.wk.year < draft || (e.wk.year === draft && !(e.wk.stage === 2 && drafted(events, draft, e)));

/** The draft years of the picks in a trade, as far as they're recorded: an imported deal's own, else the
 *  ones added to the synced trade (settings.tradePicks). */
function pickYears(e: TxEvent, tradePicks: TradePicks | undefined): number[] {
  const year = (text: unknown) => (typeof text === "string" ? parsePickText(text) : null);
  if (e.deal) {
    // an imported pick with no year belongs to the draft after that season (picks.ts)
    return Object.values(e.deal.got).flatMap((items) => items.flatMap((i) => { const p = year(i.pick); return p ? [p.y ?? e.wk.year + 1] : []; }));
  }
  const got = tradePicks?.[tradeKey(e)];
  return got ? Object.values(got).flatMap((texts) => (Array.isArray(texts) ? texts : []).flatMap((t) => year(t)?.y ?? [])) : [];
}

/** The transaction-log rules in words, for describeRules. */
export function describeLogRules(r: LeagueRules): string[] {
  const out: string[] = [];
  const { cuts, trades, signings, skillPoints } = r;
  if (cuts.on) {
    const star = cuts.elite ? " or SS/XF" : "";
    const parts = [
      ...(cuts.offseason.on ? [`${cuts.offseason.ovr}+ OVR${star} in the offseason and preseason`] : []),
      ...(cuts.season.on ? [`${cuts.season.ovr}+ OVR${star} through Week ${cuts.lastWeek}`] : []),
      ...(cuts.late.on ? [`anyone after Week ${cuts.lastWeek}`] : []),
    ];
    if (parts.length) out.push(`Cuts that need permission: ${parts.join("; ")}.`);
  }
  if (trades.on) {
    const parts = [
      ...(trades.window.on ? [`offseason through Week ${trades.window.lastWeek}`] : []),
      ...(trades.seasonLimit.on ? [`${trades.seasonLimit.max} a season (picks-only don't count)`] : []),
      ...(trades.firstRounders.on ? [`at most ${trades.firstRounders.max} 1st-round picks in a draft`] : []),
      ...(trades.noFlip.on ? ["no trading or cutting a player traded for that season"] : []),
      ...(trades.reacquire.on ? ["no trading for a player traded away until after the draft (or a later one with a pick in the deal), or signing him before offseason free agency"] : []),
    ];
    if (parts.length) out.push(`Trades: ${parts.join("; ")}.`);
  }
  if (signings.on) {
    const parts = [
      ...(signings.resignCut.on ? ["no re-signing a player cut that season (an offseason cut: not until the stage advances)"] : []),
      ...(signings.preseason.on ? [`at most ${signings.preseason.max} from Preseason Week 1 still on the roster after it`] : []),
    ];
    if (parts.length) out.push(`Signings: ${parts.join("; ")}.`);
  }
  if (r.names.on) out.push("No player name changes, except a rookie renamed with the store's Rookie Name item.");
  if (skillPoints.on && skillPoints.limits.length) {
    out.push(`Unspent skill points (not checked, needs data): ${skillPoints.limits.map((l) => `from season ${l.season}, under ${l.points} entering Week ${l.week}`).join("; ")}.`);
  }
  return out;
}
