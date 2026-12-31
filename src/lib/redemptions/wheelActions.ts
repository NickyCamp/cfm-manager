// Making and posting a wheel, giving a member the reward their roll landed on, and the coin flip. Pure of I/O: the database and the clock
// are passed in (the real one is wheelDb.ts). Who may do any of this is the caller's check: a league admin, on the site or in Discord.
import type { Catalog } from "@/lib/store/catalogDoc/types";
import {
  cleanOptions, isId, LABEL_MAX, TITLE_MAX, type CleanItem, type ErrCode, type Fail, type RedemptionDb, type SaveResult,
} from "./actions";
import { isExpired, isPublished } from "./holdings";
import { DEFAULT_REDEMPTION_CATALOG } from "./inventory";
import type { Flip, RedemptionEvent, RedemptionOption, Roll } from "./types";
import { optionForRoll, ROLL_MAX, rollText, seasonAtPost, weekPassed, WHEEL_OPTIONS_MAX, WHEEL_WEEKS, weekHeld, type SeasonNow } from "./wheel";

export type WheelFields = { title: string; useByWeek: number; /** Follow the store's OTA caps (wheel.ts). Left out: as it is (a new wheel: no). */ storeCaps?: boolean };
export type CleanReward = { label: string; roll: Roll; items: CleanItem[] };

/** Reads where the league stands in the synced data, only when it is needed. null: it couldn't be read. */
export type SeasonRead = () => Promise<SeasonNow | null>;

/** The database side, for one league. Methods throw RedemptionsUnavailable when something can't be read or saved. */
export type WheelDb = Pick<RedemptionDb, "event" | "hasRedemption" | "activeRedemption" | "lock" | "unlock"> & {
  /** Creates (eventId null; a draft) or saves a wheel, all or nothing. options null: leave them. "locked": someone has a reward and the
   *  rewards would have changed. A changed week takes `season` as the season it is in; "closed": the use-by is stamped, so the week stays;
   *  "changed": the week of a posted wheel would change with no season given (it was posted a moment ago). "caps_locked": the store caps
   *  setting of a posted wheel would change. "caps_not_ready": it would be turned on before migration 0038 is run. */
  saveWheel(eventId: string | null, fields: WheelFields, options: CleanReward[] | null, by: string, season?: number): Promise<SaveResult | { status: "changed" } | { status: "closed" } | { status: "caps_locked" } | { status: "caps_not_ready" }>;
  /** One conditional update, draft -> posted, with the season its use-by week is in (any earlier use-by is dropped). False when it
   *  wasn't a draft, or its week isn't `week` any more. */
  publishWheel(eventId: string, by: string, at: string, season: number, week: number): Promise<boolean>;
  /** Has the member a use from this wheel, in any status, on any reward they have had from it? */
  hasUsed(eventId: string, discordId: string): Promise<boolean>;
  /** "already": the member has a reward from this wheel (the unique index). "changed": that reward isn't there any more. "hidden": the
   *  wheel is a draft (again). */
  assign(row: { eventId: string; discordId: string; optionId: string; by: string }): Promise<"ok" | "already" | "changed" | "hidden">;
  /** One conditional update of an active reward that hasn't been flipped. False when this call didn't change it. */
  flip(redemptionId: string, flip: Flip, by: string, at: string): Promise<boolean>;
};

const fail = (code: ErrCode, error: string, errors?: string[]): Fail => ({ ok: false, code, error, ...(errors ? { errors } : {}) });
const invalid = (errors: string[]): Fail => fail("invalid", errors[0], errors);
const badRequest = () => fail("bad", "That request wasn't understood.");
const NO_WHEEL_TEXT = "That wheel doesn't exist any more. Reload the page.";
const noWheel = () => fail("not_found", NO_WHEEL_TEXT);
const BUSY_TEXT = "That member has a request going through. Try again in a minute.";
const CAPS_LOCKED_TEXT = "This wheel is posted, so whether it follows the store's OTA caps can't change. Nothing was saved. That can only be changed while the wheel is a draft.";
const CAPS_NOT_READY_TEXT = "Following the store's OTA caps needs a database update (migration 0038) that hasn't been applied. Nothing was saved. Untick it to save the wheel, or tell the site's owner.";
const capsLocked = () => fail("locked", CAPS_LOCKED_TEXT);
const capsNotReady = () => fail("unavailable", CAPS_NOT_READY_TEXT);
const LOCKED_REWARDS_TEXT = "Someone has already been given a reward, so the rewards and roll numbers can't change. The title and week still can.";

async function wheelOf(db: Pick<RedemptionDb, "event">, eventId: string): Promise<RedemptionEvent | null> {
  const event = await db.event(eventId);
  return event?.kind === "wheel" ? event : null;
}

// ---------- checking what the editor sent ----------

const record = (x: unknown): Record<string, unknown> => (x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : {});
const whole = (x: unknown): number | null => {
  const n = typeof x === "number" ? x : typeof x === "string" && x.trim() ? Number(x) : NaN;
  return Number.isInteger(n) ? n : null;
};

type Checked<T> = { ok: true; value: T } | { ok: false; errors: string[] };

export function cleanWheelHeader(raw: unknown): Checked<WheelFields> {
  const r = record(raw), errors: string[] = [];
  const title = typeof r.title === "string" ? r.title.trim() : "";
  if (!title) errors.push("Give the wheel a title.");
  else if (title.length > TITLE_MAX) errors.push(`The title is too long (${TITLE_MAX} characters at most).`);
  const week = whole(r.useByWeek);
  if (week == null || week < 1 || week > WHEEL_WEEKS) errors.push(`Set the use-by week (1 to ${WHEEL_WEEKS}).`);
  const storeCaps = typeof r.storeCaps === "boolean" ? { storeCaps: r.storeCaps } : {};
  return errors.length || week == null ? { ok: false, errors } : { ok: true, value: { title, useByWeek: week, ...storeCaps } };
}

/** The rewards: a name, a roll range and items each. Ranges may leave gaps but never overlap. `had`: the wheel's own rewards, whose items
 *  may be kept though the inventory dropped them since. */
export function cleanRewards(raw: unknown, catalog: Catalog = DEFAULT_REDEMPTION_CATALOG, had: readonly RedemptionOption[] = []): Checked<CleanReward[]> {
  if (!Array.isArray(raw) || raw.length === 0) return { ok: false, errors: ["Add at least one reward."] };
  if (raw.length > WHEEL_OPTIONS_MAX) return { ok: false, errors: [`A wheel has ${WHEEL_OPTIONS_MAX} rewards at most.`] };
  const errors: string[] = [], out: CleanReward[] = [], labels = new Set<string>();
  raw.forEach((o, n) => {
    const r = record(o), fallback = `Reward ${n + 1}`;
    const label = (typeof r.label === "string" ? r.label.trim() : "") || fallback;
    if (label.length > LABEL_MAX) errors.push(`${fallback}'s name is too long (${LABEL_MAX} characters at most).`);
    if (labels.has(label.toLowerCase())) errors.push(`Two rewards are called "${label}".`);
    labels.add(label.toLowerCase());
    const min = whole(r.rollMin), max = r.rollMax === "" || r.rollMax == null ? min : whole(r.rollMax);
    const rolled = min != null && max != null && min >= 0 && max >= min && max <= ROLL_MAX;
    if (!rolled) errors.push(`${label}: set its roll numbers (0 to ${ROLL_MAX}, the first no higher than the second).`);
    // the items are checked as a special event's are
    const items = cleanOptions([{ label, items: r.items }], catalog, had);
    if (!items.ok) errors.push(...items.errors);
    else if (rolled) out.push({ label, roll: { min, max }, items: items.value[0].items });
  });
  const sorted = [...out].sort((a, b) => a.roll.min - b.roll.min);
  let widest = sorted[0];
  for (const o of sorted.slice(1)) {
    if (o.roll.min <= widest.roll.max) errors.push(`"${widest.label}" (${rollText(widest.roll)}) and "${o.label}" (${rollText(o.roll)}) share roll numbers.`);
    if (o.roll.max > widest.roll.max) widest = o;
  }
  return errors.length ? { ok: false, errors } : { ok: true, value: out };
}

/** The same names, roll numbers, items, quantities and custom texts, in the same order? */
function sameRewards(saved: readonly RedemptionOption[], next: readonly CleanReward[]): boolean {
  const shape = (os: readonly { label: string; roll?: Roll; items: readonly CleanItem[] }[]) =>
    JSON.stringify(os.map((o) => [o.label, o.roll?.min, o.roll?.max, o.items.map((i) => [i.grantKey, i.qty, i.special?.kind === "custom" ? i.special.text : ""])]));
  return shape(saved) === shape(next);
}

// ---------- the wheel ----------

export type WheelSaved = { ok: true; id: string };

/** A new wheel is a draft. */
export async function createWheel(db: WheelDb, raw: unknown, by: string, catalog: Catalog = DEFAULT_REDEMPTION_CATALOG): Promise<WheelSaved | Fail> {
  const head = cleanWheelHeader(raw), rewards = cleanRewards(record(raw).options, catalog);
  if (!head.ok || !rewards.ok) return invalid([...(head.ok ? [] : head.errors), ...(rewards.ok ? [] : rewards.errors)]);
  const saved = await db.saveWheel(null, head.value, rewards.value, by);
  if (saved.status === "caps_not_ready") return capsNotReady();
  return saved.status === "ok" ? { ok: true, id: saved.id } : fail("bad", "The wheel couldn't be saved.");
}

const weekClosed = (wheel: RedemptionEvent) =>
  fail("locked", `${wheel.title}'s use-by (the advance out of Week ${wheel.useByWeek}) has passed, so its week can't change. Nothing was saved. Make a new wheel instead; the title can still be changed.`);

/** The title can always change; whether the wheel follows the store's OTA caps only while it is a draft. The week can change until it has passed (wheel.ts weekHeld); the new week of a wheel that has been posted
 *  (live, or back in draft) is placed in a
 *  season as posting does, and one the regular season is already past is refused. `options` may be left out; once anyone has a reward they
 *  can't change at all. */
export async function updateWheel(db: WheelDb, eventId: unknown, raw: unknown, by: string, season: SeasonRead, catalog: Catalog = DEFAULT_REDEMPTION_CATALOG): Promise<WheelSaved | Fail> {
  if (!isId(eventId)) return badRequest();
  const current = await wheelOf(db, eventId);
  if (!current) return noWheel();
  const head = cleanWheelHeader(raw), r = record(raw);
  const rewards = r.options === undefined ? null : cleanRewards(r.options, catalog, current.options);
  if (!head.ok || (rewards && !rewards.ok)) return invalid([...(head.ok ? [] : head.errors), ...(rewards && !rewards.ok ? rewards.errors : [])]);
  // a reward a member holds never changes its rules (Nick, 2026-12-31); the database refuses it too, for one posted a moment ago
  if (head.value.storeCaps !== undefined && head.value.storeCaps !== Boolean(current.storeCaps) && isPublished(current)) return capsLocked();
  // unchanged rewards aren't rewritten: their ids stay, so a reward an admin is about to give is still there
  const changed = rewards?.ok && !sameRewards(current.options, rewards.value) ? rewards.value : null;
  if (changed && (await db.hasRedemption(eventId))) return fail("locked", LOCKED_REWARDS_TEXT);
  let to: number | undefined;
  const week = head.value.useByWeek;
  if (week !== current.useByWeek) {
    // the league data is only needed for a wheel that has been posted and isn't stamped
    const now = current.useBy == null && current.useBySeason != null ? await season() : null;
    const held = weekHeld(current, now);
    if (held === "passed") return weekClosed(current);
    if (held === "unknown") return fail("unavailable", `Couldn't read the league data, which says whether Week ${current.useByWeek} has passed. Nothing was saved. Try again in a minute.`);
    if (now) {
      const at = seasonAtPost(now, week);
      if ("passed" in at) return fail("bad", `The league is already in Week ${now.week + 1}, past the end of Week ${week}. Set a later use-by week. Nothing was saved.`);
      to = at.season;
    }
  }
  const saved = await db.saveWheel(eventId, head.value, changed, by, to);
  if (saved.status === "closed") return weekClosed(current);
  if (saved.status === "changed") return fail("changed", "The wheel changed just now. Nothing was saved. Reload the page and save again.");
  if (saved.status === "locked") return fail("locked", LOCKED_REWARDS_TEXT);
  if (saved.status === "not_found") return noWheel();
  if (saved.status === "caps_locked") return capsLocked();
  if (saved.status === "caps_not_ready") return capsNotReady();
  return { ok: true, id: saved.id };
}

export type WheelPosted = { ok: true; id: string; title: string; week: number; season: number; /** It runs to next season's week. */ nextSeason: boolean };

/** Draft -> posted: /wheelassign works from now. `season`: where the league stands, from the synced data (null: it couldn't be read, and
 *  then nothing is posted: the use-by week could not be placed in a season). */
export async function postWheel(db: WheelDb, now: Date, season: SeasonNow | null, input: { eventId: unknown; by: string }): Promise<WheelPosted | Fail> {
  if (!isId(input.eventId)) return badRequest();
  const wheel = await wheelOf(db, input.eventId);
  if (!wheel) return noWheel();
  const already = () => fail("already", `${wheel.title} is already posted.`);
  if (isPublished(wheel)) return already();
  const week = wheel.useByWeek!;
  // posted once, pulled back, and its week has passed since: it stays closed (Nick, 2026-12-29)
  if (weekHeld(wheel, season) === "passed") {
    return fail("expired", `${wheel.title}'s use-by (the advance out of Week ${week}) has passed, so it can't be posted again. Nothing was posted. A passed wheel stays closed: make a new one.`);
  }
  if (!season) return fail("unavailable", `Couldn't read the league data, which says where Week ${week} stands. Nothing was posted. Try again in a minute.`);
  const at = seasonAtPost(season, week);
  if ("passed" in at) return fail("bad", `The league is already in Week ${season.week + 1}, past the end of Week ${week}. Set a later use-by week, then post it.`);
  if (!(await db.publishWheel(wheel.id, input.by, now.toISOString(), at.season, week))) {
    // posted by someone else, or its week was edited between the read and the write
    const after = await wheelOf(db, wheel.id);
    return after && !isPublished(after) ? fail("changed", "The wheel changed just now. Nothing was posted. Reload the page and post it again.") : already();
  }
  return { ok: true, id: wheel.id, title: wheel.title, week, season: at.season, nextSeason: at.season > season.year };
}

// ---------- the use-by ----------

/** Why nothing can be given or flipped on this wheel any more, or null. The stamped date decides, and so does the synced league data
 *  before the cron has stamped it. Data that can't be read refuses too: the week may be over. */
async function closed(wheel: RedemptionEvent, now: Date, season: SeasonRead, nothing: string, instead: string): Promise<Fail | null> {
  const week = wheel.useByWeek!, was = wheel.useBySeason;
  const stamped = isExpired(wheel.useBy, now);
  const at = await season();
  if (!stamped) {
    if (!at) return fail("unavailable", `Couldn't read the league data, so there's no telling whether Week ${week} has passed. ${nothing} Try again in a minute.`);
    if (was == null || !weekPassed(at, was, week)) return null;
  }
  // over, for good (weekHeld): the message only says which way
  const next = at ? seasonAtPost(at, WHEEL_WEEKS) : null;
  if (was != null && next && "season" in next && next.season > was) {
    return fail("expired", `${wheel.title} ran to Week ${week} of the ${was} season, which is over, so ${instead}. ${nothing} Make a new wheel for this season.`);
  }
  return fail("expired", `${wheel.title}'s use-by (the advance out of Week ${week}) has passed, so ${instead}. ${nothing} A passed wheel stays closed: make a new one.`);
}

// ---------- giving a reward ----------

type RewardItem = { label: string; qty: number };
export type Assigned = { ok: true; title: string; option: string; roll: Roll; items: RewardItem[]; week: number };

/** The member's reward from a posted wheel: the one picked from the list, or the one their roll number lands on (both must then agree). */
export async function assignReward(db: WheelDb, now: Date, input: { eventId: unknown; discordId: string; optionId?: unknown; roll?: unknown; by: string; requestId: string; season: SeasonRead }): Promise<Assigned | Fail> {
  const { eventId, discordId, by, requestId } = input;
  if (!isId(eventId) || !discordId || !by) return badRequest();
  const wheel = await wheelOf(db, eventId);
  if (!wheel) return noWheel();
  if (!isPublished(wheel)) return fail("not_open", `${wheel.title} isn't posted yet. Post it on the site first.`);
  const over = await closed(wheel, now, input.season, "Nothing was given.", "a reward from it would already be expired");
  // A reward they hold already is answered even on a closed wheel or with the season unread: running the command again is how a post it
  // missed goes out, and it must never read as "nothing was given"
  if (over && !(await db.activeRedemption(wheel.id, discordId))) return over;

  const hasRoll = input.roll != null && input.roll !== "", hasPick = input.optionId != null && input.optionId !== "";
  if (!hasRoll && !hasPick) return fail("bad", "Pick the reward, or type the number they rolled.");
  let option: RedemptionOption | undefined;
  if (hasPick) {
    option = wheel.options.find((o) => o.id === input.optionId);
    if (!option) return fail("changed", `Pick the reward from the list: that one isn't on ${wheel.title}.`);
  }
  if (hasRoll) {
    const roll = whole(input.roll);
    const landed = roll == null ? undefined : optionForRoll(wheel.options, roll);
    if (!landed) return fail("bad", `No reward on ${wheel.title} covers a roll of ${String(input.roll)}.`);
    if (option && option.id !== landed.id) return fail("bad", `A roll of ${roll} lands on ${landed.label}, not ${option.label}. Nothing was given.`);
    option = landed;
  }
  if (!option?.roll) return fail("changed", "That reward has no roll numbers. Save the wheel again on the site.");

  // the member's lock, which a cancel on the site and using an item also take
  if ((await db.lock(discordId, requestId)) !== "ok") return fail("busy", BUSY_TEXT);
  try {
    const held = () => {
      return fail("already", `They already have a reward from ${wheel.title}. Cancel it on the site to give another.`);
    };
    const mine = await db.activeRedemption(wheel.id, discordId);
    if (mine) {
      const label = wheel.options.find((o) => o.id === mine.optionId)?.label ?? "a reward";
      return fail("already", `They already have ${label} from ${wheel.title}.${over ? "" : " Cancel it on the site to give another."}`);
    }
    if (over) return over; // cancelled while this waited
    const added = await db.assign({ eventId: wheel.id, discordId, optionId: option.id, by });
    if (added === "already") return held();
    if (added === "changed") return fail("changed", "The rewards changed just now. Pick from the list again.");
    if (added === "hidden") return fail("not_open", `${wheel.title} isn't posted any more.`);
    return { ok: true, title: wheel.title, option: option.label, roll: option.roll, items: option.items.map((i) => ({ label: i.label, qty: i.qty })), week: wheel.useByWeek! };
  } finally {
    await db.unlock(discordId, requestId);
  }
}

// ---------- the coin flip ----------

export type Flipped = { ok: true; redemptionId: string; title: string; option: string; /** What they hold from it now. */ items: RewardItem[] };

/** Double or nothing, once, before the use-by, and only while the member has never used anything from this wheel: a cancelled or refunded
 *  use counts, and so does one from an earlier reward of theirs that was cancelled. */
export async function flipReward(db: WheelDb, now: Date, input: { eventId: unknown; discordId: string; flip: Flip; by: string; requestId: string; season: SeasonRead }): Promise<Flipped | (Fail & { /** The reward, when this very flip is recorded already. */ same?: string })> {
  const { eventId, discordId, flip, by, requestId } = input;
  if (!isId(eventId) || !discordId || !by) return badRequest();
  const wheel = await wheelOf(db, eventId);
  if (!wheel) return noWheel();
  if (!isPublished(wheel)) return fail("not_open", `${wheel.title} isn't posted yet.`);
  const over = await closed(wheel, now, input.season, "Nothing was changed.", "there's no coin flip any more");
  // the same flip, recorded already, is answered whatever the wheel: a run again for a missed post
  if (over && (await db.activeRedemption(wheel.id, discordId))?.flip !== flip) return over;
  // held from here to the write: a use can't be made in between, nor the other side of the coin recorded
  if ((await db.lock(discordId, requestId)) !== "ok") return fail("busy", BUSY_TEXT);
  try {
    const mine = await db.activeRedemption(wheel.id, discordId);
    const option = mine && wheel.options.find((o) => o.id === mine.optionId);
    if (!mine || !option) return fail("not_held", `They don't have a reward from ${wheel.title}.`);
    const final = (was: Flip, id: string) => ({ ...fail("already", `${option.label} was already ${was}. There's one coin flip, so it's final.`), ...(was === flip ? { same: id } : {}) });
    if (mine.flip) return final(mine.flip, mine.id);
    if (over) return over; // cancelled while this waited
    if (await db.hasUsed(wheel.id, discordId)) return fail("has_uses", `Something from ${wheel.title} has already been used, so it can't be flipped. A cancelled use counts.`);
    if (!(await db.flip(mine.id, flip, by, now.toISOString()))) {
      const after = await db.activeRedemption(wheel.id, discordId);
      return after?.flip ? final(after.flip, after.id) : fail("changed", "That reward changed just now. Try again.");
    }
    const items = option.items.map((i) => ({ label: i.label, qty: flip === "doubled" ? i.qty * 2 : 0 }));
    return { ok: true, redemptionId: mine.id, title: wheel.title, option: option.label, items };
  } finally {
    await db.unlock(discordId, requestId);
  }
}
