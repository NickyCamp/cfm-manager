import { redirect } from "next/navigation";

// The picks each team holds are on the Draft tab (Nick, 2026-12-31); old links and Discord posts land there.
export default async function DraftPicks({ params, searchParams }: { params: Promise<{ slug: string }>; searchParams: Promise<{ team?: string }> }) {
  const { slug } = await params;
  const { team } = await searchParams;
  redirect(`/l/${slug}/draft${team ? `?team=${encodeURIComponent(team)}` : ""}`);
}
