// What people do with the draft (Nick, 2026-12-31): /draftchannels (set the channels up), /draft set and the admin panel's
// date, settings and saved pick order, and the Attending / Missing buttons. Each change is saved in leagues.settings.draft
// and draftRun.ts then brings Discord up to date. Admin checks are the callers' (handlers.ts, the admin route).
import { buildBoard, trackerChanges, type Mark } from "../draft/board";
import {
  classArrived, clearPage, clockText, draftDue, draftOver, draftYearFor, easternBoxes, hasRoster, hasStarted, MAX_REMINDER_MINUTES, MAX_REMINDERS, PICK_KEY, readDraft,
  rookieBase, ROUNDS, settingsOf, validTime, whenET, type DraftOptions, type DraftState,
} from "../draft/state";
import type { PickNumbers } from "../draft/numbers";
import { parseEasternWhen } from "../kickoff";
import { loadPickLedger } from "../league/pickLedgerLoad";
import type { PickLedger, PickMove } from "../league/picks";
import { getLeagueData, getLeagueHistory } from "../league/load";
import { tradeKey, type TradePicks, type TxEvent } from "../league/history";
import { attachPicks, syncedTrades, type Attach, type Attached, type SyncedTrade } from "../draft/tradeAttach";
import { notePicksAdded } from "./tradePicksNote";
import type { LeagueData, Team } from "../league/types";
import { updateLeagueSettings } from "../leagueSettings";
import { readActivity, teamUserName, userRunTeam } from "./activity";
import { loadDevEmojis } from "./devEmoji";
import { drawDraftBoard } from "./draftImage";
import { newestClass } from "./rookies";
import { patchDraft, RETRY_MS, runDraft, runDraftLocked, type DraftDeps, type RunResult } from "./draftRun";
import { matchTeamRoles } from "./gameChannels";
import { discordOf, leagueBySlugStrict, type LinkedLeague } from "./links";
import { LOCK_UNREAD, withLeagueLock } from "./lock";
import { dc, withMaxWait } from "./rest";
import { lockTracker, publicReadOnly, type Chan, type StoreChannelDeps } from "./storeTracker";
import { botOnly, botUserId } from "./tradeChannels";

const APP_URL = (process.env.APP_URL || "https://cfm-manager-delta.vercel.app").replace(/\/$/, "");

/** /draftchannels also needs the bot-only permissions it gives new channels. */
export type SetupDeps = DraftDeps & { overwrites: StoreChannelDeps["lock"] };

export const realDraftDeps = (): SetupDeps => ({
  // never waits out a long rate limit: a run has other leagues behind it, and the next one does what's left
  dc: (method, path, body, files) => withMaxWait(5_000, () => dc(method, path, body, files)),
  overwrites: async (guildId) => withMaxWait(10_000, () => botOnly(guildId)),
  botId: () => withMaxWait(5_000, botUserId),
  league: leagueBySlugStrict,
  update: updateLeagueSettings,
  data: getLeagueData,
  history: async (slug) => (await getLeagueHistory(slug))?.events ?? null,
  ledger: loadPickLedger,
  linked: async (leagueId, discordId) => {
    const [{ userForDiscord }, { teamsOfUser }] = await Promise.all([import("../tickets"), import("../marketStore")]);
    const userId = await userForDiscord(discordId);
    return userId ? teamsOfUser(leagueId, userId) : [];
  },
  lock: (leagueId, busy, fn, unread) => withLeagueLock(leagueId, "draft", busy, fn, { unread }),
  draw: (board, leagueName, when) => drawDraftBoard(board, leagueName, when),
  emojis: () => loadDevEmojis(),
  wait: (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => Date.now(),
  appUrl: APP_URL,
});

/** The league's data, or null when it can't be read or the export has nobody in it. */
const rosterData = (slug: string, deps: DraftDeps) => deps.data(slug).then((d) => (d && hasRoster(d) ? d : null), () => null);
const NOT_LINKED = "This league isn't linked to a Discord server yet (an admin runs /link there).";
const notes = (r: RunResult) => (r.notes.length ? `\n${r.notes.join("\n")}` : "");

// ---------- /draftchannels ----------

const CATEGORY = "Draft";
type Key = "draftId" | "skipsId" | "recapId";
export const DRAFT_CHANNELS: { key: Key; name: string; topic: string }[] = [
  { key: "draftId", name: "draft", topic: "The draft's date and time, who can't make it, and reminders. Posted by the bot; press Attending or Missing." },
  { key: "skipsId", name: "draftskips", topic: "Every pick of the draft in order, with skips. Kept up to date by the bot." },
  { key: "recapId", name: "draftrecap", topic: "Each team's draft class, after an admin runs /draftsync. Posted by the bot." },
];

/** Forgets what was posted in Discord, keeping what people entered (the date, settings, answers, the saved order). */
function forgetPosts(s: DraftState) {
  delete s.post; delete s.chart; delete s.line; delete s.event; delete s.rem; delete s.told; delete s.toldAt; delete s.retry;
  if (s.recap) s.recap.posts = {};
}

/** A channel replaced by a new one: what was posted in the old one is posted again in the new. Reminders and tags
 *  already sent stay sent, so nobody is pinged twice. */
function takeChannel(s: DraftState, key: Key, id: string) {
  if (s[key] && s[key] !== id) {
    if (key === "draftId") delete s.post;
    if (key === "skipsId") delete s.chart;
    if (key === "recapId" && s.recap) s.recap.posts = {};
  }
  s[key] = id;
}

export async function draftChannelsCmd(slug: string, remove: boolean, deps: SetupDeps = realDraftDeps()): Promise<string> {
  try {
    const lg = await deps.league(slug);
    if (!lg) return "This league isn't linked to a Discord server (/link).";
    const guildId = discordOf(lg)?.guildId;
    if (!guildId) return NOT_LINKED;
    const busy = "The draft channels are being updated right now. Try again in a minute.";
    return await deps.lock(lg.id, busy, () => (remove ? removeChannels(slug, guildId, deps) : setUp(slug, guildId, deps)), LOCK_UNREAD);
  } catch (e) {
    console.error("draftchannels command failed", e);
    return `Setting up the draft channels failed: ${(e as Error).message}`;
  }
}

async function setUp(slug: string, guildId: string, deps: SetupDeps): Promise<string> {
  const lg = await deps.league(slug);
  if (!lg) return "Couldn't read the league just now; try again.";
  const saved = readDraft(lg.settings) ?? {};
  // ids from another server mean nothing here: it starts over, and the new server's members are told the date
  const moved = Boolean(saved.guildId && saved.guildId !== guildId);
  const here: DraftState = moved ? {} : saved;
  if (moved) {
    const reset = await patchDraft(deps, lg.id, (s) => {
      forgetPosts(s);
      delete s.categoryId; delete s.draftId; delete s.skipsId; delete s.recapId; delete s.adopted;
      s.guildId = guildId;
    });
    if (!reset.saved) return "Couldn't save the league's settings just now. Run /draftchannels again.";
  }
  const list = await deps.dc("GET", `/guilds/${guildId}/channels`);
  if (!list.ok || !Array.isArray(list.data)) return `Discord said ${list.status} listing the server's channels.`;
  const chans = list.data as Chan[];
  const text = chans.filter((c) => c.type === 0);
  const stop = (what: string, r: { status: number; data: unknown }) => {
    const message = (r.data as { message?: unknown } | null)?.message;
    return `I couldn't ${what}: ${r.status === 403 ? "the bot needs the Manage Channels permission in this server" : `Discord said ${r.status}${message ? ` (${String(message)})` : ""}`}. Run /draftchannels again once it's fixed.`;
  };
  const storeDeps: StoreChannelDeps = { dc: deps.dc as StoreChannelDeps["dc"], lock: deps.overwrites };

  const ours = new Set(DRAFT_CHANNELS.map((c) => here[c.key]).filter(Boolean));
  const cats = chans.filter((c) => c.type === 4);
  const named = cats.filter((c) => c.name.toLowerCase() === CATEGORY.toLowerCase());
  let categoryId = (cats.find((c) => c.id === here.categoryId) || named.find((c) => text.some((t) => t.parent_id === c.id && ours.has(t.id))) || named[0])?.id;

  const adopted = new Set(here.adopted || []);
  const ids = {} as Record<Key, string>;
  const made: string[] = [], found: string[] = [], warnings: string[] = [];
  for (const ch of DRAFT_CHANNELS) {
    const mine = here[ch.key] ? text.find((c) => c.id === here[ch.key]) : undefined;
    if (mine) {
      if (!adopted.has(mine.id)) {
        const bad = await lockTracker(guildId, mine.id, ch.name, storeDeps);
        if (bad) warnings.push(bad);
      }
      ids[ch.key] = mine.id;
      continue;
    }
    // one only found by name in the category may be someone's own: used with its permissions left as they are
    const byName = categoryId ? text.find((c) => c.name === ch.name && c.parent_id === categoryId) : undefined;
    if (byName) {
      adopted.add(byName.id);
      found.push(`<#${byName.id}>`);
      ids[ch.key] = byName.id;
      continue;
    }
    if (!categoryId) {
      const r = await deps.dc("POST", `/guilds/${guildId}/channels`, { name: CATEGORY, type: 4 });
      if (!r.ok) return stop(`make the ${CATEGORY} category`, r);
      categoryId = String((r.data as { id: string }).id);
    }
    const body = { name: ch.name, type: 0, parent_id: categoryId, topic: ch.topic };
    const lock = await deps.overwrites(guildId);
    let r = await deps.dc("POST", `/guilds/${guildId}/channels`, { ...body, permission_overwrites: publicReadOnly(lock, guildId) });
    // never a create without overwrites: it would take the category's permissions, which may let anyone post
    if (!r.ok && r.status === 403) r = await deps.dc("POST", `/guilds/${guildId}/channels`, { ...body, permission_overwrites: publicReadOnly(lock, guildId, true) });
    if (!r.ok) return stop(`make #${ch.name} (it needs Manage Channels, and the permissions it gives)`, r);
    ids[ch.key] = String((r.data as { id: string }).id);
    made.push(`<#${ids[ch.key]}>`);
    // kept at once, so a channel made before a later failure is found again and locked
    await patchDraft(deps, lg.id, (s) => { s.guildId = guildId; s.categoryId = categoryId; takeChannel(s, ch.key, ids[ch.key]); });
  }

  const data = await rosterData(slug, deps);
  const done = await patchDraft(deps, lg.id, (s) => {
    s.guildId = guildId;
    s.categoryId = categoryId;
    for (const ch of DRAFT_CHANNELS) takeChannel(s, ch.key, ids[ch.key]);
    s.adopted = [...adopted].filter((id) => Object.values(ids).includes(id));
    s.open = true;
    s.rev = (s.rev ?? 0) + 1;
    if (data) {
      if (s.base === undefined && rookieBase(data)) s.base = rookieBase(data);
      if (!draftOver(s) && !classArrived(data, s.base)) s.year = draftYearFor(data, s);
    }
  });
  if (!done.saved) return "Made the channels, but couldn't save them. Run /draftchannels again.";

  const run = await runDraftLocked(slug, { from: "admin" }, deps);
  const after = readDraft((await deps.league(slug))?.settings);
  const at = after?.at;
  return [
    "The Draft channels are set up.",
    `<#${ids.draftId}> (date, attendance, reminders), <#${ids.skipsId}> (every pick in order) and <#${ids.recapId}> (draft classes, once \`/draftsync\` finds them).`,
    made.length ? `Made ${made.join(", ")}: everyone can read, only the bot posts.` : "",
    found.length ? `Using existing ${found.join(", ")} (found by name); permissions left as they are, so check that only the bot can post there.` : "",
    at ? `Draft time: ${whenET(at)}.` : "No date is set yet, so nobody was tagged. Set one with /draft set or in Admin, Draft on the site.",
    ...warnings,
    ...run.notes,
  ].filter(Boolean).join("\n");
}

async function removeChannels(slug: string, guildId: string, deps: SetupDeps): Promise<string> {
  const lg = await deps.league(slug);
  const st = lg ? readDraft(lg.settings) : null;
  if (!lg || !st?.draftId || (st.guildId && st.guildId !== guildId)) return "The Draft channels aren't set up.";
  const left: string[] = [];
  // 404: already gone
  const drop = async (path: string) => { const r = await deps.dc("DELETE", path).catch(() => ({ ok: false, status: 0 })); return r.ok || r.status === 404; };
  if (st.event?.id && st.event.at && Date.parse(st.event.at) > deps.now() && !(await drop(`/guilds/${guildId}/scheduled-events/${st.event.id}`))) left.push("the calendar event");
  const adopted = new Set(st.adopted || []);
  let kept = false;
  for (const ch of DRAFT_CHANNELS) {
    const id = st[ch.key];
    if (!id) continue;
    if (adopted.has(id)) { kept = true; continue; }
    if (!(await drop(`/channels/${id}`))) left.push(`<#${id}>`);
  }
  if (!left.length && !kept && st.categoryId && !(await drop(`/channels/${st.categoryId}`))) left.push("the Draft category");
  const done = await patchDraft(deps, lg.id, (s) => {
    forgetPosts(s);
    delete s.guildId; delete s.categoryId; delete s.draftId; delete s.skipsId; delete s.recapId; delete s.adopted; delete s.open;
    s.seq = (s.seq ?? 0) + 1;
  });
  return [
    done.saved ? "The Draft channels are removed. The date, settings and saved pick order are kept." : "The channels were deleted, but that couldn't be saved. Run Remove again.",
    left.length ? `The bot couldn't delete ${left.join(", ")}: delete by hand.` : "",
    kept ? "Channels that were already there before /draftchannels were left in place." : "",
  ].filter(Boolean).join(" ");
}

// ---------- the date ----------

export type Changed = { ok: boolean; message: string };

/** Sets (or moves) the draft's date and time, both US Eastern, and brings Discord up to date. */
export async function setDraftDate(slug: string, date: string, time: string, deps: DraftDeps = realDraftDeps()): Promise<Changed> {
  const no = (message: string): Changed => ({ ok: false, message });
  const when = parseEasternWhen(date, time, deps.now());
  if (!when) return no("Couldn't read that date and time, or it isn't in the future (up to a year ahead). Try date `1/16` or `2027-01-16` and time `8pm` or `20:00`, US Eastern.");
  const lg = await deps.league(slug);
  if (!lg) return no("Couldn't read the league just now; try again.");
  const at = when.toISOString();
  const data = await rosterData(slug, deps);
  let same = false;
  const done = await patchDraft(deps, lg.id, (s) => {
    same = s.at === at;
    if (same) return false;
    // the draft is over but its class isn't all posted: this date is the next draft's. A recap /draftsync started
    // carries on; a class still waiting goes on waiting for it
    const started = s.recap && !s.recap.apart ? s.recap : null;
    // (a newer class than the one held, not yet seen by a sync, takes its place)
    const waiting = started ? null : s.held && !s.held.apart && !(data && classArrived(data, s.held.ea)) ? s.held
      : data && classArrived(data, s.base) ? { year: Math.max(s.year ?? 0, newestClass(data)), ea: rookieBase(data) } : null;
    if (started || waiting) {
      const year = waiting?.year ?? s.year ?? (data ? newestClass(data) : 0);
      clearPage(s);
      if (started) s.recap = { ...started, apart: year };
      else s.held = { year, ea: waiting!.ea, apart: true };
      // clearPage took it: the cron still has the recap to finish
      if (s.recap) s.retry = new Date(deps.now() + RETRY_MS).toISOString();
      s.base = (started ?? waiting!).ea;
      s.lastYear = Math.max(s.lastYear ?? 0, year);
      delete s.told; delete s.toldAt; delete s.toldQuiet; delete s.line;
      // an event still to come is moved to the new date
      if (!s.event?.at || Date.parse(s.event.at) <= deps.now()) delete s.event;
    }
    s.at = at;
    s.setAt = new Date(deps.now()).toISOString();
    s.open = true;
    s.rev = (s.rev ?? 0) + 1;
    if (data) {
      if (s.base === undefined && rookieBase(data)) s.base = rookieBase(data);
      if (!classArrived(data, s.base)) s.year = draftYearFor(data, s);
    }
  });
  if (!done.saved) return no("Couldn't save the date just now; try again.");
  if (same) return { ok: true, message: `The draft is already set for ${whenET(at)}.` };
  const st = done.st;
  const run = await runDraft(slug, { from: "admin" }, deps);
  const read = await patchDraft(deps, lg.id, () => false);
  const cur = read.saved ? read.st : st;
  // only what this run really brought up to date is named
  const ran = (step: string) => Boolean(run.done?.includes(step));
  const updated = [
    cur.post?.id && ran("the draft post") && "the #draft post",
    cur.event?.id && cur.event.at === at && ran("the calendar event") && "the calendar event",
    cur.chart?.id && ran("the draft board") && "the board",
  ].filter(Boolean);
  const where = !st.draftId ? "Run /draftchannels in the server to post it."
    : [updated.length ? `Updated: ${updated.join(", ")}.` : "Discord isn't updated yet.", run.failed || run.busy ? "What's left is tried again within a few minutes." : "", "Answers are kept."].filter(Boolean).join(" ");
  const held = cur.held ? ` The ${cur.held.year} draft class is still waiting for \`/draftsync\`.` : "";
  return { ok: true, message: `Draft set for **${whenET(at)}**. ${where}${held}${notes(run)}` };
}

/** The admin panel's time box is 24-hour ("10:00" is the morning), unlike a time typed after /draft set. */
export function setDraftDateFromPanel(slug: string, date: string, time: string, deps: DraftDeps = realDraftDeps()): Promise<Changed> {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time);
  const h = m ? Number(m[1]) : 0;
  return setDraftDate(slug, date, m ? `${h % 12 || 12}:${m[2]}${h < 12 ? "am" : "pm"}` : time, deps);
}

// ---------- settings ----------

export type SettingsInput = { reminders?: unknown; tag?: unknown; event?: unknown; recap?: unknown; attend?: unknown; times?: unknown };

/** The admin panel's settings. Checks them, saves what was given, returns an error message or null. */
export function cleanSettings(input: SettingsInput): { opts: DraftOptions } | { error: string } {
  const o: DraftOptions = {};
  if (input.reminders !== undefined) {
    const list = input.reminders;
    if (!Array.isArray(list) || list.length > MAX_REMINDERS || !list.every((m) => Number.isInteger(m) && m >= 1 && m <= MAX_REMINDER_MINUTES)) {
      return { error: `Up to ${MAX_REMINDERS} reminders, each a whole number of minutes from 1 to ${MAX_REMINDER_MINUTES}.` };
    }
    o.reminders = [...new Set(list as number[])].sort((a, b) => b - a);
  }
  if (input.tag !== undefined) {
    if (typeof input.tag !== "string" || !/^(|none|\d{5,25})$/.test(input.tag)) return { error: "That role can't be tagged." };
    o.tag = input.tag || undefined;
  }
  for (const k of ["event", "recap", "attend"] as const) {
    if (input[k] === undefined) continue;
    if (typeof input[k] !== "boolean") return { error: "That setting isn't valid." };
    o[k] = input[k] as boolean;
  }
  if (input.times !== undefined) {
    const t = input.times;
    if (!Array.isArray(t) || t.length !== 7 || !t.every((x) => typeof x === "number" && validTime(x))) return { error: "Each round takes 0:15 to 2:00 per pick in 15 second steps, or Simmed." };
    o.times = t as number[];
  }
  return { opts: o };
}

export async function saveDraftSettings(slug: string, input: SettingsInput, deps: DraftDeps = realDraftDeps()): Promise<Changed> {
  const clean = cleanSettings(input);
  if ("error" in clean) return { ok: false, message: clean.error };
  const lg = await deps.league(slug);
  if (!lg) return { ok: false, message: "Couldn't read the league just now; try again." };
  const done = await patchDraft(deps, lg.id, (s) => {
    const before = settingsOf(s);
    const next: DraftOptions = { ...s.opts, ...clean.opts };
    if ("tag" in clean.opts && clean.opts.tag === undefined) delete next.tag;
    if (clean.opts.reminders) {
      const added = { ...before.added };
      for (const m of clean.opts.reminders) if (!before.reminders.includes(m)) added[String(m)] = new Date(deps.now()).toISOString();
      next.added = added;
    }
    s.opts = next;
    s.rev = (s.rev ?? 0) + 1;
  });
  if (!done.saved) return { ok: false, message: "Couldn't save the settings just now; try again." };
  const run = await runDraft(slug, { from: "admin" }, deps);
  return { ok: true, message: `Settings saved.${notes(run)}` };
}

// ---------- the pick order ----------

/** `attach`: pick key → the synced trade a changed owner came from. `fixed`: the changed picks given no trade.
 *  `numbers`: pick key → the overall number typed from Madden, all of them (left out: the saved ones stay). */
export type OrderInput = { year?: unknown; owners?: unknown; skips?: unknown; seenAt?: unknown; attach?: unknown; fixed?: unknown; numbers?: unknown };

/** Posts the #trades note for each trade that was given picks. */
async function noteTrades(slug: string, settings: unknown, d: LeagueData, events: TxEvent[], tradePicks: TradePicks, keys: string[], deps: DraftDeps): Promise<void> {
  for (const key of keys) {
    await notePicksAdded({ slug, settings, d, trade: events.filter((e) => e.kind === "trade" && !e.deal && tradeKey(e) === key), picks: tradePicks[key] ?? {}, send: (m, p, b) => deps.dc(m, p, b) });
  }
}

/** A pick trade fix made on a trade itself (the Pick trades section): the pick is added to that trade's picks. */
export async function savePickOnTrade(slug: string, input: { y: unknown; r: unknown; o: unknown; to: unknown; trade: unknown }, deps: DraftDeps = realDraftDeps()): Promise<Changed> {
  const no = (message: string): Changed => ({ ok: false, message });
  const [lg, data, events] = await Promise.all([deps.league(slug), rosterData(slug, deps), deps.history(slug).catch(() => null)]);
  if (!lg || !data) return no("Couldn't read the league just now; try again.");
  if (!events) return no("Couldn't read the transaction log just now, so nothing was saved.");
  const list = [{ y: Number(input.y), r: Number(input.r), o: Number(input.o), to: Number(input.to), trade: String(input.trade ?? "") }];
  let problem = "", added: Extract<Attached, { ok: true }> | null = null;
  const done = await patchDraft(deps, lg.id, (_st, s) => {
    problem = "";
    const r = attachPicks({ d: data, events, tradePicks: (s.tradePicks as TradePicks | undefined) ?? {}, moves: (s.pickMoves as PickMove[] | undefined) ?? [], list });
    if (!r.ok) { problem = r.error; return false; }
    if (!r.trades.length) { problem = "That team already has this pick."; return false; }
    added = r;
    s.tradePicks = r.tradePicks;
  });
  if (problem) return no(problem);
  const a = added as Extract<Attached, { ok: true }> | null;
  if (!done.applied || !a) return no("Couldn't save just now; try again.");
  await noteTrades(slug, lg.settings, data, events, a.tradePicks, a.trades, deps);
  return { ok: true, message: "Added to the trade's picks." };
}

/** Saves the order an admin has checked: every pick's owner and Skip switch at once. The board uses it from then on. */
export async function saveDraftOrder(slug: string, input: OrderInput, by: { id: string; name: string }, deps: DraftDeps = realDraftDeps()): Promise<Changed> {
  const no = (message: string): Changed => ({ ok: false, message });
  const [lg, data] = await Promise.all([deps.league(slug), rosterData(slug, deps)]);
  if (!lg || !data) return no("Couldn't read the league just now; try again.");
  const st = readDraft(lg.settings) ?? {};
  const year = st.year ?? draftYearFor(data, st);
  if (input.year !== year || classArrived(data, st.base) || draftOver(st)) return no("That draft is over or has changed. Reload the page and check the order again.");
  const teams = new Set(data.teams.map((t) => t.id));
  const owners: Record<string, number> = {}, skips: Record<string, boolean> = {};
  const goodKey = (k: string) => PICK_KEY.test(k) && teams.has(Number(k.split("-")[1]));
  if (!input.owners || typeof input.owners !== "object" || !input.skips || typeof input.skips !== "object") return no("Nothing to save.");
  for (const [k, v] of Object.entries(input.owners as Record<string, unknown>)) {
    if (!goodKey(k) || typeof v !== "number" || !teams.has(v)) return no("One of the picks isn't valid. Reload the page.");
    if (v !== Number(k.split("-")[1])) owners[k] = v;
  }
  for (const [k, v] of Object.entries(input.skips as Record<string, unknown>)) {
    if (!goodKey(k) || typeof v !== "boolean") return no("One of the skips isn't valid. Reload the page.");
    skips[k] = v;
  }
  const attach: Attach[] = [];
  for (const [k, v] of Object.entries((input.attach && typeof input.attach === "object" ? input.attach : {}) as Record<string, unknown>)) {
    const to = (input.owners as Record<string, unknown>)[k];
    if (!goodKey(k) || typeof v !== "string" || typeof to !== "number") return no("One of the trade choices isn't valid. Reload the page. Nothing was saved.");
    const [r, o] = k.split("-").map(Number);
    if (v) attach.push({ y: year, r, o, to, trade: v });
  }
  let numbers: PickNumbers | null = null;
  if (input.numbers !== undefined) {
    if (!input.numbers || typeof input.numbers !== "object") return no("One of the pick numbers isn't valid. Reload the page.");
    numbers = {};
    for (const [k, v] of Object.entries(input.numbers as Record<string, unknown>)) {
      if (!goodKey(k) || typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > data.teams.length * ROUNDS) return no(`Pick numbers run from 1 to ${data.teams.length * ROUNDS}. Nothing was saved.`);
      numbers[k] = v;
    }
  }
  const noTrade = new Set(Array.isArray(input.fixed) ? input.fixed : []);
  const events = attach.length ? await deps.history(slug).catch(() => null) : [];
  if (!events) return no("Couldn't read the transaction log just now, so nothing was saved.");
  const seenAt = typeof input.seenAt === "string" ? input.seenAt : "";
  let stale = false, problem = "", added: Extract<Attached, { ok: true }> | null = null;
  const done = await patchDraft(deps, lg.id, (s, settings) => {
    // another admin saved while this page was open
    stale = (s.verified?.year === year ? s.verified.at : "") !== seenAt;
    if (stale) return false;
    // the trades and the order go in one write: all of it, or none
    problem = "";
    added = null;
    if (attach.length) {
      const r = attachPicks({ d: data, events, tradePicks: (settings.tradePicks as TradePicks | undefined) ?? {}, moves: (settings.pickMoves as PickMove[] | undefined) ?? [], list: attach });
      if (!r.ok) { problem = r.error; return false; }
      added = r;
      settings.tradePicks = r.tradePicks;
    }
    // this save's "No trade" picks, and earlier ones it leaves where they were
    const before = s.verified?.year === year ? s.verified.fixed ?? {} : {};
    const fixed: Record<string, number> = {};
    for (const [k, v] of Object.entries(input.owners as Record<string, number>)) if (noTrade.has(k) || before[k] === v) fixed[k] = v;
    const nums = numbers ?? (s.verified?.year === year ? s.verified.numbers : undefined) ?? {};
    s.verified = { year, by: by.id, name: by.name, at: new Date(deps.now()).toISOString(), owners, skips, fixed, ...(Object.keys(nums).length ? { numbers: nums } : {}) };
    s.year = year;
    s.rev = (s.rev ?? 0) + 1;
  });
  if (stale) return no("Someone else saved the order since you opened this page. Reload it and check again.");
  if (problem) return no(`${problem} Nothing was saved.`);
  if (!done.saved) return no("Couldn't save the order just now; try again. Nothing was saved.");
  const a = added as Extract<Attached, { ok: true }> | null;
  if (a) await noteTrades(slug, lg.settings, data, events, a.tradePicks, a.trades, deps);
  const run = await runDraft(slug, { from: "admin" }, deps);
  const trades = a?.trades.length ? ` Picks added to ${a.trades.length === 1 ? "1 trade" : `${a.trades.length} trades`}.` : "";
  return { ok: true, message: `Order saved and verified.${trades}${done.st.skipsId && run.done?.includes("the draft board") ? " #draftskips is updated." : ""}${notes(run)}` };
}

// ---------- the buttons ----------

export type Presser = { id: string; roles: string[] };
const ONLY_TEAMS = "Only people running a team can answer. Link your account with /connect, or ask an admin for your team's role.";

/** Records one press of Attending or Missing and returns what to say to whoever pressed it (only they see it). */
export async function draftAnswer(slug: string, a: "in" | "out", seq: number, who: Presser, guildId: string, deps: DraftDeps = realDraftDeps()): Promise<{ message: string; saved: boolean }> {
  const no = (message: string) => ({ message, saved: false });
  const lg = await deps.league(slug);
  if (!lg || discordOf(lg)?.guildId !== guildId) return no("That post is for a league that isn't linked here any more.");
  const closed = (st: DraftState | null) => {
    if (!st || (st.guildId && st.guildId !== guildId) || (st.seq ?? 0) !== seq) return "That post is for an earlier draft.";
    if (draftOver(st)) return "The draft is over, so answers are closed.";
    if (!st.at) return "The draft date isn't set yet.";
    if (hasStarted(st, deps.now())) return "The draft has started, so answers are closed.";
    return null;
  };
  const early = closed(readDraft(lg.settings));
  if (early) return no(early);
  const data = await deps.data(slug).catch(() => null);
  if (!data) return no("Couldn't read the league just now; press it again in a minute.");
  const teams = await teamsOfPresser(lg, data, who, guildId, deps);
  if (typeof teams === "string") return no(teams);
  let late: string | null = null;
  const done = await patchDraft(deps, lg.id, (s) => {
    late = closed(s);
    if (late) return false;
    for (const t of teams) {
      s.answers = { ...s.answers, [String(t.id)]: { u: who.id, a, ea: (t.user || "").trim().toLowerCase(), abbr: t.abbr, t: new Date(deps.now()).toISOString() } };
    }
    s.rev = (s.rev ?? 0) + 1;
  });
  if (late) return no(late);
  if (!done.saved) return no("Couldn't save your answer just now; press it again.");
  const names = teams.map((t) => t.abbr).join(" and ");
  return {
    saved: true,
    message: a === "in"
      ? `You're marked **Attending** for ${names}. You can change it until the draft starts.`
      : `You're marked **Missing** for ${names}: ${names}'s picks will be simmed. You can change it until the draft starts.`,
  };
}

/** The team(s) this person runs, by their linked account, else their team role; or what to tell them. */
async function teamsOfPresser(lg: LinkedLeague, d: LeagueData, who: Presser, guildId: string, deps: DraftDeps): Promise<Team[] | string> {
  const act = readActivity(lg);
  const run = d.teams.filter((t) => userRunTeam(act, d, t));
  let abbrs: string[] | null = null;
  try { abbrs = (await deps.linked(lg.id, who.id)).map((x) => x.toLowerCase()); }
  catch (e) { console.error("draft: couldn't check an account", lg.slug, (e as Error).message); }
  const linked = run.filter((t) => abbrs?.includes(t.abbr.toLowerCase()));
  if (linked.length) return linked;
  const r = await deps.dc("GET", `/guilds/${guildId}/roles`).catch(() => null);
  if (!r?.ok || !Array.isArray(r.data)) return "Couldn't check your team just now; press it again in a minute.";
  const roles = matchTeamRoles(r.data as { id: string; name: string }[], run);
  const byRole = run.filter((t) => who.roles.includes(roles.get(t.id) ?? ""));
  if (byRole.length === 1) return byRole;
  if (byRole.length > 1) return "You have more than one team's role. Link your account with /connect so I know which team is yours.";
  return abbrs ? ONLY_TEAMS : "Couldn't check your account just now; press it again in a minute.";
}

// ---------- Attending / Missing from the channel, and the 5-minute cron ----------

/** A press of a button under the draft post: `dr|in|<slug>|<seq>`. `slug` is set when the answer was saved. */
export async function draftTap(customId: string, who: Presser | null, guildId: string | undefined, deps: DraftDeps = realDraftDeps()): Promise<{ reply: string; slug?: string }> {
  const [, a, slug, seq] = customId.split("|");
  if ((a !== "in" && a !== "out") || !slug || !who || !guildId) return { reply: "Press the button in the league's Discord server." };
  const r = await draftAnswer(slug, a, Number(seq), who, guildId, deps);
  return { reply: r.message, ...(r.saved ? { slug } : {}) };
}

/** Runs the leagues that owe something now (a reminder, or a failed step). One league's failure never stops the next. */
export async function draftCron(leagues: { slug: string; draft: unknown }[], deps: DraftDeps = realDraftDeps(), budgetMs = 90_000): Promise<string[]> {
  const start = deps.now();
  const out: string[] = [];
  for (const { slug, draft } of leagues) {
    if (!draft || typeof draft !== "object" || !draftDue(draft as DraftState, deps.now())) continue;
    if (deps.now() - start >= budgetMs) { out.push(`${slug}: left for the next run`); continue; }
    const r = await runDraft(slug, { from: "cron", endsAt: deps.now() + 30_000 }, deps);
    out.push(`${slug}: ${r.notes.join(" ") || "done"}`);
  }
  return out;
}

// ---------- the admin panel's Draft tab ----------

export type DraftView = {
  year: number;
  channels: boolean;
  at: string | null;
  date: string;
  time: string;
  started: boolean;
  settings: { reminders: number[]; tag: string; event: boolean; recap: boolean; attend: boolean; times: number[] };
  roles: { id: string; name: string }[] | null;
  attendance: { id: number; abbr: string; name: string; user: string; answer: "in" | "out" | null; answeredAt: string | null }[];
  teams: { id: number; abbr: string }[];
  verified: { name: string; at: string } | null;
  trackerDown: boolean;
  /** The year of a class that is in and waiting for /draftsync. */
  waiting: number | null;
  /** picks the trade tracker would give to someone else than the saved order */
  changes: number;
  /** The trades the syncs found, newest first: what a changed pick can be attached to. */
  trades: SyncedTrade[];
  /** The pick tracker, for the Pick trades section. Null: it couldn't be read. */
  tracker: { years: number[]; owners: Record<string, number>; notes: string[]; moves: { id: string; text: string; src: string; note: string; by: string; at: string }[] } | null;
  /** `pick`: the site's estimate. `num`: the saved number from Madden. */
  rounds: { round: number; time: string; picks: { key: string; pick: number; num: number | null; orig: number; owner: number; auto: number; user: string; mark: Mark; skip: boolean | null }[] }[];
  status: { label: string; value: string }[];
};

const ORDINAL = ["", "1st", "2nd", "3rd", "4th", "5th", "6th", "7th"];
function trackerPanel(d: LeagueData, l: PickLedger, moves: PickMove[]): NonNullable<DraftView["tracker"]> {
  const abbr = (id: number) => d.teams.find((t) => t.id === id)?.abbr || "?";
  return {
    years: l.years,
    owners: Object.fromEntries([...l.picks.values()].filter((p) => l.years.includes(p.y)).map((p) => [`${p.y}-${p.r}-${p.o}`, p.owner])),
    notes: l.notes,
    moves: [...moves].sort((a, b) => b.at.localeCompare(a.at)).map((m) => ({
      id: m.id, text: `${m.y} ${ORDINAL[m.r]} (${abbr(m.o ?? m.from)}'s): ${abbr(m.from)} → ${abbr(m.to)}`, src: m.src, note: m.note || "", by: m.by || "", at: m.at,
    })),
  };
}

const posted = (x: { id?: string; pending?: string } | undefined) => (x?.id ? "Posted" : x?.pending ? "Being checked" : "Not posted");

export async function draftView(slug: string, deps: DraftDeps = realDraftDeps()): Promise<DraftView | null> {
  const [lg, data] = await Promise.all([deps.league(slug), deps.data(slug)]);
  if (!lg || !data) return null;
  const st = readDraft(lg.settings) ?? {};
  const year = st.year ?? draftYearFor(data, st);
  const ledger = await deps.ledger(slug, data, lg.settings).catch(() => null);
  const act = readActivity(lg);
  const board = buildBoard(data, { year, ledger, state: st, activity: act });
  const s = settingsOf(st);
  const guildId = discordOf(lg)?.guildId;
  const r = guildId ? await deps.dc("GET", `/guilds/${guildId}/roles`).catch(() => null) : null;
  const roles = r?.ok && Array.isArray(r.data)
    ? (r.data as { id: string; name: string; managed?: boolean }[]).filter((x) => x.id !== guildId && !x.managed).map((x) => ({ id: x.id, name: x.name }))
    : null;
  const now = deps.now();
  const waiting = st.held?.year ?? (!st.recap && classArrived(data, st.base) ? year : null);
  const stopped = !(st.retry && Date.parse(st.retry) > now);
  const status: DraftView["status"] = [
    { label: "Channels", value: st.draftId ? "Set up" : "Not set up (run /draftchannels in Discord)" },
    { label: "#draft post", value: posted(st.post) },
    { label: "#draftskips board", value: posted(st.chart) },
    { label: "Calendar event", value: !s.event ? "Off" : st.event?.id ? "Made" : st.event?.pending ? "Being checked" : "Not made" },
    st.told && st.told === st.at && st.toldAt
      ? st.toldQuiet ? { label: "Draft time posted", value: `${whenET(st.toldAt)}, nobody tagged` } : { label: "Members tagged", value: whenET(st.toldAt) }
      : { label: "Members tagged", value: s.tag === "none" ? "Off (nobody is tagged)" : "Not for this time yet" },
    ...s.reminders.map((m) => {
      const slot = st.rem?.[String(m)];
      const value = slot?.at === st.at && slot?.id ? "Sent" : slot?.at === st.at && slot?.pending ? "Being checked"
        : !st.at ? "Waiting for a date" : now >= Date.parse(st.at) - m * 60_000 ? "Not sent" : `Due ${whenET(new Date(Date.parse(st.at) - m * 60_000).toISOString())}`;
      return { label: `Reminder ${m} min before`, value };
    }),
    {
      label: "Draft class recap",
      value: st.recap ? `${Object.values(st.recap.posts).filter((p) => p.id).length} of ${st.recap.todo.length} teams posted${stopped ? " (run /draftsync to post the rest)" : ""}`
        : !s.recap ? "Off" : waiting ? "Waiting for /draftsync" : st.last && !st.at ? `${st.last.year}: ${st.last.off ? "off" : `${st.last.teams} teams posted`} (${whenET(st.last.at)})` : "When /draftsync finds the class",
    },
  ];
  return {
    year,
    channels: Boolean(st.draftId),
    at: st.at ?? null,
    ...easternBoxes(st.at),
    started: hasStarted(st, now),
    settings: { reminders: s.reminders, tag: s.tag ?? "", event: s.event, recap: s.recap, attend: s.attend, times: s.times },
    roles,
    attendance: data.teams.filter((t) => userRunTeam(act, data, t)).sort((a, b) => a.abbr.localeCompare(b.abbr)).map((t) => {
      const ans = st.answers?.[String(t.id)];
      return { id: t.id, abbr: t.abbr, name: `${t.city} ${t.name}`, user: teamUserName(act, data, t) || t.user, answer: ans?.a ?? null, answeredAt: ans?.t ?? null };
    }),
    teams: [...data.teams].sort((a, b) => a.abbr.localeCompare(b.abbr)).map((t) => ({ id: t.id, abbr: t.abbr })),
    verified: board.verified ? { name: board.verified.name, at: board.verified.at } : null,
    trackerDown: ledger === null,
    waiting,
    trades: syncedTrades(data, (await deps.history(slug).catch(() => null)) ?? [], (lg.settings as { tradePicks?: TradePicks }).tradePicks ?? {}),
    tracker: ledger ? trackerPanel(data, ledger, (lg.settings as { pickMoves?: PickMove[] }).pickMoves ?? []) : null,
    changes: ledger ? trackerChanges(board).length : 0,
    rounds: board.rounds.map((picks, i) => ({
      round: i + 1,
      time: clockText(s.times[i]),
      picks: picks.map((p) => ({ key: p.key, pick: p.est, num: board.verified?.numbers?.[p.key] ?? null, orig: p.orig.id, owner: p.owner.id,
        // with the tracker unread there's nothing to compare the saved order with
        auto: ledger === null ? p.owner.id : p.auto.id, user: p.user, mark: p.mark, skip: p.skip })),
    })),
    status,
  };
}
