// One team's picks as small chips: the public Draft tab's row and the team page's Draft tab.
import type { HeldPick } from "@/lib/draft/holdings";

export function PickChips({ team, picks }: { team: number; picks: HeldPick[] }) {
  return (
    <ul className="draft-held">
      {picks.map((p) => (
        <li key={`${p.round}-${p.orig.id}`} className={p.orig.id !== team ? "traded" : undefined}>
          <b>R{p.round}</b>{p.pick !== null && ` #${p.pick}`}{p.orig.id !== team && ` via ${p.orig.abbr}`}
        </li>
      ))}
      {!picks.length && <li className="muted">No picks</li>}
    </ul>
  );
}
