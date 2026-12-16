"use client";
// "Do this with the store" (Nick, 2026-12-16, store rebuild phase 3): the calculator's plan (rating increases and a dev trait change)
// as the store items it takes, what is held and what must be bought, the cost against the member's Tickets, and one button that
// buys and uses them in order for a player on the member's own team. Money only moves through the store's own buy and use routes
// (src/app/api/leagues/[slug]/store/...), one request at a time; this page never talks to UnbelievaBoat. The planning is pure
// (src/lib/store/plan.ts, tested); the server checks every use again and has the last word.
import { useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { RATING_KEYS } from "@/lib/league/ratings";
import { toast } from "@/components/league/Toaster";
import { Problems, Sheet, fmt, newId, post, type Reply } from "@/components/league/store/StoreClient";
import { DEV_NAMES } from "@/lib/store/eligibility";
import { DEV_CAP_ITEMS } from "@/lib/store/items";
import { heldCounts, increasesFromRatings, planDev, planOtas, runSteps, type RunStep } from "@/lib/store/plan";
import { OTA_ATTRIBUTES } from "@/lib/store/rules";
import type { CalcStore } from "@/lib/store/site";
import type { CalcPlayer } from "./ArchetypeTool";

type Store = NonNullable<CalcStore>;

export function StorePlan({ slug, store, p, ratings, pos, dev, labels }: {
  slug: string; store: Store; p: CalcPlayer; ratings: number[]; pos: string; dev: number; labels: Record<string, string>;
}) {
  if (!store.mine) return store.note ? <section className="panel ac-store"><h3 className="ac-h">Do this with the store</h3><p className="muted small" style={{ margin: 0 }}>{store.note}</p></section> : null;
  return <PlanBody slug={slug} store={store} mine={store.mine} p={p} ratings={ratings} pos={pos} dev={dev} labels={labels} />;
}

/** What one tap on "Buy and use" is working through. Kept across closing and reopening the dialog while the plan is the same, so a retry
 *  sends the same request ids (a repeat of a request that went through is answered "already sent", never charged twice). */
type Run = { sig: string; ids: { buy: string; use: string }[]; bought: Set<number>; done: Set<number>; /** A tap is working through the steps (a second one, from a reopened dialog, waits). */ busy: boolean };

function PlanBody({ slug, store, mine, p, ratings, pos, dev, labels }: {
  slug: string; store: Store; mine: NonNullable<Store["mine"]>; p: CalcPlayer; ratings: number[]; pos: string; dev: number; labels: Record<string, string>;
}) {
  const [dlg, setDlg] = useState<{ run: Run; steps: RunStep[] } | null>(null);
  const runRef = useRef<Run | null>(null);

  const calc = useMemo(() => {
    const { increases, lowered, covered } = increasesFromRatings({ keys: RATING_KEYS, target: ratings, original: p.ratings, current: mine.player.ratings, labels });
    const held = heldCounts(mine.held);
    const ota = planOtas({ position: p.pos, ratings: mine.player.ratings, increases, season: store.season, held });
    // SS/XF upgrades are limited per season; on a season's first day the server may count one in the season before, so it isn't judged here
    const limit = mine.limits.find((l) => l.keys.includes(DEV_CAP_ITEMS[0]));
    const capLeft = limit && !mine.startDay ? Math.max(0, limit.limit - limit.used) : null;
    const wantDev = dev > p.dev ? Math.max(dev, mine.player.dev) : null;
    const devPlan = wantDev != null ? planDev({ player: mine.player, to: wantDev, held, capLeft }) : null;
    const run = runSteps(ota.items, devPlan?.steps || [], mine.held, mine.ubIds);
    return { ota, devPlan, run, lowered, covered, devCovered: dev > p.dev && dev <= mine.player.dev };
  }, [ratings, p, mine, store.season, dev, labels]);

  const { ota, devPlan, run } = calc;
  const cost = ota.cost + (devPlan?.cost ?? 0);
  const buys = run.steps.filter((s) => s.buy);
  const blockers: string[] = [...ota.blockers, ...(devPlan?.blockers ?? [])];
  for (const n of ota.notFromStore) blockers.push(`${n.attr} +${n.points}: ${n.reason}. Take it out of the plan to buy the rest.`);
  if (run.missing.length) blockers.push(`${run.missing.join(", ")} ${run.missing.length === 1 ? "isn't" : "aren't"} in UnbelievaBoat's store yet. Ask an admin to add ${run.missing.length === 1 ? "it" : "them"}.`);
  if (run.steps.length && !mine.useReady) blockers.push("Using items from the site isn't switched on yet.");
  if (buys.length && !mine.buyReady) blockers.push(mine.needsAccess ? "UnbelievaBoat hasn't given the app access to inventories yet, so nothing can be bought from here." : "Buying isn't available right now.");
  if (buys.length && mine.balance != null && mine.balance < cost) blockers.push(`You need ${fmt(cost - mine.balance)} more Tickets (this costs ${fmt(cost)}, you have ${fmt(mine.balance)}).`);
  if (buys.length && mine.balance == null) blockers.push("Couldn't read your Tickets, so a purchase can't be checked.");

  const empty = run.steps.length === 0;
  const canRun = !empty && blockers.length === 0;

  // each OTA's points, with the rating going from where it was to where it ends up (OTAs run in this order)
  const running: Record<string, number> = { ...mine.player.ratings };
  const otaLines = ota.items.map((it) => ({
    it,
    text: Object.entries(it.add).map(([a, n]) => { const from = running[a]; running[a] = (from ?? 0) + n; return `${OTA_ATTRIBUTES[a] || a} +${n}${typeof from === "number" ? ` (${from} → ${from + n})` : ""}`; }).join(", "),
  }));

  const open = () => {
    const sig = JSON.stringify([p.id, run.steps.map((s) => [s.kind, s.key, s.buy, s.ubItemId, s.add])]);
    if (runRef.current?.sig !== sig) runRef.current = { sig, ids: run.steps.map(() => ({ buy: newId(), use: newId() })), bought: new Set(), done: new Set(), busy: false };
    setDlg({ run: runRef.current, steps: run.steps });
  };

  const notes: string[] = [];
  if (pos !== p.pos) notes.push(`A position change (${p.pos} to ${pos}) isn't something the store does; this plan covers ratings and dev trait only.`);
  if (calc.lowered.length) notes.push(`${calc.lowered.join(", ")} ${calc.lowered.length === 1 ? "is" : "are"} lowered in the plan; the store can't lower ratings.`);
  if (dev < p.dev) notes.push("The store can't lower a dev trait.");
  if (calc.covered > 0) notes.push(`${calc.covered} rating point${calc.covered === 1 ? " is" : "s are"} already covered by uses waiting for an admin to apply them in Madden.`);
  if (calc.devCovered) notes.push("The dev upgrade is already used and waiting for an admin to apply it.");
  if (Object.keys(mine.player.ratings).length === 0) notes.push("His ratings aren't in the league data yet (they arrive with the next sync), so an OTA can't be planned for him.");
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
            <li key={s.key}>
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
      {blockers.length > 0 && <ul className="store-fix">{blockers.map((b) => <li key={b}>{b}</li>)}</ul>}
      {notes.length > 0 && <ul className="sp-notes muted small">{notes.map((n) => <li key={n}>{n}</li>)}</ul>}
      {!empty && (
        <div className="store-actions">
          <button type="button" className="btn btn-primary" disabled={!canRun} onClick={open}>{buys.length ? "Buy and use" : "Use"}</button>
        </div>
      )}
      {dlg && <RunDialog key={dlg.run.sig} slug={slug} playerId={p.id} name={p.n} steps={dlg.steps} run={dlg.run} balance={mine.balance} onClose={() => setDlg(null)} />}
    </section>
  );
}

type Prog = "wait" | "buying" | "using" | "done";

function RunDialog({ slug, playerId, name, steps, run, balance, onClose }: {
  slug: string; playerId: number; name: string; steps: RunStep[]; run: Run; balance: number | null; onClose: () => void;
}) {
  const router = useRouter();
  const [prog, setProg] = useState<Prog[]>(() => steps.map((_, i) => (run.done.has(i) ? "done" : "wait")));
  const [busy, setBusy] = useState(run.busy);
  const [stopped, setStopped] = useState<{ at: number; reply: Reply } | null>(null);
  const [finished, setFinished] = useState(false);
  const mark = (i: number, v: Prog) => setProg((a) => a.map((x, j) => (j === i ? v : x)));
  const buying = steps.filter((s, i) => s.buy && !run.bought.has(i));
  const toPay = buying.reduce((a, s) => a + s.price, 0);

  const close = () => { if (run.bought.size || run.done.size) router.refresh(); onClose(); }; // Tickets or items changed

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
        if (!r.ok) { mark(i, "wait"); setStopped({ at: i, reply: r }); setBusy(false); run.busy = false; return; }
        run.bought.add(i);
      }
      mark(i, "using");
      const r = await post(slug, "use", { ubItemId: s.ubItemId, requestId: id.use, players: [{ id: playerId, ...(s.add ? { add: s.add } : {}) }] });
      if (!r.ok) { mark(i, "wait"); setStopped({ at: i, reply: r }); setBusy(false); run.busy = false; return; }
      run.done.add(i);
      mark(i, "done");
    }
    setBusy(false); run.busy = false; setFinished(true);
    toast("Done. An admin will apply it in Madden.");
    router.refresh();
  };

  const doneNames = steps.filter((_, i) => run.done.has(i)).map((s) => s.label);
  const boughtOnly = steps.filter((s, i) => run.bought.has(i) && !run.done.has(i)).map((s) => s.label);
  const todo = steps.filter((_, i) => !run.done.has(i)).map((s) => s.label);
  const started = run.bought.size > 0 || run.done.size > 0;
  const stuck = stopped?.reply.needsAdmin === true;

  return (
    <Sheet title="Buy and use" onClose={close}>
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
          <Problems error={stopped.reply.error} errors={stopped.reply.errors} />
          {!stuck && <p className="small">Done so far: {doneNames.length ? doneNames.join(", ") : "nothing"}.{boughtOnly.length ? ` Bought but not used yet: ${boughtOnly.join(", ")} (it's in your items).` : ""} Not done: {todo.join(", ")}. Nothing is charged twice if you tap again.</p>}
          {stuck && <p className="small">Done so far: {doneNames.length ? doneNames.join(", ") : "nothing"}. Not done: {todo.join(", ")}. Stop here and give an admin the request id above.</p>}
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
