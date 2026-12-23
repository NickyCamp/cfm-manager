// What the admin panel does once an award winner is saved (src/app/api/leagues/[slug]/admin/route.ts): correct the
// bets that already settled on another winner, then settle the open ones. A correction that fails (migration 0031 not
// run, a failed read) is reported and never stops settling.

/** A market whose settled bets should have gone to `winners`. */
export type Correction = { market: string; winners: Set<string>; title: string };
/** A bet already corrected once that needs a second change: `due` is what's still to add (+) or take back (−) by hand. */
export type Stuck = { userId: string; trade: number; due: number };
/** `writtenOff`: what play wallets didn't have, so couldn't be taken back. */
export type Corrected = { fixed: number; stuck: Stuck[]; failed: number; users: Set<string>; writtenOff: number };

/** Returns the reply for the admin. `correct`, `settle`, `refresh` and `names` are passed in (and faked in tests). */
export async function correctAndSettle(a: {
  title: string; tickets: boolean;
  correct: () => Promise<Corrected>;
  /** `unsettled` null: nothing could be read; otherwise the markets left unsettled. */
  settle: () => Promise<{ n: number; unsettled: string[] | null }>;
  refresh: () => Promise<unknown>;
  names: (userIds: string[]) => Promise<Map<string, string>>;
}): Promise<string> {
  let fix: Corrected = { fixed: 0, stuck: [], failed: 0, users: new Set(), writtenOff: 0 };
  let notCorrected = "";
  try {
    fix = await a.correct();
  } catch (e) {
    notCorrected = (e as Error).message;
    console.error("award correction", notCorrected);
  }
  const settled = await a.settle();
  await a.refresh().catch(() => {});
  const money = (x: number) => (a.tickets ? `${Math.round(x).toLocaleString("en-US")} Tickets` : `$${x.toFixed(2)}`);
  const parts = [`${a.title} saved: the market settles on Madden's winner.`];
  if (settled.n) parts.push(`${settled.n} open bet${settled.n === 1 ? "" : "s"} settled.`);
  if (fix.fixed) parts.push(`${fix.fixed} bet${fix.fixed === 1 ? "" : "s"} that had settled on a different winner ${fix.fixed === 1 ? "was" : "were"} corrected (${fix.users.size} member${fix.users.size === 1 ? "" : "s"})${a.tickets ? "; the corrections go in the next payouts report" : ""}.`);
  if (fix.writtenOff >= 0.01) parts.push(`⚠️ ${money(fix.writtenOff)} couldn't be taken back because a wallet stops at 0, and was written off.`);
  if (fix.stuck.length) {
    const n = fix.stuck.length, shown = fix.stuck.slice(0, 5);
    const names = await a.names([...new Set(shown.map((s) => s.userId))]).catch(() => new Map<string, string>());
    const each = shown.map((s) => `${names.get(s.userId) || "Member"} (trade #${s.trade}): ${s.due > 0 ? "add" : "take back"} ${money(Math.abs(s.due))}`);
    parts.push(`⚠️ ${n} bet${n === 1 ? " was" : "s were"} already corrected once and need${n === 1 ? "s" : ""} fixing by hand: ${each.join("; ")}${n > shown.length ? `; +${n - shown.length} more` : ""}.`);
  }
  if (fix.failed) parts.push(`⚠️ ${fix.failed} correction${fix.failed === 1 ? "" : "s"} couldn't be confirmed: save the winner again to retry (none is ever paid twice).`);
  if (!settled.unsettled || settled.unsettled.length) parts.push("⚠️ Open bets weren't all settled (a read or a settlement failed): save the winner again in a minute.");
  if (notCorrected) parts.push(`⚠️ Bets that had already settled weren't all corrected. ${notCorrected}`);
  return parts.join(" ");
}
