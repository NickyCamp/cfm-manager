"use client";
// The new event page's form: saving or closing goes back to the Redemptions tab, where the draft is listed.
import { useRouter } from "next/navigation";
import type { AdminItem } from "@/lib/redemptions/site";
import { EventEditor } from "./EventEditor";

export function NewEvent({ slug, items }: { slug: string; items: AdminItem[] }) {
  const router = useRouter();
  return <EventEditor slug={slug} items={items} onClose={() => router.replace(`/l/${slug}/admin?tab=redemptions`)} />;
}
