// /cpugame (Nick): a user with a force plays the opponent's team (on auto) as a CPU game. An admin marks that game
// "played vs the CPU by <team>", and the game audit then checks it: that user's side only, when EA reports it played.
//
// Kept in leagues.settings.cpuGames[year][gameId]. Team, Discord and finding-key ids only, never names (settings are
// read widely). Anything unreadable reads as no mark, so a bad entry costs this feature and nothing else.
//
// No Next.js imports: the sync worker reads this too.

/** What the game channel has already been told: the one-line answers aren't said twice, and "no violations" never
 *  follows posted findings. */
export type CpuNote = "clean" | "found" | "simmed" | "unknown";
export type CpuGame = {
  team: number;
  /** The Discord id of the marked user, and of the admin who marked it. */
  user: string; by: string; at: string;
  /** The vs-CPU rules were posted in the game channel. */
  card?: boolean;
  /** Taken off again (/cpugame action:Remove, /set remove). Kept for `posted`, so nothing posts twice if it's marked again. */
  removed?: true;
  /** Finding keys (auditKeys.ts) already posted in the game channel and in #game-audits, whoever was marked then. */
  posted?: { channel?: string[]; audit?: string[]; note?: CpuNote };
};
/** settings.cpuGames: season → game id → the mark. */
export type CpuGames = Record<string, Record<string, CpuGame>>;

type Settings = Record<string, unknown>;
const object = (x: unknown): Record<string, unknown> => (x && typeof x === "object" && !Array.isArray(x) ? x as Record<string, unknown> : {});

function read(e: unknown): CpuGame | undefined {
  const m = object(e) as Partial<CpuGame>;
  if (typeof m.team !== "number" || typeof m.user !== "string") return undefined;
  const p = object(m.posted) as NonNullable<CpuGame["posted"]>;
  const keys = (x: unknown) => (Array.isArray(x) ? x.filter((k): k is string => typeof k === "string") : []);
  return { ...(m as CpuGame), posted: { channel: keys(p.channel), audit: keys(p.audit), ...(p.note ? { note: p.note } : {}) } };
}

const season = (settings: Settings | null | undefined, year: number) => object(object(settings?.cpuGames)[String(year)]);

/** A game's saved entry, a removed one too. */
export const cpuEntry = (settings: Settings | null | undefined, year: number, gameId: number | string): CpuGame | undefined =>
  read(season(settings, year)[String(gameId)]);

/** This season's marks by game id (removed ones left out). */
export function cpuGamesFor(settings: Settings | null | undefined, year: number): Record<string, CpuGame> {
  const out: Record<string, CpuGame> = {};
  for (const [id, e] of Object.entries(season(settings, year))) {
    const m = read(e);
    if (m && !m.removed) out[id] = m;
  }
  return out;
}

/** Game id → the marked team, for the game audit (audit.ts). */
export const cpuMarks = (settings: Settings | null | undefined, year: number): Map<number, number> =>
  new Map(Object.entries(cpuGamesFor(settings, year)).map(([id, m]) => [Number(id), m.team]));

/** The keys these checks have put in #game-audits this season, for marks since removed or moved too. */
export const cpuAuditKeys = (settings: Settings | null | undefined, year: number): Set<string> =>
  new Set(Object.values(season(settings, year)).flatMap((e) => read(e)?.posted?.audit ?? []));

/** Puts an entry back into `settings` (inside a settings save), leaving every other one as it is. */
export function putCpuEntry(settings: Settings, year: number, gameId: number | string, entry: CpuGame): Settings {
  settings.cpuGames = { ...object(settings.cpuGames), [String(year)]: { ...season(settings, year), [String(gameId)]: entry } };
  return settings;
}

/** Takes the mark off a game (inside a settings save). False: there was none. */
export function removeCpuMark(settings: Settings, year: number, gameId: number | string): boolean {
  const cur = cpuEntry(settings, year, gameId);
  if (!cur || cur.removed) return false;
  putCpuEntry(settings, year, gameId, { ...cur, removed: true });
  return true;
}
