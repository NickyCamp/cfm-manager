// Special redemptions (migration 0024): the data as the code passes it around. An admin makes an event with options and publishes it; a
// member picks one option; what they hold is derived from it (holdings.ts).

/** What a special grant is. `custom`: an admin does the text as written. */
export type SpecialDef = { kind: "mini_or_bulk" } | { kind: "custom"; text: string };

export type OptionItem = { id: string; grantKey: string; label: string; qty: number; special: SpecialDef | null };
/** The roll numbers that land on a wheel's reward. */
export type Roll = { min: number; max: number };
export type RedemptionOption = { id: string; label: string; items: OptionItem[]; /** A wheel's reward only. */ roll?: Roll };
export type RedemptionEvent = {
  id: string;
  title: string;
  /** ISO times. */
  opensAt: string;
  closesAt: string;
  /** Unused items expire then; null: never. */
  useBy: string | null;
  /** null: a draft, which members never see. */
  publishedAt: string | null;
  options: RedemptionOption[];
  /** "Use by the advance after the Super Bowl": `useBy` is stamped when that comes (superBowl.ts). Only set when on. */
  useBySuperBowl?: boolean;
  /** A wheel (wheel.ts): members are given its rewards by an admin and never pick. Left out: a special event. */
  kind?: "wheel";
  /** A wheel's use-by: the advance out of this regular-season week, of `useBySeason` (set when it is posted). `useBy` is stamped then. */
  useByWeek?: number;
  useBySeason?: number;
  /** A wheel that follows the store's OTA caps (wheel.ts storeCapped). Only set when on. */
  storeCaps?: boolean;
};

export type Redemption = {
  id: string;
  eventId: string;
  discordUserId: string;
  optionId: string;
  status: "active" | "cancelled";
  redeemedAt: string;
  /** The option items an admin unlocked past the use-by (unlock.ts). Only set when there are any. */
  unlocked?: string[];
  /** A wheel reward's coin flip: final once set. "doubled": twice the items; "busted": none. */
  flip?: Flip;
};
export type Flip = "doubled" | "busted";

export type GrantUseStatus = "pending" | "applied" | "cancelling" | "cancelled" | "refunded";
/** A granted item used on a player, as far as holdings need it. */
export type GrantUse = { redemptionId: string; optionItemId: string; qty: number; status: GrantUseStatus;
  /** When it was made, and for a refunded one when the refund was applied (its applied_at): a unit refunded after the use-by comes back
   *  usable (holdings.ts). Left out by older readers: then nothing comes back late. */
  usedAt?: string; refundedAt?: string | null };

// ---------- what the editor sends ----------

type ItemInput = { grantKey: string; qty: number; /** 'special:custom' only: what the admin does. */ text?: string };
type OptionInput = { label?: string; items: ItemInput[] };
export type EventInput = {
  title: string;
  /** ISO times with a time zone. */
  opensAt: string;
  closesAt: string;
  useBy: string | null;
  options: OptionInput[];
};

// ---------- Discord ----------

/** The channels /redemptionchannels set up (leagues.settings.redemption). */
export type RedemptionChannels = {
  /** The server the ids belong to: a league linked to another one posts nothing until the command is run there. */
  guildId: string;
  categoryId?: string;
  infoChannelId: string;
  logChannelId: string;
  trackerChannelId: string;
  completedChannelId: string;
  /** #spins: members' own channel; the bot posts nothing in it. */
  spinsChannelId?: string;
  /** The admins' own queue channel, adopted by name; never made, moved or locked. Absent: it wasn't found. */
  queueChannelId?: string;
  /** Channels found by name rather than made: their permissions are left alone. */
  adoptedChannelIds?: string[];
};

/** An event's posts in #redemption-info and #redemption-tracker (redemption_events.info_message_ids). */
export type EventPosts = { info: string[]; tracker: string[] };

/** A deleted event's post that is still to be removed: when it was first written down, and how often removing it has failed. */
export type Leftover = { id: string; since: string; tries: number };
/** leagues.settings.redemptionLeftovers. */
export type Leftovers = { info: Leftover[]; tracker: Leftover[] };
