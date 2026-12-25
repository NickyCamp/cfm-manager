// The archetype calculator's redeemed items (Nick, 2026-12-25): which steps a rating and dev plan takes when the member holds redeemed
// items too, and where each step can come from: a held store item, buying one, or a redeemed item. Pure: the calculator runs it in the
// browser, and the server checks every use again (store/actions.ts, redemptions/use.ts).
// Each source goes by its own rules: a store item by the store's caps and limits, a redeemed one by the redemption inventory's (checked
// with grantCheck.ts, the server's own check). Neither counts toward the other's limits.
// With no redeemed item that fits any step, sourcePlan gives null and the calculator does what it did before.
import { when } from "@/components/league/redemptions/text";
import type { HeldRow } from "@/lib/store/catalog";
import { attributesOf, byKey, isSiteKey, listedItems, forSale, pointsEffect, devEffect, itemLabel, positionAllows } from "@/lib/store/catalogDoc/lookup";
import type { Catalog, CatalogItem } from "@/lib/store/catalogDoc/types";
import { devTarget, eligiblePlayers, type PlayerInfo } from "@/lib/store/eligibility";
import type { LimitRow } from "@/lib/store/limits";
import { heldCounts, noRoom, planOtas, runSteps, shortOf, type DevPlan, type DevStep, type OtaPlan, type OtaPlanInput, type PlanItem, type RunStep, type SecondShare } from "@/lib/store/plan";
import { checkOtaUse, otaSeasonCap, type OtaKey } from "@/lib/store/rules";
import { checkGrantUse, grantKind, grantUseKeys } from "./grantCheck";
import { redemptionLimitErrors, type RedeemedUse } from "./limitUses";

/** One line of redeemed items the member can still use (held, not expired, or unlocked or returned). */
export type CalcGrant = {
  eventId: string; optionItemId: string; grantKey: string; label: string;
  /** The event's title. */
  event: string;
  useBy: string | null; superBowl?: boolean; unlocked?: boolean; returned?: boolean;
  left: number;
};
export type Redeemed = {
  ok: true;
  items: CalcGrant[];
  /** The league's redemption inventory (the built-in one when `catalogUnread`). */
  catalog: Catalog;
  catalogUnread?: boolean;
  /** The member's redeemed uses: what the redemption limits count. */
  uses: RedeemedUse[];
  starts: string[];
  now: string;
  /** A dev upgrade (store or redeemed) waits for an admin on the player: no redeemed one can go on him until it is applied. */
  devWaiting: boolean;
};
/** What the calculator is told of the member's redeemed items; `error`: they couldn't be read (the store's side goes on). */
export type CalcRedeemed = Redeemed | { ok: false; error: string };

/** One step of a plan, before it is said where it comes from. `key`/`label`/`price`: what the planner had in mind. */
export type ShapeStep =
  | { kind: "ota"; key: string; label: string; price: number; add: Record<string, number>; second?: SecondShare; more?: SecondShare[] }
  | { kind: "dev"; key: string | null; label: string; price: number; from: number; to: number };

export type Source = {
  /** "held:<key>", "buy:<key>" or "redeemed:<option item id>". */
  id: string;
  type: "held" | "buy" | "redeemed";
  /** The item it is used as. */
  key: string;
  label: string;
  /** What the picker calls it. */
  name: string;
  /** The rules this step follows with this source. */
  rules: string;
  /** Tickets (0 unless bought). */
  price: number;
  /** The points an OTA has. */
  points: number;
  grant?: { eventId: string; optionItemId: string; event: string; as?: string };
  /** Why it can't be picked now (other picks, a limit). */
  disabled?: string;
};

export type SourceStep = {
  shape: ShapeStep;
  /** A redeemed item fits: the member picks. Else the source is the store's, held first. */
  picker: boolean;
  options: Source[];
  chosen: Source | null;
  /** A redeemed dev upgrade goes first: nothing more can go on his dev trait until it is applied. */
  deferred?: boolean;
};

export type SourcePlan = {
  steps: SourceStep[];
  /** Every step that runs has its source. */
  complete: boolean;
  /** What the run does, in plan order (the sources chosen so far). */
  run: RunStep[];
  /** Items to buy that UnbelievaBoat's store doesn't have. */
  missing: string[];
  cost: number;
  /** OTA points nobody uses, on the sources chosen so far. */
  wasted: number;
  blockers: string[];
};

export type SourceContext = {
  season: number;
  /** The calculator's Christmas Bonus display: store options ignore the season cap (such a plan can't be run). */
  noSeasonCap?: boolean;
  /** The player and teammates as the store sees them (waiting uses applied). */
  player: PlayerInfo;
  teammates: PlayerInfo[];
  /** The store's side. */
  catalog: Catalog;
  held: HeldRow[];
  ubIds: Record<string, string>;
  limits: LimitRow[];
  startDay: boolean;
  redeemed: Redeemed;
};

const fmt = (n: number) => n.toLocaleString("en-US");

export function deadlineText(g: Pick<CalcGrant, "useBy" | "superBowl" | "unlocked" | "returned">): string {
  if (g.unlocked) return "unlocked by an admin";
  if (g.returned) return "refunded: no deadline";
  if (!g.useBy) return g.superBowl ? "use by the Super Bowl advance" : "no use-by date";
  return `use by ${when(g.useBy)}`;
}

const sharesOf = (s: ShapeStep): SecondShare[] => (s.kind === "ota" ? [s.second, ...(s.more ?? [])].filter((x): x is SecondShare => Boolean(x)) : []);
const playersOf = (s: ShapeStep, playerId: number) => (s.kind === "ota" ? [{ id: playerId, add: s.add }, ...sharesOf(s).map((x) => ({ id: x.id, add: x.add }))] : [{ id: playerId }]);
const pointsUsed = (s: ShapeStep) => (s.kind === "ota" ? [s.add, ...sharesOf(s).map((x) => x.add)].reduce((a, add) => a + Object.values(add).reduce((x, y) => x + y, 0), 0) : 0);

/** The players as they stand before each step (the earlier steps applied). The same whatever the sources are. */
function before(steps: ShapeStep[], ctx: Pick<SourceContext, "player" | "teammates">): Map<number, PlayerInfo>[] {
  let now = new Map([ctx.player, ...ctx.teammates].map((p) => [p.id, p] as const));
  return steps.map((s) => {
    const seen = now;
    now = new Map(now);
    if (s.kind === "dev") now.set(ctx.player.id, { ...now.get(ctx.player.id)!, dev: s.to });
    else for (const { id, add } of playersOf(s, ctx.player.id) as { id: number; add: Record<string, number> }[]) {
      const p = now.get(id);
      if (!p) continue;
      const ratings = { ...p.ratings };
      for (const [a, n] of Object.entries(add)) if (typeof ratings[a] === "number") ratings[a] += n;
      now.set(id, { ...p, ratings });
    }
    return seen;
  });
}

// ---------- the rules, in words ----------

const limitNames = (catalog: Catalog, keys: string[]) => catalog.limits.filter((l) => keys.some((k) => l.keys.includes(k))).map((l) => l.label);
const perRating = (n: number | null) => (n == null ? "any amount on one rating" : `at most +${n} on one rating`);

function storeRules(key: string, ctx: Pick<SourceContext, "catalog" | "season" | "noSeasonCap">): string {
  const ota = pointsEffect(ctx.catalog, key), limits = limitNames(ctx.catalog, [key]);
  const parts = ota ? [ota.seasonCap && !ctx.noSeasonCap ? `season ${ctx.season} cap ${otaSeasonCap(ctx.season, ctx.catalog)}` : "no season cap", perRating(ota.perAttribute)] : [];
  return `Store rules: ${[...parts, limits.length ? `counts toward the store's ${limits.join(", ")} limit` : "no store limit"].join(", ")}`;
}

function redeemedRules(g: CalcGrant, key: string, ctx: Pick<SourceContext, "season" | "redeemed">): string {
  const catalog = ctx.redeemed.catalog, ota = pointsEffect(catalog, key), limits = limitNames(catalog, [key, g.grantKey]);
  const seasoned = ctx.redeemed.starts.length > 0 && ctx.season >= 1;
  const parts = ota ? [ota.seasonCap && seasoned ? `season ${ctx.season} cap ${otaSeasonCap(ctx.season, catalog)}` : "no season cap", perRating(ota.perAttribute)] : [];
  // the redemption inventory's, the same for every event (the events' own switches are unused since migration 0027)
  return `Redemption rules: ${[...parts, "not counted toward store limits", ...(limits.length ? [`counts toward the redemption ${limits.join(", ")} limit`] : [])].join(", ")}`;
}

// ---------- what fits a step ----------

/** Can a store item of `key` do this step? Its rules only: how many are held and the limits come after. */
function storeFits(step: ShapeStep, key: string, players: Map<number, PlayerInfo>, ctx: SourceContext): boolean {
  const p = players.get(ctx.player.id)!;
  if (step.kind === "dev") {
    const e = devEffect(ctx.catalog, key);
    return Boolean(e) && eligiblePlayers(key, [p], ctx.catalog).length === 1 && devTarget(e!, p.dev) === step.to;
  }
  if (!pointsEffect(ctx.catalog, key)) return false;
  const allocations = (playersOf(step, ctx.player.id) as { id: number; add: Record<string, number> }[]).map(({ id, add }) => {
    const who = players.get(id);
    return { playerId: String(id), playerName: who?.name, position: who?.pos ?? "", ratings: who?.ratings ?? {}, add };
  });
  return checkOtaUse(key, ctx.season, allocations, ctx.noSeasonCap ? { seasonCap: false } : {}, ctx.catalog).length === 0;
}

function storeSources(step: ShapeStep, players: Map<number, PlayerInfo>, ctx: SourceContext): Source[] {
  const held = heldCounts(ctx.held), out: Source[] = [];
  const points = (key: string) => pointsEffect(ctx.catalog, key)?.points ?? 0;
  const source = (type: "held" | "buy", item: { key: string; label: string; price: number }): Source => ({
    id: `${type}:${item.key}`, type, key: item.key, label: item.label, price: type === "buy" ? item.price : 0, points: points(item.key), rules: storeRules(item.key, ctx),
    name: type === "buy" ? `Buy ${item.label} · ${fmt(item.price)} Tickets` : `${item.label} · store item you hold (${held[item.key]})`,
  });
  for (const key of Object.keys(held)) {
    const item = byKey(ctx.catalog, key);
    if (item && held[key] > 0 && storeFits(step, key, players, ctx)) out.push(source("held", item));
  }
  // one to buy: the planned item, else the cheapest on sale that does the step (one the store has first)
  const fits = listedItems(ctx.catalog).filter((i) => forSale(i) && storeFits(step, i.key, players, ctx))
    .sort((a, b) => Number(!ctx.ubIds[a.key]) - Number(!ctx.ubIds[b.key]) || a.price - b.price);
  const buy: CatalogItem | undefined = fits.find((i) => i.key === step.key) ?? fits[0];
  if (buy) out.push(source("buy", buy));
  return out;
}

/** The redeemed line's source for a step, or why it can't do it with `uses` already counted. */
function redeemedSource(step: ShapeStep, g: CalcGrant, players: Map<number, PlayerInfo>, uses: RedeemedUse[], ctx: SourceContext): Source | { error: string } {
  const r = ctx.redeemed, catalog = r.catalog, kind = grantKind(g.grantKey, catalog);
  if (step.kind === "ota" ? kind !== "ota" : kind !== "dev" && kind !== "dev_step") return { error: "" };
  const p = players.get(ctx.player.id)!;
  // the server takes no redeemed upgrade while one waits on him, so it can only be the plan's first dev step
  if (step.kind === "dev" && (step.from !== ctx.player.dev || r.devWaiting || p.grantDevWaiting)) return { error: "" };
  const check = { roster: players, pending: [], uses, starts: r.starts, now: new Date(r.now), catalog, catalogUnread: r.catalogUnread };
  let error = "";
  // its own item first, then what it can also be used as (an OTA-XL as an OL-OTA-XL)
  for (const key of step.kind === "ota" ? grantUseKeys(g.grantKey, catalog) : [g.grantKey]) {
    const as = key === g.grantKey ? undefined : key;
    const c = checkGrantUse(g.grantKey, g.label, g.left, { players: playersOf(step, ctx.player.id), ...(as ? { as } : {}) }, check);
    if (!c.ok) { error ||= c.errors[0]; continue; }
    if (step.kind === "dev") {
      const e = devEffect(catalog, c.itemKey);
      if (!e || (kind === "dev_step" ? p.dev + 1 : devTarget(e, p.dev)) !== step.to) return { error: "" };
    }
    const asText = as ? ` as ${itemLabel(catalog, as)}` : "";
    return {
      id: `redeemed:${g.optionItemId}`, type: "redeemed", key: c.itemKey, label: `${g.label}${asText}`, price: 0, points: pointsEffect(catalog, key)?.points ?? 0,
      name: `${g.label}${asText} · ${g.event} · ${deadlineText(g)}`, rules: redeemedRules(g, key, ctx),
      grant: { eventId: g.eventId, optionItemId: g.optionItemId, event: g.event, ...(as ? { as } : {}) },
    };
  }
  return { error };
}

const redeemedSources = (step: ShapeStep, players: Map<number, PlayerInfo>, ctx: SourceContext): Source[] =>
  ctx.redeemed.items.flatMap((g) => { const s = redeemedSource(step, g, players, ctx.redeemed.uses, ctx); return "error" in s ? [] : [s]; });

// ---------- the shape of the plan ----------

/** How many more of this line the redemption limits allow now. */
function allowed(g: CalcGrant, key: string, r: Redeemed): number {
  let n = g.left;
  while (n > 0 && redemptionLimitErrors(r.starts, r.now, r.uses, [{ keys: [key, g.grantKey], qty: n }], r.catalog).length) n--;
  return n;
}

/**
 * The redeemed OTAs as items the planner can use like held ones: added to the store's catalog under keys of their own, never for sale,
 * each with its own points, limit per rating and season cap. Lines that do the same are one kind. Null: none for this player.
 */
function redeemedKinds(r: Redeemed, position: string, store: Catalog): { catalog: Catalog; held: Record<string, number> } | null {
  const kinds = new Map<string, { item: CatalogItem; units: number }>();
  for (const g of r.items) {
    if (grantKind(g.grantKey, r.catalog) !== "ota") continue;
    const best = grantUseKeys(g.grantKey, r.catalog).filter((k) => !r.catalogUnread || k === g.grantKey)
      .flatMap((key) => { const e = pointsEffect(r.catalog, key); return e && positionAllows(position, e.positions) ? [{ key, e }] : []; })
      .sort((a, b) => b.e.points - a.e.points)[0];
    if (!best) continue;
    const units = allowed(g, best.key, r);
    if (!units) continue;
    const effect = { ...best.e, attributes: attributesOf(best.e, r.catalog) };
    const sig = JSON.stringify(effect), has = kinds.get(sig);
    if (has) { has.units += units; continue; }
    const n = kinds.size, src = byKey(r.catalog, best.key)!;
    kinds.set(sig, { units, item: { key: `grant~${n}`, label: src.label, group: store.groups[0]?.key ?? src.group, price: src.price, enabled: false, archived: false, order: 100_000 + n, holding: "site", builtin: false, refundable: false, effect } });
  }
  if (!kinds.size) return null;
  const list = [...kinds.values()];
  return { catalog: { ...store, items: [...store.items, ...list.map((k) => k.item)] }, held: Object.fromEntries(list.map((k) => [k.item.key, k.units])) };
}

const otaStep = (i: PlanItem): ShapeStep => ({ kind: "ota", key: i.key, label: i.label, price: i.price, add: i.add, ...(i.second ? { second: i.second } : {}), ...(i.more ? { more: i.more } : {}) });
const devStepOf = (s: DevStep): ShapeStep => ({ kind: "dev", key: s.key, label: s.label, price: s.price, from: s.from, to: s.to });
export const shapeOf = (ota: readonly PlanItem[], dev: readonly ShapeStep[]): ShapeStep[] => [...ota.map(otaStep), ...dev];

/**
 * Which OTAs the plan is made of. The store's own plan, unless redeemed items change it: they let it do what the store's caps or limits
 * don't, or they need fewer Tickets than using them one for one on the store's plan. `catalog`: what the plan's keys are read from.
 */
export function otaShape(input: OtaPlanInput & { catalog: Catalog }, ctx: SourceContext): { plan: OtaPlan; catalog: Catalog; swapped: boolean } {
  const store = planOtas(input), keep = { plan: store, catalog: input.catalog, swapped: false };
  const kinds = redeemedKinds(ctx.redeemed, input.position, input.catalog);
  if (!kinds) return keep;
  const mixed = planOtas({ ...input, catalog: kinds.catalog, held: { ...input.held, ...kinds.held } });
  if (!mixed.items.length) return keep;
  const bad = (p: OtaPlan) => p.blockers.length + p.notFromStore.length;
  if (bad(mixed) > bad(store)) return keep;
  if (bad(mixed) === bad(store)) {
    // what the store's own plan would cost with redeemed items put on its purchases, dearest first
    const shape = shapeOf(store.items, []), players = before(shape, ctx), left = new Map<string, number>(ctx.redeemed.items.map((g) => [`redeemed:${g.optionItemId}`, g.left]));
    let saved = 0;
    for (const { i, price } of store.items.map((it, i) => ({ i, price: it.fromHeld ? 0 : it.price })).sort((a, b) => b.price - a.price)) {
      if (!price) continue;
      const s = redeemedSources(shape[i], players[i], ctx).find((x) => (left.get(x.id) ?? 0) > 0);
      if (s) { left.set(s.id, left.get(s.id)! - 1); saved += price; }
    }
    if (mixed.cost >= store.cost - saved) return keep;
  }
  return { plan: mixed, catalog: kinds.catalog, swapped: true };
}

/**
 * The dev steps of the plan: the store's (planDev), unless a redeemed item fits the first one. Then there is one step per trait level up to
 * `want`, whatever the store sells or its limits say: each source is checked on its own.
 */
export function devShape(plan: DevPlan | null, want: number | null, ctx: SourceContext): { steps: ShapeStep[]; blockers: string[]; warnings: string[] } {
  const asIs = { steps: (plan?.steps ?? []).map(devStepOf), blockers: plan?.blockers ?? [], warnings: plan?.warnings ?? [] };
  const from = ctx.player.dev;
  if (want == null || want <= from) return asIs;
  const first: ShapeStep = { kind: "dev", key: null, label: "Dev upgrade", price: 0, from, to: from + 1 };
  if (!redeemedSources(first, before([first], ctx)[0], ctx).length) return asIs;
  // on a season's first day the store plans one limited step only (planDev's warning)
  const count = plan?.warnings.length && plan.steps.length ? plan.steps.length : want - from;
  const steps = Array.from({ length: count }, (_, i): ShapeStep => {
    const own = plan?.steps[i];
    return own && own.from === from + i && own.to === from + i + 1 ? devStepOf(own) : { kind: "dev", key: null, label: "Dev upgrade", price: 0, from: from + i, to: from + i + 1 };
  });
  return { steps, blockers: [], warnings: plan?.warnings ?? [] };
}

// ---------- the sources, with the member's picks ----------

type Chosen = (Source | null)[];
const storeKeyed = (s: Source | null): s is Source => s != null && s.type !== "redeemed";

/** The store limit row that `picked` (store sources, with their steps) doesn't fit under, in words. */
function overLimit(picked: { source: Source; step: ShapeStep }[], ctx: SourceContext, only?: string): string | null {
  const tally = (list: typeof picked) => list.reduce<Record<string, number>>((a, x) => ({ ...a, [x.source.key]: (a[x.source.key] ?? 0) + 1 }), {});
  const used = tally(picked), bought = tally(picked.filter((x) => x.source.type === "buy")), held = heldCounts(ctx.held);
  for (const row of ctx.limits) {
    if (only && !row.keys.includes(only)) continue;
    // on a season's first day the server decides which season a dev upgrade counts in (planDev does the same)
    if (ctx.startDay && ctx.catalog.startDayCarryback && row.scope === "season" && picked.some((x) => x.step.kind === "dev" && row.keys.includes(x.source.key))) continue;
    const short = shortOf(row, used, bought, held, ctx.catalog);
    if (short) return noRoom(row, short.left, short.needed);
  }
  return null;
}

/** Why the source can't be picked for step `i`, given what the other steps take; undefined: it can. */
function taken(i: number, s: Source, steps: ShapeStep[], players: Map<number, PlayerInfo>[], picks: Chosen, all: Chosen, ctx: SourceContext): string | undefined {
  const others = picks.filter((x, j): x is Source => j !== i && x != null);
  if (s.type === "redeemed") {
    const g = ctx.redeemed.items.find((x) => x.optionItemId === s.grant!.optionItemId)!;
    if (others.filter((x) => x.id === s.id).length >= g.left) return "Another step uses it.";
    const uses = [...ctx.redeemed.uses, ...others.filter((x) => x.type === "redeemed").map((x): RedeemedUse => {
      const own = ctx.redeemed.items.find((y) => y.optionItemId === x.grant!.optionItemId)!;
      return { discordUserId: "", itemKey: x.key, rawName: x.label, qty: 1, carried: false, usedAt: ctx.redeemed.now, ...(x.key !== own.grantKey ? { aka: own.grantKey } : {}) };
    })];
    const again = redeemedSource(steps[i], g, players[i], uses, ctx);
    return "error" in again ? again.error : undefined;
  }
  if (s.type === "held" && others.filter((x) => x.id === s.id).length >= (heldCounts(ctx.held)[s.key] ?? 0)) return "Another step uses it.";
  if (s.type === "buy" && !ctx.ubIds[s.key]) return isSiteKey(s.key) ? "Buying it isn't available right now." : "Not in UnbelievaBoat's store yet.";
  const picked = all.flatMap((x, j) => (j !== i && storeKeyed(x) ? [{ source: x, step: steps[j] }] : []));
  return overLimit([...picked, { source: s, step: steps[i] }], ctx, s.key) ?? undefined;
}

/**
 * Where each step comes from, with the member's `picks` (source id by step index). Steps a redeemed item fits are picked by the member,
 * with nothing picked for them; the others take a held store item, else buy one. Null: no redeemed item fits any step, so the calculator
 * does what it does without them.
 */
export function sourcePlan(steps: ShapeStep[], ctx: SourceContext, picks: Readonly<Record<number, string>> = {}): SourcePlan | null {
  const players = before(steps, ctx);
  const all = steps.map((s, i) => {
    const red = redeemedSources(s, players[i], ctx);
    return { picker: red.length > 0, options: [...storeSources(s, players[i], ctx), ...red] };
  });
  if (!all.some((x) => x.picker)) return null;

  const picked: Chosen = steps.map(() => null);
  steps.forEach((_, i) => {
    const want = all[i].picker ? all[i].options.find((o) => o.id === picks[i]) : undefined;
    if (want && !taken(i, want, steps, players, picked, picked, ctx)) picked[i] = want;
  });
  // a redeemed dev upgrade blocks every other one on him until an admin applies it: the later dev steps wait
  const firstDev = steps.findIndex((s) => s.kind === "dev");
  const deferred = steps.map((s, i) => s.kind === "dev" && i !== firstDev && picked[firstDev]?.type === "redeemed");

  // the steps with no choice: a held item that is still free, else one to buy
  const chosen: Chosen = [...picked];
  const heldLeft = heldCounts(ctx.held);
  for (const s of picked) if (s?.type === "held") heldLeft[s.key]--;
  steps.forEach((step, i) => {
    if (all[i].picker || deferred[i]) return;
    const held = all[i].options.filter((o) => o.type === "held" && heldLeft[o.key] > 0);
    const own = held.find((o) => o.key === step.key) ?? held[0];
    if (own) heldLeft[own.key]--;
    chosen[i] = own ?? all[i].options.find((o) => o.type === "buy") ?? null;
  });

  const blockers: string[] = [];
  const storeChosen = chosen.flatMap((x, j) => (storeKeyed(x) ? [{ source: x, step: steps[j] }] : []));
  const over = overLimit(storeChosen, ctx);
  if (over) blockers.push(over);
  steps.forEach((step, i) => { if (!all[i].picker && !deferred[i] && !chosen[i]) blockers.push(`Nothing you can buy or use does ${step.label} right now.`); });

  const out: SourceStep[] = steps.map((shape, i) => ({
    shape, picker: all[i].picker, chosen: chosen[i], ...(deferred[i] ? { deferred: true } : {}),
    options: all[i].options.map((o) => { const why = all[i].picker && picked[i]?.id !== o.id ? taken(i, o, steps, players, picked, chosen, ctx) : undefined; return why ? { ...o, disabled: why } : o; }),
  }));
  const run = runOf(steps, chosen, ctx);
  return {
    steps: out, run: run.steps, missing: run.missing, blockers,
    complete: steps.every((_, i) => deferred[i] || chosen[i] != null),
    cost: run.steps.reduce((a, s) => a + (s.buy ? s.price : 0), 0),
    wasted: steps.reduce((a, s, i) => a + (s.kind === "ota" && chosen[i] ? chosen[i]!.points - pointsUsed(s) : 0), 0),
  };
}

/** The chosen sources as the run's steps, in plan order: store ones as runSteps makes them, redeemed ones by their event's line. */
function runOf(steps: ShapeStep[], chosen: Chosen, ctx: SourceContext): { steps: RunStep[]; missing: string[] } {
  const ota: PlanItem[] = [], dev: DevStep[] = [];
  steps.forEach((s, i) => {
    const c = chosen[i];
    if (!storeKeyed(c)) return;
    const price = byKey(ctx.catalog, c.key)!.price;
    if (s.kind === "ota") ota.push({ key: c.key as OtaKey, label: c.label, price, fromHeld: c.type === "held", add: s.add, points: 0, leftover: 0, ...(s.second ? { second: s.second } : {}), ...(s.more ? { more: s.more } : {}) });
    else dev.push({ key: c.key, label: c.label, price, fromHeld: c.type === "held", from: s.from, to: s.to });
  });
  const store = runSteps(ota, dev, ctx.held, ctx.ubIds);
  const nextOta = store.steps.filter((s) => s.kind === "ota"), nextDev = store.steps.filter((s) => s.kind === "dev");
  const who = (x: SecondShare) => ({ id: x.id, name: x.name, add: x.add });
  return {
    missing: store.missing,
    steps: steps.flatMap((s, i): RunStep[] => {
      const c = chosen[i];
      if (!c) return [];
      if (c.type !== "redeemed") return [(s.kind === "ota" ? nextOta : nextDev).shift()!];
      return [{
        kind: s.kind, key: c.key, label: `${c.label} (${c.grant!.event})`, price: 0, buy: false, ubItemId: null, grant: c.grant!,
        ...(s.kind === "ota" ? { add: s.add, ...(s.second ? { second: who(s.second) } : {}), ...(s.more ? { more: s.more.map(who) } : {}) } : {}),
      }];
    }),
  };
}
