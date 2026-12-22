// The store guide in #store-guide (top of the Store category): three pictures (catalog, OTA rules with the season caps, allowed ratings) and the
// text rules, posted once and afterwards EDITED by their saved message ids, never posted again (like the tracker's charts).
// What each post shows is hashed (src/lib/store/info.ts infoHashes): a part is drawn and edited only when its hash changed, and the
// check itself (infoDue) makes no Discord call: the season moving on, or a price or rule changing in the code, is noticed by the
// tracker's 15-minute cron for free.
//  - A message that was deleted (404 on the edit) is posted again, and so are the ones after it (those are removed first), so the order holds.
//  - Never throws. A failure is returned as a note, and the next try waits an hour (infoRetryAt) so a channel the bot can't post in
//    doesn't wake the cron every 15 minutes.
import type { FileUpload } from "./api";
import { drawPng } from "./pictures";
import { dc, dcWithFiles } from "./rest";
import { INFO_TITLES, renderStoreInfo } from "./storeInfoImage";
import { buildStoreInfo, guideText, infoHashes, INFO_PARTS, partText, type GuideLinks, type InfoPart, type StoreInfo } from "@/lib/store/info";
import { seasonOf } from "@/lib/store/report";
import type { Catalog } from "@/lib/store/catalogDoc/types";

const APP_URL = (process.env.APP_URL || "https://cfm-manager-delta.vercel.app").replace(/\/$/, "");
const RETRY_MS = 3_600_000;

/** The part of the tracker's saved state the guide uses. */
export type InfoState = {
  infoChannelId?: string; infoMessageIds?: string[]; infoHashes?: string[]; infoRetryAt?: string;
  seasonStarts: string[]; trackerChannelId?: string; purchasesChannelId?: string;
};
type League = { slug: string; name: string };

export type InfoDeps = {
  /** POST or PATCH a message (with the picture, or the text version when it can't go up), or DELETE one. */
  send: (method: "POST" | "PATCH" | "DELETE", path: string, body: object | undefined, files: FileUpload[] | undefined, textBody: object | undefined) => Promise<{ ok: boolean; status: number; data: Record<string, unknown>; /** the picture wasn't accepted, so the text version went out */ linked?: boolean }>;
  draw: (part: Exclude<InfoPart, "rules">, info: StoreInfo, leagueName: string) => Promise<FileUpload | undefined>;
  /** The site's address, for the links in the text rules. */
  base: string;
};
/**
 * The guide's step of a tracker run, kept apart from the log reading so it also runs when the rest can't (no store_purchases table yet):
 * otherwise the cron would take the lock every 15 minutes for a guide that is never brought up to date. Saves through `save` after each
 * post and at the end. Returns the notes.
 */
export async function syncGuideStep(st: InfoState, lg: League, now: Date, save: () => Promise<unknown>, deadline?: number, deps: InfoDeps = realInfoDeps, catalog?: Catalog): Promise<string[]> {
  const r = await syncStoreInfo(st, lg, now, deps, { persist: save, deadline, catalog });
  const notes = [...r.notes];
  if (r.changed) await save().catch((e) => { notes.push(`couldn't save the guide's state: ${(e as Error).message}`); });
  return notes;
}

export const realInfoDeps: InfoDeps = {
  send: async (method, path, body, files, textBody) => {
    if (method === "DELETE") return dc("DELETE", path);
    return dcWithFiles(method, path, body ?? {}, files, () => textBody ?? {});
  },
  draw: (part, info, name) => drawPng(() => renderStoreInfo(part, info, name), `store-${part}.png`),
  base: APP_URL,
};

/** What the guide shows now: the data, where its text points, and one hash per post. No Discord call. */
export function infoContext(st: InfoState, lg: League, now: Date, base = APP_URL, catalog?: Catalog) {
  const info = buildStoreInfo(seasonOf(now, st.seasonStarts), catalog);
  const links: GuideLinks = { base, slug: lg.slug, trackerId: st.trackerChannelId, purchasesId: st.purchasesChannelId };
  return { info, links, hashes: infoHashes(info, lg.name, links) };
}

/** Does the guide need drawing or editing? Only once /storetracker has made #store-guide; false while an earlier try is being waited out. */
export function infoDue(st: InfoState, lg: League, now: Date, base = APP_URL, catalog?: Catalog): boolean {
  if (!st.infoChannelId) return false;
  if (st.infoRetryAt && now.getTime() < Date.parse(st.infoRetryAt)) return false;
  const { hashes } = infoContext(st, lg, now, base, catalog);
  const ids = st.infoMessageIds || [], saved = st.infoHashes || [];
  return ids.length < INFO_PARTS.length || hashes.some((h, i) => saved[i] !== h);
}

const NO_PINGS = { parse: [] as string[] };
const CONTENT = (part: Exclude<InfoPart, "rules">) => `**${INFO_TITLES[part]}**`;

export type SyncOpts = {
  /** Called after every post or edit, so the message ids are saved before the next Discord call (a killed run can't repost what it already posted). */
  persist?: () => Promise<unknown>;
  /** Date.now() ms: no new post is started after it (the rest waits for the next run). */
  deadline?: number;
  /** The league's catalog (the built-in one when left out). */
  catalog?: Catalog;
};

/**
 * Posts or edits the posts that changed. Mutates `st` (message ids, hashes, retry time); the caller saves it when `changed`.
 *  - A picture that can't be drawn or attached goes up as text, but its hash is NOT saved: it is tried again after the hour's wait.
 *  - After `opts.deadline` no new post is started; what is left is picked up by the next run.
 * Returns notes for the command's or the cron's reply. Never throws.
 */
export async function syncStoreInfo(st: InfoState, lg: League, now: Date, deps: InfoDeps = realInfoDeps, opts: SyncOpts = {}): Promise<{ notes: string[]; changed: boolean }> {
  const notes: string[] = [];
  let changed = false;
  try {
    if (!infoDue(st, lg, now, deps.base, opts.catalog)) return { notes, changed };
    const channel = st.infoChannelId!;
    const { info, links, hashes } = infoContext(st, lg, now, deps.base, opts.catalog);
    const ids = [...(st.infoMessageIds || [])], saved = [...(st.infoHashes || [])];
    let reposting = false;
    const keep = async () => { st.infoMessageIds = [...ids]; st.infoHashes = [...saved]; changed = true; await opts.persist?.(); };
    let degraded = false, outOfTime = false;
    const retryLater = () => { st.infoRetryAt = new Date(now.getTime() + RETRY_MS).toISOString(); changed = true; };
    const fail = (what: string, status: number) => {
      retryLater();
      notes.push(`couldn't ${what} in #store-guide (Discord said ${status}); trying again in an hour`);
      console.error(`store guide: couldn't ${what} (Discord said ${status})`);
    };
    for (let i = 0; i < INFO_PARTS.length; i++) {
      const part = INFO_PARTS[i];
      if (!reposting && ids[i] && saved[i] === hashes[i]) continue;
      if (Date.now() >= (opts.deadline ?? Infinity)) { outOfTime = true; break; }
      // the post: the picture with a short title, or (rules, or a picture that can't be drawn) the text
      let body: object, textBody: object, files: FileUpload[] | undefined, noPicture = false;
      if (part === "rules") { body = textBody = { content: guideText(links, info), allowed_mentions: NO_PINGS }; }
      else {
        const file = await deps.draw(part, info, lg.name).catch(() => undefined);
        textBody = { content: partText(part, info, links), allowed_mentions: NO_PINGS };
        body = file ? { content: CONTENT(part), allowed_mentions: NO_PINGS } : textBody;
        files = file ? [file] : undefined;
        noPicture = !file;
      }
      if (!reposting && ids[i]) {
        // an edit re-sends its picture, or clears it (attachments: []) when there is none
        const r = await deps.send("PATCH", `/channels/${channel}/messages/${ids[i]}`, files ? body : { ...body, attachments: [] }, files, { ...textBody, attachments: [] });
        if (r.ok) {
          const text = noPicture || Boolean(r.linked);
          saved[i] = text ? "" : hashes[i]; degraded ||= text; await keep();
          notes.push(`${part === "rules" ? "rules" : INFO_TITLES[part].toLowerCase()} updated${text ? " as text (the picture didn't go up; trying again in an hour)" : ""}`); continue;
        }
        if (r.status !== 404) { fail(`edit the ${part} post`, r.status); return { notes, changed }; }
        // deleted: it is posted again, and so is everything after it, so the posts stay in order
        reposting = true;
        for (const later of ids.slice(i + 1)) await deps.send("DELETE", `/channels/${channel}/messages/${later}`, undefined, undefined, undefined).catch(() => undefined);
        ids.length = i; saved.length = i;
      }
      const r = await deps.send("POST", `/channels/${channel}/messages`, body, files, textBody);
      if (!r.ok || !r.data?.id) { fail(`post the ${part} post`, r.status); await keep(); return { notes, changed }; }
      const text = noPicture || Boolean(r.linked);
      ids[i] = String(r.data.id); saved[i] = text ? "" : hashes[i]; degraded ||= text;
      await keep();
      notes.push(`${part === "rules" ? "rules" : INFO_TITLES[part].toLowerCase()} posted${text ? " as text (the picture didn't go up; trying again in an hour)" : ""}`);
    }
    if (outOfTime) notes.push("out of time, the rest next run");
    if (degraded) retryLater();
    else if (!outOfTime && st.infoRetryAt) { delete st.infoRetryAt; changed = true; }
    if (degraded || outOfTime) await opts.persist?.();
    return { notes: [`store guide: ${notes.join(", ")}`], changed };
  } catch (e) {
    console.error("store guide failed", e);
    st.infoRetryAt = new Date(now.getTime() + RETRY_MS).toISOString();
    return { notes: [...notes, `store guide failed: ${(e as Error).message}`], changed: true };
  }
}
