"use client";
// "Do this with the store" (Nick, 2026-12-16, store rebuild phase 3): the calculator's plan (rating increases and a dev trait change)
// as the store items it takes, what is held and what must be bought, the cost against the member's Tickets, and one button that
// buys and uses them in order for a player on the member's own team. Money only moves through the store's own buy and use routes
// (src/app/api/leagues/[slug]/store/...), one request at a time; this page never talks to UnbelievaBoat. The planning is pure
// (src/lib/store/plan.ts, tested); the server checks every use again and has the last word.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { RATING_KEYS } from "@/lib/league/ratings";
import { toast } from "@/components/league/Toaster";
import { Problems, Sheet, fmt, newId, post, type Reply } from "@/components/league/store/StoreClient";
import { DEV_NAMES } from "@/lib/store/eligibility";
import { DEV_CAP_ITEMS } from "@/lib/store/items";
import { heldCounts, increasesFromRatings, openRun, planDev, planOtas, runSignature, runSteps, type Run, type RunStep } from "@/lib/store/plan";
import { OTA_ATTRIBUTES } from "@/lib/store/rules";
import type { CalcMine, CalcMineReply, CalcStore } from "@/lib/store/site";
import type { CalcPlayer } from "./ArchetypeTool";

type Store = NonNullable<CalcStore>;
type Props = { slug: string; store: Store; p: CalcPlayer; ratings: number[]; pos: string; dev: number; labels: Record<string, string> };

/** Shown only with Store rules ticked. For a player who isn't the member's own there is no panel, at most a line saying why. */
export function StorePlan(props: Props) {
  if (!props.store.canAct) return props.store.note ? <p className="muted small ac-store-note">{props.store.note}</p> : null;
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
        {failed ?? <p className="muted small" style={{ margin: 0 }}>Loading your items and Tickets…</p>}
      </section>
    );
  }
  return <PlanBody {...props} mine={mine} stale={stale} failed={failed} reload={reload} />;
}

function PlanBody({ slug, store, mine, stale, failed, reload, p, ratings, pos, dev, labels }: Props & { mine: CalcMine; stale: boolean; failed: React.ReactNode; reload: () => void }) {
  const [dlg, setDlg] = useState<{ run: Run; steps: RunStep[] } | null>(null);
  const runRef = useRef<Run | null>(null); // the run of the last tap, until it finishes
  const runCount = useRef(0);

  const calc = useMemo(() => {
    const { increases, lowered, covered } = increasesFromRatings({ keys: RATING_KEYS, target: ratings, original: p.ratings, current: mine.player.ratings, labels });
    const held = heldCounts(mine.held);
    const ota = planOtas({ position: p.pos, ratings: mine.player.ratings, increases, season: store.season, held });
    // SS/XF upgrades are limited per season; on a season's first day the server may count one in the season before, so it isn't judged here
    const limit = mine.limits.find((l) => l.keys.includes(DEV_CAP_ITEMS[0]));
    const capLeft = limit && !mine.startDay ? Math.max(0, limit.limit - limit.used) : null;
    const wantDev = dev > p.dev ? Math.max(dev, mine.player.dev) : null;
    const devPlan = wantDev != null ? planDev({ player: mine.player, to: wantDev, held, capLeft, startDay: mine.startDay }) : null;
    const run = runSteps(ota.items, devPlan?.steps || [], mine.held, mine.ubIds);
    return { ota, devPlan, run, lowered, covered, devCovered: dev > p.dev && dev <= mine.player.dev };
  }, [ratings, p, mine, store.season, dev, labels]);

  const { ota, devPlan, run } = calc;
  const cost = ota.cost + (devPlan?.cost ?? 0);
  const buys = run.steps.filter((s) => s.buy);
  const blockers: string[] = [];
  if (mine.blocked) blockers.push("A previous store request of yours needs an admin before you can buy or use again. Ask an admin to check the \"Needs an admin\" list on the Store page.");
  blockers.push(...ota.blockers, ...(devPlan?.blockers ?? []));
  for (const n of ota.notFromStore) blockers.push(`${n.attr} +${n.points}: ${n.reason}. Take it out of the plan to buy the rest.`);
  if (run.missing.length) blockers.push(`${run.missing.join(", ")} ${run.missing.length === 1 ? "isn't" : "aren't"} in UnbelievaBoat's store yet. Ask an admin to add ${run.missing.length === 1 ? "it" : "them"}.`);
  if (!mine.blocked && run.steps.length && !mine.useReady) blockers.push("Using items from the site isn't switched on yet.");
  if (!mine.blocked && buys.length && !mine.buyReady) blockers.push(mine.needsAccess ? "UnbelievaBoat hasn't given the app access to inventories yet, so nothing can be bought from here." : "Buying isn't available right now.");
  if (buys.length && mine.balance != null && mine.balance < cost) blockers.push(`You need ${fmt(cost - mine.balance)} more Tickets (this costs ${fmt(cost)}, you have ${fmt(mine.balance)}).`);
  if (buys.length && mine.balance == null) blockers.push("Couldn't read your Tickets, so a purchase can't be checked.");

  const empty = run.steps.length === 0;
  const canRun = !empty && blockers.length === 0 && !stale; // not while the items and Tickets shown are out of date

  // each OTA's points, with the rating going from where it was to where it ends up (OTAs run in this order)
  const running: Record<string, number> = { ...mine.player.ratings };
  const otaLines = ota.items.map((it) => ({
    it,
    text: Object.entries(it.add).map(([a, n]) => { const from = running[a]; running[a] = (from ?? 0) + n; return `${OTA_ATTRIBUTES[a] || a} +${n}${typeof from === "number" ? ` (${from} → ${from + n})` : ""}`; }).join(", "),
  }));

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

  return (
    <section className="panel ac-store" aria-labelledby="ac-store-h">
      <h3 id="ac-store-h" className="ac-h">Do this with the store</h3>
      <p className="muted small" style={{ margin: "0 0 8px" }}>
        {p.n} is on your team. Season {store.season}&apos;s cap is {store.cap}; OTAs can&apos;t take a rating above it. What this plan needs, using what you already hold first:
      </p>
      {empty && <p className="ac-path-msg">{calc.covered > 0 || calc.devCovered ? "Nothing more to buy: what the plan needs is already used." : "Nothing to buy yet. Apply a path above or change some ratings, and the store items it takes show up here."}</p>}
      {!empty && (
        <ul className="sp-list">
          {otaLines.map(({ it, text }, i) => (
            <li key={`o${i}`}>
              <div className="sp-main"><strong>{it.label}</strong><span className="tag">{it.fromHeld ? "you hold it" : `buy ${fmt(it.price)}`}</span></div>
              <div className="small">{text}</div>
              <div className="small muted">{it.points} of {it.points + it.leftover} points used{it.leftover ? `, ${it.leftover} wasted` : ""}</div>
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
      {!empty && (
        <dl className="store-sum">
          <div><dt>To buy</dt><dd>{buys.length ? `${fmt(cost)} Tickets` : "Nothing: you hold it all"}</dd></div>
          <div><dt>Your Tickets</dt><dd>{mine.balance == null ? "?" : buys.length && mine.balance >= cost ? `${fmt(mine.balance)} → ${fmt(mine.balance - cost)}` : fmt(mine.balance)}</dd></div>
          <div><dt>Wasted OTA points</dt><dd>{ota.leftover}</dd></div>
        </dl>
      )}
      {failed}
      {stale && !failed && <p className="muted small" role="status" style={{ margin: "8px 0 0" }}>Updating your items and Tickets…</p>}
      {blockers.length > 0 && <ul className="store-fix">{blockers.map((b, i) => <li key={`${i}-${b}`}>{b}</li>)}</ul>}
      {notes.length > 0 && <ul className="sp-notes muted small">{notes.map((n, i) => <li key={`${i}-${n}`}>{n}</li>)}</ul>}
      {!empty && (
        <div className="store-actions">
          <button type="button" className="btn btn-primary" disabled={!canRun} onClick={open}>{buys.length ? "Buy and use" : "Use"}</button>
        </div>
      )}
      {dlg && <RunDialog key={dlg.run.n} slug={slug} playerId={p.id} name={p.n} steps={dlg.steps} run={dlg.run} balance={mine.balance}
        onClose={() => setDlg(null)} onChanged={reload} onFinished={() => { if (runRef.current === dlg.run) runRef.current = null; }} />}
    </section>
  );
}

type Prog = "wait" | "buying" | "using" | "done";
/** Why the run stopped. "unsure": a step was already sent, so it may have gone through; the run can't go on from here. */
type Stopped = { at: number; reply: Reply; unsure: boolean };

const UNSURE_TEXT = "That step was already sent once, so it may have gone through. Check your items and Tickets (they reload when you close this), then plan again. Nothing more is sent from this screen.";

function RunDialog({ slug, playerId, name, steps, run, balance, onClose, onChanged, onFinished }: {
  slug: string; playerId: number; name: string; steps: RunStep[]; run: Run; balance: number | null; onClose: () => void; onChanged: () => void; onFinished: () => void;
}) {
  const [prog, setProg] = useState<Prog[]>(() => steps.map((_, i) => (run.done.has(i) ? "done" : "wait")));
  const [busy, setBusy] = useState(run.busy);
  const [stopped, setStopped] = useState<Stopped | null>(null);
  const [finished, setFinished] = useState(false);
  const mark = (i: number, v: Prog) => setProg((a) => a.map((x, j) => (j === i ? v : x)));
  const buying = steps.filter((s, i) => s.buy && !run.bought.has(i));
  const toPay = buying.reduce((a, s) => a + s.price, 0);
  const stuck = stopped != null && (stopped.reply.needsAdmin || stopped.unsure);

  // Tickets or items may have changed: ask for them again. (Closing is refused while a request is going through: Sheet's `locked`.)
  const close = () => { if (run.bought.size || run.done.size || stuck) onChanged(); onClose(); };

  const stop = (i: number, reply: Reply) => {
    mark(i, "wait");
    // a "duplicate" answer means this request id was sent before and its outcome isn't known here (a lost answer, a reload): not a plain failure
    setStopped({ at: i, reply, unsure: reply.code === "duplicate" });
    setBusy(false); run.busy = false;
  };

  const go = async () => {
    if (run.busy) return;
    run.busy = true;
    setBusy(true); setStopped(null);
    for (let i = 0; i < steps.length; i++) {
      if (run.done.has(i)) continue;
      const s = steps[i], id = run.ids[i];
      if (s.buy && !run.bought.has(i)) {
        mark(i, "buying");
        const r = await post(slug, "buy", { itemKey: s.key, requestId: id.buy });
        if (!r.ok) return stop(i, r);
        run.bought.add(i);
      }
      mark(i, "using");
      const r = await post(slug, "use", { ubItemId: s.ubItemId, requestId: id.use, players: [{ id: playerId, ...(s.add ? { add: s.add } : {}) }] });
      if (!r.ok) return stop(i, r);
      run.done.add(i);
      mark(i, "done");
    }
    setBusy(false); run.busy = false; setFinished(true);
    onFinished(); // a finished run is never reused
    onChanged();
    toast("Done. An admin will apply it in Madden.");
  };

  const doneNames = steps.filter((_, i) => run.done.has(i)).map((s) => s.label);
  const boughtOnly = steps.filter((s, i) => run.bought.has(i) && !run.done.has(i)).map((s) => s.label);
  const todo = steps.filter((_, i) => !run.done.has(i)).map((s) => s.label);
  const started = run.bought.size > 0 || run.done.size > 0;

  return (
    <Sheet title="Buy and use" locked={busy} onClose={close}>
      <p>
        {finished ? <>All done for <strong>{name}</strong>. An admin applies it in Madden.</>
          : <>These go on <strong>{name}</strong>, one at a time, in this order. Bought items are used right away. If one step fails, the rest are not done.</>}
      </p>
      <ol className="sp-steps">
        {steps.map((s, i) => (
          <li key={i} className={prog[i] === "done" ? "sp-done" : undefined}>
            <div className="sp-main">
              <strong>{s.label}</strong>
              <span className="small muted">{run.bought.has(i) || !s.buy ? "use" : `buy ${fmt(s.price)}, then use`}</span>
            </div>
            <div className="small">{s.add ? Object.entries(s.add).map(([a, n]) => `${a} +${n}`).join(", ") : "dev trait up one step"}</div>
            <div className="small muted" aria-live="polite">{prog[i] === "buying" ? "Buying…" : prog[i] === "using" ? "Using…" : prog[i] === "done" ? "Done" : stopped?.at === i ? "Stopped here" : finished ? "" : "Waiting"}</div>
          </li>
        ))}
      </ol>
      {!finished && (
        <dl className="store-sum">
          <div><dt>Tickets</dt><dd>{toPay ? `${fmt(toPay)}${balance != null && !started ? ` (you have ${fmt(balance)})` : ""}` : "Nothing more to buy"}</dd></div>
        </dl>
      )}
      {stopped && (
        <>
          <Problems error={stopped.unsure ? UNSURE_TEXT : stopped.reply.error} errors={stopped.unsure ? [] : stopped.reply.errors} />
          <p className="small">
            Done so far: {doneNames.length ? doneNames.join(", ") : "nothing"}.{boughtOnly.length ? ` Bought but not used yet: ${boughtOnly.join(", ")} (it's in your items).` : ""} Not done: {todo.join(", ")}.
            {stuck ? (stopped.unsure ? "" : " Stop here and give an admin the request id above.") : " Nothing is charged twice if you tap again."}
          </p>
        </>
      )}
      <p className="muted small">This can&apos;t be undone from the site.</p>
      <div className="store-actions">
        {!finished && !stuck && <button type="button" className="btn btn-primary" disabled={busy} onClick={go}>{busy ? "Working…" : stopped ? "Try the rest again" : toPay ? `Buy and use (${fmt(toPay)} Tickets)` : "Use"}</button>}
        <button type="button" className={finished || stuck ? "btn btn-primary" : "btn btn-quiet"} disabled={busy} onClick={close}>{finished || stuck ? "Close" : "Cancel"}</button>
      </div>
    </Sheet>
  );
}
