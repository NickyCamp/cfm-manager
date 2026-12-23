// The commissioner's queue of redeemed items' uses (the store queue's layout): what to apply in Madden with Applied / Cancel, and the
// latest handled ones, each applied one with where its check against Madden stands (redemptions/cron.ts). Rendered on the server; only the
// buttons run in the browser.
import { QueueButtons } from "@/components/league/store/QueueButtons";
import { ResolveButton } from "@/components/league/store/ResolveButton";
import type { AdminQueue } from "@/lib/redemptions/site";
import type { QueueView } from "@/lib/store/queueText";
import { verifyLine } from "@/lib/store/verify";
import { when } from "./text";

const day = (iso: string) => new Date(iso).toLocaleDateString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric" });

export function GrantQueue({ slug, queue }: { slug: string; queue: AdminQueue }) {
  if ("error" in queue) return <div className="notice error" role="alert">{queue.error}</div>;
  return (
    <>
      <section className="panel tbl-wrap" aria-labelledby="rq-todo">
        <h3 id="rq-todo" className="store-h">To apply ({queue.pending.length})</h3>
        {queue.pending.length === 0 ? <p className="muted store-note">Nothing waiting.</p> : (
          <table className="tbl">
            <thead><tr><th scope="col">Member</th><th scope="col">What to apply</th><th scope="col" aria-label="Handle" /></tr></thead>
            <tbody>
              {queue.pending.map((u) => (
                <tr key={u.requestId}>
                  <td><Who u={u} /><div className="muted small">{when(u.usedAt)}</div></td>
                  <td><Details u={u} /></td>
                  <td><QueueButtons slug={slug} requestId={u.requestId} item={u.item} cancelReady canCancel={u.cancellable} grant /></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      {!queue.notMatched && <p className="notice error" role="alert">Couldn&apos;t load the uses not seen in Madden just now. Reload to try again.</p>}

      {queue.notMatched && queue.notMatched.length > 0 && (
        <section className="panel tbl-wrap" aria-labelledby="rq-miss">
          <h3 id="rq-miss" className="store-h">Applied but not seen in Madden ({queue.notMatched.length})</h3>
          <table className="tbl">
            <thead><tr><th scope="col">Member</th><th scope="col">Item and players</th><th scope="col">What was seen</th></tr></thead>
            <tbody>
              {queue.notMatched.map((u) => (
                <tr key={u.requestId}>
                  <td><Who u={u} /><div className="muted small">{u.at ? when(u.at) : ""}</div></td>
                  <td><Details u={u} /></td>
                  <td>
                    {u.verifyNote ?? "Not seen in the synced ratings."}<div className="muted small">by {u.by ?? "?"} · <code>{u.requestId}</code></div>
                    {u.needsReview && <ResolveButton slug={slug} kind="use" requestId={u.requestId} grant />}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="muted small store-note">Check the item was applied to the right player and that the league has synced since. Custom items and Amnesty are never checked.</p>
        </section>
      )}

      {queue.history.length > 0 && (
        <section className="panel tbl-wrap" aria-labelledby="rq-hist">
          <h3 id="rq-hist" className="store-h">Recent history</h3>
          <table className="tbl">
            <thead><tr><th scope="col">Member</th><th scope="col">Item and players</th><th scope="col">Outcome</th></tr></thead>
            <tbody>
              {queue.history.map((u) => (
                <tr key={u.requestId}>
                  <td><Who u={u} /><div className="muted small">{u.at ? when(u.at) : ""}</div></td>
                  <td><Details u={u} /></td>
                  <td>
                    {u.status === "applied" ? "Applied" : u.reason ? `Cancelled: ${u.reason}` : "Cancelled"}<div className="muted small">by {u.by ?? "?"}</div>
                    {u.status === "applied" && verifyLine(u.verify, day) && <div className="small">{verifyLine(u.verify, day)}</div>}
                    {u.status === "applied" && u.verifyNote && <div className="muted small">{u.verifyNote}</div>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </>
  );
}

function Who({ u }: { u: QueueView }) {
  return <>{u.member}{u.team ? <div className="muted small">{u.team}</div> : null}</>;
}

/** The item, each player and exactly what to do for him. */
function Details({ u }: { u: QueueView }) {
  return (
    <>
      <strong>{u.item}</strong>
      {u.players.length > 0 && (
        <ul className="store-effect" style={{ margin: "4px 0 0" }}>
          {u.players.map((p) => <li key={`${p.name}-${p.position}`}><strong>{p.name}</strong> ({p.position}){p.todo ? `: ${p.todo}` : ""}</li>)}
        </ul>
      )}
      {u.note && <p className="small" style={{ margin: "4px 0 0" }}>Note: {u.note}</p>}
    </>
  );
}
