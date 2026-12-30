import type { Metadata } from "next";
import { getLeagueData } from "@/lib/league/load";
import { weekTitle } from "@/lib/league/derive";
import { awardChoices, awardDefs, marketBook } from "@/lib/league/markets";
import { warmMarketBook } from "@/lib/league/marketBookCache";
import { leagueBySlug, discordOf } from "@/lib/discord/links";
import { closeTimes, fmtET, isCommissioner, ledgerRows, readBetCaps, readEconomy, viewer } from "@/lib/marketStore";
import { owedByMember } from "@/lib/payoutLines";
import { discordLinkOf, ticketsConfig, type TicketsSetting } from "@/lib/tickets";
import { AdminPanel, type AdminData } from "@/components/league/AdminPanel";
import { prizeRulesOf } from "@/lib/marketMode";
import { listGameWeeks, readGameChannels } from "@/lib/discord/gameChannels";
import { redemptionSummary } from "@/lib/redemptions/site";
import { seasonOk } from "@/lib/redemptions/wheel";
import { wheelSummary } from "@/lib/redemptions/wheelSite";
import { knownAbilityTitles } from "@/lib/league/audit";
import { rulesFrom, rulesVersion, unreadableRules } from "@/lib/league/rules";
import abilitiesData from "@/lib/league/abilities-data.json";
import type { RulesEditorData } from "@/components/league/RulesEditor";
import type { LeagueData } from "@/lib/league/types";

export const metadata: Metadata = { title: "Admin" };
type Props = { params: Promise<{ slug: string }> };

// League admin panel (Nick, 2026-11-14: "an admin panel on the site with all the commands").
// Everything the Discord admin commands do, for the league's commissioner or owner.
export default async function AdminPage({ params }: Props) {
  const { slug } = await params;
  const [v, d, lg] = await Promise.all([viewer(slug), getLeagueData(slug), leagueBySlug(slug)]);
  const commish = Boolean(v.leagueId && v.userId && (await isCommissioner(v.leagueId, v.userId).catch(() => false)));
  if (!commish || !d || !v.leagueId || !lg) {
    return (
      <main className="page league-page"><div className="wrap">
        <h2>Admin</h2>
        <p className="muted">{!v.userId ? "Sign in to see this page." : "Only the league's commissioner can use the admin panel."}</p>
      </div></main>
    );
  }
  let ticketsUnread = false;
  const cfg = await ticketsConfig(slug, { strict: true }).catch((e: Error) => { console.error("admin page tickets setting", slug, e.message); ticketsUnread = true; return null; });
  const tickets = Boolean(cfg);
  const teams = new Map(d.teams.map((t) => [t.id, t.abbr]));
  const name = (g: (typeof d.games)[number]) => `${teams.get(g.away) ?? "?"} @ ${teams.get(g.home) ?? "?"}`;
  const [caps, eco, closes, unapplied, redemptions, wheels] = await Promise.all([
    readBetCaps(v.leagueId, tickets), readEconomy(v.leagueId), closeTimes(v.leagueId, d.season.year),
    tickets ? ledgerRows(v.leagueId, { unapplied: true }) : Promise.resolve([]),
    redemptionSummary(v.leagueId),
    wheelSummary(v.leagueId, seasonOk(d.season) ? d.season : null),
  ]);
  if (eco.error) console.error("admin page house rules", slug, eco.error);
  // members owed / owing; lines that may already have been sent are kept out of what's owed (payoutLines.ts)
  // a lookup that fails isn't "no Discord linked": the panel says it couldn't check
  const owed = await Promise.all(owedByMember(unapplied, Date.now()).map(async (u) => {
    try { return { ...u, discord: (await discordLinkOf(u.userId))?.id ?? null }; }
    catch (e) { console.error("admin page discord link", slug, (e as Error).message); return { ...u, discord: null, discordUnread: true }; }
  }));
  const week = d.games.filter((g) => g.stage === d.season.stage && g.week === d.season.week && g.home && g.away);
  const finals = d.games.filter((g) => g.home && g.away && (g.final || (g.stage === d.season.stage && g.week <= d.season.week))).sort((a, b) => b.week - a.week || b.id - a.id).slice(0, 24);
  const own = (lg.settings?.tickets || null) as TicketsSetting | null;
  const guild = discordOf(lg);
  const mc = lg.settings?.marketChannels as { categoryId?: string } | undefined;
  const gcWeeks = listGameWeeks(readGameChannels(lg.settings?.gameChannels));

  // Madden's award winners (entered here; EA's export doesn't include them)
  await warmMarketBook(slug, d);
  const book = marketBook(d);
  const awardList = [...awardDefs(d).map((a) => ({ key: a.key, title: a.fullTitle, pos: a.cat === "posawards" })), { key: "award-coy", title: "Coach of the Year", pos: false }]
    .sort((a, b) => Number(a.pos) - Number(b.pos) || (a.key === "award-mvp" ? -1 : b.key === "award-mvp" ? 1 : 0) || (a.key === "award-coy" ? -1 : b.key === "award-coy" ? 1 : 0));
  const awards = awardList.map((a) => {
    const choices = awardChoices(d, book, a.key);
    const winner = d.awardResults?.[a.key] ?? null;
    if (winner && !choices.some((c) => c.id === winner)) {
      const p = d.players.find((x) => String(x.id) === winner), t = d.teams.find((x) => String(x.id) === winner);
      choices.unshift({ id: winner, label: a.key === "award-coy" ? (t ? `${t.city} ${t.name}` : winner) : p ? `${p.first} ${p.last} · ${p.pos}` : winner });
    }
    return { ...a, winner, choices };
  });

  const data: AdminData = {
    rules: rulesEditorData(lg.settings, d),
    awards, awardsOpen: d.games.some((g) => g.stage === 1 && g.week <= 17 && g.home && g.away && !g.final),
    slug, tickets, field: cfg?.field ?? own?.field ?? "cash",
    redemptions, wheels,
    caps: caps.caps, eco: eco.economy,
    unread: { tickets: ticketsUnread, caps: Boolean(caps.error), eco: Boolean(eco.error) },
    owed: owed.sort((a, b) => a.name.localeCompare(b.name)),
    week: week.map((g) => ({ id: g.id, name: name(g), kickoff: closes.get(g.id)?.closeAt ?? null, kickoffText: closes.get(g.id) ? fmtET(closes.get(g.id)!.closeAt) : null, final: Boolean(g.final) })),
    finals: finals.map((g) => ({ id: g.id, name: `${name(g)} · ${weekTitle(d, g.stage, g.week)}${g.final ? "" : " · not final yet"}`, kickoffText: closes.get(g.id) ? `${closes.get(g.id)!.kind === "verified" ? "verified" : "listed"} ${fmtET(closes.get(g.id)!.closeAt)}` : "no kickoff on record" })),
    discord: { linked: Boolean(guild), markets: Boolean(mc?.categoryId), games: gcWeeks.length > 0, gameWeeks: gcWeeks },
    seasonTitle: `${d.season.year} ${d.season.title}`,
    // Option B ignores /betcap (marketTrade.ts): say so on the page, with the limits that do apply
    prize: own?.mode === "prize" ? prizeRulesOf(lg.settings) : null,
  };
  return (
    <main className="page league-page markets-page">
      <div className="wrap">
        <h2>Admin</h2>
        <p className="muted">Everything the Discord admin commands do, for the commissioner. Changes apply to the site and Discord straight away.</p>
        <AdminPanel data={data} />
      </div>
    </main>
  );
}

// The Rules tab's starting point. A failure here only costs that tab.
function rulesEditorData(settings: Record<string, unknown>, d: LeagueData): RulesEditorData | null {
  try {
    const { rules, note } = rulesFrom(settings);
    const base = Object.values((abilitiesData as { abilities: Record<string, { title: string }> }).abilities).map((a) => a.title);
    return {
      rules, note, version: rulesVersion(settings), unreadable: unreadableRules(settings),
      stored: settings?.rules != null || settings?.audit != null,
      titles: knownAbilityTitles(d, base),
    };
  } catch (e) {
    console.error("rules editor: couldn't load", (e as Error).message);
    return null;
  }
}
