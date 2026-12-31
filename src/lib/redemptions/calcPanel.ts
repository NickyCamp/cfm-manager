// What the calculator's "Do this with the store" panel shows and whether it can be run: the plan, where each step comes from, the leftover,
// the cost and what blocks it. Pure, so the panel only draws it (src/app/l/[slug]/archetypes/StorePlan.tsx) and tests can ask it.
import { RATING_KEYS } from "@/lib/league/ratings";
import { OTA_MAX_PLAYERS } from "@/lib/store/catalogDoc/codes";
import { isSiteKey, pointsEffect } from "@/lib/store/catalogDoc/lookup";
import type { Catalog } from "@/lib/store/catalogDoc/types";
import type { PlayerInfo } from "@/lib/store/eligibility";
import { otaSeasonCap } from "@/lib/store/rules";
import { canShareLeftover, heldCounts, increasesFromRatings, noRoom, planDev, planOtas, runSteps, shortOf, splitLeftover, type DevPlan, type OtaPlan, type RunStep } from "@/lib/store/plan";
import type { CalcMine } from "@/lib/store/site";
import { devShape, otaShape, shapeOf, sourcePlan, type ShapeStep, type SourceContext, type SourcePlan } from "./calcPlan";

export const PENDING_UNREAD_TEXT = "Couldn't read your uses still waiting for an admin, so nothing can be used from here just now. Try again in a moment.";

export type PanelInput = {
  mine: CalcMine;
  /** The player as the calculator has him. */
  p: { pos: string; ratings: number[]; dev: number };
  /** The calculator's planned ratings and dev trait. */
  ratings: number[];
  dev: number;
  labels: Record<string, string>;
  season: number;
  cap: number;
  christmasOn?: boolean;
  /** The second player for the leftover, and the points per rating asked for him. */
  other?: { id: string; add: Record<string, number> } | null;
  /** The member's pick per step, by what the step is (`sigs`). */
  picks?: Readonly<Record<string, string>>;
  /** Plan the store's own OTAs, also where redeemed items would change them. */
  storeShape?: boolean;
  /** The items and Tickets shown may be out of date. */
  stale?: boolean;
};

export type Panel = {
  /** The plan with its sources when a redeemed item fits a step; null: the store's own plan. */
  mixed: SourcePlan | null;
  /** What each step of `mixed` goes by for the member's pick. */
  sigs: string[];
  /** The OTAs before any leftover is shared, and the catalog their keys are read from. */
  base: OtaPlan;
  catalog: Catalog;
  /** The store's own plan with the leftover shared (`mixed` null), else the plan whose steps `mixed` has. */
  ota: OtaPlan;
  second?: PlayerInfo;
  devPlan: DevPlan | null;
  run: { steps: RunStep[]; missing: string[] };
  /** Redeemed items changed which OTAs the plan is made of. */
  swapped: boolean;
  /** Leftover points another player could be given: what a stat upgrade raises unasked can't move. */
  otaLeft: number;
  redeemedFailed: boolean;
  lowered: string[];
  covered: number;
  devCovered: boolean;
  cost: number;
  blockers: string[];
  empty: boolean;
  unpicked: boolean;
  canRun: boolean;
  /** The highest a second player's rating can be asked for. */
  effectiveCap: number;
};

const fmt = (n: number) => n.toLocaleString("en-US");

/** A step as far as the member's pick for it goes: the same step keeps its pick, with or without a second player on it. */
export const stepSig = (s: ShapeStep, i: number) => JSON.stringify([i, s.kind, s.kind === "ota" ? s.add : s.kind === "boost" ? [s.key, s.choice, s.add] : [s.from, s.to]]);

/** A limit shared by dev upgrades and rating items is judged on both together: each planner only counts its own steps, and the run
 *  would buy an upgrade whose use the server then refuses. */
function sharedLimits(mine: CalcMine, run: RunStep[]): string[] {
  const tally = (steps: RunStep[]) => steps.reduce<Record<string, number>>((a, s) => ({ ...a, [s.key]: (a[s.key] ?? 0) + 1 }), {});
  return mine.limits.flatMap((row) => {
    const mineSteps = run.filter((s) => row.keys.includes(s.key));
    if (!mineSteps.some((s) => s.kind === "dev") || !mineSteps.some((s) => s.kind !== "dev")) return [];
    // on a season's first day the server decides which season a dev upgrade counts in (planDev does the same)
    if (mine.startDay && mine.catalog.startDayCarryback && row.scope === "season") return [];
    const short = shortOf(row, tally(mineSteps), tally(mineSteps.filter((s) => s.buy)), heldCounts(mine.held), mine.catalog);
    return short ? [noRoom(row, short.left, short.needed)] : [];
  });
}

export function calcPanel(input: PanelInput): Panel {
  const { mine, p, ratings, dev, labels, season, cap, christmasOn = false, other = null, picks = {}, storeShape = false, stale = false } = input;
  const catalog = mine.catalog;
  const held = heldCounts(mine.held);
  const { increases, lowered, covered } = increasesFromRatings({ keys: RATING_KEYS, target: ratings, original: p.ratings, current: mine.player.ratings, labels, catalog, held });
  const otaInput = { position: p.pos, ratings: mine.player.ratings, increases, season, held, limits: mine.limits, catalog, noSeasonCap: christmasOn };
  const teammate = other?.id ? mine.teammates.find((t) => String(t.id) === other.id) : undefined;
  // the dev upgrades are judged against every limit holding them; on a season's first day the server may count one in the season before,
  // so planDev leaves the season limits to it
  const wantDev = dev > p.dev ? Math.max(dev, mine.player.dev) : null;
  const devPlan = wantDev != null ? planDev({ player: mine.player, to: wantDev, held, limits: mine.limits, startDay: mine.startDay, catalog }) : null;
  const rest = { devPlan, lowered, covered, devCovered: dev > p.dev && dev <= mine.player.dev };

  type Planned = Pick<Panel, "mixed" | "sigs" | "base" | "catalog" | "ota" | "second" | "run" | "swapped"> & { devBlockers: string[] };
  let planned: Planned | null = null, redeemedFailed = false;
  // with redeemed items: the steps, and where each can come from. A fault here leaves the store's own plan.
  if (mine.redeemed?.ok) try {
    const ctx: SourceContext = { season, noSeasonCap: christmasOn, player: mine.player, teammates: mine.teammates, catalog, held: mine.held, ubIds: mine.ubIds, limits: mine.limits, startDay: mine.startDay, redeemed: mine.redeemed };
    const shape = storeShape ? { plan: planOtas(otaInput), catalog, swapped: false } : otaShape(otaInput, ctx);
    const devs = devShape(devPlan, wantDev, ctx);
    const steps = shapeOf(shape.plan.items, devs.steps);
    const sigs = steps.map(stepSig);
    const mixed = sourcePlan(steps, ctx, Object.fromEntries(sigs.map((sig, i) => [i, picks[sig]])), teammate ? { player: teammate, add: other!.add } : undefined);
    if (mixed) {
      const base = mixed.picked.plan;
      planned = { mixed, sigs, base, catalog: mixed.picked.catalog, ota: shape.plan, second: base.leftover > 0 ? teammate : undefined, run: { steps: mixed.run, missing: mixed.missing }, swapped: shape.swapped, devBlockers: devs.blockers };
    }
  } catch (e) {
    console.error("archetypes: couldn't plan with the redeemed items", e);
    redeemedFailed = true;
  }
  // no redeemed item fits any step: the store's own plan
  if (!planned) {
    const base = planOtas(otaInput);
    const second = canShareLeftover(base, catalog) ? teammate : undefined;
    const ota = second ? splitLeftover(base, mine.player, second, other!.add, season, catalog, christmasOn) : base;
    planned = { mixed: null, sigs: [], base, catalog, ota, second, run: runSteps(ota.items, devPlan?.steps || [], mine.held, mine.ubIds), swapped: false, devBlockers: devPlan?.blockers ?? [] };
  }
  const { devBlockers, ...plan } = planned;
  const { mixed, base, ota, run } = plan;

  const cost = mixed ? mixed.cost : ota.cost + (devPlan?.cost ?? 0);
  const buys = run.steps.filter((s) => s.buy);
  // what the store has to be ready for: a redeemed item's step needs none of it
  const storeSteps = run.steps.filter((s) => !s.grant);
  const blockers: string[] = [];
  if (mine.catalogError) blockers.push(mine.catalogError);
  // without them neither the players nor the limits are known as they stand: nothing runs, from the store or redeemed
  if (!mine.pendingRead) blockers.push(PENDING_UNREAD_TEXT);
  if (mine.blocked && (!mixed || storeSteps.length)) blockers.push("A previous store request of yours needs an admin before you can buy or use again. Ask an admin to check the \"Needs an admin\" list on the admin Store page.");
  blockers.push(...ota.blockers, ...devBlockers, ...(mixed?.blockers ?? []));
  // with sources picked per step, sourcePlan has judged them together already
  if (!mixed) blockers.push(...sharedLimits(mine, run.steps));
  for (const n of ota.notFromStore) blockers.push(`${n.attr} +${n.points}: ${n.reason}. Take it out of the plan to buy the rest.`);
  // an item held on the site has no id only when it can't be bought just now; an UnbelievaBoat one when its store doesn't have it
  const missingUb = run.missing.filter((label) => !run.steps.some((s) => s.label === label && isSiteKey(s.key)));
  if (missingUb.length) blockers.push(`${missingUb.join(", ")} ${missingUb.length === 1 ? "isn't" : "aren't"} in UnbelievaBoat's store yet. Ask an admin to add ${missingUb.length === 1 ? "it" : "them"}.`);
  if (missingUb.length < run.missing.length) blockers.push("Buying the items your league added isn't available right now.");
  // a redeemed item's use needs no UnbelievaBoat: the store's own readiness is asked only of the store's steps
  const notReady = (!mine.blocked && storeSteps.length > 0 && !mine.useReady) || (run.steps.some((s) => s.grant) && !mine.grantReady);
  if (!mine.catalogError && mine.pendingRead && notReady) blockers.push("Using items from the site isn't switched on yet.");
  if (!mine.blocked && !mine.catalogError && buys.some((s) => !(isSiteKey(s.key) ? mine.siteBuyReady : mine.buyReady))) blockers.push(mine.needsAccess ? "UnbelievaBoat hasn't given the app access to inventories yet, so nothing can be bought from here." : "Buying isn't available right now.");
  if (buys.length && mine.balance != null && mine.balance < cost) blockers.push(`You need ${fmt(cost - mine.balance)} more Tickets (this costs ${fmt(cost)}, you have ${fmt(mine.balance)}).`);
  if (buys.length && mine.balance == null) blockers.push("Couldn't read your Tickets, so a purchase can't be checked.");

  const empty = mixed ? false : run.steps.length === 0;
  // Local-only Christmas Bonus plan: shown uncapped, but buying/using still enforces the season cap server-side.
  if (christmasOn && !empty) blockers.push(`Christmas Bonus rules are local only on this page: this plan ignores season ${season}'s cap of ${cap}, but buying and using still enforce it, so it can't be run from here.`);
  // the second player's points may pass the season cap only on a redeemed item that has none
  const uncapped = mixed != null && base.items.some((it) => { const e = pointsEffect(plan.catalog, it.key); return it.leftover > 0 && e != null && !e.seasonCap && Math.min(OTA_MAX_PLAYERS, e.maxPlayers) > 1; });
  // or a higher one of its own (a capped wheel reward posted for a later season)
  const ownCaps = !mixed ? [] : base.items.flatMap((it) => { const e = pointsEffect(plan.catalog, it.key); return it.leftover > 0 && e?.capSeason != null && e.seasonCap ? [otaSeasonCap(e.capSeason, plan.catalog)] : []; });
  const unpicked = Boolean(mixed && !mixed.complete);
  return {
    ...plan, ...rest, redeemedFailed, cost, blockers, empty, unpicked,
    otaLeft: base.leftover - base.items.reduce((a, i) => a + (i.boost ? i.leftover : 0), 0),
    canRun: !empty && !unpicked && blockers.length === 0 && !stale, // not while the items and Tickets shown are out of date
    effectiveCap: christmasOn || uncapped ? 99 : Math.max(cap, ...ownCaps),
  };
}
