import type { Metadata } from "next";
import { CapPlanner } from "@/components/league/CapPlanner";
import { buildTradeData } from "@/lib/league/tradeData";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getLeagueData, leagueAuditRules, loadCycleLeagueSources } from "@/lib/league/load";
import { buildTeamAbilityPlanInput } from "@/lib/league/abilityRecommenderData";
import { AbilityRecommender } from "@/components/league/AbilityRecommender";
import { isEmlSlug } from "@/lib/league/emlIncentives";
import { lineupFilterParam, parseLineupFilter } from "@/lib/league/lineupView";
import {
  indexes, inferredDeadCap, passerRating, record, rosterGroups, seasonTotals, teamCapProjection, teamPlayers, teamSchedule, weekTitle,
} from "@/lib/league/derive";
import { CAP_GROWTH_PER_YEAR, leagueCap, projectedLeagueCap } from "@/lib/league/cap";
import { avg, capText, capUnknown, heightText, money, onColor, pct } from "@/lib/league/format";
import { DevTag, NoData, PlayerLink, TeamBadge } from "@/components/league/bits";
import type { LeagueData, Player, Team } from "@/lib/league/types";
import { CountUp } from "@/components/league/CountUp";
import { StaticCard } from "@/components/league/CardFront";
import { CardStack } from "@/components/league/CardStack";
import { ShowcasePicker } from "@/components/league/ShowcasePicker";
import { teamShowcase, SHOWCASE_SIZE } from "@/lib/showcaseStore";
import { cardProps } from "@/lib/league/cardProps";
import { canSeeCardArt, cardArtAccess, cardFramePath, signedCardArtFor } from "@/lib/cardArtStore";
import { leagueCardLayouts } from "@/lib/cardLayoutStore";
import { standInArt } from "@/lib/league/headshots";
import { CapGauge } from "@/components/league/CapGauge";
import { loadDraftPicks } from "@/lib/draft/holdingsLoad";
import { PickChips } from "@/components/league/PickChips";
import { NO_PICK_TRADES } from "@/lib/league/pickLedgerLoad";
import { marketBook } from "@/lib/league/markets";
import { warmMarketBook } from "@/lib/league/marketBookCache";
import { priceIndex } from "@/lib/league/marketTypes";
import { marketsForPage, teamBets } from "@/lib/marketStore";
import { leagueBySlug } from "@/lib/discord/links";
import { loadInventory } from "@/lib/refunds/inventory";
import { TeamInventory } from "@/components/league/refunds/TeamInventory";
import { TeamBets } from "@/components/league/markets/TeamBets";
import { askCapHits, recommend, type MarketPlayer } from "@/lib/league/recommend";
import { amnestyPlan } from "@/lib/league/amnesty";
import { amnestyInput, buildAmnestyData } from "@/lib/league/amnestyData";

type Props = { params: Promise<{ slug: string; abbr: string }>; searchParams: Promise<{ tab?: string; view?: string; unit?: string; sort?: string; dir?: string; show?: string | string[] }> };
const TABS = [["roster", "Roster"], ["cap", "Cap"], ["draft", "Draft"], ["schedule", "Schedule"], ["stats", "Stats"], ["abilities", "Abilities"], ["markets", "Markets"], ["inventory", "Inventory"]] as const;

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug, abbr } = await params;
  const d = await getLeagueData(slug);
  const t = d?.teams.find((x) => x.abbr.toLowerCase() === abbr);
  return { title: t ? `${t.city} ${t.name}` : "Team" };
}

export default async function TeamPage({ params, searchParams }: Props) {
  const { slug, abbr } = await params;
  const { tab = "roster", view, unit, sort, dir, show } = await searchParams;
  const d = await getLeagueData(slug);
  if (!d) return <NoData />;
  const { byAbbr } = indexes(d);
  const team = byAbbr.get(abbr.toLowerCase());
  if (!team) notFound();
  const roster = teamPlayers(d, team.id);
  const base = `/l/${slug}/teams/${team.abbr.toLowerCase()}`;
  const ink = onColor(team.primary);

  return (
    <main className="league-page">
      <div className="team-banner" style={{ background: team.primary, color: ink, borderBottomColor: team.secondary }}>
        <div className="wrap">
          <div className="tb-row">
            <TeamBadge team={{ ...team, primary: team.secondary }} size={56} />
            <div>
              <h2>{team.city} {team.name}</h2>
              <div className="tb-meta">
                <span>{record(team)}</span><span>{team.division}</span>{team.rec.streak !== 0 && <span>{team.rec.streak > 0 ? `Won ${team.rec.streak}` : `Lost ${-team.rec.streak}`}</span>}
                <span>{team.user || "CPU team"}</span><span>{team.ovr} OVR</span>
              </div>
            </div>
          </div>
        </div>
      </div>
      <div className="wrap page-tight">
        {tab !== "cap" && <CapOutlook d={d} team={team} base={base} />}
        <nav className="tabs" aria-label="Team">
          {TABS.map(([k, label]) => (
            <Link key={k} href={k === "roster" ? base : `${base}?tab=${k}`} aria-current={tab === k ? "page" : undefined}>{label}</Link>
          ))}
        </nav>
        {tab === "cap" ? <CapTab d={d} team={team} roster={roster} slug={slug} view={view === "details" || view === "expiring" || view === "amnesty" || view === "planner" ? view : "years"} base={base} sort={sort} dir={dir} />
          : tab === "draft" ? <DraftTab d={d} team={team} slug={slug} />
          : tab === "schedule" ? <ScheduleTab d={d} team={team} slug={slug} />
          : tab === "stats" ? <StatsTab d={d} team={team} slug={slug} />
          : tab === "abilities" ? <AbilitiesTab d={d} team={team} slug={slug} show={show} />
          : tab === "markets" ? <MarketsTab d={d} team={team} slug={slug} />
          : tab === "inventory" ? <InventoryTab d={d} team={team} slug={slug} />
          : <RosterTab d={d} team={team} roster={roster} slug={slug} list={view === "list"} unit={unit} base={base} />}
      </div>
    </main>
  );
}

/** The picks this team holds, draft by draft, and its own that are now with another team. */
async function DraftTab({ d, team, slug }: { d: LeagueData; team: Team; slug: string }) {
  const picks = await loadDraftPicks(slug, d);
  return (
    <>
      {picks.years.map((year) => {
        const held = picks.held(year);
        const gone = held ? d.teams.flatMap((t) => (t.id === team.id ? [] : held.get(t.id)!.filter((p) => p.orig.id === team.id).map((p) => ({ ...p, holder: t }))))
          .sort((a, b) => a.round - b.round) : [];
        return (
          <section className="panel" key={year}>
            <h3>{year} draft</h3>
            {held && picks.note(year) && <p className="muted small">{picks.note(year)}</p>}
            {!held ? <p className="muted" role="status">{NO_PICK_TRADES} right now. Try again in a minute.</p> : <PickChips team={team.id} picks={held.get(team.id)!} />}
            {gone.length > 0 && (
              <>
                <p className="muted small">Its own picks now with another team</p>
                <ul className="draft-held">
                  {gone.map((p) => <li className="muted" key={p.round}><b>R{p.round}</b>{p.pick !== null && ` #${p.pick}`} with {p.holder.abbr}</li>)}
                </ul>
              </>
            )}
          </section>
        );
      })}
      <p className="hint"><Link href={`/l/${slug}/draft`}>Every team&apos;s picks</Link></p>
    </>
  );
}

async function AbilitiesTab({ d, team, slug, show }: { d: LeagueData; team: Team; slug: string; show?: string | string[] }) {
  const [rules, cycleSources] = await Promise.all([
    leagueAuditRules(slug),
    loadCycleLeagueSources(slug, d),
  ]);
  const plan = buildTeamAbilityPlanInput(d, team, slug, rules, cycleSources);
  // ?show=dl (a side or a position group): a value that is not one of ours shows the whole team
  const initialShow = parseLineupFilter(show) ?? "team";
  const teams = [...d.teams].sort((a, b) => a.city.localeCompare(b.city)).map((t) => ({ abbr: t.abbr, label: `${t.city} ${t.name}` }));
  return <AbilityRecommender key={`${team.abbr}:${lineupFilterParam(initialShow)}`} input={plan} abbr={team.abbr} teams={teams} initialShow={initialShow} eml={isEmlSlug(slug)} />;
}

async function MarketsTab({ d, team, slug }: { d: LeagueData; team: Team; slug: string }) {
  await warmMarketBook(slug, d);
  const { book, leagueId, bookKey, tickets } = await marketsForPage(slug, marketBook(d), d.season.year, priceIndex, d.season, d);
  if (!leagueId) return <p className="muted">League betting isn&apos;t switched on for this league.</p>;
  const bets = await teamBets(leagueId, bookKey, team.abbr, team.user).catch(() => null);
  if (!bets) return <p className="muted">Couldn&apos;t load bets right now.</p>;
  if (!bets.members.length) return <p className="muted">{team.user ? `${team.user} hasn\u2019t linked a site account to this league yet, so there are no bets to show.` : `The ${team.name} are a CPU team, so there are no bets to show.`}</p>;
  return <TeamBets slug={slug} open={bets.open} done={bets.done} markets={book.markets} tickets={Boolean(tickets)} members={bets.members} />;
}

async function InventoryTab({ d, team, slug }: { d: LeagueData; team: Team; slug: string }) {
  const row = await leagueBySlug(slug).catch(() => null);
  if (!row) return <p className="muted">Couldn&apos;t load the inventory right now.</p>;
  const inventory = await loadInventory(slug, row.id, d, team).catch((e) => { console.error(`inventory: ${(e as Error).message}`); return { state: "unread" as const }; });
  return <TeamInventory slug={slug} team={team} inventory={inventory} />;
}

function CapOutlook({ d, team, base }: { d: LeagueData; team: Team; base: string }) {
  const { totals } = teamCapProjection(d, team);
  const unknown = capUnknown(team.cap);
  return (
    <section className="outlook-strip" aria-labelledby="outlook-h">
      <div className="section-head">
        <h3 id="outlook-h">Cap outlook <span className="swipe-hint muted">· {totals.length} seasons, swipe</span></h3>
        <Link href={`${base}?tab=cap`}>Full breakdown</Link>
      </div>
      <div className="outlook-cards">
        {totals.map((t, i) => (
          <div className="outlook-card" key={t.year}>
            <div className="oc-year">{t.year}{i === 0 ? <span className="muted"> now</span> : t.capSet ? null : <span className="proj-inline">proj.</span>}</div>
            <div className={`oc-space ${t.space < 0 ? "neg" : ""}`}>{unknown ? "unknown" : <CountUp value={t.space} />}</div>
            <div className="oc-label">cap space{team.cap.fromContracts && !unknown ? " (from contracts)" : ""}</div>
            <div className="oc-row"><span>{t.players}</span> signed</div>
            <div className="oc-row"><span>{money(t.committed)}</span> committed</div>
          </div>
        ))}
      </div>
    </section>
  );
}

async function RosterTab({ d, team, roster, slug, list, unit, base }: { d: LeagueData; team: Team; roster: Player[]; slug: string; list: boolean; unit?: string; base: string }) {
  const groups = rosterGroups(roster);
  const active = roster.filter((p) => !p.ps);
  const avgAge = active.length ? active.reduce((a, p) => a + p.age, 0) / active.length : 0;
  // Card art shows to anyone signed in: uploaded photos first, NFL.com headshots, then EA portraits, as stand-ins.
  const viewer = await canSeeCardArt();
  const [art, layouts, savedShowcase, access] = await Promise.all([
    viewer ? signedCardArtFor(slug, roster.map((p) => p.id)) : Promise.resolve(new Map<number, string>()),
    leagueCardLayouts(slug),
    teamShowcase(slug, team.id),
    viewer ? cardArtAccess(slug, team.id) : Promise.resolve({ canEdit: false }),
  ]);
  const framed = roster.filter((p) => layouts.get(p.id)?.customFrame).map((p) => p.id);
  const frames = viewer && framed.length ? await signedCardArtFor(slug, framed, cardFramePath) : new Map<number, string>();
  const card = (p: Player) => ({ ...cardProps(d, slug, p, team, art.get(p.id) ?? (viewer ? standInArt(p) : undefined)), layout: layouts.get(p.id), frameArt: frames.get(p.id) });
  // Showcase (Nick, 2026-11-20): the manager's picks in their order, skipping anyone no longer on the
  // active roster; any open slots fill with the best remaining players by overall.
  const byOvr = [...active].sort((a, b) => b.ovr - a.ovr);
  const activeById = new Map(active.map((p) => [p.id, p]));
  const picked = savedShowcase.map((id) => activeById.get(id)).filter((p): p is Player => !!p);
  const custom = picked.length > 0;
  const top = [...picked, ...byOvr.filter((p) => !picked.includes(p))].slice(0, SHOWCASE_SIZE);
  return (
    <>
      <div className="stat-tiles">
        <Tile label="Active roster" value={`${active.length}`} sub="of 53" />
        <Tile label="Practice squad" value={`${roster.length - active.length}`} />
        <Tile label="Average age" value={avgAge.toFixed(1)} />
        <Tile label="X-Factors / Superstars" value={`${active.filter((p) => p.dev === 3).length} / ${active.filter((p) => p.dev === 2).length}`} />
      </div>
      <div className="seg" role="tablist" aria-label="Roster view">
        <Link href={base} aria-current={!list ? "page" : undefined}>Card binder</Link>
        <Link href={`${base}?view=list`} aria-current={list ? "page" : undefined}>List</Link>
      </div>
      {!list && top.length > 0 && (
        <div className="top-hand">
          <h3>{custom ? "Showcase" : "Top players"} <span className="muted small">swipe or tap a card</span></h3>
          <CardStack key={top.map((p) => p.id).join("-")} label={`${team.name} ${custom ? "showcase" : "top players"}`} items={top.map((p) => ({ href: `/l/${slug}/players/${p.id}`, card: card(p) }))} />
          {access.canEdit && (
            <ShowcasePicker slug={slug} teamId={team.id} saved={picked.map((p) => p.id)}
              players={byOvr.map((p) => ({ id: p.id, name: `${p.first} ${p.last}`, pos: p.pos, ovr: p.ovr, dev: p.dev }))} />
          )}
        </div>
      )}
      {!list ? (() => {
        const u = UNITS.find((x) => x.key === unit) ?? UNITS[0];
        const cards = roster.filter(u.match).sort((a, b) => b.ovr - a.ovr || a.last.localeCompare(b.last));
        return (
          <>
            <nav className="unit-tabs" aria-label="Unit">
              {UNITS.map((x) => {
                const n = roster.filter(x.match).length;
                return n || x.key !== "ps" ? (
                  <Link key={x.key} href={x.key === "offense" ? base : `${base}?unit=${x.key}`} aria-current={x.key === u.key ? "page" : undefined}>
                    {x.label} <span>{n}</span>
                  </Link>
                ) : null;
              })}
            </nav>
            <section className="binder-page" aria-label={`${u.label}, best to worst`}>
              <div className="binder-head"><h3>{u.label}</h3><span>{cards.length} cards · best to worst</span></div>
              {cards.length ? (
                <div className="binder-grid">
                  {cards.map((p, i) => (
                    <Link key={p.id} href={`/l/${slug}/players/${p.id}`} className="sleeve" aria-label={`${i + 1}. ${p.first} ${p.last}, ${p.pos}, ${p.ovr} overall`}>
                      <span className="sleeve-rank">{i + 1}</span>
                      <StaticCard {...card(p)} />
                      <span className="sleeve-tag"><b>{money(p.contract.capHit)}</b> · {p.contract.yearsLeft} yr{p.contract.yearsLeft === 1 ? "" : "s"} left{p.injury > 0 ? " · Inj" : ""}</span>
                    </Link>
                  ))}
                </div>
              ) : <p className="muted">No players here.</p>}
            </section>
          </>
        );
      })() : groups.map((g) => (
        <div className="panel tbl-wrap" key={g.label}>
          <table className="tbl">
            <caption>{g.label} <span className="muted">{g.players.length}</span></caption>
            <thead><tr><th>Player</th><th>Pos</th><th className="num">OVR</th><th className="num">Age</th><th className="num">Exp</th><th className="hide-sm">Ht / Wt</th><th className="num">Cap hit</th><th className="num">Yrs</th></tr></thead>
            <tbody>
              {g.players.map((p) => (
                <tr key={p.id}>
                  <td><span className="jersey">{p.jersey}</span><PlayerLink slug={slug} player={p} /> <DevTag dev={p.dev} />{p.injury > 0 && <span className="tag inj" title={`Out ${p.injury} weeks`}>Inj</span>}</td>
                  <td>{p.pos}</td>
                  <td className="num strong">{p.ovr}</td>
                  <td className="num">{p.age}</td>
                  <td className="num">{p.yearsPro || "R"}</td>
                  <td className="hide-sm muted">{heightText(p.height)} / {p.weight}</td>
                  <td className="num">{money(p.contract.capHit)}</td>
                  <td className="num">{p.contract.yearsLeft}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ))}
    </>
  );
}

const OFFENSE = new Set(["QB", "HB", "FB", "WR", "TE", "LT", "LG", "C", "RG", "RT"]);
const SPECIAL = new Set(["K", "P", "LS"]);
const UNITS: { key: string; label: string; match: (p: Player) => boolean }[] = [
  { key: "offense", label: "Offense", match: (p) => !p.ps && OFFENSE.has(p.pos) },
  { key: "defense", label: "Defense", match: (p) => !p.ps && !OFFENSE.has(p.pos) && !SPECIAL.has(p.pos) },
  { key: "special", label: "Special teams", match: (p) => !p.ps && SPECIAL.has(p.pos) },
  { key: "ps", label: "Practice squad", match: (p) => p.ps },
];

// Contract details sorting (?sort=<key>&dir=asc|desc). Numbers default high-to-low, text A-Z.
const CONTRACT_SORTS = {
  cap: { label: "Cap hit", text: false, val: (p: Player) => p.contract.capHit },
  yrs: { label: "Years left", text: false, val: (p: Player) => p.contract.yearsLeft },
  len: { label: "Length", text: false, val: (p: Player) => p.contract.length },
  total: { label: "Total", text: false, val: (p: Player) => p.contract.salary + p.contract.bonus },
  bonus: { label: "Bonus", text: false, val: (p: Player) => p.contract.bonus },
  saves: { label: "Cut saves", text: false, val: (p: Player) => p.contract.releaseSavings },
  dead: { label: "Dead if cut", text: false, val: (p: Player) => p.contract.releasePenalty },
  name: { label: "Name", text: true, val: (p: Player) => `${p.last} ${p.first}` },
  pos: { label: "Position", text: true, val: (p: Player) => p.pos },
} as const;
type ContractSort = keyof typeof CONTRACT_SORTS;
const isContractSort = (s?: string): s is ContractSort => !!s && s in CONTRACT_SORTS;

function sortContracts(list: Player[], key: ContractSort, dir: 1 | -1) {
  const { val } = CONTRACT_SORTS[key];
  return [...list].sort((a, b) => {
    const x = val(a), y = val(b);
    const c = typeof x === "string" ? x.localeCompare(y as string) : x - (y as number);
    return c * dir || b.contract.capHit - a.contract.capHit || a.last.localeCompare(b.last);
  });
}

function CapTab({ d, team, roster, slug, view, base, sort: sortParam, dir: dirParam }: { d: LeagueData; team: Team; roster: Player[]; slug: string; view: "years" | "details" | "expiring" | "amnesty" | "planner"; base: string; sort?: string; dir?: string }) {
  const sort: ContractSort = isContractSort(sortParam) ? sortParam : "cap";
  const dir: 1 | -1 = dirParam === "asc" ? 1 : dirParam === "desc" ? -1 : CONTRACT_SORTS[sort].text ? 1 : -1;
  const sortHref = (k: ContractSort) => {
    const def = CONTRACT_SORTS[k].text ? 1 : -1;
    const next = k === sort ? -dir : def; // tap the active sort again to flip it
    return `${base}?tab=cap&view=details&sort=${k}&dir=${next === 1 ? "asc" : "desc"}`;
  };
  const arrow = (k: ContractSort) => (k === sort ? (dir === 1 ? " ▲" : " ▼") : "");
  const th = (k: ContractSort, label: string, cls = "", title?: string) => (
    <th className={`${cls} th-sort${k === sort ? " sorted" : ""}`} title={title} aria-sort={k === sort ? (dir === 1 ? "ascending" : "descending") : undefined}>
      <Link href={sortHref(k)} scroll={false}>{label}<span className="sort-arrow" aria-hidden>{arrow(k)}</span></Link>
    </th>
  );
  const active = sortContracts(roster.filter((p) => !p.ps), sort, dir);
  const ps = sortContracts(roster.filter((p) => p.ps), sort, dir);
  const dead = inferredDeadCap(team, roster);
  const expiring = active.filter((p) => p.contract.yearsLeft <= 1);
  const capRows = (list: Player[]) => list.map((p) => (
    <tr key={p.id}>
      <td className="cap-name"><PlayerLink slug={slug} player={p} /> <span className="muted small">{p.pos}</span></td>
      <td className="num strong">{money(p.contract.capHit)}</td>
      <td className="num">{p.contract.yearsLeft}<span className="muted">/{p.contract.length}</span></td>
      <td className="num hide-sm">{money(p.contract.salary + p.contract.bonus)}</td>
      <td className="num hide-sm">{money(p.contract.bonus)}</td>
      <td className={`num ${p.contract.releaseSavings > 0 ? "pos" : ""}`}>{money(p.contract.releaseSavings)}</td>
      <td className="num">{money(p.contract.releasePenalty)}</td>
    </tr>
  ));
  return (
    <>
      <div className="stat-tiles">
        <Tile label="Cap space" value={capUnknown(team.cap) ? "unknown" : <CountUp value={team.cap.available} />} neg={team.cap.available < 0} sub={team.cap.fromContracts ? "from contracts: EA sent no standings" : undefined} />
        <Tile label="Spent" value={<CountUp value={team.cap.spent} />} sub={capUnknown(team.cap) ? "league cap unknown" : `of ${money(team.cap.room)}`} />
        <Tile label="Dead money (est.)" value={team.cap.fromContracts ? "unknown" : <CountUp value={dead} />} sub={team.cap.fromContracts ? "from contracts: EA sent no standings" : "cap spent not on the roster"} />
        <Link href={`${base}?tab=cap&view=expiring`} className="tile-link"><Tile label="Expiring deals" value={`${expiring.length}`} sub={money(expiring.reduce((a, p) => a + p.contract.capHit, 0))} /></Link>
      </div>
      {!capUnknown(team.cap) && <CapGauge used={team.cap.room ? (team.cap.spent / team.cap.room) * 100 : 0} color={team.primary} />}
      <div className="seg" role="tablist" aria-label="Cap view">
        <Link href={`${base}?tab=cap`} aria-current={view === "years" ? "page" : undefined}>Cap by year</Link>
        <Link href={`${base}?tab=cap&view=details`} aria-current={view === "details" ? "page" : undefined}>Contract details</Link>
        <Link href={`${base}?tab=cap&view=expiring`} aria-current={view === "expiring" ? "page" : undefined}>Expiring</Link>
        <Link href={`${base}?tab=cap&view=amnesty`} aria-current={view === "amnesty" ? "page" : undefined}>Amnesty</Link>
        <Link href={`${base}?tab=cap&view=planner`} aria-current={view === "planner" ? "page" : undefined}>What if</Link>
      </div>
      {view === "years" ? <CapByYear d={d} team={team} slug={slug} /> : view === "planner" ? <PlannerView d={d} team={team} /> : view === "amnesty" ? <AmnestyView d={d} team={team} slug={slug} /> : view === "expiring" ? <ExpiringContracts d={d} team={team} expiring={expiring} slug={slug} /> : (
        <>
        <nav className="week-chips sort-chips" aria-label="Sort contracts">
          <span className="sort-label">Sort</span>
          {(Object.keys(CONTRACT_SORTS) as ContractSort[]).map((k) => (
            <Link key={k} href={sortHref(k)} scroll={false} aria-current={k === sort ? "page" : undefined}>{CONTRACT_SORTS[k].label}{arrow(k)}</Link>
          ))}
        </nav>
        <div className="panel tbl-wrap">
          <table className="tbl">
            <caption>Contracts <span className="muted">by {CONTRACT_SORTS[sort].label.toLowerCase()}, {CONTRACT_SORTS[sort].text ? (dir === 1 ? "A–Z" : "Z–A") : (dir === -1 ? "highest first" : "lowest first")}</span></caption>
            <thead>
              <tr>{th("name", "Player")}{th("cap", "Cap hit", "num")}{th("yrs", "Yrs", "num", "Years left / length")}{th("total", "Total", "num hide-sm")}{th("bonus", "Bonus", "num hide-sm")}{th("saves", "Cut saves", "num")}{th("dead", "Dead if cut", "num")}</tr>
            </thead>
            <tbody>{capRows(active)}</tbody>
          </table>
        </div>
        {ps.length > 0 && (
          <details className="panel">
            <summary>Practice squad <span className="muted">{ps.length} players, {money(ps.reduce((a, p) => a + p.contract.capHit, 0))}</span></summary>
            <div className="tbl-wrap"><table className="tbl"><tbody>{capRows(ps)}</tbody></table></div>
          </details>
        )}
        </>
      )}
      {view === "details" && <p className="hint">Cap hit is this season. &quot;Cut saves&quot; and &quot;Dead if cut&quot; are Madden&apos;s own numbers for releasing the player today.</p>}
    </>
  );
}

// Players in the last year of their deal, with what they'll likely ask for next.
// "Projected ask" is the same extension-based recommendation as the Contract tool;
// "Madden's ask" is the game's own number when the export has it (often only near the end of a deal).
function ExpiringContracts({ d, team, expiring, slug }: { d: LeagueData; team: Team; expiring: Player[]; slug: string }) {
  const market: MarketPlayer[] = d.players.filter((x) => !x.gone).map((x) => ({
    id: x.id, n: `${x.first} ${x.last}`, pos: x.pos, t: x.team, age: x.age, ovr: x.ovr, ps: x.ps, yp: x.yearsPro, dev: x.dev,
    c: [x.contract.length, x.contract.yearsLeft, x.contract.salary, x.contract.bonus, x.contract.capHit],
  }));
  const byId = new Map(market.map((m) => [m.id, m]));
  const rows = expiring
    .map((p) => {
      const start = (d.season.capYear ?? d.season.year) + p.contract.yearsLeft;
      const r = recommend(byId.get(p.id)!, market, d.askCal, projectedLeagueCap(leagueCap(d.teams), d.season.capYear ?? d.season.year, start, d.knownCaps));
      return { p, r, hits: r ? askCapHits(r, start) : [] };
    })
    .sort((a, b) => (b.r?.apy ?? 0) - (a.r?.apy ?? 0) || b.p.ovr - a.p.ovr);
  const capYear = d.season.capYear ?? d.season.year;
  const nextYear = capYear + 1;
  const freed = expiring.reduce((a, p) => a + p.contract.capHit, 0);
  const keepAll = rows.reduce((a, { r }) => a + (r?.apy ?? 0), 0);
  if (!rows.length) return <p className="hint">Nobody on {team.name}&apos;s roster is in the last year of his deal.</p>;
  return (
    <>
      <div className="stat-tiles">
        <Tile label="Last-year deals" value={`${rows.length}`} sub={`free agents after ${capYear}`} />
        <Tile label="Cap they take now" value={money(freed)} sub="comes off the books if they walk" />
        <Tile label="Cost to keep all (per yr)" value={money(keepAll)} sub="sum of projected asks" />
      </div>
      <div className="panel tbl-wrap">
        <table className="tbl">
          <caption>Expiring contracts <span className="muted">highest projected ask first</span></caption>
          <thead>
            <tr><th>Player</th><th className="num">Age</th><th className="num">OVR</th><th className="num hide-sm">Cap hit now</th><th className="num">Projected ask</th><th className="num hide-sm">Bonus</th><th className="num" title="Cap hit of the projected deal, first year (later years below)">New cap hit</th><th className="num hide-sm">Madden&apos;s ask</th><th></th></tr>
          </thead>
          <tbody>
            {rows.map(({ p, r, hits }) => (
              <tr key={p.id}>
                <td className="cap-name"><PlayerLink slug={slug} player={p} /> <span className="muted small">{p.pos}</span> <DevTag dev={p.dev} /></td>
                <td className="num">{p.age}</td>
                <td className="num">{p.ovr}</td>
                <td className="num hide-sm">{money(p.contract.capHit)}</td>
                <td className="num strong">{r ? <>{money(r.apy)}<span className="muted">/yr</span><div className="muted small">{r.length} yr{r.length === 1 ? "" : "s"}, {money(r.total)} total</div></> : <span className="muted" title="Not enough similar signed players to price a deal">—</span>}</td>
                <td className="num hide-sm">{r ? money(r.bonus) : "—"}</td>
                <td className="num">{hits.length ? <>{money(hits[0].capHit)}<span className="muted small"> in {hits[0].year}</span>
                  <div className="muted small ask-years">{hits.slice(1).map((h) => <span key={h.year}>{String(h.year).slice(2)}: {money(h.capHit)}</span>)}</div></> : "—"}</td>
                <td className="num hide-sm">{p.desired && p.desired.length > 0 && p.desired.salary + p.desired.bonus > 0
                  ? <>{money((p.desired.salary + p.desired.bonus) / p.desired.length)}<span className="muted">/yr</span><div className="muted small">{p.desired.length} yrs, {money(p.desired.salary + p.desired.bonus)}</div></>
                  : <span className="muted">—</span>}</td>
                <td className="num"><Link href={`/l/${slug}/contracts?player=${p.id}`} className="small">Build offer</Link></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="hint">Projected ask is priced off this league&apos;s own market: the best per-year deal among similar players at his position (OVR and age), plus 2%, with length based on age. &quot;New cap hit&quot; is that deal&apos;s cap hit by season: salary rises each year (Madden deals start low) and the bonus is spread over up to 5 years. It starts the season after his current deal ends ({nextYear} for most). &quot;Madden&apos;s ask&quot; is the game&apos;s own number when the export includes it. &quot;Build offer&quot; opens the Contract tool with him loaded.</p>
    </>
  );
}

function CapByYear({ d, team, slug }: { d: LeagueData; team: Team; slug: string }) {
  const { years, rows, totals } = teamCapProjection(d, team);
  const shown = rows.filter((r) => Object.keys(r.hits).length);
  return (
    <>
      <div className="panel tbl-wrap">
        <table className="tbl summary-tbl">
          <caption>Next {years.length - 1} seasons <span className="muted">from contracts as of this sync{team.cap.fromContracts && !capUnknown(team.cap) ? "; EA sent no standings, so this season's cap is from contracts too" : ""}</span></caption>
          <thead><tr><th>Season</th><th className="num" title="Players under contract">Signed</th><th className="num">Committed</th><th className="num hide-sm">League cap</th><th className="num">Space</th></tr></thead>
          <tbody>
            {totals.map((t, i) => (
              <tr key={t.year}>
                <td className="nw">{t.year}{i === 0 ? <span className="muted small"> now</span> : t.capSet ? null : <span className="proj">proj.</span>}</td>
                <td className="num strong">{t.players}</td>
                <td className="num">{money(t.committed)}</td>
                <td className="num muted hide-sm">{capUnknown(team.cap) ? "unknown" : money(t.cap)}</td>
                <td className={`num strong ${capUnknown(team.cap) ? "" : t.space < 0 ? "neg" : "pos"}`}>{capUnknown(team.cap) ? "unknown" : money(t.space)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="panel tbl-wrap">
        <table className="tbl years-tbl">
          <caption>By player <span className="muted">{years[0]} is Madden&apos;s; later cap hits are worked out from each deal</span></caption>
          <thead>
            <tr>
              <th>Player</th>
              {years.map((y, i) => <th key={y} className="num">{y}{i > 0 && !totals[i].capSet && <span className="proj">proj.</span>}</th>)}
            </tr>
          </thead>
          <tbody>
            {shown.map(({ p, hits, dead, est }) => (
              <tr key={p.id}>
                <td className="cap-name"><PlayerLink slug={slug} player={p} /> <span className="muted small">{p.pos}</span>{est && <span className="tag est" title="An extension: later years are a rough estimate and can be off by 10% or more">est.</span>}</td>
                {years.map((y, i) => (
                  <td key={y} className={`num ${i === 0 ? "strong" : ""} ${hits[y] == null ? "muted" : ""}`}
                    title={hits[y] == null && dead[y] ? "Void year: leftover signing bonus still counts after the deal ends" : undefined}>
                    {hits[y] != null ? money(hits[y]) : dead[y] ? <>{money(dead[y])}<span className="tag">void</span></> : "—"}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr><th scope="row">Committed</th>{totals.map((t) => <td key={t.year} className="num">{money(t.committed)}</td>)}</tr>
            <tr><th scope="row">League cap</th>{totals.map((t) => <td key={t.year} className="num muted">{capText(t.cap)}</td>)}</tr>
            <tr className="space-row"><th scope="row">Cap space{team.cap.fromContracts && !capUnknown(team.cap) ? " (from contracts)" : ""}</th>{totals.map((t) => <td key={t.year} className={`num strong ${capUnknown(team.cap) ? "" : t.space < 0 ? "neg" : "pos"}`}>{capUnknown(team.cap) ? "unknown" : money(t.space)}</td>)}</tr>
            <tr><th scope="row">Players signed</th>{totals.map((t) => <td key={t.year} className="num muted">{t.players}</td>)}</tr>
          </tfoot>
        </table>
      </div>
      <p className="hint">
        {years[0]} uses Madden&apos;s own numbers, dead money included. Later years project each current contract year by year
        the way Madden does: where the league has recorded Madden&apos;s cap screens, players still on that deal use those numbers exactly; players still on the real NFL contract the franchise started with follow that contract year by year
        (OverTheCap data via nflverse), and other deals rise by an even amount each year with the bonus spread over up to 5 years (an extension keeps its old deal&apos;s years at their old hits first).
        Checked against how last season&apos;s projections turned out in Madden: real NFL contracts and plain deals mostly land within about 5%; extensions (marked est.) can miss by 10% or more, so treat those as rough. {totals.filter((t, i) => i > 0 && t.capSet && t.cap > 0).map((t) => `The ${t.year} league cap is Madden's actual ${money(t.cap)}. `).join("")}After that the league cap is assumed to grow {money(CAP_GROWTH_PER_YEAR)} a year.
        Void years (leftover bonus from real contracts that still counts after the deal ends) are included and marked; other
        future dead money, new signings and re-signings aren&apos;t. Practice squad deals are left out.
      </p>
    </>
  );
}

function ScheduleTab({ d, team, slug }: { d: LeagueData; team: Team; slug: string }) {
  const { teams } = indexes(d);
  const games = teamSchedule(d, team.id).filter((g) => g.stage === 1 || g.final);
  return (
    <div className="panel tbl-wrap">
      <table className="tbl">
        <thead><tr><th>Week</th><th>Opponent</th><th>Result</th></tr></thead>
        <tbody>
          {games.map((g) => {
            const home = g.home === team.id;
            const opp = teams.get(home ? g.away : g.home);
            const us = home ? g.hs : g.as, them = home ? g.as : g.hs;
            const res = !g.final ? "" : us > them ? "W" : us < them ? "L" : "T";
            return (
              <tr key={g.id}>
                <td className="muted">{weekTitle(d, g.stage, g.week)}</td>
                <td>{home ? "vs " : "at "}{opp ? <Link href={`/l/${slug}/teams/${opp.abbr.toLowerCase()}`}>{opp.city} {opp.name}</Link> : "TBD"}</td>
                <td>{g.final ? <Link href={`/l/${slug}/games/${g.id}`} className={`res res-${res}`}>{res} {us}-{them}</Link> : <span className="muted">—</span>}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function StatsTab({ d, team, slug }: { d: LeagueData; team: Team; slug: string }) {
  const { players } = indexes(d);
  const totals = [...seasonTotals(d, (l) => l.t === team.id).entries()];
  const rows = (k: "pa" | "ra" | "rc" | "tk") => totals.filter(([, t]) => t[k] > 0);
  const name = (id: number) => <PlayerLink slug={slug} player={players.get(id)} />;
  return (
    <>
      <p className="hint">Regular season.</p>
      <Stat title="Passing" head={["CMP", "ATT", "%", "YDS", "TD", "INT", "RTG"]} rows={rows("pa").sort(([, a], [, b]) => b.py - a.py).map(([id, t]) => [name(id), t.pc, t.pa, pct(t.pc, t.pa), t.py, t.ptd, t.pint, passerRating(t).toFixed(1)])} />
      <Stat title="Rushing" head={["CAR", "YDS", "AVG", "TD", "LNG", "FUM"]} rows={rows("ra").sort(([, a], [, b]) => b.ry - a.ry).map(([id, t]) => [name(id), t.ra, t.ry, avg(t.ry, t.ra), t.rtd, t.rlng, t.rfum])} />
      <Stat title="Receiving" head={["REC", "YDS", "AVG", "TD", "LNG", "YAC"]} rows={rows("rc").sort(([, a], [, b]) => b.rcy - a.rcy).map(([id, t]) => [name(id), t.rc, t.rcy, avg(t.rcy, t.rc), t.rctd, t.rclng, t.rcyac])} />
      <Stat title="Defense" head={["TKL", "SCK", "INT", "PD", "FF", "FR", "TD"]} rows={totals.filter(([, t]) => t.tk + t.sk + t.int + t.pd > 0).sort(([, a], [, b]) => b.tk - a.tk).map(([id, t]) => [name(id), t.tk, t.sk, t.int, t.pd, t.ff, t.fr, t.dtd])} />
    </>
  );
}

function Stat({ title, head, rows }: { title: string; head: string[]; rows: React.ReactNode[][] }) {
  if (!rows.length) return null;
  return (
    <div className="panel tbl-wrap">
      <table className="tbl">
        <caption>{title}</caption>
        <thead><tr><th>Player</th>{head.map((h) => <th key={h} className="num">{h}</th>)}</tr></thead>
        <tbody>{rows.map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j} className={j ? "num" : ""}>{c}</td>)}</tr>)}</tbody>
      </table>
    </div>
  );
}

function Tile({ label, value, sub, neg }: { label: string; value: React.ReactNode; sub?: string; neg?: boolean }) {
  return (
    <div className="tile">
      <div className="tile-label">{label}</div>
      <div className={`tile-value ${neg ? "neg" : ""}`}>{value}</div>
      {sub && <div className="tile-sub">{sub}</div>}
    </div>
  );
}

// 50% amnesty (Nick, 2026-11-20): who on this roster it helps, and by how much. The rule:
// the team takes half of Madden's cut penalty, all this season, and is free of the player.
// The math is in lib/league/amnesty.ts; the commissioner's contract edit is on Admin › Amnesty.
function AmnestyView({ d, team, slug }: { d: LeagueData; team: Team; slug: string }) {
  const ad = buildAmnestyData(d);
  const space = ad.teams.find((t) => t.id === team.id)?.space ?? team.cap.available;
  const unknown = capUnknown(team.cap);
  const [y0, y1] = ad.years;
  const rows = ad.players.filter((p) => p.t === team.id).map((p) => ({ p, plan: amnestyPlan(amnestyInput(p), { space: unknown ? undefined : space, year: y0 }) }));
  const live = rows.filter((r) => r.plan.pen > 0).sort((a, b) => b.plan.savedVsCut - a.plan.savedVsCut);
  const none = rows.length - live.length;
  const best = live[0];
  const signed = (n: number) => (n > 0 ? "+" : n < 0 ? "−" : "") + money(Math.abs(n));
  const tag: Record<string, string> = { lastYear: "last year", moreNow: `more in ${y0}`, void: "void years", other: "gtd / old deal", overCap: "over cap" };
  if (!live.length) return <p className="hint">Nobody on {team.name}&apos;s roster carries dead money right now, so an amnesty wouldn&apos;t save anything.</p>;
  return (
    <>
      <div className="stat-tiles">
        <Tile label="Biggest saving" value={money(best.plan.savedVsCut)} sub={`${best.p.n} (${best.p.pos})`} />
        <Tile label="Players with dead money" value={`${live.length}`} sub={none ? `${none} would cost nothing to cut` : "whole roster"} />
        <Tile label={`Cap space ${y0}`} value={unknown ? "unknown" : money(space)} neg={!unknown && space < 0} sub={team.cap.fromContracts && !unknown ? "before any move, from contracts" : "before any move"} />
      </div>
      <div className="panel tbl-wrap">
        <table className="tbl">
          <caption>Amnesty at 50% <span className="muted">biggest saving first</span></caption>
          <thead>
            <tr>
              <th>Player</th>
              <th className="num" title="Madden's penalty for a normal cut today, split the way Madden charges it">Normal cut</th>
              <th className="num" title={`Half of Madden's penalty, all in ${y0}`}>Amnesty ({y0})</th>
              <th className="num hide-sm" title={`Cap space change in ${y0}: amnesty (normal cut below)`}>{y0} space</th>
              <th className="num hide-sm" title={`Cap space change in ${y1}: amnesty (normal cut below)`}>{y1} space</th>
              <th className="hide-sm">Notes</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {live.map(({ p, plan }) => (
              <tr key={p.id}>
                <td className="cap-name"><PlayerLink slug={slug} player={d.players.find((x) => x.id === p.id)!} /> <span className="muted small">{p.pos} · {p.c.yearsLeft}/{p.c.length} yrs</span></td>
                <td className="num">{money(plan.pen)}<div className="muted small">{money(plan.normal[0])} {y0}{plan.normal[1] > 0 ? ` + ${money(plan.normal[1])} ${y1}` : ""}</div></td>
                <td className="num strong">{money(plan.target)}<div className="muted small">saves {money(plan.savedVsCut)}</div></td>
                <td className="num hide-sm">{signed(plan.amnestyDelta[0])}<div className="muted small">cut {signed(plan.cutDelta[0])}</div></td>
                <td className="num hide-sm">{signed(plan.amnestyDelta[1])}<div className="muted small">cut {signed(plan.cutDelta[1])}</div></td>
                <td className="hide-sm small">{plan.flags.filter((f) => tag[f.kind]).map((f) => <span key={f.kind} className="chip-note" title={f.text}>{tag[f.kind]}</span>)}</td>
                <td className="num"><Link href={`/l/${slug}/admin/amnesty?player=${p.id}`} className="small">How to</Link></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="hint">
        Amnesty = the team takes half of Madden&apos;s cut penalty, all in {y0}, and owes nothing after. &quot;Normal cut&quot; is Madden&apos;s full penalty, split the way Madden charges it
        ({y0} gets this season&apos;s bonus share plus any guaranteed salary, {y1} the rest). &quot;Space&quot; columns are the change in cap space versus keeping him; a normal cut is shown underneath.
        &quot;More in {y0}&quot; marks players where the amnesty costs more this season than a normal cut (it clears {y1} instead). Hover a note for details.
        &quot;How to&quot; opens the contract edit the commissioner makes before the cut (commissioner only).
      </p>
    </>
  );
}

/** "What if" cap planner: the Trade Tool's per-season cap data for this team, explored in the browser. */
function PlannerView({ d, team }: { d: LeagueData; team: Team }) {
  const td = buildTradeData(d);
  const t = td.teams.find((x) => x.id === team.id);
  if (!t) return <p className="hint">No cap data for this team yet.</p>;
  return <CapPlanner team={t} players={td.players.filter((p) => p.t === team.id)} years={td.years} capSet={td.capSet} />;
}
