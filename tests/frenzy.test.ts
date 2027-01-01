// Free Agency Frenzy: every order of the steps (/frenzysync, an advance, a sync, a signing on and off the board, a cut,
// a cut and signing between syncs, the draft class, /draftsync, /frenzysync again), and every way a Discord call or a
// save can fail. Fake Discord and league (fixtures/frenzyWorld.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { agentLine, freeAgents, frenzyClosed, frenzyOver, signingText } from "../src/lib/discord/frenzy";
import type { DraftState } from "../src/lib/draft/state";
import { removeFrenzy, runFrenzy, SETUP_NOTE, startFrenzy } from "../src/lib/discord/frenzyRun";
import { runDraft } from "../src/lib/discord/draftRun";
import { draftChannelsCmd } from "../src/lib/discord/draft";
import { DRAFT_SYNC_GAP_MS } from "../src/lib/discord/draftSync";
import { frenzyChannelsCmd, frenzySyncCmd, type FrenzySyncDeps } from "../src/lib/discord/frenzySync";
import { COMMANDS } from "../src/lib/discord/commands";
import { helpReply } from "../src/lib/discord/help";
import type { SyncRequest, SyncRun } from "../src/lib/sync";
import { arrive, drafted, GUILD, MIN, START_NOW } from "./fixtures/draftWorld";
import { freeAgent, frenzyWorld, type Frenzy } from "./fixtures/frenzyWorld";

// quiet: the code logs each failure it rides over
console.error = () => {};

const SEND_BIT = BigInt(1 << 11);
const draftClass = (f: Frenzy) => f.sync((d) => arrive(d));
const ok = (f: Frenzy) => assert.equal(f.boardIsRight(), null);
const edits = (f: Frenzy) => f.w.calls.filter((c) => /^PATCH \/channels\/\d+\/messages/.test(c)).length;
/** Channels made and filled. */
async function started() {
  const f = frenzyWorld();
  const r = await f.start();
  assert.equal(r.ok, true, r.message);
  return f;
}

// ---------- setting up ----------

test("/frenzysync makes a Free Agency Frenzy category with two bot-only channels and posts the top 50 in order", async () => {
  const f = await started();
  const cat = f.w.channels.find((c) => c.type === 4 && c.name === "Free Agency Frenzy")!;
  for (const name of ["free-agents", "fa-signings"] as const) {
    const c = f.channel(name)!;
    assert.equal(c.parent_id, cat.id);
    const everyone = c.permission_overwrites!.find((o) => o.id === GUILD)!;
    assert.ok(BigInt(everyone.deny) & SEND_BIT, `${name}: members can't post`);
  }
  assert.equal(f.board().length, 50);
  ok(f);
  assert.equal(f.board()[0].content, "#1 · WR 95 · age 27 · Madden's ask: 2 yrs, $7.0M salary + $500K bonus");
  assert.equal(f.signings().length, 0);
  assert.equal(f.state().more, undefined);
  // small state: ids and hashes, no players
  assert.ok(JSON.stringify(f.state()).length < 5000);
});

test("the board's order: OVR, then the bigger ask, then id; practice squad, gone and archived players are left off", () => {
  const f = frenzyWorld();
  f.data.players = [
    freeAgent(5, 80), freeAgent(3, 80), freeAgent(4, 80, { desired: { salary: 9_000_000, bonus: 0, length: 1 } }),
    freeAgent(1, 99, { ps: true }), freeAgent(2, 99, { gone: true }), freeAgent(6, 99, { archived: true }), freeAgent(7, 99, { team: 3 }),
    freeAgent(8, 85, { desired: undefined }),
  ];
  assert.deepEqual(freeAgents(f.data).map((p) => p.id), [8, 4, 3, 5]);
  assert.equal(agentLine(1, f.data.players[7]), "#1 · WR 85 · age 27 · no ask in Madden's export");
  assert.match(agentLine(2, freeAgent(9, 70, { desired: { salary: 0, bonus: 0, length: 0 } })), /no ask in Madden's export$/);
});

test("signings before the /frenzysync pull are never posted; one the pull itself finds is", async () => {
  const f = frenzyWorld();
  f.sync(() => f.sign(201, 1));
  assert.equal((await f.start(() => f.sign(202, 2))).ok, true);
  assert.equal(f.mentions(201), 0);
  assert.equal(f.mentions(202), 1);
  ok(f);
});

test("a signing's line: team, player, and the whole contract", async () => {
  const f = await started();
  f.sync(() => f.sign(203, 1, 3, 9_000_000, 1_500_000));
  await f.run();
  assert.equal(f.signings()[0].content,
    "✍️ **BUF** signed [**Free Agent203**](https://example.test/l/test/players/203) (WR, 93 OVR, Normal, age 27)\n"
    + "3 yrs · total $10.5M · signing bonus $1.5M · salary $3.0M per year · cap hit $4.1M");
  const ps = signingText({ ...f.events.at(-1)!, from: 2, after: undefined }, f.data, (p) => p);
  assert.match(ps, /off MIA's practice squad\nno contract in Madden's export$/);
});

// ---------- the orders ----------

test("a sync with nothing new sends nothing", async () => {
  const f = await started();
  const before = f.sends().length;
  f.sync();
  await f.run();
  await f.run();
  assert.equal(f.sends().length, before);
});

test("a player on the board signs: only the slots from his rank are edited, and he is posted once", async () => {
  const f = await started();
  const ids = f.board().map((m) => m.id);
  f.sync(() => f.sign(211, 4)); // rank 11
  await f.run();
  ok(f);
  assert.deepEqual(f.board().map((m) => m.id), ids);
  assert.equal(edits(f), 40); // 11 to 50
  assert.equal(f.mentions(211), 1);
  await f.run();
  f.sync();
  await f.run();
  assert.equal(f.mentions(211), 1);
  assert.equal(edits(f), 40);
});

test("a player off the board signs: posted, and no slot is edited", async () => {
  const f = await started();
  f.sync(() => f.sign(258, 4)); // rank 58
  await f.run();
  assert.equal(edits(f), 0);
  assert.equal(f.mentions(258), 1);
  ok(f);
});

test("a player cut into free agency enters the board at his rank and the last one drops off", async () => {
  const f = frenzyWorld();
  f.data.players.push(freeAgent(300, 90, { team: 5 }));
  await f.start();
  f.sync(() => f.cut(300));
  await f.run();
  ok(f);
  assert.equal(f.agents().findIndex((p) => p.id === 300), 6);
  assert.equal(edits(f), 44); // 7 to 50
  assert.equal(f.signings().length, 0);
});

test("cut and signed between two syncs: posted from the log, though the board never showed him", async () => {
  const f = frenzyWorld();
  f.data.players.push(freeAgent(300, 99, { team: 5, contract: { length: 4, yearsLeft: 2, salary: 20_000_000, bonus: 5_000_000, capHit: 6_000_000, releasePenalty: 0, releaseSavings: 0 } }));
  await f.start();
  f.sync(() => f.sign(300, 6, 1, 2_000_000, 0));
  assert.deepEqual(f.events.map((e) => e.kind), ["released", "signed"]);
  await f.run();
  assert.equal(f.mentions(300), 1);
  assert.match(f.signedText(), /\*\*CIN\*\* signed/);
  assert.equal(edits(f), 0);
});

test("an advance that changes ratings and ages edits the slots that changed, and no others", async () => {
  const f = await started();
  f.sync((d) => { d.season.week = 2; f.player(220).age = 28; f.player(230).desired = { salary: 1_000_000, bonus: 0, length: 1 }; });
  await f.run();
  ok(f);
  assert.equal(edits(f), 2);
});

test("an advance before /frenzysync: the board is of the players as they are then", async () => {
  const f = frenzyWorld();
  f.sync(() => { f.sign(201, 1); f.player(260).ovr = 99; });
  await f.start((d) => { d.season.week = 3; });
  ok(f);
  assert.match(f.board()[0].content, /WR 99/);
  assert.equal(f.signings().length, 0);
});

test("several syncs before a run: signings oldest sync first, best player first within one", async () => {
  const f = await started();
  f.sync(() => { f.sign(230, 1); f.sign(210, 2); });
  f.sync(() => f.sign(201, 3));
  await f.run();
  const text = f.signedText();
  const at = (id: number) => text.indexOf(`/players/${id})`);
  assert.ok(at(210) >= 0 && at(210) < at(230) && at(230) < at(201), text);
  ok(f);
});

test("many signings are split into messages that all fit, each posted once", async () => {
  const f = await started();
  f.sync(() => { for (let id = 201; id <= 240; id++) f.sign(id, 1 + (id % 32)); });
  await f.run();
  assert.ok(f.signings().length > 1);
  for (const m of f.signings()) assert.ok(m.content.length <= 2000);
  for (let id = 201; id <= 240; id++) assert.equal(f.mentions(id), 1);
  // 20 are left: the other 30 slots say nobody is there
  assert.equal(f.board().filter((m) => m.content.endsWith("no free agent in this spot")).length, 30);
});

test("fewer than 50 free agents: one message each, and an emptied slot says so", async () => {
  const f = frenzyWorld();
  f.data.players = f.data.players.filter((p) => p.team !== 0 || p.id <= 203);
  await f.start();
  assert.equal(f.board().length, 3);
  f.sync(() => f.sign(202, 1));
  await f.run();
  assert.equal(f.board().length, 3);
  assert.equal(f.board()[2].content, "#3 · no free agent in this spot");
  assert.equal(f.board()[2].files, undefined);
});

test("the log ahead of the saved data (the data save failed): nothing from it is posted until the data has it", async () => {
  const f = await started();
  const saved = f.data.pulledAt;
  f.sync(() => f.sign(205, 1));
  const after = f.data.pulledAt;
  f.data.pulledAt = saved;
  await f.run();
  assert.equal(f.mentions(205), 0);
  f.data.pulledAt = after;
  await f.run();
  assert.equal(f.mentions(205), 1);
});

// ---------- the draft class, before, between and after each step ----------

test("the class is in before /frenzysync: refused, with no channels made", async () => {
  const f = frenzyWorld();
  draftClass(f);
  const r = await f.start();
  assert.equal(r.ok, false);
  assert.match(r.message, /draft class is already in/);
  assert.equal(f.w.channels.length, 0);
  assert.equal(f.state(), undefined);
});

test("the draft feature saw the class but the export no longer shows it: still refused", async () => {
  const f = frenzyWorld();
  f.w.lg.settings.draft = { lastYear: 2029, base: 2029 };
  const r = await f.start();
  assert.match(r.message, /draft class is already in/);
  // an earlier draft's doesn't count
  f.w.lg.settings.draft = { lastYear: 2028, base: 2028 };
  assert.equal((await f.start()).ok, true);
});

test("the sync that sees the class posts its signings, leaves the board alone, and stops the channels for good", async () => {
  const f = await started();
  f.sync(() => f.sign(201, 1));
  await f.run();
  const board = f.board().map((m) => m.content), edited = edits(f);
  f.sync((d) => { f.sign(202, 1); arrive(d); });
  const r = await f.run();
  assert.match(r.notes.join(), /draft class is in: the Frenzy channels have stopped/);
  assert.equal(r.failed, false);
  assert.deepEqual([f.mentions(201), f.mentions(202)], [1, 1]);
  assert.deepEqual(f.board().map((m) => m.content), board);
  assert.equal(edits(f), edited);
  assert.ok(f.state().closed);
  assert.equal(f.state().more, undefined);
  // later syncs, with more moves, and even an export without the class
  const sends = f.sends().length;
  f.sync(() => f.sign(203, 1));
  f.data.players = f.data.players.filter((p) => p.draft.ea !== 2029);
  await f.run();
  assert.equal(f.sends().length, sends);
});

test("a signing synced but not yet posted when the class arrives goes out with the closing ones", async () => {
  const f = await started();
  f.sync(() => f.sign(201, 1));
  draftClass(f);
  await f.run();
  assert.equal(f.mentions(201), 1);
  assert.ok(f.state().closed);
});

/** Channels made, then a sync that has both a signing and the new class. */
async function closing() {
  const f = await started();
  f.sync((d) => { f.sign(201, 1); arrive(d); });
  return f;
}
/** A later sync's signing must stay out: the closing post is finished, once, and then everything stops. */
async function finishedWithinBound(f: Frenzy) {
  const board = f.board().map((m) => m.content), edited = edits(f);
  f.sync(() => f.sign(202, 1));
  const r = await f.run();
  assert.equal(r.failed, false, r.notes.join());
  assert.deepEqual([f.mentions(201), f.mentions(202)], [1, 0]);
  assert.deepEqual(f.board().map((m) => m.content), board);
  assert.equal(edits(f), edited);
  assert.ok(f.state().closed);
  assert.equal(f.state().more, undefined);
}

for (const mode of ["403", "429", "500", "timeout", "lost"] as const) {
  test(`the closing post fails (${mode}): it stays open, and a later sync finishes it without that sync's signings`, async () => {
    const f = await closing();
    const until = f.data.pulledAt;
    f.failMessage("fa-signings", "POST", mode);
    const r = await f.run();
    assert.equal(r.failed, true);
    assert.equal(f.state().closed, undefined);
    assert.equal(f.state().more, true);
    assert.equal(f.state().until, until);
    await finishedWithinBound(f);
  });
}

test("the closing run is out of time: it stays open, and is finished later", async () => {
  const f = await closing();
  await f.run(0);
  assert.equal(f.signings().length, 0);
  assert.equal(f.state().closed, undefined);
  assert.equal(f.state().more, true);
  await finishedWithinBound(f);
});

test("the log can't be read when the class arrives: it stays open, and is finished later", async () => {
  const f = await closing();
  f.historyFails = true;
  await f.run();
  assert.equal(f.state().closed, undefined);
  assert.equal(f.state().more, true);
  f.historyFails = false;
  await finishedWithinBound(f);
});

test("that the class is in can't be saved: nothing is posted until it can", async () => {
  const f = await closing();
  const sends = f.sends().length;
  f.failSave = () => true;
  const r = await f.run();
  assert.match(r.notes.join(), /draft class is in/);
  assert.equal(r.failed, true);
  assert.equal(f.sends().length, sends);
  f.failSave = null;
  await f.run();
  assert.equal(f.mentions(201), 1);
  assert.ok(f.state().closed);
});

test("closed can't be saved: the next run closes it without posting again", async () => {
  const f = await closing();
  f.failSave = (next) => Boolean(next.closed);
  const r = await f.run();
  assert.equal(r.failed, true);
  assert.equal(f.mentions(201), 1);
  assert.equal(f.state().closed, undefined);
  f.failSave = null;
  await finishedWithinBound(f);
});

test("the season ends and the class leaves the export before the closing post is finished: still posted, same bound", async () => {
  const f = await closing();
  f.failMessage("fa-signings", "POST", "500");
  await f.run();
  f.sync((d) => { d.season.stage = 0; d.players = d.players.filter((p) => p.draft.ea !== 2029); f.sign(202, 1); });
  await f.run();
  assert.deepEqual([f.mentions(201), f.mentions(202)], [1, 0]);
  assert.ok(f.state().closed);
});

test("a drafted rookie is never posted as a signing, even under a free agent's old id", async () => {
  const f = await started();
  f.sync((d) => {
    f.sign(201, 1);
    arrive(d);
    d.players = d.players.filter((p) => p.id !== 250);
    d.players.push(drafted(250, 3, 1, 1, 2029));
  });
  assert.ok(f.events.some((e) => e.kind === "signed" && e.p === 250), "the log has him as signed");
  f.failMessage("fa-signings", "POST", "500");
  await f.run();
  // and not on the retry after his rookie year has started either
  f.sync((d) => { for (const p of d.players) if (p.draft.ea === 2029) p.yearsPro = 1; });
  await f.run();
  assert.deepEqual([f.mentions(201), f.mentions(250)], [1, 0]);
  assert.ok(f.state().closed);
});

test("before the class, a player's odd draft year doesn't hide his signing", async () => {
  const f = await started();
  f.sync(() => { f.player(201).draft.ea = 2030; f.sign(201, 1); });
  await f.run();
  assert.equal(f.mentions(201), 1);
});

test("with no rookie base to go by, the closing signings still go out", async () => {
  const f = await started();
  f.state().base = 0;
  f.w.lg.settings.draft = { lastYear: 2029 };
  f.sync(() => f.sign(201, 1));
  await f.run();
  assert.equal(f.mentions(201), 1);
  assert.ok(f.state().closed);
});

test("a cut into free agency before the class, seen after it: the board is left alone", async () => {
  const f = await started();
  f.sync((d) => { d.players.push(freeAgent(300, 99)); });
  draftClass(f);
  await f.run();
  assert.doesNotMatch(f.board()[0].content, /WR 99/);
});

test("the class arrives while the board is still unfinished: the rest isn't posted", async () => {
  const f = frenzyWorld();
  f.drawMs = 30_000;
  await f.start();
  const posted = f.board().length;
  assert.ok(posted > 0 && posted < 50);
  assert.equal(f.state().more, true);
  draftClass(f);
  await f.run();
  assert.equal(f.board().length, posted);
  assert.equal(f.state().more, undefined);
});

test("the offseason ending stops the channels even if no sync ever saw the class", async () => {
  const f = await started();
  f.sync((d) => { d.season.year = 2029; d.season.stage = 0; f.sign(201, 1); });
  const r = await f.run();
  assert.match(r.notes.join(), /offseason is over/);
  assert.equal(f.signings().length, 0);
  // and it stays stopped next offseason
  f.sync((d) => { d.season.stage = 2; f.sign(202, 1); });
  await f.run();
  assert.equal(f.signings().length, 0);
});

test("an export with nobody in it changes nothing and stops nothing", async () => {
  const f = await started();
  const players = f.data.players, before = f.sends().length;
  f.data.players = [];
  f.data.season.stage = 0;
  await f.run();
  assert.equal(f.sends().length, before);
  assert.equal(f.state().closed, undefined);
  f.data.players = players;
  f.data.season.stage = 2;
  f.sync(() => f.sign(201, 1));
  await f.run();
  assert.equal(f.mentions(201), 1);
});

test("the season has moved on to the next offseason without any sync seeing the class or preseason: stopped", async () => {
  const f = await started();
  f.sync((d) => { d.season.year = 2029; f.sign(201, 1); });
  await f.run();
  assert.ok(f.state().closed);
  assert.equal(f.signings().length, 0);
});

test("once the offseason ending has stopped it, Madden rolled back into the offseason doesn't start it again", async () => {
  const f = await started();
  f.sync((d) => { d.season.stage = 0; });
  await f.run();
  f.sync((d) => { d.season.stage = 2; f.sign(201, 1); });
  await f.run();
  assert.equal(f.signings().length, 0);
});

test("any step out of the offseason stops it", async () => {
  const f = await started();
  f.sync((d) => { d.season.stage = 0; f.sign(201, 1); });
  await f.run();
  assert.ok(f.state().closed);
  assert.equal(f.signings().length, 0);
});

test("every mark the draft feature leaves for this offseason's class counts, and none from the last one", () => {
  const marks = (year: number): DraftState[] => [
    { lastYear: year }, { last: { year, teams: 1, at: "2029-01-01" } }, { held: { year, ea: 2029 } },
    { recap: { ea: 2029, todo: [], posts: {}, apart: year } }, { year, recap: { ea: 2029, todo: [], posts: {} } },
  ];
  const f = frenzyWorld();
  for (const ds of marks(2029)) assert.equal(frenzyOver(f.data, { season: 2028, base: 2028 }, ds), "draft", JSON.stringify(ds));
  for (const ds of marks(2028)) assert.equal(frenzyOver(f.data, { season: 2028, base: 2028 }, ds), null, JSON.stringify(ds));
});

test("a class that carries the season's own year is still seen by the draft feature's mark", async () => {
  // how build.ts labels it once last year's rookies are no longer at 0 years pro
  const f = frenzyWorld();
  f.w.lg.settings.draft = { year: 2029, base: 2028 };
  arrive(f.data);
  for (const p of f.data.players) if (p.draft.ea === 2029) p.draft.year = 2028;
  assert.match((await f.start()).message, /draft class is already in/);
});

// ---------- /draftsync ----------

test("/draftsync before the class leaves the Frenzy running; after it the channels stop, even with the rookies gone again", async () => {
  const f = frenzyWorld();
  await draftChannelsCmd("test", false, f.w.deps);
  await f.start();
  await runDraft("test", { from: "draftsync" }, f.w.deps);
  f.sync(() => f.sign(201, 1));
  await f.run();
  assert.equal(f.mentions(201), 1);
  draftClass(f);
  await runDraft("test", { from: "draftsync" }, f.w.deps);
  f.data.players = f.data.players.filter((p) => p.draft.ea !== 2029);
  await f.run();
  assert.ok(f.state().closed);
  f.sync(() => f.sign(202, 1));
  await f.run();
  assert.equal(f.mentions(202), 0);
});

test("/draftsync's class still being posted stops the Frenzy too", async () => {
  const f = await started();
  f.w.lg.settings.draft = { year: 2029, base: 2028, recap: { ea: 2029, todo: [1], posts: {} } };
  f.sync(() => f.sign(201, 1));
  await f.run();
  assert.ok(f.state().closed);
  assert.equal(f.mentions(201), 1);
  f.sync(() => f.sign(202, 1));
  await f.run();
  assert.equal(f.mentions(202), 0);
});

// ---------- /frenzysync again ----------

test("/frenzysync again the same offseason: new channels, the old deleted, nothing from before it", async () => {
  const f = await started();
  f.sync(() => f.sign(201, 1));
  await f.run();
  const old = [f.channel("free-agents")!.id, f.channel("fa-signings")!.id];
  assert.equal((await f.start(() => f.sign(202, 2))).ok, true);
  assert.equal(f.w.channels.filter((c) => c.type === 0).length, 2);
  assert.equal(f.w.channels.filter((c) => c.type === 4).length, 1);
  for (const id of old) assert.ok(!f.w.channels.some((c) => c.id === id));
  assert.equal(f.mentions(201), 0);
  assert.equal(f.mentions(202), 1);
  ok(f);
});

test("/frenzysync again after the draft, same offseason: refused, and last channels are left as they are", async () => {
  const f = await started();
  draftClass(f);
  await f.run();
  const before = JSON.stringify(f.w.channels);
  const r = await f.start();
  assert.equal(r.ok, false);
  assert.equal(JSON.stringify(f.w.channels), before);
});

test("/frenzysync next offseason starts over with the new pool", async () => {
  const f = await started();
  f.sync(() => f.sign(201, 1));
  await f.run();
  draftClass(f);
  await f.run();
  f.w.lg.settings.draft = { lastYear: 2029, base: 2029 };
  // a season goes by
  f.sync((d) => {
    d.season.year = 2029; d.season.stage = 0;
    for (const p of d.players) p.yearsPro += 1;
  });
  await f.run();
  f.sync((d) => { d.season.stage = 2; });
  const r = await f.start((d) => d.players.push(freeAgent(400, 99)));
  assert.equal(r.ok, true, r.message);
  assert.equal(f.state().closed, undefined);
  assert.equal(f.state().season, 2029);
  assert.equal(f.signings().length, 0);
  assert.match(f.board()[0].content, /WR 99/);
  ok(f);
  f.sync(() => f.sign(400, 1));
  await f.run();
  assert.equal(f.mentions(400), 1);
});

test("/frenzysync outside the offseason is closed", () => {
  const f = frenzyWorld();
  f.data.season.stage = 1;
  assert.match(frenzyClosed(f.data, null)!, /opens in the offseason/);
});

test("the pull didn't save: /frenzysync changes nothing", async () => {
  const f = await started();
  const before = JSON.stringify(f.w.channels);
  f.w.now += 30 * MIN;
  const r = await startFrenzy("test", { since: f.w.now, endsAt: f.w.now + 500_000 }, f.deps);
  assert.equal(r.ok, false);
  assert.match(r.message, /couldn't be read/);
  assert.equal(JSON.stringify(f.w.channels), before);
});

// ---------- making the channels fails ----------

for (const mode of ["403", "500", "timeout"] as const) {
  test(`a channel that can't be made (${mode}): the old channels stay, nothing half made is left`, async () => {
    const f = await started();
    const before = JSON.stringify(f.w.channels), state = JSON.stringify(f.state());
    f.w.fail((m, p, b) => m === "POST" && p.endsWith("/channels") && b.name === "fa-signings", mode, 2);
    const r = await f.start();
    assert.equal(r.ok, false);
    assert.equal(JSON.stringify(f.w.channels), before);
    assert.equal(JSON.stringify(f.state()), state);
  });
}

test("the new channels can't be saved: they are deleted again and the old ones stay", async () => {
  const f = await started();
  const before = JSON.stringify(f.w.channels);
  f.failSave = (next, was) => next.agentsId !== was?.agentsId;
  const r = await f.start();
  assert.equal(r.ok, false);
  assert.match(r.message, /weren't changed/);
  assert.equal(JSON.stringify(f.w.channels), before);
});

test("an old channel that can't be deleted is named", async () => {
  const f = await started();
  const old = f.channel("free-agents")!.id;
  f.failMessage("free-agents", "DELETE", "403");
  const r = await f.start();
  assert.equal(r.ok, true);
  assert.match(r.message, new RegExp(`<#${old}>: delete by hand`));
});

test("the league's own channels are refused a create without permissions, and an unlinked server", async () => {
  const f = frenzyWorld();
  f.w.fail((m, p, b) => m === "POST" && p.endsWith("/channels") && b.name === "free-agents", "403", 2);
  const r = await f.start();
  assert.equal(r.ok, false);
  assert.equal(f.w.channels.length, 0);
  f.w.lg.settings.discord = {};
  assert.match((await f.start()).message, /linked to a Discord server/);
});

// ---------- posting and editing the board fails ----------

for (const mode of ["403", "500", "timeout", "lost"] as const) {
  test(`a board post that fails (${mode}): the ranks below wait, and the next run finishes in order with no repeat`, async () => {
    const f = frenzyWorld();
    f.w.fail((m, _p, b) => m === "POST" && String(b.content).startsWith("#8 · "), mode, 1);
    const r = await f.start();
    assert.equal(r.ok, true);
    assert.equal(f.board().length, mode === "lost" ? 8 : 7);
    assert.equal(f.state().more, true);
    await f.run();
    ok(f);
    assert.equal(f.state().more, undefined);
  });
}

test("a post that sent but wasn't recorded is found, not sent again, even after its player moved", async () => {
  const f = frenzyWorld();
  f.w.fail((m, _p, b) => m === "POST" && String(b.content).startsWith("#8 · "), "lost", 1);
  await f.start();
  f.sync(() => f.sign(208, 1)); // the player in that lost post
  await f.run();
  ok(f);
  assert.equal(f.board().length, 50);
});

test("the look for a lost post failing posts nothing more", async () => {
  const f = frenzyWorld();
  f.w.fail((m, _p, b) => m === "POST" && String(b.content).startsWith("#8 · "), "lost", 1);
  await f.start();
  f.failMessage("free-agents", "GET", "500");
  await f.run();
  assert.equal(f.board().length, 8);
  await f.run();
  ok(f);
});

test("the slot recorded as claimed but not as posted (the save failed): found on the next run", async () => {
  const f = frenzyWorld();
  f.failSave = (next) => Boolean(next.slots["8"]?.id);
  await f.start();
  assert.equal(f.board().length, 8);
  f.failSave = null;
  await f.run();
  ok(f);
});

test("a claim that can't be saved sends nothing", async () => {
  const f = frenzyWorld();
  f.failSave = (next) => Boolean(next.slots["1"]?.pending);
  const r = await f.start();
  assert.equal(f.board().length, 0);
  assert.match(r.message, /Couldn't save the league's settings/);
  f.failSave = null;
  await f.run();
  ok(f);
});

for (const mode of ["403", "429", "500", "timeout", "lost"] as const) {
  test(`an edit that fails (${mode}) is done by the next run`, async () => {
    const f = await started();
    f.sync(() => f.sign(205, 1));
    f.failMessage("free-agents", "PATCH", mode, (b) => String(b.content).startsWith("#10 · "));
    await f.run();
    // a refusal for the channel or a rate limit stops there; anything else goes on to the rest
    const stops = mode === "403" || mode === "429";
    assert.match(f.board()[19].content, stops ? /WR 76/ : /WR 75/);
    assert.equal(f.state().more, true);
    await f.run();
    ok(f);
    assert.equal(f.mentions(205), 1);
  });
}

test("edits that keep failing stop after three", async () => {
  const f = await started();
  f.sync(() => f.sign(201, 1));
  f.failMessage("free-agents", "PATCH", "500", () => true, 99);
  await f.run();
  assert.equal(edits(f), 3);
});

test("an edit that worked but couldn't be recorded is just made again", async () => {
  const f = await started();
  f.sync(() => f.sign(249, 1));
  f.failSave = (next, was) => next.slots["49"]?.h !== was?.slots["49"]?.h;
  await f.run();
  f.failSave = null;
  await f.run();
  ok(f);
});

test("the time limit mid-board: the rest goes up on the next runs, once each", async () => {
  const f = frenzyWorld();
  f.drawMs = 12_000;
  await f.start();
  assert.ok(f.board().length < 50);
  assert.equal(f.state().more, true);
  await f.run();
  await f.run();
  await f.run();
  ok(f);
  assert.equal(f.state().more, undefined);
  // and mid-edit
  f.sync(() => f.sign(201, 1));
  await f.run(100_000);
  assert.ok(f.boardIsRight());
  for (let n = 0; n < 6; n++) await f.run();
  ok(f);
});

test("out of time before the signings: they go up next run", async () => {
  const f = await started();
  f.sync(() => f.sign(201, 1));
  await f.run(0);
  assert.equal(f.signings().length, 0);
  assert.equal(f.state().more, true);
  await f.run();
  assert.equal(f.mentions(201), 1);
});

// ---------- by hand ----------

test("the board channel deleted by hand: the signings still post, and the reply says to run /frenzysync", async () => {
  const f = await started();
  f.w.channels.splice(f.w.channels.indexOf(f.channel("free-agents")!), 1);
  f.sync(() => f.sign(201, 1));
  const r = await f.run();
  assert.match(r.notes.join(), /#free-agents isn't there any more/);
  assert.equal(f.mentions(201), 1);
  assert.equal((await f.start()).ok, true);
  ok(f);
});

test("the signings channel deleted by hand: the board still updates", async () => {
  const f = await started();
  f.w.channels.splice(f.w.channels.indexOf(f.channel("fa-signings")!), 1);
  f.sync(() => f.sign(201, 1));
  const r = await f.run();
  assert.match(r.notes.join(), /#fa-signings isn't there any more/);
  ok(f);
});

test("a board message deleted by hand is put back in its place", async () => {
  const f = await started();
  f.board().splice(9, 1); // #10
  f.sync(() => f.sign(205, 1));
  await f.run();
  ok(f);
});

test("a board message deleted by hand when taking down the ones below fails: finished next run", async () => {
  const f = await started();
  f.board().splice(9, 1);
  f.sync(() => f.sign(205, 1));
  f.failMessage("free-agents", "DELETE", "500", (_b, p) => p.endsWith(f.state().slots["30"].id!));
  await f.run();
  assert.equal(f.state().more, true);
  await f.run();
  ok(f);
});

test("taking down the board below a deleted message stops at the time limit and finishes later", async () => {
  const f = await started();
  f.board().splice(9, 1);
  f.sync(() => f.sign(205, 1));
  f.dcMs = 1_000;
  await f.run(20_000);
  assert.equal(f.state().more, true);
  assert.ok(f.w.calls.filter((c) => /^DELETE .*messages/.test(c)).length < 20);
  f.dcMs = 0;
  await f.run();
  ok(f);
});

test("an admin's own message is never taken for a lost post", async () => {
  const f = frenzyWorld();
  f.w.fail((m, _p, b) => m === "POST" && String(b.content).startsWith("#8 · "), "timeout", 1);
  await f.start();
  f.board().push({ id: "9999", content: "#8 · mine", timestamp: new Date(f.w.now).toISOString(), author: { id: "a1" } });
  await f.run();
  assert.equal(f.board().filter((m) => m.author.id !== "a1").length, 50);
});

test("a refused post is sent again without having to look for it", async () => {
  const f = frenzyWorld();
  f.w.fail((m, _p, b) => m === "POST" && String(b.content).startsWith("#8 · "), "403", 1);
  await f.start();
  f.failMessage("free-agents", "GET", "500", () => true, 99);
  await f.run();
  ok(f);
  f.sync(() => f.sign(201, 1));
  f.failMessage("fa-signings", "POST", "403");
  await f.run();
  f.failMessage("fa-signings", "GET", "500", () => true, 99);
  await f.run();
  assert.equal(f.mentions(201), 1);
});

test("a lost post for a spot nobody is left for is forgotten", async () => {
  const f = frenzyWorld();
  f.data.players = f.data.players.filter((p) => p.team !== 0 || p.id <= 203);
  f.w.fail((m, _p, b) => m === "POST" && String(b.content).startsWith("#3 · "), "timeout", 1);
  await f.start();
  f.sync(() => f.sign(203, 1));
  await f.run();
  assert.equal(f.board().length, 2);
  assert.equal(f.state().slots["3"], undefined);
});

test("signed again after a cut: a lost post isn't mistaken for the earlier signing's message", async () => {
  const f = await started();
  f.sync(() => f.sign(201, 1));
  await f.run();
  f.sync(() => f.cut(201));
  f.sync(() => f.sign(201, 2));
  f.failMessage("fa-signings", "POST", "timeout");
  await f.run();
  await f.run();
  assert.equal(f.mentions(201), 2);
});

// ---------- posting the signings fails ----------

for (const mode of ["403", "404", "500", "timeout", "lost"] as const) {
  test(`a signings post that fails (${mode}) goes up on the next run, once, and the board isn't held back`, async () => {
    const f = await started();
    f.sync(() => f.sign(201, 1));
    f.failMessage("fa-signings", "POST", mode);
    await f.run();
    ok(f);
    assert.equal(f.state().more, true);
    f.sync(() => f.sign(202, 1));
    await f.run();
    assert.equal(f.mentions(201), 1);
    assert.equal(f.mentions(202), 1);
    ok(f);
  });
}

test("a signings post that sent but whose save failed is found, not sent again", async () => {
  const f = await started();
  f.sync(() => f.sign(201, 1));
  f.failSave = (next) => next.signed.ids?.includes(201) === true;
  await f.run();
  assert.equal(f.mentions(201), 1);
  f.failSave = null;
  await f.run();
  assert.equal(f.mentions(201), 1);
});

test("a signings claim that can't be saved sends nothing", async () => {
  const f = await started();
  f.sync(() => f.sign(201, 1));
  f.failSave = (next) => Boolean(next.signed.pending);
  await f.run();
  assert.equal(f.signings().length, 0);
  f.failSave = null;
  await f.run();
  assert.equal(f.mentions(201), 1);
});

test("the log or the data can't be read: nothing of that goes out, and it does later", async () => {
  const f = await started();
  f.sync(() => f.sign(201, 1));
  f.historyFails = true;
  const r = await f.run();
  assert.match(r.notes.join(), /transaction log/);
  assert.equal(f.signings().length, 0);
  ok(f); // the board doesn't need the log
  f.historyFails = false;
  f.dataFails = true;
  await f.run();
  assert.equal(f.signings().length, 0);
  f.dataFails = false;
  await f.run();
  assert.equal(f.mentions(201), 1);
});

// ---------- the count in the reply ----------

test("the posted count can't be read after the channels are made: still ok, and no second /frenzysync is asked for", async () => {
  const f = frenzyWorld();
  const read = f.deps.league;
  f.deps.league = async (slug) => {
    if (f.w.channel("free-agents") && f.board().length === 50) throw new Error("db down");
    return read(slug);
  };
  const r = await f.start();
  assert.equal(r.ok, true, r.message);
  assert.match(r.message, /Frenzy is on/);
  assert.match(r.message, /couldn't be read.*Don't run `\/frenzysync` again/);
  assert.doesNotMatch(r.message, /Something went wrong/);
  ok(f);
});

// ---------- the cards ----------

test("a card that can't be drawn: the line goes up with his name, and the card follows", async () => {
  const f = frenzyWorld();
  f.noCard.add(203);
  const r = await f.start();
  assert.match(r.message, /Couldn't draw some of the cards/);
  assert.match(f.board()[2].content, /^#3 · Free Agent203 · WR 93/);
  assert.equal(f.board()[2].files, undefined);
  assert.equal(f.board().length, 50);
  assert.equal(f.state().more, true);
  // still not drawable: nothing is edited
  await f.run();
  assert.equal(edits(f), 0);
  f.noCard.clear();
  await f.run();
  ok(f);
  assert.equal(f.state().more, undefined);
});

test("an edit whose card can't be drawn clears the old player's picture", async () => {
  const f = await started();
  f.noCard.add(202);
  f.sync(() => f.sign(201, 1));
  await f.run();
  assert.equal(f.board()[0].files, undefined);
  assert.match(f.board()[0].content, /Agent202/);
});

test("a card that never finishes drawing is given up on", async (t) => {
  const f = await started();
  f.deps.draw = () => new Promise(() => {});
  f.sync(() => { f.player(250).age = 30; });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let done = false;
  const run = f.run().then((r) => { done = true; return r; });
  for (let n = 0; n < 200 && !done; n++) {
    await new Promise((r) => setImmediate(r));
    t.mock.timers.tick(5_000);
  }
  assert.ok(done);
  assert.match((await run).notes.join(), /Couldn't draw/);
});

// ---------- one run at a time, another server, remove ----------

test("while another run holds the channels, the worker's call leaves them and /frenzysync waits", async () => {
  const f = await started();
  f.sync(() => f.sign(201, 1));
  f.w.busy = true;
  const r = await f.run();
  assert.equal(r.busy, true);
  assert.equal(f.signings().length, 0);
  const wait = f.deps.wait;
  f.deps.wait = async (ms) => { f.w.busy = false; await wait(ms); };
  f.w.busy = true;
  assert.equal((await f.start()).ok, true);
  f.w.busy = true;
  f.deps.wait = wait;
  assert.match((await f.start()).message, /being updated right now/);
});

test("the server was linked elsewhere: nothing is sent to the old channels, and /frenzysync makes new ones without deleting them", async () => {
  const f = await started();
  f.w.lg.settings.discord = { guildId: "910000" };
  const before = f.w.calls.length;
  f.sync(() => f.sign(201, 1));
  await f.run();
  assert.equal(f.w.calls.length, before);
  assert.match(await removeFrenzy("test", f.deps), /aren't set up/);
  await f.start();
  assert.ok(!f.w.calls.slice(before).some((c) => c.startsWith("DELETE")));
  assert.equal(f.state().guildId, "910000");
});

test("nothing is done for a league that never ran /frenzysync", async () => {
  const f = frenzyWorld();
  await f.run();
  assert.equal(f.w.calls.length, 0);
});

test("Remove deletes the channels and the category it made, and stops posting", async () => {
  const f = await started();
  assert.match(await removeFrenzy("test", f.deps), /removed/);
  assert.equal(f.w.channels.length, 0);
  assert.equal(f.state(), undefined);
  f.sync(() => f.sign(201, 1));
  await runFrenzy("test", { endsAt: f.w.now + 240_000 }, f.deps);
  assert.equal(f.w.channels.length, 0);
  assert.match(await removeFrenzy("test", f.deps), /aren't set up/);
});

test("Remove keeps a category that was there before, or that has someone's own channel", async () => {
  const f = frenzyWorld();
  f.w.channels.push({ id: "1", name: "free agency frenzy", type: 4, messages: [] });
  await f.start();
  await removeFrenzy("test", f.deps);
  assert.deepEqual(f.w.channels.map((c) => c.id), ["1"]);

  const g = await started();
  const cat = g.w.channels.find((c) => c.type === 4)!;
  g.w.channels.push({ id: "2", name: "chat", type: 0, parent_id: cat.id, messages: [] });
  await removeFrenzy("test", g.deps);
  assert.deepEqual(g.w.channels.map((c) => c.id), [cat.id, "2"]);
});

// ---------- the command ----------

const ADMIN = { guild_id: GUILD, member: { roles: [], user: { id: "a1", username: "boss" } } };
/** The command's outside world: `after` is what Madden has by the time the pull is done. */
function cmd(f: Frenzy, o: { admin?: boolean; runs?: SyncRun[]; asked?: SyncRequest; after?: () => void; during?: () => Promise<void>; result?: string; unfinished?: boolean } = {}) {
  const requests: { minGapMs: number; mode: string; by: string }[] = [];
  const deps: FrenzySyncDeps = {
    frenzy: f.deps,
    isAdmin: async () => o.admin !== false,
    siteUser: async () => null,
    latest: async () => o.runs?.[0] ?? null,
    request: async (_slug, opts) => { requests.push(opts); return o.asked ?? { started: true }; },
    waitFor: async () => {
      f.w.now += 4 * MIN;
      if (o.unfinished) return null;
      if (o.result !== "failed") f.sync(o.after, 0);
      await o.during?.();
      return { started_at: new Date(f.w.now - 4 * MIN).toISOString(), finished_at: new Date(f.w.now).toISOString(), result: o.result ?? "synced" };
    },
  };
  const send = (remove = false) => frenzySyncCmd(ADMIN, f.w.lg, "https://example.test", remove, deps);
  const channels = (remove = false) => frenzyChannelsCmd(ADMIN, f.w.lg, remove, deps);
  return { send, channels, requests };
}
const refused = async (m: Promise<{ content?: string; followUp?: unknown }>) => {
  const r = await m;
  assert.equal(r.followUp, undefined);
  return r.content!;
};

test("/frenzysync: pulls, then fills the channels and says so", async () => {
  const f = frenzyWorld();
  const c = cmd(f, { after: () => f.sign(201, 1) });
  const m = await c.send();
  assert.match(m.content!, /Frenzy sync started by boss/);
  assert.equal(f.w.channels.length, 0);
  assert.match((await m.followUp!())!.content!, /Frenzy is on: <#\d+>[\s\S]*\n50 free agents posted/);
  assert.deepEqual(c.requests.map((r) => [r.minGapMs, r.mode, r.by]), [[DRAFT_SYNC_GAP_MS, "full", "discord:a1"]]);
  assert.equal(f.mentions(201), 1);
  ok(f);
});

test("/frenzysync is an admin's, and Remove too", async () => {
  const f = await started();
  const c = cmd(f, { admin: false });
  assert.match(await refused(c.send()), /admin/);
  assert.match(await refused(c.send(true)), /admin/);
  assert.equal(c.requests.length, 0);
  assert.equal(f.w.channels.filter((x) => x.type === 0).length, 2);
  assert.match(await refused(cmd(f).send(true)), /removed/);
});

test("/frenzysync is refused outside the offseason, once the class is in, and while a sync runs", async () => {
  const f = frenzyWorld();
  f.data.season.stage = 1;
  const a = cmd(f);
  assert.match(await refused(a.send()), /opens in the offseason/);
  f.data.season.stage = 2;
  const b = cmd(f, { runs: [{ started_at: new Date(f.w.now - 5 * MIN).toISOString(), finished_at: null, result: null }] });
  assert.match(await refused(b.send()), /already running/);
  arrive(f.data);
  const c = cmd(f);
  assert.match(await refused(c.send()), /draft class is already in/);
  assert.equal(a.requests.length + b.requests.length + c.requests.length, 0);
});

test("/frenzysync says what stopped the pull, and changes nothing", async () => {
  const f = await started();
  const before = JSON.stringify(f.w.channels);
  assert.match(await refused(cmd(f, { asked: { started: false, reason: "recent" } }).send()), /less than 2 minutes ago/);
  assert.match(await refused(cmd(f, { asked: { started: false, reason: "not-configured" } }).send()), /isn't set up/);
  assert.match(await refused(cmd(f, { asked: { started: false, reason: "failed" } }).send()), /Couldn't start/);
  assert.match((await (await cmd(f, { result: "failed" }).send()).followUp!())!.content!, /sync failed.*weren't changed/);
  assert.match((await (await cmd(f, { unfinished: true }).send()).followUp!())!.content!, /Still running/);
  assert.equal(JSON.stringify(f.w.channels), before);
});

test("the class arrives in /frenzysync's own pull: the channels aren't made", async () => {
  const f = frenzyWorld();
  const m = await cmd(f, { after: () => arrive(f.data) }).send();
  assert.match((await m.followUp!())!.content!, /draft class is already in/);
  assert.equal(f.w.channels.length, 0);
});

test("a long pull leaves little time: what's left goes up with the next sync", async () => {
  const f = frenzyWorld();
  const c = cmd(f);
  const m = await c.send();
  f.drawMs = 3_000;
  f.w.now += 4 * MIN; // on top of the fake wait's 4 minutes
  const text = (await m.followUp!())!.content!;
  const posted = f.board().length;
  assert.ok(posted > 0 && posted < 50, String(posted));
  assert.match(text, new RegExp(`${posted} of 50 free agents are posted so far`));
  // it stops 520 s after the command (plus the card in hand), ahead of the route's 570 s "took too long" note
  assert.ok(f.w.now <= START_NOW + 523_000, String(f.w.now - START_NOW));
  await f.run();
  ok(f);
});

// ---------- the old channels while /frenzysync runs again ----------

test("/frenzysync again: the worker's call for its own pull leaves the old channels, and the new ones are filled", async () => {
  const f = await started();
  const old = f.channel("free-agents")!.id;
  let seen: { busy?: boolean; sends: number } | undefined;
  const c = cmd(f, {
    after: () => f.sign(201, 1),
    during: async () => {
      const before = f.sends().length;
      const r = await f.run();
      seen = { busy: r.busy, sends: f.sends().length - before };
    },
  });
  const m = await c.send();
  assert.ok(f.state().starting);
  assert.match((await m.followUp!())!.content!, /50 free agents posted/);
  assert.deepEqual(seen, { busy: true, sends: 0 });
  assert.notEqual(f.channel("free-agents")!.id, old);
  assert.equal(f.state().starting, undefined);
  ok(f);
});

test("a run that is drawing the old board when /frenzysync starts stops after its slot", async () => {
  const f = await started();
  f.sync((d) => { for (const p of d.players) if (p.team === 0) p.age++; });
  const draw = f.deps.draw;
  let m: Awaited<ReturnType<ReturnType<typeof cmd>["send"]>> | undefined;
  f.deps.draw = async (slug, d, p) => {
    m ??= await cmd(f).send();
    return draw(slug, d, p);
  };
  await f.run();
  assert.ok(m?.followUp);
  assert.equal(edits(f), 1);
  assert.equal(f.state().more, true);
});

for (const [what, o, says] of [["failed", { result: "failed" }, /sync failed/], ["still running", { unfinished: true }, /Still running/]] as const) {
  test(`/frenzysync's pull ${what}: the old channels are released, and brought up to date on the next check`, async () => {
    const f = await started();
    f.sync(() => f.sign(201, 1));
    const m = await cmd(f, o).send();
    assert.equal((await f.run()).busy, true);
    assert.match((await m.followUp!())!.content!, says);
    assert.equal(f.state().starting, undefined);
    assert.equal(f.state().more, true);
    await f.run();
    assert.equal(f.mentions(201), 1);
    ok(f);
  });
}

test("/frenzysync pulls but can't make the new channels: the old ones are released for the next check", async () => {
  const f = await started();
  const dc = f.deps.dc;
  f.deps.dc = async (method, path, body, files) => method === "POST" && path.endsWith("/channels") ? { ok: false, status: 500, data: null } : dc(method, path, body, files);
  const m = await cmd(f, { after: () => f.sign(201, 1) }).send();
  const sends = f.sends().length;
  assert.match((await m.followUp!())!.content!, /couldn't make/);
  assert.equal(f.sends().length, sends, "the command doesn't redraw the old board");
  assert.equal(f.state().starting, undefined);
  assert.equal(f.state().more, true);
  await f.run();
  assert.equal(f.mentions(201), 1);
  ok(f);
});

test("/frenzysync's own pull brings the class: the old channels get the last signings, bounded by that pull", async () => {
  const f = await started();
  const m = await cmd(f, { after: () => { f.sign(201, 1); arrive(f.data); } }).send();
  // the class wasn't in when the command was run, and is by the time it has pulled
  const board = f.board().map((x) => x.content);
  assert.match((await m.followUp!())!.content!, /draft class is already in/);
  assert.equal(f.mentions(201), 1);
  assert.ok(f.state().closed);
  assert.deepEqual(f.board().map((x) => x.content), board);
  f.sync(() => f.sign(202, 1));
  await f.run();
  assert.equal(f.mentions(202), 0);
});

test("a /frenzysync that dies doesn't hold the channels for more than a few minutes", async () => {
  const f = await started();
  const m = await cmd(f).send();
  assert.ok(m.followUp);
  f.sync(() => f.sign(201, 1), 10 * MIN);
  assert.equal((await f.run()).busy, true);
  f.w.now += MIN;
  await f.run();
  assert.equal(f.mentions(201), 1);
});

// ---------- the worker's call ----------

test("the sync's route refuses a call the worker didn't sign", async () => {
  const was = process.env.EA_TOKEN_KEY;
  process.env.EA_TOKEN_KEY = "test-key";
  try {
    const { POST } = await import("../src/app/api/leagues/[slug]/discord/frenzy/route");
    const res = await POST(new Request("https://example.test/x", { method: "POST" }), { params: Promise.resolve({ slug: "test" }) });
    assert.equal(res.status, 401);
  } finally {
    if (was === undefined) delete process.env.EA_TOKEN_KEY; else process.env.EA_TOKEN_KEY = was;
  }
});

test("the worker calls it last, after the run is finished, and on a check with nothing new only when a run left work; a failure only logs", () => {
  // the worker runs on import, so its source is read
  const worker = readFileSync("worker/sync-all.ts", "utf8").replace(/\r\n/g, "\n");
  // after the run is marked finished: /sync, /draftsync and /frenzysync wait on that, and the cards take minutes
  assert.match(worker, /if \(built\) await refreshDraft\(lg, log, clock\);\n  const result = await finish\([^\n]*\n(?:  \/\/[^\n]*\n)?  if \(built\) await refreshFrenzy\(lg, log, clock\);\n  return result;/);
  assert.match(worker, /const unchanged = await finish\("unchanged", syncKey\);\n    await refreshFrenzy\(lg, log, clock, true\);[^\n]*\n    return unchanged;/);
  const call = worker.slice(worker.indexOf("async function refreshFrenzy"), worker.indexOf("async function refreshGameChannels"));
  assert.match(call, /try \{\n    const st = lg\.settings\?\.frenzy;\n    if \(!st \|\| st\.closed \|\| \(onlyLeft && !st\.more\)/);
  assert.match(call, /\} catch \(e\) \{\n    log\(/);
});

// ---------- /frenzychannels: the channels ahead of time ----------

const NAMES = ["free-agents", "fa-signings"] as const;
const chanIds = (f: Frenzy) => NAMES.map((n) => f.channel(n)?.id);
/** The messages in both channels. */
const texts = (f: Frenzy) => NAMES.map((n) => f.w.messages(n).map((m) => m.content));
const NOTES = [[SETUP_NOTE], [SETUP_NOTE]];
/** Calls that make or delete a channel. */
const channelChanges = (calls: string[]) => calls.filter((c) => /^POST \/guilds\/\d+\/channels$|^DELETE \/channels\/\d+$/.test(c));
async function setUp() {
  const f = frenzyWorld();
  assert.match(await f.setUp(), /is set up: <#\d+> and <#\d+>/);
  return f;
}
/** The empty channels, filled by /frenzysync in the same place. */
async function fills(f: Frenzy) {
  const ids = chanIds(f), calls = f.w.calls.length;
  const r = await f.start(() => f.sign(201, 1));
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(chanIds(f), ids);
  assert.deepEqual(channelChanges(f.w.calls.slice(calls)), []);
  assert.ok(!f.signedText().includes(SETUP_NOTE));
  assert.equal(f.mentions(201), 1);
  ok(f);
  assert.equal(f.state().waiting, undefined);
  assert.equal(f.state().note, undefined);
  assert.equal(f.state().more, undefined);
  return r;
}

test("/frenzychannels, at any time of year: the category, two bot-only channels with a note, and nothing pulled", async () => {
  const f = frenzyWorld();
  f.data.season.stage = 1;
  arrive(f.data);
  const c = cmd(f);
  const m = await c.channels();
  assert.equal(m.flags, 64);
  assert.equal(c.requests.length, 0);
  const cat = f.w.channels.find((x) => x.type === 4 && x.name === "Free Agency Frenzy")!;
  for (const name of NAMES) {
    const ch = f.channel(name)!;
    assert.equal(ch.parent_id, cat.id);
    assert.ok(BigInt(ch.permission_overwrites!.find((o) => o.id === GUILD)!.deny) & SEND_BIT, name);
  }
  assert.deepEqual(texts(f), NOTES);
  assert.match(SETUP_NOTE, /fills when an admin runs `\/frenzysync` as free agency starts/);
  assert.deepEqual(
    { waiting: f.state().waiting, from: f.state().from, slots: f.state().slots, signed: f.state().signed, more: f.state().more },
    { waiting: true, from: "", slots: {}, signed: {}, more: undefined },
  );
});

test("/frenzychannels, then /frenzysync: the same channels are filled and the notes are gone", async () => {
  const f = await setUp();
  const r = await fills(f);
  assert.match(r.message, /Frenzy is on[\s\S]*\n50 free agents posted/);
  assert.equal(f.w.channels.length, 3);
  // and from then on it is an ordinary Frenzy: a second /frenzysync starts over in new channels
  const ids = chanIds(f);
  assert.equal((await f.start()).ok, true);
  assert.ok(chanIds(f).every((id) => !ids.includes(id)));
  assert.equal(f.w.channels.length, 3);
});

test("/frenzychannels, then the command /frenzysync itself: its pull, then the same channels filled", async () => {
  const f = await setUp();
  const ids = chanIds(f);
  const m = await cmd(f, { after: () => f.sign(201, 1), during: async () => { assert.equal((await f.run()).notes.length, 0); } }).send();
  assert.match((await m.followUp!())!.content!, /Frenzy is on/);
  assert.deepEqual(chanIds(f), ids);
  assert.equal(f.mentions(201), 1);
  ok(f);
});

test("/frenzychannels while /frenzysync is still pulling: its channels are the ones filled", async () => {
  const f = frenzyWorld();
  const m = await cmd(f, { during: async () => { await f.setUp(); } }).send();
  assert.match((await m.followUp!())!.content!, /Frenzy is on/);
  assert.equal(f.w.channels.filter((c) => c.type === 0).length, 2);
  assert.ok(!f.signedText().includes(SETUP_NOTE));
  ok(f);
});

test("/frenzychannels, then worker syncs: nothing is sent, saved or locked, in or out of the offseason", async () => {
  const f = await setUp();
  const calls = f.w.calls.length, state = JSON.stringify(f.state());
  let locked = 0;
  const lock = f.deps.lock;
  f.deps.lock = (...a) => { locked++; return lock(...a); };
  f.sync(() => f.sign(201, 1));
  assert.deepEqual(await f.run(), { notes: [], failed: false });
  f.sync((d) => arrive(d));
  await f.run();
  f.sync((d) => { d.season.stage = 0; });
  await f.run();
  assert.equal(f.w.calls.length, calls);
  assert.equal(JSON.stringify(f.state()), state);
  assert.equal(locked, 0);
});

test("a worker call that was waiting while the channels were removed and set up again does nothing", async () => {
  const f = await started();
  f.sync(() => f.sign(201, 1));
  const lock = f.deps.lock;
  let calls = 0, state = "";
  f.deps.lock = async (_id, _busy, fn) => {
    f.deps.lock = lock;
    await removeFrenzy("test", f.deps);
    await f.setUp();
    calls = f.w.calls.length;
    state = JSON.stringify(f.state());
    return fn();
  };
  await f.run();
  assert.equal(f.w.calls.length, calls);
  assert.deepEqual(texts(f), NOTES);
  assert.equal(JSON.stringify(f.state()), state);
});

test("/frenzychannels twice: the second changes nothing and names them", async () => {
  const f = await setUp();
  const before = JSON.stringify(f.w.channels), state = JSON.stringify(f.state()), calls = f.w.calls.length;
  const [a, s] = chanIds(f);
  const r = await f.setUp();
  assert.ok(r.includes(`already exist: <#${a}> and <#${s}>. Nothing was changed. \`/frenzysync\` fills them`), r);
  assert.equal(JSON.stringify(f.w.channels), before);
  assert.equal(JSON.stringify(f.state()), state);
  assert.ok(f.w.calls.slice(calls).every((c) => c.startsWith("GET ")));
});

test("/frenzychannels while free agency is on: nothing changes and it warns not to run /frenzysync", async () => {
  const f = await started();
  const before = JSON.stringify(f.w.channels), state = JSON.stringify(f.state());
  const r = await f.setUp();
  assert.match(r, /already exist.*Free agency is on: they update after each sync until the draft class is in\. Don't run `\/frenzysync` now: it would wipe them and start over\./);
  assert.doesNotMatch(r, /wipes them and fills them again/);
  assert.equal(JSON.stringify(f.w.channels), before);
  assert.equal(JSON.stringify(f.state()), state);
});

test("/frenzychannels with last year's filled channels: left as they are, and /frenzysync still wipes them", async () => {
  const f = await started();
  draftClass(f);
  await f.run();
  const before = JSON.stringify(f.w.channels), state = JSON.stringify(f.state());
  assert.match(await f.setUp(), /already exist.*`\/frenzysync` wipes them and fills them again when free agency starts/);
  assert.equal(JSON.stringify(f.w.channels), before);
  assert.equal(JSON.stringify(f.state()), state);
});

test("/frenzychannels with one channel deleted by hand: nothing changed, and how to set up both", async () => {
  const f = await setUp();
  f.w.channels.splice(f.w.channels.indexOf(f.channel("fa-signings")!), 1);
  const left = f.channel("free-agents")!.id, before = JSON.stringify(f.w.channels), state = JSON.stringify(f.state());
  const r = await f.setUp();
  assert.ok(r.startsWith(`Only <#${left}> of the two`), r);
  assert.match(r, /action:Remove/);
  assert.equal(JSON.stringify(f.w.channels), before);
  assert.equal(JSON.stringify(f.state()), state);
});

test("/frenzychannels with both deleted by hand makes them again, in the category it made before", async () => {
  const f = await setUp();
  const cat = f.w.channels.find((c) => c.type === 4)!.id;
  f.w.channels = f.w.channels.filter((c) => c.type === 4);
  assert.match(await f.setUp(), /is set up/);
  assert.deepEqual(texts(f), NOTES);
  assert.equal(f.w.channels.filter((c) => c.type === 4).length, 1);
  assert.equal(f.state().categoryId, cat);
  await removeFrenzy("test", f.deps);
  assert.equal(f.w.channels.length, 0);
});

for (const gone of [["free-agents"], ["fa-signings"], ["free-agents", "fa-signings"]] as const) {
  test(`/frenzychannels, ${gone.join(" and ")} deleted by hand, then /frenzysync: new channels, as usual`, async () => {
    const f = await setUp();
    const ids = chanIds(f);
    for (const name of gone) f.w.channels.splice(f.w.channels.indexOf(f.channel(name)!), 1);
    const r = await f.start();
    assert.equal(r.ok, true, r.message);
    assert.equal(f.w.channels.length, 3);
    assert.ok(chanIds(f).every((id) => !ids.includes(id)));
    assert.ok(!f.signedText().includes(SETUP_NOTE));
    ok(f);
  });
}

test("the empty channels were moved out of their category and it was deleted: still the ones filled", async () => {
  const f = await setUp();
  f.w.channels = f.w.channels.filter((c) => c.type === 0);
  for (const c of f.w.channels) delete c.parent_id;
  await fills(f);
  assert.equal(f.w.channels.length, 2);
});

test("Remove works from either command, on empty channels", async () => {
  for (const which of ["channels", "send"] as const) {
    const f = await setUp();
    assert.match((await cmd(f)[which](true)).content!, /removed/);
    assert.equal(f.w.channels.length, 0);
    assert.equal(f.state(), undefined);
  }
});

test("/frenzychannels action:Remove removes filled channels too, and keeps a category that was there before", async () => {
  const f = await started();
  assert.match((await cmd(f).channels(true)).content!, /removed/);
  assert.equal(f.w.channels.length, 0);

  const g = frenzyWorld();
  g.w.channels.push({ id: "1", name: "Free agency frenzy", type: 4, messages: [] });
  await g.setUp();
  assert.equal(g.channel("free-agents")!.parent_id, "1");
  await fills(g);
  await cmd(g).channels(true);
  assert.deepEqual(g.w.channels.map((c) => c.id), ["1"]);
});

test("the filled channels keep knowing the category is the bot's, so Remove deletes it", async () => {
  const f = await setUp();
  await fills(f);
  await removeFrenzy("test", f.deps);
  assert.equal(f.w.channels.length, 0);
});

test("/frenzychannels is an admin's, and Remove too", async () => {
  const f = frenzyWorld();
  const c = cmd(f, { admin: false });
  assert.match((await c.channels()).content!, /admin/);
  assert.equal(f.w.channels.length, 0);
  await f.setUp();
  assert.match((await c.channels(true)).content!, /admin/);
  assert.equal(f.w.channels.length, 3);
});

// ---------- /frenzysync failing after /frenzychannels ----------

const failing: [string, Parameters<typeof cmd>[1] & {}, RegExp, ((f: Frenzy) => void)?][] = [
  ["the pull fails", { result: "failed" }, /sync failed/],
  ["the pull is still running", { unfinished: true }, /Still running/],
  ["the pull brings the draft class", {}, /draft class is already in/, (f) => arrive(f.data)],
  ["the new data can't be read", {}, /couldn't be read/],
];
for (const [what, o, says, after] of failing) {
  test(`/frenzychannels, then /frenzysync where ${what}: the empty channels stay as they were`, async () => {
    const f = await setUp();
    const before = JSON.stringify(f.w.channels), state = JSON.stringify(f.state());
    const m = await cmd(f, { ...o, after: after && (() => after(f)), during: async () => { if (what.startsWith("the new data")) f.dataFails = true; } }).send();
    assert.match((await m.followUp!())!.content!, says);
    assert.equal(JSON.stringify(f.w.channels), before);
    // an unfinished pull lets go like a failed one: nothing is left for the worker either way
    assert.equal(JSON.stringify(f.state()), state);
  });
}

test("the draft class is in before /frenzysync is run: refused, and the empty channels stay", async () => {
  const f = await setUp();
  arrive(f.data);
  const before = JSON.stringify(f.w.channels), state = JSON.stringify(f.state());
  assert.match(await refused(cmd(f).send()), /draft class is already in/);
  assert.equal(JSON.stringify(f.w.channels), before);
  assert.equal(JSON.stringify(f.state()), state);
});

test("the filled channels can't be saved: the empty ones and their notes are left, and the next try fills them", async () => {
  const f = await setUp();
  const before = JSON.stringify(f.w.channels);
  f.failSave = (next) => !next.waiting && !next.starting;
  const r = await f.start();
  assert.equal(r.ok, false);
  assert.match(r.message, /weren't changed/);
  assert.equal(JSON.stringify(f.w.channels), before);
  assert.equal(f.state().waiting, true);
  f.failSave = null;
  await fills(f);
});

// ---------- the note ----------

for (const mode of ["403", "500", "timeout", "lost"] as const) {
  test(`a note post that fails (${mode}): said, never sent again, and gone once /frenzysync fills the channels`, async () => {
    const f = frenzyWorld();
    f.w.fail((m, p, b) => m === "POST" && p.endsWith("/messages") && b.content === SETUP_NOTE, mode, 1);
    const r = await f.setUp();
    const [a] = chanIds(f);
    assert.ok(r.includes(`may not have been posted in <#${a}>.`), r);
    assert.equal(f.board().length, mode === "lost" ? 1 : 0);
    assert.equal(f.signings().length, 1);
    await f.setUp();
    await f.run();
    assert.equal(f.board().length, mode === "lost" ? 1 : 0);
    await fills(f);
  });
}

for (const [method, mode] of [["GET", "500"], ["GET", "timeout"], ["DELETE", "403"], ["DELETE", "500"], ["DELETE", "timeout"]] as const) {
  test(`taking a note down fails (${method} ${mode}): the channels still fill, and the next run takes it down`, async () => {
    const f = await setUp();
    f.failMessage("free-agents", method, mode);
    const r = await f.start();
    assert.equal(r.ok, true, r.message);
    // the note is not a board slot or a signing
    assert.equal(f.board().length, 51);
    assert.equal(f.board()[0].content, SETUP_NOTE);
    assert.match(r.message, method === "GET" ? /Couldn't check what was already posted in #free-agents/ : /Couldn't delete the setup note in #free-agents/);
    assert.equal(Object.keys(f.state().slots).length, 50);
    assert.deepEqual([f.state().note, f.state().more], [true, true]);
    await f.run();
    ok(f);
    assert.deepEqual([f.state().note, f.state().more], [undefined, undefined]);
  });
}

test("a note already deleted by hand, or as it is being taken down, is nothing to retry", async () => {
  const f = await setUp();
  f.signings().splice(0, 1);
  f.failMessage("free-agents", "DELETE", "404");
  const r = await f.start();
  assert.doesNotMatch(r.message, /setup note/);
  assert.equal(f.state().note, undefined);
});

test("an admin's own message with the note's words is left alone", async () => {
  const f = await setUp();
  f.signings().push({ id: "9999", content: SETUP_NOTE, timestamp: new Date(f.w.now).toISOString(), author: { id: "a1" } });
  await f.start();
  assert.deepEqual(f.signings().map((m) => m.id), ["9999"]);
});

// ---------- /frenzychannels failing ----------

for (const mode of ["403", "500", "timeout"] as const) {
  test(`/frenzychannels can't make a channel (${mode}): nothing half made is left`, async () => {
    const f = frenzyWorld();
    f.w.fail((m, p, b) => m === "POST" && p.endsWith("/channels") && b.name === "fa-signings", mode, 2);
    assert.match(await f.setUp(), /I couldn't make #fa-signings.*Run `\/frenzychannels` again/);
    assert.equal(f.w.channels.length, 0);
    assert.equal(f.state(), undefined);
  });
}

test("/frenzychannels can't save: the channels are deleted again", async () => {
  const f = frenzyWorld();
  f.failSave = () => true;
  assert.match(await f.setUp(), /weren't made/);
  assert.equal(f.w.channels.length, 0);
});

test("/frenzychannels without the channel list, a link, or the lock changes nothing", async () => {
  const f = frenzyWorld();
  f.w.fail((m, p) => m === "GET" && p.endsWith("/channels"), "500", 1);
  assert.match(await f.setUp(), /couldn't list the server's channels/);
  f.w.busy = true;
  assert.match(await f.setUp(), /being updated right now/);
  f.w.busy = false;
  f.w.lg.settings.discord = {};
  assert.match(await f.setUp(), /linked to a Discord server/);
  assert.equal(f.w.channels.length, 0);
  assert.equal(f.state(), undefined);
});

test("channels set up for another server are ignored: this one gets its own", async () => {
  const f = await setUp();
  f.w.lg.settings.discord = { guildId: "910000" };
  const calls = f.w.calls.length;
  assert.match(await f.setUp(), /is set up/);
  assert.equal(f.state().guildId, "910000");
  assert.ok(!f.w.calls.slice(calls).some((c) => c.startsWith("DELETE")));

  const g = await setUp();
  g.w.lg.settings.discord = { guildId: "910000" };
  assert.equal((await g.start()).ok, true);
  assert.equal(g.w.channels.filter((c) => c.type === 0).length, 4);
});

test("/frenzychannels is registered, private, and in /help", () => {
  const c = (COMMANDS as { name: string; description: string; options?: { choices?: { value: string }[] }[] }[]).find((x) => x.name === "frenzychannels")!;
  assert.ok(c.description.startsWith("Admins:") && c.description.length <= 100);
  assert.deepEqual(c.options![0].choices!.map((x) => x.value), ["remove"]);
  assert.match(readFileSync("src/app/api/discord/interactions/route.ts", "utf8"), /const quiet = \[[^\]]*"frenzychannels"/);
  assert.match(readFileSync("src/lib/discord/handlers.ts", "utf8"), /frenzyChannelsCmd\(i, lg, remove\)/);
  const help = (o: { command?: string; topic?: string }) => JSON.stringify(helpReply(o));
  assert.match(help({ command: "frenzychannels" }), /Free Agency Frenzy/);
  assert.match(help({ topic: "setup" }), /`\/frenzychannels`/);
  assert.match(help({}), /\/frenzychannels/);
});
