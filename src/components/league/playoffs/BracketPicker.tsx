"use client";

// The playoff bracket of a scenario: tap the winner of each game through to the Super Bowl.

import { BRACKET_ROUNDS, type Bracket, type Slot } from "@/lib/league/scenarioBracket";
import type { ScTeam } from "@/lib/league/scenario";
import { TeamBadge } from "@/components/league/TeamBadge";

export function BracketPicker({ bracket, teams, onPick }: { bracket: Bracket; teams: Map<number, ScTeam>; onPick: (slot: number, team: number) => void }) {
  const champ = teams.get(bracket.slots[12]?.winner ?? 0);
  return (
    <>
      <div className="pc-bracket">
        {BRACKET_ROUNDS.map((label, round) => (
          <div className="panel po-round" key={label}>
            <h4>{label}</h4>
            {bracket.slots.filter((s) => s.round === round).map((s, i, all) => (
              <div key={s.key}>
                {s.conf && all[i - 1]?.conf !== s.conf && (
                  <p className="pc-conf small muted">
                    {s.conf}
                    {round === 0 && ` · bye: #1 ${teams.get(bracket.byes.find((b) => b.conf === s.conf)?.team ?? 0)?.name ?? ""}`}
                  </p>
                )}
                <Match slot={s} teams={teams} seedOf={bracket.seedOf} label={`${s.conf ?? ""} ${label}`.trim()} onPick={onPick} />
              </div>
            ))}
          </div>
        ))}
      </div>
      <p className="pc-champ" aria-live="polite">{champ ? `Champion: ${champ.city} ${champ.name}` : "Pick each game through to the Super Bowl."}</p>
    </>
  );
}

function Match({ slot, teams, seedOf, label, onPick }: { slot: Slot; teams: Map<number, ScTeam>; seedOf: Map<number, number>; label: string; onPick: (slot: number, team: number) => void }) {
  const played = Boolean(slot.real?.f);
  const ready = Boolean(slot.home && slot.away);
  const row = (id: number | undefined, score: number | undefined) => {
    const t = teams.get(id ?? 0);
    return (
      <button type="button" className="pc-side" disabled={played || !ready} aria-pressed={Boolean(id && slot.winner === id)} onClick={() => id && onPick(slot.key, id)}>
        <span className="pc-seed">{id && seedOf.has(id) ? `#${seedOf.get(id)}` : ""}</span>
        <TeamBadge team={t} size={24} />
        <span className="pc-name">{t ? t.name : "TBD"}</span>
        {played && <span className="pc-rec">{score}</span>}
      </button>
    );
  };
  return (
    <div className="pc-match" role="group" aria-label={`${label}${played ? ", final" : ""}`}>
      {row(slot.away, slot.real?.as)}
      {row(slot.home, slot.real?.hs)}
    </div>
  );
}
