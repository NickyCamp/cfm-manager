"use client";
// The league admin panel's forms (/l/<slug>/admin), one tab per category. Each one posts to /api/leagues/<slug>/admin.
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { ActivityBonuses } from "@/components/league/ActivityBonuses";
import { ActivityPayouts } from "@/components/league/ActivityPayouts";
import { ActivitySection } from "@/components/league/ActivitySection";
import { TicketsSettingForm } from "@/components/league/markets/TicketsSettingForm";
import { CatalogEditor } from "@/components/league/store/CatalogEditor";
import { DraftAdmin } from "@/components/league/DraftAdmin";
import { RedemptionItems } from "@/components/league/redemptions/RedemptionItems";
import { SpecialRedemptions } from "@/components/league/redemptions/SpecialRedemptions";
import { WheelRedemptions } from "@/components/league/redemptions/WheelRedemptions";
import { RulesEditor, type RulesEditorData } from "@/components/league/RulesEditor";
import { BOT_INVITE_URL } from "@/lib/discord/invite";
import type { BetCaps } from "@/lib/marketStore";
import type { Economy } from "@/lib/league/marketTypes";
import type { PrizeRules } from "@/lib/marketMode";
import type { OwedMember } from "@/lib/payoutLines";
import type { RedemptionSummary } from "@/lib/redemptions/site";
import type { SummaryWheel } from "@/lib/redemptions/wheelSite";

export type AdminData = {
  slug: string; tickets: boolean; field: "cash" | "bank"; caps: BetCaps; eco: Economy;
  /** Settings that couldn't be read: the standard ones are shown, and can't be saved over the league's own. */
  unread?: { tickets?: boolean; caps?: boolean; eco?: boolean };
  owed: (OwedMember & { discord: string | null; discordUnread?: boolean })[];
  week: { id: number; name: string; kickoff: string | null; kickoffText: string | null; final: boolean }[];
  finals: { id: number; name: string; kickoffText: string }[];
  discord: { linked: boolean; markets: boolean; games: boolean; gameWeeks: string[] };
  seasonTitle: string;
  awards: { key: string; title: string; pos: boolean; winner: string | null; choices: { id: string; label: string }[] }[];
  awardsOpen: boolean;    // regular season still being played
  prize: PrizeRules | null; // the weekly prize league (Option B) is on: /betcap doesn't apply
  redemptions: RedemptionSummary; // special redemption events (src/lib/redemptions)
  wheels: SummaryWheel[] | null | "error"; // null: no migration yet, and the section is left out; "error": it says it couldn't read them
  rules: RulesEditorData | null; // the Rules tab; null: it couldn't be loaded
};

function useAction(slug: string) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<Record<string, { ok: boolean; text: string }>>({});
  const run = async (key: string, body: Record<string, unknown>) => {
    setBusy(key); setMsg((m) => ({ ...m, [key]: { ok: true, text: "Working…" } }));
    try {
      const res = await fetch(`/api/leagues/${encodeURIComponent(slug)}/admin`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const j = await res.json().catch(() => ({}));
      setMsg((m) => ({ ...m, [key]: res.ok ? { ok: true, text: j.text || "Done." } : { ok: false, text: j.error || "That didn't work." } }));
      if (res.ok) router.refresh();
    } catch { setMsg((m) => ({ ...m, [key]: { ok: false, text: "Couldn't reach the server." } })); }
    finally { setBusy(null); }
  };
  const note = (key: string) => (msg[key] ? <p className={`mk-msg ${msg[key].ok ? "ok" : "err"}`} role="status">{msg[key].text}</p> : null);
  return { run, busy, note };
}

// The other admin pages, listed on the "More tools" tab: [path under /l/<slug>, name, what it's for].
const TOOLS = [
  ["admin/audit", "Rule audits", "See who breaks the league\u2019s rules."],
  ["admin/amnesty", "Amnesty", "Rebuild a contract so cutting the player charges half the penalty."],
  ["admin/activity", "Activity fixes", "Fix activity tracking: a team\u2019s new user, a game\u2019s count or past seasons."],
  ["admin/store", "Store queue", "Store uses waiting to be done in Madden."],
  ["admin/api", "Agent API", "Read-only keys so AI agents and scripts can read league data."],
  ["markets/setup", "Setup guide", "Add the Markets to your league\u2019s Discord."],
  ["markets/activity", "Trade log", "Every bet, cancel, payout and kickoff change."],
] as const;

const pct = (x: number) => String(Math.round(x * 1000) / 10);
const localInput = (iso: string | null) => {
  if (!iso) return "";
  const d = new Date(iso); const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};

export function AdminPanel({ data }: { data: AdminData }) {
  const { run, busy, note } = useAction(data.slug);
  const T = data.tickets;
  const { tickets: ticketsUnread = false, caps: capsUnread = false, eco: ecoUnread = false } = data.unread ?? {};
  const unreadWhat = [ticketsUnread && "Tickets setting", capsUnread && "bet caps", ecoUnread && "house rules"].filter(Boolean).join(", ");
  const money = (n: number) => (T ? `${Math.round(n).toLocaleString("en-US")} Tickets` : `$${n.toLocaleString("en-US")}`);
  const [perBet, setPerBet] = useState(data.caps.perBet == null ? "0" : String(data.caps.perBet));
  const [perUser, setPerUser] = useState(data.caps.perUserWeek == null ? "0" : String(data.caps.perUserWeek));
  const [cut, setCut] = useState(pct(data.eco.cut)), [floor, setFloor] = useState(pct(data.eco.floor)), [fee, setFee] = useState(pct(data.eco.cashoutFee));
  const [kick, setKick] = useState<Record<number, string>>(Object.fromEntries(data.week.map((g) => [g.id, localInput(g.kickoff)])));
  const [vGame, setVGame] = useState(String(data.finals[0]?.id ?? ""));
  const [vAt, setVAt] = useState("");
  const [gcWeek, setGcWeek] = useState("");
  const iso = (local: string) => (local ? new Date(local).toISOString() : "");
  const owing = data.owed.filter((u) => u.net !== 0 || u.check).length;
  const signedTickets = (n: number) => `${n > 0 ? "+" : n < 0 ? "−" : ""}${Math.abs(n).toLocaleString("en-US")}`;
  const [storeDirty, setStoreDirty] = useState(false);
  const [itemsDirty, setItemsDirty] = useState(false);
  const [rulesDirty, setRulesDirty] = useState(false);
  const [draftDirty, setDraftDirty] = useState(false);
  const tabs = [
    ["games", "Games"],
    ...(T ? [["payouts", owing ? `Payouts (${owing})` : "Payouts"]] : []),
    ["markets", "Markets"],
    ["awards", "Awards"],
    ["activity", "Activity"],
    ["draft", draftDirty ? "Draft (unsaved)" : "Draft"],
    ["store", storeDirty ? "Store (unsaved)" : "Store"],
    ["redemptions", "Redemptions"],
    ["redemption-items", itemsDirty ? "Redemption items (unsaved)" : "Redemption items"],
    ["rules", rulesDirty ? "Rules (unsaved)" : "Rules"],
    ["discord", "Discord"],
    ["more", "More tools"],
  ];
  // The tab lives in ?tab=, so a reload or router.refresh() keeps it. A missing, unknown or hidden one is Games.
  const asked = useSearchParams().get("tab");
  const tab = tabs.some(([k]) => k === asked) ? asked! : "games";
  // The Store tab stays mounted once opened, so its unsaved changes are still there on the way back.
  const [storeOpened, setStoreOpened] = useState(tab === "store");
  if (tab === "store" && !storeOpened) setStoreOpened(true);
  const [itemsOpened, setItemsOpened] = useState(tab === "redemption-items"); // the same for the Redemption items tab
  if (tab === "redemption-items" && !itemsOpened) setItemsOpened(true);
  const [rulesOpened, setRulesOpened] = useState(tab === "rules"); // the same for the Rules tab
  if (tab === "rules" && !rulesOpened) setRulesOpened(true);
  const [activityOpened, setActivityOpened] = useState(tab === "activity"); // stays mounted, so "Pay all" goes on behind another tab
  if (tab === "activity" && !activityOpened) setActivityOpened(true);
  const [draftOpened, setDraftOpened] = useState(tab === "draft"); // the Draft tab keeps unsaved pick edits
  if (tab === "draft" && !draftOpened) setDraftOpened(true);
  const [scheduleSlot, setScheduleSlot] = useState<HTMLDivElement | null>(null); // the Activity tab's Tracking section
  // On a phone the tab row scrolls sideways: bring a reloaded tab (Awards, Discord, More tools) into view.
  const nav = useRef<HTMLElement>(null);
  useEffect(() => {
    const n = nav.current, b = n?.querySelector<HTMLElement>("[aria-selected=\"true\"]");
    if (!n || !b) return;
    const nr = n.getBoundingClientRect(), br = b.getBoundingClientRect();
    if (br.right > nr.right) n.scrollLeft += br.left - nr.left - 16;
  }, []);
  // Arrow keys, Home and End move between tabs (the ARIA tabs pattern); only the current tab is in the Tab order.
  const onTabKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    const i = tabs.findIndex(([k]) => k === tab), n = tabs.length;
    const j = e.key === "ArrowRight" ? (i + 1) % n : e.key === "ArrowLeft" ? (i - 1 + n) % n : e.key === "Home" ? 0 : e.key === "End" ? n - 1 : -1;
    if (j < 0) return;
    e.preventDefault();
    pickTab(tabs[j][0]);
    document.getElementById(`admin-tab-${tabs[j][0]}`)?.focus();
  };
  const pickTab = (k: string) => {
    const u = new URL(window.location.href);
    u.searchParams.set("tab", k);
    window.history.replaceState(null, "", u); // null state: Next then updates useSearchParams
  };
  const [aw, setAw] = useState<Record<string, string>>(Object.fromEntries(data.awards.map((a) => [a.key, a.winner ?? ""])));
  const awardRow = (a: AdminData["awards"][number]) => (
    <form key={a.key} className="admin-row" onSubmit={(e) => { e.preventDefault(); run(`aw${a.key}`, { action: "award", market: a.key, winner: aw[a.key] }); }}>
      <strong className="admin-game">{a.title}</strong>
      <select value={aw[a.key] ?? ""} onChange={(e) => setAw((x) => ({ ...x, [a.key]: e.target.value }))} aria-label={`${a.title} winner`}>
        <option value="">{a.winner ? "Clear the winner" : "Not announced yet"}</option>
        {a.choices.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
      </select>
      <button className="btn ghost" disabled={busy === `aw${a.key}` || (aw[a.key] ?? "") === (a.winner ?? "")}>Save</button>
      {a.winner && <span className="muted small">✔ entered</span>}
      {note(`aw${a.key}`)}
    </form>
  );

  return (
    <div className="admin-panel">
      <nav ref={nav} className="tabs" role="tablist" aria-label="Admin sections">
        {tabs.map(([k, label]) => (
          <button key={k} type="button" role="tab" id={`admin-tab-${k}`} aria-controls="admin-tabpanel" aria-selected={tab === k} tabIndex={tab === k ? 0 : -1} onClick={() => pickTab(k)} onKeyDown={onTabKey}>{label}</button>
        ))}
      </nav>
      {unreadWhat && <p className="notice error" role="alert">Couldn&apos;t read the league&apos;s {unreadWhat} just now, so what&apos;s shown for {unreadWhat.includes(",") ? "them" : "it"} may not be the league&apos;s own. Reload before changing anything.</p>}

      <div role="tabpanel" id="admin-tabpanel" aria-labelledby={`admin-tab-${tab}`}>
        {tab === "games" && (
          <>
            <section className="panel mk-setup">
              <h3>Kickoffs this week <span className="muted small">(/kickoff)</span></h3>
              <p className="muted small">Betting on a game and its props closes at its kickoff. As commissioner you can set or change any game&apos;s, even after it has passed. Times are in your time zone.</p>
              {data.week.length ? data.week.map((g) => (
                <form key={g.id} className="admin-row" onSubmit={(e) => { e.preventDefault(); run(`k${g.id}`, { action: "kickoff", gameId: g.id, at: iso(kick[g.id]) }); }}>
                  <strong className="admin-game">{g.name}</strong>
                  <span className="muted small">{g.final ? "final" : g.kickoffText ? `kickoff ${g.kickoffText}` : "no kickoff set"}</span>
                  <input type="datetime-local" value={kick[g.id] ?? ""} onChange={(e) => setKick((k) => ({ ...k, [g.id]: e.target.value }))} aria-label={`Kickoff for ${g.name}`} />
                  <button className="btn ghost" disabled={busy === `k${g.id}` || !kick[g.id]}>Save</button>
                  {note(`k${g.id}`)}
                </form>
              )) : <p className="muted">No games scheduled this week.</p>}
            </section>

            <section className="panel mk-setup">
              <h3>Verify a kickoff <span className="muted small">(/verifykickoff)</span></h3>
              <p className="muted small">Enter when a game really kicked off. For a game that isn&apos;t final yet this saves the kickoff and counts the late bets; run it again once the game is final to void them. Every bet and cancel on it placed at or after that time is voided (it stays in the trade log, marked VOID) and the correction goes in the next payouts report.</p>
              <form className="admin-row" onSubmit={(e) => { e.preventDefault(); run("verify", { action: "verify", gameId: Number(vGame), at: iso(vAt) }); }}>
                <select value={vGame} onChange={(e) => setVGame(e.target.value)} aria-label="Game">
                  {data.finals.map((g) => <option key={g.id} value={g.id}>{g.name} ({g.kickoffText})</option>)}
                </select>
                <input type="datetime-local" value={vAt} onChange={(e) => setVAt(e.target.value)} aria-label="Real kickoff" />
                <button className="btn" disabled={busy === "verify" || !vGame || !vAt}>Verify and void late bets</button>
              </form>
              {note("verify")}
            </section>
          </>
        )}

        {tab === "payouts" && (
          <section className="panel mk-setup">
            <h3>Payouts <span className="muted small">(/payouts)</span></h3>
            <p className="muted small">Results not yet added or removed in UnbelievaBoat. Run the command in Discord, then mark it applied here (or tap Applied on the card in #previous-week-payouts).</p>
            {data.owed.some((u) => u.check?.sends != null) && <p className="muted small">⚠️ Tickets that may already have been sent aren&apos;t in Net or the command. Check UnbelievaBoat, then tap <strong>I ran it</strong> or <strong>Not paid</strong> on the member&apos;s card in #previous-week-payouts (post the report again if there&apos;s no card).</p>}
            {data.owed.some((u) => u.check?.bets != null) && <p className="muted small">⚠️ Stakes and sales that weren&apos;t confirmed aren&apos;t in Net or the command either. Check what each line says, then use its buttons on the member&apos;s card in #previous-week-payouts (post the report again if there&apos;s no card).</p>}
            {data.owed.length ? (
              <div className="tbl-wrap"><table className="tbl mk-audit">
                <thead><tr><th scope="col">Member</th><th className="num">Net</th><th scope="col">UnbelievaBoat command</th><th scope="col">What</th><th scope="col"></th></tr></thead>
                <tbody>{data.owed.map((u) => (
                  <tr key={u.userId}>
                    <td>{u.name}</td>
                    <td className={`num ${u.net > 0 ? "pos" : u.net < 0 ? "neg" : ""}`}>{signedTickets(u.net)}</td>
                    <td>
                      {u.ids.length > 0 && (u.net === 0 ? <span className="muted">nothing to do</span> : u.discord ? <code>{`!${u.net > 0 ? "add" : "remove"}-money ${data.field} <@${u.discord}> ${Math.abs(u.net)}`}</code> : <span className="muted">{u.discordUnread ? "couldn't check their Discord link: reload" : "no Discord linked"}</span>)}
                      {u.check?.sends != null && <div className="small" style={{ color: "var(--warn)" }}>⚠️ {signedTickets(u.check.sends)} may already have been sent: check UnbelievaBoat</div>}
                      {u.check?.bets != null && <div className="small" style={{ color: "var(--warn)" }}>⚠️ {signedTickets(u.check.bets)} to check: a stake or sale that wasn&apos;t confirmed</div>}
                      {u.busy !== null && <div className="small muted">⏳ {signedTickets(u.busy)} in progress in Discord</div>}
                    </td>
                    <td className="small">
                      {u.lines.slice(0, 4).map((l, i) => <div key={i}>{l}</div>)}{u.lines.length > 4 && <div className="muted">+{u.lines.length - 4} more</div>}
                      {u.check?.lines.map((l, i) => <div key={`c${i}`}>⚠️ {l}</div>)}
                    </td>
                    <td>{u.ids.length > 0 && <button type="button" className="btn ghost" disabled={busy === `a${u.userId}`} onClick={() => run(`a${u.userId}`, { action: "apply", ids: u.ids })}>Mark applied</button>}{note(`a${u.userId}`)}</td>
                  </tr>
                ))}</tbody>
              </table></div>
            ) : <p className="muted">Nothing waiting: every result has been applied.</p>}
            <div className="admin-row">
              <button type="button" className="btn ghost" disabled={busy === "payouts" || !data.discord.markets} onClick={() => run("payouts", { action: "payouts" })}>Post the payouts report in Discord now</button>
            </div>
            {note("payouts")}
          </section>
        )}

        {tab === "markets" && (
          <>
            <section className="panel mk-setup">
              <h3>Bet caps <span className="muted small">(/betcap)</span></h3>
              {data.prize && (
                <div className="notice">
                  <strong>Not in use right now.</strong> The league is on the weekly prize league (Option B), which has its own limits:{" "}
                  at least {data.prize.minBet.toLocaleString("en-US")} chips a bet, {data.prize.perProp ? `at most ${data.prize.perProp.toLocaleString("en-US")} on one player prop` : "no limit per player prop"},{" "}
                  {data.prize.perGame ? `at most ${data.prize.perGame.toLocaleString("en-US")} on one game` : "no limit per game"}, out of {data.prize.start.toLocaleString("en-US")} chips a week.
                  Change them in Discord with <code>/prizerules</code>. The caps below only apply to play money and Tickets (Option A).
                </div>
              )}
              <form className="admin-row" onSubmit={(e) => { e.preventDefault(); run("caps", { action: "betcaps", perBet, perUser }); }}>
                <label>Most one bet can be <input inputMode="numeric" value={perBet} onChange={(e) => setPerBet(e.target.value.replace(/\D/g, ""))} /> {T ? "Tickets" : "$"}</label>
                <label>Most one person can bet per Madden week <input inputMode="numeric" value={perUser} onChange={(e) => setPerUser(e.target.value.replace(/\D/g, ""))} /> {T ? "Tickets" : "$"}</label>
                <p className="hint small">0 = no cap. The weekly total resets when the league advances; cancels and cash-outs give room back.</p>
                <button className="btn" disabled={busy === "caps" || capsUnread || ticketsUnread}>Save caps</button>
              </form>
              {note("caps")}
            </section>

            <section className="panel mk-setup">
              <h3>House rules <span className="muted small">(/economy)</span></h3>
              <form className="admin-row" onSubmit={(e) => { e.preventDefault(); run("eco", { action: "economy", cut, floor, cashoutFee: fee }); }}>
                <label>House cut of winnings <input inputMode="decimal" value={cut} onChange={(e) => setCut(e.target.value.replace(/[^\d.]/g, ""))} /> % of profit</label>
                <label>Lowest price <input inputMode="decimal" value={floor} onChange={(e) => setFloor(e.target.value.replace(/[^\d.]/g, ""))} /> %{Number(floor) > 0 ? ` (long shots pay at most ${Math.floor(100 / Number(floor))}x)` : ""}</label>
                <label>Futures cash-out fee <input inputMode="decimal" value={fee} onChange={(e) => setFee(e.target.value.replace(/[^\d.]/g, ""))} /> %</label>
                <p className="hint small">Always on: nobody can bet on their own game (either team or its props), or against their own team.</p>
                <button className="btn" disabled={busy === "eco" || ecoUnread}>Save house rules</button>
              </form>
              {note("eco")}
            </section>

            {!ticketsUnread && (
              <section className="panel mk-setup">
                <h3>Currency</h3>
                <TicketsSettingForm slug={data.slug} enabled={T} field={data.field} mode={data.prize ? "prize" : T ? "tickets" : "play"} />
              </section>
            )}
          </>
        )}

        {tab === "awards" && (
          <section className="panel mk-setup">
            <h3>Madden&apos;s award winners</h3>
            <p className="muted small">EA&apos;s export doesn&apos;t include Madden&apos;s awards, so award markets settle on the winners you enter here ({data.seasonTitle.split(" ")[0]} season). Betting on them closes when the regular season ends{data.awardsOpen ? "" : " (it has)"}. Saving a winner settles the market; bets that already settled on someone else (the old formula, or an earlier pick) are corrected once, {data.tickets ? "into the next payouts report" : "straight into wallets"}. Players are listed most likely first.</p>
            {data.awards.filter((a) => !a.pos).map(awardRow)}
            <details className="mk-how">
              <summary>Position awards ({data.awards.filter((a) => a.pos).length}): {data.awards.filter((a) => a.pos && a.winner).length} entered</summary>
              {data.awards.filter((a) => a.pos).map(awardRow)}
            </details>
          </section>
        )}

        {activityOpened && (
          <div hidden={tab !== "activity"}>
            <ActivityPayouts slug={data.slug} scheduleSlot={setScheduleSlot} />
            <ActivityBonuses slug={data.slug} scheduleSlot={scheduleSlot} />
            <ActivitySection title="Free misses & fixes">
              <p className="muted small">
                Give out free misses, or fix a team&apos;s new user, one game&apos;s count or past seasons, under <Link href={`/l/${data.slug}/admin/activity`}>Fix activity tracking</Link>.
              </p>
            </ActivitySection>
          </div>
        )}

        {draftOpened && <div hidden={tab !== "draft"}><DraftAdmin slug={data.slug} onDirty={setDraftDirty} /></div>}

        {storeOpened && <div hidden={tab !== "store"}><CatalogEditor slug={data.slug} onDirty={setStoreDirty} /></div>}

        {itemsOpened && <div hidden={tab !== "redemption-items"}><RedemptionItems slug={data.slug} onDirty={setItemsDirty} /></div>}

        {tab === "redemptions" && (
          <>
            {/* the queue is shared by every redemption type; each type has its own section below */}
            <p className="rd-queue-link">
              <Link className="btn btn-quiet" href={`/l/${data.slug}/admin/redemptions`}>
                Redemption queue{"waiting" in data.redemptions && data.redemptions.waiting != null ? ` · ${data.redemptions.waiting} to apply` : ""}
              </Link>
            </p>
            <SpecialRedemptions slug={data.slug} data={data.redemptions} />
            {data.wheels && <WheelRedemptions slug={data.slug} wheels={data.wheels} />}
          </>
        )}

        {rulesOpened && <div hidden={tab !== "rules"}><RulesEditor slug={data.slug} initial={data.rules} onDirty={setRulesDirty} /></div>}

        {tab === "discord" && (
          <section className="panel mk-setup">
            <h3>Discord</h3>
            <div className="admin-row">
              <a className="btn discord-btn" href={BOT_INVITE_URL} target="_blank" rel="noreferrer">{data.discord.linked ? "Add CFM Manager to another server" : "Add CFM Manager to your Discord"}</a>
              <span className="muted small">{data.discord.linked ? "This league is linked to a Discord server." : <>Pick your league&apos;s server, then run <code>/link league:{data.slug}</code> there (needs Manage Server).</>}</span>
            </div>
            {!data.discord.linked ? null : (
              <>
                <div className="admin-row">
                  <button type="button" className="btn ghost" disabled={busy === "mu" || !data.discord.markets} onClick={() => run("mu", { action: "marketupdate" })}>Refresh Markets channels (/marketupdate)</button>
                  <button type="button" className="btn ghost" disabled={busy === "mc"} onClick={() => { if (confirm("Delete the Markets category and build it again from scratch? #previous-week-payouts is kept.")) run("mc", { action: "marketchannels" }); }}>{data.discord.markets ? "Rebuild" : "Create"} Markets channels (/marketchannels)</button>
                </div>
                {note("mu")}{note("mc")}
                <form className="admin-row" onSubmit={(e) => { e.preventDefault(); run("gc", { action: "gamechannels", week: gcWeek }); }}>
                  <label>Game channels for week <input inputMode="numeric" placeholder="this week" value={gcWeek} onChange={(e) => setGcWeek(e.target.value.replace(/\D/g, ""))} /></label>
                  <button className="btn ghost" disabled={busy === "gc"}>Build (/gamechannels)</button>
                  {data.discord.games && <button type="button" className="btn ghost" disabled={busy === "gc"} onClick={() => { if (confirm(`Delete the game channels category for ${gcWeek ? `week ${gcWeek}` : "this week"}? Other weeks are kept.`)) run("gc", { action: "gamechannels", week: gcWeek, remove: true }); }}>Remove week</button>}
                </form>
                <p className="hint small">Each week gets its own category; building one never touches the others. Weeks 1–18; 19 Wild Card, 20 Divisional, 21 Conference, 22 Super Bowl. These can take a minute or two.{data.discord.gameWeeks.length ? <> Built: {data.discord.gameWeeks.join(", ")}.</> : null}</p>
                {note("gc")}
              </>
            )}
          </section>
        )}

        {tab === "more" && (
          <section className="panel mk-setup">
            <h3>More tools</h3>
            <ul className="pages-list">
              {TOOLS.map(([path, label, what]) => (
                <li key={path}><Link href={`/l/${data.slug}/${path}`}><strong>{label}</strong></Link><span>{what}</span></li>
              ))}
            </ul>
          </section>
        )}
      </div>
      <p className="muted small">{data.seasonTitle}{T ? ` · Tickets in members' UnbelievaBoat ${data.field} balance` : " · play money"}{capsUnread || ticketsUnread ? "" : ` · per bet ${data.caps.perBet == null ? "no cap" : money(data.caps.perBet)}`}</p>
    </div>
  );
}
