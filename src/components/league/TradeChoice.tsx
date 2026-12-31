"use client";
// "Which trade?" for a pick whose owner is being changed: the synced trades between the two teams, or none.
import type { SyncedTrade } from "@/lib/draft/tradeAttach";

export function TradeChoice({ trades, value, onChange, label }: { trades: SyncedTrade[]; value: string; onChange: (key: string) => void; label: string }) {
  const chosen = trades.find((t) => t.key === value);
  return (
    <div className="draft-trade">
      <select aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">{trades.length ? "No trade (fix this draft only)" : "No synced trade between these teams"}</option>
        {trades.map((t) => <option key={t.key} value={t.key}>{t.when}: {t.what}</option>)}
      </select>
      <p className="small muted">{chosen ? `Adds the pick to that trade: ${chosen.when}: ${chosen.what}` : trades.length ? "Which trade was it? Choose one to add the pick to it." : "The change fixes this draft only."}</p>
    </div>
  );
}
