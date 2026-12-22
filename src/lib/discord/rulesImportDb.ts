// Where an imported rules category is kept: table rules_imports (supabase/migrations/0026_rules_imports.sql), one row per
// league, service role only. Never throws.
import type { SupabaseClient } from "@supabase/supabase-js";
import type { RulesImport, RulesImportStore } from "./rulesImport";

const TABLE = "rules_imports";
export const NOT_SET_UP = "The rules import isn't set up yet.";

/** By code alone (Postgres' or PostgREST's "no such table"): anything else mustn't read as "not set up". */
function problem(what: string, leagueId: string, e: { code?: string; message?: string }, otherwise: string) {
  if (e.code === "42P01" || e.code === "PGRST205") return { ok: false as const, error: NOT_SET_UP };
  console.error(`rules import: couldn't ${what} league ${leagueId}'s import: ${e.message}`);
  return { ok: false as const, error: otherwise };
}

export function rulesImportDb(client: () => SupabaseClient): RulesImportStore {
  return {
    async load(leagueId) {
      const unread = "Couldn't read the last import. Try again in a minute.";
      try {
        const { data, error } = await client().from(TABLE).select("import").eq("league_id", leagueId).maybeSingle();
        if (error) return problem("read", leagueId, error, unread);
        return { ok: true, rules: (data?.import as RulesImport | undefined) ?? null };
      } catch (e) {
        return problem("read", leagueId, e as Error, unread);
      }
    },
    async save(leagueId, rules) {
      const unsaved = "Couldn't save the import. Try again in a minute.";
      try {
        const { error } = await client().from(TABLE).upsert({ league_id: leagueId, import: rules, imported_at: rules.importedAt, imported_by: rules.by }, { onConflict: "league_id" });
        return error ? problem("save", leagueId, error, unsaved) : { ok: true };
      } catch (e) {
        return problem("save", leagueId, e as Error, unsaved);
      }
    },
  };
}
