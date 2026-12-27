// /cpugame (Nick): a user with a force plays the opponent's team (on auto) as a CPU game. An admin marks that game
// "played vs the CPU by <team>", and the game audit then checks it: that user's side only, when EA reports it played.
//
// Kept in leagues.settings.cpuGames[year][gameId]. Team, Discord and finding-key ids only, never names (settings are
// read widely). Anything unreadable reads as no mark, so a bad entry costs this feature and nothing else.
//
// No Next.js imports: the sync worker reads this too.

/** A one-line answer the game channel already has, so it isn't said twice. */
export type CpuNote = "clean" | "simmed" | "unknown" | "playoffs";
export type CpuGame = {
  team: number;
  /** The Discord id of the marked user, and of the admin who marked it. */
  user: string; by: string; at: string;
  /** The vs-CPU rules were posted in the game channel. */
  card?: boolean;
  /** Finding keys (auditKeys.ts) already posted in the game channel and in #game-audits. */
  posted?: { channel?: string[]; audit?: string[]; note?: CpuNote };
};
/** settings.cpuGames: season → game id → the mark. */
export type CpuGames = Record<string, Record<string, CpuGame>>;

const object = (x: unknown): Record<string, unknown> => (x && typeof x === "object" && !Array.isArray(x) ? x as Record<string, unknown> : {});

/** This season's marks by game id. */
export function cpuGamesFor(settings: Record<string, unknown> | null | undefined, year: number): Record<string, CpuGame> {
  const out: Record<string, CpuGame> = {};
  for (const [id, e] of Object.entries(object(object(settings?.cpuGames)[String(year)]))) {
    const m = object(e) as Partial<CpuGame>;
    if (typeof m.team !== "number" || typeof m.user !== "string") continue;
    const p = object(m.posted) as NonNullable<CpuGame["posted"]>;
    const keys = (x: unknown) => (Array.isArray(x) ? x.filter((k): k is string => typeof k === "string") : []);
    out[id] = { ...(m as CpuGame), posted: { channel: keys(p.channel), audit: keys(p.audit), ...(p.note ? { note: p.note } : {}) } };
  }
  return out;
}

/** Game id → the marked team, for the game audit (audit.ts). */
export const cpuMarks = (settings: Record<string, unknown> | null | undefined, year: number): Map<number, number> =>
  new Map(Object.entries(cpuGamesFor(settings, year)).map(([id, m]) => [Number(id), m.team]));
