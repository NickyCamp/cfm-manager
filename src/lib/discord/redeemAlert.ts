// /redeemalert event: (Nick, 2026-12-31), league admins only: two messages in #redemption-log. One lists, with what is left and the
// use-by, everyone who can still use something from the event, tagging their team role (Nick: less likely to fail than tagging users):
// the team they manage, else the one whose role they have, else (no team, or a team with no role) the member. The other tags, with the
// close time, every team that hasn't redeemed: its team role, else its manager (linked with /connect), else it is only named. A team
// tied to no site account may have redeemed all the same, so the roles of the pick holders who are no manager's are looked up; one still
// unsettled is tagged "ignore this if you've already redeemed", or listed as one that can't be checked. An advance deadline closes and
// expires at that advance: until it is stamped no date is shown. Open or closed goes by eventPhase and, as /redeem pick does, by whether
// the synced league is already past the advance; when that can't be told nothing is posted.
// It only posts: nothing is granted, changed or recorded, so running it again posts again. Everything is read before the first post, and
// when any of it can't be read nothing is posted (the roles aren't needed: without them members are tagged). The reply is private.
import { isLeagueAdmin, type AdminCheckable } from "./admin";
import { teamRolesChecked } from "./gameChannels";
import { APP_URL, literal, readChannels, splitMessages, type ChannelsFor } from "./redemptionTracker";
import { dc, withMaxWait } from "./rest";
import { isId } from "@/lib/redemptions/actions";
import { advanceWords, closeTime, eventPhase, hasAdvance, isExpired, isPublished } from "@/lib/redemptions/holdings";
import { liveManagerDeps, loadManagers, within, type People } from "@/lib/redemptions/managers";
import { redemptionStatus, type Holder, type Manager, type RedemptionStatus, type UseBy } from "@/lib/redemptions/status";
import { weekHeld } from "@/lib/redemptions/wheel";
import type { GrantUse, Redemption, RedemptionEvent } from "@/lib/redemptions/types";
import type { Team } from "@/lib/league/types";

type Reply = { ok: boolean; status: number; data: Record<string, unknown> };

export type AlertDeps = {
  /** The league's redemption channels; null: there are none. Throws when that can't be read. */
  channels(leagueId: string): Promise<ChannelsFor | null>;
  /** These three throw when they can't be read. */
  event(leagueId: string, eventId: string): Promise<RedemptionEvent | null>;
  picks(leagueId: string, eventId: string): Promise<Redemption[]>;
  uses(leagueId: string, eventId: string): Promise<GrantUse[]>;
  people(leagueId: string, slug: string): Promise<People>;
  /** The server's team roles (team id -> role id). `ok` false: Discord didn't say, which is not "no roles". */
  roles(guildId: string, teams: Team[]): Promise<{ ok: boolean; roles: Map<number, string> }>;
  dc(method: "GET" | "POST", path: string, body?: unknown): Promise<Reply>;
  /** The site's address, for links. */
  base: string;
  now(): Date;
  log(message: string): void;
  /** How long the reads may take. Left out: 30 s. */
  readMs?: number;
  /** How long the roles, and each member looked up, may take. Left out: 8 s. */
  roleMs?: number;
};

export const realAlertDeps = (): AlertDeps => ({
  channels: async (leagueId) => readChannels((await import("@/lib/supabase/server")).supabaseAdmin(), leagueId),
  event: async (leagueId, eventId) => (await import("@/lib/redemptions/db")).redemptionDb(leagueId).event(eventId),
  // strict: unlocks that can't be read would leave an unlocked item out
  picks: async (leagueId, eventId) => (await (await import("@/lib/redemptions/db")).loadRedemptions(leagueId, undefined, undefined, { strictUnlocks: true })).filter((p) => p.eventId === eventId),
  uses: async (leagueId, eventId) => (await import("@/lib/redemptions/db")).redemptionPostDb(leagueId).uses(eventId),
  people: (leagueId, slug) => loadManagers(leagueId, slug, liveManagerDeps),
  // a short rate limit is waited out; a long one comes back at once and is reported
  roles: (guildId, teams) => withMaxWait(5_000, () => teamRolesChecked(guildId, teams)),
  dc: (method, path, body) => withMaxWait(5_000, () => dc(method, path, body)),
  base: APP_URL,
  now: () => new Date(),
  log: (m) => console.error(m),
});

/** No post is started later than this after the command began, and no member is looked up later than this, so there is time to post. */
const POST_MS = 60_000, LOOKUP_MS = 40_000;
/** The most pick holders whose roles are looked up. */
const LOOKUPS_MAX = 40;

const at = (iso: string) => { const s = Math.floor(Date.parse(iso) / 1000); return `<t:${s}:f> (<t:${s}:R>)`; };
const mention = (id: string) => `<@${id}>`;
const roleMention = (id: string) => `<@&${id}>`;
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

/** The server's team roles and members' roles for one run, each read at most once. Never throws. */
function guildReader(deps: AlertDeps, guildId: string, teams: Team[], until: number) {
  const ms = deps.roleMs ?? 8_000;
  let server: Promise<{ ok: boolean; roles: Map<number, string> }> | undefined, failed = false;
  const members = new Map<string, string[] | null>();
  return {
    roles: () => (server ??= within(ms, "reading the server's roles", deps.roles(guildId, teams)).catch((e: Error) => {
      deps.log(`redemptions: /redeemalert: ${e.message}`);
      return { ok: false, roles: new Map<number, string>() };
    }).then((r) => { failed = !r.ok; return r; })),
    rolesFailed: () => failed,
    /** A member's role ids. null: not read (Discord didn't say, or no more members are looked up this run). */
    async member(id: string): Promise<string[] | null> {
      const had = members.get(id);
      if (had !== undefined) return had;
      if (members.size >= LOOKUPS_MAX || deps.now().getTime() >= until) return null;
      let roles: string[] | null = null;
      try {
        const r = await within(ms, "reading a member", deps.dc("GET", `/guilds/${guildId}/members/${id}`));
        if (r.ok && Array.isArray(r.data.roles)) roles = r.data.roles.map(String);
      } catch (e) {
        deps.log(`redemptions: /redeemalert: couldn't read a member's roles: ${(e as Error).message}`);
      }
      members.set(id, roles);
      return roles;
    },
  };
}
type Guild = ReturnType<typeof guildReader>;

const teamRole = (teams: Team[], roles: Map<number, string>) => (abbr: string) => { const t = teams.find((x) => x.abbr === abbr); return t ? roles.get(t.id) : undefined; };

/** Holders tagged together. No `roles`: one holder, tagged as a member. */
type Tagged = { roles: string[]; holders: Holder[] };

/** Who is tagged for each unused holding: the roles of the team they manage, else the one team role they have. */
async function tagHolders(guild: Guild, teams: Team[], managers: readonly Manager[], holders: readonly Holder[]): Promise<Tagged[]> {
  const server = await guild.roles();
  const roleOf = teamRole(teams, server.roles), teamRoleIds = new Set(server.roles.values());
  const out = new Map<string, Tagged>();
  for (const h of holders) {
    const mine = managers.filter((m) => m.discordId === h.discordUserId);
    let roles = mine.flatMap((m) => m.teams.flatMap((t) => roleOf(t.abbr) ?? []));
    if (!mine.length && teamRoleIds.size) {
      const held = (await guild.member(h.discordUserId))?.filter((id) => teamRoleIds.has(id)) ?? [];
      // with several team roles, which team is theirs can't be told
      if (held.length === 1) roles = held;
    }
    const key = roles.join(" ") || h.discordUserId;
    const group = out.get(key) ?? { roles, holders: [] };
    group.holders.push(h);
    out.set(key, group);
  }
  return [...out.values()];
}

function unusedMessage(event: RedemptionEvent, tagged: readonly Tagged[], link: string): string[] {
  const all = tagged.flatMap((g) => g.holders).flatMap((h) => h.items);
  const general = all.find((i) => i.useBy.kind !== "reopened")?.useBy ?? all[0].useBy;
  const words = (h: Holder) => h.items.map((i) => `${i.left} × ${literal(i.label)}${i.useBy.kind === "reopened" && general.kind !== "reopened" ? " (unlocked or refunded after the use-by: no new date)" : ""}`).join(", ");
  return [
    `⏰ **${literal(event.title)}** · unused redeemed items`,
    deadline(general),
    `Use them with \`/redeem use\` or on the site: <${link}>`,
    // a team's holders stay one piece, so a split message doesn't part them from their tag
    ...tagged.map((g) => {
      const who = g.roles.length ? g.roles.map(roleMention).join(" ") : mention(g.holders[0].discordUserId);
      return g.holders.length === 1 ? `• ${who}: ${words(g.holders[0])}` : [`• ${who}:`, ...g.holders.map((h) => `   ◦ ${words(h)}`)].join("\n");
    }),
  ];
}

/** Who the not-redeemed message names, team by team. */
type Missing = {
  /** Tagged: team roles, and members of teams with no role. */
  roles: string[]; users: string[];
  /** Haven't redeemed, but have neither a role nor a linked Discord. */
  names: string[];
  /** Can't be checked: tagged by team role, or only named. */
  maybe: string[]; unchecked: string[];
  /** Pick holders whose own roles couldn't be read. */
  unread: number;
};

/** Settles what it can of the teams tied to no site account (a pick holder with the team's role is its redemption), then says how each
 *  team left over is named. Never throws: what Discord doesn't say is left unsettled. */
async function whoIsMissing(deps: AlertDeps, guild: Guild, teams: Team[], status: RedemptionStatus, until: number): Promise<Missing> {
  const roleOf = teamRole(teams, (await guild.roles()).roles);
  const held = new Set<string>();
  const settled = (m: Manager) => m.teams.some((t) => held.has(roleOf(t.abbr) ?? ""));
  const open = () => status.unmatched.filter((m) => !settled(m) && m.teams.some((t) => roleOf(t.abbr)));
  let unread = 0;
  for (let i = 0; i < status.others.length && open().length; i++) {
    if (i >= LOOKUPS_MAX || deps.now().getTime() >= until) { unread += status.others.length - i; break; }
    const roles = await guild.member(status.others[i]);
    if (roles) for (const id of roles) held.add(id);
    else unread++;
  }
  const out: Missing = { roles: [], users: [], names: [], maybe: [], unchecked: [], unread };
  const add = (list: string[], value: string) => { if (!list.includes(value)) list.push(value); };
  for (const m of status.notRedeemed) {
    for (const t of m.teams) {
      const role = roleOf(t.abbr);
      if (role) add(out.roles, role);
      else if (m.discordId) add(out.users, m.discordId);
      else add(out.names, t.name);
    }
  }
  for (const m of status.unmatched.filter((x) => !settled(x))) {
    for (const t of m.teams) {
      const role = roleOf(t.abbr);
      if (role) add(out.maybe, role);
      else add(out.unchecked, t.name);
    }
  }
  // a holder who couldn't be read only matters while a team with a role is still unsettled
  if (!out.maybe.length) out.unread = 0;
  return out;
}

const tens = (tags: string[]) => Array.from({ length: Math.ceil(tags.length / 10) }, (_, i) => tags.slice(i * 10, i * 10 + 10).join(" "));

function notRedeemedMessage(event: RedemptionEvent, missing: Missing, link: string): string[] {
  const names = (list: string[]) => list.map((n) => `• ${literal(n)}`);
  const sure = missing.roles.length + missing.users.length + missing.names.length;
  // an advance deadline closes picking with its use-by (Nick: picks and uses expire at the same deadline)
  const close = closeTime(event);
  return [
    `📣 **${literal(event.title)}** · ${sure ? "you haven't redeemed yet" : "redemption check"}`,
    `Redeem by ${close ? at(close) : advanceWords(event)}: \`/redeem pick\` or the site: <${link}>`,
    ...tens([...missing.roles.map(roleMention), ...missing.users.map(mention)]),
    ...(missing.names.length ? ["Not redeemed and not tagged (link Discord on the site to be tagged):", ...names(missing.names)] : []),
    ...(missing.maybe.length ? ["These couldn't be checked: connect your EA account on the site so they can be.",
      // the note is on every line, so it stays with its tags when the message is split
      ...tens(missing.maybe.map(roleMention)).map((line) => `${line} (if you've already redeemed, ignore this)`)] : []),
    ...(missing.unchecked.length ? ["These couldn't be matched to a site account, so their redemption can't be checked: connect your EA account on the site.", ...names(missing.unchecked)] : []),
  ];
}

type Alert = { name: string; parts: string[]; /** What this message tags. */ roles: string[]; users: string[]; /** Said after the tags in the reply. */ more: string };

/** Why Discord didn't take a post. */
function refusal(status: number, channel: string): string {
  if (status === 404) return `<#${channel}> is gone: run /redemptionchannels`;
  if (status === 403) return `the bot can't send messages in <#${channel}>`;
  if (status === 429) return "Discord is rate limiting the bot, so try again in a few minutes";
  if (status === 0) return `Discord didn't answer, so that post may or may not be in <#${channel}>: check before running it again`;
  if (status >= 500) return `Discord had an error (${status}), so that post may or may not be in <#${channel}>: check before running it again`;
  return `Discord said ${status}`;
}

const tagsIn = (alert: Alert, part: string) => ({ roles: alert.roles.filter((id) => part.includes(roleMention(id))), users: alert.users.filter((id) => part.includes(mention(id))) });

/** Posts the alerts in order and stops at the first post that fails. Returns the reply's lines. */
async function post(deps: AlertDeps, channel: string, alerts: readonly Alert[], until: number): Promise<string[]> {
  const done: string[] = [];
  const said = (a: Alert) => {
    const tags = [a.roles.length ? count(a.roles.length, "team role") : "", a.users.length ? count(a.users.length, "member") : ""].filter(Boolean).join(" and ");
    return `${a.name}: tagged ${tags || "nobody"}${a.more}`;
  };
  for (let n = 0; n < alerts.length; n++) {
    const alert = alerts[n], reached = new Set<string>();
    for (let i = 0; i < alert.parts.length; i++) {
      const part = alert.parts[i], { roles, users } = tagsIn(alert, part);
      let status: number | null = null, why = "";
      if (deps.now().getTime() >= until) why = "that took too long";
      else {
        try {
          const r = await deps.dc("POST", `/channels/${channel}/messages`, { content: part, allowed_mentions: { parse: [], roles, users } });
          if (!r.ok) status = r.status;
        } catch (e) {
          deps.log(`redemptions: /redeemalert post failed: ${(e as Error).message}`);
          status = 0;
        }
        if (status != null) why = refusal(status, channel);
      }
      if (!why) { for (const id of [...roles, ...users]) reached.add(id); continue; }
      deps.log(`redemptions: /redeemalert stopped (${why})`);
      return [
        `⚠️ Not everything was posted: ${why}.`,
        done.length ? `Posted in <#${channel}>:\n${done.map((d) => `• ${d}`).join("\n")}` : i ? "" : "Nothing is confirmed as posted.",
        i ? `• ${alert.name}: only ${i} of ${alert.parts.length} parts went out (${reached.size} of ${alert.roles.length + alert.users.length} tags sent).` : "",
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
  let channel: string, event: RedemptionEvent, status: RedemptionStatus, link: string, guildId: string, teams: Team[], managers: Manager[];
  /** The synced league is past an advance deadline that isn't stamped yet. */
  let advanced: boolean;
  try {
    const read = await within(deps.readMs ?? 30_000, "reading the league", (async () => {
      const ch = await deps.channels(leagueId);
      if (!ch) return "There are no Redemption channels in this server yet, so nothing was posted. Run /redemptionchannels first.";
      const found = await deps.event(leagueId, eventId);
      if (!found) return "That event doesn't exist any more. Nothing was posted.";
      if (!isPublished(found)) return `**${literal(found.title)}** is a draft, so nothing was posted. Publish it first (/redemptionupdate).`;
      const [picks, uses, people] = await Promise.all([deps.picks(leagueId, eventId), deps.uses(leagueId, eventId), deps.people(leagueId, ch.slug)]);
      if (found.kind === "wheel" && weekHeld(found, people.season) === "unknown") throw new Error("couldn't read which week the league is in");
      const held = hasAdvance(found) && found.useBy == null ? weekHeld(found, people.season, deps.now()) : null;
      if (held === "unknown") throw new Error(`couldn't read the league data, which says whether ${advanceWords(found)} has happened`);
      return { ch, found, advanced: held === "passed", teams: people.teams, managers: people.managers, status: redemptionStatus(found, picks, uses, people.managers, deps.now(), people.season) };
    })());
    if (typeof read === "string") return read;
    ({ status, teams, managers, advanced } = read);
    event = read.found;
    channel = read.ch.cfg.logChannelId;
    guildId = read.ch.cfg.guildId;
    link = `${deps.base}/l/${read.ch.slug}/redeem`;
  } catch (e) {
    const why = (e as Error).message;
    deps.log(`redemptions: /redeemalert: ${why}`);
    // the database's own errors already end "Try again in a minute."
    return `Nothing was posted: ${why.replace(/\.$/, "")}.${/try again/i.test(why) ? "" : " Try again in a minute."}`;
  }

  const alerts: Alert[] = [], skipped: string[] = [], notes: string[] = [];
  const guild = guildReader(deps, guildId, teams, started + LOOKUP_MS);
  // The not-redeemed message is worked out first, so its lookups come first within the run's limit (they decide who is asked to redeem);
  // the unused items' message still goes in front of it.
  const now = deps.now(), cant = status.unmatched.length;
  if (status.wheel) skipped.push("No not-redeemed message: a wheel's rewards are given by an admin, so nobody has to redeem.");
  else if (eventPhase(event, now) === "upcoming") skipped.push(`No not-redeemed message: picking hasn't opened yet (it opens ${at(event.opensAt)}).`);
  else if (eventPhase(event, now) === "closed" || isExpired(event.useBy, now) || advanced) skipped.push(`No not-redeemed message: picking has closed, so nobody can redeem any more (${count(status.notRedeemed.length, "manager")} without a pick${cant ? `, ${cant} that couldn't be checked` : ""}).`);
  else {
    const missing = status.notRedeemed.length || cant ? await whoIsMissing(deps, guild, teams, status, started + LOOKUP_MS) : null;
    if (!missing || !(missing.roles.length + missing.users.length + missing.names.length + missing.maybe.length + missing.unchecked.length)) {
      skipped.push("No not-redeemed message: every manager has redeemed.");
    } else {
      alerts.push({
        name: "Not redeemed", parts: splitMessages(notRedeemedMessage(event, missing, link)), roles: [...missing.roles, ...missing.maybe], users: missing.users,
        more: [
          missing.names.length ? `, named ${missing.names.length} by team (no linked Discord)` : "",
          missing.maybe.length ? `, ${count(missing.maybe.length, "team")} of those told to ignore it if already redeemed` : "",
          missing.unchecked.length ? `, listed ${missing.unchecked.length} that couldn't be checked` : "",
        ].join(""),
      });
      if (missing.unread) notes.push(`Couldn't check the roles of ${count(missing.unread, "pick holder")}, so a team that couldn't be checked may have redeemed.`);
    }
  }

  if (status.unused.length) {
    const tagged = await tagHolders(guild, teams, managers, status.unused);
    alerts.unshift({
      name: "Unused items", parts: splitMessages(unusedMessage(event, tagged, link)),
      roles: [...new Set(tagged.flatMap((g) => g.roles))], users: tagged.filter((g) => !g.roles.length).map((g) => g.holders[0].discordUserId), more: "",
    });
  } else skipped.unshift("No unused-items message: nobody holds an item from this event that can still be used.");
  if (alerts.length && guild.rolesFailed()) notes.unshift("The server's team roles couldn't be read, so members were tagged instead.");

  const posted = alerts.length ? await post(deps, channel, alerts, started + POST_MS) : ["Nothing was posted."];
  return [`**${literal(event.title)}**`, ...posted, ...skipped, ...notes].join("\n").slice(0, 1990);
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
