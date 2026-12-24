// Madden 27 abilities: what each one does (mechanics) and who qualifies.
//
// Data (built by scripts/abilities/build.py, sources in its docstring):
// - Requirements per ability and tier: position, ability slot, overall,
//   individual ratings and archetype ratings (Madden School).
// - Mechanics: Madden's trigger / effect / shutdown identifiers (ClutchTrait).
//   Overlaps = abilities that change the same effect; matchups = abilities on
//   opposite sides of the ball that push the same interaction each way.
// - Archetype formulas (archetypes.json): EA doesn't export archetype ratings
//   ("Speed Rusher 90+"), so they're estimated from the player's ratings with
//   formulas fit to two leagues' rosters (overall reproduced exactly for most
//   players; 93% of current ability holders clear their archetype minimum).
//   Calls within a point of a cutoff are marked borderline.
//
// Server-only (the data is ~185 KB).
import data from "./abilities-data.json";
import arch from "./archetypes.json";
import { RATING_KEYS, RATING_LABEL } from "./ratings";
import type { Player } from "./types";

export type TierName = "Bronze" | "Silver" | "Gold" | "Single";
type Req = [type: "arch" | "rating" | "ovr", key: string, min: number];
/** estimated: our own numbers from league data, not Madden School's (scripts/abilities/input/estimates.json). */
type Tier = { tier: TierName; pos: string[]; slots: number[] | null; reqs: Req[]; estimated?: boolean };
export type Ability = {
  key: string; title: string; kind: string; ms: string | null; ct?: string; side: "offense" | "defense";
  triggers?: string[]; effects?: string[]; stops?: string[]; tiers: Tier[]; overlaps: string[]; matchups: string[];
};

export const ABILITIES: Record<string, Ability> = Object.fromEntries(
  Object.entries((data as unknown as { abilities: Record<string, Omit<Ability, "key">> }).abilities).map(([k, v]) => [k, { key: k, ...v }]),
);
export const abilityKey = (title: string) => title.toLowerCase().replace(/[^a-z0-9]/g, "");
export const findAbility = (title: string): Ability | undefined => ABILITIES[abilityKey(title)];
export const clutchTraitUrl = (a: Ability) => (a.ct ? `https://abilities.clutchtrait.com/abilities/${a.ct}` : null);
export const maddenSchoolUrl = (a: Ability) => (a.ms ? `https://www.madden-school.com/abilities/${a.ms}/` : null);

const TIER_ORDER: TierName[] = ["Bronze", "Silver", "Gold"];

// ---------- archetype ratings ----------
type Formula = { w: Record<string, number>; b: number };
const ARCH = arch as unknown as { positions: Record<string, string>; groups: Record<string, Record<string, Formula>> };

export function archetypeScores(p: Player): Record<string, number> | null {
  if (!p.ratings) return null;
  const g = ARCH.positions[p.pos];
  const formulas = g ? ARCH.groups[g] : null;
  if (!formulas) return null;
  const r = (k: string) => p.ratings![RATING_KEYS.indexOf(k as never)] ?? 0;
  return Object.fromEntries(Object.entries(formulas).map(([name, f]) => [name, Object.entries(f.w).reduce((a, [k, w]) => a + w * r(k), f.b)]));
}

// ---------- slots ----------
/** Ability slots numbered the way the requirements count them: by unlock overall, X-Factor slot apart. */
export function slotInfo(p: Player) {
  const slots = p.slots || [];
  const xf = slots.find((s) => s.ovr === 0);
  const numbered = slots.filter((s) => s.ovr > 0).sort((a, b) => a.ovr - b.ovr).map((s, i) => ({ ...s, n: i + 1 }));
  return { xf, numbered };
}

// ---------- eligibility ----------
export type Shortfall = { key?: string; label: string; min: number; have: number | null; estimated?: boolean };
export type Eligibility = {
  ability: Ability;
  tier: TierName;               // best tier he qualifies for
  borderline: boolean;          // an estimated archetype rating is within a point of a cutoff
  estimated?: boolean;          // that tier's requirements are estimated from league data
  next: { tier: TierName; missing: Shortfall[]; estimated?: boolean } | null;
  has: string | null;           // tier he has it at now, if he has it
};

function checkTier(t: Tier, p: Player, scores: Record<string, number> | null, slotOk: (s: number[] | null) => boolean) {
  const missing: Shortfall[] = [];
  let borderline = false;
  for (const [type, key, min] of t.reqs) {
    if (type === "ovr") { if (p.ovr < min) missing.push({ key: "OVR", label: "Overall", min, have: p.ovr }); continue; }
    if (type === "rating") {
      const have = p.ratings?.[RATING_KEYS.indexOf(key as never)] ?? null;
      if (have == null || have < min) missing.push({ key, label: RATING_LABEL[key] || key, min, have });
      continue;
    }
    const s = scores?.[key];
    if (s == null) { missing.push({ key: `arch:${key}`, label: `${key} rating`, min, have: null, estimated: true }); continue; }
    if (Math.abs(s - min) < 1) borderline = true;
    if (Math.round(s) < min) missing.push({ key: `arch:${key}`, label: `${key} rating`, min, have: Math.round(s), estimated: true });
  }
  if (!slotOk(t.slots)) missing.push({ key: "slot", label: t.slots ? `Ability slot ${t.slots.join(" or ")}` : "X-Factor slot", min: 0, have: null });
  return { ok: missing.length === 0, missing, borderline };
}

/** Per-slot eligibility: for each ability the player qualifies for, which specific unlocked slots
 *  (0 = X-Factor slot, 1..5 = numbered Superstar slots) accept it and at what best tier. */
export type SlotEligibility = {
  ability: Ability;
  slotTiers: Record<number, { tier: TierName; borderline: boolean; estimated?: boolean }>;
  next: { tier: TierName; missing: Shortfall[]; estimated?: boolean } | null;
};

export function eligibleAbilitySlots(p: Player): SlotEligibility[] {
  if (!p.ratings || !p.slots) return [];
  const scores = archetypeScores(p);
  const { xf, numbered } = slotInfo(p);
  const openNums = numbered.filter((s) => !s.locked).map((s) => s.n);
  const tierRank = (t: string) => (t === "Single" || t === "X-Factor" ? 4 : t === "Gold" ? 3 : t === "Silver" ? 2 : t === "Bronze" ? 1 : 0);
  // If the player already holds an ability in Madden at a higher tier than Madden School's table
  // lists (or our archetype estimate was 1 pt shy), respect the player's actual equipped tier.
  const heldTier = new Map<string, TierName>();
  for (const s of p.slots || []) {
    if (!s.title || s.locked) continue;
    const k = abilityKey(s.title);
    const t = (s.tier === "X-Factor" ? "Single" : s.tier === "Gold" || s.tier === "Silver" || s.tier === "Bronze" ? s.tier : "Bronze") as TierName;
    if (tierRank(t) > tierRank(heldTier.get(k) || "")) heldTier.set(k, t);
  }
  const homeSlots = new Set(numbered.filter((s) => s.title && !s.locked).map((s) => `${s.n}:${abilityKey(s.title)}`));
  const out: SlotEligibility[] = [];
  for (const a of Object.values(ABILITIES)) {
    const tiers = a.tiers.filter((t) => t.pos.includes(p.pos));
    if (!tiers.length) continue;
    const xfactor = a.kind === "X-Factor";
    if (xfactor && (p.dev !== 3 || !xf || xf.locked)) continue;
    const slotTiers: SlotEligibility["slotTiers"] = {};
    let bestNext: SlotEligibility["next"] = null;

    if (xfactor) {
      for (const t of tiers) {
        const r = checkTier(t, p, scores, () => Boolean(xf && !xf.locked));
        if (r.ok) { slotTiers[0] = { tier: t.tier, borderline: r.borderline }; break; }
      }
      if (!slotTiers[0] && heldTier.get(a.key) === "Single") {
        slotTiers[0] = { tier: "Single", borderline: false };
      }
    } else {
      const held = heldTier.get(a.key);
      for (const sn of openNums) {
        let bestTier: TierName | null = null;
        let bestBorderline = false;
        let bestEstimated = false;
        let nextForSlot: SlotEligibility["next"] = null;
        for (const tierName of TIER_ORDER) {
          const matching = tiers.filter((t) => t.tier === tierName);
          if (!matching.length) continue;
          let passed: { borderline: boolean } | null = null;
          let bestMissing: Shortfall[] | null = null;
          for (const t of matching) {
            const r = checkTier(t, p, scores, (s) => (s || []).includes(sn));
            if (r.ok) {
              if (!passed || !r.borderline) passed = { borderline: r.borderline };
            } else if (!bestMissing || r.missing.length < bestMissing.length) {
              bestMissing = r.missing;
            }
          }
          const estimated = matching.every((t) => t.estimated);
          if (passed) {
            bestTier = tierName;
            bestEstimated = estimated;
            bestBorderline = bestBorderline || passed.borderline;
          } else {
            if (bestTier && bestMissing) nextForSlot = { tier: tierName, missing: bestMissing, ...(estimated ? { estimated } : {}) };
            break;
          }
        }
        // What he holds is EA's to say: an estimate never shows it any higher, or calls the tier he has estimated.
        if (held && bestTier && bestEstimated && tierRank(bestTier) >= tierRank(held)) {
          bestTier = held;
          bestBorderline = false;
          bestEstimated = false;
        }
        // Respect currently equipped tier if the slot itself is valid for this ability
        const slotAllowed = tiers.some((t) => (t.slots || []).includes(sn));
        if (held && slotAllowed && (!bestTier || tierRank(held) > tierRank(bestTier))) {
          bestTier = held;
          bestEstimated = false;
          bestBorderline = false;
          nextForSlot = null;
        }
        // The slot he has it in now always works, at the tier he has, even when the table lists only later slots
        // (seen in real leagues: Edge Threat, Linchpin and others equipped in slots 1 and 2).
        if (held && homeSlots.has(`${sn}:${a.key}`) && (!bestTier || tierRank(held) > tierRank(bestTier))) {
          bestTier = held;
          bestEstimated = false;
          bestBorderline = false;
          nextForSlot = null;
        }
        if (bestTier) {
          slotTiers[sn] = { tier: bestTier, borderline: bestBorderline, ...(bestEstimated ? { estimated: true } : {}) };
          if (!bestNext && nextForSlot) bestNext = nextForSlot;
        }
      }
    }

    if (!Object.keys(slotTiers).length) continue;
    const has = xfactor ? undefined : heldTier.get(a.key);
    out.push({ ability: a, slotTiers, next: has ? nextAboveHeld(p, a, has) : bestNext });
  }
  return out;
}

/** For an ability he holds: the first tier above his whose requirements he doesn't meet, as the archetype calculator
 *  shows it. He has it in a slot, so slots don't come into it. */
export function nextAboveHeld(p: Player, ability: Ability, held: string): Eligibility["next"] {
  if (!p.ratings) return null;
  const scores = archetypeScores(p);
  for (const tierName of TIER_ORDER.slice(Math.max(0, TIER_ORDER.indexOf(held as TierName)) + 1)) {
    const matching = ability.tiers.filter((t) => t.tier === tierName && t.pos.includes(p.pos));
    const checks = matching.map((t) => checkTier(t, p, scores, () => true));
    if (!checks.length || checks.some((r) => r.ok)) continue;
    const { missing } = checks.sort((a, b) => a.missing.length - b.missing.length)[0];
    return { tier: tierName, missing, ...(matching.every((t) => t.estimated) ? { estimated: true } : {}) };
  }
  return null;
}

/** Every ability the player meets the requirements for (and the ones he already has).
 *  publishedOnly: leave the estimated tiers out, for anything that says what a held ability is. */
export function eligibleAbilities(p: Player, publishedOnly = false): Eligibility[] {
  if (!p.ratings || !p.slots) return [];
  const scores = archetypeScores(p);
  const { xf, numbered } = slotInfo(p);
  const open = new Set(numbered.filter((s) => !s.locked).map((s) => s.n));
  const held = new Map((p.slots || []).filter((s) => s.title).map((s) => [abilityKey(s.title), s.tier]));
  const out: Eligibility[] = [];
  for (const a of Object.values(ABILITIES)) {
    const tiers = a.tiers.filter((t) => t.pos.includes(p.pos) && !(publishedOnly && t.estimated));
    if (!tiers.length) continue;
    const xfactor = a.kind === "X-Factor";
    if (xfactor && (p.dev !== 3 || !xf)) continue;
    const slotOk = (s: number[] | null) => (xfactor ? Boolean(xf) : (s || []).some((n) => open.has(n)));
    const ladder = xfactor ? tiers : TIER_ORDER.map((n) => tiers.find((t) => t.tier === n)).filter(Boolean) as Tier[];
    let best: TierName | null = null, borderline = false, estimated = false, next: Eligibility["next"] = null;
    for (const t of ladder) {
      const r = checkTier(t, p, scores, slotOk);
      if (r.ok) { best = t.tier; estimated = Boolean(t.estimated); borderline = borderline || r.borderline; }
      else { if (best) next = { tier: t.tier, missing: r.missing, estimated: t.estimated }; break; }
    }
    if (!best) continue;
    out.push({ ability: a, tier: best, borderline, estimated, next, has: held.get(a.key) ?? null });
  }
  const rank = (t: TierName) => (t === "Single" ? 4 : TIER_ORDER.indexOf(t) + 1);
  return out.sort((x, y) => rank(y.tier) - rank(x.tier) || x.ability.title.localeCompare(y.ability.title));
}

// ---------- mechanics in plain words ----------
const FAMILY: Record<string, string> = {
  Running: "Ball carrying", Blocking: "Blocking", BlockingDef: "Pass rush / block shedding", Catching: "Catching",
  CatchingDef: "Coverage", Passing: "Passing", Tackle: "Tackling", Preplay: "Pre-snap", Defense: "Defense",
  General: "General", AIHint: "AI behavior", Composure: "Composure", GameModifierAbilities: "Game modifier",
};
const WORD: Record<string, string> = {
  Def: "defensive", Off: "offensive", Eng: "engaged", NonEng: "non-engaged", Dbl: "double", Mp: "contested", Acc: "accuracy",
  DefWin: "(defense wins)", OffWin: "(offense wins)", Pct: "%", Qb: "QB", Ol: "OL", Dl: "DL", Yac: "YAC", Rac: "RAC",
};
function words(s: string) {
  return s.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").split(/\s+/)
    .map((w) => WORD[w] ?? w.toLowerCase()).join(" ");
}
/** e.g. "BlockingDef_PassDisengageAngle" -> { group: "Pass rush / block shedding", text: "pass disengage angle" } */
export function mechanic(id: string) {
  const [fam, ...rest] = id.split("_");
  if (!rest.length) return { group: "", text: words(fam) };
  const tail = rest.map((r) => (WORD[r] ? WORD[r] : words(r))).join(", ").replace(", (", " (");
  return { group: FAMILY[fam] || words(fam), text: tail };
}

// ---------- league-wide ----------
const cache = new WeakMap<object, Map<number, Eligibility[]>>();
/** Eligibility for every active rostered or free-agent player, computed once per loaded league. */
export function leagueEligibility(d: { players: Player[] }): Map<number, Eligibility[]> {
  let m = cache.get(d);
  if (!m) {
    m = new Map(d.players.filter((p) => !p.gone && p.ratings && p.slots?.length).map((p) => [p.id, eligibleAbilities(p)]));
    cache.set(d, m);
  }
  return m;
}

/** Positions an ability is open to, as labels. */
export function abilityPositions(a: Ability): string[] {
  const set = new Set(a.tiers.flatMap((t) => t.pos));
  const pairs: [string[], string][] = [[["LEDG", "REDG"], "EDGE"], [["LT", "RT"], "OT"], [["LG", "RG"], "OG"], [["WILL", "SAM"], "OLB"], [["FS", "SS"], "S"]];
  const out: string[] = [];
  for (const [ps, label] of pairs) if (ps.every((x) => set.has(x))) { out.push(label); ps.forEach((x) => set.delete(x)); }
  return [...out, ...set].sort();
}
