// Cross-player ability links for the Team Ability Stack Recommender (pure, client-safe).
//
// abilitySynergy.ts scores pairs inside ONE player's stack. This file scores links BETWEEN starters:
// Defensive Rally refreshing the line a Double Or Nothing rusher tires on, a QB Deadeye that needs
// a clean pocket, a Sideline Deadeye and an Out Elite working the same part of the field, and so on.
//
// What we know: only what abilities-data.json says (effects, triggers, stops) plus the mechanics notes
// in abilitySynergy.ts. EA publishes no numbers for any of these, so EVERY SIZE BELOW IS OUR OWN
// JUDGMENT. They are kept small (2 to 6 for a Gold/Gold link) and tier-scaled like the pair table, so a
// link decides between close options and never rescues a clearly worse ability (the recommender also
// refuses a link-driven change that lowers a tier or costs a player more than LINEUP_MAX_OWN_LOSS of his
// own score). Three limits keep totals modest: a giver that helps several players counts the best one in
// full and the rest at half (EXTRA_RECEIVER_FACTOR), a rule may cap what one receiving ability gets from it
// (receiverCap), and one ability can collect at most LINEUP_CAP from all its links, as giver or receiver, so
// five linemen cannot make one Deadeye worth +50.
//
// Only starters give or receive. A link always joins two DIFFERENT players (pairs on one player live in
// abilitySynergy.ts). Each rule's `evidence` lists the effect / trigger / stop ids in abilities-data.json
// that back it; tests check they are really there.

export type LinkKind =
  /** A giver ability helps receiver abilities on other players. */
  | "support"
  /** Abilities cover different areas; a new area beats a repeat (repeats of an area earn nothing). */
  | "spread"
  /** Selfless puts every teammate in the Zone, so it helps each other active X-Factor. */
  | "selfless";

export type LineupRule = {
  id: string;
  kind: LinkKind;
  /** Base bonus for a Gold/Gold link: our judgment, not an EA number. */
  bonus: number;
  /**
   * Pocket Deadeye covers every in-pocket throw (trigger InThePocket, no area or same-side condition, and it stops
   * on the same things the area Deadeyes do), so it is a giver in this rule too, at full value, and the Deadeyes
   * listed here get half credit for receivers a Pocket Deadeye on the same QB already helps.
   */
  umbrellaCovers?: readonly string[];
  /**
   * Rules with the same `exclusiveGroup` never stack for one giver ability and one receiver ability: only the
   * strongest counts (a Pocket Deadeye does not earn sideline AND long range AND lofting for the same Deep Out Elite).
   */
  exclusiveGroup?: string;
  /** The most this rule's links can give ONE receiving ability (on top of the overall LINEUP_CAP). */
  receiverCap?: number;
  /** Short plain reason, shown after "Helps <teammate>'s <ability> (...)". */
  why: string;
  /** Effect / trigger / stop ids from abilities-data.json that support the link. */
  evidence: string[];
  // support
  giverKeys?: readonly string[];
  giverPos?: readonly string[];
  receiverKeys?: readonly string[];
  receiverPos?: readonly string[];
  // spread: ability key -> area, areas in the order links chain through them, positions allowed
  areas?: Readonly<Record<string, string>>;
  areaOrder?: readonly string[];
  areaPos?: readonly string[];
  // selfless
  giverKey?: string;
};

/** The most one ability can collect from all its links (as giver or receiver). */
export const LINEUP_CAP = 8;

// ---------------- position sets ----------------

export const OL_POS = ["LT", "LG", "C", "RG", "RT"] as const;
export const DL_POS = ["LEDG", "REDG", "LE", "RE", "DT"] as const;
export const LB_POS = ["SAM", "MIKE", "WILL", "LOLB", "MLB", "ROLB"] as const;
export const DB_POS = ["CB", "FS", "SS"] as const;
const COVERAGE_POS = [...LB_POS, ...DB_POS];
const FRONT_POS = [...DL_POS, ...LB_POS, "FS", "SS"];

/** Same list pair synergies use: the Deadeyes that Pressure switches off (Roaming/Dashing are left out). */
const DEADEYES = [
  "pocketdeadeye", "insidedeadeye", "sidelinedeadeye", "highpointdeadeye",
  "loftingdeadeye", "longrangedeadeye", "redzonedeadeye", "nolookdeadeye",
] as const;

// ---------------- the table ----------------

export const LINEUP_RULES: readonly LineupRule[] = [
  // ===== Defense =====
  // Defensive Rally restores fatigue and composure for the WHOLE defensive line. Double Or Nothing makes
  // every rush move cost extra stamina and El Toro only works from a full stamina bar, so both spend
  // what Rally gives back.
  {
    id: "rally-don", kind: "support", bonus: 6,
    giverKeys: ["defensiverally"], giverPos: DL_POS,
    receiverKeys: ["doubleornothing"], receiverPos: DL_POS,
    why: "restores the line's stamina",
    evidence: ["Defense_DLineRestoreFatigue", "BlockingDef_DefMoveStaminaScaler"],
  },
  {
    id: "rally-eltoro", kind: "support", bonus: 4,
    giverKeys: ["defensiverally"], giverPos: DL_POS,
    receiverKeys: ["eltoro"], receiverPos: DL_POS,
    why: "restores the line's stamina",
    evidence: ["Defense_DLineRestoreFatigue", "BlockingDef_BullRushMaxPointsSuperWinStaminaScaler"],
  },
  // Interior Threat and Edge Threat share the effect (quick non-engaged wins) but key off the rusher's
  // snap position, so one inside and one outside covers both.
  {
    id: "front-snap", kind: "spread", bonus: 3,
    areas: { interiorthreat: "inside", edgethreat: "outside", edgethreatelite: "outside" },
    areaOrder: ["inside", "outside"], areaPos: DL_POS,
    why: "quick wins both inside and outside",
    evidence: ["BlockingDef_ChanceNonEngDefMoveOutcome_DefWin", "SnapPosition"],
  },
  // Inside Stuff only fires on inside runs, No Outsiders only on outside runs (disjoint triggers).
  {
    id: "run-direction", kind: "spread", bonus: 3,
    areas: { insidestuff: "inside", nooutsiders: "outside" },
    areaOrder: ["inside", "outside"], areaPos: FRONT_POS,
    why: "covers both run directions",
    evidence: ["IsInsideRun", "IsOutsideRun"],
  },
  // Coverage knockouts by throw depth (zone and man versions of a depth count as the same area):
  // flat = outside the hashmarks near the line, short = under 11 yards, medium = 9-21, deep = 19+.
  {
    id: "coverage-depth", kind: "spread", bonus: 3,
    areas: {
      flatzoneko: "flat",
      shortrouteko: "short",
      midzoneko: "medium", mediumrouteko: "medium",
      deepzoneko: "deep", deepinzoneko: "deep", deepoutzoneko: "deep", deeprouteko: "deep",
    },
    areaOrder: ["flat", "short", "medium", "deep"], areaPos: COVERAGE_POS,
    why: "covers a different part of the field",
    evidence: ["IsThrowTargetOutsideHashmarks", "IsPass11+YardsPastLOS", "IsPassBetween9And21YardsFromLOS", "IsPass19+YardsFromLOS"],
  },
  // Selfless (X-Factor) forces ALL teammates into the Zone, so every other active X-Factor switches on.
  {
    id: "selfless-zone", kind: "selfless", bonus: 4,
    giverKey: "selfless",
    why: "puts every teammate in the Zone",
    evidence: ["General_ForceAllTeammatesInTheZone"],
  },

  // ===== Offense =====
  // Deadeyes switch off when the QB is under pressure (stops: IsQBUnderPressure), so a line that holds the
  // pocket keeps them on.
  {
    id: "pass-pro-deadeye", kind: "support", bonus: 2, receiverCap: 4,
    giverKeys: ["allday", "passprotector", "secureprotector", "edgeprotector"], giverPos: OL_POS,
    receiverKeys: DEADEYES, receiverPos: ["QB"],
    why: "keeps the pocket clean so his Deadeye stays on",
    evidence: ["IsQBUnderPressure", "Blocking_ChanceBlockDefMoveOutcome_DefSuperWin"],
  },
  // Which Deadeyes get area links (compared on triggers and stops in abilities-data.json):
  // - Pocket (InThePocket, stops on pressure, high/low mechanics and OnTheRun) covers every in-pocket throw, so it
  //   links to every receiver any area Deadeye does, at the same value.
  // - Inside, Sideline, Long Range, Lofting and Red Zone stop on the same things plus more, so Pocket covers them.
  // - No-Look is covered by Pocket for in-pocket throws; High Point needs a high-mechanic throw, which Pocket stops on.
  // - Dashing needs OnTheRun and Roaming stops on InThePocket and OnTheRun: they work where Pocket cannot and have no
  //   area, so they get no area links.
  // A Deadeye gifts catches in one part of the field; a route elite wins the matchup in the same part.
  {
    id: "deadeye-inside", kind: "support", bonus: 4,
    exclusiveGroup: "deadeye",
    umbrellaCovers: ["insidedeadeye"],
    giverKeys: ["pocketdeadeye", "insidedeadeye"], giverPos: ["QB"],
    receiverKeys: ["deepinelite", "midinelite", "shortinelite"], receiverPos: ["WR", "TE", "HB"],
    why: "both work between the numbers",
    evidence: ["IsThrowTargetInsideNumbers", "InThePocket"],
  },
  {
    id: "deadeye-sideline", kind: "support", bonus: 4,
    exclusiveGroup: "deadeye",
    umbrellaCovers: ["sidelinedeadeye"],
    giverKeys: ["pocketdeadeye", "sidelinedeadeye"], giverPos: ["QB"],
    receiverKeys: ["deepoutelite", "midoutelite", "shortoutelite"], receiverPos: ["WR", "TE", "HB"],
    why: "both work outside the numbers",
    evidence: ["IsThrowTargetInsideNumbers", "IsBetweenTheNumbers"],
  },
  {
    id: "deadeye-longrange", kind: "support", bonus: 4,
    exclusiveGroup: "deadeye",
    umbrellaCovers: ["longrangedeadeye"],
    giverKeys: ["pocketdeadeye", "longrangedeadeye"], giverPos: ["QB"],
    receiverKeys: ["deepelite", "deepinelite", "deepoutelite"], receiverPos: ["WR", "TE"],
    why: "both work on deep balls",
    evidence: ["IsPass40+Yards", "IsPass19+YardsFromLOS"],
  },
  {
    id: "deadeye-lofting", kind: "support", bonus: 3,
    exclusiveGroup: "deadeye",
    umbrellaCovers: ["loftingdeadeye"],
    giverKeys: ["pocketdeadeye", "loftingdeadeye"], giverPos: ["QB"],
    receiverKeys: ["deepelite", "deepinelite", "deepoutelite"], receiverPos: ["WR", "TE"],
    why: "both work on lofted deep balls",
    evidence: ["IsPassWithLobSpeed", "IsPass19+YardsFromLOS"],
  },
  {
    id: "deadeye-redzone", kind: "support", bonus: 5,
    exclusiveGroup: "deadeye",
    umbrellaCovers: ["redzonedeadeye"],
    giverKeys: ["pocketdeadeye", "redzonedeadeye"], giverPos: ["QB"],
    receiverKeys: ["redzonethreat"], receiverPos: ["WR", "TE"],
    why: "both work in the red zone",
    evidence: ["IsInRedzone2", "IsInRedZone"],
  },
  {
    id: "deadeye-near", kind: "support", bonus: 2,
    exclusiveGroup: "deadeye",
    // High Point needs a high-mechanic throw, which Pocket Deadeye stops on, so only No-Look is covered by Pocket
    umbrellaCovers: ["nolookdeadeye"],
    giverKeys: ["pocketdeadeye", "highpointdeadeye", "nolookdeadeye"], giverPos: ["QB"],
    receiverKeys: ["shortelite", "shortinelite", "shortoutelite", "midelite", "midinelite", "midoutelite"],
    receiverPos: ["WR", "TE", "HB"],
    why: "both work on throws inside 20 yards",
    evidence: ["IsPassTargetWithin20YardsOfQB", "IsPassBetween9And21YardsFromLOS"],
  },
  // Screen Protector upgrades the screen blockers' impact blocks (trigger IsScreenPass); the runner after the
  // catch gets the room. Grab N Go's trigger is IsRACCatch.
  {
    id: "screen-rac", kind: "support", bonus: 4,
    giverKeys: ["screenprotector"], giverPos: [...OL_POS, "TE", "FB"],
    receiverKeys: ["grabngo"], receiverPos: ["HB", "WR", "TE"],
    why: "screen blocks open the field after the catch",
    evidence: ["IsScreenPass", "IsRACCatch"],
  },
  // Left out on purpose: run-blocking linemen / WR-TE blockers -> HB moves (no HB ability reads blocking, so
  // nothing in the data supports a size), and Fearmonger / Under Pressure -> DB / LB knockouts (pressure
  // reach has no effect or trigger tied to coverage outcomes).
];

/** Every ability key any rule mentions (for cheap relevance checks). */
export const LINEUP_KEYS: ReadonlySet<string> = new Set(
  LINEUP_RULES.flatMap((r) => [
    ...(r.giverKeys ?? []), ...(r.receiverKeys ?? []), ...Object.keys(r.areas ?? {}), ...(r.giverKey ? [r.giverKey] : []),
  ]),
);

// ---------------- picks and evaluation ----------------

/** One ability placed on one player. */
export type LineupPick = {
  playerId: number;
  pos: string;
  side: string;
  starter: boolean;
  key: string;
  tier: string | undefined;
  ovr: number;
  /** Set on the X-Factor (slot 0) pick of a Dev 3 player: the value the active X-Factor ranking sorts on. */
  xfValue?: number;
};

export type PairLink = {
  rule: LineupRule;
  giver: LineupPick;
  receiver: LineupPick;
  /** Before the per-ability cap. */
  raw: number;
  /** After the cap (what the team total counts). */
  value: number;
};

const TIER_SCALE: Record<string, number> = { Bronze: 0.6, Silver: 0.85, Gold: 1, Single: 1 };
const tierScale = (t: string | undefined) => (t ? TIER_SCALE[t] ?? 1 : 1);
const TIER_RANK: Record<string, number> = { Bronze: 1, Silver: 2, Gold: 3, Single: 4 };

/** The top 3 X-Factors per side, ranked like the recommender's Active X-Factor list. */
export const ACTIVE_XF_PER_SIDE = 3;

/**
 * The order of the Active X-Factor ranking, best first. The recommender's board (rankXf) and the lineup links
 * (Selfless) both sort with this, so they always credit the same players.
 */
export const compareXf = (a: { xfValue: number; ovr: number; playerId: number }, b: { xfValue: number; ovr: number; playerId: number }) =>
  b.xfValue - a.xfValue || b.ovr - a.ovr || a.playerId - b.playerId;

/** A Dev 3 player on the board with no slot-0 ability still ranks (by his rating alone): his pick has this key. */
export const NO_XF_ABILITY = "";

export function activeXfPlayers(picks: readonly LineupPick[]): Set<number> {
  const bySide = new Map<string, LineupPick[]>();
  for (const p of picks) {
    if (p.xfValue === undefined || (p.side !== "offense" && p.side !== "defense")) continue;
    const list = bySide.get(p.side);
    if (list) list.push(p);
    else bySide.set(p.side, [p]);
  }
  const out = new Set<number>();
  for (const list of bySide.values()) {
    list.sort((a, b) => compareXf({ ...a, xfValue: a.xfValue! }, { ...b, xfValue: b.xfValue! }));
    for (const p of list.slice(0, ACTIVE_XF_PER_SIDE)) out.add(p.playerId);
  }
  return out;
}

const inSet = (list: readonly string[] | undefined, pos: string) => !list || list.includes(pos);

type RawLink = { rule: LineupRule; giver: LineupPick; receiver: LineupPick; raw: number };

function rawLinks(picks: readonly LineupPick[]): RawLink[] {
  const out: RawLink[] = [];
  const byKey = new Map<string, LineupPick[]>();
  for (const p of picks) {
    if (!p.starter) continue;
    const list = byKey.get(p.key);
    if (list) list.push(p);
    else byKey.set(p.key, [p]);
  }
  const hasSelfless = byKey.has("selfless");
  const active = hasSelfless ? activeXfPlayers(picks) : null;

  for (const rule of LINEUP_RULES) {
    if (rule.kind === "support") {
      for (const gk of rule.giverKeys!) {
        const gs = byKey.get(gk);
        if (!gs) continue;
        for (const g of gs) {
          if (!inSet(rule.giverPos, g.pos)) continue;
          for (const rk of rule.receiverKeys!) {
            const rs = byKey.get(rk);
            if (!rs) continue;
            for (const r of rs) {
              if (r.playerId === g.playerId || !inSet(rule.receiverPos, r.pos)) continue;
              out.push({ rule, giver: g, receiver: r, raw: rule.bonus * Math.min(tierScale(g.tier), tierScale(r.tier)) });
            }
          }
        }
      }
    } else if (rule.kind === "spread") {
      // One designated holder per area (best tier, then lowest id). Each area after the first links to the
      // nearest earlier area held by a different player, so a repeat of an area adds nothing.
      const designated = new Map<string, LineupPick>();
      for (const [key, area] of Object.entries(rule.areas!)) {
        for (const p of byKey.get(key) ?? []) {
          if (!inSet(rule.areaPos, p.pos)) continue;
          const cur = designated.get(area);
          const better = !cur
            || (TIER_RANK[p.tier ?? ""] ?? 0) > (TIER_RANK[cur.tier ?? ""] ?? 0)
            || ((TIER_RANK[p.tier ?? ""] ?? 0) === (TIER_RANK[cur.tier ?? ""] ?? 0) && p.playerId < cur.playerId);
          if (better) designated.set(area, p);
        }
      }
      const order = rule.areaOrder!;
      for (let i = 1; i < order.length; i++) {
        const r = designated.get(order[i]);
        if (!r) continue;
        for (let j = i - 1; j >= 0; j--) {
          const g = designated.get(order[j]);
          if (!g || g.playerId === r.playerId) continue;
          out.push({ rule, giver: g, receiver: r, raw: rule.bonus * Math.min(tierScale(g.tier), tierScale(r.tier)) });
          break;
        }
      }
    } else if (active) {
      const gs = byKey.get(rule.giverKey!);
      if (!gs) continue;
      for (const g of gs) {
        if (!active.has(g.playerId) || g.xfValue === undefined) continue;
        for (const r of picks) {
          if (!r.starter || r.xfValue === undefined || r.key === NO_XF_ABILITY || r.playerId === g.playerId || r.side !== g.side) continue;
          if (!active.has(r.playerId)) continue;
          out.push({ rule, giver: g, receiver: r, raw: rule.bonus });
        }
      }
    }
  }
  return out;
}

/**
 * Area Deadeyes next to a Pocket Deadeye on the same QB: for a receiver the Pocket Deadeye already helps through the
 * same rule, the area Deadeye counts half. So links alone can never make a QB swap Pocket for an area Deadeye.
 */
function discountUmbrella(raws: RawLink[]): RawLink[] {
  // Pocket's own link to that receiver counts whichever rule it kept, so the area Deadeye's half credit holds even
  // when the two keep different rules (Pocket on sideline, Long Range Deadeye on long range, same Deep Out Elite).
  const covered = new Set<string>();
  for (const l of raws) if (l.rule.umbrellaCovers && l.giver.key === "pocketdeadeye") covered.add(`${l.giver.playerId}|${l.receiver.playerId}|${l.receiver.key}`);
  if (!covered.size) return raws;
  return raws.map((l) => {
    if (!l.rule.umbrellaCovers?.includes(l.giver.key)) return l;
    return covered.has(`${l.giver.playerId}|${l.receiver.playerId}|${l.receiver.key}`) ? { ...l, raw: l.raw * 0.5 } : l;
  });
}

/** One giver ability and one receiver ability count once per exclusive group: keep the strongest rule (table order breaks ties). */
function dedupeExclusive(raws: RawLink[]): RawLink[] {
  let any = false;
  const best = new Map<string, RawLink>();
  for (const l of raws) {
    if (!l.rule.exclusiveGroup) continue;
    any = true;
    const id = `${l.rule.exclusiveGroup}|${l.giver.playerId}|${l.giver.key}|${l.receiver.playerId}|${l.receiver.key}`;
    const cur = best.get(id);
    if (!cur || l.raw > cur.raw) best.set(id, l);
  }
  if (!any) return raws;
  return raws.filter((l) => !l.rule.exclusiveGroup
    || best.get(`${l.rule.exclusiveGroup}|${l.giver.playerId}|${l.giver.key}|${l.receiver.playerId}|${l.receiver.key}`) === l);
}

/** Each further player a giver helps through the same rule counts this much of a link (the first counts in full). */
export const EXTRA_RECEIVER_FACTOR = 0.5;

/**
 * A giver that helps several players through one rule gets full value for the best of them and half for each
 * other player (a Sideline Deadeye gains less from the third Out Elite than from the first). Abilities on the
 * same receiving player are not reduced.
 */
function dimExtraReceivers(raws: RawLink[]): RawLink[] {
  const best = new Map<string, Map<number, number>>();
  for (const l of raws) {
    if (l.rule.kind !== "support") continue;
    const id = `${l.rule.id}|${l.giver.playerId}|${l.giver.key}`;
    let m = best.get(id);
    if (!m) { m = new Map(); best.set(id, m); }
    m.set(l.receiver.playerId, Math.max(m.get(l.receiver.playerId) ?? 0, l.raw));
  }
  const factor = new Map<string, number>();
  for (const [id, m] of best) {
    [...m].sort((a, b) => b[1] - a[1] || a[0] - b[0]).forEach(([pid], i) => factor.set(`${id}|${pid}`, i === 0 ? 1 : EXTRA_RECEIVER_FACTOR));
  }
  return raws.map((l) => {
    if (l.rule.kind !== "support") return l;
    const f = factor.get(`${l.rule.id}|${l.giver.playerId}|${l.giver.key}|${l.receiver.playerId}`) ?? 1;
    return f === 1 ? l : { ...l, raw: l.raw * f };
  });
}

/** Every active link and the team's lineup total. Deterministic for a given pick order. */
export function evaluateLineup(picks: readonly LineupPick[]): { total: number; links: PairLink[] } {
  const raws = dimExtraReceivers(discountUmbrella(dedupeExclusive(rawLinks(picks))));
  if (!raws.length) return { total: 0, links: [] };
  // a rule may cap what one receiving ability gets from it (every Deadeye wants a clean pocket, once)
  const byRuleReceiver = new Map<string, number>();
  for (const l of raws) {
    if (l.rule.receiverCap === undefined) continue;
    const id = `${l.rule.id}|${l.receiver.playerId}|${l.receiver.key}`;
    byRuleReceiver.set(id, (byRuleReceiver.get(id) ?? 0) + l.raw);
  }
  for (const l of raws) {
    if (l.rule.receiverCap === undefined) continue;
    const sum = byRuleReceiver.get(`${l.rule.id}|${l.receiver.playerId}|${l.receiver.key}`)!;
    if (sum > l.rule.receiverCap) l.raw = l.raw * (l.rule.receiverCap / sum);
  }
  const sums = new Map<LineupPick, number>();
  for (const l of raws) {
    sums.set(l.giver, (sums.get(l.giver) ?? 0) + l.raw);
    sums.set(l.receiver, (sums.get(l.receiver) ?? 0) + l.raw);
  }
  let total = 0;
  const links: PairLink[] = [];
  for (const l of raws) {
    const scale = Math.min(1, LINEUP_CAP / sums.get(l.giver)!, LINEUP_CAP / sums.get(l.receiver)!);
    const value = l.raw * scale;
    if (value <= 0) continue;
    total += value;
    links.push({ ...l, value });
  }
  return { total, links };
}

// ---------------- per-player bonus for the solver ----------------

/** Bonus the solver adds to an option: what putting `key` (at `tier`, in `slotN`) on this player is worth to the lineup. */
export type LineupBonus = (key: string, tier: string | undefined, slotN: number) => number;

export type BonusSubject = {
  id: number;
  pos: string;
  side: string;
  starter: boolean;
  ovr: number;
};

/**
 * The marginal lineup value of each ability for one player, given every OTHER player's picks.
 * `xfValueOf(key)` gives the active-X-Factor ranking value for a slot-0 pick of a Dev 3 player (omit for others).
 * Returns undefined when the player cannot take part (not a starter), so the solver runs unchanged.
 */
export function makeLineupBonus(
  me: BonusSubject,
  others: readonly LineupPick[],
  xfValueOf?: (key: string) => number | undefined,
): LineupBonus | undefined {
  if (!me.starter) return undefined;
  let selfless = false;
  const rel: LineupPick[] = [];
  for (const p of others) {
    if (p.playerId === me.id) continue;
    if (p.key === "selfless") selfless = true;
    if ((p.starter && LINEUP_KEYS.has(p.key)) || p.xfValue !== undefined) rel.push(p);
  }
  const v0 = evaluateLineup(rel).total;
  const cache = new Map<string, number>();
  return (key, tier, slotN) => {
    const relevant = LINEUP_KEYS.has(key) || (selfless && slotN === 0 && xfValueOf !== undefined);
    if (!relevant) return 0;
    // the slot only matters for slot 0 (the X-Factor slot), so slots 1 to 5 share one answer
    const ck = `${key}|${tier ?? ""}|${slotN === 0 && xfValueOf ? 0 : 1}`;
    const hit = cache.get(ck);
    if (hit !== undefined) return hit;
    const xf = slotN === 0 ? xfValueOf?.(key) : undefined;
    const pick: LineupPick = { playerId: me.id, pos: me.pos, side: me.side, starter: true, key, tier, ovr: me.ovr, xfValue: xf };
    const v = Math.round((evaluateLineup([...rel, pick]).total - v0) * 100) / 100;
    cache.set(ck, v);
    return v;
  };
}

// ---------------- grouped links (what the team recommendation exposes) ----------------

export type LineupLink = {
  rule: string;
  giver: { playerId: number; key: string; title: string };
  receiverKey: string;
  receiverTitle: string;
  /** Every player who receives this ability's help (one link per giver, rule and receiving ability). */
  receivers: number[];
  value: number;
  why: string;
};

/** Why a link helps, in words. Pocket Deadeye works on every throw from the pocket, so it does not share its area rule's reason. */
export const linkWhy = (rule: LineupRule, giverKey: string): string =>
  giverKey === "pocketdeadeye" && rule.umbrellaCovers ? "covers every throw from the pocket" : rule.why;

/** Group pair links by (giver pick, rule, receiving ability); the largest links come first. */
export function groupLinks(links: readonly PairLink[], titleOf: (key: string) => string): LineupLink[] {
  const groups = new Map<string, LineupLink>();
  for (const l of links) {
    const id = `${l.rule.id}|${l.giver.playerId}|${l.giver.key}|${l.receiver.key}`;
    const g = groups.get(id);
    if (g) {
      g.receivers.push(l.receiver.playerId);
      g.value += l.value;
    } else {
      groups.set(id, {
        rule: l.rule.id,
        giver: { playerId: l.giver.playerId, key: l.giver.key, title: titleOf(l.giver.key) },
        receiverKey: l.receiver.key,
        receiverTitle: titleOf(l.receiver.key),
        receivers: [l.receiver.playerId],
        value: l.value,
        why: linkWhy(l.rule, l.giver.key),
      });
    }
  }
  const out = [...groups.values()];
  for (const g of out) g.value = Math.round(g.value * 10) / 10;
  out.sort((a, b) => b.value - a.value || a.rule.localeCompare(b.rule) || a.giver.playerId - b.giver.playerId);
  return out;
}
