// /playabilityrec: single-player Madden 27 ability stack recommendation formatted for mobile Discord.
// Runs the full team-wide optimizer (same engine + cycle-long meta + league audit rules as the
// site's Team Abilities tab) so limited-ability allocation, active X-Factor ranking, synergies,
// counters, and Madden XP / League Store upgrade paths always agree with the website.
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
  type TierName,
} from "@/lib/league/abilityRecommender";
import { buildTeamAbilityPlanInput, type CycleLeagueSource } from "@/lib/league/abilityRecommenderData";
import { playerStory, type PlayerStory } from "@/lib/league/abilityStory";
import { planTeamUpgrades } from "@/lib/league/upgradePaths";
import { DEFAULT_AUDIT_RULES, type AuditRules } from "@/lib/league/audit";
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

const STATUS_ICON: Record<SlotRecommendation["status"], string> = {
  keep: "✅",
  upgrade: "⬆️",
  swap: "🔄",
  fill: "➕",
  fix: "🚨",
  empty: "⬜",
};

const TIER_BADGE: Record<TierName, string> = {
  Gold: "🥇 Gold",
  Silver: "🥈 Silver",
  Bronze: "🥉 Bronze",
  Single: "✦ Single",
};

const isOffenseScheme = (s: SchemeChoice): s is OffenseScheme => s === "pass" || s === "run";
const isDefenseScheme = (s: SchemeChoice): s is DefenseScheme => s === "zone" || s === "man" || s === "blitz";

export function parseSchemeChoice(raw: unknown): SchemeChoice {
  const v = String(raw ?? "").trim().toLowerCase();
  if (v === "pass" || v === "run" || v === "zone" || v === "man" || v === "blitz") return v;
  return "balanced";
}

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

/** Joins lines up to Discord's 1,024-char field limit without cutting mid-line. */
export function fitField(lines: string[], budget = 1015): string {
  const out: string[] = [];
  let used = 0;
  for (const [k, line] of lines.entries()) {
    const clean = clip(line, 260);
    if (used + clean.length + 1 > budget) {
      const rem = lines.length - k;
      if (rem > 0 && used + 28 <= 1024) out.push(`-# …+${rem} more on site`);
      break;
    }
    out.push(clean);
    used += clean.length + 1;
  }
  return out.join("\n");
}

/** The story as short lines: what works together, what to watch, small boosts. Empty groups are left out. */
export function storyLines(story: PlayerStory): string[] {
  const lines: string[] = [];
  if (story.works.length) lines.push("**Works together**", ...story.works.map((t) => `✅ ${t}`));
  if (story.watch.length) lines.push("**Watch out**", ...story.watch.map((t) => `⚠️ ${t}`));
  if (story.boosts.length) lines.push("**Small boosts**", ...story.boosts.map((b) => `⬆️ ${b.text}`));
  return lines;
}

/** Characters Discord counts toward the 6,000-character embed limit. */
export function embedChars(e: Embed): number {
  return (e.title?.length ?? 0) + (e.description?.length ?? 0) + (e.footer?.text.length ?? 0) + (e.author?.name.length ?? 0)
    + (e.fields ?? []).reduce((n, f) => n + f.name.length + f.value.length, 0);
}

/** Leave room under Discord's 6,000-character embed limit. */
const EMBED_CHAR_BUDGET = 5800;

function formatSlotBlock(s: SlotRecommendation): string[] {
  const slotTag = s.slotN === 0 ? "XF" : `S${s.slotN} (${s.slotOvr})`;
  const icon = STATUS_ICON[s.status];
  const r = s.recommended;
  if (!r) {
    return [
      `${icon} **${slotTag}:** *No eligible legal ability*`,
      ...(s.current.title ? [`-# Currently: ${s.current.title}${s.current.banned ? " (banned)" : ""}`] : []),
    ];
  }

  const tierText = s.slotN === 0 ? "X-Factor" : TIER_BADGE[r.tier];
  const limTag = r.limitRuleId ? " · 🔒" : "";
  const head = `${icon} **${slotTag}:** **${r.title}** · ${tierText}${limTag}`;

  const subParts: string[] = [];
  if (s.status === "fix") {
    subParts.push(`Fix banned: ${s.current.title || "rule break"}`);
  } else if (s.status === "swap" && s.current.title) {
    const curTier = s.current.tier && s.current.tier !== "X-Factor" ? ` (${s.current.tier})` : "";
    subParts.push(`Was: ${s.current.title}${curTier}`);
  } else if (s.status === "upgrade") {
    subParts.push(`Upgrade from ${s.current.tier || "lower"}`);
  } else if (s.status === "fill") {
    subParts.push("Empty slot");
  } else if (s.status === "keep") {
    subParts.push("Keep");
  }

  const why = pickSlotReason(r, s.status);
  if (why) subParts.push(clip(why, 75));
  if (r.borderline) subParts.push("borderline");

  return [head, `-# ${subParts.join(" · ")}`];
}

function summarizeChanges(pr: PlayerRecommendation): string {
  if (pr.changeCount === 0) return "✅ **Stack optimal** (0 changes)";
  const counts = { fix: 0, swap: 0, upgrade: 0, fill: 0 };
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
  ].filter(Boolean);
  return `${pr.hasRuleFix ? "🚨" : "🔧"} **${pr.changeCount} change${pr.changeCount === 1 ? "" : "s"}** (${bits.join(", ")})`;
}

export type PlayerAbilityRecView = {
  d: LeagueData;
  p: Player;
  slug: string;
  rules?: AuditRules;
  cycleSources?: CycleLeagueSource[];
  scheme?: SchemeChoice;
  url: (path?: string) => string;
  footer: Embed["footer"];
};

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

/**
 * Pure, mobile-first Discord embed for `/playabilityrec`.
 * Works for active rostered SS/XF players (full team-wide optimization), FA/PS SS/XF players
 * (standalone optimization), and Normal/Star players (clear explanation + link).
 */
export function playerAbilityRecEmbed(v: PlayerAbilityRecView): Embed {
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
      title: `${fullName(p)} · Ability Stack`,
      url: teamUrl,
      color,
      description: `${p.pos} · ${teamLabel(t)} · **${p.ovr} OVR** · ${devName(p.dev)}\n\nNo unlocked ability slots found for this player yet.`,
      footer,
    };
  }

  const rp = pr.player;
  const schemeIgnored =
    (rp.side === "offense" && isDefenseScheme(scheme)) ||
    (rp.side === "defense" && isOffenseScheme(scheme));
  const appliedScheme =
    scheme !== "balanced" && !schemeIgnored ? SCHEME_LABEL[scheme] : null;

  // Header lines (crisp on phone screens)
  const roleParts: string[] = [];
  if (standalone) roleParts.push(p.ps ? "Practice Squad" : "Free Agent");
  else if (rp.slotCb) roleParts.push("Slot CB");
  else roleParts.push(rp.starter ? "Starter" : "Backup");

  if (rp.dev === 3 && !standalone && pr.xfActiveRank != null) {
    roleParts.push(pr.xfActive ? `⚡ Active XF #${pr.xfActiveRank}/3` : `🪑 Bench XF #${pr.xfActiveRank}`);
  }
  if (rp.statLine) roleParts.push(`📊 ${rp.statLine}`);

  const playerViolations = input.violations.filter((viol) => viol.playerIds.includes(p.id));
  const descLines = [
    `${p.pos} · ${teamLabel(t)} · **${p.ovr} OVR** · ${devName(p.dev)}`,
    roleParts.join(" · "),
    `${summarizeChanges(pr)}${appliedScheme ? ` · Scheme: **${appliedScheme}**` : ""}`,
  ];
  if (standalone) {
    descLines.push(`-# Evaluated standalone (${p.ps ? "practice squad" : "free agent"} — no team limited-slot competition)`);
  }
  if (schemeIgnored) {
    descLines.push(`-# ${SCHEME_LABEL[scheme]} is a ${isDefenseScheme(scheme) ? "defense" : "offense"} scheme — showing Balanced for ${rp.side}`);
  }
  for (const viol of playerViolations.slice(0, 2)) {
    descLines.push(`⚠️ **Current rule issue:** ${clip(viol.text, 160)}`);
  }

  const fields: NonNullable<Embed["fields"]> = [];

  // Field 1: Recommended Stack (one compact block per unlocked slot)
  const stackLines: string[] = [];
  if (pr.slots.length === 0) {
    stackLines.push("No unlocked ability slots yet.");
  } else {
    for (const s of pr.slots) stackLines.push(...formatSlotBlock(s));
  }
  if (rp.lockedOvrs.length > 0) {
    stackLines.push(`-# 🔒 Locked slots unlock at: ${rp.lockedOvrs.join(", ")} OVR`);
  }
  if (!input.hasRatings) {
    stackLines.push(`-# ℹ️ Detailed ratings missing from league export — showing equipped/slot fallback`);
  }
  fields.push({
    name: `🎯 Recommended Stack (${pr.slots.length} slot${pr.slots.length === 1 ? "" : "s"})`,
    value: fitField(stackLines),
    inline: false,
  });

  // Field 2: Meta, Counters & Team Context
  const insightLines: string[] = [];

  // Limited abilities held by this player
  const heldLimited = pr.slots
    .filter((s) => s.recommended?.limitRuleId)
    .map((s) => {
      const r = s.recommended!;
      return r.limitLabel && r.limitLabel.toLowerCase() !== r.title.toLowerCase()
        ? `${r.title} (${r.limitLabel})`
        : r.title;
    });
  if (heldLimited.length > 0) {
    insightLines.push(`🔒 **Limited held:** ${heldLimited.join(", ")}`);
  }

  // Limited abilities this player qualified for that went to a teammate instead
  if (!standalone) {
    const deferred: string[] = [];
    for (const lim of rec.limited) {
      const heldHere = lim.assigned.some((a) => a.playerId === p.id);
      if (heldHere) continue;
      const eligHere = lim.eligiblePlayers.some((e) => e.playerId === p.id);
      if (!eligHere) continue;
      if (lim.assigned.length > 0) {
        const who = lim.assigned.map((a) => `**${a.playerName}** (${a.ovr} ${a.pos})`).join(", ");
        deferred.push(`${lim.rule.label} → ${who}`);
      } else if (lim.blockedReason) {
        deferred.push(`${lim.rule.label} (${clip(lim.blockedReason, 60)})`);
      }
    }
    if (deferred.length > 0) {
      insightLines.push(`🤝 **Team limited priority:** ${deferred.slice(0, 2).join(" · ")}`);
    }
  }

  // Cycle-long statistical meta leaders for this player's recommended abilities
  const seenLeaderAb = new Set<string>();
  const leaderParts: string[] = [];
  for (const s of pr.slots) {
    const r = s.recommended;
    if (!r || !r.topLeaders.length || seenLeaderAb.has(r.key)) continue;
    seenLeaderAb.add(r.key);
    leaderParts.push(`**${r.title}**: ${r.topLeaders.slice(0, 2).join(", ")}`);
    if (leaderParts.length >= 2) break;
  }
  if (leaderParts.length > 0) {
    insightLines.push(`🏆 **League meta:** ${leaderParts.join(" · ")}`);
  }

  // Top opposing abilities countered across recommended stack
  const counterSet = new Set<string>();
  for (const s of pr.slots) {
    for (const c of s.recommended?.counters || []) counterSet.add(c);
  }
  if (counterSet.size > 0) {
    insightLines.push(`🛡️ **Counters:** ${[...counterSet].slice(0, 3).join(", ")}`);
  }

  // Effect overlap warning (if any)
  if (pr.overlaps.length > 0) {
    insightLines.push(`⚠️ **Overlap:** ${pr.overlaps.map((o) => `${o.a} + ${o.b}`).join(", ")}`);
  }

  if (insightLines.length > 0) {
    fields.push({
      name: "🧠 Why This Stack",
      value: fitField(insightLines),
      inline: false,
    });
  }

  // Field 2b: the story (what works together, what to watch, small boosts). Dropped first if the embed runs long.
  const storyField: NonNullable<Embed["fields"]>[number] | null = (() => {
    const lines = storyLines(playerStory(pr, rec, controls));
    return lines.length ? { name: "📖 Stack Story", value: fitField(lines), inline: false } : null;
  })();
  if (storyField) fields.push(storyField);

  // Field 3: Upgrade Path (Madden XP Archetype vs League Store)
  const upPlan = planTeamUpgrades(rec, false).find((u) => u.playerId === p.id);
  if (upPlan) {
    const upLines: string[] = [];

    if (upPlan.maddenBuckets.length > 0) {
      const topBuckets = upPlan.maddenBuckets.slice(0, 2).map((b) =>
        `**${b.name}** (${b.covers.join("/")}) → *${b.helpsAbilities.slice(0, 2).join(", ")}*`,
      );
      upLines.push(`🎮 **Madden XP:** ${topBuckets.join(" · ")}`);
    }

    if (upPlan.storeTargets.length > 0) {
      const topStore = upPlan.storeTargets.slice(0, 3).map((st) => {
        const u = st.unlocks[0];
        const range = st.have != null ? ` (${st.have}→${st.minNeeded})` : "";
        return `**${st.short} +${st.minDelta}**${range} for *${u.abilityTitle} ${u.targetTier}*`;
      });
      upLines.push(`🏪 **League Store:** ${topStore.join(" · ")}`);
    }

    if (upPlan.abilities.length > 0) {
      const nextList = upPlan.abilities.slice(0, 3).map((ab) => {
        const reqs = ab.gaps.map((g) => `${g.short} +${g.delta}`).join(", ");
        const badge = ab.isQuickWin ? "⚡ " : "";
        return `${badge}${ab.abilityTitle} → **${ab.targetTier}** (${reqs})`;
      });
      upLines.push(`-# Next tiers: ${nextList.join(" · ")}`);
    }

    if (upPlan.nextSlotMilestone) {
      const m = upPlan.nextSlotMilestone;
      upLines.push(`🔓 **Next Slot:** +${m.ovrNeeded} OVR (${p.ovr} → ${m.unlockOvr} OVR)`);
    }

    if (upLines.length > 0) {
      fields.push({
        name: "⬆️ Upgrade Path",
        value: fitField(upLines),
        inline: false,
      });
    }
  } else if (pr.slots.some((s) => s.recommended && s.slotN > 0)) {
    fields.push({
      name: "⬆️ Upgrade Path",
      value: "✨ All recommended abilities are already at their top tier.",
      inline: false,
    });
  }

  const footBits = [
    footer?.text,
    input.metaScope ? `Meta: ${input.metaScope}` : "",
    t ? "Tap title for full team planner" : "",
  ].filter(Boolean);

  const embed: Embed = {
    title: `${fullName(p)} · Ability Stack`,
    url: teamUrl,
    color,
    thumbnail,
    description: descLines.join("\n"),
    fields,
    footer: { text: clip(footBits.join(" · "), 2000) },
  };
  if (storyField && embedChars(embed) > EMBED_CHAR_BUDGET) embed.fields = fields.filter((f) => f !== storyField);
  return embed;
}
