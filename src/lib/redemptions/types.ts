// Holiday redemptions (migration 0024): the data as the code passes it around. An admin makes an event with options and publishes it; a
// member picks one option; what they hold is derived from it (holdings.ts).

/** What a special grant is. `custom`: an admin does the text as written. */
export type SpecialDef = { kind: "mini_or_bulk" } | { kind: "custom"; text: string };

export type OptionItem = { id: string; grantKey: string; label: string; qty: number; special: SpecialDef | null };
export type RedemptionOption = { id: string; label: string; items: OptionItem[] };
export type RedemptionEvent = {
  id: string;
  title: string;
  /** ISO times. */
  opensAt: string;
  closesAt: string;
  /** Unused items expire then; null: never. */
  useBy: string | null;
  countLimits: boolean;
  applyRatingCaps: boolean;
  /** null: a draft, which members never see. */
  publishedAt: string | null;
  options: RedemptionOption[];
};

export type Redemption = {
  id: string;
  eventId: string;
  discordUserId: string;
  optionId: string;
  status: "active" | "cancelled";
  redeemedAt: string;
};

export type GrantUseStatus = "pending" | "applied" | "cancelling" | "cancelled";
/** A granted item used on a player, as far as holdings need it. */
export type GrantUse = { redemptionId: string; optionItemId: string; qty: number; status: GrantUseStatus };

// ---------- what the editor sends ----------

export type ItemInput = { grantKey: string; qty: number; /** 'special:custom' only: what the admin does. */ text?: string };
export type OptionInput = { label?: string; items: ItemInput[] };
export type EventInput = {
  title: string;
  /** ISO times with a time zone. */
  opensAt: string;
  closesAt: string;
  useBy: string | null;
  countLimits: boolean;
  applyRatingCaps: boolean;
  options: OptionInput[];
};
