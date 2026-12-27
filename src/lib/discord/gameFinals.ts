// Box scores and auto-closing for the weekly game channels (Nick, 2026-11-20: "post the box score of a
// completed game in the channel after a sync, and auto delete the channel 12 hours after the score is posted").
//
// After every sync (the worker calls /api/leagues/<slug>/discord/games) each game channel whose game EA now
// reports final gets one box score post, and the time is saved on that channel (finalPostedAt). A cron every
// 15 minutes (/api/cron/game-channels) deletes channels whose box score is 12+ hours old, and a week's category
// once every channel in it is closed. After an advance, every earlier week's category is deleted outright. Closed channels stay in the saved state (closedAt), so running
// /gamechannels again for that week never brings them back, and /set can still pick those games.
//
// Games an admin marked with /cpugame are checked here too (cpuChecks.ts), after the box scores and before any
// channel is deleted.
import { forgetLeagueData, getLeagueData } from "@/lib/league/load";
import { supabaseAdmin } from "@/lib/supabase/server";
import { updateLeagueSettings } from "@/lib/leagueSettings";
import type { Game, LeagueData, Team } from "@/lib/league/types";
import { BRAND, hexColor, tidy, type Embed } from "./api";
import { cpuGameChecks, type CpuCheckResult } from "./cpuChecks";
import { leagueBySlugStrict, type LinkedLeague } from "./links";
import type { gamePicture } from "./pictures";
import { dc, dcWithFiles, isGone, sleep, withMaxWait } from "./rest";
import { LOCK_UNREAD, withLeagueLock } from "./lock";
import type { GameChannel, GameChannels } from "./gameChannels";
import { readGameChannels } from "./gameChannels";
import { rename } from "./forceResult";

export const CLOSE_AFTER_MS = 12 * 3_600_000;
const APP_URL = (process.env.APP_URL || "https://cfm-manager-delta.vercel.app").replace(/\/$/, "");
// The drawing code is loaded only when a picture is drawn (gameChannels.ts is imported by the admin page for its state helpers).
const pictures = () => import("./pictures");
const BUSY = "busy (someone is running /gamechannels); will try again on the next run";
/** The longest one pass sleeps on a Discord rate limit: a longer ask fails that call, and the next run tries again (the route has a time limit). */
const WAIT_CAP_MS = 10_000;

// ---------- the box score post ----------

/** The box score as a picture: scoreboard, team stat bars and leaders (the /tws image for a finished game).
 *  image: from gamePicture (attachment://matchup-<game>.png when drawn). The post is not edited later. */
export function boxScoreEmbed(slug: string, d: LeagueData, g: Game, a: Team, h: Team, image: string): Embed {
  const winner = g.as === g.hs ? null : g.as > g.hs ? a : h;
  const tags = [g.simmed ? "sim" : "", g.forced ? `forced ${g.forced.kind}` : "", g.disconnect ? "disconnect" : ""].filter(Boolean);
  return {
    title: `Final: ${a.abbr} ${g.as}, ${h.abbr} ${g.hs}${tags.length ? ` (${tags.join(", ")})` : ""}`,
    url: `${APP_URL}/l/${slug}/games/${g.id}`,
    color: hexColor((winner || h).primary) || BRAND,
    image: { url: image },
    footer: { text: "Full box score on the site (title link)" },
  };
}

const slugName = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

/** "eagles-31-at-saints-17", plus "-sim", "-force-win-eagles", "-force-sim" or "-disconnect" (Nick, 2026-11-20). */
export function scoreChannelName(g: Game, a: Team, h: Team): string {
  const f = g.forced, who = f?.team === a.id ? a : f?.team === h.id ? h : undefined;
  const dw = g.disconnectWinner === a.id ? a : g.disconnectWinner === h.id ? h : undefined;
  const tag = g.disconnect ? `-disconnect${dw ? `-win-${slugName(dw.name)}` : ""}`
    : f ? `-force-${f.kind}${f.kind !== "sim" && who ? `-${slugName(who.name)}` : ""}`
      : g.simmed ? "-sim" : "";
  return `${slugName(a.name)}-${g.as}-at-${slugName(h.name)}-${g.hs}${tag}`.slice(0, 100);
}

/** Puts the final score in the channel name. Discord allows 2 renames per channel every 10 minutes, so a blocked
 *  rename stays pending (scoreName set, renamed unset) and the 15-minute cron tries again. Never throws. */
async function renameToScore(gc: GameChannel): Promise<void> {
  if (!gc.scoreName || gc.renamed || gc.closedAt) return;
  try {
    const r = await rename(gc.channelId, gc.scoreName, "final score");
    if (r === "ok" || r === "same" || r === "gone") gc.renamed = true;
  } catch (e) { console.error("final score rename", gc.channelId, (e as Error).message); }
}

/** Posts the box score in a game channel and starts its 12-hour clock. Returns null, or why Discord refused.
 *  `posted`: called once the post is up and marked on `gc` (before the rename), to save that at once. */
export async function postBoxScore(slug: string, d: LeagueData, g: Game, gc: GameChannel, o: { leagueName?: string; riv?: Parameters<typeof gamePicture>[3]["riv"]; posted?: () => Promise<unknown> } = {}): Promise<string | null> {
  const teams = new Map(d.teams.map((t) => [t.id, t]));
  const a = teams.get(g.away), h = teams.get(g.home);
  if (!a || !h) return "teams not found";
  const closeAt = Math.floor((Date.now() + CLOSE_AFTER_MS) / 1000);
  // drawn here and uploaded with the post (a linked picture is what Discord dropped in a big league)
  const pic = await (await pictures()).gamePicture(slug, d, g, { appUrl: APP_URL, leagueName: o.leagueName, riv: o.riv });
  // If Discord refuses the upload (the bot can't attach files here) or it fails, the same post goes out with the signed link.
  const post = (image: string) => tidy({
    content: `🏁 **Final.** This channel closes <t:${closeAt}:R> (<t:${closeAt}:f>).`,
    embeds: [boxScoreEmbed(slug, d, g, a, h, image)],
  });
  const r = await dcWithFiles("POST", `/channels/${gc.channelId}/messages`, post(pic.image), pic.files, () => post(pic.link()));
  if (!r.ok) return `Discord ${r.status}${r.data.message ? ` (${String(r.data.message)})` : ""}${r.data.errors ? ` ${JSON.stringify(r.data.errors).slice(0, 300)}` : ""}`;
  gc.final = true;
  gc.finalPostedAt = new Date().toISOString();
  gc.scoreName = scoreChannelName(g, a, h);
  await o.posted?.();
  await renameToScore(gc);
  return null;
}

// ---------- after a sync, and the 15-minute cron ----------

/** False: it didn't save. Never throws. */
async function saveState(leagueId: string, state: GameChannels): Promise<boolean> {
  try {
    const r = await updateLeagueSettings(leagueId, (s) => { s.gameChannels = state; return s; });
    if (!r.ok) console.error("game channels not saved", leagueId, r.error);
    return r.ok;
  } catch (e) {
    console.error("game channels not saved", leagueId, (e as Error).message);
    return false;
  }
}

/** Deletes channels whose box score is 12+ hours old, then any week whose channels are all closed. */
async function closeDue(state: GameChannels, log: string[]): Promise<boolean> {
  let changed = false;
  for (const wk of Object.values(state.weeks)) {
    for (const gc of Object.values(wk.games)) {
      if (gc.closedAt || !gc.finalPostedAt || Date.now() - Date.parse(gc.finalPostedAt) < CLOSE_AFTER_MS) continue;
      try {
        const ch = await dc("GET", `/channels/${gc.channelId}`);
        if (ch.ok) gc.closedName = String(ch.data.name || "");
        const r = ch.ok ? await dc("DELETE", `/channels/${gc.channelId}`) : ch;
        if (!r.ok && !isGone(r)) { log.push(`couldn't delete a game channel (Discord ${r.status}); will retry`); continue; }
        gc.closedAt = new Date().toISOString();
        changed = true;
        await sleep(250);
      } catch (e) {
        console.error("game channel close", gc.channelId, (e as Error).message);
        log.push("couldn't delete a game channel; will retry");
      }
    }
    const games = Object.values(wk.games);
    if (!wk.closedAt && games.length && games.every((gc) => gc.closedAt)) {
      try {
        const r = await dc("DELETE", `/channels/${wk.categoryId}`);
        if (r.ok || isGone(r)) { wk.closedAt = new Date().toISOString(); changed = true; log.push(`closed ${wk.name || "a week"} (every game final)`); }
      } catch (e) { console.error("game week close", wk.categoryId, (e as Error).message); }
    }
  }
  return changed;
}

/** Deletes a whole week: every open channel in it, then its category. Channels keep their closed records (closedAt,
 *  closedName) so /set can still pick those games and /gamechannels never rebuilds them. */
async function closeWeek(wk: GameChannels["weeks"][string]): Promise<boolean> {
  let ok = true;
  for (const gc of Object.values(wk.games)) {
    if (gc.closedAt) continue;
    try {
      const ch = await dc("GET", `/channels/${gc.channelId}`);
      if (ch.ok) gc.closedName = String(ch.data.name || "");
      const r = ch.ok ? await dc("DELETE", `/channels/${gc.channelId}`) : ch;
      if (!r.ok && !isGone(r)) { ok = false; continue; }
      gc.closedAt = new Date().toISOString();
      await sleep(250);
    } catch (e) { ok = false; console.error("game channel close", gc.channelId, (e as Error).message); }
  }
  if (!ok) return false;
  try {
    const r = await dc("DELETE", `/channels/${wk.categoryId}`);
    if (!r.ok && !isGone(r)) return false;
  } catch (e) { console.error("game week close", wk.categoryId, (e as Error).message); return false; }
  wk.closedAt = new Date().toISOString();
  return true;
}

const LEAGUE_UNREAD = "Couldn't read the league just now; will try again.";
const CPU_WAITS = "vs-CPU check waits: the league data couldn't be read";

/** /cpugame marks in a league with no game channels (e.g. after /gamechannels action:Remove): #game-audits only. With no
 *  channel state to hold finalsAt, settings.cpuCheck says whether the cron has to look again. */
async function cpuWithoutChannels(lg: LinkedLeague): Promise<string> {
  forgetLeagueData(lg.slug);
  const d = await getLeagueData(lg.slug).catch(() => null);
  const r: CpuCheckResult = d ? await cpuGameChecks(lg.slug, d, { weeks: {} }) : { ok: false, log: [CPU_WAITS], said: "" };
  try {
    const saved = await updateLeagueSettings(lg.id, (s) => { s.cpuCheck = { at: new Date().toISOString(), owed: !r.ok }; return s; });
    if (!saved.ok) console.error("vs-CPU check time not saved", lg.slug, saved.error);
  } catch (e) {
    console.error("vs-CPU check time not saved", lg.slug, (e as Error).message);
  }
  return [...(d ? ["No game channels."] : []), ...r.log].join("; ");
}

/** Posts box scores for games that went final, then closes what's due. `withData` false = closing only (no data load). */
export async function gameChannelFinals(slug: string, withData = true): Promise<string> {
  let lg: LinkedLeague | null;
  try { lg = await leagueBySlugStrict(slug); }
  catch (e) { console.error("game channel finals: couldn't read the league", slug, (e as Error).message); return LEAGUE_UNREAD; }
  if (!lg?.settings?.gameChannels) {
    if (withData && lg?.settings?.cpuGames) return cpuWithoutChannels(lg);
    return "No game channels.";
  }
  const id = lg.id;
  return withMaxWait(WAIT_CAP_MS, () => withLeagueLock(id, "gameChannels", BUSY, async () => {
    // a read that fails must never look like "no channels": saving that would wipe the saved ones
    let fresh: LinkedLeague | null;
    try { fresh = await leagueBySlugStrict(slug); }
    catch (e) { console.error("game channel finals: couldn't read the league", slug, (e as Error).message); return LEAGUE_UNREAD; }
    if (!fresh?.settings?.gameChannels) return "No game channels.";
    const state = readGameChannels(fresh.settings.gameChannels);
    const log: string[] = [];
    let changed = false, posted = 0, already = 0, open = 0, channels = 0;
    if (withData) {
      forgetLeagueData(slug);
      const d = await getLeagueData(slug);
      if (d) {
        const byId = new Map(d.games.map((g) => [String(g.id), g]));
        // the rivalry strip's data, loaded once (and only if a box score is posted) for every picture in this pass
        let riv: Parameters<typeof gamePicture>[3]["riv"] | undefined;
        let allPosted = true;
        games: for (const wk of Object.values(state.weeks)) {
          for (const [id, gc] of Object.entries(wk.games)) {
            const g = byId.get(id);
            if (gc.closedAt) continue;
            channels++;
            if (!g?.final) { open++; continue; }
            if (gc.finalPostedAt) {
              already++;
              // box score posted before channels were renamed: give it its score name too
              const a = d.teams.find((t) => t.id === g.away), h = d.teams.find((t) => t.id === g.home);
              if (!gc.scoreName && a && h) { gc.scoreName = scoreChannelName(g, a, h); changed = true; }
              continue;
            }
            try {
              if (riv === undefined) riv = await (await pictures()).sources.rivalries(slug).catch(() => null); // null (no data) is remembered too
              let saved = true;
              // saved after every post: a run cut off later doesn't post this one again
              const err = await postBoxScore(slug, d, g, gc, { leagueName: fresh?.name, riv, posted: async () => { saved = await saveState(lg.id, state); } });
              if (!err) {
                posted++; changed = true;
                // unsaved posts repeat on the next run: stop at one
                if (!saved) { allPosted = false; log.push("couldn't save after a box score, so no more are posted this run"); break games; }
              } else {
                // channel deleted by hand: nothing to post in, so treat it as closed
                const c = await dc("GET", `/channels/${gc.channelId}`);
                if (isGone(c)) { gc.closedAt = new Date().toISOString(); changed = true; log.push(`game ${id}'s channel is gone`); }
                else { allPosted = false; log.push(`couldn't post game ${id}'s box score: ${err}`); }
              }
            } catch (e) {
              allPosted = false;
              log.push(`couldn't post game ${id}'s box score: ${(e as Error).message}`);
            }
            await sleep(300);
          }
        }
        // /cpugame games: after the box scores, before a channel can be deleted below. Its own failures stay its own.
        let cpuDone = true;
        if (fresh.settings.cpuGames) {
          const cpu = await cpuGameChecks(slug, d, state).catch((e: Error) => ({ ok: false, log: [`vs-CPU check failed: ${e.message}`] }));
          cpuDone = cpu.ok;
          log.push(...cpu.log);
        }
        // finalsAt stops the cron looking again until the next sync, so only when nothing is left to post
        if (allPosted && cpuDone) { state.finalsAt = new Date().toISOString(); changed = true; }
        else console.error("game channel finals incomplete", slug, log.join("; "));
        // After an advance (Nick, 2026-11-22: "delete the previous week/s category when we advance"): every week
        // category before the league's current week goes, open channels and all.
        const now = d.season.year * 1000 + d.season.stage * 100 + d.season.week;
        for (const [key, wk] of Object.entries(state.weeks)) {
          if (wk.closedAt) continue;
          const [y, st, w] = key.split(":").map(Number);
          if ((y || 0) * 1000 + (st || 0) * 100 + (w || 0) >= now) continue;
          log.push(await closeWeek(wk) ? `deleted ${wk.name || key} (league advanced)` : `couldn't fully delete ${wk.name || key}; will retry`);
          changed = true;
        }
      } else if (fresh.settings.cpuGames) log.push(CPU_WAITS);
    }
    for (const wk of Object.values(state.weeks)) for (const gc of Object.values(wk.games)) {
      if (gc.scoreName && !gc.renamed && !gc.closedAt) { await renameToScore(gc); if (gc.renamed) changed = true; }
    }
    if (await closeDue(state, log)) changed = true;
    if (changed && !(await saveState(lg.id, state))) log.push("couldn't save the game channels; will try again");
    const counts = withData ? `${channels} open channel${channels === 1 ? "" : "s"}: ${posted} box score${posted === 1 ? "" : "s"} posted, ${already} posted before, ${open} not played yet` : "";
    return [counts, ...log].filter(Boolean).join("; ") || "nothing to do";
  }, { unread: LOCK_UNREAD })).catch((e) => {
    console.error("game channel finals failed", slug, (e as Error).message);
    return `failed: ${(e as Error).message}`;
  });
}

/** The cron: every league with game channels, and those with /cpugame marks but none. Box scores too when a sync landed
 *  since the last pass. */
export async function gameChannelsCron(): Promise<Record<string, string>> {
  const db = supabaseAdmin();
  const { data, error } = await db.from("leagues").select("slug, last_synced_at, settings").not("settings->gameChannels", "is", null);
  if (error) console.error("game channels cron: couldn't list the leagues", error.message);
  const out: Record<string, string> = {};
  for (const lg of data || []) {
    const st = readGameChannels((lg.settings as Record<string, unknown> | null)?.gameChannels);
    const synced = lg.last_synced_at ? Date.parse(lg.last_synced_at as string) : 0;
    const needFinals = !st.finalsAt || synced > Date.parse(st.finalsAt);
    const due = Object.values(st.weeks).some((wk) => !wk.closedAt && Object.values(wk.games).some((gc) => !gc.closedAt && gc.finalPostedAt
      && (Date.now() - Date.parse(gc.finalPostedAt) >= CLOSE_AFTER_MS || (gc.scoreName && !gc.renamed))));
    if (!needFinals && !due) continue;
    // one league's failure doesn't skip the rest
    out[lg.slug as string] = await gameChannelFinals(lg.slug as string, needFinals).catch((e) => {
      console.error("game channel finals failed", lg.slug, (e as Error).message);
      return `failed: ${(e as Error).message}`;
    });
  }
  // only the marker is read, not the whole settings again (they're large)
  const marked = await db.from("leagues").select("slug, last_synced_at, check:settings->cpuCheck").not("settings->cpuGames", "is", null).is("settings->gameChannels", null);
  if (marked.error) console.error("game channels cron: couldn't list the leagues with /cpugame marks", marked.error.message);
  for (const lg of marked.data || []) {
    const last = lg.check as { at?: string; owed?: boolean } | null;
    const synced = lg.last_synced_at ? Date.parse(lg.last_synced_at as string) : 0;
    // never checked: no time to compare, so it's looked at
    if (last && !last.owed && !(synced > Date.parse(last.at ?? ""))) continue;
    out[lg.slug as string] = await gameChannelFinals(lg.slug as string).catch((e) => {
      console.error("vs-CPU check failed", lg.slug, (e as Error).message);
      return `failed: ${(e as Error).message}`;
    });
  }
  return out;
}
