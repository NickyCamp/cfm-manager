// The admin pages' list of applied uses made by members who manage no team now (Nick, 2026-12-25): no team's inventory tab shows them, so
// an admin refunds them from here. Read on its own, so the page is as before when it can't be (migration 0036 not run, say).
import { leagueBySlugStrict } from "@/lib/discord/links";
import { loadFormerUses } from "@/lib/refunds/site";
import type { RefundKind } from "@/lib/refunds/rules";
import { RefundButton } from "./InventoryButtons";

const day = (iso: string) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "America/New_York" });

/** Only for a page that has already checked the viewer is a league admin. */
export async function FormerUses({ slug, kind }: { slug: string; kind: RefundKind }) {
  const row = await leagueBySlugStrict(slug).catch((e) => { console.error(`refunds: couldn't read the league ${slug}: ${(e as Error).message}`); return undefined; });
  // the league couldn't be read: say so rather than show nothing
  if (row === undefined) return <CouldntLoad title="Applied uses of former managers" />;
  const uses = row ? await loadFormerUses(row.id, slug, kind) : null;
  if (!row || uses === null) return null;
  const names = (row.settings?.storeTracker as { names?: Record<string, string> } | undefined)?.names;
  return (
    <section className="panel tbl-wrap" aria-labelledby={`fu-${kind}`}>
      <h3 id={`fu-${kind}`} className="store-h">Applied uses of former managers{uses === "error" ? "" : ` (${uses.length})`}</h3>
      {uses === "error" ? <p className="notice error" role="alert">Couldn&apos;t load this list just now. Reload to try again.</p>
        : uses.length === 0 ? <p className="muted store-note">None. Uses of members who still manage a team are refunded from that team&apos;s Inventory tab.</p> : (
          <table className="tbl">
            <thead><tr><th>Used</th><th>Member</th><th>Item and players</th><th aria-label="Refund" /></tr></thead>
            <tbody>
              {uses.map((u) => (
                <tr key={u.useId}>
                  <td className="nw">{day(u.usedAt)}</td>
                  <td>{names?.[u.discordId] ?? "Former member"}</td>
                  <td><strong>{u.item}</strong>{u.players.map((p) => <div key={p} className="small">{p}</div>)}</td>
                  <td><RefundButton slug={slug} kind={kind} useId={u.useId} item={u.item} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
    </section>
  );
}

function CouldntLoad({ title }: { title: string }) {
  return (
    <section className="panel tbl-wrap" aria-label={title}>
      <h3 className="store-h">{title}</h3>
      <p className="notice error" role="alert">Couldn&apos;t load this list just now. Reload to try again.</p>
    </section>
  );
}
