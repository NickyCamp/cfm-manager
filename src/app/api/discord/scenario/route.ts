// GET /api/discord/scenario?l=<slug>&s=<scenario code>&v=<data version>
// The playoff calculator's picture: what Discord shows for a scenario link, and the page's download. Unsigned, like the
// page it previews, so it follows the page's visibility: the league row is read as the visitor (a private league is
// only there for its members), and only a public league's picture may be cached for others.
import { renderScenario } from "@/lib/discord/scenarioImage";
import { getLeagueData, getLeagueRow } from "@/lib/league/load";
import { scenarioData } from "@/lib/league/scenarioData";
import { supabaseUser } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const maxDuration = 30;

/** Anything but a clear yes keeps the picture out of shared caches. */
async function isPublic(slug: string) {
  if (process.env.LOCAL_LEAGUE_DATA) return true;
  const { data, error } = await (await supabaseUser()).from("leagues").select("is_public").eq("slug", slug).maybeSingle();
  if (error) console.error(`scenario picture: league ${slug}: ${error.message}`);
  return Boolean(data?.is_public);
}

export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  const slug = q.get("l") || "", code = q.get("s") || "";
  if (!/^[a-z0-9-]{1,60}$/i.test(slug) || code.length > 400) return new Response("Not found", { status: 404 });
  try {
    const row = await getLeagueRow(slug);
    const d = row && (await getLeagueData(slug));
    if (!row || !d) return new Response("Not found", { status: 404 });
    // the version in the link changes with the data, so a public picture can be kept
    const cache = (await isPublic(slug)) ? "public, max-age=600, s-maxage=3600" : "private, no-store";
    return await renderScenario(scenarioData(d), row.name, code, cache);
  } catch (e) {
    console.error("scenario picture", slug, (e as Error).message);
    return new Response("The picture couldn't be drawn.", { status: 500, headers: { "cache-control": "no-store" } });
  }
}
