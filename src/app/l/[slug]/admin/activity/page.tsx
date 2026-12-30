import type { Metadata } from "next";
import Link from "next/link";
import { isCommissioner, viewer } from "@/lib/marketStore";
import { activityAdminData } from "@/lib/discord/activityAdmin";
import { ActivityAdmin } from "./ActivityAdmin";

export const metadata: Metadata = { title: "Activity" };
type Props = { params: Promise<{ slug: string }> };

// Admin → Activity (Nick, 2026-12-02): the fixes that used to need a code change (a team's new user,
// a team that was a CPU, one game's count, the league's past seasons), for the commissioner.
export default async function ActivityAdminPage({ params }: Props) {
  const { slug } = await params;
  const v = await viewer(slug);
  const commish = Boolean(v.leagueId && v.userId && (await isCommissioner(v.leagueId, v.userId).catch(() => false)));
  if (!commish) {
    return (
      <main className="page league-page"><div className="wrap">
        <h2>Activity</h2>
        <p className="muted">{!v.userId ? "Sign in to see this page." : "Only the league's commissioner can use the admin panel."}</p>
      </div></main>
    );
  }
  const data = await activityAdminData(slug);
  return (
    <main className="page league-page markets-page">
      <div className="wrap">
        <h2>Activity</h2>
        <p className="muted" style={{ maxWidth: "75ch" }}>
          Fix activity tracking when the league changes: a team&apos;s new user, a team that was a CPU, one game&apos;s count, past seasons, or give out free misses.
          Every change is logged, posted in #activity-tracker-week, and the counts and charts are redone right away.{" "}
          <Link href={`/l/${slug}/admin?tab=activity`}>Season totals and payouts</Link>
        </p>
        {data ? <ActivityAdmin slug={slug} data={data} /> : <p className="muted">Activity tracking isn&apos;t set up yet: an admin runs <code>/activitychannels</code> in the league&apos;s Discord first.</p>}
      </div>
    </main>
  );
}
