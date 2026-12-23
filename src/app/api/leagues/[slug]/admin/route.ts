import { marketModeOf } from "@/lib/marketMode";
import { NextResponse, after } from "next/server";
import { supabaseAdmin } from "@/lib/supabase/server";
import { updateLeagueSettings } from "@/lib/leagueSettings";
import { forgetLeagueData, getLeagueData } from "@/lib/league/load";
import { awardDef, LEGACY_AWARD_KEYS, legacyAwardWinners, marketBook } from "@/lib/league/markets";
import { correctAwardBets, isCommissioner, memberNames, setCloseTime, settleFinished, verifyKickoff, viewer } from "@/lib/marketStore";
import { bookKey, ticketsConfig } from "@/lib/tickets";
import { markFromSite } from "@/lib/payoutLines";
import { refreshMarketGuide, postPayoutsNow, rebuildMarketChannels, refreshForMarket, refreshGame, syncMarketChannels } from "@/lib/discord/marketChannels";
import { refreshGameChannelMessage, removeGameChannels, syncGameChannels } from "@/lib/discord/gameChannels";
import { activityAdminAction } from "@/lib/discord/activityAdmin";
import { parseAbilityRules, parsePositionRules } from "@/lib/league/audit";
import { APPROVAL_KEY, approvalsOf, saveRules, toAuditRules, type SaveRulesResult } from "@/lib/league/rules";

// The site's admin panel (/l/<slug>/admin, Nick 2026-11-14): everything the Discord admin commands do,
// for the league's commissioner or owner. POST { action, ... }.
export const maxDuration = 300; // rebuilding the Discord channels can take a couple of minutes

export async function POST(req: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const v = await viewer(slug);
  if (!v.userId) return NextResponse.json({ error: "Sign in first." }, { status: 401 });
  if (!v.leagueId || !(await isCommissioner(v.leagueId, v.userId))) return NextResponse.json({ error: "Only the league's commissioner can do that." }, { status: 403 });
  const b = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!b || typeof b.action !== "string") return NextResponse.json({ error: "Bad request." }, { status: 400 });
  const db = supabaseAdmin();
  const me = (await memberNames([v.userId])).get(v.userId) || "Commissioner";
  const ok = (text: string) => NextResponse.json({ ok: true, text });
  const fail = (error: string, status = 400) => NextResponse.json({ error }, { status });
  const num = (x: unknown) => (x === "" || x == null ? undefined : Number(x));

  const saveSetting = async (key: string, patch: Record<string, unknown>) => {
    const r = await updateLeagueSettings(v.leagueId!, (settings) => {
      settings[key] = { ...((settings[key] as Record<string, unknown>) || {}), ...patch };
      return settings;
    });
    return r.ok ? undefined : r.error;
  };

  switch (b.action) {
    case "betcaps": {
      const perBet = num(b.perBet), perUser = num(b.perUser);
      if ([perBet, perUser].some((x) => x !== undefined && !(x >= 0))) return fail("Caps must be 0 or more.");
      const patch: Record<string, unknown> = {};
      if (perBet !== undefined) patch.perBet = perBet || null;
      if (perUser !== undefined) patch.perUserWeek = perUser || null;
      const e = await saveSetting("betCaps", patch);
      if (!e) await refreshMarketGuide(slug).catch(() => {});
      return e ? fail(e, 500) : ok("Bet caps saved.");
    }
    case "economy": {
      const cut = num(b.cut), floor = num(b.floor), fee = num(b.cashoutFee);
      if ([cut, fee].some((x) => x !== undefined && !(x >= 0 && x <= 50)) || (floor !== undefined && !(floor >= 0 && floor <= 20))) return fail("Cut and fee must be 0–50%, the lowest price 0–20%.");
      const patch: Record<string, unknown> = {};
      if (cut !== undefined) patch.cut = cut / 100;
      if (floor !== undefined) patch.floor = floor / 100;
      if (fee !== undefined) patch.cashoutFee = fee / 100;
      const e = await saveSetting("economy", patch);
      if (!e) await refreshMarketGuide(slug).catch(() => {});
      return e ? fail(e, 500) : ok("House rules saved.");
    }
    case "apply":
    case "undo": {
      const ids = Array.isArray(b.ids) ? (b.ids as unknown[]).map(Number).filter((x) => x > 0) : [];
      if (!ids.length) return fail("Nothing to change.");
      const r = await markFromSite(db, v.leagueId, b.action, ids, me);
      return r.ok ? ok(r.text) : fail(r.error, 500);
    }
    case "award": {
      // Madden's award winner (Nick, 2026-11-16: the formula's winners didn't match the game's)
      const d0 = await getLeagueData(slug);
      if (!d0) return fail("No league data yet.");
      const key = String(b.market || "");
      const winner = b.winner == null || b.winner === "" ? null : String(b.winner);
      const title = key === "award-coy" ? "Coach of the Year" : awardDef(d0, key)?.fullTitle;
      if (!title) return fail("Pick an award.");
      if (winner && (key === "award-coy" ? !d0.teams.some((t) => String(t.id) === winner) : !d0.players.some((p) => String(p.id) === winner))) return fail(`Pick the ${key === "award-coy" ? "team" : "player"} who won it.`);
      const year = String(d0.season.year);
      const saved = await updateLeagueSettings(v.leagueId, (settings) => {
        const awards = { ...((settings.awards as Record<string, Record<string, string>>) || {}) };
        const season = { ...(awards[year] || {}) };
        if (winner) season[key] = winner; else delete season[key];
        awards[year] = season;
        settings.awards = awards;
        return settings;
      });
      if (!saved.ok) return fail(saved.error || "Couldn't save that.", 500);
      forgetLeagueData(slug);
      if (!winner) return ok(`${title}: winner cleared. Bets that already settled stay as they were; pick the right winner to correct them.`);

      const d = await getLeagueData(slug);
      if (!d) return ok(`${title} saved.`);
      const tickets = Boolean(await ticketsConfig(slug).catch(() => null));
      const bk = bookKey(d.season.year, tickets);
      const by = `${me} (site)`;
      // bets that already settled on a different winner (the old formula, or an earlier pick). If they can't be
      // corrected (migration 0031 not run, a failed read), open bets still settle below.
      const fix = { fixed: 0, stuck: 0, failed: 0, users: new Set<string>() };
      const correct = async (market: string, winners: Set<string>, label: string) => {
        const f = await correctAwardBets({ leagueId: v.leagueId!, book: bk, market, winners, tickets, title: label, by });
        fix.fixed += f.fixed; fix.stuck += f.stuck; fix.failed += f.failed; f.users.forEach((u) => fix.users.add(u));
      };
      let notCorrected = "";
      try {
        await correct(key, new Set([winner]), title);
        // league-wide OPOY/DPOY/OROY/DROY bets from before the conference split
        for (const lk of LEGACY_AWARD_KEYS) {
          if (!key.startsWith(`${lk}-`)) continue;
          const w = legacyAwardWinners(d, lk);
          if (w) await correct(lk, w, `${title.replace(/^[A-Z]+ /, "")} (league-wide bet)`);
        }
      } catch (e) {
        notCorrected = (e as Error).message;
        console.error("award correction", notCorrected);
      }
      const settled = await settleFinished(v.leagueId, bk, d, marketBook(d), tickets);
      await refreshForMarket(slug, key).catch(() => {});
      const parts = [`${title} saved: the market settles on Madden's winner.`];
      if (settled) parts.push(`${settled} open bet${settled === 1 ? "" : "s"} settled.`);
      if (fix.fixed) parts.push(`${fix.fixed} bet${fix.fixed === 1 ? "" : "s"} that had settled on a different winner ${fix.fixed === 1 ? "was" : "were"} corrected (${fix.users.size} member${fix.users.size === 1 ? "" : "s"})${tickets ? "; the corrections go in the next payouts report" : ""}.`);
      if (fix.stuck) parts.push(`⚠️ ${fix.stuck} bet${fix.stuck === 1 ? " was" : "s were"} already corrected once and need${fix.stuck === 1 ? "s" : ""} fixing by hand.`);
      if (fix.failed) parts.push(`⚠️ ${fix.failed} correction${fix.failed === 1 ? "" : "s"} couldn't be confirmed: save the winner again to retry (none is ever paid twice).`);
      if (notCorrected) parts.push(`⚠️ Bets that had already settled weren't all corrected. ${notCorrected}`);
      return ok(parts.join(" "));
    }
    case "rules": {
      // Admin -> Rules (rules.ts, RulesEditor.tsx): the league's rules document. A save from an editor opened on rules that
      // have since changed is refused, and a saved document that can't be read is only replaced when the admin said so.
      let result = null as SaveRulesResult | null;
      const saved = await updateLeagueSettings(v.leagueId, (settings) => {
        result = saveRules(settings, b.rules, b.version, b.replaceUnreadable === true);
        return result.ok ? settings : null;
      });
      if (result && !result.ok) return fail(result.errors.join(" "), result.code === "invalid" ? 400 : 409);
      if (!saved.ok || !result?.ok) return fail(saved.error || "Couldn't save that.", 500);
      const { rules, version, note } = result;
      const unread = [...parseAbilityRules(toAuditRules(rules).abilities).errors, ...parsePositionRules(toAuditRules(rules).positions.changes).errors];
      const text = [
        "Rules saved. /audit and the Rules page use them right away.", note,
        unread.length ? `Some lines couldn't be read: ${unread.join("; ")}` : "",
      ].filter(Boolean).join(" ");
      return NextResponse.json({ ok: true, text, rules, version });
    }
    case "ruleapproval": {
      // Approve / Reject on the audit page, for position changes whose rule needs an admin's approval
      const key = String(b.key || ""), decision = String(b.decision || "");
      if (!APPROVAL_KEY.test(key) || !["approved", "rejected", "clear"].includes(decision)) return fail("Bad request.");
      const saved = await updateLeagueSettings(v.leagueId, (settings) => {
        const all = approvalsOf(settings);
        if (decision === "approved" || decision === "rejected") all[key] = { status: decision, by: v.userId!, at: new Date().toISOString() }; // the id only: settings are world-readable
        else delete all[key];
        settings.ruleApprovals = all;
        return settings;
      });
      if (!saved.ok) return fail(saved.error || "Couldn't save that.", 500);
      return ok(decision === "approved" ? "Approved." : decision === "rejected" ? "Rejected: it now counts as a violation." : "Undone: it's waiting for approval again.");
    }
    case "activity": {
      // Admin → Activity (activityAdmin.ts): user changes, CPU weeks, one-game fixes, past seasons
      const r = await activityAdminAction(slug, me, b);
      return r.ok ? ok(r.text) : fail(r.text);
    }
    case "payouts": return ok(await postPayoutsNow(slug));
    case "marketchannels": return ok(await rebuildMarketChannels(slug));
    case "marketupdate": return ok(await syncMarketChannels(slug));
    case "gamechannels": return ok(b.remove ? await removeGameChannels(slug, { week: num(b.week) }) : await syncGameChannels(slug, { week: num(b.week) }));
    case "kickoff":
    case "verify": {
      const d = await getLeagueData(slug);
      if (!d) return fail("No league data yet.");
      const gameId = Number(b.gameId), when = new Date(String(b.at || ""));
      if (!d.games.some((g) => g.id === gameId)) return fail("Pick a game.");
      if (Number.isNaN(when.getTime())) return fail("Pick a date and time.");
      if (b.action === "kickoff") {
        try { await setCloseTime(v.leagueId, d.season.year, gameId, when, { kind: "site", id: v.userId, name: me }); }
        catch (e) { return fail((e as Error).message, 500); }
        after(async () => { await refreshGameChannelMessage(slug, gameId); await refreshGame(slug, gameId).catch(() => {}); });
        return ok("Kickoff saved; the game channel updates in a moment.");
      }
      if (when.getTime() > Date.now()) return fail("A verified kickoff has to be in the past.");
      const tickets = Boolean(await ticketsConfig(slug).catch(() => null));
      const r = await verifyKickoff({ leagueId: v.leagueId, season: d.season.year, d, book: marketBook(d), gameId, kickoff: when, tickets, prize: (await marketModeOf(slug)).mode === "prize", by: { kind: "site", id: v.userId, name: me } });
      if (!r.ok) return fail(r.error);
      after(async () => { await refreshGameChannelMessage(slug, gameId); await refreshGame(slug, gameId).catch(() => {}); });
      if (r.pending) return ok(`Kickoff saved. The game isn't final yet, so ${r.pending} bet${r.pending === 1 ? "" : "s"} placed after it can only be voided once it is: verify again after the game is final.`);
      return ok(r.voided.length ? `Kickoff verified. Voided ${r.voided.length} bet${r.voided.length === 1 ? "" : "s"} placed after it; the corrections go in the next payouts report.` : "Kickoff verified. No bets were placed after it.");
    }
  }
  return fail("Unknown action.");
}
