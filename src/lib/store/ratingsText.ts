// OTA ratings typed as text, for /store use in Discord (Nick, 2026-12-16): "AWR+4 MCV+3", "awr 4, mcv 3", "AWR4 mcv+3".
// Pure: no Discord, no database. This only reads the words; the OTA rules (limits, caps, who can take what) are checkOtaUse's,
// and the server checks every use again.
import { OTA_ATTRIBUTES, RATING_NAMES } from "./catalogDoc/codes";

export type RatingsParse = { ok: true; add: Record<string, number> } | { ok: false; error: string };

/** The codes an OTA can raise by default. An item's own (catalogDoc/lookup.ts attributesOf) is passed to parseRatings. */
const DEFAULT_CODES = Object.keys(OTA_ATTRIBUTES);
/** The default ones, for a message. */
export const ALLOWED_CODES = DEFAULT_CODES.join(", ");
/** An example that is always right. */
export const RATINGS_EXAMPLE = "AWR+4 MCV+3";

/** The longest text read (the command's option is shorter). */
const MAX_TEXT = 200;

/**
 * Reads a list of rating codes with their points. Codes are case-insensitive; the "+" is optional; spaces, commas, semicolons, slashes
 * and "and" separate. The same code twice is added together. Unknown codes and anything that isn't a code with its points are refused
 * with what was wrong; the allowed codes are listed for an unknown one.
 */
export function parseRatings(text: string, allowed: readonly string[] = DEFAULT_CODES): RatingsParse {
  const raw = String(text ?? "");
  if (raw.length > MAX_TEXT) return { ok: false, error: `That's too long to read (${raw.length} characters). Write each rating with its points, like \`${RATINGS_EXAMPLE}\`.` };
  const re = /([A-Za-z]+)\s*[:=]?\s*\+?\s*(\d+)/g;
  const add: Record<string, number> = {};
  let rest = "", last = 0, any = false;
  for (let m = re.exec(raw); m; m = re.exec(raw)) {
    rest += raw.slice(last, m.index) + " ";
    last = m.index + m[0].length;
    any = true;
    const code = m[1].toUpperCase();
    if (!allowed.includes(code)) {
      if (!Object.hasOwn(RATING_NAMES, code)) return { ok: false, error: `I don't know the rating "${m[1].slice(0, 12)}". The ratings an OTA can raise: ${allowed.join(", ")}.` };
      return { ok: false, error: `${code} (${RATING_NAMES[code]}) can't be raised with an OTA: OTAs skip ${Object.keys(RATING_NAMES).filter((c) => !allowed.includes(c)).join(", ")}.` };
    }
    const pts = Number(m[2]);
    if (!Number.isInteger(pts) || pts < 1 || pts > 99) return { ok: false, error: `${code}: the points must be a whole number from 1 up.` };
    add[code] = (add[code] || 0) + pts;
  }
  rest += raw.slice(last);
  if (!any) return { ok: false, error: `Write each rating with its points, like \`${RATINGS_EXAMPLE}\`.` };
  // whatever is left between the pairs must be separators; a code with no points ("MCV") or a minus sign is refused, not guessed at
  const junk = rest.replace(/\band\b/gi, " ").replace(/[\s,;/&+]+/g, " ").trim();
  if (junk) return { ok: false, error: `I couldn't read "${junk.slice(0, 30)}". Write each rating with its points, like \`${RATINGS_EXAMPLE}\`.` };
  return { ok: true, add };
}

/** The points as text again, one canonical form ("AWR+4 MCV+3"): what a confirmation carries and parseRatings reads back. */
export const formatRatings = (add: Record<string, number>): string => Object.entries(add).map(([a, n]) => `${a}+${n}`).join(" ");
