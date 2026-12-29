// Season limits (catch share, pass/rush TD split): who's within 5 points under one is listed while the regular season
// runs, and the automatic posts send each change between near and over.
import { test } from "node:test";
import assert from "node:assert/strict";
import { postNewFindings, type AutoAuditDeps, type Posted } from "../src/lib/discord/autoAudit";
import type { Message } from "../src/lib/discord/api";
import { auditGames, NEAR_LIMIT, type Finding } from "../src/lib/league/audit";
import { findingKey } from "../src/lib/league/auditKeys";
import { presetRules, rulesOf, type LeagueRules } from "../src/lib/league/rules";
import type { LeagueData, Player, StatLine } from "../src/lib/league/types";
import { auditLeague, makePlayer, makeTeam } from "./fixtures/auditLeague";

const CATCH = "Season catch share", TD = "Pass/rush TD split";

/** Only the two season limits, with the automatic posts on. */
function limits(change: (r: LeagueRules) => void = () => {}): LeagueRules {
  const r = presetRules("blank");
  r.games.seasonCatch = { on: true, share: 0.4 };
  r.games.tdSplit = { on: true, passShare: 0.8 };
  r.autoAudit.on = true;
  change(r);
  return r;
}

/** `mine` of the team's `total` catches are player 1's (everyone else has one each); `pass` and `rush` TDs.
 *  done: the regular season's last game is final. */
type Totals = { mine?: number; theirs?: number; total?: number; pass?: number; rush?: number; done?: boolean };
function league({ mine = 0, theirs = 0, total = 0, pass = 0, rush = 0, done = false }: Totals): LeagueData {
  const players: Player[] = [makePlayer(1, 1, "WR"), makePlayer(500, 1, "QB"), makePlayer(501, 1, "HB")];
  const lines: StatLine[] = [{ g: 1, p: 500, t: 1, ptd: pass }, { g: 1, p: 501, t: 1, rtd: rush }];
  if (mine) lines.push({ g: 1, p: 1, t: 1, rc: mine });
  if (theirs) { players.push(makePlayer(600, 1, "TE")); lines.push({ g: 1, p: 600, t: 1, rc: theirs }); }
  for (let i = 0; i < total - mine - theirs; i++) {
    players.push(makePlayer(1000 + i, 1, "WR"));
    lines.push({ g: 1, p: 1000 + i, t: 1, rc: 1 });
  }
  const game = (id: number, week: number, final: boolean) => ({ id, stage: 1, week, home: 1, away: 2, hs: 21, as: 14, final, simmed: false, gotw: false });
  return { ...auditLeague(), teams: [makeTeam(1, "AAA", "user-one"), makeTeam(2, "BBB", "user-two")], players, games: [game(1, 0, true), game(2, 1, done)], lines };
}

const audit = (t: Totals, rules: LeagueRules = limits()) => auditGames(league(t), rules);
const of = (t: Totals, rule: string, rules?: LeagueRules): Finding | undefined => audit(t, rules).findings.find((f) => f.rule === rule);
const key = (f: Finding) => findingKey("games", f, "AAA");
const isNear = (f: Finding | undefined) => Boolean(f?.text.endsWith(NEAR_LIMIT));
/** "none", "near" or "over". */
const stands = (t: Totals, rule: string, rules?: LeagueRules) => {
  const f = of(t, rule, rules);
  return !f ? "none" : isNear(f) ? "near" : "over";
};

/** The same orders for both rules: under the band, near, near with other numbers, over. */
const SHAPES = [
  { rule: CATCH, below: { mine: 20, total: 80 }, near: { mine: 30, total: 80 }, moved: { mine: 32, total: 84 }, over: { mine: 36, total: 84 } },
  { rule: TD, below: { pass: 14, rush: 6 }, near: { pass: 30, rush: 9 }, moved: { pass: 31, rush: 9 }, over: { pass: 36, rush: 5 } },
];

function fake(rules: LeagueRules = limits()) {
  const empty: Posted = { abilities: { season: 2028, keys: [] }, games: { season: 2028, keys: [] }, players: { season: 2028, keys: [] } };
  const state = {
    settings: { rules, discord: { guildId: "g" }, auditChannels: { channels: { games: "ch-g" } }, auditPosted: empty } as Record<string, unknown>,
    logs: [] as string[],
    posts: [] as string[],
    fail: null as string | null,
  };
  const deps: AutoAuditDeps = {
    settings: async () => structuredClone(state.settings),
    save: async (mutate) => { const next = mutate(structuredClone(state.settings)); if (next) state.settings = next; return { ok: true }; },
    channelGuild: async () => "g",
    post: async (_channel: string, message: Message) => {
      if (!state.fail) state.posts.push(message.embeds![0].description!);
      return state.fail;
    },
    video: async () => null,
    storeUses: async () => new Set(),
  };
  /** One sync: what it posted, or "" for nothing. */
  const sync = async (t: Totals) => {
    const n = state.posts.length;
    await postNewFindings({ slug: "demo", name: "Demo" }, league(t), null, "https://x.test", deps, (s) => state.logs.push(s));
    // a step that broke would also post nothing
    assert.ok(!state.logs.some((l) => /failed/.test(l)), state.logs.join("\n"));
    return state.posts.slice(n).join("\n");
  };
  const kept = () => (state.settings.auditPosted as Posted).games!.keys;
  return { state, sync, kept };
}

test("a near item is a watch item under the same rule, and says it's within 5 points", () => {
  const c = of({ mine: 30, total: 80 }, CATCH)!;
  assert.equal(c.severity, "watch");
  assert.deepEqual(c.players, [1]);
  assert.equal(c.text, "Player No1 (WR): 30 of 80 team catches (37.5%) so far (1 game); limit 40% · within 5 points of the limit");
  const t = of({ pass: 30, rush: 9 }, TD)!;
  assert.equal(t.severity, "watch");
  assert.equal(t.text, "30 passing to 9 rushing TDs (76.9% passing) so far (1 game); limit 80/20 · within 5 points of the limit");
  // over the limit reads as it did before
  assert.equal(of({ mine: 36, total: 80 }, CATCH)!.text, "Player No1 (WR): 36 of 80 team catches (45%) so far (1 game); limit 40%");
  assert.equal(of({ pass: 36, rush: 5 }, TD)!.text, "36 passing to 5 rushing TDs (87.8% passing) so far (1 game); limit 80/20 · needs 4 more rushing TDs at this pace");
  assert.ok(audit({ mine: 30, total: 80 }).notes.some((n) => /players and teams within 5 points of a limit are listed too/.test(n)));
});

for (const s of SHAPES) {
  test(`${s.rule}: near posts, stays quiet while near, and each change between near, over and under posts`, async () => {
    const t = fake();
    assert.equal(await t.sync(s.below), "");
    // a. found near: posted
    assert.match(await t.sync(s.near), /⚠️.*within 5 points of the limit/);
    const near = key(of(s.near, s.rule)!);
    assert.deepEqual(t.kept(), [near]);
    // b. other numbers, still near: the same key, nothing posted
    assert.equal(key(of(s.moved, s.rule)!), near);
    assert.equal(await t.sync(s.moved), "");
    // c. over: another key, posted
    const over = key(of(s.over, s.rule)!);
    assert.notEqual(over, near);
    const posted = await t.sync(s.over);
    assert.match(posted, /⚠️/);
    assert.doesNotMatch(posted.split("\n").filter((l) => l.startsWith("⚠️")).join("\n"), /within 5 points/);
    assert.deepEqual(t.kept(), [over]);
    assert.equal(await t.sync(s.over), "");
    // d. back into the band: the near key was dropped, so it's news
    assert.match(await t.sync(s.near), /within 5 points of the limit/);
    assert.deepEqual(t.kept(), [near]);
    // e. under the band: nothing kept; near again is news
    assert.equal(await t.sync(s.below), "");
    assert.deepEqual(t.kept(), []);
    assert.match(await t.sync(s.near), /within 5 points of the limit/);
  });

  test(`${s.rule}: once the regular season is final, near items go and over becomes a violation`, async () => {
    // f. near when it ends
    const t = fake();
    assert.ok(await t.sync(s.near));
    assert.equal(of({ ...s.near, done: true }, s.rule), undefined);
    assert.equal(await t.sync({ ...s.near, done: true }), "");
    assert.deepEqual(t.kept(), []);
    // over when it ends: the violation is its own key, posted once
    const u = fake();
    assert.ok(await u.sync(s.over));
    const final = of({ ...s.over, done: true }, s.rule)!;
    assert.equal(final.severity, "violation");
    assert.notEqual(key(final), key(of(s.over, s.rule)!));
    assert.match(await u.sync({ ...s.over, done: true }), /🚫/);
    assert.deepEqual(u.kept(), [key(final)]);
    assert.equal(await u.sync({ ...s.over, done: true }), "");
    // over, then back under the limit in the last game: nothing left to say
    const v = fake();
    assert.ok(await v.sync(s.over));
    assert.equal(await v.sync({ ...s.near, done: true }), "");
    assert.deepEqual(v.kept(), []);
  });

  test(`${s.rule}: a post that fails isn't recorded, whatever changes before the next sync`, async () => {
    // the near post fails, and goes out on the next sync
    const t = fake();
    t.state.fail = "Discord said 500";
    assert.equal(await t.sync(s.near), "");
    assert.deepEqual(t.kept(), []);
    t.state.fail = null;
    assert.match(await t.sync(s.near), /within 5 points of the limit/);
    // the near post fails and he's over by the next sync: only the over finding
    const u = fake();
    u.state.fail = "Discord said 500";
    await u.sync(s.near);
    u.state.fail = null;
    await u.sync(s.over);
    assert.deepEqual(u.kept(), [key(of(s.over, s.rule)!)]);
    // the over post fails and he's near again: the near key had been dropped, so near is posted again
    const v = fake();
    await v.sync(s.near);
    v.state.fail = "Discord said 500";
    await v.sync(s.over);
    assert.deepEqual(v.kept(), []);
    v.state.fail = null;
    assert.match(await v.sync(s.near), /within 5 points of the limit/);
  });
}

test("one player near and one over on a team: when the near one crosses, only his over finding posts", async () => {
  const t = fake();
  const first = await t.sync({ mine: 45, theirs: 36, total: 100 });
  assert.match(first, /Player No1 .*45%.*limit 40%\n/);
  assert.match(first, /Player No600 .*36%.*within 5 points/);
  const posted = await t.sync({ mine: 45, theirs: 46, total: 110 });
  assert.match(posted, /Player No600 .*46 of 110/);
  assert.doesNotMatch(posted, /Player No1 |within 5 points/);
  assert.equal(t.kept().length, 2);
});

test("outside stage 1 nothing is near, even with a game of the season still unplayed", () => {
  const d = league({ mine: 30, total: 80, pass: 30, rush: 9 });
  d.season = { ...d.season, stage: 2, week: 0 };
  assert.deepEqual(auditGames(d, limits()).findings, []);
  const over = league({ mine: 36, total: 80 });
  over.season = d.season;
  assert.equal(auditGames(over, limits()).findings.length, 1);
});

test("g. exactly at the limit is near; exactly 5 points under it isn't", () => {
  assert.equal(stands({ mine: 8, total: 20 }, CATCH), "near"); // 40%
  assert.equal(stands({ mine: 9, total: 20 }, CATCH), "over");
  assert.equal(stands({ mine: 7, total: 20 }, CATCH), "none"); // 35%
  assert.equal(stands({ mine: 15, total: 40 }, CATCH), "near"); // 37.5%
  assert.equal(stands({ pass: 4, rush: 1 }, TD), "near"); // 80%
  assert.equal(stands({ pass: 15, rush: 5 }, TD), "none"); // 75%
  assert.equal(stands({ pass: 19, rush: 6 }, TD), "near"); // 76%
  // 0.35 - 0.05 comes out just under 0.3 in floating point
  const strict = limits((r) => { r.games.seasonCatch.share = 0.35; r.games.tdSplit.passShare = 0.75; });
  assert.equal(stands({ mine: 6, total: 20 }, CATCH, strict), "none"); // 30%
  assert.equal(stands({ mine: 7, total: 20 }, CATCH, strict), "near");
  assert.equal(stands({ pass: 14, rush: 6 }, TD, strict), "none"); // 70%
  assert.equal(stands({ pass: 15, rush: 5 }, TD, strict), "near");
});

test("g. the edges hold for every whole-percent limit", () => {
  for (let pct = 10; pct <= 95; pct++) {
    const rules = limits((r) => { r.games.seasonCatch.share = r.games.tdSplit.passShare = pct / 100; });
    for (const [n, want] of [[pct - 5, "none"], [pct - 4, "near"], [pct, "near"], [pct + 1, "over"]] as const) {
      assert.equal(stands({ mine: n, total: 100 }, CATCH, rules), want, `catches ${n}% of a ${pct}% limit`);
      assert.equal(stands({ pass: n, rush: 100 - n }, TD, rules), want, `TDs ${n}% of a ${pct}% limit`);
    }
  }
});

test("h. under 20 team catches or 5 passing and rushing TDs, nothing is near", () => {
  assert.equal(stands({ mine: 7, total: 19 }, CATCH), "none"); // 36.8%
  assert.equal(stands({ mine: 8, total: 20 }, CATCH), "near");
  const r = limits((x) => { x.games.tdSplit.passShare = 0.78; });
  assert.equal(stands({ pass: 3, rush: 1 }, TD, r), "none"); // 75% of 4
  assert.equal(stands({ pass: 9, rush: 3 }, TD, r), "near"); // 75% of 12
});

// keys main's code made for these, before near items: a change would post every open item again after the deploy
test("i. an over-limit finding keeps the key it had", () => {
  const keys = (done: boolean) => {
    const d = auditLeague();
    if (done) d.games = d.games.filter((g) => g.final);
    return auditGames(d, rulesOf(null)).findings.filter((f) => f.rule === CATCH || f.rule === TD).map((f) => findingKey("games", f, "AAA"));
  };
  assert.deepEqual(keys(false), ["s:6a06c79e59d9", "s:72d56c8231bb"]);
  assert.deepEqual(keys(true), ["s:8bf161f6a483", "s:9c5a165b8c8c"]);
});

test("j. a rule that's off has no near item, and one turned back on posts again", async () => {
  const both = { mine: 30, total: 80, pass: 30, rush: 9 };
  const noCatch = limits((r) => { r.games.seasonCatch.on = false; });
  const noTd = limits((r) => { r.games.tdSplit.on = false; });
  assert.deepEqual([stands(both, CATCH, noCatch), stands(both, TD, noCatch)], ["none", "near"]);
  assert.deepEqual([stands(both, CATCH, noTd), stands(both, TD, noTd)], ["near", "none"]);
  const t = fake();
  await t.sync(both);
  assert.equal(t.kept().length, 2);
  t.state.settings.rules = noCatch;
  assert.equal(await t.sync(both), "");
  assert.equal(t.kept().length, 1);
  t.state.settings.rules = limits();
  assert.match(await t.sync(both), /Season catch share.*within 5 points/);
});

test("j. playoff games count only when the season limits include them", () => {
  const d = league({ mine: 30, total: 80 });
  d.games.push({ id: 3, stage: 1, week: 18, home: 1, away: 2, hs: 21, as: 14, final: true, simmed: false, gotw: false });
  d.lines.push({ g: 3, p: 1, t: 1, rc: 20 });
  const find = (rules: LeagueRules) => auditGames(d, rules).findings.find((f) => f.rule === CATCH)!;
  assert.match(find(limits()).text, /30 of 80 .*within 5 points/);
  assert.match(find(limits((r) => { r.games.includePlayoffs = true; })).text, /50 of 100 .*limit 40%$/);
});
