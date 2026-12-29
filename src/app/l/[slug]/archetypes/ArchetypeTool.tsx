"use client";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Component, useMemo, useReducer, useState, type ReactNode } from "react";
import { RATING_KEYS } from "@/lib/league/ratings";
import { RATING_GROUPS } from "@/lib/league/ratingGroups";
import { OTA_EXCLUDED } from "@/lib/store/catalogDoc/codes";
import { RATING_KEY } from "@/lib/store/eligibility";
import type { CalcStore } from "@/lib/store/site";
import { StorePlan } from "./StorePlan";
import {
  abilityEligibility, archetypeScores, bestOf, fastestPath, heldStill, numberSlots, pathRules, pickerTiers, slotLayout, STORE_LOCKED, tierRank, upgradeLocked,
  type CalcAbility, type CalcArch, type CalcEligibility, type CalcHeld, type CalcShortfall, type CalcTierName, type PathBoost, type PathLimit, type PathTarget,
} from "@/lib/league/archetypeCalc";
import { isEmlSlug } from "@/lib/league/emlIncentives";
import { calcSession, hasApplied, newSession, type AppliedIncentives } from "@/lib/league/incentiveApplied";
import type { IncentivePurchase } from "@/lib/league/incentivePath";
import { clamp, signed } from "./calcFormat";

// EML only, and only once ticked: nothing else loads the incentive planner. Never drawn on the server, where the guard
// below couldn't catch it.
const IncentiveOutput = dynamic(() => import("./IncentiveOutput"), { ssr: false, loading: () => <p className="muted small">Loading incentives…</p> });

/** A broken incentive plan (or one that won't load) takes only itself down, never the rest of the calculator. */
class IncentiveGuard extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(e: unknown) { console.error("EML incentives", e); }
  render() {
    if (!this.state.failed) return this.props.children;
    return <p className="ac-path-msg">EML Incentives ran into a problem. Untick it to carry on, or reload the page to try again.</p>;
  }
}

export type CalcListPlayer = { id: number; n: string; pos: string; t: string; ovr: number };
export type CalcPlayer = CalcListPlayer & { age: number; dev: number; ratings: number[]; slots: number[];
  /** known: the reference data has it, so it has an ability page. */
  held: (CalcHeld & { known: boolean })[];
};

const DEV = ["Normal", "Star", "Superstar", "X-Factor"];
const FALLBACK_CAP = 91; // the store's OTA cap when the league's store isn't set up (store rules before the store existed)

export function ArchetypeTool({ slug, list, player, arch, abilities, positions, labels, store, incentives }: {
  slug: string; list: CalcListPlayer[]; player: CalcPlayer | null; arch: CalcArch; abilities: CalcAbility[]; positions: string[]; labels: Record<string, string>;
  /** The league store's side (season cap, the member's items); null: this league has no store. */
  store: CalcStore;
  /** ?incentives=1 (the Abilities tab's link): start with "EML Incentives" ticked, in an EML league. */
  incentives?: string;
}) {
  const router = useRouter();
  const [query, setQuery] = useState(player?.n || "");
  const [open, setOpen] = useState(false);
  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (q.length < 2) return [];
    return list.filter((p) => p.n.toLowerCase().includes(q)).sort((a, b) => b.ovr - a.ovr).slice(0, 12);
  }, [query, list]);

  function choose(p: CalcListPlayer) {
    setQuery(p.n);
    setOpen(false);
    router.push(`/l/${slug}/archetypes?player=${p.id}`, { scroll: false });
  }

  return (
    <>
      <div className="panel search-panel">
        <label htmlFor="arch-search">Find a player</label>
        <div className="combo">
          <input id="arch-search" type="search" autoComplete="off" placeholder="Start typing a name"
            role="combobox" aria-expanded={open && matches.length > 0} aria-controls="arch-results"
            value={query} onChange={(e) => { setQuery(e.target.value); setOpen(true); }}
            onFocus={() => setOpen(true)} onBlur={() => setTimeout(() => setOpen(false), 150)}
            onKeyDown={(e) => { if (e.key === "Enter" && matches[0]) { e.preventDefault(); choose(matches[0]); } }} />
          {open && query.trim().length >= 2 && (
            <ul id="arch-results" role="listbox" className="combo-list">
              {matches.length === 0 && <li className="muted combo-empty">No players match &quot;{query}&quot;.</li>}
              {matches.map((p) => (
                <li key={p.id} role="option" aria-selected={false} onMouseDown={(e) => { e.preventDefault(); choose(p); }}>
                  <span>{p.n}</span>
                  <span className="muted small">{p.pos}, {p.ovr} OVR, {p.t}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
      {player ? (arch.positions[player.pos]
        ? <Calculator key={player.id} slug={slug} p={player} arch={arch} abilities={abilities} positions={positions} labels={labels} store={store} incentives={incentives} />
        : <p className="muted">There are no archetype formulas for {player.pos}s (kickers and punters have a single rating set), so this calculator can&apos;t project him.</p>)
        : <p className="muted">Search for anyone in the league, including free agents.</p>}
    </>
  );
}

function Calculator({ slug, p, arch, abilities, positions, labels, store, incentives }: {
  slug: string; p: CalcPlayer; arch: CalcArch; abilities: CalcAbility[]; positions: string[]; labels: Record<string, string>; store: CalcStore; incentives?: string;
}) {
  // the ratings shown, with the incentive purchases applied to them in this visit (only Reset, or another player, clears those)
  const [{ ratings, applied }, dispatch] = useReducer(calcSession, p.ratings, newSession);
  const setRatings = (next: number[] | ((now: number[]) => number[])) => dispatch({ type: "edit", ratings: next });
  const applyIncentives = (next: number[], purchases: IncentivePurchase[]) => dispatch({ type: "incentives", ratings: next, purchases });
  const [pos, setPos] = useState(p.pos);
  const [dev, setDev] = useState(p.dev);
  const [showAll, setShowAll] = useState(false);
  const [storeTicked, setStoreOn] = useState(false);
  // Local-only: planning display only, no server change. Caps at 99 (no season cap) while keeping the store's locked ratings.
  const [christmasTicked, setChristmasOn] = useState(false);
  const eml = isEmlSlug(slug);
  // EML has no store path: neither store tick is offered there, and neither can be on.
  const storeOn = !eml && storeTicked;
  const christmasOn = !eml && christmasTicked;
  const [incentivesOn, setIncentivesOn] = useState(eml && incentives === "1");

  const group = arch.positions[pos];
  const formulas = useMemo(() => arch.groups[group] || {}, [arch, group]);

  // Calibrate to his in-game overall: the formulas can be a point off for a few players.
  const origScores = useMemo(() => archetypeScores(arch, p.pos, p.ratings)!, [arch, p]);
  const offset = useMemo(() => p.ovr - Math.round(bestOf(origScores)[1]), [p, origScores]);
  const sameGroup = group === arch.positions[p.pos];

  const scores = useMemo(() => archetypeScores(arch, pos, ratings) || {}, [arch, pos, ratings]);
  const [bestName, bestRaw] = bestOf(scores);
  const ovr = clamp(Math.round(bestRaw) + (sameGroup ? offset : 0));

  const layout = slotLayout(dev, pos, p.slots, p.dev);
  const slots = numberSlots(layout.slots, ovr);
  const origLayout = slotLayout(p.dev, p.pos, p.slots, p.dev);

  const own = useMemo(() => ({ pos: p.pos, ovr: p.ovr, dev: p.dev, ratings: p.ratings, scores: origScores, slots: origLayout.slots, labels }),
    [p, origScores, origLayout.slots, labels]);
  const result = useMemo(() => abilityEligibility(abilities, { pos, ovr, dev, ratings, scores, slots: layout.slots, labels }, 2, { held: p.held, own, sameGroup }),
    [abilities, pos, ovr, dev, ratings, scores, layout.slots, labels, p.held, own, sameGroup]);
  const before = useMemo(() => abilityEligibility(abilities, own, 0, { held: p.held, own, sameGroup: true }), [abilities, own, p.held]);
  const beforeTier = new Map(before.eligible.map((e) => [e.ability.key, e.tier]));
  const nowKeys = new Set(result.eligible.map((e) => e.ability.key));
  const lost = before.eligible.filter((e) => !nowKeys.has(e.ability.key));
  const held = new Map(p.held.map((h) => [h.key, h.tier]));
  const noPage = new Set(p.held.filter((h) => !h.known).map((h) => h.key));
  const holds = new Map(p.held.map((h) => [h.key, heldStill(h.tier, result.eligible.find((e) => e.ability.key === h.key)?.tier, beforeTier.get(h.key), pos === p.pos)]));

  // Ratings that feed this position's archetypes: the best archetype's key ratings (what an
  // in-game archetype upgrade raises) first, then the rest, each by weight in the best archetype.
  const upKeys = useMemo(() => new Set(formulas[bestName]?.k || []), [formulas, bestName]);
  const rareUp = useMemo(() => new Set(upgradeLocked(arch, pos)), [arch, pos]);
  const keyRatings = useMemo(() => {
    const max: Record<string, number> = {};
    for (const f of Object.values(formulas)) {
      for (const [k, w] of Object.entries(f.w)) max[k] = Math.max(max[k] || 0, w);
      for (const k of f.k || []) max[k] = Math.max(max[k] || 0, 0.01);
    }
    const w = (k: string) => formulas[bestName]?.w[k] || 0;
    return Object.keys(max).filter((k) => max[k] >= 0.01)
      .sort((a, b) => Number(upKeys.has(b)) - Number(upKeys.has(a)) || w(b) - w(a) || max[b] - max[a]);
  }, [formulas, bestName, upKeys]);
  const keySet = useMemo(() => new Set(keyRatings), [keyRatings]);
  // Ratings named in ability requirements for this position (not already key ratings).
  const abilityRatings = useMemo(() => {
    const s = new Set<string>();
    for (const a of abilities) for (const t of a.tiers) if (t.pos.includes(pos)) for (const [type, k] of t.reqs) if (type === "rating" && !keySet.has(k)) s.add(k);
    return [...s];
  }, [abilities, pos, keySet]);

  const set = (i: number, v: number) => setRatings((r) => r.map((x, j) => (j === i ? clamp(v) : x)));
  const bump = (n: number) => setRatings((r) => r.map((x, i) => (keySet.has(RATING_KEYS[i]) ? clamp(x + n) : x)));
  const changed = ratings.some((r, i) => r !== p.ratings[i]) || pos !== p.pos || dev !== p.dev;
  const reset = () => { dispatch({ type: "reset", ratings: p.ratings }); setPos(p.pos); setDev(p.dev); };

  const sortedArch = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  const newCount = result.eligible.filter((e) => tierRank(e.tier) > tierRank(beforeTier.get(e.ability.key))).length;

  const row = (k: string) => {
    const i = RATING_KEYS.indexOf(k as never);
    const v = ratings[i], d = v - p.ratings[i];
    const w = formulas[bestName]?.w[k] || 0;
    return (
      <div className="ac-rating" key={k}>
        <label htmlFor={`r-${k}`}>{labels[k] || k}
          {upKeys.has(k) ? <span className="tag ac-rtag" title={`One of ${bestName}'s key ratings: archetype upgrades raise it`}>upgrade</span>
            : rareUp.has(k) ? <span className="tag ac-rtag ac-rare" title="Counts toward the overall, but in-game upgrades rarely raise it">rarely upgrades</span> : null}</label>
        <div className="ac-stepper">
          <button type="button" onClick={() => set(i, v - 1)} aria-label={`Lower ${labels[k]}`}>−</button>
          <input id={`r-${k}`} type="number" inputMode="numeric" min={0} max={99} value={v}
            onChange={(e) => set(i, Number(e.target.value || 0))} />
          <button type="button" onClick={() => set(i, v + 1)} aria-label={`Raise ${labels[k]}`}>+</button>
        </div>
        <span className={`ac-delta ${d > 0 ? "up" : d < 0 ? "down" : ""}`}>{d ? signed(d) : ""}</span>
        <span className="ac-weight muted small" title={`Each point moves ${bestName} by about ${w.toFixed(2)}`}>{w >= 0.01 ? `${w.toFixed(2)}/pt` : ""}</span>
      </div>
    );
  };

  return (
    <>
      <div className="panel ac-head">
        <div>
          <div className="ac-name">{p.n}</div>
          <div className="muted small">{p.t} · {p.pos} · age {p.age} · {DEV[p.dev]} · in-game {p.ovr} OVR · <Link href={`/l/${slug}/players/${p.id}`}>player page</Link></div>
        </div>
        <div className="ac-controls">
          <label>Position
            <select value={pos} onChange={(e) => setPos(e.target.value)}>
              {(positions.length ? positions : [p.pos]).map((x) => <option key={x} value={x}>{x}{x === p.pos ? " (current)" : ""}</option>)}
            </select>
          </label>
          <label>Dev trait
            <select value={dev} onChange={(e) => setDev(Number(e.target.value))}>
              {DEV.map((x, i) => <option key={x} value={i}>{x}{i === p.dev ? " (current)" : ""}</option>)}
            </select>
          </label>
          <button type="button" className="btn btn-quiet" onClick={reset} disabled={!changed && !hasApplied(applied)}>Reset</button>
        </div>
      </div>

      <div className="stat-tiles">
        <div className="tile">
          <div className="tile-label">Overall</div>
          <div className="tile-value">{ovr} <Delta n={ovr - p.ovr} /></div>
          <div className="tile-sub">{sameGroup && offset ? `calibrated ${signed(offset)} to match in-game` : "best archetype rating"}</div>
        </div>
        <div className="tile">
          <div className="tile-label">Best archetype</div>
          <div className="tile-value ac-arch-name">{bestName}</div>
          <div className="tile-sub">{pos} {group !== pos ? `(${group} formulas)` : ""}</div>
        </div>
        <div className="tile">
          <div className="tile-label">Ability slots open</div>
          <div className="tile-value">{slots.numbered.filter((s) => s.open).length} / {slots.numbered.length}{slots.xf ? " + XF" : ""}</div>
          <div className="tile-sub">{dev < 2 ? "Superstar or X-Factor dev only" : layout.estimated ? "slot layout estimated for this dev" : slots.numbered.filter((s) => !s.open).map((s) => `slot ${s.n} at ${s.unlock}`).join(", ") || "all unlocked"}</div>
        </div>
        <div className="tile">
          <div className="tile-label">Abilities eligible</div>
          <div className="tile-value">{result.eligible.length}</div>
          <div className="tile-sub">{newCount ? `${newCount} new or upgraded` : "no change"}{lost.length ? `, ${lost.length} lost` : ""}</div>
        </div>
      </div>

      <div className="panel">
        <h3 className="ac-h">Archetype ratings</h3>
        <ul className="ac-arches">
          {sortedArch.map(([name, s]) => {
            const before = sameGroup ? origScores[name] : undefined;
            const v = Math.round(s), d = before != null ? v - Math.round(before) : 0;
            return (
              <li key={name} className={name === bestName ? "best" : undefined}>
                <span className="ac-an">{name}{name === bestName && <span className="tag">overall</span>}</span>
                <span className="ac-bar"><span style={{ width: `${Math.max(0, Math.min(100, v))}%` }} /></span>
                <span className="ac-av">{v}</span>
                <span className="ac-delta-cell"><Delta n={d} /></span>
              </li>
            );
          })}
        </ul>
      </div>

      <FastestPath arch={arch} pos={pos} dev={dev} ratings={ratings} offset={sameGroup ? offset : 0} slots={layout.slots}
        abilities={abilities} holds={holds} edited={changed} labels={labels} ovr={ovr} scores={scores} onApply={setRatings}
        storeOn={storeOn} setStoreOn={setStoreOn} christmasOn={christmasOn} setChristmasOn={setChristmasOn}
        eml={eml} incentivesOn={incentivesOn} setIncentivesOn={setIncentivesOn} applied={applied} onApplyIncentives={applyIncentives} cap={store?.cap ?? FALLBACK_CAP} season={store?.season ?? 0} storeLocked={store?.locked} storeBoosts={store?.boosts} storeLimits={store?.limits} />
      {(storeOn || christmasOn) && store && <StorePlan slug={slug} store={store} p={p} ratings={ratings} pos={pos} dev={dev} labels={labels} christmasOn={christmasOn} />}

      <div className="ac-grid">
        <section className="panel">
          <div className="ac-sec-head">
            <h3 className="ac-h">Ratings that set his overall</h3>
            <div className="ac-bumps">
              <button type="button" className="btn btn-quiet ac-btn-sm" onClick={() => bump(-1)}>All −1</button>
              <button type="button" className="btn btn-quiet ac-btn-sm" onClick={() => bump(1)}>All +1</button>
            </div>
          </div>
          <p className="muted small">{bestName}&apos;s key ratings (the ones an in-game archetype upgrade raises) first, then the rest, each sorted by weight. &quot;/pt&quot; is how much one point moves {bestName}. Physical ratings like Speed count toward the overall but rarely go up in game.</p>
          <div className="ac-ratings">{keyRatings.map(row)}</div>
          {abilityRatings.length > 0 && <>
            <h4 className="ac-sub">Used by ability requirements</h4>
            <div className="ac-ratings">{abilityRatings.map(row)}</div>
          </>}
          <button type="button" className="btn btn-quiet ac-btn-sm" onClick={() => setShowAll((x) => !x)}>{showAll ? "Hide other ratings" : "Show every rating"}</button>
          {showAll && RATING_GROUPS.map(([name, keys]) => {
            const rest = keys.filter((k) => !keySet.has(k) && !abilityRatings.includes(k));
            return rest.length ? <div key={name}><h4 className="ac-sub">{name}</h4><div className="ac-ratings">{rest.map(row)}</div></div> : null;
          })}
        </section>

        <section className="panel">
          <h3 className="ac-h">Abilities he qualifies for</h3>
          {dev < 2 ? <p className="muted">Only Superstar and X-Factor players get ability slots. Switch the dev trait to see what he&apos;d qualify for.</p> : <>
            {result.eligible.length === 0 && <p className="muted">Nothing yet.</p>}
            <ul className="ac-abils">
              {result.eligible.map((e) => <AbilityRow key={e.ability.key} slug={slug} pos={pos} e={e} before={beforeTier.get(e.ability.key)} held={held.get(e.ability.key)} noPage={noPage.has(e.ability.key)} />)}
            </ul>
            {lost.length > 0 && <>
              <h4 className="ac-sub">No longer eligible</h4>
              <ul className="ac-abils">
                {lost.map((e) => <li key={e.ability.key} className="ac-lost"><AbilityName slug={slug} a={e.ability} noPage={noPage.has(e.ability.key)} /> <Chip t={e.tier} kind={e.ability.kind} />{e.estimated && <Est />}</li>)}
              </ul>
            </>}
            {result.near.length > 0 && <details className="ac-near">
              <summary>Within reach ({result.near.length})</summary>
              <ul className="ac-abils">
                {result.near.map((n) => (
                  <li key={n.ability.key}>
                    <Link href={`/l/${slug}/abilities/${n.ability.key}`}>{n.ability.title}</Link> <Chip t={n.tier} kind={n.ability.kind} />
                    <div className="small muted">needs {n.missing.map(fmtMiss).join(", ")}</div>
                  </li>
                ))}
              </ul>
            </details>}
            <p className="muted small">Slots: {slots.numbered.map((s) => `${s.n} (${s.unlock}) ${s.open ? "open" : "locked"}`).join(" · ")}{slots.xf ? " · X-Factor slot" : ""}. Archetype calls within a point of a cutoff are marked &quot;close call&quot;.</p>
          </>}
        </section>
      </div>
    </>
  );
}

function FastestPath({ arch, pos, dev, ratings, offset, slots, abilities, holds, edited, labels, ovr, scores, onApply, storeOn: store, setStoreOn: setStore, christmasOn, setChristmasOn, eml, incentivesOn, setIncentivesOn, applied, onApplyIncentives, cap, season, storeLocked, storeBoosts, storeLimits }: {
  arch: CalcArch; pos: string; dev: number; ratings: number[]; offset: number; slots: number[]; abilities: CalcAbility[];
  /** The tier he still holds each of his abilities at. */
  holds: Map<string, CalcTierName | null>;
  /** The ratings, position or dev trait are no longer his own. */
  edited: boolean;
  labels: Record<string, string>; ovr: number; scores: Record<string, number>; onApply: (r: number[]) => void;
  /** Store rules on or off (kept by the calculator: the store panel under this one needs it), the highest an OTA takes a rating (the season's), and the season (0: not known). */
  storeOn: boolean; setStoreOn: (on: boolean) => void;
  /** Local-only Christmas Bonus: no season cap (99), store locked ratings kept. */
  christmasOn: boolean; setChristmasOn: (on: boolean) => void; cap: number; season: number;
  /** An EML league: offer "EML Incentives" (ticked, the path is incentive purchases alone) and neither of the store's
   *  two ticks. */
  eml: boolean; incentivesOn: boolean; setIncentivesOn: (on: boolean) => void;
  /** The incentive purchases already applied here, and the incentive path's Apply. */
  applied: AppliedIncentives; onApplyIncentives: (r: number[], purchases: IncentivePurchase[]) => void;
  /** The rating codes this league's store can't raise (left out: the usual ones). */
  storeLocked?: string[];
  /** The store's stat upgrades (rating code: how much it adds): what they raise can be planned too, up to 99. */
  storeBoosts?: PathBoost[];
  /** How many of them can be had. */
  storeLimits?: PathLimit[];
}) {
  const [kind, setKind] = useState<PathTarget["kind"]>("ovr");
  const [ovrGoal, setOvrGoal] = useState(Math.min(99, ovr + 1));
  const archNames = useMemo(() => Object.keys(scores).sort(), [scores]);
  const [archName, setArchName] = useState(() => bestOf(scores)[0]);
  const [archGoal, setArchGoal] = useState(Math.min(99, Math.round(bestOf(scores)[1]) + 1));
  const options = useMemo(() => abilities.filter((a) => a.tiers.some((t) => t.pos.includes(pos)) && (a.kind !== "X-Factor" || dev === 3))
    .sort((a, b) => a.title.localeCompare(b.title)), [abilities, pos, dev]);
  const [abilKey, setAbilKey] = useState("");
  const ability = options.find((a) => a.key === abilKey) || options[0];
  const tiers = pickerTiers(ability, pos);
  const [tier, setTier] = useState<CalcTierName>("Bronze");
  const tierPick = (tiers.find((t) => t.listed && t.tier === tier) ?? tiers.find((t) => t.listed))?.tier;
  const [upgrades, setUpgrades] = useState(true);
  const name = archNames.includes(archName) ? archName : archNames[0];
  // An archetype goal only gets that archetype's upgrades (e.g. Throw Power only through Strong Arm).
  const upLocked = useMemo(() => upgradeLocked(arch, pos, kind === "arch" ? name : undefined), [arch, pos, kind, name]);
  const locked = useMemo(() => (storeLocked ? storeLocked.flatMap((c) => (RATING_KEY[c] ? [RATING_KEY[c]] : [])) : STORE_LOCKED), [storeLocked]);
  const boosts = useMemo(() => (storeBoosts || []).map((b) => ({ item: b.item, add: Object.fromEntries(Object.entries(b.add).flatMap(([c, n]) => (RATING_KEY[c] ? [[RATING_KEY[c], n]] : []))) })), [storeBoosts]);
  const upgraded = useMemo(() => [...new Set((storeBoosts || []).flatMap((b) => Object.keys(b.add)))], [storeBoosts]);
  const codes = (storeLocked ?? Object.keys(OTA_EXCLUDED)).filter((c) => !upgraded.includes(c));
  // "In-game upgrades" is about what Madden's upgrades raise; a store upgrade isn't one, so what it raises stays in the path
  const stillBought = store || christmasOn ? upLocked.filter((k) => boosts.some((b) => k in b.add)) : [];
  const names = (keys: string[]) => keys.map((k) => SHORT[k] || labels[k] || k).join(", ");
  const effectiveCap = christmasOn ? 99 : (store ? cap : 99);
  const rules = useMemo(() => pathRules({ upgrades, upLocked, store, christmas: christmasOn, cap: effectiveCap, locked, boosts, limits: storeLimits }),
    [upgrades, upLocked, store, christmasOn, effectiveCap, locked, boosts, storeLimits]);

  const target: PathTarget | null = kind === "ovr" ? { kind, min: ovrGoal }
    : kind === "arch" ? { kind, name, min: archGoal }
    : ability && tierPick ? { kind, key: ability.key, tier: tierPick } : null;
  const has = target?.kind === "ability" ? holds.get(target.key) ?? null : null;
  const incentives = eml && incentivesOn;
  const res = useMemo(() => (incentives || !target ? null : fastestPath(target, { arch, pos, dev, ratings, offset, slots, abilities, labels, has }, rules)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [incentives, JSON.stringify(target), arch, pos, dev, ratings, offset, slots, abilities, labels, rules, has]);
  const after = res?.ok ? archetypeScores(arch, pos, res.ratings) : null;
  const afterOvr = after ? clamp(Math.round(bestOf(after)[1]) + offset) : null;
  const num = (v: number, set: (n: number) => void) => (
    <input type="number" inputMode="numeric" min={1} max={99} value={v} className="ac-path-num" onChange={(e) => set(clamp(Number(e.target.value || 0)))} />
  );

  return (
    <div className="panel ac-path">
      <h3 className="ac-h">Fastest path</h3>
      <p className="muted small">{incentives ? "The fewest incentive points to hit a goal" : "The fewest rating points to hit a goal"}, starting from the ratings below.</p>
      <div className="ac-path-form">
        <label>Goal
          <select value={kind} onChange={(e) => setKind(e.target.value as PathTarget["kind"])}>
            <option value="ovr">Overall</option>
            <option value="arch">Archetype rating</option>
            <option value="ability">Ability</option>
          </select>
        </label>
        {kind === "ovr" && <label>Overall {num(ovrGoal, setOvrGoal)}</label>}
        {kind === "arch" && <>
          <label>Archetype
            <select value={name} onChange={(e) => setArchName(e.target.value)}>{archNames.map((n) => <option key={n} value={n}>{n} ({Math.round(scores[n])})</option>)}</select>
          </label>
          <label>Rating {num(archGoal, setArchGoal)}</label>
        </>}
        {kind === "ability" && (options.length ? <>
          <label>Ability
            <select value={ability?.key} onChange={(e) => setAbilKey(e.target.value)}>{options.map((a) => <option key={a.key} value={a.key}>{a.title}</option>)}</select>
          </label>
          <label>Tier
            <select value={tierPick} onChange={(e) => setTier(e.target.value as CalcTierName)}>
              {tiers.map(({ tier: t, listed, estimated }) => <option key={t} value={t} disabled={!listed}>{t === "Single" ? (ability?.kind === "X-Factor" ? "X-Factor" : "Superstar") : t}{!listed ? " (requirements not published)" : estimated ? " (estimated)" : ""}</option>)}
            </select>
          </label>
        </> : <span className="muted small">No abilities for {pos}s.</span>)}
        <label className="ac-path-check" title={incentives ? "Incentives aren't in-game upgrades, so this does nothing while EML Incentives is ticked" : "Leaves out ratings Madden's archetype upgrades rarely raise"}><input type="checkbox" checked={upgrades} disabled={incentives} onChange={(e) => setUpgrades(e.target.checked)} /> In-game upgrades ({[names(upLocked.filter((k) => !stillBought.includes(k))), stillBought.length > 0 && `store upgrades still raise ${names(stillBought)}`].flatMap((x, i) => (x ? [i ? x : `no ${x}`] : [])).join("; ")})</label>
        {!eml && <label className="ac-path-check"><input type="checkbox" checked={store} onChange={(e) => setStore(e.target.checked)} /> Store rules: {season >= 1 ? `S${season} ${upgraded.length ? "OTA " : ""}cap ${cap}` : `max ${cap}`}, {codes.length === 0 ? "any rating" : codes.length > 10 ? `${codes.length} ratings left out` : `no ${codes.join(", ")}`}{upgraded.length > 0 && `; stat upgrades raise ${upgraded.length > 10 ? `${upgraded.length} ratings` : upgraded.join(", ")} to 99`}</label>}
        {!eml && <label className="ac-path-check"><input type="checkbox" checked={christmasOn} onChange={(e) => setChristmasOn(e.target.checked)} /> Christmas Bonus rules: No cap</label>}
        {eml && <label className="ac-path-check" title="Plans the goal with the league's incentives alone: no season cap, ratings go to 99 (Speed and Throw Power to 95)"><input type="checkbox" checked={incentivesOn} onChange={(e) => setIncentivesOn(e.target.checked)} /> EML Incentives</label>}
      </div>
      {incentives && target && <IncentiveGuard>
        <IncentiveOutput target={target} arch={arch} pos={pos} dev={dev} ratings={ratings} offset={offset} slots={slots} abilities={abilities} labels={labels} has={has} ovr={ovr} edited={edited} applied={applied} onApply={onApplyIncentives} />
      </IncentiveGuard>}
      {res?.estimated && <p className="muted small">{tierPick} requirements are estimated from league data.</p>}
      {res && (!res.ok ? <p className="ac-path-msg">Can&apos;t get there: {res.reason}.</p>
        : res.already ? <p className="ac-path-msg">He already has it at {has === "Single" ? "X-Factor" : has}.</p>
        : res.points === 0 ? <p className="ac-path-msg">{!res.estimated || !has ? "Already there."
          // only his own ratings say anything about the real numbers
          : edited ? "He meets the estimated numbers." : `He meets the estimated numbers but has it at ${has}, so the real ones are likely higher.`}</p>
        : <div className="ac-path-out">
          <div className="ac-path-sum">
            <strong>+{res.points} rating point{res.points === 1 ? "" : "s"}</strong>
            <span className="muted small">{afterOvr} OVR after ({signed(afterOvr! - ovr)}){res.via ? `, overall through ${res.via}` : ""}</span>
            <button type="button" className="btn ac-btn-sm" onClick={() => onApply(res.ratings)}>Apply to ratings</button>
          </div>
          {res.capped.length > 0 && <p className="muted small">{res.capped.map((k) => labels[k] || k).join(", ")} at the {effectiveCap} cap, so the rest goes into Awareness (it raises every archetype).</p>}
          <ul className="ac-path-steps">
            {res.steps.map((s) => <li key={s.key}><span>{labels[s.key] || s.key}</span><span className="muted">{s.from} → {s.to}</span><span className="ac-delta up">+{s.to - s.from}</span></li>)}
          </ul>
        </div>)}
    </div>
  );
}

const SHORT: Record<string, string> = { speedRating: "SPD", accelRating: "ACC", agilityRating: "AGI", changeOfDirectionRating: "COD", strengthRating: "STR", jumpRating: "JMP", throwPowerRating: "THP" };

const fmtMiss = (m: CalcShortfall) => (m.key === "slot" ? m.label : `${m.label} ${m.min}${m.have != null ? ` (has ${m.have})` : ""}`);

function Delta({ n }: { n: number }) {
  if (!n) return null;
  return <span className={`ac-delta ${n > 0 ? "up" : "down"}`}>{signed(n)}</span>;
}

function Chip({ t, kind }: { t: CalcTierName; kind: string }) {
  const label = t === "Single" ? (kind === "X-Factor" ? "X-Factor" : "Superstar") : t;
  return <span className={`tier tier-${label.toLowerCase()}`}>{label}</span>;
}

const Est = () => <span className="tag est">estimated</span>;

function AbilityName({ slug, a, noPage }: { slug: string; a: CalcAbility; noPage: boolean }) {
  return noPage ? <strong>{a.title}</strong> : <Link href={`/l/${slug}/abilities/${a.key}`}>{a.title}</Link>;
}

function AbilityRow({ slug, pos, e, before, held, noPage }: { slug: string; pos: string; e: CalcEligibility; before?: CalcTierName; held?: string; noPage: boolean }) {
  const up = tierRank(e.tier) > tierRank(before);
  return (
    <li>
      <AbilityName slug={slug} a={e.ability} noPage={noPage} /> <Chip t={e.tier} kind={e.ability.kind} />{e.estimated && <Est />}
      {up && <span className="tag ac-new">{before ? `up from ${before}` : "new"}</span>}
      {held && <span className="tag">has it ({held})</span>}
      {e.borderline && <span className="tag" title="Depends on an estimated archetype rating within a point of the cutoff">close call</span>}
      {e.next && <div className="small muted">{e.next.tier}{e.next.estimated ? " (estimated)" : ""} needs {e.next.missing.map(fmtMiss).join(", ")}</div>}
      {e.unpublished && <div className="small muted">{e.unpublished.above ? `Requirements above ${e.unpublished.above} aren't published.` : `Requirements aren't published for ${pos}s.`}</div>}
    </li>
  );
}
