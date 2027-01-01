// /redeemalert event: (Nick, 2026-12-31), league admins only: two messages in #redemption-log. One tags every member who can still use
// something from the event, with what is left and the use-by; the other tags every manager who hasn't redeemed, with the close time (a
// manager with no linked Discord is named by their team, and one tied to no site account is listed as one that can't be checked). It only posts: nothing is granted, changed or recorded, so running it again posts
// again. Everything is read before the first post, and when any of it can't be read nothing is posted. The reply is private.
import { isLeagueAdmin, type AdminCheckable } from "./admin";
import { APP_URL, literal, readChannels, splitMessages, type ChannelsFor } from "./redemptionTracker";
import { dc, withMaxWait } from "./rest";
import { isId } from "@/lib/redemptions/actions";
import { eventPhase, isExpired, isPublished } from "@/lib/redemptions/holdings";
import { liveManagerDeps, loadManagers, within, type People } from "@/lib/redemptions/managers";
import { redemptionStatus, type Holder, type RedemptionStatus, type UseBy } from "@/lib/redemptions/status";
import { weekHeld } from "@/lib/redemptions/wheel";
import type { GrantUse, Redemption, RedemptionEvent } from "@/lib/redemptions/types";

type Reply = { ok: boolean; status: number; data: Record<string, unknown> };

export type AlertDeps = {
  /** The league's redemption channels; null: there are none. Throws when that can't be read. */
  channels(leagueId: string): Promise<ChannelsFor | null>;
  /** These three throw when they can't be read. */
  event(leagueId: string, eventId: string): Promise<RedemptionEvent | null>;
  picks(leagueId: string, eventId: string): Promise<Redemption[]>;
  uses(leagueId: string, eventId: string): Promise<GrantUse[]>;
  people(leagueId: string, slug: string): Promise<People>;
  dc(method: "POST", path: string, body: unknown): Promise<Reply>;
  /** The site's address, for links. */
  base: string;
  now(): Date;
  log(message: string): void;
  /** How long the reads may take. Left out: 30 s. */
  readMs?: number;
};

export const realAlertDeps = (): AlertDeps => ({
  channels: async (leagueId) => readChannels((await import("@/lib/supabase/server")).supabaseAdmin(), leagueId),
  event: async (leagueId, eventId) => (await import("@/lib/redemptions/db")).redemptionDb(leagueId).event(eventId),
  // strict: unlocks that can't be read would leave an unlocked item out
  picks: async (leagueId, eventId) => (await (await import("@/lib/redemptions/db")).loadRedemptions(leagueId, undefined, undefined, { strictUnlocks: true })).filter((p) => p.eventId === eventId),
  uses: async (leagueId, eventId) => (await import("@/lib/redemptions/db")).redemptionPostDb(leagueId).uses(eventId),
  people: (leagueId, slug) => loadManagers(leagueId, slug, liveManagerDeps),
  // a short rate limit is waited out; a long one comes back at once and is reported
  dc: (method, path, body) => withMaxWait(5_000, () => dc(method, path, body)),
  base: APP_URL,
  now: () => new Date(),
  log: (m) => console.error(m),
});

/** No post is started later than this after the command began. */
const POST_MS = 60_000;

const at = (iso: string) => { const s = Math.floor(Date.parse(iso) / 1000); return `<t:${s}:f> (<t:${s}:R>)`; };
const mention = (id: string) => `<@${id}>`;
const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;

/** The deadline over the list: `useBy` is the event's own (never "reopened"). */
function deadline(useBy: UseBy): string {
  switch (useBy.kind) {
    case "date": return `Use them by ${at(useBy.at)}. Anything unused expires then.`;
    case "superBowl": return "Use them by the advance after the Super Bowl. Anything unused expires then.";
    case "week": return `Use them by the end of Week ${useBy.week}${useBy.season ? ` of season ${useBy.season}` : ""} (the advance out of that week). Anything unused expires then.`;
    case "reopened": return "The use-by has passed. These were unlocked by an admin or came back from a refund, and can still be used (no new date).";
    default: return "There is no use-by date: these items don't expire.";
  }
}

function unusedMessage(event: RedemptionEvent, holders: readonly Holder[], link: string): string[] {
  const all = holders.flatMap((h) => h.items);
  const general = all.find((i) => i.useBy.kind !== "reopened")?.useBy ?? all[0].useBy;
  const words = (h: Holder) => h.items.map((i) => `${i.left} × ${literal(i.label)}${i.useBy.kind === "reopened" && general.kind !== "reopened" ? " (unlocked or refunded after the use-by: no new date)" : ""}`).join(", ");
  return [
    `⏰ **${literal(event.title)}** · unused redeemed items`,
    deadline(general),
    `Use them with \`/redeem use\` or on the site: <${link}>`,
    ...holders.map((h) => `• ${mention(h.discordUserId)}: ${words(h)}`),
  ];
}

function notRedeemedMessage(event: RedemptionEvent, status: RedemptionStatus, link: string): string[] {
  const tagged = status.notRedeemed.filter((m) => m.discordId).map((m) => mention(m.discordId!));
  const unlinked = status.notRedeemed.filter((m) => !m.discordId);
  const rows: string[] = [];
  for (let i = 0; i < tagged.length; i += 10) rows.push(tagged.slice(i, i + 10).join(" "));
  const names = (list: typeof unlinked) => list.map((m) => `• ${m.teams.map((t) => literal(t.name)).join(" / ")}`);
  return [
    `📣 **${literal(event.title)}** · ${status.notRedeemed.length ? "you haven't redeemed yet" : "redemption check"}`,
    `Redeem by ${at(event.closesAt)}: \`/redeem pick\` or the site: <${link}>`,
    ...rows,
    ...(unlinked.length ? ["Not redeemed and not tagged (link Discord on the site to be tagged):", ...names(unlinked)] : []),
    ...(status.unmatched.length ? ["These couldn't be matched to a site account, so their redemption can't be checked: connect your EA account on the site.", ...names(status.unmatched)] : []),
  ];
}

type Alert = { name: string; parts: string[]; /** Discord ids this message tags. */ tags: string[]; /** Named by team, not tagged. */ named: number; /** Listed as can't be checked. */ unchecked: number };

/** Why Discord didn't take a post. */
function refusal(status: number, channel: string): string {
  if (status === 404) return `<#${channel}> is gone: run /redemptionchannels`;
  if (status === 403) return `the bot can't send messages in <#${channel}>`;
  if (status === 429) return "Discord is rate limiting the bot, so try again in a few minutes";
  if (status === 0) return `Discord didn't answer, so that post may or may not be in <#${channel}>: check before running it again`;
  if (status >= 500) return `Discord had an error (${status}), so that post may or may not be in <#${channel}>: check before running it again`;
  return `Discord said ${status}`;
}

const tagsIn = (alert: Alert, part: string) => alert.tags.filter((id) => part.includes(mention(id)));

/** Posts the alerts in order and stops at the first post that fails. Returns the reply's lines. */
async function post(deps: AlertDeps, channel: string, alerts: readonly Alert[], until: number): Promise<string[]> {
  const done: string[] = [];
  const said = (a: Alert) => `${a.name}: tagged ${count(a.tags.length, "member")}${a.named ? `, named ${a.named} by team (no linked Discord)` : ""}${a.unchecked ? `, listed ${a.unchecked} that couldn't be checked` : ""}`;
  for (let n = 0; n < alerts.length; n++) {
    const alert = alerts[n], reached = new Set<string>();
    for (let i = 0; i < alert.parts.length; i++) {
      const part = alert.parts[i], users = tagsIn(alert, part);
      let status: number | null = null, why = "";
      if (deps.now().getTime() >= until) why = "that took too long";
      else {
        try {
          const r = await deps.dc("POST", `/channels/${channel}/messages`, { content: part, allowed_mentions: { parse: [], users } });
          if (!r.ok) status = r.status;
        } catch (e) {
          deps.log(`redemptions: /redeemalert post failed: ${(e as Error).message}`);
          status = 0;
        }
        if (status != null) why = refusal(status, channel);
      }
      if (!why) { for (const id of users) reached.add(id); continue; }
      deps.log(`redemptions: /redeemalert stopped (${why})`);
      return [
        `⚠️ Not everything was posted: ${why}.`,
        done.length ? `Posted in <#${channel}>:\n${done.map((d) => `• ${d}`).join("\n")}` : i ? "" : "Nothing is confirmed as posted.",
        i ? `• ${alert.name}: only ${i} of ${alert.parts.length} parts went out (${reached.size} of ${count(alert.tags.length, "member")} tagged).` : "",
        `Not confirmed as posted: ${alerts.slice(n).map((a) => (a === alert && i ? `the rest of "${a.name}"` : `"${a.name}"`)).join(", ")}.`,
        done.length || i ? "Running /redeemalert again posts all of it again, so those already tagged are tagged again." : "Run /redeemalert again once that's sorted.",
      ].filter(Boolean);
    }
    done.push(said(alert));
  }
  return [`Posted in <#${channel}>:`, ...done.map((d) => `• ${d}`)];
}

/** /redeemalert. The caller has checked the admin. Never throws. */
export async function redeemAlertCmd(leagueId: string, eventId: string, deps: AlertDeps = realAlertDeps()): Promise<string> {
  if (!isId(eventId)) return "Pick an event from the list as you type.";
  const started = deps.now().getTime();
  let channel: string, event: RedemptionEvent, status: RedemptionStatus, link: string;
  try {
    const read = await within(deps.readMs ?? 30_000, "reading the league", (async () => {
      const ch = await deps.channels(leagueId);
      if (!ch) return "There are no Redemption channels in this server yet, so nothing was posted. Run /redemptionchannels first.";
      const found = await deps.event(leagueId, eventId);
      if (!found) return "That event doesn't exist any more. Nothing was posted.";
      if (!isPublished(found)) return `**${literal(found.title)}** is a draft, so nothing was posted. Publish it first (/redemptionupdate).`;
      const [picks, uses, people] = await Promise.all([deps.picks(leagueId, eventId), deps.uses(leagueId, eventId), deps.people(leagueId, ch.slug)]);
      if (found.kind === "wheel" && weekHeld(found, people.season) === "unknown") throw new Error("couldn't read which week the league is in");
      return { ch, found, status: redemptionStatus(found, picks, uses, people.managers, deps.now(), people.season) };
    })());
    if (typeof read === "string") return read;
    ({ status } = read);
    event = read.found;
    channel = read.ch.cfg.logChannelId;
    link = `${deps.base}/l/${read.ch.slug}/redeem`;
  } catch (e) {
    const why = (e as Error).message;
    deps.log(`redemptions: /redeemalert: ${why}`);
    // the database's own errors already end "Try again in a minute."
    return `Nothing was posted: ${why.replace(/\.$/, "")}.${/try again/i.test(why) ? "" : " Try again in a minute."}`;
  }

  const alerts: Alert[] = [], skipped: string[] = [];
  if (status.unused.length) {
    alerts.push({ name: "Unused items", parts: splitMessages(unusedMessage(event, status.unused, link)), tags: status.unused.map((h) => h.discordUserId), named: 0, unchecked: 0 });
  } else skipped.push("No unused-items message: nobody holds an item from this event that can still be used.");

  const now = deps.now(), cant = status.unmatched.length;
  if (status.wheel) skipped.push("No not-redeemed message: a wheel's rewards are given by an admin, so nobody has to redeem.");
  else if (eventPhase(event, now) === "upcoming") skipped.push(`No not-redeemed message: picking hasn't opened yet (it opens ${at(event.opensAt)}).`);
  else if (eventPhase(event, now) === "closed" || isExpired(event.useBy, now)) skipped.push(`No not-redeemed message: picking has closed, so nobody can redeem any more (${count(status.notRedeemed.length, "manager")} without a pick${cant ? `, ${cant} that couldn't be checked` : ""}).`);
  else if (!status.notRedeemed.length && !cant) skipped.push("No not-redeemed message: every manager has redeemed.");
  else {
    alerts.push({
      name: "Not redeemed", parts: splitMessages(notRedeemedMessage(event, status, link)),
      tags: status.notRedeemed.flatMap((m) => m.discordId ?? []), named: status.notRedeemed.filter((m) => !m.discordId).length, unchecked: cant,
    });
  }

  const posted = alerts.length ? await post(deps, channel, alerts, started + POST_MS) : ["Nothing was posted."];
  return [`**${literal(event.title)}**`, ...posted, ...skipped].join("\n").slice(0, 1990);
}

export type ChoiceDeps = { isAdmin(i: AdminCheckable): Promise<boolean>; events(leagueId: string): Promise<RedemptionEvent[]>; now(): Date };
const realChoiceDeps: ChoiceDeps = {
  isAdmin: isLeagueAdmin,
  events: async (leagueId) => (await import("@/lib/redemptions/db")).loadEvents(leagueId, { publishedOnly: true }),
  now: () => new Date(),
};

/** The event box: this league's published events (wheels too), for admins only. Never throws. */
export async function alertEventChoices(i: AdminCheckable, leagueId: string, typed: string, deps: ChoiceDeps = realChoiceDeps): Promise<{ name: string; value: string }[]> {
  try {
    if (!(await deps.isAdmin(i))) return [];
    const q = typed.trim().toLowerCase(), now = deps.now();
    return (await deps.events(leagueId))
      .filter((e) => isPublished(e) && (!q || e.title.toLowerCase().includes(q)))
      .slice(0, 25)
      .map((e) => ({ name: `${e.title} (${e.kind === "wheel" ? "wheel" : eventPhase(e, now)})`.slice(0, 100), value: e.id }));
  } catch (e) {
    console.error("discord /redeemalert autocomplete failed", e);
    return [];
  }
}
