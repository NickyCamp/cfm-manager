// What the bot posts about holiday redemptions, in the channels /redemptionchannels set up (redemptionChannels.ts):
//   #redemption-info       one post per published event: a picture of what can be picked and when (redemptionInfoImage.tsx), and the link
//   #redemption-tracker    one post per published event, edited on every change: who picked what, used and left
//   #redemption-log        a line per pick, per use and per admin cancel
//   #admin-redemptions     each use with Applied and Cancel buttons (the admins' own channel; the store queue's code, storeQueue.ts)
//   #redemption-completed  a post tagging the member once a use is applied
// Events are surprises: nothing is ever posted about a draft. A league without the channels gets nothing, silently.
//
// Everything runs after the answer has gone out (the site) or inside the admin's own command, and nothing here throws into the caller: a
// failure is logged and /redemptionupdate puts the info and tracker posts right again. One league's posts are written one run at a time,
// and every run reads the database again, so the last one to run shows the latest state.
import { dc, sleep, withMaxWait } from "./rest";
import { refreshCompletedMessage, refreshQueueMessage, type QueueIds, type QueueMsgDeps } from "./storeQueue";
import { discordOf } from "./links";
import { drawPng } from "./pictures";
import { renderRedemptionInfo, type RedemptionPictureOptions } from "./redemptionInfoImage";
import type { FileUpload } from "./api";
import { oneAtATime } from "@/lib/store/actions";
import { noUnfurl } from "@/lib/store/announce";
import { redemptionPostDb, type PostDb } from "@/lib/redemptions/db";
import { holdings, isExpired, isPublished } from "@/lib/redemptions/holdings";
import { grantViewOf } from "@/lib/redemptions/queue";
import { DEV_STEP_KEY, grantDescription, MINI_OR_BULK_KEY, CUSTOM_KEY } from "@/lib/redemptions/specials";
import type { EventPosts, GrantUse, Redemption, RedemptionChannels, RedemptionEvent } from "@/lib/redemptions/types";

/** The redemption queue's buttons and reason box (the store's are sqa| sqc| sqm|). */
export const GRANT_QUEUE_IDS: QueueIds = { apply: "rqa|", cancel: "rqc|", modal: "rqm|" };

export const APP_URL = (process.env.APP_URL || "https://cfm-manager-delta.vercel.app").replace(/\/$/, "");

type Reply = { ok: boolean; status: number; data: Record<string, unknown> };
export type ChannelsFor = { slug: string; name: string; cfg: RedemptionChannels };

/** What posting needs from outside (a fake stands in for it in the tests). */
export type PostDeps = {
  /** The league's channels, or null when /redemptionchannels hasn't been run (or in another server than the league's now). */
  channels(leagueId: string): Promise<ChannelsFor | null>;
  db(leagueId: string): PostDb;
  dc(method: "POST" | "PATCH" | "DELETE", path: string, body?: unknown, files?: FileUpload[]): Promise<Reply>;
  /** The info picture of an event, or undefined when it can't be drawn (the post is then the text). */
  draw(event: RedemptionEvent, o: RedemptionPictureOptions): Promise<FileUpload | undefined>;
  /** Is the store on? Only then do an event's two switches mean anything. */
  storeOn(leagueId: string): Promise<boolean>;
  /** One run at a time per league. */
  serial<T>(leagueId: string, work: () => Promise<T>): Promise<T>;
  /** The site's address, for links. */
  base: string;
  now(): Date;
  log(message: string): void;
};

const BUSY = Symbol("busy");
async function leagueSerial<T>(leagueId: string, work: () => Promise<T>): Promise<T> {
  const { withLeagueLock } = await import("./lock");
  return oneAtATime(`redemption-posts:${leagueId}`, async () => {
    for (let n = 0; n < 12; n++) {
      const r = await withLeagueLock<T | typeof BUSY>(leagueId, "redemption", BUSY, work);
      if (r !== BUSY) return r as T;
      await sleep(1500);
    }
    // a run that was cut off leaves its lock behind for a few minutes: posting late or twice beats not posting
    console.error("redemptions: another run still holds the posting lock; going ahead");
    return work();
  });
}

/** The settings of a league linked to the server the channels are in, or null. */
export function channelsOf(lg: { slug: string; name: string; settings: Record<string, unknown> }): ChannelsFor | null {
  const cfg = lg.settings?.redemption as RedemptionChannels | undefined;
  if (!cfg?.guildId || !cfg.infoChannelId || discordOf(lg as never)?.guildId !== cfg.guildId) return null;
  return { slug: lg.slug, name: lg.name, cfg };
}

export const realPostDeps = (): PostDeps => ({
  channels: async (leagueId) => {
    const { cachedLeagueRow } = await import("@/lib/leagueRowCache");
    const { supabaseAdmin } = await import("@/lib/supabase/server");
    const lg = await cachedLeagueRow(supabaseAdmin(), "id", leagueId);
    return lg ? channelsOf(lg) : null;
  },
  db: redemptionPostDb,
  // a long rate limit isn't waited out (the site's routes have 60 s): that post is skipped and logged
  dc: (method, path, body, files) => withMaxWait(10_000, () => dc(method, path, body, files)),
  draw: (event, o) => drawPng(() => renderRedemptionInfo(event, o), "redemption.png"),
  storeOn: async (leagueId) => (await (await import("@/lib/redemptions/site")).storeState(leagueId)).on,
  serial: leagueSerial,
  base: APP_URL,
  now: () => new Date(),
  log: (m) => console.error(m),
});

// ---------- the words ----------

const secs = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const at = (iso: string) => `<t:${secs(iso)}:f>`;
const plain = (s: string) => noUnfurl(s.replace(/\s+/g, " ").trim());
const byWhom = (by: string | null) => (/^\d{15,22}$/.test(by || "") ? `<@${by}>` : "An admin");

/** Discord's limit is 2,000; a little room is left. */
const MESSAGE_MAX = 1990;

/** Lines packed into as few messages as fit. A line longer than a message is cut at a separator. */
export function splitMessages(lines: readonly string[], max = MESSAGE_MAX): string[] {
  const pieces: string[] = [];
  for (let line of lines) {
    while (line.length > max) {
      const head = line.slice(0, max);
      const sep = Math.max(head.lastIndexOf(" · "), head.lastIndexOf(" "));
      const cut = sep > max / 2 ? sep : max;
      pieces.push(line.slice(0, cut));
      line = line.slice(cut).trimStart();
    }
    pieces.push(line);
  }
  const out: string[] = [];
  let cur = "";
  for (const p of pieces) {
    if (cur && cur.length + 1 + p.length > max) { out.push(cur); cur = p; }
    else cur = cur ? `${cur}\n${p}` : p;
  }
  out.push(cur);
  return out.map((m) => m.trim()).filter(Boolean);
}

/** The #redemption-info post of one event in words: what goes out when the picture can't be drawn or attached. */
export function infoLines(event: RedemptionEvent, o: { storeOn: boolean; link: string }): string[] {
  const explain = (key: string) => (key === DEV_STEP_KEY || key === MINI_OR_BULK_KEY ? `: ${grantDescription(key)}` : key === CUSTOM_KEY ? " (an admin does this one as written)" : "");
  return [
    `🎁 **${plain(event.title)}**`,
    `Picking: ${at(event.opensAt)} to ${at(event.closesAt)}.`,
    event.useBy ? `Use your items by ${at(event.useBy)}. Anything unused expires then.` : "There is no use-by date: your items don't expire.",
    ...(o.storeOn ? [
      event.countLimits ? "What you use from this event counts toward the store's season limits." : "What you use from this event doesn't count toward the store's season limits.",
      event.applyRatingCaps ? "The season's rating caps apply to these items." : "The season's rating caps don't apply to these items.",
    ] : []),
    "Each member picks one option, and the pick is final.",
    ...event.options.flatMap((opt) => ["", `**${plain(opt.label)}**`, ...opt.items.map((i) => `• ${i.qty} × ${plain(i.label)}${explain(i.grantKey)}`)]),
    "",
    `Pick on the site: <${o.link}>`,
  ];
}

/** The #redemption-tracker post of one event: each member who picked, their option, and used and left per item. */
export function trackerLines(event: RedemptionEvent, picks: readonly Redemption[], uses: readonly GrantUse[], now: Date): string[] {
  const rows = picks.flatMap((p) => {
    const option = p.status === "active" ? event.options.find((o) => o.id === p.optionId) : undefined;
    if (!option) return [];
    const held = holdings(p, option.items, uses, event.useBy, now).map((h) => `${plain(h.label)}: ${h.used} used, ${h.left} left`);
    return [`• <@${p.discordUserId}> · **${plain(option.label)}** · ${held.join(" · ")}`];
  });
  return [
    `📋 **${plain(event.title)}** · who has redeemed (${rows.length})`,
    ...(isExpired(event.useBy, now) ? ["The use-by date has passed: what's left can't be used any more."] : []),
    ...(rows.length ? rows : ["Nobody has picked yet."]),
  ];
}

const NO_PINGS = { parse: [] as string[] };

// ---------- posting and editing ----------

/** Deletes the bot's posts. Returns the ids that couldn't be deleted (kept, so a later run tries again). */
async function removeMessages(deps: PostDeps, channel: string, ids: readonly string[]): Promise<string[]> {
  const left: string[] = [];
  for (const id of ids) {
    const r = await deps.dc("DELETE", `/channels/${channel}/messages/${id}`).catch(() => ({ ok: false, status: 0 }));
    if (!r.ok && r.status !== 404) { left.push(id); deps.log(`redemptions: couldn't delete a post (Discord said ${r.status})`); }
  }
  return left;
}

type Post = { content: string; files?: FileUpload[] };

/**
 * Makes the channel's posts (`ids`, in order) show `messages`: edits them, posts what is missing and deletes what is left over. A post that
 * was deleted by hand is posted again, and so are the ones after it, to keep the order. `save` is called with the ids after every change.
 */
async function upsertMessages(deps: PostDeps, channel: string, ids: readonly string[], messages: readonly Post[], save: (ids: string[]) => Promise<void>): Promise<void> {
  const out = [...ids];
  const refused = (what: string, status: number) => new Error(`couldn't ${what} (Discord said ${status})${status === 404 ? ": if the channel is gone, run /redemptionchannels" : ""}`);
  for (let i = 0; i < messages.length; i++) {
    const { content, files } = messages[i];
    const body = { content, allowed_mentions: NO_PINGS };
    if (out[i]) {
      // an edit sends its picture again, or clears the one it had (attachments: []) when it has none now
      const r = await deps.dc("PATCH", `/channels/${channel}/messages/${out[i]}`, files ? body : { ...body, attachments: [] }, files);
      if (r.ok) continue;
      if (r.status !== 404) throw refused("edit a post", r.status);
      await removeMessages(deps, channel, out.slice(i + 1));
      out.length = i;
      await save([...out]);
    }
    const r = await deps.dc("POST", `/channels/${channel}/messages`, body, files);
    if (!r.ok || !r.data?.id) throw refused("post", r.status);
    out[i] = String(r.data.id);
    try { await save([...out]); } catch (e) {
      // a post nobody remembers would be posted a second time: take it down
      await removeMessages(deps, channel, [out[i]]);
      throw e;
    }
  }
  if (out.length > messages.length) {
    const left = await removeMessages(deps, channel, out.slice(messages.length));
    await save([...out.slice(0, messages.length), ...left]);
  }
}

type Ctx = ChannelsFor & { db: PostDb };

/** One step: its failure is logged and reported, and the next step still runs. */
async function step(deps: PostDeps, what: string, problems: string[], work: () => Promise<unknown>): Promise<void> {
  try { await work(); } catch (e) {
    const m = `${what}: ${(e as Error).message}`;
    problems.push(m);
    try { deps.log(`redemptions: ${m}`); } catch { /* logging must not throw either */ }
  }
}

/** Runs `work` for a league that has the channels, one run at a time. null: no channels. Never throws. */
async function posting(leagueId: string, deps: PostDeps, what: string, work: (ctx: Ctx, problems: string[]) => Promise<void>): Promise<string[] | null> {
  const problems: string[] = [];
  try {
    if (!(await deps.channels(leagueId))) return null;
    await deps.serial(leagueId, async () => {
      // read again: /redemptionchannels may have run while this waited
      const ch = await deps.channels(leagueId);
      if (ch) await work({ ...ch, db: deps.db(leagueId) }, problems);
    });
  } catch (e) {
    const m = `${what}: ${(e as Error).message}`;
    problems.push(m);
    try { deps.log(`redemptions: ${m}`); } catch { /* logging must not throw either */ }
  }
  return problems;
}

async function syncTracker(deps: PostDeps, ctx: Ctx, event: RedemptionEvent, posts: EventPosts): Promise<void> {
  const [picks, uses] = await Promise.all([ctx.db.picks(event.id), ctx.db.uses(event.id)]);
  const messages = splitMessages(trackerLines(event, picks, uses, deps.now())).map((content) => ({ content }));
  await upsertMessages(deps, ctx.cfg.trackerChannelId, posts.tracker, messages, async (ids) => {
    posts.tracker = ids;
    await ctx.db.savePosts(event.id, posts);
  });
}

/** The tracker post of one event, when it is published. */
async function refreshTracker(deps: PostDeps, ctx: Ctx, eventId: string, problems: string[]): Promise<void> {
  await step(deps, "#redemption-tracker", problems, async () => {
    const event = await ctx.db.event(eventId);
    if (event && isPublished(event)) await syncTracker(deps, ctx, event, await ctx.db.posts(eventId));
  });
}

/** Takes down both posts, keeping the ids of any that wouldn't delete. */
async function takeDown(deps: PostDeps, cfg: RedemptionChannels, posts: EventPosts): Promise<EventPosts> {
  return { info: await removeMessages(deps, cfg.infoChannelId, posts.info), tracker: await removeMessages(deps, cfg.trackerChannelId, posts.tracker) };
}

/** The info post: the picture with the link in the text (so it can be tapped); when the picture can't be drawn or isn't accepted, all of
 *  it in words. */
async function syncInfo(deps: PostDeps, ctx: Ctx, leagueId: string, event: RedemptionEvent, posts: EventPosts): Promise<void> {
  const storeOn = await deps.storeOn(leagueId), link = `${deps.base}/l/${ctx.slug}/redeem`;
  const save = async (ids: string[]) => {
    posts.info = ids;
    await ctx.db.savePosts(event.id, posts);
  };
  const picture = await deps.draw(event, { leagueName: ctx.name, storeOn }).catch(() => undefined);
  if (picture) {
    try {
      await upsertMessages(deps, ctx.cfg.infoChannelId, posts.info, [{ content: `🎁 **${plain(event.title)}**\nPick on the site: <${link}>`, files: [picture] }], save);
      return;
    } catch (e) { deps.log(`redemptions: the info picture didn't go up (${(e as Error).message}); posting it as text`); }
  }
  const words = splitMessages(infoLines(event, { storeOn, link })).map((content) => ({ content }));
  await upsertMessages(deps, ctx.cfg.infoChannelId, posts.info, words, save);
}

/** One event's info and tracker posts, brought in line with the database: posted or edited while it is published, removed when it isn't. */
async function syncEvent(deps: PostDeps, ctx: Ctx, leagueId: string, eventId: string, problems: string[]): Promise<void> {
  const event = await ctx.db.event(eventId);
  const posts = await ctx.db.posts(eventId);
  if (!event || !isPublished(event)) {
    if (!posts.info.length && !posts.tracker.length) return;
    await step(deps, "removing the posts", problems, async () => ctx.db.savePosts(eventId, await takeDown(deps, ctx.cfg, posts)));
    return;
  }
  const name = plain(event.title);
  await step(deps, `#redemption-info (${name})`, problems, () => syncInfo(deps, ctx, leagueId, event, posts));
  await step(deps, `#redemption-tracker (${name})`, problems, () => syncTracker(deps, ctx, event, posts));
}

/** After an event was published, edited or put back to draft. */
export async function postEvent(leagueId: string, eventId: string, deps: PostDeps = realPostDeps()): Promise<void> {
  await posting(leagueId, deps, "posting the event", (ctx, problems) => syncEvent(deps, ctx, leagueId, eventId, problems));
}

export type LiveResult = { /** false: /redemptionchannels hasn't been run here. */ channels: boolean; /** Titles of the live events whose posts are up to date. */ posted: string[]; problems: string[] };

/** /redemptionupdate: every published event's posts, and any post left behind for an event that is a draft again. */
export async function refreshLiveEvents(leagueId: string, deps: PostDeps = realPostDeps()): Promise<LiveResult> {
  const posted: string[] = [];
  const problems = await posting(leagueId, deps, "refreshing the posts", async (ctx, found) => {
    // oldest first, so new posts land in the order the events opened
    for (const e of [...(await ctx.db.events())].reverse()) {
      const before = found.length;
      await step(deps, plain(e.title), found, () => syncEvent(deps, ctx, leagueId, e.id, found));
      if (isPublished(e) && found.length === before) posted.push(e.title);
    }
  });
  return { channels: problems != null, posted, problems: problems ?? [] };
}

/** After a draft was deleted: its row (and the post ids) are gone, so the caller read them first. */
export async function removeEventPosts(leagueId: string, posts: EventPosts, deps: PostDeps = realPostDeps()): Promise<void> {
  if (!posts.info.length && !posts.tracker.length) return;
  await posting(leagueId, deps, "removing a deleted event's posts", async (ctx) => { await takeDown(deps, ctx.cfg, posts); });
}

/** A line in #redemption-log. Returns the message's id. */
async function logLine(deps: PostDeps, ctx: Ctx, content: string): Promise<string> {
  const r = await deps.dc("POST", `/channels/${ctx.cfg.logChannelId}/messages`, { content: splitMessages([content])[0], allowed_mentions: NO_PINGS });
  if (!r.ok || !r.data?.id) throw new Error(`couldn't post (Discord said ${r.status})`);
  return String(r.data.id);
}

/** After a member picked: a log line and the tracker. */
export async function postPick(leagueId: string, eventId: string, discordId: string, deps: PostDeps = realPostDeps()): Promise<void> {
  await posting(leagueId, deps, "posting a pick", async (ctx, problems) => {
    await step(deps, "#redemption-log", problems, async () => {
      const [event, pick] = await Promise.all([ctx.db.event(eventId), ctx.db.activePick(eventId, discordId)]);
      const option = pick && event?.options.find((o) => o.id === pick.optionId);
      if (!event || !isPublished(event) || !pick || !option || pick.logMessageId) return;
      await ctx.db.savePickLog(pick.id, await logLine(deps, ctx, `🎁 <@${discordId}> picked **${plain(option.label)}** in **${plain(event.title)}**.`));
    });
    await refreshTracker(deps, ctx, eventId, problems);
  });
}

/** After an admin cancelled a pick. `by`: their Discord id (or site user id). */
export async function postPickCancelled(leagueId: string, redemptionId: string, by: string, deps: PostDeps = realPostDeps()): Promise<void> {
  await posting(leagueId, deps, "posting a cancelled pick", async (ctx, problems) => {
    const pick = await ctx.db.pick(redemptionId);
    if (!pick) return;
    await step(deps, "#redemption-log", problems, async () => {
      const event = await ctx.db.event(pick.eventId);
      if (!event || !isPublished(event)) return;
      const option = event.options.find((o) => o.id === pick.optionId);
      await logLine(deps, ctx, `↩️ ${byWhom(by)} cancelled <@${pick.discordUserId}>'s pick of **${plain(option?.label ?? "an option")}** in **${plain(event.title)}**.`);
    });
    await refreshTracker(deps, ctx, pick.eventId, problems);
  });
}

/** The store queue's posting (storeQueue.ts) over redemption_uses, in the redemption channels. */
function queueDeps(deps: PostDeps, ctx: Ctx): QueueMsgDeps {
  return {
    channelId: async (_l, which = "queue") => (which === "completed" ? ctx.cfg.completedChannelId : ctx.cfg.queueChannelId) || null,
    row: async (_l, messageId) => (await ctx.db.use(messageId))?.row ?? null,
    view: async (_l, row) => grantViewOf(row),
    cancelReady: async () => true,
    post: async (channel, body) => {
      const r = await deps.dc("POST", `/channels/${channel}/messages`, body);
      return { ok: r.ok, status: r.status, id: typeof r.data?.id === "string" ? r.data.id : undefined };
    },
    edit: (channel, id, body) => deps.dc("PATCH", `/channels/${channel}/messages/${id}`, body),
    remove: async (channel, id) => { await deps.dc("DELETE", `/channels/${channel}/messages/${id}`); },
    saveId: (_l, messageId, id, which = "queue") => ctx.db.saveUseId(messageId, which, id),
    log: deps.log,
    ids: GRANT_QUEUE_IDS,
    what: "redemption queue",
    completedName: "#redemption-completed",
  };
}

/** "**Item** on **Name** (QB): what was asked; ..." as the log says it. */
function useWords(view: ReturnType<typeof grantViewOf>, todo: boolean): string {
  const players = view.players.map((p) => `**${p.name}** (${p.position})${todo && p.todo ? `: ${p.todo}` : ""}`).join("; ");
  return `**${plain(view.item)}**${players ? ` on ${players}` : ""}`;
}

/** After a member used an item: the admins' queue post, a log line and the tracker. */
export async function postUse(leagueId: string, messageId: string, deps: PostDeps = realPostDeps()): Promise<void> {
  await posting(leagueId, deps, "posting a use", async (ctx, problems) => {
    // never throws; logs its own failures
    await refreshQueueMessage(leagueId, messageId, queueDeps(deps, ctx));
    const use = await ctx.db.use(messageId);
    if (!use) return;
    await step(deps, "#redemption-log", problems, async () => {
      if (use.logMessageId) return;
      const v = grantViewOf(use.row);
      const note = v.note ? `\n> ${plain(v.note)}` : "";
      await ctx.db.saveUseId(messageId, "log", await logLine(deps, ctx, `🧾 <@${v.discordUserId}> used ${useWords(v, true)}${note}`));
    });
    await refreshTracker(deps, ctx, use.eventId, problems);
  });
}

/** After an admin marked a use applied: the queue post shows it, and #redemption-completed tags the member. */
export async function postUseApplied(leagueId: string, messageId: string, deps: PostDeps = realPostDeps()): Promise<void> {
  await posting(leagueId, deps, "posting an applied use", async (ctx) => {
    const q = queueDeps(deps, ctx);
    await refreshQueueMessage(leagueId, messageId, q);
    await refreshCompletedMessage(leagueId, messageId, q);
  });
}

/** After an admin cancelled a use: the queue post shows it, a log line, and the tracker gives the item back. */
export async function postUseCancelled(leagueId: string, messageId: string, deps: PostDeps = realPostDeps()): Promise<void> {
  await posting(leagueId, deps, "posting a cancelled use", async (ctx, problems) => {
    await refreshQueueMessage(leagueId, messageId, queueDeps(deps, ctx));
    const use = await ctx.db.use(messageId);
    if (!use || use.row.status !== "cancelled") return;
    await step(deps, "#redemption-log", problems, async () => {
      const v = grantViewOf(use.row);
      await logLine(deps, ctx, `↩️ ${byWhom(v.by)} cancelled <@${v.discordUserId}>'s use of ${useWords(v, false)}${v.reason ? `: ${plain(v.reason)}` : ""}. The item is theirs again.`);
    });
    await refreshTracker(deps, ctx, use.eventId, problems);
  });
}
