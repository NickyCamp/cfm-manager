// A settings write that wasn't saved (leagueSettingsCore.updateSettings answered ok false) is never reported as done.
import { test } from "node:test";
import assert from "node:assert/strict";
import { discordWorld, smallLeague, type Row } from "./fixtures/discordWorld";
import { fakeLeagues, logged } from "./fakeLeagues";
import { saveSuspension } from "../src/lib/marketStore";
import { packChannelsCmd } from "../src/lib/discord/packChannels";
import { settingsRevAvailable, updateSettings, type SettingsResult } from "../src/lib/leagueSettingsCore";
import { recordTradePicks } from "../worker/tradePicks";
import { diffLeague } from "../src/lib/league/history";

const refused: SettingsResult = { ok: false, changed: false, settings: null, error: "write failed" };

// first in the file: a check that answered is remembered
test("one dropped settings_rev check is asked again before anything is refused", async () => {
  const db = fakeLeagues("retry");
  let failed = 0;
  db.hooks.fail = () => failed++ === 0;
  const { result, log } = await logged(() => settingsRevAvailable(db.client()));
  assert.equal(result, true);
  assert.equal(failed, 2);
  assert.equal(log, "");
});

test("a suspension that wasn't saved is an error, not a suspension", async () => {
  await assert.rejects(saveSuspension("l", 2027, 3, 101, "an admin", async () => refused), /settings couldn't be saved/);
  await assert.rejects(saveSuspension("l", 2027, 3, 101, null, async () => refused), /settings couldn't be saved/);
  await saveSuspension("l", 2027, 3, 101, "an admin", async () => ({ ok: true, changed: true, settings: {} }));
});

test("/packchannels says when it couldn't save, making them or removing them", async () => {
  const w = discordWorld();
  w.failSave(w.changes("packChannels"));
  assert.match(await packChannelsCmd(w.slug, false), /couldn't save it\. Run \/packchannels again/);
  assert.equal(w.settings().packChannels, undefined);
  w.db.hooks.fail = undefined;
  assert.match(await packChannelsCmd(w.slug, false), /Packs category ready/);
  w.failSave(w.changes("packChannels"));
  assert.match(await packChannelsCmd(w.slug, true), /couldn't save that\. Run it again/);
});

test("the worker says so when a synced trade's picks couldn't be saved", async () => {
  const prev = smallLeague(), next = structuredClone(prev);
  next.pulledAt = "2027-09-11T00:00:00.000Z";
  next.players.find((p) => p.id === 101)!.team = 2;
  next.players.find((p) => p.id === 102)!.team = 1;
  const proposals = { x: { id: "x", at: prev.pulledAt, a: "CAR", b: "LA", pa: [101], pb: [102], query: { ka: "2028-1" }, by: "m", picks: { a: [], b: [] }, messageId: null, yes: [], no: [], status: "approved" as const } };
  const events = diffLeague(prev, next, next.pulledAt, { approved: new Set([101, 102]) });
  const lines: string[] = [];
  const log = (s: string) => { lines.push(s); };
  assert.equal(await recordTradePicks(next, events, log, async () => refused), null);
  assert.deepEqual(lines, ["- Pick tracker: approved trades' picks couldn't be saved; the next sync tries again."]);

  const db = fakeLeagues("picks");
  await updateSettings(db.client(), "picks", (s) => ({ ...s, tradeChannels: { proposals } }));
  lines.length = 0;
  const saved = await recordTradePicks(next, events, log, (mutate) => updateSettings(db.client(), "picks", mutate));
  assert.equal(Object.keys((saved as Row).tradePicks as Row).length, 1);
  assert.deepEqual(lines, ["- Pick tracker: picks from 1 approved trade recorded."]);
});
