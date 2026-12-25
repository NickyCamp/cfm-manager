// The admin pages' refund list (server side): read on its own, so the page is as before when it can't be (migration 0036 not run, say).
import { leagueBySlug } from "@/lib/discord/links";
import { loadAdminRefunds } from "@/lib/refunds/site";
import { willGive } from "@/lib/refunds/text";
import type { RefundKind } from "@/lib/refunds/rules";
import { RefundQueue } from "./RefundQueue";

/** Only for a page that has already checked the viewer is a league admin. */
export async function AdminRefunds({ slug, kind }: { slug: string; kind: RefundKind }) {
  const row = await leagueBySlug(slug).catch(() => null);
  const refunds = row ? await loadAdminRefunds(row.id, slug, kind) : null;
  if (refunds === "error") {
    return (
      <section className="panel tbl-wrap" aria-label="Refunds to undo">
        <h3 className="store-h">Refunds to undo</h3>
        <p className="notice error" role="alert">Couldn&apos;t load the refunds just now. Reload to try again.</p>
      </section>
    );
  }
  if (!row || !refunds) return null;
  const names = (row.settings?.storeTracker as { names?: Record<string, string> } | undefined)?.names;
  return <RefundQueue slug={slug} refunds={refunds} names={names} willGive={Object.fromEntries(refunds.map((r) => [r.requestId, willGive(r)]))} />;
}
