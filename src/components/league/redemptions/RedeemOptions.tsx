"use client";
// The option cards of one event: pick one, confirm ("This is final"), done. Before picking opens they are only shown.
import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "../Toaster";
import { Sheet } from "../store/StoreClient";
import { grantDescription } from "@/lib/redemptions/inventory";
import type { RedemptionOption } from "@/lib/redemptions/types";
import type { Catalog } from "@/lib/store/catalogDoc/types";
import { postRedemption } from "./post";

function Items({ option, catalog }: { option: RedemptionOption; catalog: Catalog }) {
  return (
    <ul className="rd-items">
      {option.items.map((i) => {
        const does = grantDescription(i.grantKey, catalog);
        return (
          <li key={i.id}>
            <span className="rd-n">{i.qty} ×</span>
            <span>{i.label}{does && <span className="rd-does muted small">{does}</span>}</span>
          </li>
        );
      })}
    </ul>
  );
}

export function RedeemOptions({ slug, eventId, title, options, catalog, open }: { slug: string; eventId: string; title: string; options: RedemptionOption[]; catalog: Catalog; open: boolean }) {
  const router = useRouter();
  const [picked, setPicked] = useState<RedemptionOption | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const close = () => { setPicked(null); setErr(""); };
  const go = async (o: RedemptionOption) => {
    setBusy(true); setErr("");
    const r = await postRedemption(slug, "redeem", { eventId, optionId: o.id });
    setBusy(false);
    if (r.ok) { toast(`You picked ${o.label}`); setPicked(null); router.refresh(); return; }
    setErr(r.error);
    router.refresh(); // picked elsewhere, closed, or the options changed: show the page as it is now
  };
  return (
    <>
      <div className="rd-cards">
        {options.map((o) => (
          <div key={o.id} className="rd-card">
            <h4>{o.label}</h4>
            <Items option={o} catalog={catalog} />
            {open && <button type="button" className="btn btn-primary" onClick={() => setPicked(o)}>Pick {o.label}</button>}
          </div>
        ))}
      </div>
      {picked && (
        <Sheet title={`Pick ${picked.label}`} locked={busy} onClose={close}>
          <p className="muted small">{title}</p>
          <Items option={picked} catalog={catalog} />
          <p><strong>This is final.</strong> You get one pick for this event and can&apos;t change it.</p>
          {err && <div className="notice error store-err" role="alert">{err}</div>}
          <div className="store-actions">
            <button type="button" className="btn btn-primary" disabled={busy} onClick={() => go(picked)}>{busy ? "Saving…" : `Confirm ${picked.label}`}</button>
            <button type="button" className="btn btn-quiet" disabled={busy} onClick={close}>Back</button>
          </div>
        </Sheet>
      )}
    </>
  );
}
