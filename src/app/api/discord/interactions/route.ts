// POST /api/discord/interactions — Discord sends every slash command here
// (the "Interactions Endpoint URL" in the Discord developer portal).
// Commands answer "thinking…" at once and fill in the reply a moment later,
// because Discord allows only 3 seconds for the first answer and the league
// data may need loading.
import { after, NextResponse } from "next/server";
import { editOriginal, followUpPrivate, lateEdit, lateFallback, messageFiles, verifyDiscordRequest, type Message } from "@/lib/discord/api";
import { autocomplete, myBets, runCommand, type Interaction } from "@/lib/discord/handlers";
import { loadAlertVideo } from "@/lib/discord/links";
import { anyPlayerModal, anyPlayerPickModal, pickAnyPlayer, pickFromButton, type BetReply, cancelFromButton, otherAmountModal, payoutFromButton, placeAnyPlayer, placeFromModal, placeQuick, quoteReply, type ComponentInteraction } from "@/lib/discord/marketButtons";
import { refreshForMarket } from "@/lib/discord/marketChannels";
import { watchForRun } from "@/lib/discord/payouts";
import { PAY_ALL_PREFIX, payAllTap } from "@/lib/discord/activityPayoutChannel";
import { bonusNewsStep, payoutPostStep } from "@/lib/discord/activity";
import { BONUS_PAY_PREFIX, bonusTap } from "@/lib/discord/bonusNews";
import type { Embed } from "@/lib/discord/api";
import { leagueForGuild } from "@/lib/discord/links";
import { packChannelProblem } from "@/lib/discord/packChannels";
import { tradeVote } from "@/lib/discord/tradeChannels";
import { findPlayerModal, pickSpotModal, tradeBuilderTap } from "@/lib/discord/tradeBuilder";
import { helpAutocomplete, helpReply, webReply } from "@/lib/discord/help";
import { realEnv as storeEnv, storeTap } from "@/lib/discord/storeCommands";
import { isRedeemTap, realEnv as redeemEnv, redeemTap } from "@/lib/discord/redeemCommands";
import { freeMissAck, freeMissTap, isFreeMissTap } from "@/lib/discord/freeMiss";
import { QUEUE_APPLY, QUEUE_CANCEL, QUEUE_MODAL, queueCancelGate, queueTap, realQueueEnv } from "@/lib/discord/storeQueue";
import { grantQueueEnv } from "@/lib/discord/redemptionCommands";
import { GRANT_QUEUE_IDS } from "@/lib/discord/redemptionTracker";
import { realRefundEnv, refundCancelModal, refundTap } from "@/lib/discord/refundQueue";
import { REFUND_IDS } from "@/lib/refunds/text";
import { isLeagueAdmin } from "@/lib/discord/admin";
import { draftTap, realDraftDeps } from "@/lib/discord/draft";
import { runDraft } from "@/lib/discord/draftRun";

export const runtime = "nodejs";
export const maxDuration = 600; // /sync waits for its run to finish; /marketchannels can post a whole week of bet lines

const PING = 1, COMMAND = 2, COMPONENT = 3, AUTOCOMPLETE = 4, MODAL_SUBMIT = 5;

export async function POST(req: Request) {
  const body = await req.text();
  const ok = verifyDiscordRequest(body, req.headers.get("x-signature-ed25519"), req.headers.get("x-signature-timestamp"), process.env.DISCORD_PUBLIC_KEY || "");
  if (!ok) return new NextResponse("Bad signature", { status: 401 });

  const i = JSON.parse(body) as Interaction;
  if (i.type === PING) return NextResponse.json({ type: 1 });

  // /help: static text, so it answers at once (no league lookup, no "thinking…").
  const helpOpt = (n: string) => i.data?.options?.find((o) => o.name === n);
  if (i.type === AUTOCOMPLETE && i.data?.name === "help") {
    return NextResponse.json({ type: 8, data: { choices: helpAutocomplete(String(helpOpt("command")?.value ?? "")) } });
  }
  if (i.type === COMMAND && i.data?.name === "help") {
    const { flags, content, embeds, allowed_mentions } = helpReply({ topic: helpOpt("topic")?.value as string | undefined, command: helpOpt("command")?.value as string | undefined });
    return NextResponse.json({ type: 4, data: { flags, content, embeds, allowed_mentions } });
  }

  // /web: just the site link, public, answered at once.
  if (i.type === COMMAND && i.data?.name === "web") return NextResponse.json({ type: 4, data: webReply() });

  if (i.type === AUTOCOMPLETE) {
    // Must answer within 3 seconds and can't be deferred; give up quietly if the data is slow.
    const choices = await Promise.race([
      autocomplete(i).catch(() => []),
      new Promise<{ name: string; value: string }[]>((r) => setTimeout(() => r([]), 2500)),
    ]);
    return NextResponse.json({ type: 8, data: { choices } });
  }

  // Markets channels: a Yes/No button opens the amount box; submitting it places the bet (private reply).
  // A bet button or a #futures pick: answer privately with the live price and quick amounts, then
  // refresh the message that was tapped (channel messages can lag a bet or two behind the site).
  const tapId = String((i as ComponentInteraction).data?.custom_id || "");
  if (i.type === COMPONENT && (tapId.startsWith("mk|") || tapId.startsWith("mksel|"))) {
    after(async () => {
      const q = await quoteReply(i as ComponentInteraction).catch((e) => { console.error("discord quote failed", e); return { content: "Something went wrong getting the price. Try again in a minute." } as { content: string; components?: unknown[] }; });
      await editOriginal(i.application_id, i.token, { content: q.content, components: q.components ?? [] });
      const lg = i.guild_id ? await leagueForGuild(i.guild_id).catch(() => null) : null;
      if (lg) await refreshForMarket(lg.slug, tapId.split("|")[1]).catch((e) => console.error("discord refresh failed", e));
    });
    return NextResponse.json({ type: 5, data: { flags: 1 << 6 } });
  }
  // the quote's quick-amount buttons place the bet; "Other amount…" opens the amount box
  // "🎟️ My bets": your open bets with Cancel / Cash out buttons (private)
  if (i.type === COMPONENT && tapId === "mkmy") {
    const base = new URL(req.url).origin;
    after(async () => {
      const msg = await myBets(i, base).catch((e) => { console.error("discord my bets failed", e); return { content: "Something went wrong. Try /bets." }; });
      await editOriginal(i.application_id, i.token, msg);
    });
    return NextResponse.json({ type: 5, data: { flags: 1 << 6 } });
  }
  if (i.type === COMPONENT && tapId.startsWith("mkq|")) {
    after(async () => {
      const res: string | BetReply = await placeQuick(i as ComponentInteraction).catch((e) => { console.error("discord quick bet failed", e); return "Something went wrong placing that bet. Try again in a minute."; });
      await editOriginal(i.application_id, i.token, typeof res === "string" ? { content: res, components: [] } : { content: res.content, components: res.components ?? [] });
    });
    return NextResponse.json({ type: 6 });
  }
  if (i.type === COMPONENT && tapId.startsWith("mko|")) return NextResponse.json(otherAmountModal(i as ComponentInteraction));
  const cid = String((i as ComponentInteraction).data?.custom_id || "");
  // #futures: a team/player picked from a menu opens the amount box; "Any other player…" asks for a name too
  if (i.type === COMPONENT && cid.startsWith("mkany|")) return NextResponse.json(anyPlayerModal(i as ComponentInteraction));
  // Option B (Nick, 2026-12-06): season-long markets are picks. "Pick …" on a quote, and "Any other player…" (name only)
  if (i.type === COMPONENT && cid.startsWith("mkanyp|")) return NextResponse.json(anyPlayerPickModal(i as ComponentInteraction));
  if ((i.type === COMPONENT && cid.startsWith("mkpk|")) || (i.type === MODAL_SUBMIT && cid.startsWith("mkpp|"))) {
    after(async () => {
      const text = await (cid.startsWith("mkpk|") ? pickFromButton(i as ComponentInteraction) : pickAnyPlayer(i as ComponentInteraction)).catch((e) => { console.error("discord pick failed", e); return "Something went wrong recording that pick. Try again in a minute."; });
      await editOriginal(i.application_id, i.token, { content: text, components: [] });
    });
    return NextResponse.json(cid.startsWith("mkpk|") ? { type: 6 } : { type: 5, data: { flags: 1 << 6 } });
  }
  if (i.type === MODAL_SUBMIT && cid.startsWith("mkp|")) {
    after(async () => {
      const res: string | BetReply = await placeAnyPlayer(i as ComponentInteraction).catch((e) => { console.error("discord any-player bet failed", e); return "Something went wrong placing that bet. Try again in a minute."; });
      await editOriginal(i.application_id, i.token, typeof res === "string" ? { content: res, components: [] } : { content: res.content, components: res.components ?? [] });
    });
    return NextResponse.json({ type: 5, data: { flags: 1 << 6 } });
  }
  // /bets "Cancel #n": cancels the whole position (private reply)
  if (i.type === COMPONENT && cid.startsWith("mkc|")) {
    // "Cancel this bet" on a bet confirmation (has a qty) replaces that confirmation; /bets buttons answer in a new private message
    const onConfirmation = cid.split("|").length >= 5;
    after(async () => {
      const text = await cancelFromButton(i as ComponentInteraction).catch((e) => { console.error("discord cancel failed", e); return "Something went wrong cancelling that. Try again in a minute."; });
      await editOriginal(i.application_id, i.token, onConfirmation ? { content: text, components: [] } : { content: text });
    });
    return NextResponse.json(onConfirmation ? { type: 6 } : { type: 5, data: { flags: 1 << 6 } });
  }

  // /trade builder (private message): "Find player" opens a name box at once; every other tap and the
  // name box answer "deferred update", then edit the builder.
  if (i.type === COMPONENT && cid === "tb|find") return NextResponse.json(findPlayerModal());
  if (i.type === COMPONENT && cid === "tb|spot") return NextResponse.json(pickSpotModal(i as ComponentInteraction));
  if ((i.type === COMPONENT || i.type === MODAL_SUBMIT) && cid.startsWith("tb|")) {
    after(async () => {
      try {
        const r = await tradeBuilderTap(i as ComponentInteraction);
        if (r.message) await editOriginal(i.application_id, i.token, r.message);
        if (r.reply) await followUpPrivate(i.application_id, i.token, r.reply);
      } catch (e) {
        console.error("discord trade builder failed", e);
        await followUpPrivate(i.application_id, i.token, "Something went wrong with the trade builder. Try /trade again.");
      }
    });
    return NextResponse.json({ type: 6 });
  }
  // The admins' store queue: Cancel opens a reason box at once (a box has to be answered within 3 seconds, so the admin-role check gets 2 and the
  // box's own submit checks again); a role lookup that fails or times out refuses (fails closed) rather than showing the box.
  // Applied and the submitted box answer "deferred update", then do the work and edit the queue post.
  if (i.type === COMPONENT && cid.startsWith(QUEUE_CANCEL)) return NextResponse.json(await queueCancelGate(i as ComponentInteraction));
  if ((i.type === COMPONENT && cid.startsWith(QUEUE_APPLY)) || (i.type === MODAL_SUBMIT && cid.startsWith(QUEUE_MODAL))) {
    after(async () => {
      try {
        const r = await queueTap(i as ComponentInteraction, realQueueEnv());
        if (r.message) await editOriginal(i.application_id, i.token, r.message);
        if (r.reply) await followUpPrivate(i.application_id, i.token, r.reply);
      } catch (e) {
        console.error("discord store queue tap failed", e);
        await followUpPrivate(i.application_id, i.token, "Something went wrong. Check the Store queue page on the site before you try again: it may have gone through.");
      }
    });
    return NextResponse.json({ type: 6 });
  }
  // The admins' redemption queue (#admin-redemptions): the same as the store's, with its own buttons.
  if (i.type === COMPONENT && cid.startsWith(GRANT_QUEUE_IDS.cancel)) return NextResponse.json(await queueCancelGate(i as ComponentInteraction, isLeagueAdmin, 2000, GRANT_QUEUE_IDS));
  if ((i.type === COMPONENT && cid.startsWith(GRANT_QUEUE_IDS.apply)) || (i.type === MODAL_SUBMIT && cid.startsWith(GRANT_QUEUE_IDS.modal))) {
    after(async () => {
      try {
        const r = await queueTap(i as ComponentInteraction, grantQueueEnv());
        if (r.message) await editOriginal(i.application_id, i.token, r.message);
        if (r.reply) await followUpPrivate(i.application_id, i.token, r.reply);
      } catch (e) {
        console.error("discord redemption queue tap failed", e);
        await followUpPrivate(i.application_id, i.token, "Something went wrong. Check the Redemption queue page on the site before you try again: it may have gone through.");
      }
    });
    return NextResponse.json({ type: 6 });
  }
  // Refunds of applied uses, in either admins' queue: the same again.
  if (i.type === COMPONENT && cid.startsWith(REFUND_IDS.cancel)) return NextResponse.json(await queueCancelGate(i as ComponentInteraction, isLeagueAdmin, 2000, REFUND_IDS, refundCancelModal));
  if ((i.type === COMPONENT && cid.startsWith(REFUND_IDS.apply)) || (i.type === MODAL_SUBMIT && cid.startsWith(REFUND_IDS.modal))) {
    after(async () => {
      try {
        const r = await refundTap(i as ComponentInteraction, realRefundEnv());
        if (r.message) await editOriginal(i.application_id, i.token, r.message);
        if (r.reply) await followUpPrivate(i.application_id, i.token, r.reply);
      } catch (e) {
        console.error("discord refund tap failed", e);
        await followUpPrivate(i.application_id, i.token, "Something went wrong. Check the refund queue on the site before you try again: it may have gone through.");
      }
    });
    return NextResponse.json({ type: 6 });
  }
  // /store: Confirm and Cancel under a purchase, a refund or a use (private). Answer at once, then do the work and edit the confirmation.
  if (i.type === COMPONENT && (cid.startsWith("sb|") || cid.startsWith("su|") || cid.startsWith("sr|") || cid.startsWith("sx|"))) {
    const base = new URL(req.url).origin;
    after(async () => {
      try {
        const r = await storeTap(i as ComponentInteraction, storeEnv(base));
        if (r.message) await editOriginal(i.application_id, i.token, r.message);
        if (r.reply) await followUpPrivate(i.application_id, i.token, r.reply);
      } catch (e) {
        console.error("discord store tap failed", e);
        await followUpPrivate(i.application_id, i.token, "Something went wrong with the store. Check `/store inventory` before you try again: it may have gone through.");
      }
    });
    return NextResponse.json({ type: 6 });
  }
  // /redeem: the option buttons, Back, Confirm and Cancel (private). The same way: answer at once, then edit the message.
  if (i.type === COMPONENT && isRedeemTap(cid)) {
    const base = new URL(req.url).origin;
    after(async () => {
      try {
        const r = await redeemTap(i as ComponentInteraction, redeemEnv(base));
        if (r.message) await editOriginal(i.application_id, i.token, r.message);
        if (r.reply) await followUpPrivate(i.application_id, i.token, r.reply);
      } catch (e) {
        console.error("discord redeem tap failed", e);
        await followUpPrivate(i.application_id, i.token, "Something went wrong. Check `/redeem mine` before you try again: it may have gone through.");
      }
    });
    return NextResponse.json({ type: 6 });
  }
  // /freemiss: a season, Confirm and Cancel (private). The same way: answer at once, then edit the message.
  if (i.type === COMPONENT && isFreeMissTap(cid)) {
    const ack = freeMissAck(i as ComponentInteraction);
    after(async () => {
      try {
        const r = await freeMissTap(i as ComponentInteraction);
        if (r.message) await editOriginal(i.application_id, i.token, r.message);
        if (r.reply) await followUpPrivate(i.application_id, i.token, r.reply);
      } catch (e) {
        console.error("discord free miss tap failed", e);
        const failed = "Something went wrong. Run `/freemiss` again to see whether it went through.";
        // a confirmation already says it's working, so that message is the one to change
        if (ack.type === 7) await editOriginal(i.application_id, i.token, { content: failed, components: [] });
        else await followUpPrivate(i.application_id, i.token, failed);
      }
    });
    return NextResponse.json(ack);
  }
  // #draft: Attending / Missing. A private "thinking…", the answer, then the board is drawn again.
  if (i.type === COMPONENT && cid.startsWith("dr|")) {
    after(async () => {
      const tap = i as ComponentInteraction;
      const who = tap.member?.user || tap.user;
      const r = await draftTap(cid, who ? { id: who.id, roles: tap.member?.roles ?? [] } : null, i.guild_id)
        .catch((e) => { console.error("discord draft button failed", e); return { reply: "Something went wrong saving your answer. Press it again in a minute." } as { reply: string; slug?: string }; });
      await editOriginal(i.application_id, i.token, { content: r.reply });
      if (r.slug) await runDraft(r.slug, { from: "button" }, realDraftDeps());
    });
    return NextResponse.json({ type: 5, data: { flags: 1 << 6 } });
  }
  // #trade-proposals: Approve / Reject (admins). Answer at once, then save the vote and edit the post.
  if (i.type === COMPONENT && cid.startsWith("tv|")) {
    after(async () => {
      try {
        const r = await tradeVote(i as ComponentInteraction);
        if (r.message) await editOriginal(i.application_id, i.token, r.message as Message);
        if (r.reply) await followUpPrivate(i.application_id, i.token, r.reply);
      } catch (e) {
        console.error("discord trade vote failed", e);
        await followUpPrivate(i.application_id, i.token, "Something went wrong saving your vote. Try again in a minute.");
      }
    });
    return NextResponse.json({ type: 6 });
  }
  // #activity-payouts "Pay all unpaid" (admins). Paying takes a while: a private "thinking…" at once, then the summary,
  // then the post is drawn again with who's paid.
  if (i.type === COMPONENT && cid.startsWith(PAY_ALL_PREFIX)) {
    after(async () => {
      const r = await payAllTap(i as ComponentInteraction);
      await editOriginal(i.application_id, i.token, { content: r.reply });
      if (r.slug) await payoutPostStep(r.slug);
    });
    return NextResponse.json({ type: 5, data: { flags: 1 << 6 } });
  }
  // A bonus week's congratulations post: "Pay bonus" (admins). As above: private "thinking…", the summary, then the post
  // is edited to say who's paid.
  if (i.type === COMPONENT && cid.startsWith(BONUS_PAY_PREFIX)) {
    after(async () => {
      const r = await bonusTap(i as ComponentInteraction);
      await editOriginal(i.application_id, i.token, { content: r.reply });
      if (r.slug) await bonusNewsStep(r.slug, { only: r.week });
    });
    return NextResponse.json({ type: 5, data: { flags: 1 << 6 } });
  }
  // #previous-week-payouts: Pay / Paid by hand / Undo (admins)
  if (i.type === COMPONENT && /^mp[apuxr]\|/.test(cid)) {
    // Answer at once and do the work after: the admin-role lookup and the save can take longer than the
    // 3 seconds Discord allows, which showed "This interaction failed" even though the save went through.
    after(async () => {
      try {
        const r = await payoutFromButton(i as ComponentInteraction);
        if (r.type === 7) await editOriginal(i.application_id, i.token, r.data as Message);
        if (r.type === 7 && r.command) await followUpPrivate(i.application_id, i.token, r.command); // the command alone, easy to copy
        // Pay: watch for UnbelievaBoat's reply to the admin's command, then mark the card paid by itself
        if (r.type === 7 && r.watch) {
          const card = (r.data as { embeds?: Embed[] }).embeds || [];
          const who = i.member?.user;
          const done = await watchForRun(r.watch, card, who?.global_name || who?.username || "Admin");
          if (done) await editOriginal(i.application_id, i.token, done as Message);
        }
        else if (r.type !== 7) await followUpPrivate(i.application_id, i.token, String((r.data as { content?: string }).content || "Couldn't do that."));
      } catch (e) {
        console.error("discord payout button failed", e);
        await followUpPrivate(i.application_id, i.token, "Something went wrong saving that. Try again in a minute.");
      }
    });
    return NextResponse.json({ type: 6 });
  }
  if (i.type === MODAL_SUBMIT && String((i as ComponentInteraction).data?.custom_id || "").startsWith("mkb|")) {
    after(async () => {
      const res: string | BetReply = await placeFromModal(i as ComponentInteraction).catch((e) => { console.error("discord bet failed", e); return "Something went wrong placing that bet. Try again in a minute."; });
      await editOriginal(i.application_id, i.token, typeof res === "string" ? { content: res, components: [] } : { content: res.content, components: res.components ?? [] });
    });
    return NextResponse.json({ type: 5, data: { flags: 1 << 6 } });
  }

  if (i.type === COMMAND) {
    const base = new URL(req.url).origin;
    // /pack and /packs in the league's server: only inside the Packs category (/packchannels).
    // Checked before answering so the "go to #pack-opening" note is private and nothing posts here.
    // If the lookup is slow, let it through; runCommand checks again.
    const more = i.data?.name === "league" ? String(i.data.options?.find((o) => o.name === "more")?.value ?? "") : "";
    if (i.guild_id && (i.data?.name === "pack" || i.data?.name === "packs" || more === "pack" || more === "packs")) {
      const lg = await Promise.race([
        leagueForGuild(i.guild_id).catch(() => null),
        new Promise<null>((r) => setTimeout(() => r(null), 1500)),
      ]);
      const problem = packChannelProblem(lg, i.guild_id, i.channel);
      if (problem) return NextResponse.json({ type: 4, data: { content: problem, flags: 1 << 6 } });
    }
    // Settings changes reply only to the person who ran them; everything else is public.
    const quiet = ["link", "unlink", "notify", "myleague", "alertvideo", "removealertvideo", "connect", "marketchannels", "gamechannels", "set", "cpugame", "activitychannels", "draftchannels", "draft", "draftsync", "frenzysync", "frenzychannels", "tradechannels", "transactionchannels", "auditchannels", "storetracker", "store", "redeem", "freemiss", "redemptionchannels", "redemptionupdate", "redeemalert", "wheelassign", "wheeldouble", "wheelbust", "packchannels", "trade", "balance", "bets", "payouts"].includes(i.data?.name || "")
      // /audit: the results post in the Audits category; the runner gets a private pointer to them
      || i.data?.name === "audit";
    after(async () => {
      const timers: ReturnType<typeof setTimeout>[] = [];
      try {
        // Never leave "thinking…" up for long: after 100 s say so. The work keeps going, and when it settles its real result
        // replaces that note (the token lasts 15 minutes; the route allows 10).
        const work = runCommand(i, base);
        const slow = Symbol("slow");
        // If the function is about to be killed (600 s), say so rather than leave the note up for good. Stops when the work settles.
        timers.push(setTimeout(() => { void editOriginal(i.application_id, i.token, lateEdit({ content: "That took too long and was stopped. Try again in a minute.", attachments: [] })).catch(() => {}); }, 570_000));
        const stop = () => timers.forEach(clearTimeout);
        work.then(stop, stop);
        const first = await Promise.race([work, new Promise<typeof slow>((r) => { timers.push(setTimeout(() => r(slow), 100_000)); })]);
        const late = first === slow;
        let msg: Message;
        if (late) {
          await editOriginal(i.application_id, i.token, { content: "⏳ Still working: this one can take a few minutes. This message will update when it's done.", attachments: [] });
          msg = await work;
        } else msg = first;
        // e.g. /cap showing a team under water plays the league's over-the-cap video.
        // Pictures drawn here (msg.file / msg.files, one or several) go up with the reply; else the alert video.
        const drawn = messageFiles(msg);
        const files = drawn.length ? drawn : msg.video ? [await loadAlertVideo(msg.video).catch(() => undefined)].filter((f): f is NonNullable<typeof f> => Boolean(f)) : [];
        // after the "Still working" note, an absent content must be sent as "" (else the note's text stays)
        const sent = await editOriginal(i.application_id, i.token, late ? lateEdit(msg) : msg, files);
        if (!sent && files.length && msg.fileFallback) {
          const fb = msg.fileFallback();
          await editOriginal(i.application_id, i.token, late ? lateFallback(fb) : { ...fb, attachments: [] });
        }
        // e.g. /sync: wait for the run to finish, then update the same reply.
        const next = msg.followUp ? await msg.followUp().catch(() => null) : null;
        if (next) await editOriginal(i.application_id, i.token, next);
      } catch (e) {
        console.error("discord command failed", i.data?.name, e);
        await editOriginal(i.application_id, i.token, { content: "Something went wrong answering that. Try again in a minute." });
      } finally {
        timers.forEach(clearTimeout);
      }
    });
    return NextResponse.json({ type: 5, data: quiet ? { flags: 1 << 6 } : {} });
  }

  return NextResponse.json({ type: 4, data: { content: "Not supported.", flags: 1 << 6 } });
}
