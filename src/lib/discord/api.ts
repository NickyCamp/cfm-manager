// Small helpers for Discord: request signature check, message shapes and REST calls.
import crypto from "node:crypto";

const API = "https://discord.com/api/v10";

/** Discord signs every interaction with Ed25519; reject anything that doesn't verify. */
export function verifyDiscordRequest(body: string, signature: string | null, timestamp: string | null, publicKeyHex: string): boolean {
  if (!signature || !timestamp || !publicKeyHex) return false;
  // reject old (replayed) requests: Discord's timestamp is in seconds
  if (!(Math.abs(Date.now() / 1000 - Number(timestamp)) <= 300)) return false;
  try {
    const key = crypto.createPublicKey({
      key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(publicKeyHex, "hex")]),
      format: "der",
      type: "spki",
    });
    return crypto.verify(null, Buffer.from(timestamp + body), key, Buffer.from(signature, "hex"));
  } catch {
    return false;
  }
}

export type Embed = {
  title?: string; url?: string; description?: string; color?: number;
  fields?: { name: string; value: string; inline?: boolean }[];
  thumbnail?: { url: string }; image?: { url: string }; footer?: { text: string }; author?: { name: string; url?: string };
};
export type Message = {
  content?: string; embeds?: Embed[]; flags?: number; allowed_mentions?: { parse: string[]; roles?: string[] };
  components?: unknown[];
  event?: AlertEvent;  // our tag: which kind of update post this is (alert videos)
  video?: AlertVideo;  // our tag: an alert video to attach to a command reply
  followUp?: () => Promise<Message | null>; // our tag: run after the reply is shown, then edit it again (/sync)
  file?: FileUpload;   // our tag: a picture drawn here and attached (embed image: attachment://<filename>)
  files?: FileUpload[]; // our tag: several pictures (a team lineup is up to three), each with its own filename; wins over `file`
  fileFallback?: () => Message; // our tag: retry without files when Discord refuses or times out on the upload
  attachments?: unknown[]; // Discord attachment metadata; [] clears files on a fallback edit
};

/** League events a server can attach a video to (/alertvideo). Each label reads after "when" / "every time". */
export const ALERT_EVENTS = {
  overcap: "A team goes over the cap", trade: "A trade goes through", advance: "The league advances",
  seasonrule: "A season-long rule is broken", playcall: "The play-calling split is broken", blowout: "The blowout margin is broken",
  catches: "A catches-in-a-game limit is broken", statcap: "A game stat limit is broken", ability: "An ability rule is broken",
} as const;
export type AlertEvent = keyof typeof ALERT_EVENTS;
/** The audit rules (their names in league/audit.ts) with a video of their own. The others have none. */
const RULE_EVENTS = new Map<string, AlertEvent>([
  ["Pass/rush TD split", "seasonrule"], ["Season catch share", "seasonrule"],
  ["Play-calling split", "playcall"], ["Blowout margin", "blowout"], ["Catches in a game", "catches"],
  ["Player game cap", "statcap"], ["Team points cap", "statcap"],
  ["Banned ability", "ability"], ["Limited ability", "ability"], ["Duplicate ability", "ability"],
  ["Team ability cap", "ability"], ["Ability tier cap", "ability"], ["Ability side cap", "ability"],
]);
/** Which video goes with an audit finding's post. Only a violation has one: never something to watch, review or
 *  approve, so a season-long rule's plays only once the regular season is over (Nick: "Final only"). */
export const findingAlert = (f: { rule: string; severity: string }): AlertEvent | undefined =>
  (f.severity === "violation" ? RULE_EVENTS.get(f.rule) : undefined);
export type AlertVideo = { path: string; filename: string; contentType: string; size: number; setAt?: string };
/** Discord's upload limit for bots in a server without boosts. */
export const MAX_VIDEO_BYTES = 10 * 1024 * 1024;

export const EPHEMERAL = 1 << 6;
export const BRAND = 0x0f3d2e; // field green

/** "#203731" → 0x203731 */
export const hexColor = (hex: string | undefined) => {
  const n = parseInt((hex || "").replace("#", ""), 16);
  return Number.isFinite(n) ? n : BRAND;
};

/** Trims text to Discord's limits so a long list never makes the whole message fail. */
export const clip = (s: string, max: number) => (s.length <= max ? s : s.slice(0, max - 1) + "…");

/** Keeps every embed within Discord's limits (fields ≤1024, description ≤4096, 25 fields). */
export function tidy(msg: Message): Message {
  const { event: _event, video: _video, followUp: _followUp, file: _file, files: _files, fileFallback: _fileFallback, ...m } = msg; // our own tags, not Discord's
  void _event; void _video; void _followUp; void _file; void _files; void _fileFallback;
  return {
    ...m,
    // No pings unless a message opts in (e.g. the /notify advance post pings @everyone).
    allowed_mentions: m.allowed_mentions ?? { parse: [] },
    content: m.content ? clip(m.content, 2000) : m.content,
    embeds: m.embeds?.slice(0, 10).map((e) => ({
      ...e,
      title: e.title ? clip(e.title, 256) : e.title,
      description: e.description ? clip(e.description, 4096) : e.description,
      fields: e.fields?.slice(0, 25).map((f) => ({ ...f, name: clip(f.name || "​", 256), value: clip(f.value || "​", 1024) })),
    })),
  };
}

/** The edit that replaces a "⏳ Still working" note with the real result. editOriginal drops an absent `content`,
 *  and Discord then keeps the old text, so the note would stay above the answer: send an empty string instead. */
export function lateEdit(msg: Message): Message {
  return { ...msg, content: msg.content ?? "" };
}
/** The no-files version of a late edit: also clears embeds and buttons the note's reply might still hold, and any attachment. */
export function lateFallback(msg: Message): Message {
  return { ...lateEdit(msg), embeds: msg.embeds ?? [], components: msg.components ?? [], attachments: [] };
}

export type FileUpload = { data: Buffer; filename: string; contentType: string };

/** The files a message carries: `files` (several pictures), else the single `file` (a picture or an alert video). */
export function messageFiles(msg: Message): FileUpload[] {
  return msg.files?.length ? msg.files : msg.file ? [msg.file] : [];
}

/** A JSON body, or multipart (payload_json + files[0..n]) when files go along. Each file gets an attachment id
 *  (its position), so an embed can point at it with `attachment://<filename>`. Filenames must differ. */
export function messageBody(payload: object, file?: FileUpload | FileUpload[]): { body: BodyInit; headers: Record<string, string> } {
  const files = file ? (Array.isArray(file) ? file : [file]) : [];
  if (!files.length) return { body: JSON.stringify(payload), headers: { "content-type": "application/json" } };
  const form = new FormData();
  form.append("payload_json", JSON.stringify({ ...payload, attachments: files.map((f, id) => ({ id, filename: f.filename })) }));
  files.forEach((f, id) => form.append(`files[${id}]`, new Blob([new Uint8Array(f.data)], { type: f.contentType }), f.filename));
  return { body: form, headers: {} };
}

/** Replaces the "thinking…" reply of a deferred interaction with the real answer, optionally with file(s). */
export async function editOriginal(appId: string, token: string, msg: Message, file?: FileUpload | FileUpload[]): Promise<boolean> {
  // The reply's visibility was fixed when it was deferred; edits can't change flags.
  // If Discord rate-limits us (429), wait as long as it asks and try again, so the "thinking…" message
  // doesn't stay forever (2026-12-11: every /player hung while Discord was blocking the app).
  let last = "";
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const { body, headers } = messageBody({ ...tidy(msg), flags: undefined }, file);
      const res = await fetch(`${API}/webhooks/${appId}/${token}/messages/@original`, { method: "PATCH", headers, body, signal: AbortSignal.timeout(15_000) });
      if (res.ok) return true;
      const text = await res.text().catch(() => "");
      last = `${res.status} ${text}`;
      if (res.status !== 429 && res.status < 500) break; // a real error: retrying won't help
      let wait = Number(res.headers.get("retry-after") || 0);
      try { wait = Number((JSON.parse(text) as { retry_after?: number }).retry_after ?? wait); } catch { /* not JSON */ }
      await new Promise((r) => setTimeout(r, Math.min(Math.max(wait || 1, 1), 20) * 1000 + 100));
    } catch (e) {
      last = String(e);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  console.error("discord edit failed", last);
  return false;
}

/** A private follow-up to an interaction that was already answered or deferred (only the person who tapped sees it). */
export async function followUpPrivate(appId: string, token: string, content: string) {
  const res = await fetch(`${API}/webhooks/${appId}/${token}`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ content: clip(content, 2000), flags: EPHEMERAL, allowed_mentions: { parse: [] } }),
  });
  if (!res.ok) console.error("discord follow-up failed", res.status, await res.text().catch(() => ""));
}

const NO_ACCESS = "The bot can't post in that channel. Give the CFM Manager role View Channel and Send Messages there.";
const TOO_BIG = "The video is too big for Discord (10 MB limit for bots).";
/** Did Discord turn a post down for something its file can cause (no Attach Files, too big, not accepted)? Then it
 *  wasn't posted, and the same message can be sent without the file. `error`: what postToChannel returned. */
export const uploadRefused = (error: string) => error === NO_ACCESS || error === TOO_BIG || error.startsWith("Discord said 400:");

/** Posts a message as the bot in a channel, optionally with a file (e.g. a video) attached.
 *  Needs DISCORD_BOT_TOKEN. Returns Discord's error text on failure.
 *  `signal` (optional): gives up, by throwing, when it aborts, including during a rate-limit wait. */
export async function postToChannel(botToken: string, channelId: string, msg: Message, file?: FileUpload | FileUpload[], signal?: AbortSignal): Promise<string | null> {
  let res: Response | null = null;
  for (let i = 0; i < 4; i++) {
    const { body, headers } = messageBody(tidy(msg), file);
    res = await fetch(`${API}/channels/${channelId}/messages`, { method: "POST", headers: { ...headers, authorization: `Bot ${botToken}` }, body, signal });
    if (res.status !== 429) break;
    // Rate limited (many posts in a row after a sync): wait as long as Discord asks, then try again.
    const j = (await res.json().catch(() => ({}))) as { retry_after?: number };
    await new Promise<void>((resolve) => {
      const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); };
      const timer = setTimeout(done, Math.ceil(Number(j.retry_after || 1) * 1000) + 100);
      signal?.addEventListener("abort", done);
      if (signal?.aborted) done();
    });
    signal?.throwIfAborted();
  }
  if (!res) return "No response from Discord.";
  if (res.ok) return null;
  const text = await res.text().catch(() => "");
  if (res.status === 403) return NO_ACCESS;
  if (res.status === 404) return "That channel no longer exists, or the bot can't see it.";
  if (res.status === 413) return TOO_BIG;
  return `Discord said ${res.status}: ${text.slice(0, 200)}`;
}

let owners: { at: number; ids: string[] } | null = null;
/** Discord user ids that own the bot (the developer-portal owner, or every member of its team). Cached 10 minutes. */
export async function appOwnerIds(botToken: string): Promise<string[]> {
  if (owners && Date.now() - owners.at < 600_000) return owners.ids;
  const res = await fetch(`${API}/applications/@me`, { headers: { authorization: `Bot ${botToken}` } });
  if (!res.ok) return owners?.ids || [];
  const app = (await res.json()) as { owner?: { id: string }; team?: { owner_user_id?: string; members?: { user: { id: string } }[] } | null };
  const ids = app.team
    ? [app.team.owner_user_id, ...(app.team.members || []).map((m) => m.user.id)].filter((x): x is string => Boolean(x))
    : app.owner ? [app.owner.id] : [];
  owners = { at: Date.now(), ids };
  return ids;
}
