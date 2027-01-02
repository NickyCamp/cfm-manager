"use client";
// The store page's interactive part (Nick, 2026-12-16): your Tickets, what you hold (Use), this season's limits, and the catalog (Buy).
// Every buy and use asks for a confirmation first. The same checks the server runs (src/lib/store/eligibility.ts) run here for quick
// feedback; the server checks again and has the last word. One request id per dialog, so a double tap can't charge twice.
import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "../Toaster";
import { post, sendBuy, sendRefund, sendUse, unansweredBuy, unansweredBuyQty, unansweredRefund, unansweredUse } from "@/lib/store/post";
import { checkUse, eligiblePlayers, DEV_NAMES, NOTE_MAX, kindOfUse, type PlayerInfo, type UseDetails } from "@/lib/store/eligibility";
import { MAX_RATING, OTA_MAX_PLAYERS, RATING_NAMES } from "@/lib/store/catalogDoc/codes";
import { attributesOf, byKey, chosen, fixedEffect, isSiteKey, pointsEffect } from "@/lib/store/catalogDoc/lookup";
import { clampQty, MAX_UNITS, unitsOf } from "@/lib/store/quantity";
import { otaSeasonCap } from "@/lib/store/rules";
import type { CatalogRow, HeldView, StoreView } from "@/lib/store/site";
import type { RefundView } from "@/lib/store/refund";

export const fmt = (n: number) => n.toLocaleString("en-US");
export const newId = () => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}-0000`);

export { post };

type Dlg = { mode: "buy"; item: CatalogRow } | { mode: "use"; held: HeldView } | { mode: "refund"; refund: RefundView };

export function StoreClient({ slug, view, viewer, authorizeUrl }: { slug: string; view: StoreView; /** The signed-in user's id: unanswered requests are kept per person. */ viewer: string; authorizeUrl: string }) {
  const router = useRouter();
  const [dlg, setDlg] = useState<Dlg | null>(null);
  const done = (text: string) => { setDlg(null); toast(text); router.refresh(); };
  const stuckClose = () => { setDlg(null); router.refresh(); }; // the balance or items may have changed

  // a limit on what is bought never stops a use; on a season's first day the server may still count it in the season before
  const carried = view.startDay && view.rules.startDayCarryback;
  const full = (key: string) => !carried && view.limits.some((l) => l.counts !== "purchases" && l.keys.includes(key) && l.used >= l.limit);
  const bought = view.limits.some((l) => l.counts === "purchases");
  const canUse = view.useReady && Boolean(view.team) && !view.blocked;
  // a Refund button goes on the first row of an item that isn't a carried-over one (an old Extra OTA row is never refundable)
  const refundOf = (h: HeldView) => (view.refundsOn && !h.carried && view.held.find((x) => x.key === h.key && !x.carried)?.itemId === h.itemId ? view.refunds.find((r) => r.key === h.key) : undefined);
  const why = view.blocked ? "A previous request of yours needs an admin." : view.rulesError ? view.rulesError : !view.useReady ? "Using items from the site isn't switched on yet." : !view.team ? "You don't run a team in this league, so there's no one to use an item on." : "";

  return (
    <>
      {view.problems.length > 0 && (
        <div className="notice error" role="alert">
          {view.problems.map((p) => <p key={p} style={{ margin: 0 }}>{p}</p>)}
          {view.needsAccess && <p className="small" style={{ margin: "6px 0 0" }}>A server admin can fix it by opening <a href={authorizeUrl} target="_blank" rel="noreferrer">UnbelievaBoat&apos;s authorize page</a> for CFM Manager and accepting the inventory permission.</p>}
        </div>
      )}

      {view.blocked && (
        <div className="notice error" role="alert">
          <p style={{ margin: 0 }}>A previous purchase or use of yours needs an admin to check it before you can buy or use anything again. Ask an admin to look at the &quot;Needs an admin&quot; list on the admin Store page.</p>
        </div>
      )}

      <div className="stat-tiles three store-tiles">
        <div className="tile"><div className="tile-label">Your Tickets</div><div className="tile-value">{view.balance == null ? "?" : fmt(view.balance)}</div><div className="tile-sub">In UnbelievaBoat ({view.field})</div></div>
        <div className="tile"><div className="tile-label">Season</div><div className="tile-value">{view.season || "–"}</div><div className="tile-sub">Limits count uses</div></div>
        <div className="tile"><div className="tile-label">Your team</div><div className="tile-value">{view.team?.abbr ?? "–"}</div><div className="tile-sub">{view.team?.name ?? "Items go on your team's players"}</div></div>
      </div>

      <section className="panel tbl-wrap" aria-labelledby="st-hold">
        <h3 id="st-hold" className="store-h">You hold</h3>
        {why && view.held.length > 0 && <p className="muted small store-note">{why}</p>}
        {view.refundsOn && view.refunds.length > 0 && <p className="muted small store-note">Refund gives back the Tickets you paid for an unused item you bought here, on the site, in the archetype calculator or with /store buy. Items bought in UnbelievaBoat&apos;s own store: ask an admin.</p>}
        {view.held.length === 0 ? <p className="muted store-note">Nothing yet. Buy something below.</p> : (
          <table className="tbl">
            <thead><tr><th>Item</th><th className="num">Qty</th><th aria-label="Use or refund" /></tr></thead>
            <tbody>
              {view.held.map((h) => (
                <tr key={h.itemId}>
                  <td>{h.name}{h.carried && <span className="chip-note" title="Bought under the store's old Extra OTA name: works like any OTA">old name</span>}</td>
                  <td className="num">{h.qty}</td>
                  <td className="num">
                    <span className="store-row-actions">
                      {h.kind == null ? <span className="muted small">Not used here</span>
                        : <button type="button" className="btn btn-primary store-btn" disabled={!canUse || full(h.key)} onClick={() => setDlg({ mode: "use", held: h })}>{full(h.key) ? "Limit reached" : "Use"}</button>}
                      {(() => {
                        const r = refundOf(h);
                        return r ? <button type="button" className="btn btn-quiet store-btn" disabled={view.blocked} title={`Give it back for ${fmt(r.price)} Tickets`} onClick={() => setDlg({ mode: "refund", refund: r })}>Refund</button> : null;
                      })()}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="panel tbl-wrap" aria-labelledby="st-lim">
        <h3 id="st-lim" className="store-h">Limits this season</h3>
        {view.limits.length === 0 ? <p className="muted store-note">No season has started yet.</p> : (
          <table className="tbl">
            <thead><tr><th>Limit</th><th className="num">Used</th><th className="num">Left</th></tr></thead>
            <tbody>
              {view.limits.map((l) => (
                <tr key={`${l.label}|${l.keys.join()}|${l.counts ?? "uses"}`}>
                  <td>{l.label}</td>
                  <td className="num">{l.used} of {l.limit}{l.counts === "purchases" ? " bought" : ""}</td>
                  <td className="num">{Math.max(0, l.limit - l.used)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <p className="muted small store-note">
          {bought ? "Limits are judged on what you use, except the ones marked bought." : "Limits are judged on what you use, so you can buy ahead and hold."}
          {view.rules.startDayCarryback ? " Anything used on a season's first day counts for the season before while it has room." : ""}
        </p>
      </section>

      {view.rules.groups.map((g) => {
        const rows = view.catalog.filter((c) => c.group === g.key);
        if (!rows.length) return null;
        return (
          <section key={g.key} className="panel tbl-wrap" aria-labelledby={`st-${g.key}`}>
            <h3 id={`st-${g.key}`} className="store-h">{g.label}</h3>
            <table className="tbl">
              <thead><tr><th>Item</th><th className="num">Price</th><th aria-label="Buy" /></tr></thead>
              <tbody>
                {rows.map((c) => (
                  <tr key={c.key}>
                    <td>{c.label}</td>
                    <td className="num">{fmt(c.price)}</td>
                    <td className="num">
                      <button type="button" className="btn btn-primary store-btn" disabled={Boolean(c.blocked)} onClick={() => setDlg({ mode: "buy", item: c })}>Buy</button>
                      {c.blocked && <div className="muted small store-why">{c.blocked}</div>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        );
      })}

      {dlg?.mode === "buy" && <BuyDialog slug={slug} viewer={viewer} item={dlg.item} balance={view.balance} onClose={() => setDlg(null)} onStuckClose={stuckClose} onDone={done} />}
      {dlg?.mode === "refund" && <RefundDialog slug={slug} viewer={viewer} refund={dlg.refund} balance={view.balance} onClose={() => setDlg(null)} onStuckClose={stuckClose} onDone={done} />}
      {dlg?.mode === "use" && <UseDialog slug={slug} viewer={viewer} held={dlg.held} view={view} onClose={() => setDlg(null)} onStuckClose={stuckClose} onDone={done} />}
    </>
  );
}

/** A modal that opens when it is mounted. Escape or the backdrop closes it. */
export function Sheet({ title, onClose, locked = false, children }: { title: string; onClose: () => void; /** A request is going through: Escape, the backdrop and the browser's own close are refused until it ends. */ locked?: boolean; children: React.ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { const d = ref.current; if (d && !d.open) d.showModal(); }, []);
  return (
    <dialog ref={ref} className="store-dlg" aria-label={title} onCancel={(e) => { if (locked) e.preventDefault(); }}
      onClose={() => { const d = ref.current; if (locked && d && !d.open) { d.showModal(); return; } onClose(); }} // a second Escape can close it anyway: open it again
      onClick={(e) => { if (e.target === ref.current && !locked) ref.current?.close(); }}>
      <h3>{title}</h3>
      {children}
    </dialog>
  );
}

export function Problems({ error, errors }: { error: string; errors: string[] }) {
  if (!error && !errors.length) return null;
  const list = errors.length > 1 ? errors : [error || errors[0]];
  return <div className="notice error store-err" role="alert">{list.map((e) => <p key={e} style={{ margin: 0 }}>{e}</p>)}</div>;
}

export function BuyDialog({ slug, viewer, item: row, balance, onClose, onStuckClose, onDone }: { slug: string; viewer: string; item: CatalogRow; balance: number | null; onClose: () => void; onStuckClose: () => void; onDone: (t: string) => void }) {
  const [requestId] = useState(newId); // sendBuy sends an earlier unanswered try's id instead, when there is one
  // it may or may not have gone through (this dialog, an earlier one or the calculator): closing reloads the page
  const [unsure, setUnsure] = useState(() => unansweredBuy(slug, row.key, viewer) !== undefined);
  // how many: the picker stops at what fits the limits and the Tickets as the page read them (the server checks again)
  const most = Math.max(1, row.most ?? MAX_UNITS);
  const [typed, setTyped] = useState(() => String(unansweredBuyQty(slug, row.key, viewer) ?? 1));
  // while a try is unanswered, its quantity is what is shown and sent again, whatever the page's limits say now
  const qty = clampQty(typed, unsure ? MAX_UNITS : most);
  const pick = (v: string | number) => { setErr(""); setTyped(v === "" ? "" : String(clampQty(v, most))); };
  const item = { ...row, quantity: qty };
  const total = item.price * qty, name = unitsOf(item.label, qty);
  const [refused, setRefused] = useState(false); // the last try got the server's own refusal: that is what to show
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [stuck, setStuck] = useState(false); // an admin must look at this one, or it's already bought: it can't be sent again
  const go = async () => {
    setBusy(true); setErr("");
    const { reply: r, retry, unsure: still } = await sendBuy(slug, item, requestId, viewer);
    if (r.ok) return onDone(`Bought ${name} for ${fmt(total)} Tickets`);
    const sent = r.code === "duplicate";
    setBusy(false); setUnsure(still); setRefused(!r.lost);
    setErr(r.lost ? "" : sent && retry ? "That request was already sent, so it wasn't done again. Close this to check your Tickets, items and uses before buying again." : r.error);
    // after a price change this dialog shows the old price: only Close is left, which loads the new one
    setStuck(r.needsAdmin || sent || r.code === "price_changed");
  };
  const reload = stuck || unsure;
  return (
    <Sheet title={`Buy ${item.label}`} locked={busy} onClose={() => { if (reload) onStuckClose(); else onClose(); }}>
      <dl className="store-sum">
        <div><dt>Price</dt><dd>{fmt(item.price)} Tickets{qty > 1 ? " each" : ""}</dd></div>
        {qty > 1 && <div><dt>Total</dt><dd>{fmt(total)} Tickets</dd></div>}
        {balance != null && <div><dt>Your Tickets</dt><dd>{fmt(balance)} → {fmt(balance - total)}</dd></div>}
      </dl>
      <div className="store-qty">
        <label htmlFor="store-qty">Quantity</label>
        <div className="store-qty-pick">
          <button type="button" className="btn btn-quiet" aria-label="One fewer" disabled={busy || stuck || unsure || qty <= 1} onClick={() => pick(qty - 1)}>−</button>
          <input id="store-qty" type="number" inputMode="numeric" min={1} max={most} value={typed === "" ? "" : qty} disabled={busy || stuck || unsure} onChange={(e) => pick(e.target.value)} onBlur={() => setTyped(String(qty))} />
          <button type="button" className="btn btn-quiet" aria-label="One more" disabled={busy || stuck || unsure || qty >= most} onClick={() => pick(qty + 1)}>+</button>
        </div>
      </div>
      {!unsure && row.most != null && row.most < MAX_UNITS && <p className="muted small">{row.mostWhy ?? `Your Tickets cover up to ${fmt(row.most)}.`}</p>}
      <p className="muted small">The Tickets come out of your UnbelievaBoat balance and {isSiteKey(item.key) ? `you hold the ${qty > 1 ? "items" : "item"} here on the site` : qty > 1 ? "the items go in your inventory" : "the item goes in your inventory"}. You can use {qty > 1 ? "them" : "it"} any time within the limits.</p>
      {unsure && !refused && !stuck && !busy && <div className="notice error store-err" role="alert"><p style={{ margin: 0 }}>No answer came back, so this purchase may or may not have gone through. Try again (you won&apos;t be charged twice), or close this to check your Tickets and items.</p></div>}
      <Problems error={err} errors={[]} />
      <div className="store-actions">
        {!stuck && <button type="button" className="btn btn-primary" disabled={busy} onClick={go}>{busy ? "Buying…" : unsure ? "Try again" : `Buy for ${fmt(total)}`}</button>}
        <button type="button" className={stuck ? "btn btn-primary" : "btn btn-quiet"} disabled={busy} onClick={reload ? onStuckClose : onClose}>{reload ? "Close" : "Cancel"}</button>
      </div>
    </Sheet>
  );
}

function RefundDialog({ slug, viewer, refund, balance, onClose, onStuckClose, onDone }: { slug: string; viewer: string; refund: RefundView; balance: number | null; onClose: () => void; onStuckClose: () => void; onDone: (t: string) => void }) {
  const [requestId] = useState(newId); // sendRefund sends an earlier unanswered try's id instead, when there is one
  // it may or may not have gone through (this dialog or an earlier one): closing reloads the page
  const [unsure, setUnsure] = useState(() => unansweredRefund(slug, refund.key, viewer) !== undefined);
  const [refused, setRefused] = useState(false); // the last try got the server's own refusal: that is what to show
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [stuck, setStuck] = useState(false); // an admin must look at this one, or it's already refunded: it can't be sent again
  const go = async () => {
    setBusy(true); setErr("");
    const { reply: r, retry, unsure: still } = await sendRefund(slug, refund, requestId, viewer);
    if (r.ok) return onDone(`Refunded ${refund.label}: ${fmt(refund.price)} Tickets back`);
    const sent = r.code === "duplicate";
    setBusy(false); setUnsure(still); setRefused(!r.lost);
    setErr(r.lost ? "" : sent && retry ? "That refund was already sent, so it wasn't done again. Close this to check your Tickets and items before refunding again." : r.error);
    setStuck(r.needsAdmin || sent);
  };
  const reload = stuck || unsure;
  return (
    <Sheet title={`Refund ${refund.label}`} locked={busy} onClose={() => { if (reload) onStuckClose(); else onClose(); }}>
      <dl className="store-sum">
        <div><dt>You get back</dt><dd>{fmt(refund.price)} Tickets</dd></div>
        {balance != null && <div><dt>Your Tickets</dt><dd>{fmt(balance)} → {fmt(balance + refund.price)}</dd></div>}
      </dl>
      <p className="muted small">One {refund.label} leaves your {isSiteKey(refund.key) ? "items" : "UnbelievaBoat inventory"} and the Tickets you paid for it go back to your balance. This can&apos;t be undone: buy it again if you change your mind.</p>
      {unsure && !refused && !stuck && !busy && <div className="notice error store-err" role="alert"><p style={{ margin: 0 }}>No answer came back, so this refund may or may not have gone through. Try again (it won&apos;t be refunded twice), or close this to check your Tickets and items.</p></div>}
      <Problems error={err} errors={[]} />
      <div className="store-actions">
        {!stuck && <button type="button" className="btn btn-primary" disabled={busy} onClick={go}>{busy ? "Refunding…" : unsure ? "Try again" : `Refund for ${fmt(refund.price)}`}</button>}
        <button type="button" className={stuck ? "btn btn-primary" : "btn btn-quiet"} disabled={busy} onClick={reload ? onStuckClose : onClose}>{reload ? "Close" : "Cancel"}</button>
      </div>
    </Sheet>
  );
}

export type Row = { attr: string; pts: string };
export type Pick = { id: string; rows: Row[] };

function UseDialog({ slug, viewer, held, view, onClose, onStuckClose, onDone }: { slug: string; viewer: string; held: HeldView; view: StoreView; onClose: () => void; onStuckClose: () => void; onDone: (t: string) => void }) {
  const [requestId] = useState(newId); // sendUse sends an earlier unanswered try's id instead, when there is one
  // it may or may not have gone through (this dialog or an earlier one): closing reloads the page
  const [unsure, setUnsure] = useState(() => unansweredUse(slug, held.itemId, viewer) !== undefined);
  const [refused, setRefused] = useState(false); // the last try got the server's own refusal: that is what to show
  const rules = view.rules;
  const kind = kindOfUse(held.key, rules);
  const ota = pointsEffect(rules, held.key);
  const fixed = fixedEffect(rules, held.key), pickOne = fixed && fixed.choices.length > 1 ? fixed.choices : null;
  const effect = byKey(rules, held.key)?.effect;
  const ask = effect?.kind === "manual" && !byKey(rules, held.key)?.builtin ? effect.text : "";
  const attributes = ota ? attributesOf(ota, rules) : [];
  const maxPlayers = ota ? Math.min(OTA_MAX_PLAYERS, ota.maxPlayers) : 1;
  const cap = ota && !ota.seasonCap ? MAX_RATING : otaSeasonCap(view.season, rules);
  const roster = view.roster;
  const byId = useMemo(() => new Map(roster.map((p) => [p.id, p] as const)), [roster]);
  const choices = useMemo(() => eligiblePlayers(held.key, roster, rules), [held.key, roster, rules]);
  const [picks, setPicks] = useState<Pick[]>([{ id: "", rows: [] }]);
  const [choice, setChoice] = useState("");
  const [note, setNote] = useState("");
  const [touched, setTouched] = useState(false);
  const [stage, setStage] = useState<"form" | "review">("form");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState({ error: "", errors: [] as string[] });
  const [stuck, setStuck] = useState(false); // an admin must look at this one, or it's already used: it can't be sent again

  const request = {
    players: picks.filter((p) => p.id).map((p) => ({ id: Number(p.id), ...(ota ? { add: addOf(p.rows) } : {}) })),
    ...(pickOne ? { choice } : {}),
    ...(kind === "custom" ? { note } : {}),
  };
  const check = checkUse(held.key, view.season, request, byId, {}, rules);
  const used = picks.reduce((a, p) => a + p.rows.reduce((b, r) => b + (Number(r.pts) || 0), 0), 0);
  const set = (fn: () => void) => { setTouched(true); setErr({ error: "", errors: [] }); fn(); };

  const go = async () => {
    setBusy(true); setErr({ error: "", errors: [] });
    const { reply: r, retry, unsure: still } = await sendUse(slug, held.itemId, request, requestId, viewer);
    if (r.ok) return onDone(`${held.label} used. An admin will apply it in Madden.`);
    const sent = r.code === "duplicate";
    setBusy(false); setUnsure(still); setRefused(!r.lost);
    setErr(r.lost ? { error: "", errors: [] } : sent && retry ? { error: "That use was already sent, so it wasn't done again. Close this to check \"Your uses\" before using another.", errors: [] } : { error: r.error, errors: r.errors });
    setStuck(r.needsAdmin || sent);
    if (!r.lost) setStage("form"); // no answer: stay on the review, to tap again
  };
  const reload = stuck || unsure;
  const lost = unsure && !refused && !busy && <div className="notice error store-err" role="alert"><p style={{ margin: 0 }}>No answer came back, so this use may or may not have gone through. Try again (it won&apos;t be used twice), or close this to check &quot;Your uses&quot;.</p></div>;

  return (
    <Sheet title={`Use ${held.label}`} locked={busy} onClose={() => { if (reload) onStuckClose(); else onClose(); }}>
      {stuck ? (
        <>
          <Problems error={err.error} errors={[]} />
          <div className="store-actions"><button type="button" className="btn btn-primary" onClick={onStuckClose}>Close</button></div>
        </>
      ) : stage === "form" ? (
        <>
          {ota && (
            <p className="muted small">
              {ota.points} points to spend on {maxPlayers === 2 ? "one or two players" : "one player"}{ota.perAttribute ? `, at most +${ota.perAttribute} on one attribute` : ", as many as you like on one attribute"}.
              {ota.seasonCap ? ` Nothing goes above season ${view.season}'s cap of ${cap}.` : ` No season cap: ratings stop at ${MAX_RATING}.`} <strong>{ota.points - used} left.</strong>
            </p>
          )}
          {picks.map((p, i) => (
            <PlayerBlock key={i} index={i} pick={p} choices={choices} player={byId.get(Number(p.id))} ota={Boolean(ota)} cap={cap} attributes={attributes} max={ota?.points}
              onChange={(next) => set(() => setPicks(picks.map((x, j) => (j === i ? next : x))))}
              onRemove={picks.length > 1 ? () => set(() => setPicks(picks.filter((_, j) => j !== i))) : undefined} />
          ))}
          {ota && picks.length < maxPlayers && <button type="button" className="btn-link" onClick={() => set(() => setPicks([...picks, { id: "", rows: [] }]))}>Split with a second player</button>}
          {pickOne && (
            <fieldset className="store-choice">
              <legend>What should it do?</legend>
              {pickOne.map((c) => (
                <label key={c.key}><input type="radio" name="store-choice" checked={choice === c.key} onChange={() => set(() => setChoice(c.key))} /> {c.label}</label>
              ))}
            </fieldset>
          )}
          {ask && <p className="muted small">{ask}</p>}
          {kind === "custom" && (
            <div className="field">
              <label htmlFor="store-note">What should the admin do?</label>
              <textarea id="store-note" value={note} maxLength={NOTE_MAX} rows={3} placeholder="e.g. the new name, or the throwing motion you want" onChange={(e) => set(() => setNote(e.target.value))} />
            </div>
          )}
          {choices.length === 0 && <p className="muted small">None of your players can take this right now.</p>}
          {touched && !check.ok && <ul className="store-fix">{check.errors.map((e) => <li key={e}>{e}</li>)}</ul>}
          {lost}
          <Problems error={err.error} errors={err.errors} />
          <div className="store-actions">
            <button type="button" className="btn btn-primary" disabled={!check.ok} onClick={() => setStage("review")}>Review</button>
            <button type="button" className="btn btn-quiet" onClick={reload ? onStuckClose : onClose}>{reload ? "Close" : "Cancel"}</button>
          </div>
        </>
      ) : (
        <>
          <p>You&apos;re about to use <strong>{held.label}</strong>. It leaves your {isSiteKey(held.key) ? "items" : "inventory"} now, and an admin applies it in Madden.</p>
          {check.ok && <Effect details={check.details} />}
          <p className="muted small">This can&apos;t be undone from the site.</p>
          {lost}
          <Problems error={err.error} errors={err.errors} />
          <div className="store-actions">
            <button type="button" className="btn btn-primary" disabled={busy} onClick={go}>{busy ? "Using…" : unsure ? "Try again" : "Confirm and use"}</button>
            <button type="button" className="btn btn-quiet" disabled={busy} onClick={() => setStage("form")}>Back</button>
          </div>
        </>
      )}
    </Sheet>
  );
}

export function addOf(rows: Row[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of rows) if (r.attr && r.pts !== "") out[r.attr] = (out[r.attr] || 0) + Number(r.pts);
  return out;
}

/** One player of an OTA: the picker, and a row per rating with its points (also used by the archetype calculator, for the leftover). */
export function PlayerBlock({ index, pick, choices, player, ota, cap, attributes = [], max, onChange, onRemove }: {
  index: number; pick: Pick; choices: PlayerInfo[]; player?: PlayerInfo; ota: boolean; cap: number; /** The rating codes the item can raise. */ attributes?: readonly string[]; /** The item's points. */ max?: number; onChange: (p: Pick) => void; onRemove?: () => void;
}) {
  const hasRatings = Boolean(player && Object.keys(player.ratings).length);
  return (
    <div className="store-player">
      <label htmlFor={`st-p${index}`}>{index === 0 ? "Player" : "Second player"}</label>
      <div className="store-row">
        <select id={`st-p${index}`} value={pick.id} onChange={(e) => onChange({ id: e.target.value, rows: [] })}>
          <option value="">Choose a player…</option>
          {choices.map((p) => <option key={p.id} value={p.id}>{p.name} · {p.pos}{p.dev >= 0 ? ` · ${DEV_NAMES[p.dev] ?? ""}` : ""}</option>)}
        </select>
        {onRemove && <button type="button" className="btn-link" onClick={onRemove}>Remove</button>}
      </div>
      {ota && player && !hasRatings && <p className="muted small">His ratings aren&apos;t in the league data yet (they arrive with the next sync), so an OTA can&apos;t go on him now.</p>}
      {ota && player && hasRatings && (
        <>
          {pick.rows.map((r, i) => {
            const now = player.ratings[r.attr];
            const pts = Number(r.pts) || 0;
            return (
              <div key={i} className="store-row store-attr">
                <select aria-label="Attribute" value={r.attr} onChange={(e) => onChange({ ...pick, rows: pick.rows.map((x, j) => (j === i ? { ...x, attr: e.target.value } : x)) })}>
                  <option value="">Attribute…</option>
                  {attributes.filter((code) => player.ratings[code] != null).map((code) => <option key={code} value={code}>{code} · {RATING_NAMES[code]} ({player.ratings[code]})</option>)}
                </select>
                <input aria-label="Points" type="number" inputMode="numeric" min={1} max={max} value={r.pts} placeholder="+" onChange={(e) => onChange({ ...pick, rows: pick.rows.map((x, j) => (j === i ? { ...x, pts: e.target.value } : x)) })} />
                <span className={`small ${typeof now === "number" && now + pts > cap ? "store-bad" : "muted"}`}>{typeof now === "number" && pts ? `${now} → ${now + pts}` : ""}</span>
                <button type="button" className="btn-link" onClick={() => onChange({ ...pick, rows: pick.rows.filter((_, j) => j !== i) })}>Remove</button>
              </div>
            );
          })}
          <button type="button" className="btn-link" onClick={() => onChange({ ...pick, rows: [...pick.rows, { attr: "", pts: "" }] })}>Add an attribute</button>
        </>
      )}
      {!ota && player && <p className="muted small">{player.name} · {player.pos} · {DEV_NAMES[player.dev] ?? ""}</p>}
    </div>
  );
}

/** The words of the choice a use picked, when its item had more than one. */
export const choiceLine = (details: UseDetails): string => (details.effect?.kind === "fixed" && details.effect.choices.length > 1 ? chosen(details.effect, details.choice)?.label ?? "" : "");

function Effect({ details }: { details: UseDetails }) {
  return (
    <ul className="store-effect">
      {details.players.map((p) => {
        const add = details.add?.[p.id];
        return <li key={p.id}><strong>{p.name}</strong> ({p.position}){add ? `: ${Object.entries(add).map(([a, n]) => `+${n} ${a}`).join(", ")}` : ""}</li>;
      })}
      {choiceLine(details) && <li>{choiceLine(details)}</li>}
      {details.note && <li>Note: {details.note}</li>}
    </ul>
  );
}
