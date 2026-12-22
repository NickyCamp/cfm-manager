"use client";
// What a member holds from one event, and using it: pick the player (or players) and the details, review, confirm. The same checks the
// server runs (src/lib/redemptions/grantCheck.ts) run here for quick feedback; the server checks again and has the last word.
import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "../Toaster";
import { addOf, newId, PlayerBlock, Problems, Sheet, type Pick } from "../store/StoreClient";
import { checkGrantUse, devStepKey, grantKind, grantPlayer, grantPlayers, type GrantRequest } from "@/lib/redemptions/grantCheck";
import type { HeldGrant } from "@/lib/redemptions/holdings";
import { MINI_STEROID, SPECIAL_BULK, unitsText } from "@/lib/redemptions/specials";
import type { UseData } from "@/lib/redemptions/site";
import { DEV_NAMES, DEV_RULES, NOTE_MAX, STEROID_CHOICES, type PlayerInfo, type UseDetails } from "@/lib/store/eligibility";
import { ITEM_BY_KEY } from "@/lib/store/items";
import { limitErrorForUse } from "@/lib/store/limits";
import { isOtaKey, MAX_RATING, OTA_MAX_PLAYERS, OTA_RULES, otaSeasonCap } from "@/lib/store/rules";
import { seasonOf } from "@/lib/store/report";
import { postRedemption } from "./post";
import { when } from "./text";

type Props = { slug: string; eventId: string; held: HeldGrant[]; use: UseData | null; counts: boolean; capped: boolean };

/** Why the season's limits leave nothing to do with this item now, or null. A Dev Increase depends on the player: the form says. */
function limitReached(h: HeldGrant, use: UseData, counts: boolean): string | null {
  if (!counts) return null;
  const error = (key: string) => limitErrorForUse(use.starts, use.now, use.uses, key);
  if (grantKind(h.grantKey) === "mini_or_bulk") return error("steroid") && error("bulking");
  return ITEM_BY_KEY.has(h.grantKey) ? error(h.grantKey) : null;
}

export function HeldGrants({ slug, eventId, held, use, counts, capped }: Props) {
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
            const full = use && h.left > 0 && !h.expired ? limitReached(h, use, counts) : null;
            return (
              <tr key={h.optionItemId}>
                <td>{h.label}<div className="muted small">{!h.useBy ? "No use-by date" : h.expired ? `Expired ${when(h.useBy)}` : `Use by ${when(h.useBy)}`}</div></td>
                <td className="num">{h.left} of {h.granted}{h.expired && h.left > 0 ? " expired" : ""}</td>
                <td className="num">
                  {h.left > 0 && !h.expired && use?.team && (
                    <>
                      <button type="button" className="btn btn-primary store-btn" disabled={Boolean(full)} onClick={() => setOpen(h.optionItemId)}>{full ? "Limit reached" : "Use"}</button>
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
      {line && use && <UseGrantDialog slug={slug} eventId={eventId} line={line} use={use} counts={counts} capped={capped}
        onClose={() => setOpen(null)} onDone={(t) => { setOpen(null); toast(t); router.refresh(); }} />}
    </>
  );
}

function UseGrantDialog({ slug, eventId, line, use, counts, capped, onClose, onDone }: {
  slug: string; eventId: string; line: HeldGrant; use: UseData; counts: boolean; capped: boolean; onClose: () => void; onDone: (text: string) => void;
}) {
  const router = useRouter();
  const [requestId] = useState(newId);
  const kind = grantKind(line.grantKey);
  const ota = isOtaKey(line.grantKey) ? OTA_RULES[line.grantKey] : null;
  const perAttribute = ota && capped ? ota.perAttribute : null;
  const season = Math.max(1, seasonOf(use.now, use.starts));
  const cap = capped ? otaSeasonCap(season) : MAX_RATING;
  // ratings and dev traits as they will be once the waiting uses are applied (and with applied dev steps the data doesn't show yet)
  const shown = useMemo(() => new Map(use.roster.map((p) => [p.id, grantPlayer(p, use.pending, use.applied)] as const)), [use]);
  const choices: PlayerInfo[] = useMemo(() => grantPlayers(line.grantKey, use.roster, use.pending, use.applied), [line.grantKey, use]);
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
    ...(line.grantKey === "steroid" ? { choice } : {}),
    ...(kind === "custom" || kind === "custom_grant" ? { note } : {}),
    ...(kind === "mini_or_bulk" ? { units: { mini: Number(mini || 0), bulk: Number(bulk || 0) } } : {}),
  };
  const check = checkGrantUse(line.grantKey, line.label, line.left, request,
    { roster: new Map(use.roster.map((p) => [p.id, p] as const)), pending: use.pending, applied: use.applied, uses: use.uses, starts: use.starts, now: new Date(use.now), counts, capped });
  const used = picks.reduce((a, p) => a + p.rows.reduce((b, r) => b + (Number(r.pts) || 0), 0), 0);
  const set = (fn: () => void) => { setTouched(true); setErr({ error: "", errors: [] }); fn(); };
  const picked = shown.get(Number(picks[0]?.id));
  const step = kind === "dev_step" && picked ? devStepKey(picked) : null;

  const go = async () => {
    setBusy(true); setErr({ error: "", errors: [] });
    const r = await postRedemption(slug, "use", { eventId, optionItemId: line.optionItemId, requestId, ...request });
    setBusy(false);
    if (r.ok) return onDone(`${line.label} used. An admin will apply it in Madden.`);
    setErr({ error: r.error, errors: r.errors }); setStage("form");
    router.refresh(); // used elsewhere, expired or over a limit: show the page as it is now
  };

  return (
    <Sheet title={`Use ${line.label}`} locked={busy} onClose={onClose}>
      {stage === "form" ? (
        <>
          {ota && (
            <p className="muted small">
              {ota.points} points to spend on {OTA_MAX_PLAYERS === 2 ? "one or two players" : "players"}{perAttribute ? `, at most +${perAttribute} on one attribute` : ", as many as you like on one attribute"}.
              {capped ? ` Nothing goes above season ${season}'s cap of ${cap}.` : ` No season cap: ratings stop at ${MAX_RATING}.`} <strong>{ota.points - used} left.</strong>
            </p>
          )}
          {kind === "custom_grant" && <p className="muted small">Pick a player if it&apos;s about one, and say what you want below.</p>}
          {picks.map((p, i) => (
            <PlayerBlock key={i} index={i} pick={p} choices={choices} player={shown.get(Number(p.id))} ota={Boolean(ota)} cap={cap}
              onChange={(next) => set(() => setPicks(picks.map((x, j) => (j === i ? next : x))))}
              onRemove={picks.length > 1 ? () => set(() => setPicks(picks.filter((_, j) => j !== i))) : undefined} />
          ))}
          {ota && picks.length < OTA_MAX_PLAYERS && <button type="button" className="btn-link" onClick={() => set(() => setPicks([...picks, { id: "", rows: [] }]))}>Split with a second player</button>}
          {step && <p className="small">{DEV_NAMES[DEV_RULES[step].from]} → <strong>{DEV_NAMES[DEV_RULES[step].to]}</strong></p>}
          {line.grantKey === "steroid" && (
            <fieldset className="store-choice">
              <legend>What should it do?</legend>
              {Object.entries(STEROID_CHOICES).map(([k, text]) => (
                <label key={k}><input type="radio" name="steroid" checked={choice === k} onChange={() => set(() => setChoice(k))} /> {text}</label>
              ))}
            </fieldset>
          )}
          {kind === "mini_or_bulk" && (
            <fieldset className="store-choice">
              <legend>How many of each? You have {line.left}.</legend>
              <label><input type="number" inputMode="numeric" min={0} max={line.left} value={mini} placeholder="0" onChange={(e) => set(() => setMini(e.target.value))} /> <span>{MINI_STEROID.label} <span className="muted small">{MINI_STEROID.effect}</span></span></label>
              <label><input type="number" inputMode="numeric" min={0} max={line.left} value={bulk} placeholder="0" onChange={(e) => set(() => setBulk(e.target.value))} /> <span>{SPECIAL_BULK.label} <span className="muted small">{SPECIAL_BULK.effect}</span></span></label>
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
          <p>You&apos;re about to use <strong>{line.label}</strong>. An admin applies it in Madden.</p>
          {check.ok && <Effect details={check.details} itemKey={check.itemKey} />}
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

function Effect({ details, itemKey }: { details: UseDetails; itemKey: string }) {
  const rule = DEV_RULES[itemKey];
  return (
    <ul className="store-effect">
      {details.players.map((p) => {
        const add = details.add?.[p.id];
        const what = add ? Object.entries(add).map(([a, n]) => `+${n} ${a}`).join(", ")
          : details.units ? unitsText(details.units)
          : rule ? `${DEV_NAMES[rule.from]} → ${DEV_NAMES[rule.to]}` : "";
        return <li key={p.id}><strong>{p.name}</strong> ({p.position}){what ? `: ${what}` : ""}</li>;
      })}
      {details.choice && <li>{STEROID_CHOICES[details.choice]}</li>}
      {details.note && <li>Note: {details.note}</li>}
    </ul>
  );
}
