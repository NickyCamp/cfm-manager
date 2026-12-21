// Words and dates shared by the redemption pages. League time is US Eastern, as on the store pages.
import type { EventPhase } from "@/lib/redemptions/holdings";

export const when = (iso: string) => new Date(iso).toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) + " ET";
export const PHASE_TEXT: Record<EventPhase, string> = { upcoming: "Not open yet", open: "Open", closed: "Closed" };
