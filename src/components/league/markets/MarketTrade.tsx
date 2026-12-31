"use client";
import type React from "react";
import Link from "next/link";
import { useMemo, useState } from "react";
import { prices, quoteBuy, type PriceIndex, MAX_BET_DOLLARS, MAX_BET_TICKETS } from "@/lib/league/marketTypes";
import { rulesForBook } from "@/lib/marketMode";
import type { SharedState } from "@/lib/marketStore";
import { Chance, Delta, MiniBadge, type TeamLite } from "./bits";
import type { BoardOutcome } from "./MarketsBoard";
import { PortfolioPanel } from "./PortfolioPanel";
import { money, sellValue, usePortfolio, type Side, isFutures } from "./usePortfolio";

export type TradeOutcome = BoardOutcome & { player?: number; color?: string; model?: number; net?: number; liq?: number };

export function MarketTrade({ slug, mkey, title, settled, closed, status, outcomes, hidden, teams, index, initialO, initialSide, shared, kickoff }: {
  slug: string; mkey: string; title: string; settled: boolean; closed?: boolean; status?: string; kickoff?: React.ReactNode; outcomes: TradeOutcome[]; hidden: number;
  teams: TeamLite[]; index: PriceIndex; initialO?: string; initialSide?: string; shared?: SharedState | null;
}) {
  const port = usePortfolio(slug, index, shared);
  const [busy, setBusy] = useState(false);
  const teamMap = useMemo(() => new Map(teams.map((t) => [t.id, t])), [teams]);
  const firstOpen = outcomes.find((o) => o.state === "open");
  const [sel, setSel] = useState<string | undefined>(outcomes.some((o) => o.id === initialO && o.state === "open") ? initialO : firstOpen?.id);
  const [side, setSide] = useState<Side>(initialSide === "no" ? "no" : "yes");
  const T = shared?.currency === "tickets";
  const B = shared?.currency === "chips"; // Option B: weekly chip balance (Nick, 2026-12-06)
  const W = T || B;                        // whole numbers
  const gid = Number(/^(?:game|props)-(\d+)/.exec(mkey)?.[1] || 0);
  const week = B ? shared?.prize?.weeks.find((w) => w.book === shared?.prize?.bookOfGame[gid]) : undefined;
  const pickMode = B && !gid;              // Option B season-long markets: picks, no stake
  const myPick = pickMode ? shared?.prize?.picks.find((p) => p.m === mkey) : undefined;
  const caps = shared?.caps;
  // Option B limits (/prizerules): room left on this game and on this player prop, from the viewer's open bets
  // playoff rounds scale the caps by the game's own week (rulesForBook)
  const base = B ? shared?.prize?.rules : undefined;
  const rules = base && week ? rulesForBook(base, week.book) : base;
  const isProp = mkey.startsWith("props-");
  const stakeOn = (f: (p: { m: string; o: string }) => boolean) => (shared?.positions || []).filter(f).reduce((a, p) => a + Math.max(0, p.cost), 0);
  const propGroup = (oid: string) => oid.split(":").slice(0, 2).join(":");
  const gameRoom = rules?.perGame && gid ? Math.max(0, rules.perGame - stakeOn((p) => p.m === `game-${gid}` || p.m === `props-${gid}`)) : Number.MAX_SAFE_INTEGER;
  const propRoom = rules?.perProp && isProp && sel ? Math.max(0, rules.perProp - stakeOn((p) => p.m === mkey && propGroup(p.o) === propGroup(sel))) : Number.MAX_SAFE_INTEGER;
  const maxBet = B ? Math.min(week?.cash ?? 10000, gameRoom, propRoom) : caps ? (caps.perBet ?? Number.MAX_SAFE_INTEGER) : T ? MAX_BET_TICKETS : MAX_BET_DOLLARS;
  const capNote = B ? [week ? `${week.title} balance` : "", rules?.minBet ? `min ${rules.minBet.toLocaleString("en-US")}` : "", rules?.perProp && isProp ? `max ${rules.perProp.toLocaleString("en-US")} per player prop` : "", rules?.perGame ? `max ${rules.perGame.toLocaleString("en-US")} per game` : ""].filter(Boolean).join(" · ") : [caps?.perBet != null || !caps ? `max ${T ? maxBet.toLocaleString("en-US") : `$${maxBet}`} per bet` : "", caps?.perUserWeek != null ? `${T ? caps.perUserWeek.toLocaleString("en-US") : `$${caps.perUserWeek}`} per week` : ""].filter(Boolean).join(" · ");
  const unit = shared?.unit ?? 1;
  const [amount, setAmount] = useState(W ? "1000" : "25");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [showAll, setShowAll] = useState(false);

  const o = outcomes.find((x) => x.id === sel);
  const pr = o ? prices(o) : null;
  const price = pr ? (side === "yes" ? pr.yes : pr.no) : 0;
  const dollars = Math.max(0, Number(amount) || 0);
  const cash = B ? (week?.cash ?? 0) : port.wallet?.cash ?? 0;
  // a balance that couldn't be read arrives as 0, which isn't theirs
  const noCash = !B && (T ? Boolean(port.balanceError) : port.holdingsFailed);
  // what the quote can spend: with no balance to hold it to, the amount typed (the bet itself checks)
  const afford = (T && port.needsLink) || noCash ? dollars : Math.min(dollars, cash);
  // shared mode: the price slides as you buy, so quote the whole order
  const eco = shared?.economy;
  const q0 = o && port.shared ? quoteBuy(o.model ?? o.p, o.net ?? 0, side, afford / unit, o.liq ?? undefined) : null;
  // the house's lowest price (e.g. 3%): long shots are sold at the floor
  const q = q0 && eco && q0.qty > 0 && q0.avg < eco.floor
    ? (() => { const n = Math.floor((afford / unit) / eco.floor + 1e-9); return { ...q0, qty: n, amount: n * eco.floor, avg: eco.floor }; })()
    : q0;
  const qty = q ? q.qty : price > 0 ? Math.floor((afford * 100) / price + 1e-9) : 0;
  const cost = q ? (W ? Math.ceil(q.amount * unit - 1e-6) : q.amount) : (qty * price) / 100;
  const fmt = port.fmt;
  const held = port.wallet?.positions.find((p) => p.m === mkey && p.o === sel && p.side === side);
  const heldValue = held && o ? sellValue(index, mkey, o.id, side, held.qty, held, unit, port.shared, shared?.economy?.cashoutFee ?? 0) : 0;

  const choose = (id: string, s: Side) => {
    setSel(id); setSide(s); setMsg(null);
    // phones: the ticket sits below the list, so bring it into view
    if (window.innerWidth < 960) requestAnimationFrame(() => document.querySelector(".mk-ticket")?.scrollIntoView({ behavior: "smooth", block: "center" }));
  };
  const run = async (f: () => Promise<{ ok: boolean; text: string }>) => {
    setBusy(true); setMsg(null);
    try { setMsg(await f()); } finally { setBusy(false); }
  };
  const doBuy = () => o && run(() => port.buy(mkey, o.id, side, dollars));
  const doSell = () => o && held && run(() => port.sell(mkey, o.id, side, held.qty));
  const doPick = () => o && run(() => port.pick(mkey, o.id));

  const list = showAll ? outcomes : outcomes.slice(0, 12);

  return (
    <div className="mk-layout detail">
      <div className="mk-main">
        <div className="panel mk-outcomes">
          <div className="mk-out-head"><span>Outcome</span><span>Chance</span><span className="mk-btns-h">{settled ? "Result" : closed ? "Closed" : "Buy"}</span></div>
          <ul className="mk-rows big">
            {list.map((x) => {
              const p = prices(x);
              const team = x.team ? teamMap.get(x.team) : undefined;
              const active = x.id === sel;
              return (
                <li key={x.id} className={`mk-row ${x.state}${active ? " active" : ""}`}>
                  {x.color && <span className="mk-swatch" style={{ background: x.color }} aria-hidden />}
                  {team ? <MiniBadge team={team} size={28} /> : <span className="mk-dot" aria-hidden />}
                  <span className="mk-row-label">
                    <span className="mk-row-name">{x.player ? <Link href={`/l/${slug}/players/${x.player}`}>{x.label}</Link> : x.label}</span>
                    {x.sub && <span className="mk-row-sub">{x.sub}</span>}
                  </span>
                  <span className="mk-row-chance"><Chance p={x.p} state={x.state} /><Delta p={x.p} prev={x.prev} state={x.state} /></span>
                  {x.state === "open" && !closed ? (
                    <span className="mk-btns">
                      <button type="button" className={`mk-btn yes${active && side === "yes" ? " on" : ""}`} onClick={() => choose(x.id, "yes")}>Yes {p.yes}%</button>
                      <button type="button" className={`mk-btn no${active && side === "no" ? " on" : ""}`} onClick={() => choose(x.id, "no")}>No {p.no}%</button>
                    </span>
                  ) : (
                    <span className="mk-btns"><span className={`mk-result ${x.state}`}>{x.state === "won" ? "Yes ✓" : x.state === "lost" ? "No" : "Closed"}</span></span>
                  )}
                </li>
              );
            })}
          </ul>
          {outcomes.length > 12 && <button type="button" className="mk-link-btn mk-more" onClick={() => setShowAll((s) => !s)}>{showAll ? "Show fewer" : `Show all ${outcomes.length}`}</button>}
          {hidden > 0 && <p className="hint small">{hidden} long shots that never reached 1% aren&apos;t listed.</p>}
        </div>
      </div>

      <div className="mk-side-col">
        {kickoff}
        {closed && !settled && !/^(game|props)-/.test(mkey) && <div className="panel mk-ticket"><p className="mk-msg err">{status || "Betting on this market is closed for now."}</p></div>}
        {closed && !settled && /^(game|props)-/.test(mkey) && <div className="panel mk-ticket"><p className="mk-msg err">Betting on this game is closed. Positions pay out when the result syncs.</p></div>}
        {pickMode && !settled && !closed && o && (
          <div className="panel mk-ticket" aria-label="Pick">
            <div className="mk-ticket-head">
              {o.team ? <MiniBadge team={teamMap.get(o.team)} size={30} /> : null}
              <div><strong>{o.label}</strong><div className="muted small">{title}</div></div>
            </div>
            <p className="small">In this league, season-long markets are <strong>picks</strong>: no balance needed. Your pick is recorded with today&apos;s odds (<strong>{Math.round(o.p * 100)}%</strong>) and the time; rewards for picks are decided later. Your latest pick counts.</p>
            {myPick && <p className="hint small">Your pick: <strong>{outcomes.find((x) => x.id === myPick.o)?.label ?? myPick.o}</strong> at {Math.round(myPick.price * 100)}% ({new Date(myPick.at).toLocaleDateString("en-US", { month: "short", day: "numeric" })}).</p>}
            {port.canTrade ? (
              <button type="button" className="btn mk-buy yes" disabled={busy || myPick?.o === o.id} onClick={doPick}>{busy ? "Saving…" : myPick?.o === o.id ? "Already your pick" : myPick ? `Change pick to ${o.label}` : `Pick ${o.label}`}</button>
            ) : <p className="mk-msg err">{port.why}</p>}
            {msg && <p className={`mk-msg ${msg.ok ? "ok" : "err"}`} role="status">{msg.text}</p>}
          </div>
        )}
        {!pickMode && !settled && !closed && o && pr && (
          <div className="panel mk-ticket" aria-label="Order ticket">
            <div className="mk-ticket-head">
              {o.team ? <MiniBadge team={teamMap.get(o.team)} size={30} /> : null}
              <div><strong>{o.label}</strong><div className="muted small">{title}</div></div>
            </div>
            <div className="mk-side-toggle" role="group" aria-label="Side">
              <button type="button" className={`mk-btn yes${side === "yes" ? " on" : ""}`} aria-pressed={side === "yes"} onClick={() => { setSide("yes"); setMsg(null); }}>Yes {pr.yes}%</button>
              <button type="button" className={`mk-btn no${side === "no" ? " on" : ""}`} aria-pressed={side === "no"} onClick={() => { setSide("no"); setMsg(null); }}>No {pr.no}%</button>
            </div>
            <label className="mk-amount">
              <span>Amount {capNote && <span className="muted small">({capNote})</span>}</span>
              <span className="mk-amount-input">{!W && <span>$</span>}<input inputMode="decimal" value={amount} onChange={(e) => { const v = e.target.value.replace(W ? /[^\d]/g : /[^\d.]/g, ""); setAmount(Number(v) > maxBet ? String(maxBet) : v); setMsg(null); }} aria-label={T ? "Tickets to spend" : B ? "Chips to spend" : "Dollars to spend"} />{W && <span className="mk-unit">{T ? "Tickets" : "chips"}</span>}</span>
            </label>
            <div className="mk-quick">
              {(B ? [100, 250, 500] : W ? [500, 1000, 2500] : [5, 10, 25]).map((n) => <button key={n} type="button" onClick={() => setAmount(String(Math.min(maxBet, (Number(amount) || 0) + n)))}>+{W ? n.toLocaleString("en-US") : `$${n}`}</button>)}
              {!noCash && <button type="button" onClick={() => setAmount(String(Math.floor(Math.min(cash, maxBet))))}>Max</button>}
            </div>
            <dl className="mk-ticket-sum">
              <div><dt>Contracts</dt><dd>{qty}</dd></div>
              {q && qty > 0 && <div><dt>Average price</dt><dd>{Math.round(q.avg * 1000) / 10}%</dd></div>}
              {q && qty > 0 && <div><dt>Yes price after</dt><dd>{Math.round(q.after * 100)}%</dd></div>}
              <div><dt>Cost</dt><dd>{fmt(cost)}</dd></div>
              <div><dt>Payout if {side === "yes" ? "Yes" : "No"}</dt><dd className="pos">{fmt(qty * unit - (eco ? Math.max(0, qty * unit - cost) * eco.cut : 0))}</dd></div>
              <div><dt>Profit if right</dt><dd className="pos">+{fmt((qty * unit - cost) * (1 - (eco?.cut ?? 0)))}</dd></div>
              {eco && eco.cut > 0 && qty > 0 && <div><dt>House cut</dt><dd className="muted">{Math.round(eco.cut * 100)}% of profit</dd></div>}
            </dl>
            {port.canTrade ? (
              <button type="button" className={`btn mk-buy ${side}`} disabled={!port.wallet || qty < 1 || busy} onClick={doBuy}>
                {busy ? "Placing…" : <>Buy {side === "yes" ? "Yes" : "No"}{qty ? ` · ${fmt(cost)}` : ""}</>}
              </button>
            ) : (
              <p className="mk-msg err">{port.why}</p>
            )}
            {held && port.canTrade && <button type="button" className="mk-link-btn mk-sell" disabled={busy} onClick={doSell}>{port.shared && isFutures(mkey) ? `Cash out your ${held.qty} ${side === "yes" ? "Yes" : "No"} for about ${fmt(heldValue)}` : `Cancel your ${held.qty} ${side === "yes" ? "Yes" : "No"} for a ${fmt(heldValue)} refund`}</button>}
            {msg && <p className={`mk-msg ${msg.ok ? "ok" : "err"}`} role="status">{msg.text}</p>}
            <p className="hint small">{B ? (week?.unknown === "balance" ? "Couldn't read your weekly balance just now. Reload to try again. " : `You have ${fmt(cash)} left in your ${week?.title ?? "weekly"} balance (profit turns into a Ticket prize). `) : T ? (port.needsLink ? "" : noCash ? "Couldn't check your Tickets balance just now; reload to try again. " : `You have ${fmt(cash)} free to bet. `) : noCash ? "Cash: —. Couldn't read it just now; reload to try again. " : `Cash: ${money(cash)}. `}Each contract pays {T ? "100 Tickets" : B ? "100 chips" : "$1"} if {side === "yes" ? `${o.label} hits` : `${o.label} misses`}.{port.shared ? (isFutures(mkey) ? " Buying moves the price for everyone, so big orders cost more per contract. Until it settles you can cash out at what the bet is worth then: more than you paid if the odds moved your way, less if not." : " Buying moves the price for everyone, so big orders cost more per contract. Until kickoff you can cancel for what you paid, or what the bet is worth then if that's less.") : ""}</p>
            {port.shared && o.model != null && Math.abs(o.model - o.p) >= 0.005 && <p className="hint small">Simulation says {Math.round(o.model * 100)}%; league bets have moved it to {Math.round(o.p * 100)}%.</p>}
          </div>
        )}
        <PortfolioPanel slug={slug} index={index} port={port} onlyMarket={mkey} />
      </div>
    </div>
  );
}
