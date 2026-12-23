// The worker's channel posts, with a deadline: Discord can ask for minutes of waiting on a 429, and one league's
// wait holds up every league after it.

import { postToChannel, type FileUpload, type Message } from "../src/lib/discord/api";

/** The longest one message may take, rate-limit waits included. */
export const POST_TIMEOUT_MS = 30_000;

/** postToChannel that gives up after `ms`. Returns the problem, or null when it was posted. */
export async function boundedPost(token: string, channel: string, msg: Message, file?: FileUpload, ms = POST_TIMEOUT_MS): Promise<string | null> {
  if (ms <= 0) return "This league's time was up, so it wasn't posted.";
  try {
    return await postToChannel(token, channel, msg, file, AbortSignal.timeout(ms));
  } catch (e) {
    return (e as Error)?.name === "TimeoutError" ? `Discord didn't take the post within ${Math.round(ms / 1000)} s.` : "Discord couldn't be reached.";
  }
}
