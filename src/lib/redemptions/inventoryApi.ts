// The admin's side of the redemption inventory (app/api/leagues/[slug]/redemptions/catalog): read it, save a new one. The store's two
// handlers (the commissioner check and the answers) with the redemption table in place of the store's: their real dependencies are never
// used here, so the store's document is not read or written.
import { isCommissioner, viewer } from "@/lib/marketStore";
import { discordOfUser } from "@/lib/tickets";
import { getStoreCatalog, putStoreCatalog, type CatalogApiDeps, type CatalogReply } from "@/lib/store/catalogApi";
import { loadInventory, saveInventory } from "./inventoryDb";

const realDeps: CatalogApiDeps = {
  viewer,
  isAdmin: isCommissioner,
  discordId: async (userId) => (await discordOfUser(userId).catch(() => null))?.id ?? null,
  load: (leagueId) => loadInventory(leagueId),
  save: (leagueId, doc, version, by, added) => saveInventory(leagueId, doc, version, by, undefined, added),
  refresh: () => {},
};

export const getInventory = (slug: string, deps: CatalogApiDeps = realDeps): Promise<CatalogReply> => getStoreCatalog(slug, deps);
export const putInventory = (slug: string, input: Record<string, unknown> | null, deps: CatalogApiDeps = realDeps): Promise<CatalogReply> => putStoreCatalog(slug, input, deps);
