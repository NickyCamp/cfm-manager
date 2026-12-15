// Discord REST calls as the bot (DISCORD_BOT_TOKEN), retried on rate limits.
import { messageBody, type FileUpload } from "./api";

const API = "https://discord.com/api/v10";
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** `files`: pictures to upload with a message POST/PATCH (multipart; embeds point at them with attachment://<filename>). */
export async function dc(method: string, path: string, body?: unknown, files?: FileUpload[]): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> {
  const token = process.env.DISCORD_BOT_TOKEN;
  if (!token) throw new Error("DISCORD_BOT_TOKEN isn't set on the site.");
  for (let i = 0; i < 4; i++) {
    // rebuilt each try: a FormData body can only be sent once
    const sent = files?.length ? messageBody(body as object, files) : { body: body ? JSON.stringify(body) : undefined, headers: { "content-type": "application/json" } };
    const res = await fetch(`${API}${path}`, {
      method, headers: { authorization: `Bot ${token}`, ...sent.headers },
      body: sent.body,
      signal: AbortSignal.timeout(15_000), // a hung call would otherwise hold the whole run until the function is killed
    });
    const text = await res.text();
    let data: Record<string, unknown> = {};
    try { data = text ? JSON.parse(text) : {}; } catch { /* empty */ }
    if (res.status === 429) { await sleep(Math.ceil(Number(data.retry_after || 1) * 1000) + 100); continue; }
    return { ok: res.ok, status: res.status, data };
  }
  return { ok: false, status: 429, data: { message: "rate limited" } };
}


/**
 * Sends a message that carries picture files and never throws or leaves it undelivered because of the files.
 * The upload is refused when the bot's role lacks Attach Files (403, code 50013), or is too big (413) or malformed (400),
 * and `dc` throws when the 15 s timeout or the network gives out. In any of those cases (anything but a 404, which means
 * the channel or message is really gone) the same message is sent again without files, with the embeds `withLinks()` builds
 * (the pictures as links to our image routes). A PATCH then also sends `attachments: []`, so the old file is cleared.
 * `linked`: the message went out with the links. A failure of the link send is returned as `ok: false`, status 0 if it threw.
 */
export async function dcWithFiles(method: string, path: string, body: object, files: FileUpload[] | undefined, withLinks: () => object): Promise<{ ok: boolean; status: number; data: Record<string, unknown>; linked: boolean }> {
  const safe = async (b: object, f?: FileUpload[]) => {
    try { return await dc(method, path, b, f); }
    catch (e) { console.error(`${method} ${path} failed`, (e as Error).message); return { ok: false, status: 0, data: { message: (e as Error).message } as Record<string, unknown> }; }
  };
  if (!files?.length) return { ...(await safe(body)), linked: false };
  const first = await safe(body, files);
  if (first.ok || first.status === 404) return { ...first, linked: false };
  console.error(`${method} ${path}: upload not accepted (${first.status}${first.data.message ? `: ${String(first.data.message)}` : ""}); sending the links instead`);
  let links: object;
  try { links = withLinks(); } // building a signed link throws without EA_TOKEN_KEY
  catch (e) { console.error(`${method} ${path}: no link fallback`, (e as Error).message); return { ...first, linked: false }; }
  return { ...(await safe(method === "PATCH" ? { ...links, attachments: [] } : links)), linked: true };
}

type DcResult = { ok: boolean; status: number };
/** The channel or message really isn't there any more (deleted, or the bot can no longer see it).
 *  Anything else that isn't ok (rate limited after retries, a Discord outage) is "don't know": callers
 *  must not create a replacement on that, or every hiccup leaves a duplicate behind. */
export const isGone = (r: DcResult) => r.status === 404 || r.status === 403;

/** Does this channel still exist? Throws when Discord can't say (so a run stops instead of rebuilding). */
export async function channelGone(id: string): Promise<boolean> {
  const r = await dc("GET", `/channels/${id}`);
  if (r.ok) return false;
  if (isGone(r)) return true;
  throw new Error(`Discord didn't answer (${r.status}). Nothing was changed; try again in a minute.`);
}
