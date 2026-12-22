// The admin's side of the store's settings (app/api/leagues/[slug]/store/catalog): read the league's catalog, save a new one. The
// commissioner only, the same check as the redemption admin routes. After a save the Discord store guide is brought up to date in the
// background; nothing there can fail the save. What the routes need from outside is passed in, so the tests stand in for it.
import { isCommissioner, viewer } from "@/lib/marketStore";
import { discordOfUser } from "@/lib/tickets";
import { loadCatalog, saveCatalog, type LoadedCatalog, type SavedCatalog } from "./catalogDoc/db";
import { afterResponse } from "./site";

export type CatalogReply = { status: number; body: Record<string, unknown> };

export type CatalogApiDeps = {
  viewer(slug: string): Promise<{ userId: string | null; leagueId: string | null }>;
  isAdmin(leagueId: string, userId: string): Promise<boolean>;
  discordId(userId: string): Promise<string | null>;
  load(leagueId: string): Promise<LoadedCatalog>;
  save(leagueId: string, doc: unknown, version: number, by: string, added: string[]): Promise<SavedCatalog>;
  /** After the answer: the store guide in Discord, for a league that has the store channels. */
  refresh(slug: string): void;
};

const realDeps: CatalogApiDeps = {
  viewer,
  isAdmin: isCommissioner,
  discordId: async (userId) => (await discordOfUser(userId).catch(() => null))?.id ?? null,
  load: (leagueId) => loadCatalog(leagueId),
  save: (leagueId, doc, version, by, added) => saveCatalog(leagueId, doc, version, by, undefined, added),
  refresh: (slug) => afterResponse(async () => (await import("@/lib/discord/storeTracker")).refreshStoreGuide(slug)),
};

const refuse = (status: number, error: string): CatalogReply => ({ status, body: { ok: false, error } });
const BROKEN = "Something went wrong. Try again shortly.";

/** The signed-in commissioner of this league, or the refusal. */
async function admin(slug: string, deps: CatalogApiDeps): Promise<{ leagueId: string; userId: string } | CatalogReply> {
  const v = await deps.viewer(slug);
  if (!v.userId) return refuse(401, "Sign in first.");
  if (!v.leagueId || !(await deps.isAdmin(v.leagueId, v.userId).catch(() => false))) return refuse(403, "Only the league's commissioner can do that.");
  return { leagueId: v.leagueId, userId: v.userId };
}

/** GET: { ok, catalog, version, saved }. `version` 0 and `saved` false: nothing saved yet, this is the built-in store. */
export async function getStoreCatalog(slug: string, deps: CatalogApiDeps = realDeps): Promise<CatalogReply> {
  try {
    const who = await admin(slug, deps);
    if ("status" in who) return who;
    const r = await deps.load(who.leagueId);
    if (r.ok) return { status: 200, body: { ok: true, catalog: r.catalog, version: r.version, saved: r.saved } };
    // a saved document the parser refuses: its version lets a save replace it
    return { status: 503, body: { ok: false, error: r.error, ...(r.version == null ? {} : { version: r.version, errors: r.errors }) } };
  } catch (e) {
    console.error("store catalog: the read failed", e);
    return refuse(500, BROKEN);
  }
}

/** PUT { catalog, version, added }: `version` is the one that was loaded, `added` the keys of the items made new since. */
export async function putStoreCatalog(slug: string, input: Record<string, unknown> | null, deps: CatalogApiDeps = realDeps): Promise<CatalogReply> {
  try {
    const who = await admin(slug, deps);
    if ("status" in who) return who;
    const version = input?.version;
    if (!input || typeof version !== "number" || !Number.isInteger(version) || version < 0) return refuse(400, "That request wasn't understood.");
    const by = (await deps.discordId(who.userId).catch(() => null)) ?? who.userId;
    const added = Array.isArray(input.added) ? input.added.filter((k): k is string => typeof k === "string") : [];
    const r = await deps.save(who.leagueId, input.catalog, version, by, added);
    if (!r.ok) {
      const status = r.code === "invalid" ? 400 : r.code === "conflict" ? 409 : 503;
      return { status, body: { ok: false, code: r.code, error: r.error, ...(r.errors ? { errors: r.errors } : {}) } };
    }
    // never part of the answer: what was saved is saved
    try { deps.refresh(slug); } catch (e) { console.error("store catalog: couldn't start the guide refresh", e); }
    return { status: 200, body: { ok: true, catalog: r.catalog, version: r.version, ...(r.note ? { note: r.note } : {}) } };
  } catch (e) {
    console.error("store catalog: the save failed", e);
    return refuse(500, BROKEN);
  }
}
