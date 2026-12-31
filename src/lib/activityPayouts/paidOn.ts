// "No undo after it's paid" (Nick, 2026-12-30): a free miss used on an old miss can't be undone once a payment or a top-up has
// included what it added. The season's pay: the payment noted the spend on its record (spentMark). The No Miss bonus, told simply
// and on the safe side: a season's record holds (or may hold) a bonus above what that season gives without the spend. Undone after
// that, the same free miss could raise, and be paid for, somewhere else.
import { safeFreeLedger, seasonUsers, type ActivityState } from "@/lib/discord/activity";
import { namedLock } from "@/lib/discord/lock";
import type { LeagueData } from "@/lib/league/types";
import { coveredBonus, payUsers, recordedBonus, recordsOf, spentOn, streakCfgOf, type Member, type PayoutRecord } from "./rules";
import { safeStreaks } from "./streak";

/** Held while a bonus top-up, or a payment that takes in a used free miss, reads its figures and takes its row, and while a free miss
 *  is taken back, so neither slips past the other. */
export const payoutLock = namedLock("activityPayouts");
export const PAYMENT_BUSY = "A payment is being recorded right now. Try again in a moment. If this keeps showing, it clears by itself within 11 minutes.";

/** Which of the spends `ids` a payment has paid for. Throws when that can't be told. `records`: every season's. */
export function paidSpends(o: { slug: string; st: ActivityState; d: LeagueData; settings: Record<string, unknown>; members: Member[]; records: PayoutRecord[]; ids: readonly string[] }): Set<string> {
  const { slug, st, d, members, records } = o;
  const { ledger, note } = safeFreeLedger(st, d, members, records);
  if (note) throw new Error(note);
  const paid = new Set(records.flatMap(spentOn).filter((id) => o.ids.includes(id)));
  if (!ledger) return paid;
  // counted as on even when the league has switched it off since: what was paid was worked out with it on
  const cfg = { ...streakCfgOf(o.settings, slug), on: true };
  for (const r of records) {
    const held = recordedBonus(r);
    if (!held) continue;
    // a top-up that left part of the rise out still has the free miss's part in it
    const bonus = coveredBonus([r], held);
    const season = r.season;
    const linked = r.discord_user_id ? members.filter((m) => m.discordId === r.discord_user_id).flatMap((m) => m.tags) : [];
    const theirs = ledger.spendsUpTo(season, [r.user_key, ...r.aliases, ...linked]).filter((id) => o.ids.includes(id));
    if (!theirs.length) continue;
    const users = payUsers(seasonUsers(st, d, season), members, null, { playsAs: st.stillHere?.[String(season)], left: st.leftLeague?.[String(season)] })
      .map((u) => ({ ...u, free: ledger.freeFor(season, u.keys), spent: ledger.spentFor(season, u.keys) }));
    const user = users.find((u) => recordsOf(u, [r]).length);
    for (const id of theirs) {
      const without = new Set([id]);
      const streak = user && safeStreaks({ slug, st, d, season, users, members, cfg, free: { ...ledger, spentFor: (y, k) => ledger.spentFor(y, k, without) } }).get(user.key);
      // no longer listed, or a streak that can't be told: it may be in there
      if (!streak?.known || bonus > streak.bonus) paid.add(id);
    }
  }
  return paid;
}
