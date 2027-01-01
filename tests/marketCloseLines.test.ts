// A game whose betting is over must end up with no bet button left on any posted line, however many runs that takes:
// a run can stop at its time budget, Discord can refuse or drop an edit, and a saved signature can be wrong about
// what the message shows. fillGameChannel against a stand-in Discord.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fillGameChannel, fillOrder, mergeEntrySigs, removeDuplicateLines, type GameChannel } from "@/lib/discord/marketChannels";
import type { Market } from "@/lib/league/marketTypes";
import type { Game, LeagueData } from "@/lib/league/types";
import type { CloseRow } from "@/lib/marketStore";
import { MARKETS_MAX_WAIT_MS, withMaxWait } from "@/lib/discord/rest";

type Msg = { id: string; content: string; components: { components: { custom_id: string; disabled?: boolean; label: string }[] }[] };

/** A Discord channel in memory. `fail` answers a message call in its place: "busy" (a long 429), "throw", "gone" (404),
 *  "bad" (400), or "lost" (the edit is applied, then the call throws). */
function fakeDiscord() {
  const messages = new Map<string, Msg>();
  const state = { messages, edits: [] as string[], deleted: [] as string[], fail: (() => undefined) as (method: string, id: string) => "busy" | "throw" | "gone" | "bad" | "lost" | undefined, onCall: () => {} };
  let next = 1000;
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const fetcher = (async (u: string | URL | Request, init?: RequestInit) => {
    state.onCall();
    const path = String(u).replace("https://discord.com/api/v10", ""), method = init?.method || "GET";
    if (path === "/users/@me") return json({ id: "bot" });
    const m = /^\/channels\/[^/]+\/messages(?:\/([^/?]+))?/.exec(path);
    if (!m) return json({}); // a channel rename
    const id = m[1] || "";
    if (method === "GET") return json([...messages.values()].map((x) => ({ ...x, author: { id: "bot" } })));
    const bad = state.fail(method, id);
    if (bad === "throw") throw new Error("network");
    if (bad === "busy") return json({ retry_after: 600 }, 429);
    if (bad === "gone") { messages.delete(id); return json({ code: 10008 }, 404); }
    if (bad === "bad") return json({ code: 50035 }, 400);
    if (method === "DELETE") { messages.delete(id); state.deleted.push(id); return json({}); }
    const body = JSON.parse(String(init?.body));
    const at = method === "POST" ? String(next++) : id;
    messages.set(at, { id: at, content: body.content || "", components: body.components });
    if (method === "PATCH") state.edits.push(at);
    if (bad === "lost") throw new Error("timeout");
    return json({ id: at });
  }) as typeof fetch;
  return { state, fetcher };
}

async function withDiscord(run: (d: ReturnType<typeof fakeDiscord>["state"]) => Promise<void>) {
  const { state, fetcher } = fakeDiscord();
  const realFetch = globalThis.fetch, token = process.env.DISCORD_BOT_TOKEN, realError = console.error;
  process.env.DISCORD_BOT_TOKEN = "test";
  globalThis.fetch = fetcher;
  console.error = () => {};
  try { await run(state); }
  finally { globalThis.fetch = realFetch; console.error = realError; if (token === undefined) delete process.env.DISCORD_BOT_TOKEN; else process.env.DISCORD_BOT_TOKEN = token; }
}

const PLAYERS = [1, 2, 3, 4];
const STRIKES = [150, 200, 250];
const team = (id: number, abbr: string, name: string) => ({ id, abbr, name, city: name, user: "", primary: "#000000", conference: "NFC", division: "NFC North" });
function league(final: boolean, suspended: number[] = []): { d: LeagueData; g: Game } {
  const g = { id: 7, stage: 1, week: 20, home: 1, away: 2, final, hs: final ? 24 : 0, as: final ? 10 : 0 } as Game;
  const d = {
    season: { year: 2027, stage: 1, week: 20, title: "Divisional Playoff" },
    teams: [team(1, "HOM", "Homers"), team(2, "AWY", "Aways")],
    players: PLAYERS.map((id) => ({ id, first: "Player", last: String(id), team: 1, pos: "QB" })),
    games: [g],
    weeks: [],
    suspended: { "20": suspended },
    lines: final ? PLAYERS.map((p) => ({ g: 7, p, t: 1, py: 220 })) : [],
  } as unknown as LeagueData;
  return { d, g };
}

/** The board: who wins, and a passing ladder for each player (groups: players 1-2 "pass", 3-4 "run"). */
function board(final: boolean, players = PLAYERS, price = 0.5): Market[] {
  const game = {
    key: "game-7", gameId: 7, cat: "games", status: "", settled: final,
    outcomes: [{ id: "2", label: "Aways", p: final ? 0 : 1 - price, state: final ? "lost" : "open" }, { id: "1", label: "Homers", p: final ? 1 : price, state: final ? "won" : "open" }],
  };
  const group = (key: string, ids: number[]) => ({
    key, gameId: 7, cat: "props", status: "", settled: final,
    outcomes: ids.filter((p) => players.includes(p)).flatMap((p) => STRIKES.map((k) => ({
      id: `${p}:py:${k}`, label: `Player ${p} ${k}+ pass yds`, player: p, p: final ? (220 >= k ? 1 : 0) : price,
      state: final ? (220 >= k ? "won" : "lost") : "open",
    }))),
  });
  return [game, group("props-7-pass", [1, 2]), group("props-7-run", [3, 4])].filter((m) => m.outcomes.length) as unknown as Market[];
}

const LINES = 1 + PLAYERS.length * STRIKES.length;
const channel = (): GameChannel => ({ channelId: "c", messageId: null, entries: {} });
const fill = (final: boolean, gc: GameChannel, o: { markets?: Market[]; deadline?: number; closes?: Map<number, CloseRow>; post?: boolean; suspended?: number[] } = {}) => {
  const { d, g } = league(final, o.suspended);
  // capped like the sync, so a long 429 is answered at once
  return withMaxWait(MARKETS_MAX_WAIT_MS, () => fillGameChannel("test", d, g, o.markets ?? board(final), "tickets", gc, o.deadline ?? Infinity, o.closes, { post: o.post }));
};
const isLive = (m: Msg) => Boolean(m.components?.some((r) => r.components.some((c) => c.custom_id.startsWith("mk|") && !c.disabled)));
const live = (s: { messages: Map<string, Msg> }) => [...s.messages.values()].filter(isLive).length;
const ids = (gc: GameChannel) => Object.values(gc.entries!).map((e) => e.messageId);
const labelOf = (s: { messages: Map<string, Msg> }, gc: GameChannel, key: string) => s.messages.get(gc.entries![key].messageId)!.components[0].components[0].label;

test("final game, Discord refuses most edits: later runs close the rest, then nothing is edited again", () => withDiscord(async (s) => {
  const gc = channel();
  await fill(false, gc);
  assert.equal(live(s), LINES);
  let taken = 0;
  s.fail = (method, id) => (method === "PATCH" && ids(gc).includes(id) && ++taken > 4 ? "busy" : undefined);
  const first = await fill(true, gc);
  assert.equal(first.failed.size, LINES - 4);
  assert.equal(live(s), LINES - 4);
  s.fail = () => undefined;
  s.edits.length = 0;
  await fill(true, gc);
  assert.equal(live(s), 0);
  assert.equal(s.edits.length, 1 + LINES - 4); // the header, then only what the first run left
  assert.match(labelOf(s, gc, "props-7-pass|1:py:200"), /Yes won/);
  assert.match(labelOf(s, gc, "props-7-pass|1:py:250"), /No won/);
  assert.match(s.messages.get(gc.entries!["game-7|*"].messageId)!.content, /Homers ✅/);
  s.edits.length = 0;
  await fill(true, gc);
  assert.deepEqual(s.edits, [gc.messageId]); // only the header's "updated" time
}));

test("final game, the run hits its time budget: the next one finishes", (t) => withDiscord(async (s) => {
  const gc = channel();
  await fill(false, gc);
  let clock = 1_000_000;
  t.mock.method(Date, "now", () => clock);
  s.onCall = () => { clock += 1000; };
  const first = await fill(true, gc, { deadline: clock + 5000 });
  assert.equal(first.done, false);
  assert.ok(live(s) > 0 && live(s) < LINES);
  const second = await fill(true, gc);
  assert.equal(second.done, true);
  assert.equal(live(s), 0);
}));

test("an edit that throws leaves only its own line, and the next run closes it", () => withDiscord(async (s) => {
  const gc = channel();
  await fill(false, gc);
  const bad = gc.entries!["props-7-pass|1:py:200"].messageId;
  s.fail = (method, id) => (method === "PATCH" && id === bad ? "throw" : undefined);
  const first = await fill(true, gc);
  assert.deepEqual([...first.failed], ["props-7-pass|1:py:200"]);
  assert.equal(live(s), 1);
  s.fail = () => undefined;
  await fill(true, gc);
  assert.equal(live(s), 0);
}));

test("a saved signature that already matches doesn't skip a line not known to be closed", () => withDiscord(async (s) => {
  const gc = channel();
  await fill(false, gc);
  const before = structuredClone([...s.messages]);
  await fill(true, gc);
  // what is saved from before this fix: the final signature, no `end`, over a message that still has its buttons
  for (const [id, m] of before) s.messages.set(id, m);
  for (const e of Object.values(gc.entries!)) delete e.end;
  await fill(true, gc);
  assert.equal(live(s), 0);
}));

test("closed in the saved state but live in Discord: the channel check reopens the line for the next run", () => withDiscord(async (s) => {
  const gc = channel();
  await fill(false, gc);
  const key = "props-7-pass|1:py:200";
  const old = structuredClone(s.messages.get(gc.entries![key].messageId)!);
  await fill(true, gc);
  s.messages.set(old.id, old); // an older refresh wrote over the result after the sync saved it as closed
  const open = await removeDuplicateLines({ games: { "7": gc } }, ["7"], Infinity); // not over: left as saved
  assert.equal(gc.entries![key].end, true);
  assert.deepEqual(open.reopened, []);
  const said: string[] = [];
  console.error = (...a: unknown[]) => { said.push(a.join(" ")); };
  const over = await removeDuplicateLines({ games: { "7": gc } }, ["7"], Infinity, new Set(["7"]));
  assert.deepEqual(over.reopened, ["7"]);
  assert.ok(said.some((l) => l.includes(key)));
  assert.equal(Object.values(gc.entries!).filter((e) => e.end).length, LINES - 1);
  await fill(true, gc);
  assert.equal(live(s), 0);
  assert.equal(s.messages.size, LINES + 1); // nothing deleted or doubled
}));

test("final game, lines no longer on the board (hurt player, whole group gone): closed with their result, not deleted or replaced", () => withDiscord(async (s) => {
  const gc = channel();
  await fill(false, gc);
  // player 2 was hurt and another took his place; players 3 and 4 took the whole "run" group with them
  const markets = board(true, [1]);
  (markets.find((m) => m.key === "props-7-pass")!.outcomes as unknown[]).push({ id: "9:py:150", label: "Backup 150+ pass yds", player: 9, p: 1, state: "won" });
  await fill(true, gc, { markets });
  assert.equal(live(s), 0);
  assert.deepEqual(s.deleted, []);
  assert.equal(s.messages.size, LINES + 1); // no line posted for the backup
  assert.match(labelOf(s, gc, "props-7-pass|2:py:200"), /Yes won/);
  assert.match(labelOf(s, gc, "props-7-run|3:py:250"), /No won/);
  assert.match(s.messages.get(gc.entries!["props-7-run|3:py:150"].messageId)!.content, /Player 3 150\+ pass yds\*\* ✅/);
  s.edits.length = 0;
  await fill(true, gc, { markets });
  assert.deepEqual(s.edits, [gc.messageId]);
}));

test("kickoff passed, not final: every line closes, even off the board and with the book still open", () => withDiscord(async (s) => {
  const gc = channel();
  await fill(false, gc);
  const closes = new Map([[7, { id: 1, gameId: 7, closeAt: new Date(Date.now() - 60_000).toISOString(), by: "a", kind: "site", at: "" } as CloseRow]]);
  await fill(false, gc, { closes, markets: board(false, [1]), post: false });
  assert.equal(live(s), 0);
  assert.deepEqual(s.deleted, []);
  assert.match(labelOf(s, gc, "props-7-run|3:py:150"), /Closed at kickoff/);
}));

test("a game still open keeps its buttons, and a line off the board is still deleted", () => withDiscord(async (s) => {
  const gc = channel();
  await fill(false, gc);
  await fill(false, gc, { markets: board(false, [1, 3, 4]) });
  assert.equal(s.deleted.length, STRIKES.length);
  assert.equal(live(s), LINES - STRIKES.length);
  assert.ok(Object.values(gc.entries!).every((e) => !e.end));
}));

test("a closed line whose price moved waits behind the lines still to be closed", () => withDiscord(async (s) => {
  const gc = channel();
  await fill(false, gc);
  const closes = new Map([[7, { id: 1, gameId: 7, closeAt: new Date(Date.now() - 60_000).toISOString(), by: "a", kind: "site", at: "" } as CloseRow]]);
  await fill(false, gc, { closes });
  const last = "props-7-run|4:py:250";
  delete gc.entries![last].end;
  let taken = 0;
  s.fail = (method, id) => (method === "PATCH" && ids(gc).includes(id) && ++taken > 1 ? "busy" : undefined);
  await fill(false, gc, { closes, markets: board(false, PLAYERS, 0.7) });
  assert.equal(gc.entries![last].end, true);
}));

test("a suspended player's line on a game that's over says the bets were refunded, not how it would have finished", () => withDiscord(async (s) => {
  const gc = channel();
  await fill(false, gc);
  await fill(true, gc, { markets: board(true, [1, 3, 4]), suspended: [2] });
  const key = "props-7-pass|2:py:200";
  assert.equal(labelOf(s, gc, key), "Void — bets refunded");
  assert.doesNotMatch(s.messages.get(gc.entries![key].messageId)!.content, /[✅❌]/u);
  assert.match(labelOf(s, gc, "props-7-pass|1:py:200"), /Yes won/);
  assert.equal(live(s), 0);
}));

test("a line off the board whose message is gone is forgotten, not posted again", () => withDiscord(async (s) => {
  const gc = channel();
  await fill(false, gc);
  const key = "props-7-pass|2:py:200", id = gc.entries![key].messageId;
  s.fail = (method, at) => (method === "PATCH" && at === id ? "gone" : undefined);
  const r = await fill(true, gc, { markets: board(true, [1, 3, 4]) });
  assert.equal(gc.entries![key], undefined);
  assert.equal(s.messages.size, LINES); // header and lines, less the deleted one: nothing new
  assert.equal(r.failed.size, 0);
  assert.equal(live(s), 0);
}));

test("a line Discord refuses is logged with its status, code and key", () => withDiscord(async (s) => {
  const gc = channel();
  await fill(false, gc);
  const key = "props-7-pass|1:py:200", id = gc.entries![key].messageId;
  s.fail = (method, at) => (method === "PATCH" && at === id ? "bad" : undefined);
  const said: string[] = [];
  console.error = (...a: unknown[]) => { said.push(a.join(" ")); };
  await fill(true, gc);
  assert.ok(said.some((l) => l.includes(key) && l.includes("400") && l.includes("50035")), said.join("\n"));
}));

test("a reopen that got through without an answer doesn't leave the line marked closed", () => withDiscord(async (s) => {
  const gc = channel();
  await fill(false, gc);
  const closes = new Map([[7, { id: 1, gameId: 7, closeAt: new Date(Date.now() - 60_000).toISOString(), by: "a", kind: "site", at: "" } as CloseRow]]);
  await fill(false, gc, { closes, post: false });
  assert.equal(live(s), 0);
  const key = "props-7-pass|1:py:200", id = gc.entries![key].messageId;
  s.fail = (method, at) => (method === "PATCH" && at === id ? "lost" : undefined);
  await fill(false, gc, { post: false }); // the kickoff is taken off: the edit lands, the answer doesn't
  assert.equal(gc.entries![key].end, undefined);
  s.fail = () => undefined;
  await fill(false, gc, { closes, post: false });
  assert.equal(live(s), 0);
}));

test("a new strike taking over a closed line's message drops its closed mark too", () => withDiscord(async (s) => {
  const gc = channel();
  await fill(false, gc);
  const closes = new Map([[7, { id: 1, gameId: 7, closeAt: new Date(Date.now() - 60_000).toISOString(), by: "a", kind: "site", at: "" } as CloseRow]]);
  await fill(false, gc, { closes, post: false });
  const key = "props-7-pass|1:py:200", id = gc.entries![key].messageId;
  // the kickoff is taken off and his 200+ line is now 225+: the new line is written over the old message, unanswered
  const moved = board(false);
  const o = moved.find((m) => m.key === "props-7-pass")!.outcomes.find((x) => x.id === "1:py:200")!;
  Object.assign(o, { id: "1:py:225", label: "Player 1 225+ pass yds" });
  s.fail = (method, at) => (method === "PATCH" && at === id ? "lost" : undefined);
  await fill(false, gc, { markets: moved });
  assert.equal(gc.entries![key].end, undefined);
  s.fail = () => undefined;
  await fill(false, gc, { closes, post: false }); // the old strike is back and closed again
  assert.equal(isLive(s.messages.get(id)!), false);
}));

test("mergeEntrySigs: the refresh's closed mark comes with its signature", () => {
  const row: GameChannel = { channelId: "c", messageId: "h", entries: { a: { messageId: "1", sig: "old", end: true }, b: { messageId: "2", sig: "old" } } };
  const out = mergeEntrySigs(row, { ...row, entries: { a: { messageId: "1", sig: "open" }, b: { messageId: "2", sig: "shut", end: true } } });
  assert.deepEqual(out.entries, { a: { messageId: "1", sig: "open" }, b: { messageId: "2", sig: "shut", end: true } });
});

test("fillOrder: a game over with a line to close goes first, then unfilled channels, then the rest", () => {
  const entry = (end?: boolean) => ({ a: { messageId: "1", sig: "s", ...(end ? { end } : {}) } });
  const channels: Record<string, GameChannel> = {
    "1": { channelId: "a", messageId: "h", entries: entry() },
    "2": { channelId: "b", messageId: null },
    "3": { channelId: "c", messageId: "h", entries: entry(true) },
    "4": { channelId: "d", messageId: "h", entries: entry() },
  };
  assert.deepEqual(fillOrder([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }], channels, new Set(["3", "4"])).map((g) => g.id), [4, 2, 1, 3]);
});
