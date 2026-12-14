// Helpers for a refused Madden login in the sync worker.

/** How long to wait before the one delayed retry. A refusal often clears within a few minutes. */
export const LOGIN_RETRY_MS = 90_000;

/** EA's error name and code from its reply, safe to keep in a sync report. The rest of the reply is
 *  never copied, since a login reply can carry session details. */
export function eaReason(detail: string | undefined): string {
  if (!detail) return "";
  const name = /"errorname"\s*:\s*"([A-Z0-9_]{1,60})"/.exec(detail)?.[1];
  const code = /"errorcode"\s*:\s*(\d{1,12})/.exec(detail)?.[1];
  if (name || code) return [name, code].filter(Boolean).join(" ");
  if (/^\s*</.test(detail)) return "a web page instead of a login reply";
  return "an unrecognized reply";
}
