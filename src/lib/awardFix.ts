// What the admin panel does once an award winner is saved (src/app/api/leagues/[slug]/admin/route.ts): correct the
// bets that already settled on another winner, then settle the open ones. A correction that fails (migration 0031 not
// run, a failed read) is reported and never stops settling.

export type Corrected = { fixed: number; stuck: number; failed: number; users: Set<string> };
export type Correction = { market: string; winners: Set<string>; title: string };

/** Returns the reply for the admin. `correct`, `settle` and `refresh` are passed in (and faked in tests). */
export async function correctAndSettle(a: {
  title: string; tickets: boolean; corrections: Correction[];
  correct: (c: Correction) => Promise<Corrected>;
  settle: () => Promise<number>;
  refresh: () => Promise<unknown>;
}): Promise<string> {
  const fix: Corrected = { fixed: 0, stuck: 0, failed: 0, users: new Set() };
  let notCorrected = "";
  try {
    for (const c of a.corrections) {
      const f = await a.correct(c);
      fix.fixed += f.fixed; fix.stuck += f.stuck; fix.failed += f.failed;
      f.users.forEach((u) => fix.users.add(u));
    }
  } catch (e) {
    notCorrected = (e as Error).message;
    console.error("award correction", notCorrected);
  }
  const settled = await a.settle();
  await a.refresh().catch(() => {});
  const parts = [`${a.title} saved: the market settles on Madden's winner.`];
  if (settled) parts.push(`${settled} open bet${settled === 1 ? "" : "s"} settled.`);
  if (fix.fixed) parts.push(`${fix.fixed} bet${fix.fixed === 1 ? "" : "s"} that had settled on a different winner ${fix.fixed === 1 ? "was" : "were"} corrected (${fix.users.size} member${fix.users.size === 1 ? "" : "s"})${a.tickets ? "; the corrections go in the next payouts report" : ""}.`);
  if (fix.stuck) parts.push(`⚠️ ${fix.stuck} bet${fix.stuck === 1 ? " was" : "s were"} already corrected once and need${fix.stuck === 1 ? "s" : ""} fixing by hand.`);
  if (fix.failed) parts.push(`⚠️ ${fix.failed} correction${fix.failed === 1 ? "" : "s"} couldn't be confirmed: save the winner again to retry (none is ever paid twice).`);
  if (notCorrected) parts.push(`⚠️ Bets that had already settled weren't all corrected. ${notCorrected}`);
  return parts.join(" ");
}
