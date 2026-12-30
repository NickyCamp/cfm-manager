// Making, editing and publishing redemption events, picking an option, and cancelling a pick. Pure of I/O: the database (RedemptionDb) and
// the clock are passed in, so the tests run it against a fake. The real ones are wired in site.ts and db.ts.
import type { Catalog } from "@/lib/store/catalogDoc/types";
import { countsAsGrantUse, eventPhase, isExpired, isPublished } from "./holdings";
import { DEFAULT_REDEMPTION_CATALOG, grantChoices, grantLabel } from "./inventory";
import { CUSTOM_KEY, CUSTOM_TEXT_MAX, specialOf } from "./specials";
import type { GrantUse, Redemption, RedemptionEvent, RedemptionOption, SpecialDef } from "./types";
import { weekHeld, type SeasonNow } from "./wheel";

export const TITLE_MAX = 80;
export const LABEL_MAX = 40;
export const OPTIONS_MAX = 8;
export const ITEMS_MAX = 20;
export const QTY_MAX = 99;

export type CleanItem = { grantKey: string; label: string; qty: number; special: SpecialDef | null };
export type CleanOption = { label: string; items: CleanItem[] };
export type EventFields = { title: string; opensAt: string; closesAt: string; useBy: string | null };

export type SaveResult = { status: "ok"; id: string } | { status: "locked" } | { status: "not_found" };

/** The database side, for one league. Methods throw RedemptionsUnavailable when the tables aren't there. */
export type RedemptionDb = {
  event(eventId: string): Promise<RedemptionEvent | null>;
  /** Has anyone picked in this event (cancelled picks included)? */
  hasRedemption(eventId: string): Promise<boolean>;
  /** Creates (eventId null; a draft) or saves an event, all or nothing. options null: leave them. "locked": someone picked and the options
   *  would have changed (checked in the same transaction, so a pick can't slip in between). */
  saveEvent(eventId: string | null, fields: EventFields, options: CleanOption[] | null, by: string): Promise<SaveResult>;
  /** One conditional update, draft -> published. False when it wasn't a draft. */
  publishEvent(eventId: string, by: string, at: string): Promise<boolean>;
  /** Back to draft, only while nobody has picked (checked in the same transaction). */
  unpublishEvent(eventId: string): Promise<"ok" | "redeemed" | "not_found">;
  /** One conditional delete, only of a draft (its options and items go with it). False when nothing was deleted. */
  deleteDraft(eventId: string): Promise<boolean>;
  activeRedemption(eventId: string, discordId: string): Promise<Redemption | null>;
  /** "already": the member has an active pick (the unique index). "changed": that option isn't there any more. "hidden": the event is a
   *  draft (again). */
  addRedemption(row: { eventId: string; discordId: string; optionId: string }): Promise<"ok" | "already" | "changed" | "hidden">;
  redemption(id: string): Promise<Redemption | null>;
  /** "Use by the advance after the Super Bowl" (migration 0036). Left out, or false: the setting can't be turned on. */
  superBowlReady?(): Promise<boolean>;
  setSuperBowl?(eventId: string, on: boolean): Promise<void>;
  /** The admin unlock (unlock.ts). */
  addUnlock?(row: { redemptionId: string; optionItemId: string; by: string; at: string }): Promise<"ok" | "already">;
  usesOf(redemptionId: string): Promise<GrantUse[]>;
  /** One conditional update, active -> cancelled. False when it wasn't active. */
  cancelRedemption(id: string, by: string, at: string): Promise<boolean>;
  /** The member's store lock (store_locks), shared with item uses: "busy" while another request holds it. */
  lock(discordId: string, requestId: string): Promise<"ok" | "busy">;
  unlock(discordId: string, requestId: string): Promise<void>;
};
export class RedemptionsUnavailable extends Error {}

export type ErrCode = "bad" | "invalid" | "not_found" | "locked" | "not_open" | "already" | "changed" | "has_uses" | "busy" | "limit" | "expired" | "not_held" | "duplicate" | "unavailable";
export type Fail = { ok: false; code: ErrCode; error: string; errors?: string[] };
export function httpStatus(code: ErrCode): number {
  if (code === "bad" || code === "invalid") return 400;
  if (code === "unavailable") return 503;
  return code === "not_found" ? 404 : 409;
}
const fail = (code: ErrCode, error: string, errors?: string[]): Fail => ({ ok: false, code, error, ...(errors ? { errors } : {}) });
const invalid = (errors: string[]): Fail => fail("invalid", errors[0], errors);

export const isId = (x: unknown): x is string => typeof x === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(x);

export const WHEEL_HERE_TEXT = "That's a wheel. Change and post it on the Wheels page.";
export const WHEEL_PICK_TEXT = "Wheel rewards are given by an admin after your roll, so there's nothing to pick.";
export const LOCKED_TEXT = "Someone has already redeemed, so the options can't change. The title and dates still can.";
/** Also what a member is told about a draft: nothing may give away that it exists. */
export const NO_EVENT_TEXT = "That event doesn't exist any more. Reload the page.";
const noEvent = () => fail("not_found", NO_EVENT_TEXT);
const badRequest = () => fail("bad", "That request wasn't understood.");

// ---------- option names ----------

/** "Option A", "Option B", ...: the name an option at position n gets when it has none. */
export const optionLetter = (n: number): string => `Option ${String.fromCharCode(65 + n)}`;

/** The name for an added option: the first letter none of the others is using (an unnamed one uses its position's). */
export function nextOptionLabel(labels: readonly string[]): string {
  const used = new Set(labels.map((l, n) => (l.trim() || optionLetter(n)).toLowerCase()));
  let n = 0;
  while (used.has(optionLetter(n).toLowerCase())) n++;
  return optionLetter(n);
}

// ---------- checking what the editor sent ----------

const record = (x: unknown): Record<string, unknown> => (x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : {});

/** An ISO time that says its time zone (one without would be read in the server's), or null. */
function isoTime(x: unknown): string | null {
  if (typeof x !== "string" || !/^\d{4}-\d\d-\d\dT.*(Z|[+-]\d\d:?\d\d)$/i.test(x)) return null;
  const t = Date.parse(x);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

type Checked<T> = { ok: true; value: T } | { ok: false; errors: string[] };

/** The title and the three times. */
export function cleanHeader(raw: unknown): Checked<Pick<EventFields, "title" | "opensAt" | "closesAt" | "useBy">> {
  const r = record(raw), errors: string[] = [];
  const title = typeof r.title === "string" ? r.title.trim() : "";
  if (!title) errors.push("Give the event a title.");
  else if (title.length > TITLE_MAX) errors.push(`The title is too long (${TITLE_MAX} characters at most).`);
  const opensAt = isoTime(r.opensAt), closesAt = isoTime(r.closesAt);
  if (!opensAt) errors.push("Set when picking opens.");
  if (!closesAt) errors.push("Set when picking closes.");
  if (opensAt && closesAt && Date.parse(closesAt) <= Date.parse(opensAt)) errors.push("Picking has to close after it opens.");
  let useBy: string | null = null;
  if (r.useBy != null && r.useBy !== "") {
    useBy = isoTime(r.useBy);
    if (!useBy) errors.push("The use-by date wasn't understood.");
    else if (closesAt && Date.parse(useBy) < Date.parse(closesAt)) errors.push("The use-by date can't be before picking closes.");
  }
  return errors.length || !opensAt || !closesAt ? { ok: false, errors } : { ok: true, value: { title, opensAt, closesAt, useBy } };
}

/** The options and their items: what the redemption inventory offers, a custom item, or one the event already had (`had`: kept, though
 *  the inventory may have dropped it since). Names come from the inventory, never from the request (a custom item is named by its text). */
export function cleanOptions(raw: unknown, catalog: Catalog = DEFAULT_REDEMPTION_CATALOG, had: readonly RedemptionOption[] = []): Checked<CleanOption[]> {
  const offered = new Set(grantChoices(catalog).map((c) => c.key));
  const saved = new Map(had.flatMap((o) => o.items.map((i) => [i.grantKey, i.label] as const)));
  if (!Array.isArray(raw) || raw.length === 0) return { ok: false, errors: ["Add at least one option."] };
  if (raw.length > OPTIONS_MAX) return { ok: false, errors: [`An event has ${OPTIONS_MAX} options at most.`] };
  const errors: string[] = [], out: CleanOption[] = [], labels = new Set<string>();
  raw.forEach((o, n) => {
    const r = record(o), fallback = optionLetter(n);
    const label = (typeof r.label === "string" ? r.label.trim() : "") || fallback;
    if (label.length > LABEL_MAX) errors.push(`${fallback}'s name is too long (${LABEL_MAX} characters at most).`);
    if (labels.has(label.toLowerCase())) errors.push(`Two options are called "${label}".`);
    labels.add(label.toLowerCase());
    const list = Array.isArray(r.items) ? r.items : [];
    if (!list.length) errors.push(`${label} has no items.`);
    if (list.length > ITEMS_MAX) errors.push(`${label} has too many items (${ITEMS_MAX} at most).`);
    const items: CleanItem[] = [], seen = new Set<string>();
    for (const x of list.slice(0, ITEMS_MAX)) {
      const i = record(x);
      const key = typeof i.grantKey === "string" ? i.grantKey : "";
      if (!offered.has(key) && !saved.has(key)) { errors.push(`${label}: pick an item on every row.`); continue; }
      const text = key === CUSTOM_KEY && typeof i.text === "string" ? i.text.trim() : "";
      if (key === CUSTOM_KEY && !text) { errors.push(`${label}: write what the custom item is.`); continue; }
      if (text.length > CUSTOM_TEXT_MAX) { errors.push(`${label}: the custom text is too long (${CUSTOM_TEXT_MAX} characters at most).`); continue; }
      // one the inventory no longer has keeps the name the event gave it
      const name = key !== CUSTOM_KEY && !catalog.items.some((c) => c.key === key) ? saved.get(key)! : grantLabel(key, catalog, text);
      const same = `${key}\n${text.toLowerCase()}`;
      if (seen.has(same)) errors.push(`${label} lists ${name} twice: put it on one row.`);
      seen.add(same);
      const qty = Number(i.qty);
      if (!Number.isInteger(qty) || qty < 1 || qty > QTY_MAX) { errors.push(`${label}: ${name} needs a quantity from 1 to ${QTY_MAX}.`); continue; }
      items.push({ grantKey: key, label: name, qty, special: specialOf(key, text) });
    }
    out.push({ label, items });
  });
  return errors.length ? { ok: false, errors } : { ok: true, value: out };
}

/** Do the options offer the same things (names, items, quantities, custom texts, in the same order)? */
export function sameOptions(saved: RedemptionOption[], next: CleanOption[]): boolean {
  const shape = (os: { label: string; items: { grantKey: string; qty: number; special: SpecialDef | null }[] }[]) =>
    JSON.stringify(os.map((o) => [o.label, o.items.map((i) => [i.grantKey, i.qty, i.special?.kind === "custom" ? i.special.text : ""])]));
  return shape(saved) === shape(next);
}

// ---------- events (admins; the caller has checked that) ----------

export type EventDone = { ok: true; id: string };

/** A new event is a draft: members don't see it until publishEvent. */
export async function createEvent(db: RedemptionDb, raw: unknown, by: string, catalog: Catalog = DEFAULT_REDEMPTION_CATALOG): Promise<EventDone | Fail> {
  const r = record(raw), superBowl = r.useBySuperBowl === true, head = cleanHeader(superBowl ? { ...r, useBy: null } : r), options = cleanOptions(r.options, catalog);
  if (!head.ok || !options.ok) return invalid([...(head.ok ? [] : head.errors), ...(options.ok ? [] : options.errors)]);
  if (superBowl && !(await db.superBowlReady?.())) return superBowlOff();
  const saved = await db.saveEvent(null, head.value, options.value, by);
  if (saved.status !== "ok") return fail("bad", "The event couldn't be saved.");
  if (superBowl) {
    // a new event is a draft, so one saved without the setting is seen by no one: the admin opens it and ticks the box again
    try { await db.setSuperBowl!(saved.id, true); } catch (e) {
      console.error(`redemptions: event ${saved.id} was saved, but its Super Bowl setting wasn't: ${(e as Error).message}`);
      return fail("unavailable", "The event was saved as a draft, but the Super Bowl setting couldn't be. Open it, tick the box again and save.");
    }
  }
  return { ok: true, id: saved.id };
}

const superBowlOff = () => fail("unavailable", "The Super Bowl setting isn't switched on yet (a database update hasn't been applied). Nothing was saved.");

/** The title and dates can always change. `options` may be left out (kept as they are); once anyone has picked they can't change at all. */
export async function updateEvent(db: RedemptionDb, eventId: unknown, raw: unknown, by: string, catalog: Catalog = DEFAULT_REDEMPTION_CATALOG): Promise<EventDone | Fail> {
  if (!isId(eventId)) return badRequest();
  const current = await db.event(eventId);
  if (!current) return noEvent();
  if (current.kind === "wheel") return fail("bad", WHEEL_HERE_TEXT);
  const r = record(raw);
  // left out: the setting stays as it is
  const was = Boolean(current.useBySuperBowl), superBowl = r.useBySuperBowl === undefined ? was : r.useBySuperBowl === true;
  // while it is on, the date is the cron's: kept once stamped, none until then
  const head = cleanHeader(superBowl ? { ...r, useBy: null } : r);
  // kept as it is until the setting is saved too: turning it on clears the date in the same write (setSuperBowl), so a failed second write
  // never leaves the event with neither a date nor the setting
  if (head.ok && superBowl) head.value.useBy = current.useBy;
  const options = r.options === undefined ? null : cleanOptions(r.options, catalog, current.options);
  if (!head.ok || (options && !options.ok)) return invalid([...(head.ok ? [] : head.errors), ...(options && !options.ok ? options.errors : [])]);
  // unchanged options aren't rewritten: their ids stay, so a member who is about to confirm isn't turned away
  const changed = options?.ok && !sameOptions(current.options, options.value) ? options.value : null;
  if (changed && (await db.hasRedemption(eventId))) return fail("locked", LOCKED_TEXT);
  if (superBowl !== was && !(await db.superBowlReady?.())) return superBowlOff();
  const saved = await db.saveEvent(eventId, head.value, changed, by);
  if (saved.status === "locked") return fail("locked", LOCKED_TEXT);
  if (saved.status === "not_found") return noEvent();
  if (superBowl !== was) {
    try { await db.setSuperBowl!(saved.id, superBowl); } catch (e) {
      console.error(`redemptions: event ${saved.id} was saved, but its Super Bowl setting wasn't changed: ${(e as Error).message}`);
      return fail("unavailable", `The event was saved, but the Super Bowl setting couldn't be ${superBowl ? "turned on" : "turned off"}. Save it again.`);
    }
  }
  return { ok: true, id: saved.id };
}

export type PublishDone = { ok: true; id: string; title: string };

/** Makes a draft live: members see it from now (and can pick once it opens). The admin page's "Post" and, later, the bot's
 *  /redemptionupdate both come here. */
export async function publishEvent(db: RedemptionDb, now: Date, input: { eventId: unknown; by: string }): Promise<PublishDone | Fail> {
  if (!isId(input.eventId)) return badRequest();
  const event = await db.event(input.eventId);
  if (!event) return noEvent();
  // a wheel is posted with the season its use-by week is in (wheelActions.ts postWheel)
  if (event.kind === "wheel") return fail("bad", WHEEL_HERE_TEXT);
  const already = () => fail("already", `${event.title} is already live.`);
  if (isPublished(event)) return already();
  return (await db.publishEvent(event.id, input.by, now.toISOString())) ? { ok: true, id: event.id, title: event.title } : already();
}

/** The admin page's "Post" and /redemptionupdate: publishes the draft, then posts it in Discord (`post`: the site runs it after its
 *  answer, the command waits for it). A failed post never changes the answer; /redemptionupdate posts it again. */
export async function publishAndPost(db: RedemptionDb, now: Date, input: { eventId: unknown; by: string }, post: (eventId: string) => void | Promise<void>): Promise<PublishDone | Fail> {
  const done = await publishEvent(db, now, input);
  if (done.ok) {
    try { await post(done.id); } catch (e) { console.error(`redemptions: event ${done.id} was published but couldn't be posted`, e); }
  }
  return done;
}

/** Hides a live event again, only while nobody has picked from it. A wheel whose week has passed stays as it is (Nick, 2026-12-29), so it
 *  needs `season` (where the league stands in the synced data) unless it is stamped. */
export async function unpublishEvent(db: RedemptionDb, input: { eventId: unknown }, season?: () => Promise<SeasonNow | null>): Promise<PublishDone | Fail> {
  if (!isId(input.eventId)) return badRequest();
  const event = await db.event(input.eventId);
  if (!event) return noEvent();
  if (!isPublished(event)) return fail("already", `${event.title} is already a draft.`);
  if (event.kind === "wheel") {
    const held = weekHeld(event, event.useBy == null && season ? await season() : null);
    if (held === "passed") return fail("locked", `${event.title}'s use-by (the advance out of Week ${event.useByWeek}) has passed, so it can't go back to a draft. A passed wheel stays closed: make a new one.`);
    if (held === "unknown") return fail("unavailable", `Couldn't read the league data, which says whether Week ${event.useByWeek} has passed. Nothing was changed. Try again in a minute.`);
  }
  const done = await db.unpublishEvent(event.id);
  if (done === "not_found") return noEvent();
  if (done === "redeemed") return fail("locked", event.kind === "wheel" ? "Someone has been given a reward from this wheel, so it can't go back to a draft." : "Someone has already redeemed, so this event can't go back to a draft.");
  return { ok: true, id: event.id, title: event.title };
}

/** Deletes a draft for good. Refused once it has been posted or anyone has picked from it. */
export async function deleteEvent(db: RedemptionDb, input: { eventId: unknown }): Promise<PublishDone | Fail> {
  if (!isId(input.eventId)) return badRequest();
  const event = await db.event(input.eventId);
  if (!event) return noEvent();
  const refused = () => fail("locked", `${event.title} has been posted or redeemed, so it can't be deleted.`);
  if (isPublished(event) || (await db.hasRedemption(event.id))) return refused();
  return (await db.deleteDraft(event.id)) ? { ok: true, id: event.id, title: event.title } : refused();
}

// ---------- picking (members) ----------

export type RedeemDone = { ok: true; title: string; option: string };

/** A member picks one option of an open event. Final: only an admin can cancel it. `discordId` comes from the session, never the request. */
export async function redeem(db: RedemptionDb, now: Date, input: { discordId: string; eventId: unknown; optionId: unknown }): Promise<RedeemDone | Fail> {
  const { discordId, eventId, optionId } = input;
  if (!isId(eventId) || !isId(optionId)) return badRequest();
  const event = await db.event(eventId);
  // a draft answers exactly like an event that isn't there, before anything else is looked at
  if (!event || !isPublished(event)) return noEvent();
  if (event.kind === "wheel") return fail("not_open", WHEEL_PICK_TEXT);
  const mine = await db.activeRedemption(eventId, discordId);
  const already = (label?: string) => fail("already", label ? `You already picked ${label} for ${event.title}.` : `You already picked for ${event.title}.`);
  if (mine) return already(event.options.find((o) => o.id === mine.optionId)?.label);
  const phase = eventPhase(event, now);
  if (phase !== "open") return fail("not_open", phase === "upcoming" ? "Picking hasn't opened yet." : "Picking has closed.");
  // the use-by can be stamped while picking is still open (the advance after the Super Bowl): what is picked then could never be used
  if (isExpired(event.useBy, now)) return fail("not_open", "This event's use-by has passed, so picking has closed.");
  const option = event.options.find((o) => o.id === optionId);
  const gone = () => fail("changed", "The options changed. Reload the page and pick again.");
  if (!option) return gone();
  const added = await db.addRedemption({ eventId, discordId, optionId });
  if (added === "already") return already();
  if (added === "changed") return gone();
  if (added === "hidden") return noEvent();
  return { ok: true, title: event.title, option: option.label };
}

// ---------- cancelling a pick (admins) ----------

export type CancelDone = { ok: true };

/** Frees the member to pick again (while the event is open). Refused while anything from the pick is used or waiting for an admin. */
export async function cancelRedemption(db: RedemptionDb, now: Date, input: { redemptionId: unknown; by: string; requestId: string }): Promise<CancelDone | Fail> {
  if (!isId(input.redemptionId)) return badRequest();
  const found = await db.redemption(input.redemptionId);
  if (!found) return fail("not_found", "That pick doesn't exist. Reload the page.");
  const done = () => fail("already", "That pick was already cancelled.");
  if (found.status !== "active") return done();
  // the member's lock, which using an item also takes: nothing can be spent between the check and the cancel
  if ((await db.lock(found.discordUserId, input.requestId)) !== "ok") return fail("busy", "That member has a request going through. Try again in a minute.");
  try {
    if ((await db.usesOf(found.id)).some((u) => countsAsGrantUse(u.status))) return fail("has_uses", "Items from this pick have been used or are waiting for an admin. Cancel those uses first.");
    return (await db.cancelRedemption(found.id, input.by, now.toISOString())) ? { ok: true } : done();
  } finally {
    await db.unlock(found.discordUserId, input.requestId);
  }
}
