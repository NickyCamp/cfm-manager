// League Tickets through UnbelievaBoat (Nick, 2026-11-13). UnbelievaBoat is the bank.
// Since 2026-11-14 the site only READS balances: bets record a stake, results go in
// market_ledger (supabase/migrations/0006), and admins add/remove Tickets by hand from
// the weekly "Previous Week Payouts" report the bot posts (src/lib/discord/payouts.ts).
//
// Settings:
//   UNBELIEVABOAT_TOKEN  (Vercel) API token from unbelievaboat.com/applications; it works in every
//                        server where a server admin opened UB_AUTHORIZE_URL and picked that server
//   leagues.settings.tickets = { enabled, field }  per league, set by its commissioner on
//                        /l/<slug>/markets/setup ("cash" or "bank": which balance holds Tickets)
//   TICKETS_LEAGUES / TICKETS_BALANCE  (Vercel, older) used only for leagues with no setting of their own
// The league's Discord server is the one linked with the bot's /link.
import { createHmac, timingSafeEqual } from "node:crypto";
import { supabaseAdmin } from "@/lib/supabase/server";
import { discordOf, leagueBySlug } from "@/lib/discord/links";

export const TICKETS_PER_CONTRACT = 100;
const UB = "https://unbelievaboat.com/api/v1";
const UB_TIMEOUT_MS = 10_000;

export type TicketsConfig = { guildId: string; field: "cash" | "bank" };

/** UnbelievaBoat's page for letting CFM Manager read balances in a server (needs Discord Administrator there). */
export const UB_AUTHORIZE_URL = `https://unbelievaboat.com/applications/authorize?app_id=${process.env.UNBELIEVABOAT_APP_ID || "1570965539797468846"}`;
/** mode "prize" = Option B (play balance, weekly Ticket prizes; see marketMode.ts): no UnbelievaBoat betting. */
export type TicketsSetting = { enabled?: boolean; field?: "cash" | "bank"; mode?: "tickets" | "prize" | "play" };

/** Tickets settings for a league, or null if it bets play money. A commissioner turns Tickets on for
 *  their league on the Markets setup page (leagues.settings.tickets); TICKETS_LEAGUES is the older
 *  env switch and still works when the league has no setting of its own.
 *  `strict`: throw when the league can't be read, for a caller that would move money on the answer (a failed read
 *  otherwise looks like play money). `league` is for tests. */
export async function ticketsConfig(slug: string, opts: { strict?: boolean; league?: typeof leagueBySlug } = {}): Promise<TicketsConfig | null> {
  if (!process.env.UNBELIEVABOAT_TOKEN) return null;
  const lg = await (opts.league ?? leagueBySlug)(slug);
  if (!lg) {
    if (opts.strict) throw new Error("couldn't read the league");
    return null;
  }
  const own = (lg.settings?.tickets || null) as TicketsSetting | null;
  if (own?.mode === "prize") return null; // Option B: bets use the site's play balance
  const envOn = (process.env.TICKETS_LEAGUES || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean).includes(slug.toLowerCase());
  if (!(own?.enabled ?? envOn)) return null;
  const guildId = discordOf(lg)?.guildId;
  if (!guildId) return null;
  const field = own?.field ?? (process.env.TICKETS_BALANCE === "bank" ? "bank" : "cash");
  return { guildId, field };
}

/** The UnbelievaBoat wallet for the league's store, whatever its Markets use: the store always spends real Tickets, even when
 *  bets use the site's play balance (mode "prize"; NCL, 2026-12-16). Null without a token or a linked Discord server. */
export async function storeWalletConfig(slug: string, league: typeof leagueBySlug = leagueBySlug): Promise<TicketsConfig | null> {
  if (!process.env.UNBELIEVABOAT_TOKEN) return null;
  const lg = await league(slug);
  if (!lg) return null;
  const guildId = discordOf(lg)?.guildId;
  if (!guildId) return null;
  const own = (lg.settings?.tickets || null) as TicketsSetting | null;
  const field = own?.field ?? (process.env.TICKETS_BALANCE === "bank" ? "bank" : "cash");
  return { guildId, field };
}

/** Whether a league uses Tickets at all, which #activity-payouts needs (Nick, 2026-12-22): it has a Tickets setting of its own,
 *  whatever the mode (Option B's prizes included), or is in TICKETS_LEAGUES, and its wallet works (storeWalletConfig: a linked
 *  Discord server alone isn't enough). `read` is for tests. */
export async function usesTickets(slug: string, read: {
  wallet(slug: string): Promise<unknown>;
  league(slug: string): Promise<{ settings: Record<string, unknown> } | null>;
} = { wallet: storeWalletConfig, league: leagueBySlug }): Promise<boolean> {
  if (!(await read.wallet(slug))) return false;
  // Set up in either mode counts; Tickets switched off on Markets setup ({ enabled: false, mode: "play" }) doesn't.
  const t = (await read.league(slug))?.settings.tickets as { enabled?: boolean; mode?: string } | undefined;
  if (t) return !(t.enabled === false && t.mode !== "prize");
  return (process.env.TICKETS_LEAGUES || "").split(",").map((s) => s.trim().toLowerCase()).includes(slug.toLowerCase());
}

/** Which book a league's trades go in: play money keeps the season number, Tickets use season*10+1. */
export const bookKey = (season: number, tickets: boolean) => (tickets ? season * 10 + 1 : season);

async function ub(path: string, init?: RequestInit) {
  const res = await fetch(`${UB}${path}`, {
    ...init,
    headers: { Authorization: process.env.UNBELIEVABOAT_TOKEN || "", "content-type": "application/json", ...(init?.headers || {}) },
    cache: "no-store",
    // never hang until the function is killed: that would leave a Ticket move stuck on "sending"
    signal: AbortSignal.timeout(UB_TIMEOUT_MS),
  });
  const text = await res.text();
  let j: Record<string, unknown> = {};
  try { j = JSON.parse(text); } catch { /* not JSON */ }
  if (!res.ok) throw new Error(`UnbelievaBoat ${res.status}: ${String(j.message || text).slice(0, 160)}`);
  return j;
}
/** A member's Tickets in the configured balance. */
export async function ticketBalance(cfg: TicketsConfig, discordId: string): Promise<number> {
  const j = await ub(`/guilds/${cfg.guildId}/users/${discordId}`);
  return Number(j[cfg.field] ?? 0);
}
/** moveTickets errors that mean nothing moved: UnbelievaBoat's 4xx, or the move was never logged. A 408 isn't one. */
export const REFUSED = /^UnbelievaBoat (?!408)4\d\d|^Couldn't log/;
/** Adds (or with a negative amount, takes) Tickets in UnbelievaBoat, logged in market_ticket_moves first.
 *  Used for bet stakes (taken when a bet is placed), cancels / cash-outs (given back straight away),
 *  and since 2026-12-11 the admin-only Pay button on #previous-week-payouts cards (kind "payout").
 *  A clear refusal marks the move failed; anything ambiguous (timeout, 5xx) is marked failed with
 *  "check UnbelievaBoat", never retried blindly. Returns true only if UnbelievaBoat confirmed it.
 *  balance = the member's balance after the move, as UnbelievaBoat reported it (when it did). */
export async function moveTickets(a: { cfg: TicketsConfig; leagueId: string; book: number; userId: string; discordId: string; amount: number; kind: "bet" | "refund" | "payout"; reason: string }, db = supabaseAdmin()): Promise<{ ok: boolean; id: number | null; error?: string; balance?: number }> {
  const amount = Math.round(a.amount);
  if (!amount) return { ok: true, id: null };
  const { data: row, error: le } = await db.from("market_ticket_moves").insert({ league_id: a.leagueId, book: a.book, user_id: a.userId, amount, kind: a.kind, reason: a.reason.slice(0, 200), status: "sending" }).select("id").single();
  if (le || !row) return { ok: false, id: null, error: `Couldn't log the Ticket move: ${le?.message ?? "no row"}` };
  const id = Number(row.id);
  try {
    const j = await ub(`/guilds/${a.cfg.guildId}/users/${a.discordId}`, { method: "PATCH", body: JSON.stringify({ [a.cfg.field]: amount, reason: `${a.reason} [move ${id}]`.slice(0, 200) }) });
    const { error: se } = await db.from("market_ticket_moves").update({ status: "done", done_at: new Date().toISOString() }).eq("id", id);
    if (se) console.error("ticket move done stamp", id, se.message); // it was sent; the row just still says sending
    const after = typeof j[a.cfg.field] === "number" ? (j[a.cfg.field] as number) : undefined;
    return { ok: true, id, balance: after };
  } catch (e) {
    const msg = (e as Error).message;
    const clear = /^UnbelievaBoat (?!408)4\d\d/.test(msg); // a 408 may have gone through
    await db.from("market_ticket_moves").update({ status: "failed", error: (clear ? msg : `${msg} (may have gone through: check UnbelievaBoat)`).slice(0, 300) }).eq("id", id);
    return { ok: false, id, error: msg };
  }
}

// ---------------------------------------------------------------- Discord account links
// /connect in Discord hands out a signed link (valid 15 minutes) that ties the
// Discord account to whoever confirms it on the site. Stored in the site user's
// app_metadata (discord_id, discord_name), which only the server can write.

function linkKey() {
  const base = process.env.EA_TOKEN_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || "";
  return createHmac("sha256", base).update("cfm-discord-link-v1").digest();
}
export function makeLinkToken(discordId: string, name: string) {
  const body = Buffer.from(JSON.stringify({ d: discordId, n: name.slice(0, 40), e: Date.now() + 15 * 60_000 })).toString("base64url");
  const sig = createHmac("sha256", linkKey()).update(body).digest("base64url");
  return `${body}.${sig}`;
}
export function readLinkToken(token: string): { discordId: string; name: string } | null {
  const [body, sig] = token.split(".");
  if (!body || !sig) return null;
  const want = createHmac("sha256", linkKey()).update(body).digest();
  const got = Buffer.from(sig, "base64url");
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (typeof p.d !== "string" || !/^\d{15,22}$/.test(p.d) || Date.now() > Number(p.e)) return null;
    return { discordId: p.d, name: String(p.n || "") };
  } catch { return null; }
}
/** A site user's linked Discord account. Kept in app_metadata, which only the server can write
 *  (user_metadata can be changed by the user themselves with the public key). */
export async function discordOfUser(userId: string): Promise<{ id: string; name: string } | null> {
  const { data } = await supabaseAdmin().auth.admin.getUserById(userId);
  const m = data.user?.app_metadata as Record<string, unknown> | undefined;
  return m?.discord_id ? { id: String(m.discord_id), name: String(m.discord_name || "") } : null;
}
/** discordOfUser for a payment: throws when the lookup fails, so a failure never reads as "not linked". */
export async function discordLinkOf(userId: string, db = supabaseAdmin()): Promise<{ id: string; name: string } | null> {
  const { data, error } = await db.auth.admin.getUserById(userId);
  if (error) throw new Error(error.message);
  const m = data.user?.app_metadata as Record<string, unknown> | undefined;
  return m?.discord_id ? { id: String(m.discord_id), name: String(m.discord_name || "") } : null;
}
/** Every site user, a page at a time. Throws when a page can't be read: a short list would read as "not linked". */
export async function allUsers(db = supabaseAdmin()) {
  const out: { id: string; email?: string; app_metadata: Record<string, unknown> }[] = [];
  const seen = new Set<string>();
  for (let page = 1; ; page++) {
    const { data, error } = await db.auth.admin.listUsers({ page, perPage: 200 });
    if (error) throw new Error(`Couldn't list the site's accounts: ${error.message}`);
    const fresh = data.users.filter((u) => !seen.has(u.id));
    for (const u of fresh) { seen.add(u.id); out.push({ id: u.id, email: u.email, app_metadata: (u.app_metadata || {}) as Record<string, unknown> }); }
    if (data.users.length < 200 || !fresh.length) return out;
  }
}
/** What a command says when it can't check which account a Discord user linked (not the same as "not linked"). */
export const LINK_UNREAD = "Couldn't check your account just now. Try again in a minute.";
/** Links a Discord account to one site user; any other site user linked to it is unlinked first. Throws, linking
 *  nothing, when that can't be done: one Discord account is never left on two site accounts. */
export async function linkDiscord(userId: string, discordId: string, name: string) {
  byDiscord.clear();
  const admin = supabaseAdmin();
  try {
    for (const u of await allUsers()) {
      if (u.id !== userId && String(u.app_metadata.discord_id || "") === discordId) {
        const { discord_id: _a, discord_name: _b, ...rest } = u.app_metadata; void _a; void _b;
        const { error } = await admin.auth.admin.updateUserById(u.id, { app_metadata: { ...rest, discord_id: null, discord_name: null } });
        if (error) throw new Error(`Couldn't unlink the old account: ${error.message}`);
      }
    }
    const { data, error: readError } = await admin.auth.admin.getUserById(userId);
    if (readError) throw new Error(readError.message);
    const meta = { ...(data.user?.app_metadata || {}), discord_id: discordId, discord_name: name };
    const { error } = await admin.auth.admin.updateUserById(userId, { app_metadata: meta });
    if (error) throw new Error(error.message);
  } finally {
    byDiscord.clear(); // a lookup that ran alongside may have cached the old link
  }
}

const byDiscord = new Map<string, { at: number; userId: string | null }>();
/** The site user linked to a Discord account (via /connect), cached 5 minutes. null: not linked. Throws when the
 *  accounts can't be read. */
export async function userForDiscord(discordId: string): Promise<string | null> {
  const hit = byDiscord.get(discordId);
  // "not linked" is only trusted for 30 seconds: someone who just ran /connect may be answered by another
  // server instance than the one that saved the link, and shouldn't be told to /connect again for 5 minutes
  if (hit && Date.now() - hit.at < (hit.userId ? 5 * 60_000 : 30_000)) return hit.userId;
  let found: string | null = null;
  for (const u of await allUsers()) {
    const id = u.app_metadata.discord_id;
    if (id) byDiscord.set(String(id), { at: Date.now(), userId: u.id });
    if (id && String(id) === discordId) found = u.id;
  }
  byDiscord.set(discordId, { at: Date.now(), userId: found });
  return found;
}
