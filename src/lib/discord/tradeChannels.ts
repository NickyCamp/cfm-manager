// Trades in Discord (Nick, 2026-11-17). A "Trades" category with three channels:
//  - #trade-proposals (only the bot posts): two managers agree, one enters the trade in the site's
//    Trade Tool and hits Submit; the bot posts it with the trade picture (tradeImage.tsx) and
//    Approve / Reject buttons. Only league admins (the server's "admin" role, isLeagueAdmin) can vote.
//    3 approvals passes it; 3 rejections turns it down. Votes can be changed until then.
//  - #trade-approvals (anyone can talk): the bot reposts each approved trade there.
//  - #trade-transactions (only the bot posts): when a trade shows up in a sync, the worker posts the
//    Madden transaction (tradeTransactions.ts), linked to the approved proposal it matches.
//  - #trade-block (anyone can talk, added 2026-11-18): players going on/off the trade block (tradeBlock.ts).
//
// Admin copy (Nick, 2026-11-18): /tradechannels admin_channel:#trade-chat makes every proposal also post in
// that admins-only channel with the same Approve / Reject buttons. Both posts share one vote count; a tap
// on either one edits both.
//
// Made by /tradechannels (admins), or on the first submit if missing.
// State: leagues.settings.tradeChannels (TradeChannels below).
import { updateLeagueSettings } from "@/lib/leagueSettings";
import { getLeagueData, getLeagueHistory } from "@/lib/league/load";
import { buildTradeData, parseTrade } from "@/lib/league/tradeData";
import { loadPickLedger, ownedPicks } from "@/lib/league/pickLedgerLoad";
import { planApprovalPicks, type PickMove, type ProposalPicks } from "@/lib/league/picks";
import type { TradePicks } from "@/lib/league/history";
import { overCap, parsePickParam, pickSpotText, ROUND, scoreTrade, type Pick } from "@/lib/league/tradeMath";
import { money } from "@/lib/league/format";
import { discordOf, leagueBySlug, leagueForGuild, type LinkedLeague } from "./links";
import { hexColor, type Embed } from "./api";
import { channelGone, dc } from "./rest";
import { adminRoleIds } from "./admin";
import { renderTrade } from "./tradeImage";
import { teamRoles } from "./gameChannels";
import { isLeagueAdmin, notAdmin } from "./admin";
import type { ComponentInteraction } from "./marketButtons";

const API = "https://discord.com/api/v10";
const APP_URL = (process.env.APP_URL || "https://cfm-manager-delta.vercel.app").replace(/\/$/, "");
/** Admin votes that decide a trade (Nick: "once 3/5 admins approve a trade it passes"). */
export const VOTES_NEEDED = 3;
const KEEP_PROPOSALS = 60;

export type TradeProposal = {
  id: string; at: string; query: Record<string, string>;
  a: string; b: string;                       // team abbreviations
  pa: number[]; pb: number[];                 // players each side sends
  by: string;                                 // submitter: Discord id, or a name
  picks?: { a: string[]; b: string[] };       // picks each side sends, with their spot ("2028 1st round pick (#23, 23rd overall …)")
  messageId: string | null;
  adminMessageId?: string;                    // the copy in the admins-only channel (adminChannelId)
  yes: string[]; no: string[];                // Discord ids of the admins who voted
  status: "open" | "approved" | "rejected";
  decidedAt?: string;
  approvalUrl?: string;                       // link to the #trade-approvals post
};
export type TradeChannels = {
  categoryId: string;
  channelId: string;                          // #trade-proposals
  approvalsId?: string;                       // #trade-approvals
  transactionsId?: string;                    // #trade-transactions
  blockId?: string;                           // #trade-block
  adminChannelId?: string;                    // admins-only channel that gets a copy of each proposal (picked by the league)
  recent?: Record<string, string>;
  proposals?: Record<string, TradeProposal>;
};

const stateOf = (lg: LinkedLeague) => (lg.settings?.tradeChannels as TradeChannels | undefined) || null;
/** `recent` with this trade stamped last, keeping the newest 30. */
const withRecent = (recent: Record<string, string> | undefined, key: string, at: string) =>
  Object.fromEntries([...Object.entries(recent || {}).filter(([k]) => k !== key), [key, at]].slice(-30));

// Permission bits
const bit = (n: number) => BigInt(2) ** BigInt(n);
const VIEW = bit(10), SEND = bit(11), EMBED = bit(14), ATTACH = bit(15), HISTORY = bit(16);
const PUB_THREADS = bit(35), PRIV_THREADS = bit(36), THREAD_SEND = bit(38);

let botId: string | null = null;
/** The bot's own user id (cached once read), or null when Discord won't say. */
export async function botUserId() {
  if (botId) return botId;
  const r = await dc("GET", "/users/@me");
  botId = r.ok ? String(r.data.id) : null;
  return botId;
}
/** The bot's server-wide permissions (roles + @everyone), or null if Discord won't say. */
async function botGuildPerms(guildId: string): Promise<bigint | null> {
  const me = await botUserId();
  if (!me) return null;
  const [member, roles] = await Promise.all([dc("GET", `/guilds/${guildId}/members/${me}`), dc("GET", `/guilds/${guildId}/roles`)]);
  if (!member.ok || !roles.ok || !Array.isArray(roles.data)) return null;
  const mine = new Set([guildId, ...((member.data.roles as string[]) || [])]);
  let p = BigInt(0);
  for (const r of roles.data as unknown as { id: string; permissions: string }[]) if (mine.has(r.id)) p |= BigInt(r.permissions);
  if (p & bit(3)) return ~BigInt(0); // Administrator
  return p;
}

/** Read-only for everyone (no messages, no threads); the bot can post.
 *  Discord refuses an overwrite that allows or denies a permission the bot doesn't have itself
 *  (403 Missing Permissions), so only the bits the bot holds are included. */
export async function botOnly(guildId: string) {
  const me = await botUserId();
  const has = (await botGuildPerms(guildId)) ?? ~BigInt(0);
  const deny = (SEND | PUB_THREADS | PRIV_THREADS | THREAD_SEND) & has;
  // The bot also needs to start and post in threads (the Markets "Bets" threads): @everyone's deny above covers those bits
  // for the bot too, and a member overwrite only gets back what it allows. Still masked by what the bot holds.
  const allow = (VIEW | SEND | EMBED | ATTACH | HISTORY | PUB_THREADS | THREAD_SEND) & has;
  return [
    { id: guildId, type: 0, deny: String(deny), allow: "0" },
    ...(me ? [{ id: me, type: 1, allow: String(allow), deny: "0" }] : []),
  ];
}
/** Like botOnly, but members with the server's "admin" role can post too (Nick, 2026-11-19, the Activity channels).
 *  Returns how many admin roles were found (0 = the server has no role named "admin", so only the bot can post). */
export async function botAndAdmins(guildId: string): Promise<{ lock: Awaited<ReturnType<typeof botOnly>>; adminRoles: number }> {
  const lock = await botOnly(guildId);
  const has = (await botGuildPerms(guildId)) ?? ~BigInt(0);
  const allow = (VIEW | SEND | EMBED | ATTACH | HISTORY | PUB_THREADS | THREAD_SEND) & has;
  const roles = (await adminRoleIds(guildId).catch(() => null)) || [];
  return { lock: [...lock, ...roles.map((id) => ({ id, type: 0, allow: String(allow), deny: "0" }))], adminRoles: roles.length };
}
/** The smallest lock: @everyone can't send, the bot can view and send. A fallback when the full one is refused. */
export async function minimalLock(guildId: string) {
  const me = await botUserId();
  return [
    { id: guildId, type: 0, deny: String(SEND), allow: "0" },
    ...(me ? [{ id: me, type: 1, allow: String(VIEW | SEND), deny: "0" }] : []),
  ];
}
/** Makes a text channel, locked if asked. Falls back to a smaller lock, then to unlocked, when Discord refuses. */
export async function makeChannel(guildId: string, body: Record<string, unknown>, lock: unknown[] | null) {
  let r = await dc("POST", `/guilds/${guildId}/channels`, { ...body, ...(lock ? { permission_overwrites: lock } : {}) });
  if (r.ok || !lock || r.status !== 403) return { ...r, unlocked: false };
  r = await dc("POST", `/guilds/${guildId}/channels`, { ...body, permission_overwrites: await minimalLock(guildId) });
  if (r.ok) return { ...r, unlocked: false };
  r = await dc("POST", `/guilds/${guildId}/channels`, body);
  return { ...r, unlocked: r.ok };
}
const why = (r: { data: Record<string, unknown> }) => (r.data?.message ? ` (Discord: ${String(r.data.message)})` : "");

/** Makes (or finds again) the Trades category and its three channels. Returns the state or an error. */
async function ensureTradeChannels(lg: LinkedLeague): Promise<(TradeChannels & { unlocked?: string[] }) | string> {
  const guildId = discordOf(lg)?.guildId;
  if (!guildId) return "This league isn't linked to a Discord server yet (an admin runs /link there).";
  const old = stateOf(lg);
  let moved = false;
  if (old?.approvalsId && old.transactionsId && old.blockId) {
    // Saved channels from another server (the league was /linked somewhere new) don't count.
    const c = await dc("GET", `/channels/${old.categoryId}`);
    const here = c.ok && String(c.data.guild_id) === guildId;
    const gone = !here ? [true] : await Promise.all([old.categoryId, old.channelId, old.approvalsId, old.transactionsId, old.blockId].map((id) => channelGone(id)));
    if (!gone.some(Boolean)) return old;
    if (!here) { moved = true; old.recent = undefined; old.proposals = undefined; }
  }
  const list = await dc("GET", `/guilds/${guildId}/channels`);
  const chans = (Array.isArray(list.data) ? list.data : []) as unknown as { id: string; name: string; type: number; parent_id?: string }[];
  let cat = chans.find((c) => c.type === 4 && c.name.toLowerCase() === "trades")?.id;
  if (!cat) {
    const r = await dc("POST", `/guilds/${guildId}/channels`, { name: "Trades", type: 4 });
    if (!r.ok) return r.status === 403 ? "The bot needs the Manage Channels permission in the server to make the Trades category." : `Discord said ${r.status}: ${String(r.data.message || "")}`;
    cat = String(r.data.id);
  }
  const locked = await botOnly(guildId);
  const want: { key: "channelId" | "approvalsId" | "transactionsId" | "blockId"; name: string; topic: string; lock: boolean }[] = [
    { key: "channelId", name: "trade-proposals", lock: true, topic: "Agreed trades from the CFM Manager Trade Tool. Admins vote with the buttons; 3 approvals passes a trade." },
    { key: "approvalsId", name: "trade-approvals", lock: false, topic: "Trades the admins approved. Talk about them here." },
    { key: "transactionsId", name: "trade-transactions", lock: true, topic: "Trades as they happened in Madden, posted after each sync." },
    { key: "blockId", name: "trade-block", lock: false, topic: "Players on the trade block (Madden's block + ones managers add). Anyone can talk. /tradeblock to search by team or position." },
  ];
  const state: TradeChannels = { categoryId: cat, channelId: "", recent: old?.recent, proposals: old?.proposals, adminChannelId: moved ? undefined : old?.adminChannelId };
  const unlocked: string[] = [];
  for (const w of want) {
    const found = chans.find((c) => c.type === 0 && c.parent_id === cat && c.name === w.name)?.id;
    if (found) {
      if (w.lock) {
        // An older #trade-proposals was open to everyone: lock it (needs Manage Roles).
        const r = await dc("PATCH", `/channels/${found}`, { permission_overwrites: locked, topic: w.topic });
        if (!r.ok && r.status === 403) return `I couldn't make #${w.name} bot-only${why(r)}. Give the bot the Manage Roles permission, or turn off Send Messages for @everyone in that channel yourself, then run /tradechannels again.`;
      }
      state[w.key] = found;
      continue;
    }
    const r = await makeChannel(guildId, { name: w.name, type: 0, parent_id: cat, topic: w.topic }, w.lock ? locked : null);
    if (!r.ok) return r.status === 403 ? `The bot couldn't make #${w.name}: it needs Manage Channels, and View Channels in the Trades category${why(r)}.` : `Discord said ${r.status} making #${w.name}${why(r)}.`;
    if (r.unlocked) unlocked.push(w.name);
    state[w.key] = String(r.data.id);
  }
  const saved = await updateLeagueSettings(lg.id, (s) => {
    const cur = (s.tradeChannels as TradeChannels | undefined) || {};
    s.tradeChannels = moved ? state : { ...cur, ...state, recent: (cur as TradeChannels).recent, proposals: (cur as TradeChannels).proposals, adminChannelId: (cur as TradeChannels).adminChannelId };
    return s;
  });
  if (!saved.ok) return "The channels are there, but I couldn't save them. Run /tradechannels again.";
  return unlocked.length ? { ...state, unlocked } : state;
}

/**
 * /tradechannels: make the category; action remove deletes it.
 * `admin`: a channel id to get an admin copy of each proposal, or "off" to stop the copies.
 */
export async function tradeChannelsCmd(slug: string, remove: boolean, admin?: string): Promise<string> {
  const lg = await leagueBySlug(slug);
  if (!lg) return "This league isn't linked to a Discord server (/link).";
  if (remove) {
    const st = stateOf(lg);
    if (!st) return "There's no Trades category to remove.";
    for (const id of [st.channelId, st.approvalsId, st.transactionsId, st.blockId, st.categoryId]) if (id) await dc("DELETE", `/channels/${id}`);
    const removed = await updateLeagueSettings(lg.id, (s) => { delete s.tradeChannels; return s; });
    if (!removed.ok) return "The channels are deleted, but I couldn't save that. Run it again.";
    return "Trades category removed. Run /tradechannels again any time to bring it back.";
  }
  const st = await ensureTradeChannels(lg);
  if (typeof st === "string") return st;
  let adminNote: string | null = null;
  if (admin === "off") {
    const off = await updateLeagueSettings(lg.id, (s) => { const t = s.tradeChannels as TradeChannels | undefined; if (t) delete t.adminChannelId; return s; });
    if (!off.ok) return "Couldn't save that, so admin copies are still on. Run it again.";
    st.adminChannelId = undefined;
    adminNote = "Admin copies turned off: proposals only post in #trade-proposals now.";
  } else if (admin) {
    const c = await dc("GET", `/channels/${admin}`);
    if (!c.ok) adminNote = `⚠️ I can't see that admin channel${why(c)}. Give the CFM Manager role View Channel, Send Messages, Embed Links and Attach Files there, then run /tradechannels admin_channel again.`;
    else if (String(c.data.guild_id) !== discordOf(lg)?.guildId) adminNote = "⚠️ That channel isn't in this league's server.";
    else if (admin === st.channelId) adminNote = "⚠️ Pick a different channel than #trade-proposals for the admin copy.";
    else {
      const set = await updateLeagueSettings(lg.id, (s) => { const t = s.tradeChannels as TradeChannels | undefined; if (t) t.adminChannelId = admin; return s; });
      if (!set.ok) return "Couldn't save that admin channel. Run it again.";
      st.adminChannelId = admin;
      const b = await backfillAdminCopies(slug).catch((e) => { console.error("trade admin backfill", e); return null; });
      if (b && (b.posted || b.failed)) adminNote = `Copied ${b.posted} open proposal${b.posted === 1 ? "" : "s"} still waiting on votes into <#${admin}>${b.failed ? ` (${b.failed} couldn't be copied; their #trade-proposals post may be deleted)` : ""}.`;
    }
  }
  return [
    `Trades category ready:`,
    `• <#${st.channelId}>: agreed trades from the Trade Tool (${APP_URL}/l/${slug}/trades). Only the bot posts; admins vote with the buttons, ${VOTES_NEEDED} approvals passes a trade.`,
    `• <#${st.approvalsId}>: approved trades, open for everyone to talk.`,
    `• <#${st.transactionsId}>: trades as they happened in Madden, after each sync. Only the bot posts.`,
    `• <#${st.blockId}>: players going on and off the trade block, open for everyone to talk. Look it up any time with /tradeblock.`,
    ...(st.adminChannelId ? [`• <#${st.adminChannelId}>: an admins-only copy of every proposal with the same vote buttons. A vote in either place counts once and updates both posts. (Turn off: /tradechannels action:Admin copy off)`] : []),
    ...(adminNote ? [adminNote] : []),
    ...(st.unlocked?.length ? [`⚠️ Discord wouldn't let me make ${st.unlocked.map((n) => `#${n}`).join(" and ")} bot-only, so anyone can type there for now. Give the CFM Manager role Manage Roles (or Administrator) and run /tradechannels again.`] : []),
  ].join("\n");
}

// ---------------------------------------------------------------- the proposal post

const voters = (ids: string[]) => (ids.length ? ids.map((id) => `<@${id}>`).join(" ") : "none yet");
function voteField(p: TradeProposal) {
  const head = p.status === "approved" ? "✅ **Approved**" : p.status === "rejected" ? "❌ **Rejected**" : `Needs ${VOTES_NEEDED} admin approvals`;
  return { name: "Admin votes", value: `${head}\n✅ ${p.yes.length}/${VOTES_NEEDED}: ${voters(p.yes)}\n❌ ${p.no.length}/${VOTES_NEEDED}: ${voters(p.no)}${p.approvalUrl ? `\n[Approval post](${p.approvalUrl})` : ""}` };
}
function voteButtons(slug: string, p: TradeProposal) {
  const done = p.status !== "open";
  return [{
    type: 1, components: [
      { type: 2, style: 3, label: `Approve (${p.yes.length}/${VOTES_NEEDED})`, emoji: { name: "✅" }, custom_id: `tv|${slug}|${p.id}|y`, disabled: done },
      { type: 2, style: 4, label: `Reject (${p.no.length}/${VOTES_NEEDED})`, emoji: { name: "❌" }, custom_id: `tv|${slug}|${p.id}|n`, disabled: done },
    ],
  }];
}

/**
 * Posts a trade from the Trade Tool (query: a, b, pa, pb, ka, kb as in the tool's URL) in #trade-proposals.
 * `by`: who submitted it (Discord id if linked, else their name). Throws with a user-facing reason.
 */
export async function postTradeProposal(slug: string, query: Record<string, string>, by: { discordId?: string; name: string }) {
  const lg = await leagueBySlug(slug);
  if (!lg || !discordOf(lg)?.guildId) throw new Error("This league isn't linked to a Discord server yet. An admin runs /link in the league's server first.");
  const d = await getLeagueData(slug);
  if (!d) throw new Error("No league data yet.");
  const td = buildTradeData(d, ownedPicks(await loadPickLedger(slug, d, lg.settings).catch(() => null)));
  const { a, b } = parseTrade(td, query);
  if (!a.team || !b.team || a.team === b.team) throw new Error("Pick two different teams.");
  // The pick tracker: a pick the team doesn't hold is dropped by parseTrade; say so instead of posting without it.
  // Counted the way parseTrade keeps them: once per year, round and whose pick (a repeated param isn't a second pick).
  const asked = (k: string | undefined, team: number) => new Set((k || "").split(",").map((x) => parsePickParam(x, td.teams)).filter((p): p is Pick => Boolean(p)).map((p) => `${p.y}-${p.r}-${p.o ?? team}`)).size;
  const askedA = asked(query.ka, a.team), askedB = asked(query.kb, b.team);
  if (askedA > a.picks.length || askedB > b.picks.length) {
    const who = askedA > a.picks.length ? query.a : query.b;
    throw new Error(`${who} doesn't hold one of those picks per the league's pick tracker (the site's Draft page). If the tracker is wrong, a commissioner fixes it first, under Admin, Draft.`);
  }
  if (!a.players.length && !a.picks.length && !b.players.length && !b.picks.length) throw new Error("Add what each team sends first.");
  const s = scoreTrade({ players: td.players, teams: td.teams, years: td.years, firstDraft: td.firstDraft, a, b, orderFinal: td.orderFinal });
  if (!s) throw new Error("Couldn't score that trade.");

  // The same trade twice within 10 minutes is a double tap.
  const key = [query.a, query.b, a.players.join(","), b.players.join(","), a.picks.map((k) => `${k.y}-${k.r}-${k.s ?? ""}-${k.o ?? ""}`).join(","), b.picks.map((k) => `${k.y}-${k.r}-${k.s ?? ""}-${k.o ?? ""}`).join(",")].join("|");
  const prev = stateOf(lg)?.recent?.[key];
  if (prev && Date.now() - Date.parse(prev) < 10 * 60_000) throw new Error("This exact trade was just posted.");

  const st = await ensureTradeChannels(lg);
  if (typeof st === "string") throw new Error(st);

  // Claim the trade before drawing and posting it: two taps at once both pass the check above.
  const claimed = new Date().toISOString();
  let taken = false;
  const claim = await updateLeagueSettings(lg.id, (set) => {
    const cur = (set.tradeChannels as TradeChannels | undefined) || st;
    const last = cur.recent?.[key];
    taken = Boolean(last && Date.now() - Date.parse(last) < 10 * 60_000);
    if (taken) return null;
    set.tradeChannels = { ...cur, recent: withRecent(cur.recent, key, claimed) };
    return set;
  });
  if (taken) throw new Error("This exact trade was just posted.");
  if (!claim.ok) throw new Error("Couldn't save that, so nothing was posted. Try again.");
  const release = () => updateLeagueSettings(lg.id, (set) => {
    const cur = set.tradeChannels as TradeChannels | undefined;
    if (cur?.recent?.[key] !== claimed) return null;
    delete cur.recent[key];
    return set;
  }).then((r) => { if (!r.ok) console.error("trade claim not released", slug, r.error); }, (e) => console.error("trade claim not released", slug, (e as Error).message));

  let posted = false; // false at the end: nothing went up, so the trade can be submitted again at once
  try {
    const ta = d.teams.find((t) => t.id === a.team)!, tb = d.teams.find((t) => t.id === b.team)!;
    const img = await renderTrade(d, s, td.players, lg.name || slug.toUpperCase());
    const png = Buffer.from(await img.arrayBuffer());

    const roles = await teamRoles(discordOf(lg)!.guildId, d.teams).catch(() => new Map<number, string>());
    const tag = (t: typeof ta) => (roles.get(t.id) ? `<@&${roles.get(t.id)}>` : `**${t.name}**`);
    const byId = new Map(td.players.map((p) => [p.id, p]));
    const ownerOf = new Map(td.teams.map((t) => [t.id, t]));
    const pickText = (k: Pick, from: number) => {
      const via = k.o && k.o !== from ? ownerOf.get(k.o)?.abbr : undefined;
      return `${k.y} ${ROUND[k.r]} round pick${via ? ` (via ${via})` : ""} · ${pickSpotText(k, ownerOf.get(k.o ?? from) || { slot: 16 }, td.firstDraft, td.orderFinal)}`;
    };
    const list = (ids: number[], picks: Pick[], from: number) =>
      [...ids.map((id) => { const p = byId.get(id)!; return `${p.pos} ${p.n} (${p.ovr} OVR, ${p.ur} UR, ${money(p.hits[0])})`; }), ...picks.map((k) => pickText(k, from))].join("\n") || "Nothing";
    const link = `${APP_URL}/l/${slug}/trades?${new URLSearchParams(Object.entries(query).filter(([, v]) => v)).toString()}`;
    const proposal: TradeProposal = {
      id: Date.now().toString(36), at: new Date().toISOString(), query, a: ta.abbr, b: tb.abbr, pa: a.players, pb: b.players,
      by: by.discordId || by.name, picks: { a: a.picks.map((k) => pickText(k, a.team!)), b: b.picks.map((k) => pickText(k, b.team!)) }, messageId: null, yes: [], no: [], status: "open",
    };
    const embed: Embed = {
      title: `${ta.abbr} ⇄ ${tb.abbr}: ${s.verdict} (${ta.abbr} ${s.score} · ${100 - s.score} ${tb.abbr})`,
      url: link,
      color: hexColor(s.favored?.primary || ta.primary),
      fields: [
        { name: `${ta.name} get (grade ${s.a.grade})`, value: list(b.players, b.picks, b.team).slice(0, 1024), inline: true },
        { name: `${tb.name} get (grade ${s.b.grade})`, value: list(a.players, a.picks, a.team).slice(0, 1024), inline: true },
        voteField(proposal),
      ],
      image: { url: "attachment://trade.png" },
      footer: { text: `${overCap(s.a.capNow) || overCap(s.b.capNow) ? "⚠ A team would be over the cap; Madden won't accept it yet. · " : ""}Proposal ${proposal.id}` },
    };
    const payload = {
      content: `📨 Trade proposal: ${tag(ta)} ⇄ ${tag(tb)}, submitted by ${by.discordId ? `<@${by.discordId}>` : `**${by.name}**`}. Admins, vote below.`,
      embeds: [embed],
      components: voteButtons(slug, proposal),
      allowed_mentions: { roles: [roles.get(ta.id), roles.get(tb.id)].filter((r): r is string => Boolean(r)), users: by.discordId ? [by.discordId] : [] },
      attachments: [{ id: 0, filename: "trade.png" }],
    };
    let res: Awaited<ReturnType<typeof postWithImage>>;
    try { res = await postWithImage(st.channelId, payload, png); }
    catch (e) {
      // no answer isn't "not posted": letting go of the claim then could put the same trade up twice
      console.error("trade post: no answer", slug, (e as Error).message);
      const found = await findProposalPost(st.channelId, proposal.id);
      if (found === undefined) {
        posted = true; // it may be up: keep the claim
        throw new Error("Discord didn't answer, and I couldn't check #trade-proposals. Look there before submitting this trade again (it's locked for 10 minutes).");
      }
      if (!found) throw new Error("Discord didn't answer, and the trade isn't in #trade-proposals. Submit it again.");
      res = { ok: true, status: 200, id: found };
    }
    if (!res.ok) throw new Error(res.status === 403 ? "The bot can't post in #trade-proposals. Give it View Channel, Send Messages, Embed Links and Attach Files there." : `Discord said ${res.status}.`);
    posted = true;
    proposal.messageId = res.id;

    // Admin copy: same picture, embed and buttons in the admins-only channel, no pings, link to the public post.
    let adminFail = "";
    if (st.adminChannelId) {
      const publicUrl = res.id ? `https://discord.com/channels/${discordOf(lg)!.guildId}/${st.channelId}/${res.id}` : null;
      const adminPayload = {
        ...payload,
        content: `🔒 Admin copy: **${ta.abbr} ⇄ ${tb.abbr}**, submitted by ${by.discordId ? `<@${by.discordId}>` : `**${by.name}**`}. Votes here and in ${publicUrl ? `[#trade-proposals](${publicUrl})` : "#trade-proposals"} are the same count.`,
        allowed_mentions: { parse: [] as string[] },
      };
      const ar = await postWithImage(st.adminChannelId, adminPayload, png).catch(() => ({ ok: false, status: 0, id: null }));
      if (ar.ok && ar.id) proposal.adminMessageId = ar.id;
      else adminFail = ` (I couldn't post the admin copy: Discord said ${ar.status}. The CFM Manager role needs View Channel, Send Messages, Embed Links and Attach Files in the admin channel.)`;
    }

    const saved = await updateLeagueSettings(lg.id, (set) => {
      const cur = (set.tradeChannels as TradeChannels | undefined) || st;
      const recent = withRecent(cur.recent, key, new Date().toISOString());
      const proposals = Object.fromEntries([...Object.entries(cur.proposals || {}), [proposal.id, proposal]].slice(-KEEP_PROPOSALS));
      set.tradeChannels = { ...cur, recent, proposals };
      return set;
    });
    if (!saved.ok) {
      // vote buttons with no saved proposal behind them only say "I can't find this proposal": take the posts down
      console.error("trade proposal not saved", slug, saved.error);
      const copies = [[st.channelId, proposal.messageId], [st.adminChannelId, proposal.adminMessageId]].filter(([c, m]) => c && m);
      const down = await Promise.all(copies.map(([c, m]) => dc("DELETE", `/channels/${c}/messages/${m}`).then((r) => r.ok || r.status === 404, () => false)));
      await release();
      throw new Error(down.every(Boolean) ? "Couldn't save the trade, so I took the post back down. Submit it again in a few minutes."
        : "Couldn't save the trade, and I couldn't take its post back down: delete it by hand, then submit it again in a few minutes.");
    }
    return `Posted in #trade-proposals${proposal.adminMessageId ? " and the admin channel" : ""} for the admins to vote on (${VOTES_NEEDED} approvals passes it): ${s.verdict}.${adminFail}`;
  } finally {
    if (!posted) await release();
  }
}

/**
 * Copies every still-open proposal that has no admin copy yet into the admin channel, with its current
 * votes and buttons (picture downloaded from the #trade-proposals post). Run when the admin channel is set.
 */
async function backfillAdminCopies(slug: string): Promise<{ posted: number; failed: number }> {
  const lg = await leagueBySlug(slug);
  const st = lg ? stateOf(lg) : null;
  if (!lg || !st?.adminChannelId) return { posted: 0, failed: 0 };
  const guildId = discordOf(lg)!.guildId;
  const open = Object.values(st.proposals || {}).filter((p) => p.status === "open" && p.messageId && !p.adminMessageId).sort((x, y) => x.at.localeCompare(y.at));
  const made: Record<string, string> = {};
  let failed = 0;
  for (const p of open) {
    const m = await dc("GET", `/channels/${st.channelId}/messages/${p.messageId}`);
    if (!m.ok) { failed++; continue; }
    const embeds = (m.data.embeds as Embed[] | undefined) || [];
    const old = embeds[0] || {};
    const att = ((m.data.attachments as { url: string; filename: string }[] | undefined) || []).find((x) => x.filename === "trade.png");
    let png: Buffer | null = null;
    if (att) {
      try { png = Buffer.from(await (await fetch(att.url, { signal: AbortSignal.timeout(15_000) })).arrayBuffer()); }
      catch (e) { console.error("trade picture download", p.id, (e as Error).message); failed++; continue; }
    }
    const embed: Embed = { ...old, fields: [...(old.fields || []).filter((f) => f.name !== "Admin votes"), voteField(p)], ...(png ? { image: { url: "attachment://trade.png" } } : {}) };
    const publicUrl = `https://discord.com/channels/${guildId}/${st.channelId}/${p.messageId}`;
    const by = /^\d{15,}$/.test(p.by) ? `<@${p.by}>` : `**${p.by}**`;
    const payload = {
      content: `🔒 Admin copy: **${p.a} ⇄ ${p.b}**, submitted by ${by}. Votes here and in [#trade-proposals](${publicUrl}) are the same count.`,
      embeds: [embed], components: voteButtons(slug, p), allowed_mentions: { parse: [] as string[] },
      ...(png ? { attachments: [{ id: 0, filename: "trade.png" }] } : {}),
    };
    // a timeout here mustn't stop the loop: the copies already made still have to be saved
    const r = png ? await postWithImage(st.adminChannelId, payload, png).catch(() => ({ ok: false, status: 0, id: null })) : await (async () => {
      const x = await dc("POST", `/channels/${st.adminChannelId}/messages`, payload);
      return { ok: x.ok, status: x.status, id: x.ok ? String(x.data.id) : null };
    })();
    if (r.ok && r.id) made[p.id] = r.id; else failed++;
  }
  if (Object.keys(made).length) {
    const kept = await updateLeagueSettings(lg.id, (s) => {
      const t = s.tradeChannels as TradeChannels | undefined;
      for (const [id, mid] of Object.entries(made)) if (t?.proposals?.[id]) t.proposals[id].adminMessageId = mid;
      return s;
    });
    if (!kept.ok) console.error("trade admin copies not recorded", slug, kept.error);
  }
  return { posted: Object.keys(made).length, failed };
}

/** A proposal whose post got no answer may be up anyway: looks for it in the channel's recent posts by the bot. Its message id,
 *  null when it isn't there, undefined when the channel couldn't be read. */
async function findProposalPost(channelId: string, proposalId: string): Promise<string | null | undefined> {
  try {
    const me = await botUserId();
    if (!me) return undefined;
    const r = await dc("GET", `/channels/${channelId}/messages?limit=25`);
    if (!r.ok || !Array.isArray(r.data)) return undefined;
    const hit = (r.data as unknown as { id: string; author?: { id: string }; embeds?: Embed[] }[])
      .find((m) => m.author?.id === me && m.embeds?.[0]?.footer?.text?.endsWith(`Proposal ${proposalId}`));
    return hit ? String(hit.id) : null;
  } catch (e) {
    console.error("trade post lookup", channelId, (e as Error).message);
    return undefined;
  }
}

async function postWithImage(channelId: string, payload: object, png: Buffer): Promise<{ ok: boolean; status: number; id: string | null }> {
  const form = new FormData();
  form.append("payload_json", JSON.stringify(payload));
  form.append("files[0]", new Blob([new Uint8Array(png)], { type: "image/png" }), "trade.png");
  const res = await fetch(`${API}/channels/${channelId}/messages`, { method: "POST", headers: { authorization: `Bot ${process.env.DISCORD_BOT_TOKEN}` }, body: form, signal: AbortSignal.timeout(15_000) });
  const j = (await res.json().catch(() => ({}))) as { id?: string };
  if (!res.ok) console.error("trade post", channelId, res.status, JSON.stringify(j).slice(0, 300));
  return { ok: res.ok, status: res.status, id: j.id ? String(j.id) : null };
}

// ---------------------------------------------------------------- votes

type VoteResult = { reply?: string; message?: { content?: string; embeds: Embed[]; components: unknown[] } };

/** An Approve / Reject tap ("tv|slug|id|y|n"). Returns the edited proposal message, or a private reply. */
export async function tradeVote(i: ComponentInteraction): Promise<VoteResult> {
  const [, slug, id, yn] = String(i.data?.custom_id || "").split("|");
  const voter = i.member?.user.id;
  if (!voter || !i.guild_id) return { reply: "Vote in the league's server." };
  const lg = await leagueForGuild(i.guild_id).catch(() => null);
  if (!lg || lg.slug !== slug) return { reply: "This trade belongs to a league that isn't linked to this server any more." };
  if (!(await isLeagueAdmin(i))) return { reply: notAdmin(i, "Only league admins (the server's **admin** role) can vote on trades.") };

  let after: TradeProposal | null = null, why = "", justDecided = false;
  const r = await updateLeagueSettings(lg.id, (s) => {
    // runs again when someone else saved in between: a first try's answer mustn't carry over (a second approval post)
    after = null; why = ""; justDecided = false;
    const st = s.tradeChannels as TradeChannels | undefined;
    const p = st?.proposals?.[id];
    if (!p) { why = "I can't find this proposal any more."; return null; }
    if (p.status !== "open") { why = `This trade was already ${p.status}.`; after = p; return null; }
    const yes = p.yes.filter((x) => x !== voter), no = p.no.filter((x) => x !== voter);
    (yn === "y" ? yes : no).push(voter);
    const next: TradeProposal = { ...p, yes, no };
    if (yes.length >= VOTES_NEEDED) next.status = "approved";
    else if (no.length >= VOTES_NEEDED) next.status = "rejected";
    if (next.status !== "open") { next.decidedAt = new Date().toISOString(); justDecided = true; }
    st!.proposals![id] = next;
    after = next;
    return s;
  });
  if (!r.ok) return { reply: "Couldn't save your vote. Try again." };
  const p = after as TradeProposal | null;
  if (!p) return { reply: why || "Couldn't save your vote." };

  // The pick tracker (picks.ts): record the approved trade's picks now when a sync can't (picks only) or already has (the
  // trade was made in Madden before the approval). `picks` says what happened, so the approval post doesn't claim more.
  let picks: ApprovalNote = "none";
  if (justDecided && p.status === "approved") picks = await recordApprovedPicks(lg.id, lg.slug, p);
  if (justDecided && p.status === "approved") {
    const url = await postApproval(lg, p, i, picks).catch((e) => { console.error("trade approval post", e); return null; });
    if (url) {
      p.approvalUrl = url;
      const linked = await updateLeagueSettings(lg.id, (s) => {
        const pr = (s.tradeChannels as TradeChannels | undefined)?.proposals?.[id];
        if (!pr) return null;
        pr.approvalUrl = url;
        return s;
      });
      if (!linked.ok) console.error("trade approval link not recorded", slug, linked.error);
    }
  }
  const old = i.message?.embeds?.[0] || {};
  // The picture stays the message's own attachment.
  const embed: Embed = { ...old, image: { url: "attachment://trade.png" }, fields: [...(old.fields || []).filter((f) => f.name !== "Admin votes"), voteField(p)] };
  const components = voteButtons(slug, p);
  // The same proposal can sit in #trade-proposals and the admin channel: edit the one that wasn't tapped too.
  const st = stateOf(lg);
  const tapped = (i.message as { id?: string } | undefined)?.id;
  const copies = [[st?.channelId, p.messageId], [st?.adminChannelId, p.adminMessageId]] as const;
  await Promise.all(copies.filter(([ch, m]) => ch && m && m !== tapped).map(async ([ch, m]) => {
    const r = await dc("PATCH", `/channels/${ch}/messages/${m}`, { embeds: [embed], components }).catch(() => null);
    if (r && !r.ok) console.error("trade vote mirror", ch, m, r.status, JSON.stringify(r.data).slice(0, 200));
  }));
  const extra = why ? { reply: why } : {};
  return { ...extra, message: { embeds: [embed], components } };
}

/** What recording an approved trade's picks in the pick tracker did: nothing to do, recorded (picks only), recorded on a trade a sync had already seen, or a commissioner has to record them. */
type ApprovalNote = "none" | "picks-recorded" | "synced-recorded" | "picks-manual";

/** The pick tracker's part of an approved proposal's write: records what planApprovalPicks says, and reports what really got saved. */
async function recordApprovedPicks(leagueId: string, slug: string, p: TradeProposal): Promise<ApprovalNote> {
  const picksOnly = !p.pa.length && !p.pb.length;
  try {
    const [d, hist, row] = await Promise.all([getLeagueData(slug).catch(() => null), picksOnly ? Promise.resolve(null) : getLeagueHistory(slug).catch(() => null), leagueBySlug(slug).catch(() => null)]);
    const plan = d && (picksOnly || hist) ? planApprovalPicks(p, d.teams, hist?.events || [], (row?.settings?.tradePicks as TradePicks | undefined) || {}) : null;
    if (!plan) return picksOnly ? "picks-manual" : "none"; // with players, a later sync records them
    const r = await updateLeagueSettings(leagueId, (s) => {
      // noted as recorded, so a commissioner undoing it isn't undone by the next sync's catch-up (planPickCatchUp)
      const done = (value: string) => { s.proposalPicks = { ...(s.proposalPicks as ProposalPicks | undefined), [p.id]: value }; };
      if (plan.kind === "moves") {
        const list = ((s.pickMoves as PickMove[] | undefined) || []).filter((m) => m.ref !== p.id);
        s.pickMoves = [...list, ...plan.moves];
        done("moves");
        return s;
      }
      const all = { ...((s.tradePicks as TradePicks | undefined) || {}) };
      if (all[plan.key]) return null; // never replace picks a commissioner (or the worker) already recorded
      all[plan.key] = plan.got;
      s.tradePicks = all;
      done(plan.key);
      return s;
    });
    if (!r.ok) { console.error("approved picks not recorded", r.error); return picksOnly ? "picks-manual" : "none"; }
    if (plan.kind === "moves") return "picks-recorded";
    return r.changed === false ? "none" : "synced-recorded";
  } catch (e) {
    console.error("approved picks", e);
    return picksOnly ? "picks-manual" : "none";
  }
}

/** The end of the approval post: what happens next in Madden and in the pick tracker. */
function approvalTail(p: TradeProposal, picks: ApprovalNote, transactionsId?: string) {
  const picksOnly = !p.pa.length && !p.pb.length;
  if (picksOnly) return picks === "picks-recorded"
    ? "picks only, so the league's pick tracker has moved the picks already (a sync can't see pick-only trades)."
    : "picks only, and a sync can't see pick-only trades. The pick tracker couldn't record it, so a commissioner needs to record the picks on the site under Admin, Draft.";
  return picks === "synced-recorded"
    ? "it's already in the transaction log, and its picks are now in the pick tracker."
    : `it shows up in <#${transactionsId}> after the next sync.`;
}

/** Reposts an approved trade (same picture) in #trade-approvals. Returns the post's link. */
async function postApproval(lg: LinkedLeague, p: TradeProposal, i: ComponentInteraction, picks: ApprovalNote = "none"): Promise<string | null> {
  const st = stateOf((await leagueBySlug(lg.slug)) || lg);
  if (!st?.approvalsId) return null;
  const guildId = discordOf(lg)!.guildId;
  const msg = i.message as (ComponentInteraction["message"] & { attachments?: { url: string; filename: string }[] }) | undefined;
  const att = msg?.attachments?.find((x) => x.filename === "trade.png") || msg?.attachments?.[0];
  // a picture that can't be had in time mustn't cost the approval post
  const png = att ? await fetch(att.url, { signal: AbortSignal.timeout(15_000) })
    .then(async (r) => (r.ok ? Buffer.from(await r.arrayBuffer()) : null))
    .catch((e) => { console.error("trade picture download", p.id, (e as Error).message); return null; }) : null;
  const d = await getLeagueData(lg.slug).catch(() => null);
  const teams = d?.teams || [];
  const ta = teams.find((t) => t.abbr === p.a), tb = teams.find((t) => t.abbr === p.b);
  const roles = d ? await teamRoles(guildId, teams).catch(() => new Map<number, string>()) : new Map<number, string>();
  const tag = (t: typeof ta, abbr: string) => (t && roles.get(t.id) ? `<@&${roles.get(t.id)}>` : `**${abbr}**`);
  const old = msg?.embeds?.[0] || {};
  const proposalUrl = p.messageId ? `https://discord.com/channels/${guildId}/${st.channelId}/${p.messageId}` : undefined;
  const embed: Embed = {
    ...old,
    fields: [...(old.fields || []).filter((f) => f.name !== "Admin votes"), { name: "Approved by", value: `${voters(p.yes)}${p.no.length ? `\nAgainst: ${voters(p.no)}` : ""}${proposalUrl ? `\n[Proposal](${proposalUrl})` : ""}` }],
    ...(png ? { image: { url: "attachment://trade.png" } } : {}),
  };
  const payload = {
    content: `✅ Trade approved (${p.yes.length}–${p.no.length}): ${tag(ta, p.a)} ⇄ ${tag(tb, p.b)}. Make it in Madden; ${approvalTail(p, picks, st.transactionsId)}`,
    embeds: [embed],
    allowed_mentions: { roles: [ta, tb].map((t) => (t ? roles.get(t.id) : undefined)).filter((r): r is string => Boolean(r)), users: [] as string[] },
    ...(png ? { attachments: [{ id: 0, filename: "trade.png" }] } : {}),
  };
  const res = png ? await postWithImage(st.approvalsId, payload, png) : await (async () => {
    const r = await dc("POST", `/channels/${st.approvalsId}/messages`, payload);
    return { ok: r.ok, status: r.status, id: r.ok ? String(r.data.id) : null };
  })();
  return res.ok && res.id ? `https://discord.com/channels/${guildId}/${st.approvalsId}/${res.id}` : null;
}
