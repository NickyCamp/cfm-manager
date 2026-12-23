import type { Metadata } from "next";
import { getLeagueData } from "@/lib/league/load";
import { buildTradeData, parseTrade } from "@/lib/league/tradeData";
import { NoData } from "@/components/league/bits";
import { TradeTool } from "./TradeTool";
import { getMyTeam } from "@/lib/league/myTeam";
import { loadPickLedger, NO_PICK_TRADES, ownedPicks } from "@/lib/league/pickLedgerLoad";

export const metadata: Metadata = { title: "Trade Tool" };
type Props = { params: Promise<{ slug: string }>; searchParams: Promise<Record<string, string | undefined>> };

/**
 * Trade cap rules (Madden): the team trading a player away takes this season's
 * share of his bonus as dead money now and the rest of his uncharged bonus next
 * season. The team getting him pays only his salary, guarantees included; his
 * bonus stays behind. The math lives in lib/league/tradeMath.ts, shared with
 * the Discord trade proposal.
 */
export default async function TradesPage({ params, searchParams }: Props) {
  const { slug } = await params;
  const sp = await searchParams;
  const d = await getLeagueData(slug);
  if (!d) return <NoData />;
  const ledger = await loadPickLedger(slug, d).catch(() => null);
  const td = buildTradeData(d, ownedPicks(ledger));
  const { a, b } = parseTrade(td, sp);
  // Nothing picked yet: start with the visitor's own team as Team 1.
  const mine = a.team == null && b.team == null ? await getMyTeam(slug).catch(() => null) : null;
  const initial = { a: a.team ?? mine?.id ?? null, b: b.team, pa: a.players, pb: b.players, ka: a.picks, kb: b.picks };

  return (
    <main className="page league-page">
      <div className="wrap">
        <h2>Trade Tool</h2>
        <p className="muted" style={{ maxWidth: "68ch" }}>
          Pick two teams and what each one sends. Below, see what the trade does to each team&apos;s cap, year by year, dead money included,
          and a trade score built for a user league. Once both sides agree, submit it to post the proposal in the league&apos;s Discord.
        </p>
        {!ledger && <p className="hint" role="status">{NO_PICK_TRADES}: the pick lists don&apos;t show who holds what. Check the picks before you submit.</p>}
        <TradeTool slug={slug} year={td.year} firstDraft={td.firstDraft} orderFinal={td.orderFinal} draftYears={td.draftYears} years={td.years} capSet={td.capSet} players={td.players} teams={td.teams} initial={initial} />
      </div>
    </main>
  );
}
