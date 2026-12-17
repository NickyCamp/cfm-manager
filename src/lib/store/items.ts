// The league store, as data (Nick, 2026-12-16). Edit prices, names and the season dates here.
// The store itself lives in UnbelievaBoat; this list is only used to read its #store-audit-log and count purchases
// (we never keep a second Tickets ledger, PRODUCT.md). Names in the log have varied over time, so each item has a
// tolerant rule (`test`, run on the lower-cased name with arrows normalised to "->"); a name that matches no item is "other".

export type GroupKey = "physical" | "development" | "training" | "customization" | "cap";
export const GROUPS: { key: GroupKey; label: string }[] = [
  { key: "physical", label: "Physical" },
  { key: "development", label: "Development" },
  { key: "training", label: "Training" },
  { key: "customization", label: "Customization" },
  { key: "cap", label: "Cap" },
];

export type StoreItem = {
  key: string;
  /** Column header on the chart. */
  label: string;
  group: GroupKey;
  /** Tickets per unit: one log line's amount divided by this is the quantity bought. */
  price: number;
  /** Older or odd names whose price differed (first match wins over `price`). `null`: the price isn't known, so each log line
   *  counts as 1 unit and is not flagged as a price mismatch. */
  prices?: { test: (n: string) => boolean; price: number | null }[];
  /** Does a (normalised) log name belong to this item? */
  test: (n: string) => boolean;
  /** What it does, in a few words, for items whose effect is not a rule in the code (the store guide shows it). */
  description?: string;
};

const has = (re: RegExp) => (n: string) => re.test(n);
const NS = /\bn\s*->\s*s\b/, SSS = /\bs\s*->\s*ss\b/, SSXF = /\bss\s*->\s*xf\b/;
const OL = /\bol\b/, QB = /\bqb\b/, NONQB = /\bnon[\s-]?qb\b/;
const OL_OTA = /\bol[\s-]*ota\b/, OTA = /\bota\b/, XL = /\bxl\b/;

export const ITEMS: StoreItem[] = [
  { key: "bulking", label: "Bulking Diet", group: "physical", price: 6_000, test: has(/bulking/) },
  { key: "steroid", label: "Steroid", group: "physical", price: 40_000, test: has(/steroid/) },

  { key: "ns", label: "N->S", group: "development", price: 25_000, test: (n) => NS.test(n) && !OL.test(n) },
  { key: "ns_ol", label: "N->S (OL)", group: "development", price: 18_750, test: (n) => NS.test(n) && OL.test(n) },
  { key: "sss", label: "S->SS", group: "development", price: 40_000, test: (n) => SSS.test(n) && !OL.test(n) },
  { key: "sss_ol", label: "S->SS (OL)", group: "development", price: 30_000, test: (n) => SSS.test(n) && OL.test(n) },
  { key: "ssxf", label: "SS->XF (non-QB)", group: "development", price: 20_000, test: (n) => SSXF.test(n) && !OL.test(n) && (NONQB.test(n) || !QB.test(n)) },
  { key: "ssxf_ol", label: "SS->XF (OL)", group: "development", price: 15_000, test: (n) => SSXF.test(n) && OL.test(n) },
  { key: "ssxf_qb", label: "SS->XF (QB)", group: "development", price: 60_000, test: (n) => SSXF.test(n) && !OL.test(n) && !NONQB.test(n) && QB.test(n) },

  { key: "ota", label: "OTA", group: "training", price: 15_000, test: (n) => OTA.test(n) && !OL_OTA.test(n) && !XL.test(n) },
  { key: "ota_xl", label: "OTA-XL", group: "training", price: 18_000, test: (n) => OTA.test(n) && !OL_OTA.test(n) && XL.test(n) },
  { key: "ol_ota", label: "OL-OTA", group: "training", price: 15_000, test: (n) => OL_OTA.test(n) && !XL.test(n) },
  { key: "ol_ota_xl", label: "OL-OTA-XL", group: "training", price: 18_000, test: (n) => OL_OTA.test(n) && XL.test(n) },

  { key: "rookie_name", label: "Rookie Name", group: "customization", price: 8_000, description: "Rename an AutoGen rookie", test: (n) => /rook/.test(n) && /name/.test(n) },
  { key: "throwing_motion", label: "Throwing Motion", group: "customization", price: 20_000, description: "Change a quarterback's throwing motion", test: has(/throwing\s*motion/) },
  { key: "long_snapper", label: "Long Snapper", group: "customization", price: 5_000, description: "Long Snapper school", test: has(/long\s*snapper/) },

  // Every amnesty is one item (Nick, 2026-12-16): it used to be a "50% Amnesity Clause" at a lower price (not known now), later 100%.
  { key: "amnesty", label: "Amnesty", group: "cap", price: 85_000, description: "Cap amnesty on one player", prices: [{ test: (n) => /50\s*%/.test(n), price: null }], test: (n) => /amnes/.test(n) },
];

export const OTHER_KEY = "other";
export const ITEM_BY_KEY = new Map(ITEMS.map((i) => [i.key, i]));

/** Season N's dev-upgrade cap: SS/XF upgrades (all variants together) allowed in season N is N (S1: 1, S2: 2, ...). */
export const DEV_CAP_ITEMS = ["sss", "sss_ol", "ssxf", "ssxf_ol", "ssxf_qb"];
/** Items limited to 1 per season. */
export const ONE_PER_SEASON = ["bulking", "steroid"];
/** Items limited to 1 across the whole cycle (every season), any variant of the item. */
export const ONE_PER_CYCLE = ["amnesty"];

/** A limited item (Bulking Diet, Steroid, SS/XF dev upgrade) bought this many days or fewer before the next season starts, that would
 *  put the member over the season's limit, is counted in the next season instead (people buy early to use next season; Nick, 2026-12-16). */
export const EARLY_BUY_DAYS = 3;
/** The other way across a season boundary (Nick, 2026-12-16): a limited item bought on a season's start day (until the next Eastern
 *  midnight, nothing later) counts in the season that just ended while that season has room under its limit, e.g. a member who
 *  bought no dev upgrade in season 2 and buys one on season 3's start day has it counted in season 2; the rest stay in the new
 *  season. Only the start day is looked at; see placePurchases. */

/** Where each season starts: midnight US Eastern (the league's time; Nick, 2026-12-16) on 2026-08-14, 2026-09-29 and 2026-11-15
 *  (EDT is UTC-4, EST is UTC-5). Index 0 = season 1. Saved per league in settings.storeTracker; seasons added later get
 *  the Eastern midnight of the day they were first seen (time.ts easternMidnight). */
export const DEFAULT_SEASON_STARTS = ["2026-08-14T04:00:00.000Z", "2026-09-29T04:00:00.000Z", "2026-11-15T05:00:00.000Z"];

/** The channel names (the audit log is UnbelievaBoat's; the tracker is ours). */
export const AUDIT_CHANNEL_NAME = "store-audit-log";
export const TRACKER_CHANNEL_NAME = "store-tracker";
/** The Store category and the channel the bot announces purchases and uses in (phase 4). */
export const STORE_CATEGORY_NAME = "Store";
export const PURCHASES_CHANNEL_NAME = "store-purchases";
/** Where the bot says an admin has applied a use (tagging the member), public and read-only like #store-purchases (phase 5). */
export const COMPLETED_CHANNEL_NAME = "store-completed";
/** The guide channel (first in the Store category). */
export const INFO_CHANNEL_NAME = "store-guide";

/** The admins' hidden channel the store queue posts in (Nick made it by hand and gave the bot access, 2026-12-16). Found by saved id, else by one of these
 *  names anywhere in the server (the misspelling is the channel's real name). Adopted as it is: its permissions and place are never changed. */
export const QUEUE_CHANNEL_NAMES = ["admin-store-purchases", "admin-store-puchases"];
