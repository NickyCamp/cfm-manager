import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getLeagueData, getLeagueHistory, getLeagueRow } from "@/lib/league/load";
import { playerTimeline } from "@/lib/league/playerChanges";
import { playerChangeRows } from "@/lib/playerChangesStore";
import { PlayerChanges } from "@/components/league/PlayerChanges";
import { leagueShort, playerSeasons } from "@/lib/league/playerSeasons";
import { PlayerStats } from "@/components/league/PlayerStats";
import { capSeason, indexes } from "@/lib/league/derive";
import { heightText, money, onColor, pct } from "@/lib/league/format";
import { DevTag, NoData, TeamBadge } from "@/components/league/bits";
import { DevName } from "@/components/league/DevIcon";
import { type LeagueData, type Player } from "@/lib/league/types";
import { ratingGroups } from "@/lib/league/ratingGroups";
import { isCapSet, leagueCap, projectedLeagueCap } from "@/lib/league/cap";
import { projectPlayer } from "@/lib/league/projection";
import { eligibleAbilities, findAbility } from "@/lib/league/abilities";
import { tierRank, type CalcTierName } from "@/lib/league/archetypeCalc";
import { AbilityMechanics, EligibleRow, TierPill } from "@/components/league/AbilityInfo";
import { CardBuilder } from "@/components/league/CardBuilder";
import { cardLayout } from "@/lib/cardLayoutStore";
import { cardBackProps, cardProps } from "@/lib/league/cardProps";
import { canSeeCardArt, cardArtAccess, nicknameAccess, cardFramePath, signedCardArt } from "@/lib/cardArtStore";
import { CardArtEditor } from "@/components/league/CardArtEditor";
import { NicknameEditor } from "@/components/league/NicknameEditor";
import { TradeBlockToggle } from "@/components/league/TradeBlockToggle";
import { BLOCK_NOTE_MAX, entryLive, type TradeBlockState } from "@/lib/league/tradeBlock";
import { leagueBySlug } from "@/lib/discord/links";
import { NICKNAME_MAX, leagueNicknames, withNicknames } from "@/lib/nicknameStore";
import { standInArt } from "@/lib/league/headshots";
import { CountUp } from "@/components/league/CountUp";

type Props = { params: Promise<{ slug: string; id: string }>; searchParams?: Promise<{ tab?: string; season?: string }> };
const TABS = [["ratings", "Ratings"], ["abilities", "Abilities"], ["log", "Stats"], ["contract", "Contract"], ["changes", "Changes"]] as const;

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug, id } = await params;
  const p = (await getLeagueData(slug))?.players.find((x) => x.id === Number(id));
  return { title: p ? `${p.first} ${p.last}` : "Player" };
}

export default async function PlayerPage({ params, searchParams }: Props) {
  const { slug, id } = await params;
  const sp = await searchParams;
  const tabParam = sp?.tab;
  const tab = TABS.some(([k]) => k === tabParam) ? tabParam! : "ratings";
  const base = `/l/${slug}/players/${id}`;
  const raw = await getLeagueData(slug);
  if (!raw) return <NoData />;
  const d = withNicknames(raw, await leagueNicknames(slug));
  const { players, teams } = indexes(d);
  const p = players.get(Number(id));
  if (!p) notFound();
  const team = teams.get(p.team);
  const bg = team?.primary || "#1b2340";
  // Card art shows to anyone signed in (photos of real players aren't ours to publish, so
  // never to signed-out visitors): an uploaded photo if there is one, else the player's
  // NFL.com headshot (else EA's in-game portrait) as a stand-in. Only the player's team owner or the commissioner can change it.
  const [viewer, canEditArt, canNick] = await Promise.all([
    canSeeCardArt(),
    cardArtAccess(slug, p.gone ? undefined : p.team || undefined).then((a) => a.canEdit).catch(() => false),
    p.gone ? Promise.resolve(false) : nicknameAccess(slug, p.team || undefined).then((a) => a.canEdit).catch(() => false),
  ]);
  // Trade block (2026-11-18): Madden's flag, or added by the team's manager.
  const blockSt = p.gone || !p.team ? null : ((await leagueBySlug(slug).catch(() => null))?.settings?.tradeBlock as TradeBlockState | undefined) || null;
  const blockEntry = blockSt?.manual?.[String(p.id)];
  const manualBlock = entryLive(p, blockEntry) ? blockEntry : undefined;
  const onBlock = Boolean(p.team && !p.gone && (p.block || manualBlock));
  const [uploaded, layout] = await Promise.all([viewer ? signedCardArt(slug, p.id) : Promise.resolve(undefined), cardLayout(slug, p.id)]);
  // An uploaded custom border follows the same visibility as uploaded art (signed in).
  const frameArt = viewer && layout?.customFrame ? await signedCardArt(slug, p.id, cardFramePath) : undefined;
  const art = uploaded ?? (viewer ? standInArt(p) : undefined);

  return (
    <main className="league-page">
      <div className="team-banner" style={{ background: bg, color: onColor(bg), borderBottomColor: team?.secondary || "#f2c200" }}>
        <div className="wrap">
          <div className="tb-row">
            <div className="jersey-big">{p.jersey}</div>
            <div>
              <h2 className="player-name">{p.first} {p.last}</h2>
              {p.nick && <div className="tb-nick">&ldquo;{p.nick}&rdquo;</div>}
              <div className="tb-meta">
                <span>{p.pos}</span><span>{p.ovr} OVR</span><span><DevName dev={p.dev} /></span><span>Age {p.age}</span>
                <span>{heightText(p.height)}, {p.weight} lb</span>
                {p.college && <span>{p.college}</span>}
              </div>
            </div>
          </div>
        </div>
      </div>
      <div className="wrap page-tight">
        <p>
          {p.gone ? "No longer in the league." : team ? <Link className="team-link" href={`/l/${slug}/teams/${team.abbr.toLowerCase()}`}><TeamBadge team={team} size={22} />{team.city} {team.name}</Link> : "Free agent"}
          {onBlock && <span className="tag inj" title={manualBlock?.note || undefined}>On the trade block</span>} {p.ps && <span className="tag">Practice squad</span>} {p.injury > 0 && <span className="tag inj">Injured, {p.injury} wk</span>} <DevTag dev={p.dev} />
        </p>
        {!p.gone && p.team > 0 && p.contract.capHit > 0 && (
          <p className="player-deal">
            <Link href={`${base}?tab=contract`} scroll={false}>
              <strong>{money(p.contract.capHit)}</strong> cap hit · {p.contract.yearsLeft} {p.contract.yearsLeft === 1 ? "year" : "years"} left
            </Link>
          </p>
        )}

        <div className="player-hero">
          <div className="pcard-col">
          <CardBuilder card={{ ...cardProps(d, slug, p, team, art), ...cardBackProps(d, p), layout, frameArt }} slug={slug} playerId={p.id} canEdit={canEditArt} />
          {canEditArt && <CardArtEditor slug={slug} playerId={p.id} hasArt={Boolean(uploaded)} />}
          {canNick && <NicknameEditor slug={slug} playerId={p.id} current={p.nick} max={NICKNAME_MAX} />}
          {canNick && p.team > 0 && <TradeBlockToggle slug={slug} playerId={p.id} onManual={Boolean(manualBlock)} onMadden={Boolean(p.block)} note={manualBlock?.note} max={BLOCK_NOTE_MAX} />}
          </div>
          <div className="player-tabs">
            <nav className="tabs" aria-label="Player">
              {TABS.map(([k, label]) => (
                <Link key={k} href={k === "ratings" ? base : `${base}?tab=${k}`} aria-current={tab === k ? "page" : undefined} scroll={false}>{label}</Link>
              ))}
            </nav>
            {tab === "abilities" ? (p.gone ? <p className="muted">No longer in the league.</p> : <AbilitiesPanel slug={slug} p={p} />)
              : tab === "log" ? <StatsTab d={d} p={p} slug={slug} base={base} pick={sp?.season} />
              : tab === "contract" ? <ContractTab d={d} p={p} slug={slug} />
              : tab === "changes" ? <ChangesTab slug={slug} p={p} base={base} pick={sp?.season} />
              : <RatingsTab p={p} />}
          </div>
        </div>
      </div>
    </main>
  );
}

function AbilitiesPanel({ slug, p }: { slug: string; p: import("@/lib/league/types").Player }) {
  const eligible = p.ratings && p.slots ? eligibleAbilities(p) : null;
  const fresh = eligible?.filter((e) => !e.has) || [];
  if (!p.abilities.length && !fresh.length) return <p className="muted">No abilities yet, and none he qualifies for.</p>;
  const groups: [string, typeof fresh][] = [
    ["X-Factor", fresh.filter((e) => e.tier === "Single")],
    ["Gold", fresh.filter((e) => e.tier === "Gold")],
    ["Silver", fresh.filter((e) => e.tier === "Silver")],
    ["Bronze", fresh.filter((e) => e.tier === "Bronze")],
  ];
  return (
    <div className="panel">
      <h3>Abilities</h3>
      {p.abilities.length > 0 && (
        <div className="ab-list">
          {p.abilities.map((h) => {
            const a = findAbility(h.title);
            const el = eligible?.find((e) => e.ability.key === a?.key);
            return (
              <details className="ab-row" key={h.title}>
                <summary>
                  <TierPill tier={h.tier} />
                  {a ? <Link href={`/l/${slug}/abilities/${a.key}`} className="ab-name">{h.title}</Link> : <span className="ab-name">{h.title}</span>}
                  {el?.next && el.tier !== "Single" && tierRank(el.next.tier) > tierRank(h.tier as CalcTierName) && (
                    <span className="ab-next small muted">{el.next.tier}{el.next.estimated ? " (estimated)" : ""} needs {el.next.missing.map((m) => `${m.label}${m.min ? ` ${m.min}` : ""}${m.have != null ? ` (has ${m.have})` : ""}`).join(", ")}</span>
                  )}
                </summary>
                {a ? <AbilityMechanics a={a} slug={slug} /> : <p className="muted small">No mechanics on file for this one.</p>}
              </details>
            );
          })}
        </div>
      )}
      {eligible == null ? (
        <p className="hint">Eligible abilities show up after this league&apos;s next sync.</p>
      ) : fresh.length > 0 && (
        <>
          <h4 className="ab-h">Eligible for <span className="muted small">{fresh.length} he meets every requirement for, at the best tier he qualifies for</span></h4>
          {groups.filter(([, l]) => l.length).map(([name, list]) => (
            <div key={name} className="ab-group">
              <div className="ab-group__h">{name}</div>
              <div className="ab-list">{list.map((e) => <EligibleRow key={e.ability.key} e={e} slug={slug} />)}</div>
            </div>
          ))}
          <p className="hint">
            Requirements are Madden 27 franchise rules (position, open ability slot, ratings) from Madden School. Some abilities also need an
            archetype rating such as Speed Rusher, which EA doesn&apos;t send; those are estimated from his ratings, and &quot;close call&quot; marks
            ones within a point of the cutoff. What each ability does comes from Madden&apos;s own trigger and effect names (via ClutchTrait).
            Tiers marked estimated are our own numbers from league data, not published requirements.
          </p>
        </>
      )}
    </div>
  );
}


function RatingsTab({ p }: { p: Player }) {
  const groups = ratingGroups(p);
  if (!groups.length) return <p className="hint">Ratings show up after this league&apos;s next sync.</p>;
  const group = (g: (typeof groups)[number]) => (
    <section key={g.name} className="panel rt-group">
      <h3>{g.name}</h3>
      {g.rows.map((r) => (
        <div key={r.key} className={`rt-row ${r.value >= 90 ? "hi" : r.value >= 80 ? "good" : r.value < 60 ? "low" : ""}`}>
          <span className="rt-label">{r.label}</span>
          <span className="rt-bar"><span style={{ width: `${Math.max(2, Math.min(100, r.value))}%` }} /></span>
          <b className="rt-val">{r.value}</b>
        </div>
      ))}
    </section>
  );
  const main = groups.filter((g) => g.main), rest = groups.filter((g) => !g.main);
  return (
    <div className="rt-groups">
      {main.map(group)}
      {rest.length > 0 && (
        <details className="rt-more">
          <summary>Other ratings <span className="muted">{rest.map((g) => g.name).join(", ")}</span></summary>
          <div className="rt-groups">{rest.map(group)}</div>
        </details>
      )}
    </div>
  );
}

/** Every season he has stats in: this one, the league's past seasons, real NFL seasons (PlayerStats.tsx). */
async function StatsTab({ d, p, slug, base, pick }: { d: LeagueData; p: Player; slug: string; base: string; pick?: string }) {
  const [seasons, row] = await Promise.all([playerSeasons(slug, d, p), getLeagueRow(slug).catch(() => null)]);
  return <PlayerStats slug={slug} p={p} league={leagueShort(row?.name, slug)} seasons={seasons} pick={pick} base={base} />;
}

/** Every logged change to him, newest first: this player's rows only (playerChangesStore.ts) merged with the transaction log. A player who's left the league keeps his. */
async function ChangesTab({ slug, p, base, pick }: { slug: string; p: Player; base: string; pick?: string }) {
  const [row, hist] = await Promise.all([getLeagueRow(slug).catch(() => null), getLeagueHistory(slug)]);
  const rows = row ? await playerChangeRows(row.id, p.id) : [];
  return <PlayerChanges weeks={playerTimeline(p.id, rows, hist?.events || [])} base={base} pick={pick} />;
}

function ContractTab({ d, p, slug }: { d: LeagueData; p: Player; slug: string }) {
  const c = p.contract;
  if (p.gone) return <p className="muted">No longer in the league.</p>;
  const total = c.salary + c.bonus;
  const pr = projectPlayer(p, capSeason(d), leagueCap(d.teams));
  const ys = Object.keys(pr.hits).map(Number).sort((a, b) => a - b);
  const deadYs = Object.keys(pr.dead).map(Number).filter((y) => !ys.includes(y)).sort((a, b) => a - b);
  const signed = p.team && c.length > 0;
  return (
    <>
      {signed ? (
        <div className="stat-tiles">
          <div className="tile"><div className="tile-label">Cap hit this season</div><div className="tile-value"><CountUp value={c.capHit} /></div></div>
          <div className="tile"><div className="tile-label">Contract</div><div className="tile-value"><CountUp value={total} /></div><div className="tile-sub">{c.length} yrs, {c.yearsLeft} left</div></div>
          <div className="tile"><div className="tile-label">Per year</div><div className="tile-value"><CountUp value={Math.round(total / c.length)} /></div><div className="tile-sub">{money(c.salary)} salary, {money(c.bonus)} bonus</div></div>
          <div className="tile"><div className="tile-label">If cut today</div><div className="tile-value"><CountUp value={c.releaseSavings} /></div><div className="tile-sub">saved, {money(c.releasePenalty)} dead</div></div>
        </div>
      ) : <p className="muted">{p.team ? "No contract on file." : "Free agent."}</p>}

      {signed && ys.length > 0 && (
        <div className="panel tbl-wrap">
          <table className="tbl">
            <caption>Cap hit by year <span className="muted">{pr.source === "formula" ? (pr.estimated ? "an extension: later years are an estimate of how Madden laid it out" : "later years projected from his deal") : pr.source === "restructured" ? "includes his restructure: the converted salary comes back as bonus in later years" : pr.source === "madden" ? "later years as shown on Madden's cap screens" : "follows his real NFL contract"}</span></caption>
            <thead><tr><th>Season</th><th className="num">Cap hit</th><th className="num">Share of the cap</th></tr></thead>
            <tbody>
              {ys.map((y, i) => {
                const cap = projectedLeagueCap(leagueCap(d.teams), capSeason(d), y, d.knownCaps);
                return (
                  <tr key={y}>
                    <td className="nw">{y}{i > 0 && !isCapSet(capSeason(d), y, d.knownCaps) && <span className="muted small"> proj.</span>}</td>
                    <td className={`num ${i === 0 ? "strong" : ""}`}>{money(pr.hits[y])}</td>
                    <td className="num muted">{cap > 0 ? `${pct(pr.hits[y], cap)}%` : "unknown"}</td>
                  </tr>
                );
              })}
              {deadYs.map((y) => (
                <tr key={y}><td className="nw">{y} <span className="muted small">void year</span></td><td className="num">{money(pr.dead[y])}</td><td className="num muted">dead money</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {p.desired && p.desired.length > 0 && p.desired.salary + p.desired.bonus > 0 && (
        <div className="panel">
          <h3>Madden&apos;s in-game ask</h3>
          <p>{p.desired.length} yrs, {money(p.desired.salary + p.desired.bonus)} ({money(p.desired.bonus)} bonus)</p>
        </div>
      )}
      <p><Link className="btn" href={`/l/${slug}/contracts?player=${p.id}`}>Open in the contract tool</Link> <span className="muted small">recommended deal, offer builder and cap effect</span></p>
    </>
  );
}
