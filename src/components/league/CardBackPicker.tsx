"use client";
// Card builder, the back: pick which ratings it lists (in order) and swap any season-stat slot for
// another stat. Nothing picked = the position's default list.

import { useState } from "react";
import { RATING_KEYS, RATING_LABEL, RATING_SHORT, type RatingKey } from "@/lib/league/ratings";
import { RATING_PICK_GROUPS, SEASON_STAT_GROUPS, backRatingMax, defaultBackRatings, defaultSeasonSlots } from "@/lib/league/cardStats";
import type { CardLayout } from "@/lib/league/cardLayout";

/** One pick moved a step earlier (-1) or later (1) in the list. */
export function movePick<T>(list: T[], i: number, by: -1 | 1): T[] {
  const j = i + by;
  if (j < 0 || j >= list.length) return list;
  const out = [...list];
  [out[i], out[j]] = [out[j], out[i]];
  return out;
}

/** The saved stat picks after slot i becomes `key` ("" = its default); empty slots at the end aren't kept. */
export function swapSlot(picks: string[], i: number, key: string, slots: number): string[] {
  const out = Array.from({ length: slots }, (_, j) => (j === i ? key : picks[j] || ""));
  while (out.length && !out[out.length - 1]) out.pop();
  return out;
}

type Props = { layout: CardLayout; pos: string; ratings?: number[]; played: boolean; onChange: (patch: Partial<CardLayout>) => void };

export function CardBackPicker({ layout, pos, ratings, played, onChange }: Props) {
  const picks = layout.backRatings, max = backRatingMax(layout.horizontal);
  const [picking, setPicking] = useState(picks.length > 0);
  const [q, setQ] = useState("");
  const slots = defaultSeasonSlots(pos);
  const find = q.trim().toLowerCase();
  const matches = (k: RatingKey) => !find || `${RATING_LABEL[k]} ${RATING_SHORT[k]}`.toLowerCase().includes(find);

  return (
    <>
      <h4 className="cb-h">Back: ratings</h4>
      {!ratings ? <p className="muted small">Ratings arrive with the next sync.</p> : !picking && !picks.length ? (
        <>
          <p className="muted small">Showing the default {pos} list: {defaultBackRatings(pos).map((k) => RATING_SHORT[k]).join(", ")}.</p>
          <div className="cb-chips">
            <button type="button" className="chip" onClick={() => { setPicking(true); onChange({ backRatings: defaultBackRatings(pos).slice(0, max) }); }}>Pick my own</button>
          </div>
        </>
      ) : (
        <>
          <p className="muted small" role="status">
            {Math.min(picks.length, max)} of {max}{picks.length > max ? `. ${picks.length - max} more saved for the horizontal card.` : ""}
            {!picks.length && ". Nothing picked, so the card shows the default list."}
          </p>
          <ol className="cb-picks">
            {picks.map((k, i) => (
              <li key={k} className={i >= max ? "off" : ""}>
                <b>{RATING_SHORT[k]}</b><span>{RATING_LABEL[k]}</span><em>{ratings[RATING_KEYS.indexOf(k)] ?? 0}</em>
                <button type="button" aria-label={`Move ${RATING_LABEL[k]} up`} disabled={i === 0} onClick={() => onChange({ backRatings: movePick(picks, i, -1) })}>↑</button>
                <button type="button" aria-label={`Move ${RATING_LABEL[k]} down`} disabled={i === picks.length - 1} onClick={() => onChange({ backRatings: movePick(picks, i, 1) })}>↓</button>
                <button type="button" aria-label={`Remove ${RATING_LABEL[k]}`} onClick={() => { setPicking(true); onChange({ backRatings: picks.filter((x) => x !== k) }); }}>×</button>
              </li>
            ))}
          </ol>
          <input type="search" className="cb-find" placeholder="Find a rating to add" aria-label="Find a rating to add" value={q} onChange={(e) => setQ(e.target.value)} />
          <div className="cb-add">
            {RATING_PICK_GROUPS.map((g) => {
              const keys = g.keys.filter((k) => !picks.includes(k) && matches(k));
              return keys.length ? (
                <div key={g.label}>
                  <span className="muted small">{g.label}</span>
                  <div className="cb-chips">
                    {keys.map((k) => <button type="button" key={k} className="chip" disabled={picks.length >= max} onClick={() => onChange({ backRatings: [...picks, k] })}>+ {RATING_LABEL[k]}</button>)}
                  </div>
                </div>
              ) : null;
            })}
          </div>
          <button type="button" className="pcard-flip" onClick={() => { setPicking(false); setQ(""); onChange({ backRatings: [] }); }}>Default ratings</button>
        </>
      )}

      <h4 className="cb-h">Back: season stats</h4>
      {!played && <p className="muted small">Before his first regular-season game the back shows only GP 0. Your picks show once he has played.</p>}
      {slots.map((s, i) => {
        // what the other slots show now, so a stat isn't listed twice
        const used = new Set(slots.map((o, j) => (j === i ? "" : layout.backStats[j] || o.key)));
        return (
          <label key={i} className="cb-slot">
            <span>Slot {i + 1}</span>
            <select value={layout.backStats[i] || ""} onChange={(e) => onChange({ backStats: swapSlot(layout.backStats, i, e.target.value, slots.length) })}>
              <option value="" disabled={used.has(s.key)}>Default ({s.label})</option>
              {SEASON_STAT_GROUPS.map((g) => (
                <optgroup key={g.label} label={g.label}>
                  {g.stats.filter((st) => st.key !== s.key).map((st) => <option key={st.key} value={st.key} disabled={used.has(st.key)}>{st.name}</option>)}
                </optgroup>
              ))}
            </select>
          </label>
        );
      })}
      {layout.backStats.length > 0 && <button type="button" className="pcard-flip" onClick={() => onChange({ backStats: [] })}>Default stats</button>}
    </>
  );
}
