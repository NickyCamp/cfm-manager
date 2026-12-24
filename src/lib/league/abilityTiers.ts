// The ability tiers the site shows, as opposed to the ones EA exports (which are unreliable).
// Pure and worker-safe: load.ts applies it when a league's data file is read, and the sync worker applies it to
// copies of the last two builds before diffing abilities, so Discord's #ability-changes posts and the player
// page's Changes tab compare the same tiers the Abilities tab shows. The data file itself stays as EA sent it.
import { abilityKey, eligibleAbilities, findAbility } from "./abilities";
import type { LeagueData, Player } from "./types";

const rank = (tier: string) => (tier === "Gold" ? 3 : tier === "Silver" ? 2 : tier === "Bronze" ? 1 : 0);
/** The highest tier with published (not estimated) requirements for an ability at a position (0: none). */
const topPublished = (title: string, pos: string) => Math.max(0, ...(findAbility(title)?.tiers.filter((t) => !t.estimated && t.pos.includes(pos)).map((t) => rank(t.tier)) ?? []));

/** EA's rank on an X-Factor ability isn't reliable (Escape Artist came through as
 *  Bronze), so an ability counts as X-Factor when it is an X-Factor ability by
 *  definition (the reference data's kind).
 *
 *  A slot's unlock overall of 0 is NOT enough on its own (2026-12-10: Sergio Hail's Nasty Streak and
 *  Run Protector, both ordinary Bronze abilities, showed as X-Factor because their slots came through
 *  with an overall of 0). It only counts for a title the reference data doesn't know, and only for
 *  an X-Factor dev player, the only kind with an X-Factor slot.
 *
 *  Bronze/Silver/Gold: EA's tier wasn't usable (Nick, 2026-12-10: every non-X-Factor ability showed as
 *  bronze, Jalen Milroe's included), and Madden sets an ability's tier from the player's ratings anyway.
 *  So a held ability's tier is the best tier he meets the requirements for, the same check the Abilities
 *  pages use (eligibleAbilities). Where that can't say (no ratings, no slot data), EA's value or Bronze stays.
 *
 *  The requirements don't cover everything (2026-12-24): some abilities list only Bronze at a position, some
 *  don't list a position that holds them. EA sends real Silver and Gold for those, so a tier above the highest
 *  one the data has at his position is EA's to say, and stays (Nick).
 *
 *  Some of those missing tiers now have estimated requirements. An estimate can raise a tier EA sends, but
 *  never shows a held ability below it. */
export function correctAbilityTiers(players: Player[]) {
  for (const p of players) {
    const isXF = (title: string, inXFSlot: boolean) => {
      const ref = findAbility(title);
      return ref ? ref.kind === "X-Factor" : inXFSlot && p.dev === 3;
    };
    for (const a of p.abilities) {
      const slot = p.slots?.find((s) => s.title === a.title);
      if (isXF(a.title, slot?.ovr === 0 || a.tier === "X-Factor")) { a.tier = "X-Factor"; continue; }
      if (a.tier === "X-Factor") a.tier = slot?.tier && slot.tier !== "X-Factor" ? slot.tier : "Bronze";
    }
    for (const s of p.slots || []) {
      if (!s.title) continue;
      if (isXF(s.title, s.ovr === 0)) s.tier = "X-Factor";
      else if (s.tier === "X-Factor") s.tier = "Bronze";
    }
    if (p.ratings && p.slots?.length && p.abilities.some((a) => a.tier !== "X-Factor")) {
      const best = new Map(eligibleAbilities(p).filter((e) => e.tier !== "Single").map((e) => [e.ability.key, e.tier as string]));
      /** The tier to show for a held ability that isn't X-Factor. */
      const shown = (title: string, ea: string) => {
        const t = best.get(abilityKey(title));
        // below EA's tier only when published requirements say so
        return t && (rank(t) >= rank(ea) || rank(ea) <= topPublished(title, p.pos)) ? t : ea;
      };
      for (const a of p.abilities) if (a.tier !== "X-Factor") a.tier = shown(a.title, a.tier);
      for (const s of p.slots) if (s.title && s.tier !== "X-Factor") s.tier = shown(s.title, s.tier);
    }
  }
}

/** A copy of the league with corrected ability and slot tiers; the original (what gets saved) is untouched. Only players are copied. */
export function withCorrectedAbilityTiers(d: LeagueData): LeagueData {
  const players = d.players.map((p) => ({ ...p, abilities: p.abilities.map((a) => ({ ...a })), ...(p.slots ? { slots: p.slots.map((s) => ({ ...s })) } : {}) }));
  correctAbilityTiers(players);
  return { ...d, players };
}
