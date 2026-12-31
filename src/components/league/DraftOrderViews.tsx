"use client";
// Admin → Draft → Pick order, both ways of looking at the same unsaved changes: one team's picks (to compare with that
// team in Madden) and every round in order. DraftAdmin.tsx holds the changes and saves them.
import { TradeChoice } from "./TradeChoice";
import type { DraftView } from "@/lib/discord/draft";
import { numberLabels, numberOf, ownerOf, picksElsewhere, skipOf, teamPicks, type Edits } from "@/lib/draft/adminEdits";
import { flagsOf, type NumberFlags } from "@/lib/draft/numbers";

export type Pick = DraftView["rounds"][number]["picks"][number];

export type OrderProps = {
  view: DraftView;
  edits: Edits;
  flags: NumberFlags;
  move: (p: Pick, team: number) => void;
  skip: (p: Pick, v: boolean | null) => void;
  number: (p: Pick, v: number | null) => void;
  trade: (key: string, trade: string) => void;
};

const MARK = { skip: "Skip", sim: "Simmed", cpu: "CPU", "": "Picking" } as const;
const skipValue = (s: boolean | null) => (s === null ? "" : s ? "skip" : "pick");
const roundOf = (p: Pick) => Number(p.key.split("-")[0]);
const abbrOf = (view: DraftView) => {
  const map = new Map(view.teams.map((t) => [t.id, t.abbr]));
  return (id: number) => map.get(id) ?? "?";
};
const isEdited = (e: Edits, p: Pick) => p.key in e.owners || p.key in e.skips || p.key in e.numbers;
type Props_<K extends keyof OrderProps> = { [P in K]: OrderProps[P] };

function NumberBox({ p, edits, number, name }: { p: Pick; name: string } & Props_<"edits" | "number">) {
  return (
    <input className="draft-num" inputMode="numeric" maxLength={3} placeholder="Madden #" autoComplete="off" aria-label={`${name}: Madden's overall number`}
      value={numberOf(edits, p) ?? ""} onChange={(e) => { const v = e.target.value.replace(/\D/g, ""); number(p, v ? Number(v) : null); }} />
  );
}

const Flags = ({ flags, id }: { flags: NumberFlags; id: string }) => <>{flagsOf(flags, id).map((f) => <span key={f} className="draft-flag">{f}</span>)}</>;

/** "Which trade?" for a pick whose owner was changed on this page to other than the tracker's. */
function Trade({ p, view, edits, trade, label }: { p: Pick; label: string } & Props_<"view" | "edits" | "trade">) {
  const owner = ownerOf(edits, p);
  if (!(p.key in edits.owners) || view.trackerDown || owner === p.auto) return null;
  return <TradeChoice trades={view.trades.filter((t) => t.teams.includes(p.auto) && t.teams.includes(owner))} value={edits.attach[p.key] ?? ""} onChange={(v) => trade(p.key, v)} label={label} />;
}

export function ByTeam({ view, edits, flags, move, number, trade, team, setTeam }: OrderProps & { team: number; setTeam: (t: number) => void }) {
  const rows = view.rounds.flatMap((r) => r.picks);
  const abbr = abbrOf(view);
  const { held, gone } = teamPicks(rows, edits, team);
  const groups = picksElsewhere(rows, edits, team, view.teams.map((t) => t.id));
  const name = (p: Pick) => `Round ${roundOf(p)}, ${abbr(p.orig)}'s pick`;
  const numbered = numberLabels(rows, edits);
  return (
    <div className="draft-team">
      <label className="draft-team-select">Team
        <select value={team} onChange={(e) => setTeam(Number(e.target.value))}>
          {view.teams.map((t) => {
            const theirs = teamPicks(rows, edits, t.id).held;
            return <option key={t.id} value={t.id}>{t.abbr} · {theirs.length === 1 ? "1 pick" : `${theirs.length} picks`}{theirs.some((p) => flagsOf(flags, p.key).length) ? " · check" : ""}</option>;
          })}
        </select>
      </label>
      <p className="muted small">{abbr(team)} holds <strong>{held.length === 1 ? "1 pick" : `${held.length} picks`}</strong> of {rows.length}. Compare them with Madden and type the overall number it shows beside each.</p>
      <ol className="draft-picks draft-mine">
        {held.map((p) => (
          <li key={p.key} className={isEdited(edits, p) ? "edited" : ""}>
            <span className="draft-pick-name"><strong>Round {roundOf(p)}</strong> <span className="muted small">est. #{p.pick}{p.orig !== team && ` · via ${abbr(p.orig)}`}</span></span>
            <NumberBox p={p} edits={edits} number={number} name={name(p)} />
            <span className="draft-under">
              <select value={team} aria-label={`${name(p)}: move to`} onChange={(e) => move(p, Number(e.target.value))}>
                {view.teams.map((t) => <option key={t.id} value={t.id}>{t.id === team ? `With ${t.abbr}` : `Move to ${t.abbr}`}</option>)}
              </select>
              {p.key in edits.owners && <span className="small">Unsaved: from {abbr(p.owner)}</span>}
              <Flags flags={flags} id={p.key} />
            </span>
            <Trade p={p} view={view} edits={edits} trade={trade} label={`${name(p)}: which trade?`} />
          </li>
        ))}
        {!held.length && <li className="muted">No picks.</li>}
      </ol>
      {gone.length > 0 && (
        <>
          <h4>Moved off {abbr(team)}, not saved yet</h4>
          <ul className="draft-picks draft-mine">
            {gone.map((p) => (
              <li key={p.key} className="edited">
                <span className="draft-pick-name"><strong>Round {roundOf(p)}</strong> <span className="muted small">{[numbered(p), p.orig !== team && `via ${abbr(p.orig)}`, `now with ${abbr(ownerOf(edits, p))}`].filter(Boolean).join(" · ")}</span></span>
                <button type="button" className="btn btn-quiet" onClick={() => move(p, team)}>Undo</button>
                <Trade p={p} view={view} edits={edits} trade={trade} label={`${name(p)}: which trade?`} />
              </li>
            ))}
          </ul>
        </>
      )}
      <label className="draft-team-select">Add a pick to {abbr(team)}
        <select value="" onChange={(e) => { const p = rows.find((x) => x.key === e.target.value); if (p) move(p, team); }}>
          <option value="">Choose from another team&apos;s picks…</option>
          {groups.map((g) => (
            <optgroup key={g.holder} label={`Held by ${abbr(g.holder)}`}>
              {g.picks.map((p) => <option key={p.key} value={p.key}>{[`Round ${roundOf(p)}`, numbered(p), `${abbr(p.orig)}'s pick`].filter(Boolean).join(" · ")}</option>)}
            </optgroup>
          ))}
        </select>
      </label>
    </div>
  );
}

export function ByRound({ view, edits, flags, move, skip, number, trade }: OrderProps) {
  const abbr = abbrOf(view);
  const compare = Boolean(view.verified) && !view.trackerDown;
  return (
    <>
      <p className="muted small">The left number is the site&apos;s estimate. The box takes Madden&apos;s overall number.</p>
      {view.rounds.map((r) => {
        const flagged = r.picks.filter((p) => flagsOf(flags, p.key).length).length;
        return (
          <details key={r.round} className="draft-round">
            <summary>
              Round {r.round} <span className="muted small">{r.time === "Simmed" ? "simmed" : `${r.time} per pick`}{r.picks.some((p) => isEdited(edits, p)) ? " · unsaved changes" : ""}{flagged ? ` · ${flagged} flagged` : ""}{compare && r.picks.some((p) => ownerOf(edits, p) !== p.auto) ? " · differs from tracker" : ""}</span>
            </summary>
            <ol className="draft-picks">
              {r.picks.map((p) => {
                const owner = ownerOf(edits, p), edited = isEdited(edits, p);
                return (
                  <li key={p.key} className={edited ? "edited" : ""}>
                    <span className="draft-no">{p.pick}</span>
                    <select value={owner} aria-label={`Pick ${p.pick}: owner`} onChange={(e) => move(p, Number(e.target.value))}>
                      {view.teams.map((t) => <option key={t.id} value={t.id}>{t.abbr}</option>)}
                    </select>
                    <NumberBox p={p} edits={edits} number={number} name={`Pick ${p.pick}`} />
                    <span className={`draft-mark ${p.mark === "skip" ? "skip" : ""}`}>{edited ? "Unsaved" : MARK[p.mark]}</span>
                    <span className="draft-under">
                      <select value={skipValue(skipOf(edits, p))} aria-label={`Pick ${p.pick}: skip`} onChange={(e) => skip(p, e.target.value === "" ? null : e.target.value === "skip")}>
                        <option value="">Auto</option>
                        <option value="skip">Skip</option>
                        <option value="pick">Don&apos;t skip</option>
                      </select>
                      <span className="muted small draft-detail">
                        {[owner !== p.orig && `via ${abbr(p.orig)}`, edited ? "save to update" : p.mark !== "cpu" && p.user, !view.trackerDown && owner !== p.auto && `tracker: ${abbr(p.auto)}`].filter(Boolean).join(" · ")}
                      </span>
                      <Flags flags={flags} id={p.key} />
                    </span>
                    <Trade p={p} view={view} edits={edits} trade={trade} label={`Pick ${p.pick}: which trade?`} />
                  </li>
                );
              })}
            </ol>
          </details>
        );
      })}
    </>
  );
}
