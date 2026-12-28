"use client";
// Interactive Team Ability Stack Recommender.
// Runs the pure optimizer (abilityRecommender.ts) live in the browser as the manager
// switches scheme focus, reassigns scarce 1-per-roster limited abilities, or pins
// specific abilities onto individual slots. Nothing is written to Madden.

import { useId, useMemo, useState, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  lockKey, recommendTeamAbilities,
  type DefenseScheme, type LimitedAllocation, type OffenseScheme, type PlannerControls,
  type PlayerRecommendation, type SlotRecommendation, type TeamAbilityPlanInput, type TeamRecommendation,
} from "@/lib/league/abilityRecommender";
import { playerStory, storyMayHaveBoosts, storyWatch, storyWorks } from "@/lib/league/abilityStory";
import { planTeamUpgrades, type PlayerUpgradePlan, type UpgradeRoute } from "@/lib/league/upgradePaths";
import {
  describeAddition, describeRows, formatPoints, incentiveNotes, incentivesHelp, playerIncentives, teamLimitsText,
  type PlayerIncentives,
} from "@/lib/league/incentiveTargets";
import {
  LINEUP_FILTER_LABEL, LINEUP_FILTERS, lineupFilterParam, playerInLineupFilter, type LineupFilter,
} from "@/lib/league/lineupView";
import { cardAnchor, LineupPanel } from "./LineupPanel";

const DEV_LABEL: Record<number, string> = { 2: "Superstar", 3: "X-Factor" };
const DEV_CLS: Record<number, string> = { 2: "dev-ss", 3: "dev-xf" };

function TierBadge({ tier }: { tier: string }) {
  if (!tier) return null;
  const label = tier === "Single" ? "X-Factor" : tier;
  return <span className={`tier tier-${label.toLowerCase()}`}>{label}</span>;
}

function StatusChip({ status }: { status: SlotRecommendation["status"] }) {
  switch (status) {
    case "fix": return <span className="abrec-st abrec-st-fix">Rule fix</span>;
    case "fill": return <span className="abrec-st abrec-st-fill">Fill empty</span>;
    case "upgrade": return <span className="abrec-st abrec-st-up">Upgrade tier</span>;
    case "swap": return <span className="abrec-st abrec-st-swap">Swap</span>;
    case "keep": return <span className="abrec-st abrec-st-keep">Keep</span>;
    default: return <span className="abrec-st abrec-st-keep">—</span>;
  }
}

export type TeamChoice = { abbr: string; label: string };

/** The team's Abilities tab address for a team and filter: `?tab=abilities` plus `&show=dl` when a filter is on. */
export const abilitiesHref = (slug: string, abbr: string, show: LineupFilter) =>
  `/l/${slug}/teams/${abbr.toLowerCase()}?tab=abilities${show === "team" ? "" : `&show=${lineupFilterParam(show)}`}`;

/**
 * Pick another team's Abilities tab. Choosing in the list only changes the pick (arrow keys can browse it);
 * the page opens on Go, or Enter in the list. Moving to another team starts over: pins and schemes are not kept.
 */
function TeamSwitcher({ slug, abbr, teams, show }: { slug: string; abbr: string; teams: TeamChoice[]; show: LineupFilter }) {
  const router = useRouter();
  const [pick, setPick] = useState(abbr.toLowerCase());
  const same = pick === abbr.toLowerCase();
  if (teams.length < 2) return null;
  return (
    <form
      className="abrec-ctrl-row abrec-switch"
      onSubmit={(e) => { e.preventDefault(); if (!same) router.push(abilitiesHref(slug, pick, show)); }}
    >
      <label className="abrec-ctrl-group" htmlFor="abrec-team">
        <span className="abrec-ctrl-label">Team</span>
        <select id="abrec-team" className="abrec-sel abrec-team-sel" value={pick} onChange={(e) => setPick(e.target.value)} aria-describedby="abrec-team-note">
          {teams.map((t) => <option key={t.abbr} value={t.abbr.toLowerCase()}>{t.label}</option>)}
        </select>
      </label>
      <button type="submit" className="btn btn-quiet abrec-go" disabled={same}>Go</button>
      <span id="abrec-team-note" className="muted abrec-team-note">Switching teams resets pins and schemes.</span>
    </form>
  );
}

type RouteFilter = "all" | "madden" | "store" | "incentives";

export function AbilityRecommender({ input, abbr, teams = [], initialShow = "team", eml = false }: {
  input: TeamAbilityPlanInput;
  /** This team's abbreviation, to build the team switcher's addresses. */
  abbr?: string;
  /** Every team, for the switcher (left out: no switcher). */
  teams?: TeamChoice[];
  /** The filter the address asked for (`?show=dl`). */
  initialShow?: LineupFilter;
  /** An EML league: offer the incentive path (emlIncentives.ts) and no store path at all. */
  eml?: boolean;
}) {
  const [offenseScheme, setOffenseScheme] = useState<OffenseScheme>("balanced");
  const [defenseScheme, setDefenseScheme] = useState<DefenseScheme>("balanced");
  const [show, setShowState] = useState<LineupFilter>(initialShow);
  const [changesOnly, setChangesOnly] = useState(false);
  const [startersOnlyLimited, setStartersOnlyLimited] = useState(false);
  const [locks, setLocks] = useState<Record<string, string>>({});
  const [showAllLimited, setShowAllLimited] = useState(false);
  const [upgradeRouteFilter, setUpgradeRouteFilter] = useState<RouteFilter>("all");
  const [upgradeQuickOnly, setUpgradeQuickOnly] = useState(true);

  const controls: PlannerControls = useMemo(
    () => ({ offenseScheme, defenseScheme, locks, startersOnlyLimited }),
    [offenseScheme, defenseScheme, locks, startersOnlyLimited],
  );

  const rec = useMemo(() => recommendTeamAbilities(input, controls), [input, controls]);
  const upgradePlans = useMemo(() => planTeamUpgrades(rec, upgradeQuickOnly, controls), [rec, upgradeQuickOnly, controls]);

  // Null outside EML: no incentive button, line or figure is rendered.
  const incentives = useMemo(
    () => (eml ? new Map(upgradePlans.map((u) => [u.playerId, playerIncentives(u)])) : null),
    [eml, upgradePlans],
  );

  const lockCount = Object.keys(locks).length;

  /** Change the filter and keep the address in step, so the page can be shared or opened from Discord as it is. */
  function setShow(next: LineupFilter) {
    setShowState(next);
    if (typeof window === "undefined") return;
    const u = new URL(window.location.href);
    if (next === "team") u.searchParams.delete("show"); else u.searchParams.set("show", lineupFilterParam(next));
    window.history.replaceState(window.history.state, "", `${u.pathname}${u.search}${u.hash}`);
  }

  /** Open a player's card: show it if "changes only" hides it, scroll there and move focus to it. */
  function jumpToCard(playerId: number) {
    const r = rec.players.find((x) => x.player.id === playerId);
    if (!r) return;
    if (!playerInLineupFilter(r.player, show)) setShow("team");
    if (changesOnly && r.changeCount === 0 && !r.hasRuleFix) setChangesOnly(false);
    const go = () => {
      const el = document.getElementById(cardAnchor(playerId));
      if (!el) return;
      el.scrollIntoView({ block: "start", behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
      el.focus({ preventScroll: true });
    };
    requestAnimationFrame(() => requestAnimationFrame(go));
  }

  function setSlotLock(playerId: number, slotN: number, abilityKey: string) {
    const k = lockKey(playerId, slotN);
    setLocks((prev) => {
      const next = { ...prev };
      if (!abilityKey) {
        delete next[k];
      } else {
        // Clear if the same ability was locked on another slot of this player
        for (const [ek, ev] of Object.entries(next)) {
          if (ek.startsWith(`${playerId}:`) && ev === abilityKey) delete next[ek];
        }
        next[k] = abilityKey;
      }
      return next;
    });
  }

  /** Reassign a limited ability rule from the Limited Board to a specific eligible player (or Auto). */
  function assignLimitedRule(lim: LimitedAllocation, choice: string) {
    setLocks((prev) => {
      const next = { ...prev };
      // First clear any existing pins belonging to this limited rule + scope
      const ruleKeys = new Set(lim.rule.keys);
      const playersById = new Map(input.players.map((p) => [p.id, p]));
      for (const [k, v] of Object.entries(next)) {
        if (!ruleKeys.has(v)) continue;
        const pid = Number(k.split(":")[0]);
        const p = playersById.get(pid);
        if (!p) continue;
        if (lim.scope === "roster" || p.side === lim.scope) delete next[k];
      }
      if (!choice) return next; // Auto
      // choice format: `${playerId}:${bestSlotN}:${abilityKey}`
      const [pidStr, slotStr, abKey] = choice.split(":");
      const pid = Number(pidStr), slotN = Number(slotStr);
      if (pid && !Number.isNaN(slotN) && abKey) {
        // Remove any duplicate pin of same ability on that player
        for (const [ek, ev] of Object.entries(next)) {
          if (ek.startsWith(`${pid}:`) && ev === abKey) delete next[ek];
        }
        next[lockKey(pid, slotN)] = abKey;
      }
      return next;
    });
  }

  if (!input.players.length) {
    return (
      <div className="panel">
        <h3>Ability Recommender</h3>
        <p className="muted">No active Superstar or X-Factor players on the {input.teamName} roster right now.</p>
        {abbr && <TeamSwitcher slug={input.slug} abbr={abbr} teams={teams} show={show} />}
      </div>
    );
  }

  if (!input.hasRatings) {
    return (
      <div className="panel">
        <h3>Ability Recommender</h3>
        <p className="muted">Ability recommendations need player ratings, which arrive with this league&apos;s next sync.</p>
        {abbr && <TeamSwitcher slug={input.slug} abbr={abbr} teams={teams} show={show} />}
      </div>
    );
  }

  const inShow = (p: { side: string; pos: string }) => playerInLineupFilter(p, show);
  const visiblePlayers = rec.players.filter((r) => {
    if (!inShow(r.player)) return false;
    if (changesOnly && r.changeCount === 0 && !r.hasRuleFix) return false;
    return true;
  });

  const xfCount = input.players.filter((p) => p.dev === 3).length;
  const ssCount = input.players.filter((p) => p.dev === 2).length;
  const allocatedLimited = rec.limited.filter((l) => l.assigned.length > 0);
  const unallocatedLimited = rec.limited.filter((l) => l.assigned.length === 0);
  // The limited board follows the filter: a row stays when its holder is in the filter, or (nobody holds it) an eligible player is.
  const sideById = new Map(input.players.map((p) => [p.id, p.side]));
  const heldInShow = (x: { playerId: number; pos: string }) => inShow({ side: sideById.get(x.playerId) ?? "", pos: x.pos });
  const limitedInShow = (l: LimitedAllocation) => show === "team" || (l.assigned.length > 0 ? l.assigned.some(heldInShow) : l.eligiblePlayers.some(heldInShow));
  const limitedShown = (showAllLimited ? rec.limited : allocatedLimited).filter(limitedInShow);

  // X-Factor boxes follow the filter: a side that has nobody in it is left out.
  const xfBoxes = ([["Offense", rec.activeXf.offense, rec.benchXf.offense], ["Defense", rec.activeXf.defense, rec.benchXf.defense]] as const)
    .map(([title, active, bench]) => ({ title, active: active.filter((r) => inShow(r.player)), bench: bench.filter((r) => inShow(r.player)) }))
    .filter((b) => (show === "team" ? rec.activeXf.offense.length + rec.activeXf.defense.length > 0 : b.active.length + b.bench.length > 0));

  // EML has no store path: it has no Store button, and a "store" filter would read as "all" there.
  const routeFilter: RouteFilter = eml && upgradeRouteFilter === "store" ? "all" : upgradeRouteFilter;
  const visibleUpgrades = upgradePlans.filter((u) => {
    if (!inShow(u)) return false;
    if (routeFilter === "madden") {
      return u.maddenBuckets.length > 0 || u.additions.some((a) => a.route !== "store")
        || (u.abilities.length === 0 && u.additions.length === 0 && Boolean(u.nextSlotMilestone));
    }
    if (routeFilter === "store") return u.storeTargets.length > 0 || u.additions.some((a) => a.route !== "madden");
    if (routeFilter === "incentives") return incentivesHelp(incentives?.get(u.playerId));
    return true;
  });

  return (
    <div className="abrec">
      {input.violations.length > 0 && (
        <div className="notice error" role="alert">
          <strong>{input.violations.length} current ability rule {input.violations.length === 1 ? "issue" : "issues"} on this roster</strong>
          {" — "}the recommended stacks below fix {input.violations.length === 1 ? "it" : "all of them"}:
          <ul className="abrec-vlist">
            {input.violations.map((v, i) => <li key={i}>{v.text}</li>)}
          </ul>
        </div>
      )}

      {rec.lockWarnings.length > 0 && (
        <div className="notice error" role="alert">
          {rec.lockWarnings.map((w, i) => <div key={i}>{w}</div>)}
        </div>
      )}

      <div className="stat-tiles">
        <div className="tile">
          <div className="tile-k">SS / X-Factor</div>
          <div className="tile-v">{rec.summary.totalPlayers}</div>
          <div className="tile-sub">{xfCount} XF · {ssCount} SS</div>
        </div>
        <div className="tile">
          <div className="tile-k">Suggested changes</div>
          <div className="tile-v">{rec.summary.totalSlotChanges}</div>
          <div className="tile-sub">
            across {rec.summary.playersWithChanges} players{rec.summary.emptySlotsFilled > 0 ? ` · ${rec.summary.emptySlotsFilled} empty filled` : ""}
          </div>
        </div>
        <div className="tile">
          <div className="tile-k">Limited abilities</div>
          <div className="tile-v">{rec.summary.limitedUsed} / {rec.summary.limitedAvailable}</div>
          <div className="tile-sub">
            {rec.summary.limitedSlotBlocked > 0
              ? `max deployable (${rec.summary.limitedSlotBlocked} slot-blocked) · 0 duplicates`
              : "0 duplicates · all rules met"}
          </div>
        </div>
        <div className="tile">
          <div className="tile-k">Rule audit</div>
          <div className="tile-v">{input.violations.length === 0 ? "Clean" : `${input.violations.length} fixed`}</div>
          <div className="tile-sub">league audit rules active</div>
        </div>
      </div>

      {/* Interactive scheme & filter bar */}
      <section className="panel abrec-controls" aria-label="Ability planner controls">
        {abbr && <TeamSwitcher slug={input.slug} abbr={abbr} teams={teams} show={show} />}
        <div className="abrec-ctrl-row">
          <div className="abrec-ctrl-group">
            <span className="abrec-ctrl-label">Offense focus</span>
            <div className="seg" role="group" aria-label="Offense scheme">
              {([["balanced", "Balanced"], ["pass", "Pass"], ["run", "Run"]] as const).map(([k, label]) => (
                <button key={k} type="button" aria-current={offenseScheme === k ? "page" : undefined} onClick={() => setOffenseScheme(k)}>
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="abrec-ctrl-group">
            <span className="abrec-ctrl-label">Defense focus</span>
            <div className="seg" role="group" aria-label="Defense scheme">
              {([["balanced", "Balanced"], ["zone", "Zone"], ["man", "Man"], ["blitz", "Pass rush"]] as const).map(([k, label]) => (
                <button key={k} type="button" aria-current={defenseScheme === k ? "page" : undefined} onClick={() => setDefenseScheme(k)}>
                  {label}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="abrec-ctrl-row abrec-ctrl-row-sub">
          <div className="abrec-ctrl-group">
            <span className="abrec-ctrl-label" id="abrec-show-label">Show</span>
            <div className="seg" role="group" aria-labelledby="abrec-show-label">
              {LINEUP_FILTERS.map((k) => {
                const n = rec.players.filter((r) => playerInLineupFilter(r.player, k)).length;
                if (n === 0 && k !== show) return null;
                return (
                  <button key={k} type="button" aria-current={show === k ? "page" : undefined} onClick={() => setShow(k)}>
                    {k === "team" ? "All" : LINEUP_FILTER_LABEL[k]} ({n})
                  </button>
                );
              })}
            </div>
          </div>

          <div className="abrec-toggles">
            <label className="abrec-check">
              <input type="checkbox" checked={changesOnly} onChange={(e) => setChangesOnly(e.target.checked)} />
              <span>Changes only</span>
            </label>
            <label className="abrec-check">
              <input type="checkbox" checked={startersOnlyLimited} onChange={(e) => setStartersOnlyLimited(e.target.checked)} />
              <span>Limited abilities on starters only</span>
            </label>
            {lockCount > 0 && (
              <button type="button" className="btn btn-quiet abrec-reset" onClick={() => setLocks({})}>
                Reset {lockCount} {lockCount === 1 ? "pin" : "pins"}
              </button>
            )}
          </div>
        </div>
        <p className="hint" style={{ margin: "6px 0 0" }}>
          Scored from cycle-long top statistical producers ({input.metaScope || input.seasonLabel}), Madden 27 tier/slot cutoffs, ClutchTrait effect overlaps &amp; matchup counters, and your league&apos;s banned/limited ability rules. Pin any slot or reassign a limited ability below to re-optimize live.
        </p>
      </section>

      <LineupPanel rec={rec} show={show} onJump={jumpToCard} />

      {/* Top 3 Active X-Factors per side */}
      {xfBoxes.length > 0 && (
        <section className="panel abrec-xf" aria-labelledby="abrec-xf-h">
          <div className="section-head">
            <h3 id="abrec-xf-h">Active X-Factor lineup <span className="muted small">· up to 3 per side</span></h3>
          </div>
          <div className="abrec-xf-grid">
            {xfBoxes.map((b) => <XfSideBox key={b.title} title={b.title} active={b.active} bench={b.bench} slug={input.slug} />)}
          </div>
        </section>
      )}

      {/* Roster-Wide Limited Ability Board */}
      {rec.limited.length > 0 && (
        <details className="panel abrec-lim-panel">
          <summary className="abrec-lim-sum">
            <span>Limited ability board <span className="muted small">· 1 per roster (or per side) — reassign to re-optimize</span></span>
            <span className="muted small">
              {allocatedLimited.length} assigned{unallocatedLimited.length > 0 ? ` · ${unallocatedLimited.length} unassigned` : " · all placed"}
            </span>
          </summary>
          <div className="tbl-wrap" style={{ marginTop: 10 }}>
            <table className="tbl abrec-lim-tbl">
              <thead>
                <tr>
                  <th>Limited ability</th>
                  <th>Assigned to</th>
                  <th>Reassign / pin</th>
                </tr>
              </thead>
              <tbody>
                {limitedShown.map((lim) => {
                  const first = lim.assigned[0];
                  const lockedAssign = lim.assigned.find((a) => a.locked);
                  const currentVal = lockedAssign ? `${lockedAssign.playerId}:${lockedAssign.slotN}:${lockedAssign.abilityKey}` : "";
                  return (
                    <tr key={lim.scopeKey}>
                      <td>
                        <span className="strong">{lim.rule.label}</span>
                        {lim.scope !== "roster" && <span className="tag" style={{ marginLeft: 6 }}>{lim.scope}</span>}
                      </td>
                      <td>
                        {first ? (
                          <span>
                            <Link href={`/l/${input.slug}/players/${first.playerId}`} className="strong">{first.playerName}</Link>
                            {" "}
                            <span className="muted small">{first.pos} {first.ovr}</span>
                            {" "}
                            <TierBadge tier={first.tier} />
                            {first.estimated && <span className="tag est">estimated</span>}
                            {first.locked && <span className="tag" style={{ marginLeft: 4 }}>pinned</span>}
                          </span>
                        ) : (
                          <span className="muted small">{lim.blockedReason || `Unassigned (${lim.eligiblePlayers.length} eligible)`}</span>
                        )}
                      </td>
                      <td>
                        <select
                          className="abrec-sel"
                          aria-label={`Assign ${lim.rule.label}${lim.scope !== "roster" ? ` (${lim.scope})` : ""}`}
                          value={currentVal}
                          onChange={(e) => assignLimitedRule(lim, e.target.value)}
                        >
                          <option value="">Auto ({first ? `${first.playerName} · ${first.tier}${first.estimated ? ", estimated" : ""}` : "none"})</option>
                          {lim.eligiblePlayers.map((ep) => {
                            const val = `${ep.playerId}:${ep.bestSlotN}:${ep.abilityKey}`;
                            return (
                              <option key={val} value={val}>
                                {ep.playerName} ({ep.pos} {ep.ovr}) — {ep.abilityTitle} ({ep.tier}{ep.estimated ? ", estimated" : ""})
                              </option>
                            );
                          })}
                        </select>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {unallocatedLimited.length > 0 && (
            <p className="small" style={{ margin: "8px 0 0" }}>
              <button type="button" className="pl-link" onClick={() => setShowAllLimited((v) => !v)}>
                {showAllLimited
                  ? "Hide unassigned limited abilities"
                  : `Show ${unallocatedLimited.length} unassigned limited ${unallocatedLimited.length === 1 ? "ability" : "abilities"} (pin to override)`}
              </button>
            </p>
          )}
        </details>
      )}

      {/* Recommended Upgrades: Madden XP buckets, and league store targets (EML: incentives, no store) */}
      <UpgradesPanel
        plans={visibleUpgrades}
        totalCount={upgradePlans.length}
        slug={input.slug}
        routeFilter={routeFilter}
        onRouteFilter={setUpgradeRouteFilter}
        quickOnly={upgradeQuickOnly}
        onQuickOnly={setUpgradeQuickOnly}
        eml={eml}
        incentives={incentives}
      />

      {/* Per-Player Recommended Stacks */}
      <section className="abrec-players" aria-label="Player ability recommendations">
        {visiblePlayers.length === 0 ? (
          <div className="panel"><p className="muted">No players match the current filter.</p></div>
        ) : (
          visiblePlayers.map((r) => (
            <PlayerStackCard
              key={r.player.id}
              rec={r}
              team={rec}
              controls={controls}
              slug={input.slug}
              onLock={setSlotLock}
            />
          ))
        )}
      </section>
    </div>
  );
}

function RouteBadge({ route, eml }: { route: UpgradeRoute; eml: boolean }) {
  // EML has no store path: a "hybrid" player is Madden XP there, and a store-only one gets no badge.
  if (route === "madden" || (eml && route === "hybrid")) return <span className="abrec-st abrec-st-xp">Madden XP</span>;
  if (eml) return null;
  if (route === "store") return <span className="abrec-st abrec-st-store">Store</span>;
  return <span className="abrec-st abrec-st-hybrid">XP + Store</span>;
}

/** The "Incentives:" line of a player's "How to upgrade" cell (EML only); `fallback` when there is nothing to say. */
function incentivePathLine({ figures, slug, playerId, fallback }: {
  figures: PlayerIncentives | null | undefined; slug: string; playerId: number;
  /** Shown instead when incentives have nothing to say about him. */
  fallback: ReactNode;
}) {
  if (figures === null) {
    return (
      <div className="abrec-up-path">
        <div><span className="abrec-up-k">Incentives:</span>{" "}<span className="small muted">couldn&apos;t work these out</span></div>
      </div>
    );
  }
  const plan = figures?.abilities;
  if (!plan) return fallback;
  const notes = incentiveNotes(plan);
  const ratingsOnly = figures.ratingsOnly.length > 0;
  if (ratingsOnly) notes.push(`Also need an overall or archetype rating: ${figures.ratingsOnly.join(", ")}`);
  if (plan.rows.length && figures.leftOut.length) notes.push(`Not in this price: ${figures.leftOut.join(", ")}`);
  if (!plan.rows.length && !notes.length && !plan.calculator) return fallback;
  return (
    <div className="abrec-up-path">
      <div>
        <span className="abrec-up-k">Incentives:</span>{" "}
        {plan.rows.length > 0 ? (
          <>
            <strong>{describeRows(plan)}</strong>{" "}
            <span className="small muted">· {formatPoints(plan.totalCost)}{ratingsOnly && " for rating gaps only"}</span>
          </>
        ) : (
          !plan.calculator && <span className="small muted">can&apos;t close these</span>
        )}
      </div>
      {notes.length > 0 && <div className="small muted">{notes.join(" · ")}</div>}
      {plan.calculator && (
        <div className="small muted">
          Overall and archetype ratings: plan these in the{" "}
          <Link href={`/l/${slug}/archetypes?player=${playerId}&incentives=1`}>archetype calculator</Link> with EML Incentives ticked.
        </div>
      )}
    </div>
  );
}

/** A player's "How to upgrade" cell: every path, or only the one picked in the filter. */
function HowToUpgrade({ u, route, eml, incentives, slug }: {
  u: PlayerUpgradePlan; route: RouteFilter; eml: boolean;
  incentives: Map<number, PlayerIncentives | null> | null;
  slug: string;
}) {
  const incentive = incentives
    ? incentivePathLine({
      figures: incentives.get(u.playerId), slug, playerId: u.playerId,
      // without the Store line, the cell of a player whose only path was the store could be left empty
      fallback: eml && u.route === "store" && !incentivesHelp(incentives.get(u.playerId))
        ? <div className="abrec-up-path small muted">No Madden XP bucket or incentive reaches these ratings.</div>
        : null,
    })
    : null;
  // EML shows no Store line, so store targets don't fill the cell there
  const nextSlot = u.maddenBuckets.length === 0 && (eml || u.storeTargets.length === 0) ? u.nextSlotMilestone : null;
  const has = {
    madden: u.maddenBuckets.length > 0 || Boolean(nextSlot),
    store: !eml && u.storeTargets.length > 0,
    incentives: Boolean(incentive),
  };
  // A player can be listed under a path that has nothing to put here (only a "would add" entry uses it): show every
  // path then, so the filter never blanks a cell.
  const only = route !== "all" && has[route] ? route : null;
  // No path of his own: his upgrade is a "would add" entry, whose path is printed with it in the other column.
  const bare = !has.madden && !has.store && !has.incentives && u.additions.length > 0;
  const shows = (path: keyof typeof has) => only === null || only === path;
  return (
    <div className="abrec-up-paths">
      {shows("madden") && u.maddenBuckets.map((b) => (
        <div key={b.name} className="abrec-up-path">
          <div>
            <span className="abrec-up-k">Madden XP:</span>{" "}
            <strong className="abrec-up-bucket">{b.name}</strong>{" "}
            <span className="small muted">→ targets {b.covers.join(", ")}</span>
          </div>
          <div className="small muted">
            Bucket usually upgrades: {b.usuallyUpgrades.join(", ")}
          </div>
        </div>
      ))}
      {shows("store") && has.store && (
        <div className="abrec-up-path">
          <div>
            <span className="abrec-up-k">Store:</span>{" "}
            {u.storeTargets.map((st, si) => (
              <span key={st.key}>
                {si > 0 && " · "}
                <strong className="abrec-up-store">
                  +{st.minDelta === st.maxDelta ? st.minDelta : `${st.minDelta}–${st.maxDelta}`} {st.short}
                </strong>
                {st.have != null && (
                  <span className="small muted">
                    {" "}({st.have}→{st.minNeeded === st.maxNeeded ? st.minNeeded : `${st.minNeeded}/${st.maxNeeded}`})
                  </span>
                )}
              </span>
            ))}
          </div>
          <div className="small muted">
            Physical / rare XP roll
            {u.storeTargets.some((s) => s.rareBuckets.length > 0) && (
              <> · rare in {[...new Set(u.storeTargets.flatMap((s) => s.rareBuckets))].slice(0, 3).join(" / ")}</>
            )}
          </div>
        </div>
      )}
      {shows("incentives") && incentive}
      {shows("madden") && nextSlot && (
        <div className="abrec-up-path small muted">
          Spend Madden XP in his highest-OVR archetype to push {u.ovr} → {nextSlot.unlockOvr} OVR.
        </div>
      )}
      {bare && (
        <div className="abrec-up-path small muted">With each addition under Next-tier unlocks.</div>
      )}
    </div>
  );
}

function UpgradesPanel({
  plans,
  totalCount,
  slug,
  routeFilter,
  onRouteFilter,
  quickOnly,
  onQuickOnly,
  eml,
  incentives,
}: {
  plans: PlayerUpgradePlan[];
  totalCount: number;
  slug: string;
  routeFilter: RouteFilter;
  onRouteFilter: (v: RouteFilter) => void;
  quickOnly: boolean;
  onQuickOnly: (v: boolean) => void;
  /** An EML league: nothing here names or offers the store. */
  eml: boolean;
  /** Each player's incentive figures; null outside EML. */
  incentives: Map<number, PlayerIncentives | null> | null;
}) {
  const routes: [RouteFilter, string][] = [["all", "All paths"], ["madden", "Madden XP"]];
  if (!eml) routes.push(["store", "Store"]);
  if (incentives) routes.push(["incentives", "Incentives"]);
  return (
    <details className="panel abrec-up-panel" open>
      <summary className="abrec-lim-sum">
        <span>
          Recommended upgrades{" "}
          <span className="muted small">
            {eml
              ? "· Madden XP archetype buckets & incentives for next tiers"
              : "· Madden XP archetype buckets & league store targets for next tiers"}
          </span>
        </span>
        <span className="muted small">
          {plans.length} {plans.length === 1 ? "player" : "players"}
          {quickOnly ? " with quick wins" : ""}
        </span>
      </summary>

      <div className="abrec-up-bar">
        <div className="seg" role="group" aria-label="Upgrade source filter">
          {routes.map(([k, label]) => (
            <button key={k} type="button" aria-current={routeFilter === k ? "page" : undefined} onClick={() => onRouteFilter(k)}>
              {label}
            </button>
          ))}
        </div>
        <label className="abrec-check">
          <input type="checkbox" checked={quickOnly} onChange={(e) => onQuickOnly(e.target.checked)} />
          <span>Quick wins only (≤ 5–6 pts)</span>
        </label>
      </div>

      {plans.length === 0 ? (
        <p className="muted small" style={{ margin: "10px 0 0" }}>
          {totalCount === 0 && quickOnly
            ? "No quick-win next-tier upgrades right now — uncheck \"Quick wins only\" to see longer-term targets."
            : "No players match the current upgrade filter."}
        </p>
      ) : (
        <div className="tbl-wrap" style={{ marginTop: 10 }}>
          <table className="tbl abrec-up-tbl">
            <thead>
              <tr>
                <th style={{ width: 190 }}>Player</th>
                <th>Next-tier unlocks</th>
                <th>{eml ? "How to upgrade" : "How to upgrade (Madden XP / Store)"}</th>
              </tr>
            </thead>
            <tbody>
              {plans.map((u) => (
                <tr key={u.playerId}>
                  <td>
                    <div className="abrec-up-pid">
                      <Link href={`/l/${slug}/players/${u.playerId}`} className="strong">{u.playerName}</Link>
                      <span className="muted small">{u.pos} {u.ovr}</span>
                      {!u.starter && <span className="tag">backup</span>}
                    </div>
                    <div className="abrec-up-badges">
                      <RouteBadge route={u.route} eml={eml} />
                      {u.nextSlotMilestone && (
                        <span className="tag abrec-tag-slot" title={`Unlocks next ability slot at ${u.nextSlotMilestone.unlockOvr} OVR`}>
                          +{u.nextSlotMilestone.ovrNeeded} OVR → slot
                        </span>
                      )}
                    </div>
                  </td>
                  <td>
                    {u.abilities.length > 0 && (
                      <ul className="abrec-up-list">
                        {u.abilities.map((ab) => (
                          <li key={ab.abilityKey}>
                            <span className="strong">{ab.abilityTitle}</span>
                            {" "}
                            <TierBadge tier={ab.currentTier} />
                            <span className="muted small"> → </span>
                            <TierBadge tier={ab.targetTier} />
                            {ab.estimated && <span className="tag est">estimated</span>}
                            {ab.isLimited && <span className="tag abrec-tag-lim" style={{ marginLeft: 4 }}>limited</span>}
                            <div className="small muted">
                              Needs{" "}
                              {ab.gaps.map((g, gi) => (
                                <span key={g.key}>
                                  {gi > 0 && ", "}
                                  <strong>+{g.delta} {g.short}</strong>
                                  {g.have != null ? ` (${g.have}→${g.min})` : ` (${g.min})`}
                                </span>
                              ))}
                            </div>
                          </li>
                        ))}
                      </ul>
                    )}
                    {u.additions.length > 0 && (
                      <div className="abrec-up-adds">
                        <div className="abrec-up-k">Would add to the stack</div>
                        <ul className="abrec-up-list">
                          {u.additions.map((a, ai) => {
                            const figure = incentives?.get(u.playerId)?.additions[ai];
                            const incentive = figure ? describeAddition(figure) : null;
                            return (
                              <li key={ai}>
                                {a.text}
                                {a.maddenBuckets.length > 0 && (
                                  <span className="small muted"> · Madden XP: {a.maddenBuckets.join(" / ")}</span>
                                )}
                                {!eml && a.route !== "madden" && <span className="small muted"> · Store</span>}
                                {incentive && <span className="small muted">{` · ${incentive}`}</span>}
                              </li>
                            );
                          })}
                        </ul>
                      </div>
                    )}
                    {u.abilities.length === 0 && u.additions.length === 0 && (
                      <span className="small muted">
                        Reach {u.nextSlotMilestone?.unlockOvr} OVR to unlock an extra ability slot.
                      </span>
                    )}
                  </td>
                  <td>
                    <HowToUpgrade u={u} route={routeFilter} eml={eml} incentives={incentives} slug={slug} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <p className="hint" style={{ margin: "8px 0 0" }}>
        {`Madden XP buckets reliably train featured skill ratings (AWR, PRC, MCV/ZCV, PMV/FMV, BSH, TAK, route running, blocking). Physical stats (SPD, ACC, AGI, COD, STR, STA, JMP, TGH) only roll rarely in XP buckets${eml ? "; the incentive rows cover those." : " and are flagged as league store targets."}`}
      </p>
      {incentives && (
        <p className="hint" style={{ margin: "4px 0 0" }}>
          Incentives: one purchase raises every rating in its row by a point, and the figure is the incentive-point cost. No balance or past purchases are tracked. Team limits per season: {teamLimitsText()}.
        </p>
      )}
    </details>
  );
}

function XfSideBox({ title, active, bench, slug }: { title: string; active: PlayerRecommendation[]; bench: PlayerRecommendation[]; slug: string }) {
  return (
    <div className="abrec-xf-box">
      <div className="abrec-xf-h">{title}</div>
      {active.length === 0 ? (
        <p className="muted small" style={{ margin: 0 }}>No X-Factor players on {title.toLowerCase()}.</p>
      ) : (
        <ol className="abrec-xf-list">
          {active.map((r) => {
            const xfSlot = r.slots.find((s) => s.slotN === 0);
            return (
              <li key={r.player.id}>
                <Link href={`/l/${slug}/players/${r.player.id}`} className="strong">{r.player.name}</Link>
                <span className="muted small"> {r.player.pos} · {r.player.ovr}</span>
                {xfSlot?.recommended && (
                  <span className="abrec-xf-ab"> → <Link href={`/l/${slug}/abilities/${xfSlot.recommended.key}`}>{xfSlot.recommended.title}</Link></span>
                )}
              </li>
            );
          })}
        </ol>
      )}
      {bench.length > 0 && (
        <div className="abrec-xf-bench small muted">
          Bench XF (keep Superstar slots active):{" "}
          {bench.map((r, i) => (
            <span key={r.player.id}>{i > 0 && ", "}<Link href={`/l/${slug}/players/${r.player.id}`}>{r.player.name}</Link> ({r.player.pos} {r.player.ovr})</span>
          ))}
        </div>
      )}
    </div>
  );
}

function PlayerStackCard({
  rec,
  team,
  controls,
  slug,
  onLock,
}: {
  rec: PlayerRecommendation;
  team: TeamRecommendation;
  controls: PlannerControls;
  slug: string;
  onLock: (playerId: number, slotN: number, abilityKey: string) => void;
}) {
  const { player: p } = rec;
  const hasWhy = rec.slots.some((s) => s.recommended && (s.recommended.reasons.length || s.recommended.topLeaders.length || s.recommended.counters.length));

  return (
    <article id={cardAnchor(p.id)} tabIndex={-1} aria-labelledby={`${cardAnchor(p.id)}-name`} className={`panel abrec-card ${rec.hasRuleFix ? "abrec-card-fix" : ""}`}>
      <header className="abrec-card-head">
        <div className="abrec-card-id">
          <span className="jersey">{p.jersey}</span>
          <Link id={`${cardAnchor(p.id)}-name`} href={`/l/${slug}/players/${p.id}`} className="strong abrec-pname">{p.name}</Link>
          <span className="abrec-pos">{p.pos}</span>
          <span className="abrec-ovr">{p.ovr}</span>
          <span className={`dev ${DEV_CLS[p.dev]}`}>{DEV_LABEL[p.dev]}</span>
          {!p.starter && <span className="tag">backup</span>}
          {rec.xfActive && <span className="tag abrec-tag-xf">Active XF #{rec.xfActiveRank}</span>}
          {p.dev === 3 && !rec.xfActive && rec.xfActiveRank != null && <span className="tag">Bench XF</span>}
        </div>
        <div className="abrec-card-meta">
          {p.statLine && <span className="small muted">{p.statLine}</span>}
          {rec.hasRuleFix ? (
            <span className="abrec-st abrec-st-fix">Fixes rule issue</span>
          ) : rec.changeCount > 0 ? (
            <span className="abrec-st abrec-st-swap">{rec.changeCount} {rec.changeCount === 1 ? "change" : "changes"}</span>
          ) : (
            <span className="abrec-st abrec-st-keep">Optimal</span>
          )}
        </div>
      </header>

      {rec.slots.length === 0 ? (
        <p className="muted small" style={{ margin: "6px 0 0" }}>
          No unlocked ability slots yet{p.lockedOvrs.length ? ` (next unlocks at ${p.lockedOvrs[0]} OVR)` : ""}.
        </p>
      ) : (
        <div className="tbl-wrap">
          <table className="tbl abrec-tbl">
            <thead>
              <tr>
                <th style={{ width: 92 }}>Slot</th>
                <th>Current</th>
                <th>Recommended</th>
                <th style={{ width: 96 }}>Action</th>
                <th style={{ width: 190 }}>Pin / swap</th>
              </tr>
            </thead>
            <tbody>
              {rec.slots.map((s) => {
                const slotOpts = p.candidates
                  .filter((c) => Boolean(c.slotTiers[s.slotN]))
                  .sort((a, b) => {
                    const rank = (t: string) => (t === "Single" ? 4 : t === "Gold" ? 3 : t === "Silver" ? 2 : 1);
                    return rank(b.slotTiers[s.slotN].tier) - rank(a.slotTiers[s.slotN].tier)
                      || b.statScore - a.statScore
                      || a.title.localeCompare(b.title);
                  });

                return (
                  <tr key={s.slotN} className={s.status === "fix" ? "abrec-row-fix" : undefined}>
                    <td className="small muted">
                      {s.slotN === 0 ? <strong className="abrec-slot-xf">X-Factor</strong> : <>Slot {s.slotN} <span className="muted">({s.slotOvr})</span></>}
                    </td>
                    <td>
                      {s.current.title ? (
                        <span className="abrec-cell-ab">
                          <TierBadge tier={s.current.tier} />
                          <span className={s.current.banned ? "abrec-banned" : undefined}>{s.current.title}</span>
                          {s.current.banned && <span className="tag abrec-tag-bad" title={s.current.banned}>banned</span>}
                        </span>
                      ) : (
                        <span className="muted small">Empty</span>
                      )}
                    </td>
                    <td>
                      {s.recommended ? (
                        <span className="abrec-cell-ab">
                          <TierBadge tier={s.recommended.tier} />
                          {s.recommended.estimated && <span className="tag est">estimated</span>}
                          <Link href={`/l/${slug}/abilities/${s.recommended.key}`} className="strong">{s.recommended.title}</Link>
                          {s.recommended.limitLabel && (
                            <span className="tag abrec-tag-lim" title={`Limited rule: ${s.recommended.limitLabel}`}>limited</span>
                          )}
                          {s.recommended.borderline && (
                            <span className="tag" title="Estimated archetype rating is within 1 point of cutoff">close call</span>
                          )}
                          {s.locked && <span className="tag">pinned</span>}
                        </span>
                      ) : (
                        <span className="muted small">No legal option</span>
                      )}
                    </td>
                    <td><StatusChip status={s.status} /></td>
                    <td>
                      <select
                        className="abrec-sel"
                        aria-label={`Pin ${p.name} ${s.slotN === 0 ? "X-Factor" : `Slot ${s.slotN}`}`}
                        value={s.locked && s.recommended ? s.recommended.key : ""}
                        onChange={(e) => onLock(p.id, s.slotN, e.target.value)}
                      >
                        <option value="">Auto{s.recommended ? ` (${s.recommended.title})` : ""}</option>
                        {slotOpts.map((c) => {
                          const st = c.slotTiers[s.slotN];
                          const tLabel = st.tier === "Single" ? "XF" : st.tier;
                          return (
                            <option key={c.key} value={c.key}>
                              {c.title} ({tLabel}{st.estimated ? ", estimated" : ""}){c.limitRuleId ? " · Limited" : ""}
                            </option>
                          );
                        })}
                      </select>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {p.lockedOvrs.length > 0 && (
        <div className="small muted" style={{ marginTop: 6 }}>
          Locked slots unlock at {p.lockedOvrs.map((o) => `${o} OVR`).join(", ")}.
        </div>
      )}

      <StoryBlock rec={rec} team={team} controls={controls} />

      {hasWhy && (
        <details className="abrec-why">
          <summary className="small">
            Why this stack &amp; league meta
            {rec.overlaps.length === 0 ? (
              <span className="muted"> · 0 redundant effect overlaps</span>
            ) : (
              <span className="abrec-warn-txt"> · {rec.overlaps.length} effect {rec.overlaps.length === 1 ? "overlap" : "overlaps"}</span>
            )}
          </summary>
          <ul className="abrec-why-list">
            {rec.slots.filter((s) => s.recommended).map((s) => {
              const r = s.recommended!;
              return (
                <li key={s.slotN}>
                  <strong>{r.title}</strong> ({r.tier === "Single" ? "X-Factor" : r.tier}{r.estimated ? ", estimated" : ""}):{" "}
                  <span className="muted">{r.reasons.join(" · ")}</span>
                  {r.topLeaders.length > 0 && (
                    <div className="small muted">Top {p.cohort} leaders using it: {r.topLeaders.join(", ")}</div>
                  )}
                  {r.counters.length > 0 && (
                    <div className="small muted">ClutchTrait matchup counter vs league: {r.counters.join(", ")}</div>
                  )}
                  {r.nextHint && (
                    <div className="small muted">Next tier: {r.nextHint}</div>
                  )}
                  {r.ctUrl && (
                    <div className="small"><a href={r.ctUrl} target="_blank" rel="noopener noreferrer">ClutchTrait mechanics ↗</a></div>
                  )}
                </li>
              );
            })}
          </ul>
          {rec.overlaps.length > 0 && (
            <p className="small abrec-warn-txt" style={{ margin: "6px 0 0" }}>
              Shared ClutchTrait effects: {rec.overlaps.map((o) => `${o.a} + ${o.b}`).join(", ")}.
            </p>
          )}
        </details>
      )}
    </article>
  );
}

/**
 * What works together, what to watch, and which small rating boosts would change the stack.
 * The cheap parts (pairs, watch-outs) are known up front so the section can stay hidden when there is
 * nothing to say; the boosts re-solve the player, so they run only after the section is opened.
 */
function StoryBlock({ rec, team, controls }: { rec: PlayerRecommendation; team: TeamRecommendation; controls: PlannerControls }) {
  const uid = useId();
  const [open, setOpen] = useState(false);
  const quick = useMemo(() => ({ works: storyWorks(rec), watch: storyWatch(rec) }), [rec]);
  const mayBoost = useMemo(() => storyMayHaveBoosts(rec, team, controls), [rec, team, controls]);
  const story = useMemo(() => (open ? playerStory(rec, team, controls) : null), [open, rec, team, controls]);

  if (quick.works.length === 0 && quick.watch.length === 0 && !mayBoost) return null;
  const empty = story != null && story.works.length === 0 && story.watch.length === 0 && story.boosts.length === 0;

  return (
    <details className="abrec-story" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className="small">
        Stack story
        <span className="muted"> · what works, what to watch, small boosts</span>
      </summary>
      {story && (
        <div className="abrec-story-body">
          {empty && <p className="small muted" style={{ margin: 0 }}>Nothing to flag for this stack.</p>}
          {story.works.length > 0 && (
            <section aria-labelledby={`${uid}-works`}>
              <h4 id={`${uid}-works`} className="abrec-story-h">Works together</h4>
              <ul className="abrec-story-list">
                {story.works.map((t) => <li key={t}>{t}</li>)}
              </ul>
            </section>
          )}
          {story.watch.length > 0 && (
            <section aria-labelledby={`${uid}-watch`}>
              <h4 id={`${uid}-watch`} className="abrec-story-h">Watch out</h4>
              <ul className="abrec-story-list">
                {story.watch.map((t) => <li key={t}>{t}</li>)}
              </ul>
            </section>
          )}
          {story.boosts.length > 0 && (
            <section aria-labelledby={`${uid}-boosts`}>
              <h4 id={`${uid}-boosts`} className="abrec-story-h">Small boosts</h4>
              <ul className="abrec-story-list">
                {story.boosts.map((b) => <li key={b.text}>{b.text}</li>)}
              </ul>
            </section>
          )}
        </div>
      )}
    </details>
  );
}
