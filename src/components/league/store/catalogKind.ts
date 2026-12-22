// Which document the catalog editor is editing. The store's is here; the redemption inventory's is with the redemption components, so
// nothing of it is loaded by the Store tab.
import { DEFAULT_CATALOG } from "@/lib/store/catalogDoc/defaults";
import { SITE_PREFIX } from "@/lib/store/catalogDoc/lookup";
import { parseCatalog, type ParsedCatalog } from "@/lib/store/catalogDoc/parse";
import type { Catalog } from "@/lib/store/catalogDoc/types";

export type CatalogKind = {
  /** Tells two editors on one page apart, in element ids and kept unsaved changes. */
  id: string;
  /** Under /api/leagues/<slug>/. */
  api: string;
  builtIn: Catalog;
  /** What the key of an added item starts with. */
  prefix: string;
  parse(doc: unknown): ParsedCatalog;
  /** Members buy these: prices, refunds, sales, early buys and what a limit counts are offered. */
  sold: boolean;
  /** An item that keeps its kind of effect (and, for a fixed boost, its choices). */
  keepsShape(key: string): boolean;
  title: string;
  /** The document in a sentence: "the <name>". */
  name: string;
  intro: string;
  /** A page about it: [path under /l/<slug>/, link text]. */
  link: [string, string];
};

export const STORE_KIND: CatalogKind = {
  id: "", api: "store/catalog", builtIn: DEFAULT_CATALOG, prefix: SITE_PREFIX, parse: (doc) => parseCatalog(doc), sold: true, keepsShape: () => false,
  title: "Store", name: "store", intro: "The items, prices and rules of the store, for the site and Discord. Changes take effect when you save.",
  link: ["admin/store", "Open the store queue"],
};
