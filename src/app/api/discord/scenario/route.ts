// GET /api/discord/scenario?l=<slug>&s=<scenario code>&v=<data version>
// The playoff calculator's picture: what Discord shows for a scenario link, and the page's download. Unsigned, like the
// page it previews, so it follows the page's visibility: the league row is read as the visitor (a private league is
// only there for its members), and only a public league's picture may be cached for others, and only under the data
// version it was drawn from.
import { renderScenario } from "@/lib/discord/scenarioImage";
import { getLeagueData, getLeagueRow } from "@/lib/league/load";
import { scenarioData } from "@/lib/league/scenarioData";
import { scenarioVersion } from "@/lib/league/scenario";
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
    // the version in the link changes with the data: kept only when it's this data's, all of it was read, and it's public
    const keep = q.get("v") === scenarioVersion(d) && !d.overlaysUnread && (await isPublic(slug));
    const img = await renderScenario(scenarioData(d, slug), row.name, code, keep ? "public, max-age=600, s-maxage=3600" : "private, no-store");
    // ImageResponse draws as it's read: read it here, so a failed drawing is an error and not a cached empty 200
    return new Response(await img.arrayBuffer(), { headers: img.headers });
  } catch (e) {
    console.error("scenario picture", slug, e);
    return new Response("The picture couldn't be drawn.", { status: 500, headers: { "cache-control": "no-store" } });
  }
}
