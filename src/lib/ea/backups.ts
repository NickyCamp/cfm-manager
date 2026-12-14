/** How many other members' accounts a sync tries when the usual one fails. */
export const MAX_BACKUPS = 2;

export type BackupRow = { id: string; user_id: string; console: string };

/** One connection per member, the league's console first. `rows` come newest first; `tried` are the
 *  accounts already used this run, whose members are skipped. */
export function pickBackups(rows: BackupRow[], tried: string[], leagueConsole: string, max = MAX_BACKUPS): string[] {
  const used = new Set(rows.filter((r) => tried.includes(r.id)).map((r) => r.user_id));
  const sorted = [...rows].sort((a, b) => Number(b.console === leagueConsole) - Number(a.console === leagueConsole));
  const out: string[] = [];
  for (const r of sorted) {
    if (out.length >= max) break;
    if (tried.includes(r.id) || used.has(r.user_id)) continue;
    used.add(r.user_id);
    out.push(r.id);
  }
  return out;
}
