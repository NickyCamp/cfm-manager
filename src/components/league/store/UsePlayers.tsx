import type { QueueView } from "@/lib/store/queueText";

/** A queued use's players on the admin pages: what to do for each and, under him, the earlier uses those numbers count on (the same lines
 *  the Discord queue post shows). */
export function UsePlayers({ players }: { players: QueueView["players"] }) {
  return (
    <ul className="store-effect" style={{ margin: "4px 0 0" }}>
      {players.map((p) => (
        <li key={`${p.name}-${p.position}`}>
          <strong>{p.name}</strong> ({p.position}){p.todo ? `: ${p.todo}` : ""}
          {p.warning ? <div className="small store-bad">{p.warning}</div> : null}
          {p.note?.split("\n").map((line) => <div key={line} className="muted small">{line}</div>)}
        </li>
      ))}
    </ul>
  );
}
