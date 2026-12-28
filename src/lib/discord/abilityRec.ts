// /playabilityrec: single-player Madden 27 ability stack recommendation, drawn as a chart.
// Runs the full team-wide optimizer (same engine + cycle-long meta + league audit rules as the
// site's Team Abilities tab) so limited-ability allocation, active X-Factor ranking, synergies,
// and Madden XP / League Store upgrade paths always agree with the website (EML has no store path on either).
//
// abilityRecModel() does all the work once and returns a plain view model. The Discord embed
// (playerAbilityRecEmbed, below) and the picture (abilityRecImage.tsx) both read that model, so they
// can't disagree about what is recommended.
import { createHash } from "node:crypto";
import { clip, hexColor, type Embed } from "./api";
import { devName } from "./devEmoji";
import {
  recommendTeamAbilities,
  type DefenseScheme,
  type OffenseScheme,
  type PlannerControls,
  type PlayerRecommendation,
  type SlotRecommendation,
  type TeamAbilityPlanInput,
  type TeamRecommendation,
} from "@/lib/league/abilityRecommender";
import { buildTeamAbilityPlanInput, type CycleLeagueSource } from "@/lib/league/abilityRecommenderData";
import { gapText, playerStory, type BoostTip } from "@/lib/league/abilityStory";
import { planTeamUpgrades } from "@/lib/league/upgradePaths";
import { DEFAULT_AUDIT_RULES, type AuditRules } from "@/lib/league/audit";
import { isEmlSlug } from "@/lib/league/emlIncentives";
import { fullName } from "@/lib/league/derive";
import { standInArt } from "@/lib/league/headshots";
import type { LeagueData, Player, Team } from "@/lib/league/types";

export type SchemeChoice = "balanced" | "pass" | "run" | "zone" | "man" | "blitz";

export const SCHEME_CHOICES: { name: string; value: SchemeChoice }[] = [
  { name: "Balanced (default)", value: "balanced" },
  { name: "Offense: Pass-heavy", value: "pass" },
  { name: "Offense: Run-heavy", value: "run" },
  { name: "Defense: Zone coverage", value: "zone" },
  { name: "Defense: Man coverage", value: "man" },
  { name: "Defense: Blitz / pressure", value: "blitz" },
];

const SCHEME_LABEL: Record<SchemeChoice, string> = {
  balanced: "Balanced",
  pass: "Pass-heavy",
  run: "Run-heavy",
  zone: "Zone",
  man: "Man",
  blitz: "Blitz",
};

const isOffenseScheme = (s: SchemeChoice): s is OffenseScheme => s === "pass" || s === "run";
const isDefenseScheme = (s: SchemeChoice): s is DefenseScheme => s === "zone" || s === "man" || s === "blitz";

export function parseSchemeChoice(raw: unknown): SchemeChoice {
  const v = String(raw ?? "").trim().toLowerCase();
  if (v === "pass" || v === "run" || v === "zone" || v === "man" || v === "blitz") return v;
  return "balanced";
}

/** True only for the exact scheme words the bot puts in its links. */
export const isSchemeChoice = (raw: string): raw is SchemeChoice => SCHEME_CHOICES.some((c) => c.value === raw);

function teamLabel(t: Team | undefined): string {
  return t ? `${t.city} ${t.name}` : "Free Agent";
}

/** Pick the single clearest reason to display in mobile slot subtext. */
export function pickSlotReason(r: NonNullable<SlotRecommendation["recommended"]>, status: SlotRecommendation["status"]): string {
  // Skip generic "already equipped" or bare tier lines if more informative reasons exist
  const warning = r.reasons.find((x) => /^rotate him/i.test(x));
  if (warning) return warning;
  const pair = r.reasons.find((x) => /^pairs with/i.test(x));
  if (pair) return pair;
  const priority = r.reasons.find((x) =>
    /limited|synergy|aura|linchpin|rally|lurker|counter|meta|scheme|slot cb|center|stamina|knockout/i.test(x),
  );
  if (priority) return priority;
  const nonTrivial = r.reasons.find((x) => !/^already equipped/i.test(x) && !/^(gold|silver|bronze) tier$/i.test(x));
  if (nonTrivial) return nonTrivial;
  if (status === "keep") return "Best fit";
  return r.reasons[0] || "";
}

// ---------------------------------------------------------------- view model

/** What the Action column says for each slot status. */
export const ACTION_LABEL: Record<SlotRecommendation["status"], string> = {
  keep: "Keep", swap: "Swap", upgrade: "Upgrade", fill: "Fill", fix: "Fix", empty: "None",
};

export type AbilityRecRow = {
  slotN: number;
  /** "XF" for the X-Factor slot, else "S1".."S5". */
  slotLabel: string;
  /** OVR that unlocks the slot (null for the X-Factor slot). */
  unlockOvr: number | null;
  status: SlotRecommendation["status"];
  action: string;
  /** What is equipped now; null for an empty slot. tier is "" when unknown. */
  now: { title: string; tier: string; banned: boolean } | null;
  /** What to equip; null when no legal ability is eligible. tier is Bronze, Silver, Gold, Single or X-Factor. */
  rec: { title: string; tier: string; estimated?: boolean; limited: boolean; limitLabel: string | null; borderline: boolean; reason: string } | null;
};

export type AbilityRecBoost = {
  /** The rating points needed, e.g. "+1 Stamina (to 85)". */
  need: string;
  /** What that does to the stack, e.g. "Double Or Nothing Silver". */
  result: string;
};

export type AbilityRecUpgrade = {
  /** Every recommended ability is already at its top tier (nothing else to list). */
  allTop: boolean;
  madden: { name: string; covers: string[]; helps: string[] }[];
  store: { label: string; delta: number; have: number | null; need: number; unlock: string }[];
  nextSlot: { ovrNeeded: number; unlockOvr: number; ovr: number } | null;
};

export type AbilityRecChanges = { count: number; hasRuleFix: boolean; bits: string[] };

/** A player who has no ability slots to plan (Normal or Star dev): just the short text reply. */
export type AbilityRecShort = { kind: "short"; embed: Embed };

export type AbilityRecFull = {
  kind: "full";
  player: { id: number; first: string; last: string; name: string; pos: string; ovr: number; dev: number; jersey: number };
  team: Team | undefined;
  teamLabel: string;
  /** The team's ability planner on the site (or the player's page for a free agent). */
  link: string;
  color: number;
  standalone: boolean;
  /** "Starter", "Backup", "Slot CB", "Free Agent" or "Practice Squad". */
  role: string;
  /** Active or bench X-Factor rank on his side, for X-Factor players on a team. */
  xf: { rank: number; active: boolean } | null;
  statLine: string | null;
  /** The scheme that was applied ("Man"), or null for Balanced or an ignored scheme. */
  appliedScheme: string | null;
  changes: AbilityRecChanges;
  /** Current audit violations that involve this player. */
  ruleIssues: string[];
  /** Standalone, scheme-ignored and missing-ratings notes. */
  notes: { standalone: string | null; schemeIgnored: string | null; noRatings: string | null };
  rows: AbilityRecRow[];
  lockedOvrs: number[];
  works: string[];
  watch: string[];
  boosts: AbilityRecBoost[];
  /** Pairs of recommended abilities that share effects. */
  overlaps: string[];
  /** Limited abilities he qualified for that went to a teammate, short lines. */
  teammateHeld: string[];
  upgrade: AbilityRecUpgrade | null;
  metaScope: string | undefined;
};

export type AbilityRecModel = AbilityRecShort | AbilityRecFull;

export type PlayerAbilityRecView = {
  d: LeagueData;
  p: Player;
  slug: string;
  rules?: AuditRules;
  cycleSources?: CycleLeagueSource[];
  scheme?: SchemeChoice;
  url: (path?: string) => string;
  footer: Embed["footer"];
  /** Builds the picture's link from the version string (abilityRecVersion). Without it the embed has no image. */
  imageUrl?: (version: string) => string;
  /** The model when the caller already built it from this same view (saves doing it twice). */
  model?: AbilityRecModel;
};

/**
 * A short fingerprint of everything the picture shows: the league data, the player's and teammates'
 * nicknames, the league's audit rules and the cycle-long benchmark sources. A change to any of them
 * gives a new picture link, so Discord and Vercel don't keep showing a picture they already have.
 */
export function abilityRecVersion(v: Pick<PlayerAbilityRecView, "d" | "rules" | "cycleSources">): string {
  const nicks = v.d.players.filter((x) => x.nick).map((x) => `${x.id}:${x.nick}`);
  const sources = (v.cycleSources ?? []).map((s) =>
    `${s.slug}:${s.data.pulledAt}:${(s.pastSeasons ?? []).map((y) => `${y.year}/${y.lines.length}`).join(",")}`);
  const parts = [v.d.pulledAt, JSON.stringify(v.rules ?? DEFAULT_AUDIT_RULES), nicks.join("|"), sources.join("|")];
  return createHash("sha1").update(parts.join("\n")).digest("base64url").slice(0, 12);
}

/** Build a standalone synthetic TeamAbilityPlanInput for a Free Agent or Practice Squad SS/XF player. */
function buildStandalonePlanInput(
  d: LeagueData,
  p: Player,
  slug: string,
  rules: AuditRules,
  cycleSources?: CycleLeagueSource[],
): TeamAbilityPlanInput {
  const synthTeamId = -999999;
  const synthTeam: Team = {
    id: synthTeamId,
    abbr: "FA",
    city: p.ps ? "Practice" : "Free",
    name: p.ps ? "Squad" : "Agent",
    division: "",
    conference: "",
    ovr: p.ovr,
    rec: {
      w: 0, l: 0, t: 0, pct: 0,
      divW: 0, divL: 0, divT: 0,
      confW: 0, confL: 0, confT: 0,
      homeW: 0, homeL: 0, homeT: 0,
      awayW: 0, awayL: 0, awayT: 0,
      pf: 0, pa: 0, streak: 0, seed: 0, rank: 0,
    },
    ranks: { offYds: 0, defYds: 0, offPass: 0, offRush: 0, defPass: 0, defRush: 0 },
    cap: { room: 0, spent: 0, available: 0 },
    user: "",
    primary: "#1e293b",
    secondary: "#64748b",
  };
  const synthPlayer: Player = { ...p, team: synthTeamId, ps: false, gone: false };
  const synthData: LeagueData = {
    ...d,
    teams: [...d.teams, synthTeam],
    players: [...d.players.filter((x) => x.id !== p.id), synthPlayer],
  };
  return buildTeamAbilityPlanInput(synthData, synthTeam, slug, rules, cycleSources);
}

/** True when he already has the recommended ability, but in another slot (the recommender calls that keep or upgrade). */
const isMove = (s: SlotRecommendation) =>
  (s.status === "keep" || s.status === "upgrade") && s.recommended != null && s.current.key !== s.recommended.key;

function changesOf(pr: PlayerRecommendation): AbilityRecChanges {
  const counts = { fix: 0, swap: 0, upgrade: 0, fill: 0 };
  const moves = pr.slots.filter((s) => s.status === "keep" && isMove(s)).length;
  for (const s of pr.slots) {
    if (s.status === "fix") counts.fix++;
    else if (s.status === "swap") counts.swap++;
    else if (s.status === "upgrade") counts.upgrade++;
    else if (s.status === "fill") counts.fill++;
  }
  const bits = [
    counts.fix ? `${counts.fix} rule fix${counts.fix === 1 ? "" : "es"}` : "",
    counts.swap ? `${counts.swap} swap${counts.swap === 1 ? "" : "s"}` : "",
    counts.upgrade ? `${counts.upgrade} tier up` : "",
    counts.fill ? `${counts.fill} fill${counts.fill === 1 ? "" : "s"}` : "",
    moves ? `${moves} slot move${moves === 1 ? "" : "s"}` : "",
  ].filter(Boolean);
  return { count: pr.changeCount, hasRuleFix: pr.hasRuleFix, bits };
}

function rowOf(s: SlotRecommendation): AbilityRecRow {
  const r = s.recommended;
  return {
    slotN: s.slotN,
    slotLabel: s.slotN === 0 ? "XF" : `S${s.slotN}`,
    unlockOvr: s.slotN === 0 ? null : s.slotOvr,
    status: s.status,
    action: isMove(s) ? "Move" : ACTION_LABEL[s.status],
    now: s.current.title ? { title: s.current.title, tier: s.current.tier || "", banned: Boolean(s.current.banned) } : null,
    rec: r ? {
      title: r.title,
      tier: s.slotN === 0 ? "X-Factor" : r.tier,
      ...(r.estimated && s.slotN !== 0 ? { estimated: true } : {}),
      limited: Boolean(r.limitRuleId),
      limitLabel: r.limitLabel,
      borderline: r.borderline,
      reason: clip(pickSlotReason(r, s.status), 90),
    } : null,
  };
}

/** "+1 Stamina (to 85): Double Or Nothing Silver" becomes need and result halves of a boost row. */
function boostOf(b: BoostTip): AbilityRecBoost {
  const need = b.gaps.map(gapText).join(", ");
  let rest = b.text.startsWith(need) ? b.text.slice(need.length) : b.text;
  rest = rest.replace(/^[:\s]+/, "").replace(/\.$/, "");
  return { need, result: rest ? rest[0].toUpperCase() + rest.slice(1) : "" };
}

function upgradeOf(p: Player, rec: TeamRecommendation, pr: PlayerRecommendation, eml: boolean): AbilityRecUpgrade | null {
  const up = planTeamUpgrades(rec, false).find((u) => u.playerId === p.id);
  if (up) {
    const view: AbilityRecUpgrade = {
      allTop: false,
      madden: up.maddenBuckets.slice(0, 2).map((b) => ({ name: b.name, covers: b.covers, helps: b.helpsAbilities.slice(0, 2) })),
      // EML has no store path: no rows in the model, so neither the picture nor the embed can show one.
      store: (eml ? [] : up.storeTargets.slice(0, 3)).map((st) => {
        const u = st.unlocks[0];
        return { label: st.label || st.short, delta: st.minDelta, have: st.have, need: st.minNeeded, unlock: `${u.abilityTitle} ${u.targetTier}${u.estimated ? " (estimated)" : ""}` };
      }),
      nextSlot: up.nextSlotMilestone ? { ovrNeeded: up.nextSlotMilestone.ovrNeeded, unlockOvr: up.nextSlotMilestone.unlockOvr, ovr: p.ovr } : null,
    };
    return view.madden.length || view.store.length || view.nextSlot ? view : null;
  }
  // No upgrade listed can also mean the next tier is unknown, so only say "top tier" when the tiers shown are the top ones.
  // an estimated Gold isn't a confirmed top tier
  const picks = pr.slots.filter((s) => s.recommended && s.slotN > 0);
  if (picks.length && picks.every((s) => (s.recommended!.tier === "Gold" && !s.recommended!.estimated) || s.recommended!.tier === "Single")) return { allTop: true, madden: [], store: [], nextSlot: null };
  return null;
}

/** Limited abilities he qualified for that went to a teammate, as short lines (team players only). Blocked ones are left out. */
function teammateHeldOf(p: Player, rec: TeamRecommendation): string[] {
  const out: string[] = [];
  for (const lim of rec.limited) {
    if (lim.assigned.some((a) => a.playerId === p.id)) continue;
    if (!lim.eligiblePlayers.some((e) => e.playerId === p.id)) continue;
    if (lim.assigned.length > 0) {
      out.push(`${lim.rule.label} goes to ${lim.assigned.map((a) => `${a.playerName} (${a.ovr} ${a.pos})`).join(", ")}`);
    }
  }
  return out.slice(0, 2);
}

/**
 * Everything /playabilityrec shows, computed once. Works for active rostered SS/XF players (full
 * team-wide optimization), FA/PS SS/XF players (standalone optimization), and Normal/Star players
 * (a short text reply: `kind: "short"`).
 */
export function abilityRecModel(v: PlayerAbilityRecView): AbilityRecModel {
  const { d, p, slug, cycleSources, url, footer } = v;
  const rules = v.rules ?? DEFAULT_AUDIT_RULES;
  const scheme = v.scheme ?? "balanced";
  const t = d.teams.find((x) => x.id === p.team);
  const teamUrl = t ? url(`/teams/${t.abbr.toLowerCase()}?tab=abilities`) : url(`/players/${p.id}`);
  const color = hexColor(t?.primary);
  const img = p.draft ? standInArt(p) : null;
  const thumbnail = img ? { url: img } : undefined;

  // Normal / Star players don't unlock ability slots in Madden Franchise
  if (p.dev < 2) {
    const flags = [p.ps && "Practice Squad", p.ir && "IR"].filter(Boolean).join(" · ");
    return {
      kind: "short",
      embed: {
        title: `${fullName(p)} · Ability Stack`,
        url: teamUrl,
        color,
        thumbnail,
        description: [
          `${p.pos} · ${teamLabel(t)} · **${p.ovr} OVR** · ${devName(p.dev)}${flags ? ` · ${flags}` : ""}`,
          "",
          `Only **Superstar** and **X-Factor** players unlock ability slots in Madden.`,
          t ? `-# Needs a dev trait upgrade to Superstar before assigning abilities. Tap the title for ${t.abbr}'s full team ability planner.` : `-# Needs a dev trait upgrade to Superstar before assigning abilities.`,
        ].join("\n"),
        footer,
      },
    };
  }

  const standalone = !t || Boolean(p.ps);
  const input: TeamAbilityPlanInput = standalone
    ? buildStandalonePlanInput(d, p, slug, rules, cycleSources)
    : buildTeamAbilityPlanInput(d, t, slug, rules, cycleSources);

  const offenseScheme: OffenseScheme = isOffenseScheme(scheme) ? scheme : "balanced";
  const defenseScheme: DefenseScheme = isDefenseScheme(scheme) ? scheme : "balanced";
  const controls: PlannerControls = {
    offenseScheme,
    defenseScheme,
    locks: {},
    startersOnlyLimited: true,
  };
  const rec: TeamRecommendation = recommendTeamAbilities(input, controls);

  const pr = rec.players.find((x) => x.player.id === p.id);
  if (!pr) {
    return {
      kind: "short",
      embed: {
        title: `${fullName(p)} · Ability Stack`,
        url: teamUrl,
        color,
        description: `${p.pos} · ${teamLabel(t)} · **${p.ovr} OVR** · ${devName(p.dev)}\n\nNo unlocked ability slots found for this player yet.`,
        footer,
      },
    };
  }

  const rp = pr.player;
  const schemeIgnored =
    (rp.side === "offense" && isDefenseScheme(scheme)) ||
    (rp.side === "defense" && isOffenseScheme(scheme));
  const appliedScheme = scheme !== "balanced" && !schemeIgnored ? SCHEME_LABEL[scheme] : null;

  const role = standalone ? (p.ps ? "Practice Squad" : "Free Agent") : rp.slotCb ? "Slot CB" : rp.starter ? "Starter" : "Backup";
  const xf = rp.dev === 3 && !standalone && pr.xfActiveRank != null ? { rank: pr.xfActiveRank, active: pr.xfActive } : null;

  const story = playerStory(pr, rec, controls);

  return {
    kind: "full",
    player: { id: p.id, first: p.first, last: p.last, name: fullName(p), pos: p.pos, ovr: p.ovr, dev: p.dev, jersey: p.jersey },
    team: t,
    teamLabel: teamLabel(t),
    link: teamUrl,
    color,
    standalone,
    role,
    xf,
    statLine: rp.statLine,
    appliedScheme,
    changes: changesOf(pr),
    ruleIssues: input.violations.filter((viol) => viol.playerIds.includes(p.id)).slice(0, 2).map((viol) => clip(viol.text, 160)),
    notes: {
      standalone: standalone ? `Evaluated standalone (${p.ps ? "practice squad" : "free agent"}, so no team limited-ability competition)` : null,
      schemeIgnored: schemeIgnored ? `${SCHEME_LABEL[scheme]} is a ${isDefenseScheme(scheme) ? "defense" : "offense"} scheme, so Balanced is used for ${rp.side}` : null,
      noRatings: input.hasRatings ? null : "Detailed ratings are missing from the league export, so this shows equipped and slot fallback",
    },
    rows: pr.slots.map(rowOf),
    lockedOvrs: rp.lockedOvrs,
    works: story.works,
    watch: story.watch,
    boosts: story.boosts.map(boostOf),
    overlaps: pr.overlaps.map((o) => `${o.a} + ${o.b}`),
    teammateHeld: standalone ? [] : teammateHeldOf(p, rec),
    upgrade: upgradeOf(p, rec, pr, isEmlSlug(slug)),
    metaScope: input.metaScope,
  };
}

// ---------------------------------------------------------------- embed

/**
 * The Discord embed for `/playabilityrec`: a short summary and the chart picture. The picture can't be
 * read by a screen reader, so the description says who he is, how many changes there are, and any rule
 * issue or standalone/scheme note. Normal/Star players get a short text reply with no picture.
 */
export function playerAbilityRecEmbed(v: PlayerAbilityRecView): Embed {
  const m = v.model ?? abilityRecModel(v);
  if (m.kind === "short") return m.embed;

  const xfText = m.xf ? ` · ${m.xf.active ? "Active" : "Bench"} XF #${m.xf.rank}${m.xf.active ? "/3" : ""}` : "";
  const who = `${m.player.pos} · ${m.teamLabel} · **${m.player.ovr} OVR** · ${devName(m.player.dev)}${m.role === m.teamLabel ? "" : ` · ${m.role}`}${xfText}`;

  const c = m.changes;
  const summary = c.count === 0
    ? `✅ **${c.bits.length ? "Right abilities" : "Stack optimal"}** (${["0 changes", ...c.bits].join(", ")})`
    : `${c.hasRuleFix ? "🚨" : "🔧"} **${c.count} change${c.count === 1 ? "" : "s"}** (${c.bits.join(", ")})`;
  const lines = [who, `${summary}${m.appliedScheme ? ` · Scheme: **${m.appliedScheme}**` : ""}`];

  const notes = [
    ...m.ruleIssues.map((t) => `⚠️ **Rule issue:** ${t}`),
    m.notes.standalone,
    m.notes.schemeIgnored,
    m.notes.noRatings,
  ].filter((x): x is string => Boolean(x));
  if (notes.length) lines.push(`-# ${clip(notes.join(" · "), 400)}`);

  const footBits = [
    v.footer?.text,
    m.metaScope ? `Meta: ${m.metaScope}` : "",
    m.team ? "Tap title for full team planner" : "",
  ].filter(Boolean);

  return {
    title: `${m.player.name} · Ability Stack`,
    url: m.link,
    color: m.color,
    description: lines.join("\n"),
    ...(v.imageUrl ? { image: { url: v.imageUrl(abilityRecVersion(v)) } } : {}),
    footer: { text: clip(footBits.join(" · "), 2000) },
  };
}
