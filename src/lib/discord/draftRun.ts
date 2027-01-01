// The Draft channels' one job (Nick, 2026-12-31): bring Discord up to date with leagues.settings.draft. It posts or edits
// the #draft post, tags members with the draft time, keeps the server event, sends the reminders, keeps the #draftskips
// board, and posts each user team's class in #draftrecap and clears the draft for the next one. Run after every sync, by
// the 5-minute cron, after a button press or an admin's change, and by /draftchannels and /draftsync.
// Every step does only what isn't done yet, so running it again is safe.
//
// The classes go out only for /draftsync (Nick, 2026-12-31). Any other run that sees the whole class holds it and leaves
// that draft as it is; the cron only finishes a recap /draftsync started.
//
// Nothing is sent twice: a message is claimed in the settings before it goes out, and when Discord's answer isn't known
// it is looked for in the channel before it is ever sent again. A failing step stops only itself.
import { boardText, buildBoard, type Board } from "../draft/board";
import {
  classArrived, clearPage, draftOver, draftYearFor, hashOf, hasRoster, hasStarted, readDraft, reminderDue, reminderLabel, rookieBase, settingsOf, timesLine, whenET,
  type DraftState, type Slot,
} from "../draft/state";
import type { TxEvent } from "../league/history";
import type { PickLedger } from "../league/picks";
import type { LeagueData, Team } from "../league/types";
import { readActivity, userRunTeam } from "./activity";
import { hexColor, type FileUpload } from "./api";
import { leagueMemberRoleOf } from "./changes";
import { matchTeamRoles } from "./gameChannels";
import { discordOf, type LinkedLeague } from "./links";
import { newestClass, rookiesEmbed } from "./rookies";

export type DcReply = { ok: boolean; status: number; data: unknown };

/** Everything the draft feature reaches outside itself for (the tests swap all of it). */
export type DraftDeps = {
  dc(method: string, path: string, body?: unknown, files?: FileUpload[]): Promise<DcReply>;
  botId(): Promise<string | null>;
  /** Throws when the league can't be read; null: no such league. */
  league(slug: string): Promise<LinkedLeague | null>;
  update(leagueId: string, mutate: (s: Record<string, unknown>) => Record<string, unknown> | null): Promise<{ ok: boolean; error?: string }>;
  data(slug: string): Promise<LeagueData | null>;
  /** The league's transaction log, or null when it can't be read. */
  history: (slug: string) => Promise<TxEvent[] | null>;
  /** null: the pick tracker can't be trusted right now. */
  ledger(slug: string, d: LeagueData, settings: Record<string, unknown>): Promise<PickLedger | null>;
  /** The teams (abbreviations) this Discord user runs by their linked site account; throws when it can't be checked. */
  linked(leagueId: string, discordId: string): Promise<string[]>;
  lock<T>(leagueId: string, busy: T, fn: () => Promise<T>, unread: T): Promise<T>;
  draw(board: Board, leagueName: string, when: string): Promise<FileUpload[]>;
  emojis(): Promise<void>;
  wait(ms: number): Promise<void>;
  now(): number;
  appUrl: string;
};

export type RunFrom = "sync" | "cron" | "admin" | "button" | "draftsync";
export type RunOptions = { from: RunFrom; endsAt?: number };
/** `done`: the steps of the last pass that had no failure. */
export type RunResult = { notes: string[]; failed: boolean; busy?: boolean; done?: string[] };

/** How long after a failure the 5-minute cron keeps trying; a sync or a command tries again whenever it runs. */
export const RETRY_MS = 2 * 60 * 60_000;
const DEFAULT_RUN_MS = 60_000;

type Msg = { id: string; content?: string; timestamp?: string; author?: { id: string } };
type Role = { id: string; name: string };

/** Discord said no, so nothing happened. No answer, a 408 or a 5xx may have gone through. */
const refused = (r: DcReply) => r.status >= 400 && r.status < 500 && r.status !== 408;
const why = (r: DcReply) => (r.status === 403 ? "the bot doesn't have permission there" : r.status === 404 ? "it isn't there any more" : r.status ? `Discord said ${r.status}` : "Discord didn't answer");
const idOf = (r: DcReply) => String((r.data as { id?: unknown } | null)?.id ?? "");
const unix = (iso: string) => Math.floor(Date.parse(iso) / 1000);

/** Changes the draft state on a fresh read of the settings. `fn` returning false leaves them alone. */
export async function patchDraft(deps: Pick<DraftDeps, "update">, leagueId: string, fn: (st: DraftState, settings: Record<string, unknown>) => boolean | void): Promise<{ saved: boolean; applied: boolean; st: DraftState }> {
  let applied = false;
  let st: DraftState = {};
  const r = await deps.update(leagueId, (s) => {
    st = structuredClone(readDraft(s) ?? {});
    applied = fn(st, s) !== false;
    if (!applied) return null;
    s.draft = st;
    return s;
  }).catch((e: Error) => ({ ok: false, error: e.message }));
  if (!r.ok) console.error("draft: settings not saved", leagueId, r.error);
  return { saved: r.ok, applied: r.ok && applied, st };
}

type Ctx = {
  deps: DraftDeps;
  lg: LinkedLeague;
  guildId: string;
  data: LeagueData | null;
  from: RunFrom;
  notes: string[];
  failed: boolean;
  over(): boolean;
  call(method: string, path: string, body?: unknown, files?: FileUpload[]): Promise<DcReply>;
  /** The state as it is now; null when it can't be read. */
  state(): Promise<DraftState | null>;
  patch(fn: (st: DraftState) => boolean | void): ReturnType<typeof patchDraft>;
  roles(): Promise<Role[] | null>;
  fail(note: string): void;
  /** How many failures so far, and the steps of the last pass that had none. */
  fails: number;
  done: Set<string>;
};

type SlotIo = {
  get(st: DraftState): Slot | undefined;
  /** Writes the slot (undefined: nothing sent). False when the step no longer applies (the date changed meanwhile). */
  set(st: DraftState, v: Slot | undefined): boolean | void;
};
type Sent = { ok: true; fresh: boolean } | { ok: false; status?: number };

/** Posts a message at most once, keeping its id in `io`. `isIt` recognises it among the channel's latest messages. */
async function postOnce(ctx: Ctx, o: { channel: string; io: SlotIo; key: string; what: string; body: object; files?: () => Promise<FileUpload[]>; isIt(m: Msg): boolean }): Promise<Sent> {
  const st = await ctx.state();
  if (!st) { ctx.fail(`Couldn't read the league's settings, so ${o.what} wasn't sent.`); return { ok: false }; }
  const slot = o.io.get(st);
  if (slot?.id) return { ok: true, fresh: false };
  if (slot?.pending) {
    // sent before, or about to be: the answer never came back, so look for it
    const [list, me] = await Promise.all([ctx.call("GET", `/channels/${o.channel}/messages?limit=100`), ctx.deps.botId().catch(() => null)]);
    if (list.status === 404) {
      await ctx.patch((s) => o.io.set(s, undefined));
      ctx.fail(`Couldn't post ${o.what}: the channel isn't there any more (run /draftchannels).`);
      return { ok: false, status: 404 };
    }
    if (!list.ok || !Array.isArray(list.data) || !me) { ctx.fail(`Couldn't check whether ${o.what} was already posted: ${why(list)}.`); return { ok: false, status: list.status }; }
    const since = Date.parse(slot.pending) - 60_000;
    const found = (list.data as Msg[]).find((m) => m.author?.id === me && !(m.timestamp && Date.parse(m.timestamp) < since) && o.isIt(m));
    if (found) {
      const r = await ctx.patch((s) => o.io.set(s, { id: found.id }));
      if (!r.applied) { ctx.fail(`Couldn't record ${o.what}.`); return { ok: false }; }
      return { ok: true, fresh: false };
    }
  }
  let files: FileUpload[] | undefined;
  if (o.files) {
    try { files = await o.files(); }
    catch (e) { console.error("draft picture", ctx.lg.slug, e); ctx.fail(`Couldn't draw ${o.what}.`); return { ok: false }; }
  }
  const pending = slot?.pending ?? new Date(ctx.deps.now()).toISOString();
  const claim = await ctx.patch((s) => o.io.set(s, { pending }));
  if (!claim.saved) { ctx.fail(`Couldn't save the league's settings, so ${o.what} wasn't sent.`); return { ok: false }; }
  if (!claim.applied) return { ok: false }; // changed meanwhile: the next run does it as it is now
  // the nonce makes Discord itself drop a repeat sent within a few minutes
  const nonce = `dr${hashOf(`${ctx.lg.slug}|${o.key}`)}${unix(pending)}`.slice(0, 25);
  const r = await ctx.call("POST", `/channels/${o.channel}/messages`, { ...o.body, nonce, enforce_nonce: true }, files);
  if (r.ok) {
    const done = await ctx.patch((s) => o.io.set(s, { id: idOf(r) }));
    if (!done.applied) { ctx.fail(`Posted ${o.what}, but couldn't record it.`); return { ok: false }; }
    return { ok: true, fresh: true };
  }
  if (refused(r)) await ctx.patch((s) => o.io.set(s, undefined));
  ctx.fail(`Couldn't post ${o.what}: ${why(r)}.`);
  return { ok: false, status: r.status };
}

/** The role to tag (null: nobody is tagged), or undefined when the server's roles can't be read. */
async function tagRole(ctx: Ctx, st: DraftState): Promise<string | null | undefined> {
  const { tag } = settingsOf(st);
  if (tag === "none") return null;
  const roles = await ctx.roles();
  if (!roles) return undefined;
  if (tag) {
    if (roles.some((r) => r.id === tag)) return tag;
    ctx.notes.push("The role picked to be tagged isn't in the server any more, so the LeagueMember role is tagged.");
  }
  const member = leagueMemberRoleOf(roles, ctx.guildId);
  if (!member) ctx.notes.push("The server has no LeagueMember role, so nobody was tagged.");
  return member;
}
const mention = (role: string | null) => (role ? `<@&${role}> ` : "");
const tagging = (role: string | null) => ({ allowed_mentions: { parse: [] as string[], roles: role ? [role] : [] } });
const quiet = { allowed_mentions: { parse: [] as string[] } };

export const buttonId = (a: "in" | "out", slug: string, seq: number) => `dr|${a}|${slug}|${seq}`;
/** Attending / Missing: only once there is a date. */
const buttons = (st: DraftState, slug: string) => (st.at ? [{ type: 1, components: [
  { type: 2, style: 3, label: "Attending", custom_id: buttonId("in", slug, st.seq ?? 0) },
  { type: 2, style: 4, label: "Missing", custom_id: buttonId("out", slug, st.seq ?? 0) },
] }] : []);

const postHead = (year: number) => `**${year} draft**:`;
export function draftPostText(st: DraftState): string {
  const { times, attend } = settingsOf(st);
  const rounds = `Time per pick: ${timesLine(times)}`;
  if (!st.at) {
    return [`${postHead(st.year!)} the date isn't set yet.`, rounds, "The Attending and Missing buttons appear here once an admin sets the date."].join("\n");
  }
  return [
    `${postHead(st.year!)} **${whenET(st.at)}** (your time: <t:${unix(st.at)}:f>).`,
    rounds,
    `Press **Attending** or **Missing** below. No answer counts as ${attend ? "attending" : "missing"}; if you're missing, your picks are simmed. You can change your answer until the draft starts.`,
  ].join("\n");
}

/** The post and the board are kept up once /draftchannels has run for this draft, or a date is set. */
const shown = (st: DraftState) => Boolean(st.open || st.at);

// ---------- the #draft post (it never tags: the tag is its own line) ----------

async function syncPost(ctx: Ctx): Promise<void> {
  const st = await ctx.state();
  if (!st?.draftId || !st.year || !shown(st)) return;
  const channel = st.draftId, seq = st.seq ?? 0, year = st.year;
  const content = draftPostText(st);
  const components = buttons(st, ctx.lg.slug);
  const hash = hashOf(JSON.stringify([content, components]));
  if (st.post?.id) {
    const path = `/channels/${channel}/messages/${st.post.id}`;
    const there = await ctx.call("GET", path);
    let gone = there.status === 404;
    if (there.ok && st.post.hash !== hash) {
      const r = await ctx.call("PATCH", path, { content, components, ...quiet });
      if (r.ok) await ctx.patch((s) => { if (s.post?.id !== st.post!.id) return false; s.post!.hash = hash; });
      else if (r.status === 404) gone = true;
      else ctx.fail(`Couldn't edit the draft post: ${why(r)}.`);
    } else if (!there.ok && !gone) ctx.fail(`Couldn't check the draft post: ${why(there)}.`);
    if (!gone) return;
    if (!(await ctx.patch((s) => { if (s.post?.id !== st.post!.id) return false; delete s.post; })).applied) return ctx.fail("Couldn't record that the draft post was deleted.");
  }
  const sent = await postOnce(ctx, {
    channel, key: `post|${seq}|${year}`, what: "the draft post",
    body: { content, components, ...quiet },
    io: { get: (s) => s.post, set: (s, v) => { if ((s.seq ?? 0) !== seq) return false; s.post = v; } },
    isIt: (m) => Boolean(m.content?.startsWith(postHead(year))),
  });
  if (!sent.ok) return;
  if (sent.fresh) await ctx.patch((s) => { if (!s.post) return false; s.post.hash = hash; });
  else await syncPost(ctx); // found again: it may show older text, and with no hash it is edited now
}

/** The line that tags members with the draft time: the first one, and again after a change of date. */
async function announce(ctx: Ctx): Promise<void> {
  const st = await ctx.state();
  if (!st?.draftId || !st.at || !st.year) return;
  const at = st.at;
  // they know this time already, and no line with another time has gone out since
  if (st.told === at && (!st.line || st.line.at === at)) return;
  if (hasStarted(st, ctx.deps.now())) return;
  const role = await tagRole(ctx, st);
  if (role === undefined) return ctx.fail("Couldn't read the server's roles, so the draft time wasn't announced.");
  const first = !st.told;
  const core = first ? `draft is set: **${whenET(at)}**` : `New draft time: **${whenET(at)}**`;
  const rest = first ? "Say whether you can make it with the buttons on the draft post." : "Answers so far are kept.";
  const sent = await postOnce(ctx, {
    channel: st.draftId, key: `line|${at}|${st.toldAt ?? ""}`, what: first ? "the draft time" : "the new draft time",
    body: { content: `${mention(role)}${first ? `The ${st.year} ` : ""}${core} (<t:${unix(at)}:R>). ${rest}`, ...tagging(role) },
    io: {
      get: (s) => (s.line?.at === at ? s.line : undefined),
      set: (s, v) => { if (s.at !== at) return false; s.line = { ...v, at }; },
    },
    isIt: (m) => Boolean(m.content?.includes(core)),
  });
  if (sent.ok) await ctx.patch((s) => { if (s.at !== at || s.told === at) return false; s.told = at; s.toldAt = new Date(ctx.deps.now()).toISOString(); s.toldQuiet = role === null; });
}

// ---------- the event on members' calendars ----------

type Ev = { id: string; name?: string; creator_id?: string; scheduled_start_time?: string };
const EVENT_HOURS = 3;

async function syncEvent(ctx: Ctx, again = true): Promise<void> {
  const st = await ctx.state();
  if (!st) return;
  const events = `/guilds/${ctx.guildId}/scheduled-events`;
  const at = st.at, now = ctx.deps.now();
  const clear = (id?: string) => ctx.patch((s) => { if (s.event?.id !== id) return false; delete s.event; });
  const name = `${ctx.lg.name} ${st.year} draft`.slice(0, 100);
  const denied = (r: DcReply) => (r.status === 403 ? "the bot needs the Create Events permission (Server Settings, Roles, the bot's role)" : why(r));
  // one that was sent for and never answered: look for it first
  if (st.event?.pending && !st.event.id) {
    const [list, me] = await Promise.all([ctx.call("GET", events), ctx.deps.botId().catch(() => null)]);
    if (!list.ok || !Array.isArray(list.data) || !me) return ctx.fail(`Couldn't check whether the calendar event was made: ${denied(list)}.`);
    const found = (list.data as Ev[]).find((e) => e.creator_id === me && e.name === name);
    if (found) {
      const r = await ctx.patch((s) => { s.event = { id: found.id, at: new Date(found.scheduled_start_time || at || now).toISOString() }; });
      if (!r.applied) return ctx.fail("Couldn't record the calendar event.");
      if (again) await syncEvent(ctx, false); // move or remove it if something has changed since
      return;
    }
  }
  if (!settingsOf(st).event) {
    // switched off: the one still to come is taken off the calendar
    if (st.event?.id && st.event.at && Date.parse(st.event.at) > now) {
      const r = await ctx.call("DELETE", `${events}/${st.event.id}`);
      if (!r.ok && r.status !== 404) return ctx.fail(`Couldn't remove the draft's calendar event: ${why(r)}.`);
      await clear(st.event.id);
    } else if (st.event?.pending) await ctx.patch((s) => { if (!s.event?.pending) return false; delete s.event; });
    return;
  }
  if (!st.draftId || !at || !st.year || Date.parse(at) <= now) return;
  const times = { scheduled_start_time: at, scheduled_end_time: new Date(Date.parse(at) + EVENT_HOURS * 3600_000).toISOString() };
  let ev = st.event;
  if (ev?.id) {
    let gone = false;
    if (ev.at !== at) {
      const r = await ctx.call("PATCH", `${events}/${ev.id}`, { name, ...times });
      if (r.ok) { await ctx.patch((s) => { if (s.event?.id !== ev!.id) return false; s.event!.at = at; }); return; }
      // one that has already started can't be moved: a new one is made
      if (r.status === 404 || (r.status === 400 && ev.at && Date.parse(ev.at) <= now)) gone = true;
      else return ctx.fail(`Couldn't move the draft's calendar event: ${denied(r)}.`);
    } else {
      const r = await ctx.call("GET", `${events}/${ev.id}`);
      if (r.status === 404) gone = true;
      else if (!r.ok) return ctx.fail(`Couldn't check the draft's calendar event: ${denied(r)}.`);
    }
    if (!gone) return;
    if (!(await clear(ev.id)).applied) return ctx.fail("Couldn't record that the calendar event was removed.");
    ev = undefined;
  }
  const claim = await ctx.patch((s) => { if (s.at !== at) return false; s.event = { pending: ev?.pending ?? new Date(now).toISOString() }; });
  if (!claim.applied) return claim.saved ? undefined : ctx.fail("Couldn't save the league's settings, so no calendar event was made.");
  const r = await ctx.call("POST", events, {
    name, privacy_level: 2, entity_type: 3, entity_metadata: { location: "Madden (see #draft)" }, ...times,
    description: "Say whether you can make it with the Attending and Missing buttons in #draft.",
  });
  if (r.ok) {
    const done = await ctx.patch((s) => { s.event = { id: idOf(r), at }; });
    if (!done.applied) ctx.fail("Made the calendar event, but couldn't record it.");
    return;
  }
  if (refused(r)) await ctx.patch((s) => { if (s.event?.id) return false; delete s.event; });
  ctx.fail(`Couldn't make the draft's calendar event: ${denied(r)}.`);
}

// ---------- answers, reminders ----------

/** Takes back the answers of teams whose user has changed: they go back to no answer. Anything that can't be checked stays. */
async function pruneAnswers(ctx: Ctx): Promise<void> {
  const st = await ctx.state();
  if (!st?.answers || !ctx.data) return;
  const { attend } = settingsOf(st);
  const roles = await ctx.roles();
  const teamRole = roles ? matchTeamRoles(roles, ctx.data.teams) : null;
  const drop: [string, string][] = [];
  for (const [teamId, ans] of Object.entries(st.answers)) {
    const t = ctx.data.teams.find((x) => String(x.id) === teamId);
    if (!t || (t.user || "").trim().toLowerCase() !== ans.ea) { drop.push([teamId, ans.t]); continue; }
    // only an answer that skips picks (or, with no answer counting as missing, one that keeps them) is worth a lookup
    // (and never on a button press: a lookup per team would slow every press down)
    if (ans.a === (attend ? "in" : "out") || ctx.from === "button") continue;
    const m = await ctx.call("GET", `/guilds/${ctx.guildId}/members/${ans.u}`);
    if (m.status === 404) { drop.push([teamId, ans.t]); continue; }
    if (!m.ok || !teamRole) continue;
    const role = teamRole.get(t.id);
    if (role && (m.data as { roles?: string[] }).roles?.includes(role)) continue;
    try {
      if (!(await ctx.deps.linked(ctx.lg.id, ans.u)).some((a) => a.toLowerCase() === t.abbr.toLowerCase())) drop.push([teamId, ans.t]);
    } catch (e) { console.error("draft: couldn't check an answer's account", ctx.lg.slug, (e as Error).message); }
  }
  if (!drop.length) return;
  await ctx.patch((s) => {
    for (const [id, t] of drop) if (s.answers?.[id]?.t === t) delete s.answers[id];
    s.rev = (s.rev ?? 0) + 1;
  });
}

function reminderText(ctx: Ctx, st: DraftState, role: string | null, core: string): string {
  const out = Object.values(st.answers ?? {}).filter((a) => a.a === "out").map((a) => `<@${a.u}> (${a.abbr})`);
  const lines = [`${mention(role)}${core} (${whenET(st.at!)}).`, out.length ? `Missing, so their picks are simmed: ${out.join(", ")}` : "Nobody has said they'll miss it."];
  if (!settingsOf(st).attend && ctx.data) {
    const act = readActivity(ctx.lg);
    const silent = ctx.data.teams.filter((t) => userRunTeam(act, ctx.data!, t) && !st.answers?.[String(t.id)]).map((t) => t.abbr);
    if (silent.length) lines.push(`No answer, which counts as missing: ${silent.join(", ")}`);
  }
  lines.push("You can change your answer on the draft post until it starts.");
  return lines.join("\n").slice(0, 2000);
}

async function sendReminders(ctx: Ctx): Promise<void> {
  const first = await ctx.state();
  if (!first?.draftId || !first.at || !first.year) return;
  const at = first.at, channel = first.draftId;
  for (const min of [...settingsOf(first).reminders].sort((a, b) => b - a)) {
    const st = await ctx.state();
    if (!st || st.at !== at) return;
    if (!reminderDue(st, min, ctx.deps.now())) continue;
    const role = await tagRole(ctx, st);
    if (role === undefined) return ctx.fail("Couldn't read the server's roles, so the reminder wasn't sent.");
    const core = `${reminderLabel(min)}: the ${st.year} draft starts <t:${unix(at)}:R>`;
    await postOnce(ctx, {
      channel, key: `rem|${min}|${at}`, what: `the ${reminderLabel(min)}`,
      body: { content: reminderText(ctx, st, role, core), ...tagging(role) },
      io: {
        get: (s) => (s.rem?.[String(min)]?.at === at ? s.rem[String(min)] : undefined),
        set: (s, v) => { if (s.at !== at || (v?.pending && hasStarted(s, ctx.deps.now()))) return false; s.rem = { ...s.rem, [String(min)]: { ...v, at } }; },
      },
      isIt: (m) => Boolean(m.content?.includes(core)),
    });
  }
}

// ---------- #draftskips ----------

const boardHead = (year: number) => `**${year} draft board**`;

async function syncBoard(ctx: Ctx, again = true): Promise<void> {
  const st = await ctx.state();
  const d = ctx.data;
  if (!st?.skipsId || !d || !st.year || !shown(st)) return;
  const year = st.year, channel = st.skipsId;
  const ledger = await ctx.deps.ledger(ctx.lg.slug, d, ctx.lg.settings).catch((e: Error) => { console.error("draft pick ledger", ctx.lg.slug, e.message); return null; });
  const board = buildBoard(d, { year, ledger, state: st, activity: readActivity(ctx.lg) });
  const when = st.at ? whenET(st.at) : "";
  const hash = hashOf(`${boardText(board)}|${when}|${ctx.lg.name}`);
  const content = `${boardHead(year)}: every pick in order, round by round. It changes with answers and admin fixes.`;
  const embeds = board.rounds.map((_, i) => ({ color: hexColor("#ffd54a"), image: { url: `attachment://draftboard-r${i + 1}.png` } }));
  const files = () => ctx.deps.draw(board, ctx.lg.name, when);
  if (board.trackerDown) ctx.fail("Couldn't read the pick tracker, so trades aren't shown on the draft board yet.");
  if (st.chart?.id) {
    const path = `/channels/${channel}/messages/${st.chart.id}`;
    const there = await ctx.call("GET", path);
    let gone = there.status === 404;
    if (there.ok && st.chart.hash !== hash) {
      // a board without the trades must not replace one that had them
      if (board.trackerDown) return;
      let drawn: FileUpload[];
      try { drawn = await files(); }
      catch (e) { console.error("draft picture", ctx.lg.slug, e); return ctx.fail("Couldn't draw the draft board."); }
      const r = await ctx.call("PATCH", path, { content, embeds, ...quiet }, drawn);
      if (r.ok) await ctx.patch((s) => { if (s.chart?.id !== st.chart!.id) return false; s.chart!.hash = hash; });
      else if (r.status === 404) gone = true;
      else ctx.fail(`Couldn't update the draft board: ${why(r)}.`);
    } else if (!there.ok && !gone) ctx.fail(`Couldn't check the draft board: ${why(there)}.`);
    if (!gone) return;
    if (!(await ctx.patch((s) => { if (s.chart?.id !== st.chart!.id) return false; delete s.chart; })).applied) return ctx.fail("Couldn't record that the draft board was deleted.");
  }
  const seq = st.seq ?? 0;
  const sent = await postOnce(ctx, {
    channel, key: `board|${seq}|${year}`, what: "the draft board", files,
    body: { content, embeds, ...quiet },
    io: { get: (s) => s.chart, set: (s, v) => { if ((s.seq ?? 0) !== seq) return false; s.chart = v; } },
    isIt: (m) => Boolean(m.content?.startsWith(boardHead(year))),
  });
  if (!sent.ok) return;
  if (sent.fresh) await ctx.patch((s) => { if (!s.chart) return false; s.chart.hash = hash; });
  else if (again) await syncBoard(ctx, false);
}

// ---------- the draft class ----------

export const recapLine = (t: Team, year: number) => `**${t.city} ${t.name}**: your ${year} draft class.`;

async function sendRecap(ctx: Ctx): Promise<void> {
  const d = ctx.data!;
  let st = await ctx.state();
  if (!st?.base) return;
  const ea = rookieBase(d);
  // an unfinished recap is finished as it was started, whatever a later sync says: no team is posted twice
  if (!st.recap) {
    if (!st.held) return;
    const act = readActivity(ctx.lg);
    const todo = d.teams.filter((t) => userRunTeam(act, d, t)).map((t) => t.id);
    const made = await ctx.patch((s) => {
      // as it is now: /draft set may just have made it the earlier draft's (it takes no lock)
      const now = s.held;
      if (s.recap || !now) return false;
      s.recap = { ea: now.ea, todo, posts: {}, ...(now.apart ? { apart: now.year } : { at: s.at }) };
      delete s.held;
      // set before anything is sent: a run that is cut off is still finished by the cron
      s.retry = new Date(ctx.deps.now() + RETRY_MS).toISOString();
    });
    if (!made.applied) return ctx.fail("Couldn't save the league's settings, so no draft class was posted.");
    st = made.st;
  }
  const newest = st.recap!.apart ?? newestClass(d);
  const { recap } = settingsOf(st);
  // an older class that was still waiting went first: /draftsync posts the new one in the same run
  const finish = async (off: boolean) => {
    await finishDraft(ctx, ea, off);
    const after = ctx.from === "draftsync" ? await ctx.state() : null;
    if (after?.held && !after.recap) await sendRecap(ctx);
  };
  if (!st.recapId || !recap) return finish(!recap);
  const cls = st.recap!.ea;
  const roles = await ctx.roles();
  if (!roles) return ctx.fail("Couldn't read the server's roles, so the draft classes weren't posted yet.");
  const teamRole = matchTeamRoles(roles, d.teams);
  await ctx.deps.emojis().catch(() => {});
  const channel = st.recapId!;
  const url = (path = "") => `${ctx.deps.appUrl}/l/${ctx.lg.slug}${path}`;
  const footer = { text: `${ctx.lg.name} · ${d.season.year} ${d.season.title}` };
  const untagged: string[] = [];
  let left = 0;
  for (const id of st.recap!.todo) {
    const t = d.teams.find((x) => x.id === id);
    if (!t || st.recap!.posts[String(id)]?.id) continue;
    if (ctx.over()) { left++; continue; }
    const role = teamRole.get(t.id) ?? null;
    if (!role) untagged.push(t.abbr);
    const core = recapLine(t, newest);
    const sent = await postOnce(ctx, {
      channel, key: `recap|${cls}|${id}`, what: `${t.abbr}'s draft class`,
      body: { content: `${mention(role)}${core}`, embeds: [rookiesEmbed(d, t, url, footer, st.recap!.apart)], ...tagging(role) },
      io: {
        get: (s) => s.recap?.posts[String(id)],
        set: (s, v) => { if (s.recap?.ea !== cls) return false; if (v) s.recap.posts[String(id)] = v; else delete s.recap.posts[String(id)]; },
      },
      isIt: (m) => Boolean(m.content?.includes(core)),
    });
    if (!sent.ok) {
      left++;
      if (sent.status === 403 || sent.status === 404) break; // the whole channel: the rest would fail the same way
    }
  }
  if (untagged.length) ctx.notes.push(`No Discord role for ${untagged.join(", ")}, so their class was posted without a tag.`);
  if (left) return ctx.fail("Some draft classes are still to be posted.");
  await finish(false);
}

/** The class is in (and posted): the date, answers and saved order clear for the next draft. The posts stay in Discord. */
async function finishDraft(ctx: Ctx, ea: number, off: boolean): Promise<void> {
  const st = await ctx.state();
  if (!st) return;
  const now = ctx.deps.now();
  const posted = (s: DraftState) => Object.values(s.recap?.posts ?? {}).filter((p) => p.id).length;
  // the next draft already has its date and its own page: only the recap is closed off
  if (st.recap?.apart) {
    const closed = await ctx.patch((s) => {
      if (!s.recap?.apart) return false;
      s.last = { year: s.recap.apart, teams: posted(s), at: new Date(now).toISOString(), ...(off ? { off: true } : {}) };
      delete s.recap;
    });
    if (!closed.applied) ctx.fail("Couldn't save that the draft classes are posted.");
    return;
  }
  const was = st.recap?.at ?? st.at;
  // a draft run before its date: the event still to come is taken off the calendar
  if (st.event?.id && st.event.at && st.event.at === was && Date.parse(st.event.at) > now) {
    await ctx.call("DELETE", `/guilds/${ctx.guildId}/scheduled-events/${st.event.id}`);
  }
  const year = st.year ?? newestClass(ctx.data!);
  const done = await ctx.patch((s) => {
    const teams = posted(s);
    // a date already set for the draft after this one stays
    const next = Boolean(s.at && s.at !== was && Date.parse(s.at) > now);
    // the saved order is cleared below: the public Draft tab's board still goes by it
    const order = s.verified?.year === year ? { owners: s.verified.owners, ...(s.verified.numbers ? { numbers: s.verified.numbers } : {}) } : undefined;
    s.last = { year, teams, at: new Date(now).toISOString(), ...(off ? { off: true } : {}), ...(order ? { order } : {}) };
    s.lastYear = Math.max(s.lastYear ?? 0, year);
    s.base = Math.max(ea, s.recap?.ea ?? 0);
    clearPage(s);
    delete s.recap;
    if (!next) { delete s.at; delete s.setAt; delete s.toldAt; delete s.told; delete s.toldQuiet; delete s.line; delete s.event; delete s.open; }
  });
  if (!done.applied) ctx.fail("Couldn't save that the draft is finished.");
}

// ---------- the run ----------

/** One pass, in order. Each step fails on its own. */
async function pass(ctx: Ctx): Promise<void> {
  let st = await ctx.state();
  if (!st) return ctx.fail("Couldn't read the league's settings.");
  ctx.done.clear();
  const d = ctx.data;
  // no teams or no players in the export: nothing has changed, so nothing is worked out from it
  const empty = Boolean(d && !hasRoster(d));
  let arrived = false;
  if (d && !empty) {
    const base = st.base ?? rookieBase(d);
    arrived = classArrived(d, base);
    const year = arrived || draftOver(st) ? st.year : draftYearFor(d, st);
    if ((st.base === undefined && base) || year !== st.year) {
      await ctx.patch((s) => { if (s.base === undefined && base) s.base = base; if (year) s.year = year; });
    }
    if (arrived) {
      // remembered once seen: a later export (a rookie gone, the next season) mustn't lose it
      const held = await ctx.patch((s) => {
        // never over a recap that is running: it would be posted a second time
        if (s.recap && !s.recap.apart) return false;
        // /draft set takes no lock: it may have made this class the earlier draft's since the run read it
        if (!classArrived(d, s.base ?? base)) return false;
        // a class that was never posted can have left the year behind
        s.year = Math.max(s.year ?? 0, newestClass(d));
        s.held = { year: s.year, ea: rookieBase(d) };
      });
      if (!held.saved) ctx.fail("Couldn't save that the draft class is in.");
      st = held.st;
    }
    // /draftsync starts a recap; the cron only goes on with one it started
    if (ctx.from === "draftsync" || (ctx.from === "cron" && st.recap)) await step(ctx, "the draft classes", () => sendRecap(ctx));
    // the recap may have closed this draft off
    st = (await ctx.state()) ?? st;
  } else if (!d) ctx.fail("Couldn't read the league's data.");
  // over, or just posted: the post, the board and the reminders stay as they are
  if (arrived || draftOver(st)) return;
  if (!empty) await step(ctx, "the answers", () => pruneAnswers(ctx));
  await step(ctx, "the draft post", () => syncPost(ctx));
  // the tag line before the reminders: when it is only now going out, a reminder for the same moment isn't needed
  await step(ctx, "the draft time", () => announce(ctx));
  await step(ctx, "the reminders", () => sendReminders(ctx));
  await step(ctx, "the calendar event", () => syncEvent(ctx));
  if (!empty) await step(ctx, "the draft board", () => syncBoard(ctx));
}
async function step(ctx: Ctx, what: string, work: () => Promise<void>) {
  if (ctx.over()) return ctx.fail(`Ran out of time before ${what}.`);
  const before = ctx.fails;
  try { await work(); if (ctx.fails === before) ctx.done.add(what); }
  catch (e) {
    console.error(`draft: ${what} failed`, ctx.lg.slug, e);
    ctx.fail(`Something went wrong with ${what}.`);
  }
}

/** The run without the lock (the caller holds it). Never throws. */
export async function runDraftLocked(slug: string, o: RunOptions, deps: DraftDeps): Promise<RunResult> {
  const notes: string[] = [];
  const endsAt = o.endsAt ?? deps.now() + DEFAULT_RUN_MS;
  try {
    const lg = await deps.league(slug);
    const st = lg ? readDraft(lg.settings) : null;
    const guildId = lg ? discordOf(lg)?.guildId : null;
    // ids from another server mean nothing here (/draftchannels sets them up again)
    if (!lg || !st || !guildId || (st.guildId && st.guildId !== guildId)) return { notes, failed: false };
    const data = await deps.data(slug).catch((e: Error) => { console.error("draft data", slug, e.message); return null; });
    let roles: Promise<Role[] | null> | null = null;
    const call: Ctx["call"] = (method, path, body, files) => deps.dc(method, path, body, files).catch((e: Error) => {
      console.error(`draft: ${method} ${path} failed`, e.message);
      return { ok: false, status: 0, data: null };
    });
    const c: Ctx = {
      deps, lg, guildId, data, from: o.from, notes, failed: false, fails: 0, done: new Set(), call,
      over: () => deps.now() >= endsAt,
      patch: (fn) => patchDraft(deps, lg.id, fn),
      state: async () => { const r = await patchDraft(deps, lg.id, () => false); return r.saved ? r.st : null; },
      roles: () => (roles ??= call("GET", `/guilds/${guildId}/roles`).then((r) => (r.ok && Array.isArray(r.data) ? (r.data as Role[]) : null))),
      fail: (note) => { c.failed = true; c.fails++; if (!notes.includes(note)) notes.push(note); },
    };
    // something may change while this runs (a button, an admin): then it goes round again
    let rev = -1;
    for (let n = 0; n < 3; n++) {
      const now = await c.state();
      if (n && (!now || (now.rev ?? 0) === rev)) break;
      rev = now?.rev ?? 0;
      await pass(c);
      if (c.over()) break;
    }
    await c.patch((s) => {
      if (c.failed) {
        // the cron's own failures don't push the deadline on for ever
        if (o.from === "cron" && s.retry) return false;
        s.retry = new Date(deps.now() + RETRY_MS).toISOString();
      // a recap still to finish keeps it: a run that may not post mustn't stop the cron
      } else if (s.retry && !s.recap && (s.rev ?? 0) === rev) delete s.retry;
      else return false;
    });
    return { notes, failed: c.failed, done: [...c.done] };
  } catch (e) {
    console.error("draft run failed", slug, e);
    return { notes: [...notes, "Something went wrong with the draft channels."], failed: true };
  }
}

export const DRAFT_BUSY = "The draft channels are already being updated. This change is picked up within a few minutes.";

/** Brings Discord up to date for one league. One run at a time. Never throws. */
export async function runDraft(slug: string, o: RunOptions, deps: DraftDeps): Promise<RunResult> {
  try {
    const lg = await deps.league(slug);
    if (!lg || !readDraft(lg.settings)) return { notes: [], failed: false };
    const busy: RunResult = { notes: [DRAFT_BUSY], failed: false, busy: true };
    const unread: RunResult = { notes: ["Couldn't check the league's settings just now; try again in a minute."], failed: true, busy: true };
    let r = await deps.lock(lg.id, busy, () => runDraftLocked(slug, o, deps), unread);
    // a reminder can't wait five more minutes for someone's button press to finish drawing
    for (let n = 0; r.busy && o.from === "cron" && n < 5; n++) {
      await deps.wait(3000);
      r = await deps.lock(lg.id, busy, () => runDraftLocked(slug, o, deps), unread);
    }
    if (r.busy) await patchDraft(deps, lg.id, (s) => { s.retry = new Date(deps.now() + RETRY_MS).toISOString(); });
    return r;
  } catch (e) {
    console.error("draft run failed", slug, e);
    return { notes: ["Couldn't read the league just now."], failed: true };
  }
}
