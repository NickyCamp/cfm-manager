// The draft tests' made-up league in its offseason, with free agents and a transaction log kept by the real diff.
import { runFrenzy, setUpFrenzy, startFrenzy, type FrenzyDeps } from "../../src/lib/discord/frenzyRun";
import { freeAgents, type FrenzyState } from "../../src/lib/discord/frenzy";
import { diffLeague, type TxEvent } from "../../src/lib/league/history";
import type { LeagueData, Player } from "../../src/lib/league/types";
import { draftWorld, MIN, type Mode, type Msg } from "./draftWorld";

const noDeal = () => ({ length: 0, yearsLeft: 0, salary: 0, bonus: 0, capHit: 0, releasePenalty: 0, releaseSavings: 0 });

export const freeAgent = (id: number, ovr: number, o: Partial<Player> = {}): Player => ({
  id, team: 0, first: "Free", last: `Agent${id}`, pos: "WR", age: 27, ovr, dev: 0, jersey: 1, yearsPro: 4, college: "State",
  height: 72, weight: 200, draft: { round: 2, pick: 10, year: 2024, ea: 2024 }, ps: false, ir: false, injury: 0,
  contract: noDeal(), abilities: [], desired: { salary: 7_000_000, bonus: 500_000, length: 2 }, ...o,
});

export function frenzyWorld() {
  const w = draftWorld();
  const d: LeagueData = w.data;
  d.season.stage = 2;
  d.season.title = "Offseason";
  // 60 free agents: ids 201 (best) to 260
  for (let k = 0; k < 60; k++) d.players.push(freeAgent(201 + k, 95 - k));
  const f = {
    w,
    data: d,
    events: [] as TxEvent[],
    dataFails: false,
    historyFails: false,
    /** True: this save is refused. */
    failSave: null as null | ((next: FrenzyState, before: FrenzyState | undefined) => boolean),
    /** Card pictures that can't be drawn, by player id. */
    noCard: new Set<number>(),
    /** How long each card takes to draw. */
    drawMs: 0,
    /** How long each Discord call takes. */
    dcMs: 0,
    state: () => w.lg.settings.frenzy as FrenzyState,
    player: (id: number) => d.players.find((p) => p.id === id)!,
    /** A sync: `change` happens in Madden, the data is pulled and the log gets what the real diff finds. */
    sync(change: (data: LeagueData) => void = () => {}, after = 60 * MIN) {
      const prev = structuredClone(d);
      w.now += after;
      change(d);
      d.pulledAt = new Date(w.now).toISOString();
      f.events.push(...diffLeague(prev, d, d.pulledAt));
    },
    sign(id: number, team: number, years = 2, salary = 8_000_000, bonus = 1_000_000) {
      const p = f.player(id);
      p.team = team;
      p.contract = { ...noDeal(), length: years, yearsLeft: years, salary, bonus, capHit: 4_100_000 };
    },
    cut(id: number) {
      const p = f.player(id);
      p.team = 0;
      p.contract = noDeal();
    },
    /** /frenzysync's work: its own pull, then the channels. */
    async start(change: (data: LeagueData) => void = () => {}) {
      const since = w.now;
      f.sync(change);
      return startFrenzy("test", { since, endsAt: w.now + 500_000 }, f.deps);
    },
    /** /frenzychannels. */
    setUp: () => setUpFrenzy("test", f.deps),
    /** The worker's call after a sync. */
    run: (ms = 240_000) => runFrenzy("test", { endsAt: w.now + ms }, f.deps),
    channel: (name: "free-agents" | "fa-signings") => w.channel(name),
    board: () => w.messages("free-agents"),
    signings: () => w.messages("fa-signings"),
    signedText: () => w.messages("fa-signings").map((m) => m.content).join("\n\n"),
    /** How many times the signings channel names a player. */
    mentions: (id: number) => f.signedText().split(`/players/${id})`).length - 1,
    agents: () => freeAgents(d),
    /** Messages posted or edited so far. */
    sends: () => w.calls.filter((c) => /^(POST|PATCH) \/channels\/\d+\/messages/.test(c)),
    /** The board shows exactly the current top 50, in order, each with his own card. */
    boardIsRight(): string | null {
      const list = freeAgents(d), msgs = f.board();
      if (msgs.length !== list.length) return `${msgs.length} messages for ${list.length} players`;
      for (let i = 0; i < list.length; i++) {
        const m = msgs[i] as Msg;
        if (!m.content.startsWith(`#${i + 1} · ${list[i].pos} ${list[i].ovr} · age ${list[i].age}`)) return `slot ${i + 1} says ${m.content}`;
        if (m.files?.[0] !== `fa-${list[i].id}.png`) return `slot ${i + 1} shows ${m.files?.[0]} for ${list[i].id}`;
      }
      return null;
    },
    failMessage(channel: "free-agents" | "fa-signings", method: "POST" | "PATCH" | "GET" | "DELETE", mode: Mode | "429", when: (body: Record<string, unknown>, path: string) => boolean = () => true, times = 1) {
      w.fail((m, p, b) => m === method && p.includes(`/channels/${f.channel(channel)?.id}`) && when(b, p), mode as Mode, times);
    },
    deps: null as unknown as FrenzyDeps,
  };
  f.deps = {
    dc: async (method, path, body, files) => {
      w.now += f.dcMs;
      const r = await w.deps.dc(method, path, body, files);
      // the draft's fake Discord has no message delete
      if (method === "DELETE" && r.ok) for (const c of w.channels) c.messages = c.messages.filter((m) => !path.endsWith(`/messages/${m.id}`));
      // Discord clears the old picture on `attachments: []`
      const cleared = (body as { attachments?: unknown[] } | undefined)?.attachments?.length === 0;
      if (method === "PATCH" && r.ok && cleared && !files) for (const c of w.channels) for (const m of c.messages) if (path.endsWith(`/messages/${m.id}`)) delete m.files;
      return r;
    },
    overwrites: w.deps.overwrites,
    botId: w.deps.botId,
    league: w.deps.league,
    update: async (_id, mutate) => {
      const next = mutate(structuredClone(w.lg.settings));
      if (next === null) return { ok: true };
      if (f.failSave?.(next.frenzy as FrenzyState, w.lg.settings.frenzy as FrenzyState | undefined)) return { ok: false, error: "write failed" };
      w.lg.settings = next;
      return { ok: true };
    },
    data: async () => (f.dataFails ? null : structuredClone(d)),
    history: async () => (f.historyFails ? null : structuredClone(f.events)),
    lock: w.deps.lock,
    draw: async (_slug, _d, p) => {
      w.now += f.drawMs;
      return f.noCard.has(p.id) ? undefined : { data: Buffer.from("png"), filename: `fa-${p.id}.png`, contentType: "image/png" };
    },
    emojis: async () => {},
    wait: w.deps.wait,
    now: () => w.now,
    appUrl: "https://example.test",
  };
  return f;
}
export type Frenzy = ReturnType<typeof frenzyWorld>;
