"use client";
// "Do this with the store" (Nick, 2026-12-16, store rebuild phase 3): the calculator's plan (rating increases and a dev trait change)
// as the store items it takes, what is held and what must be bought, the cost against the member's Tickets, and one button that
// buys and uses them in order for a player on the member's own team. Money only moves through the store's own buy and use routes
// (src/app/api/leagues/[slug]/store/...), one request at a time; this page never talks to UnbelievaBoat. The planning is pure
// (src/lib/store/plan.ts, tested); the server checks every use again and has the last word.
// A member who holds redeemed items that fit any step picks where every step comes from (src/lib/redemptions/calcPlan.ts, tested): a held
// store item, buying one, or a redeemed item, each by its own rules. Redeemed steps go through the redemption use route. What the panel
// shows and whether it can be run is worked out in src/lib/redemptions/calcPanel.ts (tested).
// An OTA's leftover points can go to a second player of the member's own team (the rules let one OTA be spread over two players, each
// with the OTA's own limit per rating): the member picks the player and the ratings, plan.ts splitLeftover places them on the OTAs.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "@/components/league/Toaster";
import { PlayerBlock, Problems, Sheet, addOf, fmt, newId, type Pick } from "@/components/league/store/StoreClient";
import { sendRun, stopSummary, unansweredBuy, unansweredGrant, unansweredUse, type RunStopped } from "@/lib/store/post";
import { calcPanel } from "@/lib/redemptions/calcPanel";
import type { SourceStep } from "@/lib/redemptions/calcPlan";
import { DEV_NAMES } from "@/lib/store/eligibility";
import { appliedText, hasApplied, type AppliedIncentives } from "@/lib/league/incentiveApplied";
import { openRun, perRatingText, runSignature, usableLeftover, type Run, type RunStep } from "@/lib/store/plan";
import { OTA_MAX_PLAYERS, RATING_NAMES } from "@/lib/store/catalogDoc/codes";
import { attributesOf, byKey, pointsEffect } from "@/lib/store/catalogDoc/lookup";
import type { CalcMine, CalcMineReply, CalcStore } from "@/lib/store/site";
import type { CalcPlayer } from "./ArchetypeTool";

type Store = NonNullable<CalcStore>;
type Props = { slug: string; store: Store; p: CalcPlayer; ratings: number[]; pos: string; dev: number; labels: Record<string, string>; christmasOn?: boolean;
  /** Incentive purchases applied to `ratings` in this visit (EML): the store would charge for those points too. */
  applied?: AppliedIncentives };

/** The ratings on screen include an incentive plan's points: said wherever the store is about to price them. */
function IncentiveWarning({ applied }: { applied?: AppliedIncentives }) {
  if (!applied || !hasApplied(applied)) return null;
  return <p className="notice ac-applied-warn" role="note">These ratings include points applied from an incentive plan ({appliedText(applied)}). The store would charge Tickets for them again.</p>;
}

/** Shown only with Store rules ticked. For a player who isn't the member's own there is no panel, at most a line saying why. */
export function StorePlan(props: Props) {
  if (!props.store.canAct) return props.store.note ? <><IncentiveWarning applied={props.applied} /><p className="muted small ac-store-note">{props.store.note}</p></> : null;
  return <Loader {...props} />;
}

// The member's own items and Tickets are asked for (from our own route, never UnbelievaBoat directly) when Store rules is ticked, not on
// every view of the calculator. Kept for 30 seconds, so ticking the box off and on doesn't ask again; a purchase or use clears it.
const CACHE_MS = 30_000;
const cache = new Map<string, { at: number; mine: CalcMine }>();

function Loader(props: Props) {
  const { slug, p, store } = props;
  const key = `${slug}:${store.viewer ?? ""}:${p.id}`; // per person: the next member to sign in on this browser never sees someone else's items
  const [mine, setMine] = useState<CalcMine | null>(() => { const c = cache.get(key); return c && Date.now() - c.at < CACHE_MS ? c.mine : null; });
  // stale: what is shown may be out of date (a purchase or use just happened, or the last ask failed): nothing can be bought or used from it
  const [stale, setStale] = useState(() => !cache.has(key));
  const [error, setError] = useState("");
  const [tick, setTick] = useState(0); // bumped to ask again
  const reload = useCallback(() => { cache.delete(key); setStale(true); setError(""); setTick((n) => n + 1); }, [key]);

  useEffect(() => {
    const c = cache.get(key);
    if (c && Date.now() - c.at < CACHE_MS) return;
    let live = true;
    (async () => {
      const res = await fetch(`/api/leagues/${slug}/store/calc?player=${p.id}`, { cache: "no-store" }).catch(() => null);
      const j = (await res?.json().catch(() => null)) as CalcMineReply | null;
      if (!live) return;
      if (res?.ok && j && j.ok) { cache.set(key, { at: Date.now(), mine: j.mine }); setMine(j.mine); setStale(false); setError(""); }
      else setError(j && !j.ok ? j.error : "Couldn't load your store data. Check your connection and try again.");
    })();
    return () => { live = false; };
  }, [key, slug, p.id, tick]);

  const failed = error ? (
    <div className="notice error" role="alert">
      <p style={{ margin: 0 }}>{error}</p>
      <div className="store-actions" style={{ marginTop: 8 }}><button type="button" className="btn btn-quiet" onClick={reload}>Try again</button></div>
    </div>
  ) : null;
  if (!mine) {
    return (
      <section className="panel ac-store" aria-busy={!error}>
        <h3 className="ac-h">Do this with the store</h3>
        <IncentiveWarning applied={props.applied} />
        {failed ?? <p className="muted small" style={{ margin: 0 }}>Loading your items and Tickets…</p>}
      </section>
    );
  }
  return <PlanBody {...props} mine={mine} stale={stale} failed={failed} reload={reload} />;
}

function PlanBody({ slug, store, mine, stale, failed, reload, p, ratings, pos, dev, labels, christmasOn = false, applied }: Props & { mine: CalcMine; stale: boolean; failed: React.ReactNode; reload: () => void }) {
  const [dlg, setDlg] = useState<{ run: Run; steps: RunStep[] } | null>(null);
  const runRef = useRef<Run | null>(null); // the run of the last tap, until it finishes
  const runCount = useRef(0);
  // the leftover on a second player: null while the option is closed, else who and which ratings
  const [other, setOther] = useState<Pick | null>(null);
  // where each step the member picks comes from, by what the step is (a step that changes is unpicked again); and the way out of
  // redeemed items altogether, offered when they changed which OTAs the plan is made of
  const [picks, setPicks] = useState<Record<string, string>>({});
  const [storeOnly, setStoreOnly] = useState(false);

  const calc = useMemo(
    () => calcPanel({ mine, p, ratings, dev, labels, season: store.season, cap: store.cap, christmasOn, other: other ? { id: other.id, add: addOf(other.rows) } : null, picks, storeShape: storeOnly, stale }),
    [mine, p, ratings, dev, labels, store.season, store.cap, christmasOn, other, picks, storeOnly, stale],
  );

  const { base, second, ota, devPlan, run, mixed, catalog, cost, blockers, empty, unpicked, canRun, effectiveCap } = calc;
  const buys = run.steps.filter((s) => s.buy);
  const storeSteps = run.steps.filter((s) => !s.grant);

  // each OTA's points, with the rating going from where it was to where it ends up (OTAs run in this order)
  const running: Record<string, number> = { ...mine.player.ratings };
  const runningSecond: Record<string, number> = { ...(second?.ratings ?? {}) };
  const line = (r: Record<string, number>, add: Record<string, number>) =>
    Object.entries(add).map(([a, n]) => { const from = r[a]; r[a] = (from ?? 0) + n; return `${RATING_NAMES[a] || a} +${n}${typeof from === "number" ? ` (${from} → ${from + n})` : ""}`; }).join(", ");
  const otaLines = mixed ? [] : ota.items.map((it) => ({ it, text: line(running, it.add), textSecond: it.second ? line(runningSecond, it.second.add) : "" }));
  const mixedLines = (mixed?.steps ?? []).map((s) => (s.shape.kind === "ota"
    ? { s, text: line(running, s.shape.add), textSecond: s.shape.second ? line(runningSecond, s.shape.second.add) : "" }
    : { s, text: `Dev trait ${DEV_NAMES[s.shape.from]} → ${DEV_NAMES[s.shape.to]}`, textSecond: "" }));

  // the leftover on another player: how many of the points that player can take (an OL-OTA's only go to linemen), and how many are still free
  const usable = second ? usableLeftover(base, second.pos, catalog) : base.leftover;
  const given = other ? other.rows.reduce((a, r) => a + (Number(r.pts) || 0), 0) : 0;
  const spare = base.items.filter((it) => it.leftover > 0).flatMap((it) => { const rule = pointsEffect(catalog, it.key); return rule && Math.min(OTA_MAX_PLAYERS, rule.maxPlayers) > 1 ? [{ it, rule }] : []; });
  const shareCodes = [...new Set(spare.flatMap((x) => attributesOf(x.rule, catalog)))];
  const sharePoints = spare.length ? Math.max(...spare.map((x) => x.rule.points)) : undefined;
  const limitText = perRatingText(spare.map((x) => ({ label: byKey(catalog, x.it.key)?.label ?? "", perAttribute: x.rule.perAttribute })));

  const canShare = spare.length > 0 && mine.teammates.length > 0 && !(mine.blocked && storeSteps.length);

  const open = () => {
    // the same plan again after a finished run is a new run with new request ids; after an unfinished one it is the same run (a retry)
    const next = openRun(runRef.current, runSignature(p.id, run.steps), run.steps.length, newId, runCount.current + 1);
    if (next !== runRef.current) runCount.current = next.n;
    runRef.current = next;
    setDlg({ run: next, steps: run.steps });
  };

  const notes: string[] = [];
  if (pos !== p.pos) notes.push(`A position change (${p.pos} to ${pos}) isn't something the store does; this plan covers ratings and dev trait only.`);
  if (calc.lowered.length) notes.push(`${calc.lowered.join(", ")} ${calc.lowered.length === 1 ? "is" : "are"} lowered in the plan; the store can't lower ratings.`);
  if (dev < p.dev) notes.push("The store can't lower a dev trait.");
  if (calc.covered > 0) notes.push(`${calc.covered} rating point${calc.covered === 1 ? " is" : "s are"} already covered by uses waiting for an admin to apply them in Madden.`);
  if (calc.devCovered) notes.push("The dev upgrade is already used and waiting for an admin to apply it.");
  if (Object.keys(mine.player.ratings).length === 0) notes.push("His ratings aren't in the league data yet (they arrive with the next sync), so an OTA can't be planned for him.");
  for (const w of devPlan?.warnings ?? []) notes.push(w);
  for (const x of mine.problems) notes.push(x);
  if (mine.redeemed && !mine.redeemed.ok) notes.push(mine.redeemed.error);
  if (calc.redeemedFailed) notes.push("Couldn't plan with your redeemed items, so this plan uses store items only. You can still use them on the Redeem page.");

  return (
    <section className="panel ac-store" aria-labelledby="ac-store-h">
      <h3 id="ac-store-h" className="ac-h">Do this with the store</h3>
      <IncentiveWarning applied={applied} />
      <p className="muted small" style={{ margin: "0 0 8px" }}>
        {p.n} is on your team. {christmasOn ? <>Christmas Bonus rules: no cap (ratings stop at 99, instead of season {store.season}&apos;s cap of {store.cap}).</> : <>Season {store.season}&apos;s cap is {store.cap}; {mixed ? "store OTAs" : "OTAs"} can&apos;t take a rating above it.</>}{" "}
        {mixed ? "Redeemed items go by the redemption rules instead. Pick where each step comes from:" : "What this plan needs, using what you already hold first:"}
      </p>
      {empty && <p className="ac-path-msg">{calc.covered > 0 || calc.devCovered ? "Nothing more to buy: what the plan needs is already used." : "Nothing to buy yet. Apply a path above or change some ratings, and the store items it takes show up here."}</p>}
      {mixed && (
        <ul className="sp-list">
          {mixedLines.map(({ s, text, textSecond }, i) => (
            <MixedStep key={calc.sigs[i]} step={s} index={i} name={p.n} text={text} textSecond={textSecond} onPick={(id) => setPicks((now) => ({ ...now, [calc.sigs[i]]: id }))} />
          ))}
        </ul>
      )}
      {(calc.swapped || storeOnly) && (
        <p style={{ margin: "0 0 12px" }}><button type="button" className="btn-link" onClick={() => setStoreOnly(!storeOnly)}>{storeOnly ? "Plan around my redeemed items" : "Plan the store's own OTAs"}</button></p>
      )}
      {!empty && !mixed && (
        <ul className="sp-list">
          {otaLines.map(({ it, text, textSecond }, i) => (
            <li key={`o${i}`}>
              <div className="sp-main"><strong>{it.label}</strong><span className="tag">{it.fromHeld ? "you hold it" : `buy ${fmt(it.price)}`}</span></div>
              {it.second ? (
                <>
                  <div className="small"><strong>{p.n}</strong>: {text}</div>
                  <div className="small"><strong>{it.second.name}</strong>: {textSecond}</div>
                </>
              ) : <div className="small">{text}</div>}
              <div className="small muted">{it.points + (it.second?.points ?? 0)} of {it.points + (it.second?.points ?? 0) + it.leftover} points used{it.leftover ? `, ${it.leftover} wasted` : ""}</div>
            </li>
          ))}
          {devPlan?.steps.map((s) => (
            <li key={`d${s.key}`}>
              <div className="sp-main"><strong>{s.label}</strong><span className="tag">{s.fromHeld ? "you hold it" : `buy ${fmt(s.price)}`}</span></div>
              <div className="small">Dev trait {DEV_NAMES[s.from]} → {DEV_NAMES[s.to]}</div>
            </li>
          ))}
        </ul>
      )}
      {!empty && canShare && (
        <div className="sp-split">
          {!other ? (
            <button type="button" className="btn-link" onClick={() => setOther({ id: "", rows: [] })}>Use the leftover on another player</button>
          ) : (
            <>
              <p className="muted small" style={{ margin: 0 }}>
                {base.leftover} point{base.leftover === 1 ? "" : "s"} would be wasted. Give them to another player on your team: {limitText}, and nothing goes above {christmasOn ? "99 (Christmas Bonus rules: no cap)" : mixed && effectiveCap === 99 ? "the cap of the item each step comes from" : `season ${store.season}'s cap of ${store.cap}`}.
                {second && usable < base.leftover ? ` ${base.leftover - usable} of them are on an OL-OTA, which only offensive linemen can use.` : ""}{" "}
                <strong className={given > usable ? "store-bad" : undefined}>{usable - given} left for {second ? second.name : "them"}.</strong>
              </p>
              <PlayerBlock index={1} pick={other} choices={mine.teammates} player={second} ota cap={effectiveCap} attributes={shareCodes} max={sharePoints}
                onChange={setOther} onRemove={() => setOther(null)} />
            </>
          )}
        </div>
      )}
      {!empty && (
        <dl className="store-sum">
          <div><dt>To buy</dt><dd>{unpicked ? (buys.length ? `${fmt(cost)} Tickets so far` : "Pick a source for each step") : buys.length ? `${fmt(cost)} Tickets` : "Nothing: you hold it all"}</dd></div>
          <div><dt>Your Tickets</dt><dd>{mine.balance == null ? "?" : buys.length && mine.balance >= cost ? `${fmt(mine.balance)} → ${fmt(mine.balance - cost)}` : fmt(mine.balance)}</dd></div>
          <div><dt>Wasted OTA points</dt><dd>{mixed ? (unpicked ? "?" : mixed.wasted) : ota.leftover}</dd></div>
        </dl>
      )}
      {failed}
      {stale && !failed && <p className="muted small" role="status" style={{ margin: "8px 0 0" }}>Updating your items and Tickets…</p>}
      {blockers.length > 0 && <ul className="store-fix">{blockers.map((b, i) => <li key={`${i}-${b}`}>{b}</li>)}</ul>}
      {notes.length > 0 && <ul className="sp-notes muted small">{notes.map((n, i) => <li key={`${i}-${n}`}>{n}</li>)}</ul>}
      {unpicked && <p className="muted small" style={{ margin: "8px 0 0" }}>Pick a source for each step to run this.</p>}
      {!empty && (
        <div className="store-actions">
          <button type="button" className="btn btn-primary" disabled={!canRun} onClick={open}>{buys.length ? "Buy and use" : "Use"}</button>
        </div>
      )}
      {dlg && <RunDialog key={dlg.run.n} applied={applied} slug={slug} viewer={store.viewer ?? ""} playerId={p.id} name={p.n} steps={dlg.steps} run={dlg.run} balance={mine.balance}
        onClose={() => setDlg(null)} onChanged={() => { setPicks({}); reload(); }} onFinished={() => { if (runRef.current === dlg.run) runRef.current = null; }} />}
    </section>
  );
}

/** One step of a plan with redeemed items in it: what it does, where it comes from and which rules that follows. */
function MixedStep({ step: s, index, name, text, textSecond, onPick }: { step: SourceStep; index: number; name: string; text: string; textSecond: string; onPick: (id: string) => void }) {
  const { shape, chosen } = s;
  const second = shape.kind === "ota" ? shape.second : undefined;
  const used = shape.kind === "ota" ? [shape.add, second?.add ?? {}].reduce((a, add) => a + Object.values(add).reduce((x, y) => x + y, 0), 0) : 0;
  return (
    <li>
      <div className="sp-main">
        <strong>{chosen?.label ?? (shape.kind === "ota" ? `${used} points` : shape.label)}</strong>
        <span className="tag">{s.deferred ? "later" : !chosen ? "pick a source" : chosen.type === "held" ? "you hold it" : chosen.type === "buy" ? `buy ${fmt(chosen.price)}` : "redeemed"}</span>
      </div>
      {second ? (
        <>
          <div className="small"><strong>{name}</strong>: {text}</div>
          <div className="small"><strong>{second.name}</strong>: {textSecond}</div>
        </>
      ) : <div className="small">{text}</div>}
      {chosen && shape.kind === "ota" && <div className="small muted">{used} of {chosen.points} points used{chosen.points > used ? `, ${chosen.points - used} wasted` : ""}</div>}
      {s.deferred && <div className="small muted">Not now: he can&apos;t take another dev upgrade until the redeemed one is applied.</div>}
      {!s.deferred && s.options.length > 0 && (
        <fieldset className="store-choice sp-source">
          <legend className="small">Where it comes from</legend>
          {s.options.map((o) => (
            <label key={o.id}>
              <input type="radio" name={`sp-source-${index}`} checked={chosen?.id === o.id} disabled={Boolean(o.disabled)} onChange={() => onPick(o.id)} />
              <span>{o.name}<span className="muted small sp-rules">{o.rules}{o.disabled ? `. ${o.disabled}` : ""}</span></span>
            </label>
          ))}
        </fieldset>
      )}
    </li>
  );
}

type Prog = "wait" | "buying" | "using" | "done";
const BOUGHT_TEXT = "That request was already sent, so it wasn't done again. Check your items and Tickets (they reload when you close this), then plan again.";
const LOST_TEXT = "No answer came back, so a step may or may not have gone through. Try again (nothing is charged or used twice), or close this to check your Tickets, items and \"Your uses\".";
const UNSURE_TEXT = "That step was already sent once, so it may have gone through. Check your items and Tickets (they reload when you close this), then plan again. Nothing more is sent from this screen.";

function RunDialog({ slug, viewer, playerId, name, steps, run, balance, onClose, onChanged, onFinished, applied }: {
  applied?: AppliedIncentives; slug: string; viewer: string; playerId: number; name: string; steps: RunStep[]; run: Run; balance: number | null; onClose: () => void; onChanged: () => void; onFinished: () => void;
}) {
  const [prog, setProg] = useState<Prog[]>(() => steps.map((_, i) => (run.done.has(i) ? "done" : "wait")));
  const [busy, setBusy] = useState(run.busy);
  const [stopped, setStopped] = useState<RunStopped | null>(null);
  const [finished, setFinished] = useState(false);
  const mark = (i: number, v: Prog) => setProg((a) => a.map((x, j) => (j === i ? v : x)));
  const buying = steps.filter((s, i) => s.buy && !run.bought.has(i));
  const toPay = buying.reduce((a, s) => a + s.price, 0);
  // a "duplicate" answer means this request id was sent before (a lost answer): the run can't go on from here
  const sent = stopped?.reply.code === "duplicate";
  const stuck = stopped != null && (stopped.reply.needsAdmin || sent);
  // a buy or use of one of these that never got an answer, from here, the store page or before a reload
  const unsure = !busy && !stuck && steps.some((s, i) => (s.buy && !run.bought.has(i) && unansweredBuy(slug, s.key, viewer) !== undefined) || (!run.done.has(i) && s.ubItemId !== null && unansweredUse(slug, s.ubItemId, viewer) !== undefined) || (!run.done.has(i) && s.grant !== undefined && unansweredGrant(slug, s.grant, viewer) !== undefined));
  // a price changed while this was open: the plan shows the old one, so it can only be closed (which loads the new one)
  const repriced = stopped?.reply.code === "price_changed";

  // the server found the player's dev trait moved: the same request would only be refused again
  const moved = stopped?.reply.code === "changed";
  // Tickets or items may have changed: ask for them again. (Closing is refused while a request is going through: Sheet's `locked`.)
  // a redeemed item refused may be used up, expired or over a limit by now
  const refusedGrant = stopped != null && !stopped.reply.lost && Boolean(steps[stopped.at]?.grant);
  const reloads = stuck || repriced || unsure || refusedGrant;
  const close = () => { if (run.bought.size || run.done.size || reloads) onChanged(); onClose(); };

  const go = async () => {
    if (run.busy) return;
    run.busy = true;
    setBusy(true); setStopped(null);
    const stop = await sendRun(slug, playerId, steps, run, mark, viewer);
    if (stop) {
      mark(stop.at, "wait");
      setStopped(stop); setBusy(false); run.busy = false;
      // that purchase is settled: the same plan made again later is a new run with new ids
      if (stop.buying && stop.reply.code === "duplicate") onFinished();
      return;
    }
    setBusy(false); run.busy = false; setFinished(true);
    onFinished(); // a finished run is never reused
    onChanged();
    toast("Done. An admin will apply it in Madden.");
  };

  const summary = stopped ? stopSummary(steps, run, stopped) : null;
  const started = run.bought.size > 0 || run.done.size > 0;
  const secondNames = [...new Set(steps.flatMap((s) => (s.second ? [s.second.name] : [])))];

  return (
    <Sheet title="Buy and use" locked={busy} onClose={close}>
      <IncentiveWarning applied={applied} />
      <p>
        {finished ? <>All done for <strong>{name}</strong>. An admin applies it in Madden.</>
          : <>These go on <strong>{name}</strong>{secondNames.length ? <> and <strong>{secondNames.join(", ")}</strong></> : null}, one at a time, in this order. Bought items are used right away. If one step fails, the rest are not done.</>}
      </p>
      <ol className="sp-steps">
        {steps.map((s, i) => (
          <li key={i} className={prog[i] === "done" ? "sp-done" : undefined}>
            <div className="sp-main">
              <strong>{s.label}</strong>
              <span className="small muted">{s.grant ? "use redeemed" : run.bought.has(i) || !s.buy ? "use" : `buy ${fmt(s.price)}, then use`}</span>
            </div>
            <div className="small">{s.add ? <>{s.second ? `${name}: ` : ""}{Object.entries(s.add).map(([a, n]) => `${a} +${n}`).join(", ")}</> : "dev trait up one step"}</div>
            {s.second && <div className="small">{s.second.name}: {Object.entries(s.second.add).map(([a, n]) => `${a} +${n}`).join(", ")}</div>}
            <div className="small muted" aria-live="polite">{prog[i] === "buying" ? "Buying…" : prog[i] === "using" ? "Using…" : prog[i] === "done" ? "Done" : stopped?.at === i ? "Stopped here" : finished ? "" : "Waiting"}</div>
          </li>
        ))}
      </ol>
      {!finished && (
        <dl className="store-sum">
          <div><dt>Tickets</dt><dd>{toPay ? `${fmt(toPay)}${balance != null && !started ? ` (you have ${fmt(balance)})` : ""}` : "Nothing more to buy"}</dd></div>
        </dl>
      )}
      {unsure && !(stopped && !stopped.reply.lost) && <div className="notice error store-err" role="alert"><p style={{ margin: 0 }}>{LOST_TEXT}</p></div>}
      {stopped && summary && (
        <>
          <Problems error={sent ? (stopped.buying ? BOUGHT_TEXT : UNSURE_TEXT) : stopped.reply.lost ? "" : stopped.reply.error} errors={sent ? [] : stopped.reply.errors} />
          <p className="small">
            Done so far: {summary.done.length ? summary.done.join(", ") : "nothing"}.{summary.boughtOnly.length ? ` Bought but not used yet: ${summary.boughtOnly.join(", ")} (it's in your items).` : ""}
            {summary.maybe ? ` ${summary.maybe} may have gone through: check ${stopped.buying ? "your items and Tickets" : "Your uses"}.` : ""}
            {summary.notDone.length ? ` Not done: ${summary.notDone.join(", ")}.` : ""}
            {stuck ? (sent ? "" : " Stop here and give an admin the request id above.") : repriced ? " Close this to see the new price." : moved ? " Close this to see the plan as it is now." : " Nothing is charged twice if you tap again."}
          </p>
        </>
      )}
      <p className="muted small">This can&apos;t be undone from the site.</p>
      <div className="store-actions">
        {!finished && !stuck && !repriced && !moved && <button type="button" className="btn btn-primary" disabled={busy} onClick={go}>{busy ? "Working…" : stopped ? "Try the rest again" : unsure ? "Try again" : toPay ? `Buy and use (${fmt(toPay)} Tickets)` : "Use"}</button>}
        <button type="button" className={finished || stuck || repriced || moved ? "btn btn-primary" : "btn btn-quiet"} disabled={busy} onClick={close}>{finished || reloads ? "Close" : "Cancel"}</button>
      </div>
    </Sheet>
  );
}
