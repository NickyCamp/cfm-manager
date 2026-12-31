// The note in the #trades channel when picks are added to a synced trade: from the Transactions tab's editor and from
// the admin Draft tab (trade-picks route, draft.ts).
import type { TradePicks, TxEvent } from "../league/history";
import type { LeagueData } from "../league/types";
import type { DcReply } from "./draftRun";
import type { TxChannelsState } from "./txPosts";

type Send = (method: string, path: string, body?: unknown) => Promise<Pick<DcReply, "ok" | "status" | "data">>;

/** Posts it when the league has a #trades channel. Never throws: the picks are saved either way. */
export async function notePicksAdded(o: { slug: string; settings: unknown; d: LeagueData | null; trade: TxEvent[]; picks: TradePicks[string]; send: Send }): Promise<void> {
  const ch = (o.settings as { txChannels?: TxChannelsState } | null)?.txChannels?.channels?.trades;
  if (!ch || !o.trade.length || !Object.keys(o.picks).length || !process.env.DISCORD_BOT_TOKEN) return;
  const teamIds = [...new Set(o.trade.flatMap((e) => [e.from || 0, e.to || 0]))].filter(Boolean).map(String);
  const abbr = (id: string) => o.d?.teams.find((t) => String(t.id) === id)?.abbr || "?";
  const wk = o.trade[0].wk;
  const players = (id: string) => o.trade.filter((e) => String(e.to) === id).map((e) => `${e.pos} ${e.name}`);
  const lines = teamIds.map((t) => `**${abbr(t)} got:** ${[...players(t), ...(o.picks[t] || [])].join(", ") || "nothing listed"}`);
  await o.send("POST", `/channels/${ch}/messages`, {
    allowed_mentions: { parse: [] },
    embeds: [{ title: `📝 Picks added: ${teamIds.map(abbr).join(" ⇄ ")} (${wk.year} ${wk.title})`, description: lines.join("\n"), color: 0x0f3d2e, footer: { text: "Added by a commissioner; EA's data doesn't list draft picks." } }],
  }).then(
    (sent) => { if (!sent.ok) console.error("trade picks note not posted", o.slug, sent.status, String((sent.data as { message?: unknown } | null)?.message || "")); },
    (e: Error) => console.error("trade picks note not posted", o.slug, e.message),
  );
}
