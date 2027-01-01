// Who has redeemed an event, which managers haven't, and who still holds unused items from it: /redeemalert, the tracker's "Not redeemed
// yet" line and the admin's event page all go by this. A manager is whoever runs a team in the league data right now (CPU teams are left
// out), tied to a site account and its linked Discord by the activity payout's own rules (activityPayouts/rules.ts). Pure.
import { currentAccounts, payUsers, type Member } from "@/lib/activityPayouts/rules";
import type { Team } from "@/lib/league/types";
import { hasAdvance, holdings, isPublished } from "./holdings";
import { asOfUseBy, type SeasonNow } from "./wheel";
import type { GrantUse, Redemption, RedemptionEvent } from "./types";

export type Manager = {
  /** EA's name for the user on the team. */
  user: string;
  teams: { abbr: string; name: string }[];
  /** null: no linked Discord account was found for them. */
  discordId: string | null;
  /** They were tied to a site account. false: there is none with their EA name, or two Discord accounts claim it, so whether they have
   *  redeemed can't be told (redeeming needs no EA name, only a linked Discord). */
  matched: boolean;
};

/** The Activity tab's marks (ActivityState.stillHere and leftLeague): year -> old gamertag -> the one they play as now, and year -> who is out. */
export type Marks = { stillHere?: Record<string, Record<string, string>>; leftLeague?: Record<string, string[]> };

/** `year`: the league's year now, whose "Left the league" marks count. */
export function currentManagers(teams: readonly Pick<Team, "abbr" | "city" | "name" | "user">[], members: Member[], marks: Marks, year: number): Manager[] {
  const renames = Object.values(marks.stillHere ?? {}).flatMap((m) => Object.entries(m));
  const byTag = new Map<string, { name: string; teams: { abbr: string; name: string }[] }>();
  for (const t of teams) {
    const tag = (t.user || "").trim().toLowerCase();
    if (!tag) continue;
    const had = byTag.get(tag) ?? { name: t.user.trim(), teams: [] };
    had.teams.push({ abbr: t.abbr, name: `${t.city} ${t.name}`.trim() });
    byTag.set(tag, had);
  }
  // an old gamertag marked "now plays as" this one finds the account too: it may still be the one connected on the site
  const users = [...byTag].map(([tag, v]) => ({ key: tag, tags: [...new Set([tag, ...renames.filter(([, now]) => now === tag).map(([old]) => old)])], name: v.name, teams: v.teams.map((t) => t.abbr), played: 0, missed: 0 }));
  const abbrs = new Map([...byTag.values()].flatMap((v) => v.teams).map((t) => [t.abbr, t]));
  return payUsers(users, members, currentAccounts([...teams]), { left: marks.leftLeague?.[String(year)] })
    .filter((p) => p.here !== "left")
    .map((p) => {
      const found = members.filter((m) => m.tags.some((t) => p.tags.includes(t)));
      return {
        user: p.name, teams: p.teams.map((a) => abbrs.get(a)!).sort((a, b) => a.abbr.localeCompare(b.abbr)), discordId: p.account?.discordId ?? null,
        matched: Boolean(p.account) || (found.length > 0 && !found.some((m) => m.discordId)),
      };
    })
    .sort((a, b) => a.teams[0].abbr.localeCompare(b.teams[0].abbr));
}

export type UseBy =
  | { kind: "date"; at: string }
  | { kind: "superBowl" }
  | { kind: "week"; week: number; season?: number }
  | { kind: "none" }
  /** Past the use-by, but usable again (an admin's unlock, or a refund after it): there is no new date. */
  | { kind: "reopened" };

export type UnusedItem = { label: string; left: number; useBy: UseBy };
export type Holder = { discordUserId: string; items: UnusedItem[] };

export type RedemptionStatus = {
  wheel: boolean;
  /** The Discord ids with a pick (a wheel: a reward) that isn't cancelled, oldest first. */
  redeemed: string[];
  // The four below are empty for a wheel: nobody picks there. Every manager is in exactly one of the first three.
  /** The managers with a pick. */
  done: Manager[];
  /** The managers who have none. */
  notRedeemed: Manager[];
  /** The managers it can't be told of (Manager.matched). */
  unmatched: Manager[];
  /** The Discord ids in `redeemed` that are no current manager's. */
  others: string[];
  /** Who can still use something from this event, oldest pick first. */
  unused: Holder[];
};

/** `season`: where the league stands, for an advance that has come before the cron has stamped the date. A draft has nothing. */
export function redemptionStatus(event: RedemptionEvent, picks: readonly Redemption[], uses: readonly GrantUse[], managers: readonly Manager[], now: Date, season: SeasonNow | null = null): RedemptionStatus {
  const wheel = event.kind === "wheel";
  const out: RedemptionStatus = { wheel, redeemed: [], done: [], notRedeemed: [], unmatched: [], others: [], unused: [] };
  if (!isPublished(event)) return out;
  const useBy = asOfUseBy(event, season, now);
  const week: UseBy | null = event.useByWeek == null ? null : { kind: "week", week: event.useByWeek, ...(event.useBySeason == null ? {} : { season: event.useBySeason }) };
  const own: UseBy = wheel ? week!
    : event.useBy ? { kind: "date", at: event.useBy } : event.useBySuperBowl ? { kind: "superBowl" } : hasAdvance(event) ? week! : { kind: "none" };
  for (const p of picks) {
    const option = p.eventId === event.id && p.status === "active" ? event.options.find((o) => o.id === p.optionId) : undefined;
    if (!option) continue;
    out.redeemed.push(p.discordUserId);
    const items = holdings(p, option.items, uses, useBy, now).filter((h) => h.left > 0 && !h.expired)
      .map((h): UnusedItem => ({ label: h.label, left: h.left, useBy: h.unlocked || h.returned ? { kind: "reopened" } : own }));
    if (items.length) out.unused.push({ discordUserId: p.discordUserId, items });
  }
  if (!wheel) {
    const picked = new Set(out.redeemed), current = new Set(managers.flatMap((m) => m.discordId ?? []));
    for (const m of managers) (!m.matched ? out.unmatched : m.discordId && picked.has(m.discordId) ? out.done : out.notRedeemed).push(m);
    out.others = out.redeemed.filter((id) => !current.has(id));
  }
  return out;
}
