// /wheelassign, /wheeldouble and /wheelbust, and their boxes. The wheel is spun outside the bot: an admin records what came of it. For
// league admins in the league's own server only; replies are private, and the posts (#redemption-log, the tracker) say what was done.
import { randomUUID } from "node:crypto";
import { isLeagueAdmin, notAdmin, type AdminCheckable } from "./admin";
import { postWheelFlip, postWheelReward } from "./redemptionTracker";
import { isId, RedemptionsUnavailable } from "@/lib/redemptions/actions";
import { isExpired, isPublished } from "@/lib/redemptions/holdings";
import type { Flip, RedemptionEvent } from "@/lib/redemptions/types";
import { rollText, wheelUseByText, type SeasonNow } from "@/lib/redemptions/wheel";
import { assignReward, flipReward, type WheelDb } from "@/lib/redemptions/wheelActions";

export const WHEEL_COMMANDS = ["wheelassign", "wheeldouble", "wheelbust"];
export const isWheelCommand = (name: string | undefined): boolean => WHEEL_COMMANDS.includes(name ?? "");

export type WheelInteraction = AdminCheckable & {
  member?: { user?: { id: string }; roles?: string[]; permissions?: string };
  user?: { id: string };
  data?: { name?: string; options?: { name: string; value?: unknown; focused?: boolean }[] };
};

export type WheelCmdDeps = {
  isAdmin(i: AdminCheckable): Promise<boolean>;
  db(leagueId: string): Promise<WheelDb>;
  /** The league's events, newest first. */
  events(leagueId: string): Promise<RedemptionEvent[]>;
  /** Has the member linked their Discord account (/connect)? They need to, to use the reward. */
  linked(discordId: string): Promise<boolean>;
  now(): Date;
  /** Where the league stands in the synced data, read fresh (null: it couldn't be read). */
  season(slug: string): Promise<SeasonNow | null>;
  /** The posts; what didn't go out, or null when the league has no redemption channels. Never throw. */
  assigned(leagueId: string, eventId: string, discordId: string, by: string): Promise<string[] | null>;
  flipped(leagueId: string, redemptionId: string, by: string): Promise<string[] | null>;
};
const realDeps: WheelCmdDeps = {
  isAdmin: isLeagueAdmin,
  db: async (leagueId) => (await import("@/lib/redemptions/wheelDb")).wheelDb(leagueId),
  events: async (leagueId) => (await import("@/lib/redemptions/db")).loadEvents(leagueId),
  linked: async (discordId) => (await (await import("@/lib/tickets")).userForDiscord(discordId)) != null,
  now: () => new Date(),
  season: async (slug) => (await import("@/lib/redemptions/seasonNow")).seasonNow(slug),
  assigned: (leagueId, eventId, discordId, by) => postWheelReward(leagueId, eventId, discordId, by),
  flipped: (leagueId, redemptionId, by) => postWheelFlip(leagueId, redemptionId, by),
};

const plain = (s: string) => s.replace(/([\\*_~`|>])/g, "\\$1");
const value = (i: WheelInteraction, name: string) => i.data?.options?.find((o) => o.name === name)?.value;
const userOf = (i: WheelInteraction) => i.member?.user?.id || i.user?.id || "";
const posted = (events: readonly RedemptionEvent[]) => events.filter((e) => e.kind === "wheel" && isPublished(e));

/** The wheel meant when `wheel:` is left out: the only one posted whose use-by hasn't passed (else the only one posted). */
function onlyWheel(events: readonly RedemptionEvent[], now: Date): { id: string } | { none: true } | { many: true } {
  const all = posted(events), live = all.filter((e) => !isExpired(e.useBy, now));
  const pool = live.length ? live : all;
  return pool.length === 1 ? { id: pool[0].id } : pool.length ? { many: true } : { none: true };
}

function postsNote(problems: string[] | null): string {
  if (problems == null) return "\nThere are no Redemption channels in this server, so nothing was posted (/redemptionchannels makes them).";
  return problems.length ? `\n⚠️ Recorded, but a post didn't go out (${problems.slice(0, 3).join("; ")}). Run the same command again to post what's missing; /redemptionupdate redraws the tracker.` : "";
}

const items = (list: readonly { label: string; qty: number }[]) => list.map((i) => `${i.qty} × ${plain(i.label)}`).join(", ");

/** The command's private reply. */
export async function wheelCmd(league: { id: string; slug: string }, i: WheelInteraction, deps: WheelCmdDeps = realDeps): Promise<string> {
  const leagueId = league.id, season = () => deps.season(league.slug);
  const name = i.data?.name ?? "";
  if (!(await deps.isAdmin(i))) return notAdmin(i);
  const member = String(value(i, "user") ?? ""), by = userOf(i);
  if (!member) return "Pick the member.";
  try {
    let eventId = String(value(i, "wheel") ?? "");
    if (eventId && !isId(eventId)) return "Pick the wheel from the list as you type.";
    if (!eventId) {
      const only = onlyWheel(await deps.events(leagueId), deps.now());
      if ("none" in only) return "No wheel is posted. Make one on the site (Admin, Redemptions tab, Wheels) and post it first.";
      if ("many" in only) return "More than one wheel is posted: choose it with `wheel:`.";
      eventId = only.id;
    }
    const db = await deps.db(leagueId);
    if (name === "wheelassign") {
      const reward = value(i, "reward"), roll = value(i, "roll");
      if (reward != null && !isId(reward)) return "Pick the reward from the list as you type, or give the number they rolled with `roll:`.";
      const r = await assignReward(db, deps.now(), { eventId, discordId: member, optionId: reward, roll, by, requestId: randomUUID(), season });
      if (!r.ok) {
        // they have one already: a retry after a post failed, or after the answer to the save was lost, posts what is missing
        if (r.code !== "already") return r.error;
        const missed = await deps.assigned(leagueId, eventId, member, by);
        return r.error + (missed?.length ? postsNote(missed) : "");
      }
      // a failed check says nothing to the admin
      const linked = await deps.linked(member).catch((e: Error) => { console.error(`discord /${name}: couldn't check whether ${member} is linked: ${e.message}`); return true; });
      const problems = await deps.assigned(leagueId, eventId, member, by);
      return `🎡 Gave <@${member}> **${plain(r.option)}** (roll ${rollText(r.roll)}) from **${plain(r.title)}**: ${items(r.items)}. ${wheelUseByText(r.week)}.`
        + (linked ? "" : "\nThey haven't linked their Discord account yet: they need /connect before they can use it.")
        + postsNote(problems);
    }
    const flip: Flip = name === "wheeldouble" ? "doubled" : "busted";
    const r = await flipReward(db, deps.now(), { eventId, discordId: member, flip, by, requestId: randomUUID(), season });
    if (!r.ok) {
      if (!r.same) return r.error;
      // this very flip is recorded already: post what is missing of it
      const missed = await deps.flipped(leagueId, r.same, by);
      return r.error + (missed?.length ? postsNote(missed) : "");
    }
    const problems = await deps.flipped(leagueId, r.redemptionId, by);
    return (flip === "doubled"
      ? `🪙 Doubled <@${member}>'s **${plain(r.option)}** from **${plain(r.title)}**: ${items(r.items)}.`
      : `💥 Wiped <@${member}>'s **${plain(r.option)}** from **${plain(r.title)}**.`)
      + postsNote(problems);
  } catch (e) {
    if (e instanceof RedemptionsUnavailable) return e.message;
    console.error(`discord /${name} failed`, e);
    return "Something went wrong. Check the wheel on the site before trying again.";
  }
}

/** The `wheel` and `reward` boxes: posted wheels only, for admins. Never throws. */
export async function wheelChoices(leagueId: string, i: WheelInteraction, deps: WheelCmdDeps = realDeps): Promise<{ name: string; value: string }[]> {
  try {
    if (!(await deps.isAdmin(i))) return [];
    const focused = i.data?.options?.find((o) => o.focused);
    const typed = String(focused?.value ?? "").trim().toLowerCase();
    const events = await deps.events(leagueId), now = deps.now();
    if (focused?.name === "wheel") {
      return posted(events)
        .filter((e) => !typed || e.title.toLowerCase().includes(typed))
        .slice(0, 25)
        .map((e) => ({ name: `${e.title} (Week ${e.useByWeek}${isExpired(e.useBy, now) ? ", use-by passed" : ""})`.slice(0, 100), value: e.id }));
    }
    if (focused?.name !== "reward") return [];
    let id = String(value(i, "wheel") ?? "");
    if (!id) { const only = onlyWheel(events, now); id = "id" in only ? only.id : ""; }
    const wheel = posted(events).find((e) => e.id === id);
    // a typed number also finds the reward it lands on
    const n = /^\d+$/.test(typed) ? Number(typed) : null;
    return (wheel?.options ?? [])
      .filter((o) => o.roll && (!typed || o.label.toLowerCase().includes(typed) || rollText(o.roll).includes(typed) || (n != null && n >= o.roll.min && n <= o.roll.max)))
      .sort((a, b) => a.roll!.min - b.roll!.min)
      .slice(0, 25)
      .map((o) => ({ name: `${rollText(o.roll!)}: ${o.label}`.slice(0, 100), value: o.id }));
  } catch (e) {
    console.error(`discord /${i.data?.name} autocomplete failed`, e);
    return [];
  }
}
