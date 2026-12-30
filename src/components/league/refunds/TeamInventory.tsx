// A team's Inventory tab: what its member holds and has used, and where each use stands (src/lib/refunds/inventory.ts).
import type { Team } from "@/lib/league/types";
import type { GrantEventLines, Inventory, UseLine } from "@/lib/refunds/inventory";
import { SUPER_BOWL_USE_BY } from "@/lib/redemptions/superBowl";
import { wheelUseByText } from "@/lib/redemptions/wheel";
import { RefundButton, UnlockButton } from "./InventoryButtons";

const ET = { timeZone: "America/New_York" } as const;
const day = (iso: string) => new Date(iso).toLocaleDateString("en-US", { ...ET, month: "short", day: "numeric" });
const when = (iso: string) => new Date(iso).toLocaleString("en-US", { ...ET, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) + " ET";

function useByText(e: { useBy: string | null; superBowl: boolean; wheelWeek?: number }): string | null {
  if (e.useBy) return `Use by ${when(e.useBy)}`;
  if (e.wheelWeek != null) return wheelUseByText(e.wheelWeek);
  return e.superBowl ? SUPER_BOWL_USE_BY : null;
}

export function TeamInventory({ slug, team, inventory }: { slug: string; team: Team; inventory: Inventory }) {
  if (inventory.state === "cpu") return <p className="muted">The {team.name} are a CPU team, so there is no inventory to show.</p>;
  if (inventory.state === "unlinked") return <p className="muted">{team.user} hasn&apos;t linked Discord to this team yet, so there is no inventory to show.</p>;
  if (inventory.state === "unread") return <p className="notice error" role="alert">Couldn&apos;t load the inventory just now. Reload to try again.</p>;
  const { store, events, problems } = inventory;
  return (
    <div className="store-page">
      {problems.length > 0 && <div className="notice error" role="alert">{problems.map((p) => <p key={p} style={{ margin: 0 }}>{p}</p>)}</div>}
      {store && (
        <>
          <section className="panel tbl-wrap" aria-labelledby="inv-held">
            <h3 id="inv-held" className="store-h">Store items held</h3>
            {store.held.length === 0 ? <p className="muted store-note">Nothing held.</p> : (
              <table className="tbl">
                <thead><tr><th>Item</th><th className="num">Qty</th></tr></thead>
                <tbody>{store.held.map((h, i) => <tr key={`${h.label}-${i}`}><td>{h.label}</td><td className="num">{h.qty}</td></tr>)}</tbody>
              </table>
            )}
          </section>
          <section className="panel tbl-wrap" aria-labelledby="inv-store">
            <h3 id="inv-store" className="store-h">Store uses</h3>
            {store.uses.length === 0 ? <p className="muted store-note">Nothing used yet.</p> : <Uses slug={slug} kind="store" uses={store.uses} />}
            <p className="muted small store-note">A refund can be asked for in the 24 hours after a use is marked applied.</p>
          </section>
        </>
      )}
      {events?.map((e) => <Event key={e.id} slug={slug} event={e} />)}
      {events && events.length === 0 && <p className="muted">No redeemed items.</p>}
      {!store && !events && problems.length === 0 && <p className="muted">Nothing to show yet.</p>}
    </div>
  );
}

function Event({ slug, event }: { slug: string; event: GrantEventLines }) {
  const by = useByText(event);
  return (
    <section className="panel tbl-wrap" aria-label={event.title}>
      <h3 className="store-h">{event.title} <span className="muted small">{event.option}{by ? ` · ${by}` : ""}</span></h3>
      <table className="tbl">
        <thead><tr><th>Redeemed item</th><th className="num">Left</th><th className="num">Used</th><th>Use by</th><th aria-label="Unlock" /></tr></thead>
        <tbody>
          {event.items.map((i) => (
            <tr key={`${i.redemptionId}-${i.optionItemId}`}>
              <td>{i.label}</td>
              <td className="num">{i.left}<span className="muted">/{i.granted}</span></td>
              <td className="num">{i.used}</td>
              <td>{i.unlocked ? "Unlocked by an admin" : i.returned ? "Refunded after the use-by: still usable" : i.expired ? "Expired" : i.useBy ? day(i.useBy) : event.wheelWeek != null ? `Week ${event.wheelWeek} advance` : event.superBowl ? "Super Bowl advance" : "No date"}</td>
              <td>{i.canUnlock && <UnlockButton slug={slug} redemptionId={i.redemptionId} optionItemId={i.optionItemId} item={i.label} />}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {event.uses.length > 0 && <Uses slug={slug} kind="grant" uses={event.uses} />}
    </section>
  );
}

function Uses({ slug, kind, uses }: { slug: string; kind: "store" | "grant"; uses: UseLine[] }) {
  return (
    <table className="tbl">
      <thead><tr><th>Used</th><th>Item and players</th><th>State</th><th aria-label="Refund" /></tr></thead>
      <tbody>
        {uses.map((u) => (
          <tr key={u.useId}>
            <td className="nw">{day(u.usedAt)}</td>
            <td>
              <strong>{u.item}</strong>
              {u.players.map((p) => <div key={p} className="small">{p}</div>)}
            </td>
            <td>{u.state}</td>
            <td>
              {u.refund && (
                <>
                  <RefundButton slug={slug} kind={kind} useId={u.useId} item={u.item} />
                  {u.refund.until && <div className="muted small">until {when(u.refund.until)}</div>}
                </>
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
