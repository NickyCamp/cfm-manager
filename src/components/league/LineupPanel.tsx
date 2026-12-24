"use client";
// The lineup panel of the team Abilities tab: what each player runs, which abilities are new, moved or kept,
// how abilities on different players help each other (in plain words), and gaps the team could fill.
// It reads lineupView.ts, the same view the Discord lineup picture is drawn from, so the two say the same thing.
// It updates with the scheme, pins and the show filter, because it reads the live recommendation.

import { useState } from "react";
import type { TeamRecommendation } from "@/lib/league/abilityRecommender";
import {
  LINEUP_FILTER_LABEL, lineupSentences, lineupView, slotChange, type LineupFilter, type SlotChange,
} from "@/lib/league/lineupView";

const CHANGE_WORD: Record<Exclude<SlotChange, "keep">, string> = { new: "New", up: "Up a tier", move: "Moved", fix: "Rule fix" };
const SHOWN_SENTENCES = 6;
const TIER_WORD = (tier: string, slotN: number) => (slotN === 0 ? "X-Factor" : tier === "Single" ? "X-Factor" : tier);

export const cardAnchor = (playerId: number) => `abrec-p-${playerId}`;

export function LineupPanel({ rec, show, onJump }: {
  rec: TeamRecommendation;
  show: LineupFilter;
  /** Open a player's card (the caller scrolls to it and moves focus there). */
  onJump: (playerId: number) => void;
}) {
  const view = lineupView(rec, show);
  const sentences = lineupSentences(rec, view, 30);
  const [allLinks, setAllLinks] = useState(false);
  const shown = allLinks ? sentences : sentences.slice(0, SHOWN_SENTENCES);

  return (
    <section className="panel abrec-lineup" aria-labelledby="abrec-lineup-h">
      <div className="section-head">
        <h3 id="abrec-lineup-h">Lineup <span className="muted small">· {LINEUP_FILTER_LABEL[show]} · {view.changes} {view.changes === 1 ? "change" : "changes"}</span></h3>
      </div>

      {view.players.length === 0 ? (
        <p className="muted small" style={{ margin: 0 }}>No Superstar or X-Factor players here.</p>
      ) : (
        <ul className="abrec-lu-list">
          {view.players.map((r) => (
            <li key={r.player.id} className="abrec-lu-row">
              <div className="abrec-lu-who">
                <a href={`#${cardAnchor(r.player.id)}`} className="strong" onClick={(e) => { e.preventDefault(); onJump(r.player.id); }}>
                  {r.player.name}
                  <span className="sr-only">, open card</span>
                </a>
                <span className="muted small"> {r.player.pos} {r.player.ovr}{r.player.starter ? "" : " · backup"}</span>
              </div>
              <ul className="abrec-lu-chips" aria-label={`${r.player.name}'s recommended abilities`}>
                {[...r.slots].sort((a, b) => a.slotN - b.slotN).filter((s) => s.recommended).map((s) => {
                  const change = slotChange(s);
                  const tier = TIER_WORD(s.recommended!.tier, s.slotN);
                  return (
                    <li key={s.slotN} className={`abrec-lc abrec-lc-${change}`}>
                      <span className={`tier tier-${tier.toLowerCase()}`}>{tier}</span>
                      <span className="abrec-lc-t">{s.recommended!.title}</span>
                      {s.recommended!.estimated && <span className="tag est">estimated</span>}
                      {change === "keep"
                        ? <span className="sr-only"> (kept)</span>
                        : <span className={`abrec-lc-w abrec-lc-w-${change}`}>{CHANGE_WORD[change]}</span>}
                    </li>
                  );
                })}
                {r.slots.every((s) => !s.recommended) && <li className="muted small">Nothing to place</li>}
              </ul>
            </li>
          ))}
        </ul>
      )}

      {view.noSlots.length > 0 && (
        <p className="small abrec-lu-note">
          <strong>No ability slots yet:</strong>{" "}
          {view.noSlots.map((r) => `${r.player.name} (${r.player.pos} ${r.player.ovr})`).join(", ")}.
        </p>
      )}

      <div className="abrec-lu-sub">
        <h4 className="abrec-story-h" id="abrec-lineup-links">Helps each other</h4>
        {sentences.length === 0 ? (
          <p className="small muted" style={{ margin: 0 }}>No abilities in this view help each other yet.</p>
        ) : (
          <>
            <ul className="abrec-story-list" aria-labelledby="abrec-lineup-links">
              {shown.map((s) => (
                <li key={s.id}>
                  {s.text}
                  {s.reachesOutside && show !== "team" && <span className="muted small"> (also reaches players outside this view)</span>}
                </li>
              ))}
            </ul>
            {sentences.length > SHOWN_SENTENCES && (
              <p className="small" style={{ margin: "6px 0 0" }}>
                <button type="button" className="pl-link" aria-expanded={allLinks} onClick={() => setAllLinks((v) => !v)}>
                  {allLinks ? "Show fewer" : `Show ${sentences.length - SHOWN_SENTENCES} more`}
                </button>
              </p>
            )}
          </>
        )}
      </div>

      {view.gaps.length > 0 && (
        <div className="abrec-lu-sub">
          <h4 className="abrec-story-h" id="abrec-lineup-gaps">Gaps</h4>
          <ul className="abrec-story-list" aria-labelledby="abrec-lineup-gaps">
            {view.gaps.map((g) => <li key={g.id}>{g.text}</li>)}
          </ul>
        </div>
      )}

      <p className="hint abrec-lu-hint">
        The pairing bonuses between players are our estimates. EA does not publish them, so they only break close calls between abilities that score about the same.
      </p>
    </section>
  );
}
