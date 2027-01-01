"use client";
// What a member holds from one event, and using it: pick the player (or players) and the details, review, confirm. The same checks the
// server runs (src/lib/redemptions/grantCheck.ts) run here for quick feedback; the server checks again and has the last word.
import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "../Toaster";
import { addOf, choiceLine, newId, PlayerBlock, Problems, Sheet, type Pick } from "../store/StoreClient";
import { checkGrantUse, devStepKey, grantKind, grantPlayer, grantPlayers, grantUseKeys, type GrantRequest } from "@/lib/redemptions/grantCheck";
import type { HeldGrant } from "@/lib/redemptions/holdings";
import { redemptionLimitErrors } from "@/lib/redemptions/limitUses";
import { STORE_CAPS_UNREAD, storeCapped, uncapped, wheelCapSeason, wheelUseByText } from "@/lib/redemptions/wheel";
import { unitsText } from "@/lib/redemptions/specials";
import type { UseData } from "@/lib/redemptions/site";
import { NOTE_MAX, type PlayerInfo, type UseDetails } from "@/lib/store/eligibility";
import { MAX_RATING, OTA_MAX_PLAYERS } from "@/lib/store/catalogDoc/codes";
import { attributesOf, byKey, choiceShort, devEffect, fixedEffect, isLineOnly, itemLabel, pointsEffect } from "@/lib/store/catalogDoc/lookup";
import { devWords } from "@/lib/store/queueText";
import { otaSeasonCap } from "@/lib/store/rules";
import { seasonOf } from "@/lib/store/report";
import { sendGrantUse } from "@/lib/store/post";
import { when } from "./text";

type Props = { slug: string; /** The signed-in user's id. */ viewer: string; eventId: string; held: HeldGrant[]; use: UseData | null; /** The event has no date yet: the Super Bowl advance sets it. */ superBowl?: boolean; /** A special event's week deadline. */ deadlineWeek?: number; /** A wheel reward, and its use-by week: no limits, and no rating caps unless `storeCaps`. */ wheelWeek?: number; /** The wheel follows the store's OTA caps. */ storeCaps?: boolean; /** The season (league year) the wheel was posted for: whose cap it takes. */ useBySeason?: number };

/** Why the redemption limits leave nothing to do with this item now, or null. A Dev Increase depends on the player: the form says. */
function limitReached(h: HeldGrant, use: UseData): string | null {
  const error = (keys: string[]) => redemptionLimitErrors(use.starts, use.now, use.uses, [{ keys, qty: 1 }], use.catalog)[0] ?? null;
  // a Mini Steroid / Special Bulk counts against these two items' limits
  if (grantKind(h.grantKey, use.catalog) === "mini_or_bulk") return error([h.grantKey, "steroid"]) && error([h.grantKey, "bulking"]);
  if (!byKey(use.catalog, h.grantKey)) return null;
  // one that can be used as another item too is stopped only when both are
  const errors = grantUseKeys(h.grantKey, use.catalog).map((k) => error(k === h.grantKey ? [k] : [k, h.grantKey]));
  return errors.every(Boolean) ? errors[0] : null;
}

export function HeldGrants({ slug, viewer, eventId, held, use: data, superBowl = false, deadlineWeek, wheelWeek, storeCaps = false, useBySeason }: Props) {
  const use = useMemo(() => (data && wheelWeek != null ? { ...data, catalog: storeCaps && data.storeCatalog ? storeCapped(data.catalog, data.storeCatalog, wheelCapSeason(useBySeason, data.starts, data.eaYear)) : uncapped(data.catalog) } : data), [data, wheelWeek, storeCaps, useBySeason]);
  const router = useRouter();
  const [open, setOpen] = useState<string | null>(null);
  const line = held.find((h) => h.optionItemId === open);
  const usable = held.some((h) => h.left > 0 && !h.expired);
  return (
    <>
      <div className="tbl-wrap"><table className="tbl">
        <thead><tr><th scope="col">Item</th><th scope="col" className="num">Left</th><th scope="col" aria-label="Use" /></tr></thead>
        <tbody>
          {held.map((h) => {
            // without the store's caps no OTA of a wheel that follows them is offered
            const unread = Boolean(use && storeCaps && !use.storeCatalog && grantKind(h.grantKey, use.catalog) === "ota");
            const full = use && h.left > 0 && !h.expired ? (unread ? STORE_CAPS_UNREAD : limitReached(h, use)) : null;
            const other = use && h.left > 0 && !h.expired ? grantUseKeys(h.grantKey, use.catalog)[1] : undefined;
            return (
              <tr key={h.optionItemId}>
                <td>
                  {h.label}<div className="muted small">{h.busted ? "Wiped by the coin flip" : h.unlocked ? "Unlocked by an admin" : h.returned ? "Refunded after the use-by: no deadline" : !h.useBy ? ((wheelWeek ?? deadlineWeek) != null ? wheelUseByText((wheelWeek ?? deadlineWeek)!) : superBowl ? "Use by the advance after the Super Bowl" : "No use-by date") : h.expired ? `Expired ${when(h.useBy)}` : `Use by ${when(h.useBy)}`}</div>
                  {other && <div className="muted small">Each one can be used as an {itemLabel(use!.catalog, other)} instead.</div>}
                </td>
                <td className="num">{h.left} of {h.granted}{h.expired && h.left > 0 ? " expired" : ""}</td>
                <td className="num">
                  {h.left > 0 && !h.expired && use?.team && (
                    <>
                      <button type="button" className="btn btn-primary store-btn" disabled={Boolean(full)} onClick={() => setOpen(h.optionItemId)}>{unread ? "Unavailable" : full ? "Limit reached" : "Use"}</button>
                      {full && <div className="muted small store-why">{full}</div>}
                    </>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table></div>
      {usable && use && !use.team && <p className="muted small store-note">You don&apos;t run a team in this league, so there&apos;s no one to use these on.</p>}
      {line && use && <UseGrantDialog slug={slug} viewer={viewer} eventId={eventId} line={line} use={use}
        onClose={() => setOpen(null)} onDone={(t) => { setOpen(null); toast(t); router.refresh(); }} />}
    </>
  );
}

function UseGrantDialog({ slug, viewer, eventId, line, use, onClose, onDone }: {
  slug: string; viewer: string; eventId: string; line: HeldGrant; use: UseData; onClose: () => void; onDone: (text: string) => void;
}) {
  const router = useRouter();
  const [requestId] = useState(newId);
  const catalog = use.catalog;
  const kind = grantKind(line.grantKey, catalog);
  // an OTA-XL can be used as an OL-OTA-XL: the points, the players and the rules follow the choice
  const useKeys = grantUseKeys(line.grantKey, catalog);
  const [useAs, setUseAs] = useState(line.grantKey);
  // a choice that stops being offered while the form is open stays shown, so the member is the one who switches back
  const radios = useKeys.includes(useAs) ? useKeys : [...useKeys, useAs];
  const usedAs = useAs === line.grantKey ? null : itemLabel(catalog, useAs);
  const ota = pointsEffect(catalog, useAs);
  const fixed = fixedEffect(catalog, line.grantKey), pickOne = fixed && fixed.choices.length > 1 && kind !== "mini_or_bulk" ? fixed.choices : null;
  const unit = (key: "mini" | "bulk") => fixed?.choices.find((c) => c.key === key);
  const item = byKey(catalog, line.grantKey);
  const ask = item?.effect.kind === "manual" && !item.builtin ? item.effect.text : "";
  const attributes = ota ? attributesOf(ota, catalog) : [];
  const maxPlayers = ota ? Math.min(OTA_MAX_PLAYERS, ota.maxPlayers) : 1;
  const perAttribute = ota ? ota.perAttribute : null;
  const current = seasonOf(use.now, use.starts), season = Math.max(1, current);
  // no season calendar, no season cap
  const seasonCapped = current >= 1 && ota?.seasonCap !== false;
  const capSeason = ota?.capSeason ?? season; // a capped wheel's: the season it was posted for
  const cap = seasonCapped ? otaSeasonCap(capSeason, catalog) : MAX_RATING;
  // ratings and dev traits as they will be once the waiting uses are applied (and with applied dev steps the data doesn't show yet)
  const shown = useMemo(() => new Map(use.roster.map((p) => [p.id, grantPlayer(p, use.pending, use.applied, use.catalog)] as const)), [use]);
  const playersFor = (key: string) => grantPlayers(line.grantKey, use.roster, use.pending, use.applied, use.catalog, key);
  const choices: PlayerInfo[] = useMemo(() => grantPlayers(line.grantKey, use.roster, use.pending, use.applied, use.catalog, useAs), [line.grantKey, use, useAs]);
  const [picks, setPicks] = useState<Pick[]>([{ id: "", rows: [] }]);
  const [choice, setChoice] = useState("");
  const [note, setNote] = useState("");
  const [mini, setMini] = useState("");
  const [bulk, setBulk] = useState("");
  const [touched, setTouched] = useState(false);
  const [stage, setStage] = useState<"form" | "review">("form");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState({ error: "", errors: [] as string[] });

  const request: GrantRequest = {
    players: picks.filter((p) => p.id).map((p) => ({ id: Number(p.id), ...(ota ? { add: addOf(p.rows) } : {}) })),
    ...(pickOne ? { choice } : {}),
    ...(kind === "custom" || kind === "custom_grant" ? { note } : {}),
    ...(kind === "mini_or_bulk" ? { units: { mini: Number(mini || 0), bulk: Number(bulk || 0) } } : {}),
    ...(usedAs ? { as: useAs } : {}),
  };
  const check = checkGrantUse(line.grantKey, line.label, line.left, request,
    { roster: new Map(use.roster.map((p) => [p.id, p] as const)), pending: use.pending, applied: use.applied, uses: use.uses, starts: use.starts, now: new Date(use.now), catalog });
  const used = picks.reduce((a, p) => a + p.rows.reduce((b, r) => b + (Number(r.pts) || 0), 0), 0);
  const set = (fn: () => void) => { setTouched(true); setErr({ error: "", errors: [] }); fn(); };
  const picked = shown.get(Number(picks[0]?.id));
  const stepKey = kind === "dev_step" && picked ? devStepKey(picked, catalog) : null;
  const step = stepKey ? devEffect(catalog, stepKey) : null;

  /** A player the new choice can't take is cleared, with his points. */
  const changeAs = (key: string) => set(() => {
    const ok = new Set(playersFor(key).map((p) => String(p.id)));
    setUseAs(key);
    setPicks(picks.map((p) => (!p.id || ok.has(p.id) ? p : { id: "", rows: [] })));
  });

  const go = async () => {
    setBusy(true); setErr({ error: "", errors: [] });
    // shares the kept id with the calculator: a use that got no answer there (or here) is never sent as a second one
    const { reply: r } = await sendGrantUse(slug, { eventId, optionItemId: line.optionItemId, ...(usedAs ? { as: useAs } : {}) }, request, requestId, viewer);
    setBusy(false);
    if (r.ok) return onDone(`${line.label} used${usedAs ? ` as ${usedAs}` : ""}. An admin will apply it in Madden.`);
    // the earlier try had gone through: close, so another tap can't use a second one
    if (r.code === "duplicate") return onDone("An earlier try had already gone through, so nothing new was used. Check Your uses.");
    setErr({ error: r.error, errors: r.errors }); setStage("form");
    router.refresh(); // used elsewhere, expired or over a limit: show the page as it is now
  };

  return (
    <Sheet title={`Use ${line.label}`} locked={busy} onClose={onClose}>
      {stage === "form" ? (
        <>
          {radios.length > 1 && (
            <fieldset className="store-choice">
              <legend>Use it as</legend>
              {radios.map((k) => {
                const rule = pointsEffect(catalog, k), nobody = playersFor(k).length === 0;
                return (
                  <label key={k}>
                    <input type="radio" name="rd-as" checked={useAs === k} disabled={nobody && k !== line.grantKey} onChange={() => changeAs(k)} />{" "}
                    <span>{itemLabel(catalog, k)} <span className="muted small">{rule ? `${rule.points} points` : ""}{rule && isLineOnly(rule.positions) ? ", offensive linemen only" : ""}{nobody ? " (none of your players can take it)" : ""}</span></span>
                  </label>
                );
              })}
            </fieldset>
          )}
          {ota && (
            <p className="muted small">
              {ota.points} points to spend on {maxPlayers === 2 ? "one or two players" : "one player"}{perAttribute ? `, at most +${perAttribute} on one attribute` : ", as many as you like on one attribute"}.
              {seasonCapped ? ` Nothing goes above season ${capSeason}'s cap of ${cap}.` : ` No season cap: ratings stop at ${MAX_RATING}.`} <strong>{ota.points - used} left.</strong>
            </p>
          )}
          {kind === "custom_grant" && <p className="muted small">Pick a player if it&apos;s about one, and say what you want below.</p>}
          {picks.map((p, i) => (
            <PlayerBlock key={i} index={i} pick={p} choices={choices} player={shown.get(Number(p.id))} ota={Boolean(ota)} cap={cap} attributes={attributes} max={ota?.points}
              onChange={(next) => set(() => setPicks(picks.map((x, j) => (j === i ? next : x))))}
              onRemove={picks.length > 1 ? () => set(() => setPicks(picks.filter((_, j) => j !== i))) : undefined} />
          ))}
          {ota && picks.length < maxPlayers && <button type="button" className="btn-link" onClick={() => set(() => setPicks([...picks, { id: "", rows: [] }]))}>Split with a second player</button>}
          {step && <p className="small">{devWords(step.from)}</p>}
          {pickOne && (
            <fieldset className="store-choice">
              <legend>What should it do?</legend>
              {pickOne.map((c) => (
                <label key={c.key}><input type="radio" name="store-choice" checked={choice === c.key} onChange={() => set(() => setChoice(c.key))} /> {c.label}</label>
              ))}
            </fieldset>
          )}
          {ask && <p className="muted small">{ask}</p>}
          {kind === "mini_or_bulk" && unit("mini") && unit("bulk") && (
            <fieldset className="store-choice">
              <legend>How many of each? You have {line.left}.</legend>
              <label><input type="number" inputMode="numeric" min={0} max={line.left} value={mini} placeholder="0" onChange={(e) => set(() => setMini(e.target.value))} /> <span>{unit("mini")!.label} <span className="muted small">{choiceShort(unit("mini")!)}</span></span></label>
              <label><input type="number" inputMode="numeric" min={0} max={line.left} value={bulk} placeholder="0" onChange={(e) => set(() => setBulk(e.target.value))} /> <span>{unit("bulk")!.label} <span className="muted small">{choiceShort(unit("bulk")!)}</span></span></label>
            </fieldset>
          )}
          {(kind === "custom" || kind === "custom_grant") && (
            <div className="field">
              <label htmlFor="rd-note">What should the admin do?</label>
              <textarea id="rd-note" value={note} maxLength={NOTE_MAX} rows={3} onChange={(e) => set(() => setNote(e.target.value))} />
            </div>
          )}
          {choices.length === 0 && <p className="muted small">None of your players can take this right now.</p>}
          {touched && !check.ok && <ul className="store-fix">{check.errors.map((e) => <li key={e}>{e}</li>)}</ul>}
          <Problems error={err.error} errors={err.errors} />
          <div className="store-actions">
            <button type="button" className="btn btn-primary" disabled={!check.ok} onClick={() => setStage("review")}>Review</button>
            <button type="button" className="btn btn-quiet" onClick={onClose}>Cancel</button>
          </div>
        </>
      ) : (
        <>
          <p>You&apos;re about to use <strong>{line.label}</strong>{usedAs && <> as an <strong>{usedAs}</strong></>}. An admin applies it in Madden.</p>
          {check.ok && <Effect details={check.details} />}
          <p className="muted small">You can&apos;t undo this yourself.</p>
          <Problems error={err.error} errors={err.errors} />
          <div className="store-actions">
            <button type="button" className="btn btn-primary" disabled={busy || !check.ok} onClick={go}>{busy ? "Using…" : "Confirm and use"}</button>
            <button type="button" className="btn btn-quiet" disabled={busy} onClick={() => setStage("form")}>Back</button>
          </div>
        </>
      )}
    </Sheet>
  );
}

function Effect({ details }: { details: UseDetails }) {
  const rule = details.effect?.kind === "dev" ? details.effect : null;
  return (
    <ul className="store-effect">
      {details.players.map((p) => {
        const add = details.add?.[p.id];
        const what = add ? Object.entries(add).map(([a, n]) => `+${n} ${a}`).join(", ")
          : details.units ? unitsText(details.units, details.effect)
          : rule ? devWords(rule.from) : "";
        return <li key={p.id}><strong>{p.name}</strong> ({p.position}){what ? `: ${what}` : ""}</li>;
      })}
      {choiceLine(details) && <li>{choiceLine(details)}</li>}
      {details.note && <li>Note: {details.note}</li>}
    </ul>
  );
}
