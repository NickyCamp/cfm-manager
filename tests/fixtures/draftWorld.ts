// A made-up league, its Discord server and a clock, for the draft channel tests. Every id and name is made up.
import type { SetupDeps } from "../../src/lib/discord/draft";
import type { DcReply } from "../../src/lib/discord/draftRun";
import type { DraftState } from "../../src/lib/draft/state";
import type { Board } from "../../src/lib/draft/board";
import type { FileUpload } from "../../src/lib/discord/api";
import type { PickLedger } from "../../src/lib/league/picks";
import type { TxEvent } from "../../src/lib/league/history";
import type { LeagueData, Player } from "../../src/lib/league/types";
import { standingsLeague } from "./standingsLeague";

export const GUILD = "900000";
export const BOT = "800000";
export const MEMBER_ROLE = "700000";
export const START_NOW = Date.parse("2029-04-01T16:00:00Z");
/** April 20th, 8pm Eastern. */
export const DRAFT_AT = "2029-04-21T00:00:00.000Z";
export const MIN = 60_000;

export type Msg = { id: string; content: string; components?: { components: { custom_id: string; label: string }[] }[]; embeds?: { title?: string; description?: string }[]; allowed_mentions?: { roles?: string[] }; timestamp: string; author: { id: string }; files?: string[] };
export type Channel = { id: string; name: string; type: number; parent_id?: string; permission_overwrites?: { id: string; allow: string; deny: string }[]; messages: Msg[] };
export type Event = { id: string; name: string; creator_id: string; scheduled_start_time: string; scheduled_end_time: string };
/** "lost": Discord did it, the answer never arrived. "timeout": it didn't, and no answer arrived. */
export type Mode = "403" | "404" | "500" | "timeout" | "lost";
type Fail = { when: (method: string, path: string, body: Record<string, unknown>) => boolean; mode: Mode; times: number };

export const drafted = (id: number, team: number, round: number, pick: number, year: number): Player => ({
  id, team, first: "Test", last: `Rookie${id}`, pos: "WR", age: 22, ovr: 80 - round, dev: 0, jersey: 1, yearsPro: 0, college: "State",
  height: 72, weight: 200, draft: { round, pick, year, ea: year }, ps: false, ir: false, injury: 0,
  contract: {} as Player["contract"], abilities: [],
});

/** Teams 1-8 (BUF, MIA, BOS, GOT, BAL, CIN, CLE, PIT) have users; the rest are CPU. */
export function draftLeague(): LeagueData {
  const d = standingsLeague(17);
  d.teams.forEach((t, i) => { t.user = i < 8 ? `User${i + 1}` : ""; });
  d.players = Array.from({ length: 40 }, (_, k) => drafted(1000 + k, (k % 32) + 1, (k % 7) + 1, k + 1, 2028));
  return d;
}
/** The 2029 class arrives: 7 rounds of 32, each team one a round. */
export function arrive(d: LeagueData, rounds = 7) {
  for (let r = 1; r <= rounds; r++) for (let t = 1; t <= 32; t++) d.players.push(drafted(5000 + r * 100 + t, t, r, t, 2029));
}

export function draftWorld(settings: Record<string, unknown> = {}) {
  const data = draftLeague();
  const lg = { id: "L1", slug: "test", name: "Test League", is_public: true, settings: { discord: { guildId: GUILD }, ...settings } as Record<string, unknown> };
  let ids = 100000;
  const w = {
    now: START_NOW,
    data,
    lg,
    channels: [] as Channel[],
    events: [] as Event[],
    roles: [{ id: MEMBER_ROLE, name: "LeagueMember" }, ...data.teams.slice(0, 8).map((t) => ({ id: `7001${t.id}`, name: t.name }))],
    members: {} as Record<string, string[]>,
    linked: {} as Record<string, string[]>,
    trades: new Map<string, { owner: number; y?: number; r?: number; o?: number }>(),
    notes: [] as string[],
    /** The league's transaction log (null: it can't be read). */
    log: [] as TxEvent[] | null,
    trackerDown: false,
    drawn: [] as Board[],
    calls: [] as string[],
    fails: [] as Fail[],
    readFails: false,
    /** True: the save that would write this state is refused. */
    writeFails: null as null | ((next: DraftState, before: DraftState) => boolean),
    busy: false,
    fail(when: Fail["when"], mode: Mode, times = 1) { w.fails.push({ when, mode, times }); },
    state: () => (w.lg.settings.draft ?? {}) as DraftState,
    channel: (name: string) => w.channels.find((c) => c.name === name && c.type === 0),
    messages: (name: string) => w.channel(name)?.messages ?? [],
    /** Messages that pinged the LeagueMember role. */
    pings: () => w.messages("draft").filter((m) => m.allowed_mentions?.roles?.includes(MEMBER_ROLE)),
    said: (name: string, text: string) => w.messages(name).filter((m) => m.content.includes(text)),
    /** The rows of one team's picks on the board as last drawn. */
    rows: (teamId: number) => w.drawn.at(-1)!.rounds.flat().filter((r) => r.owner.id === teamId),
    deps: null as unknown as SetupDeps,
  };

  function handle(method: string, path: string, body: Record<string, unknown>, files?: FileUpload[]): DcReply {
    const ok = (d: unknown): DcReply => ({ ok: true, status: 200, data: structuredClone(d) });
    const no = (status: number): DcReply => ({ ok: false, status, data: null });
    const url = path.split("?")[0].split("/").filter(Boolean);
    if (url[0] === "guilds" && url[2] === "channels") {
      if (method === "GET") return ok(w.channels.map((c) => ({ ...c, messages: undefined })));
      const c = { ...(body as object), id: String(ids++), messages: [] } as unknown as Channel;
      w.channels.push(c);
      return ok({ id: c.id });
    }
    if (url[0] === "guilds" && url[2] === "roles") return ok(w.roles);
    if (url[0] === "guilds" && url[2] === "members") return w.members[url[3]] ? ok({ roles: w.members[url[3]] }) : no(404);
    if (url[0] === "guilds" && url[2] === "scheduled-events") {
      const i = w.events.findIndex((e) => e.id === url[3]);
      if (!url[3]) {
        if (method === "GET") return ok(w.events);
        const e = { ...(body as object), id: String(ids++), creator_id: BOT } as unknown as Event;
        w.events.push(e);
        return ok(e);
      }
      if (i < 0) return no(404);
      if (method === "DELETE") { w.events.splice(i, 1); return ok({}); }
      if (method === "PATCH") {
        if (Date.parse(w.events[i].scheduled_start_time) <= w.now) return no(400);
        Object.assign(w.events[i], body);
      }
      return ok(w.events[i]);
    }
    const c = w.channels.find((x) => x.id === url[1]);
    if (!c) return no(404);
    if (url.length === 2) {
      if (method === "DELETE") w.channels.splice(w.channels.indexOf(c), 1);
      return ok({});
    }
    const names = files?.map((f) => f.filename);
    if (url.length === 3) {
      if (method === "GET") return ok([...c.messages].reverse());
      const m = { ...(body as object), id: String(ids++), timestamp: new Date(w.now).toISOString(), author: { id: BOT }, ...(names ? { files: names } : {}) } as unknown as Msg;
      c.messages.push(m);
      return ok({ id: m.id });
    }
    const m = c.messages.find((x) => x.id === url[3]);
    if (!m) return no(404);
    if (method === "PATCH") Object.assign(m, body, names ? { files: names } : {});
    return ok(m);
  }

  w.deps = {
    dc: async (method, path, body, files) => {
      const b = (body ?? {}) as Record<string, unknown>;
      w.calls.push(`${method} ${path}`);
      const f = w.fails.find((x) => x.times > 0 && x.when(method, path, b));
      if (f) {
        f.times--;
        if (f.mode === "lost") handle(method, path, b, files);
        if (f.mode === "lost" || f.mode === "timeout") throw new Error("timed out");
        return { ok: false, status: Number(f.mode), data: null };
      }
      return handle(method, path, b, files);
    },
    overwrites: async (guildId) => [{ id: guildId, type: 0, deny: String(1 << 11), allow: "0" }, { id: BOT, type: 1, allow: String((1 << 10) | (1 << 11)), deny: "0" }],
    botId: async () => BOT,
    league: async (slug) => (slug === "test" ? structuredClone(w.lg) : null),
    update: async (_id, mutate) => {
      const copy = structuredClone(w.lg.settings);
      const next = mutate(copy);
      if (next === null) return w.readFails ? { ok: false, error: "read failed" } : { ok: true };
      if (w.writeFails?.((next.draft ?? {}) as DraftState, w.state())) return { ok: false, error: "write failed" };
      w.lg.settings = next;
      return { ok: true };
    },
    data: async () => w.data,
    history: async () => w.log,
    ledger: async () => (w.trackerDown ? null : ({ years: [2029, 2030], picks: w.trades, notes: w.notes } as unknown as PickLedger)),
    linked: async (_league, discordId) => w.linked[discordId] ?? [],
    lock: async (_id, busy, fn) => (w.busy ? busy : fn()),
    draw: async (board) => {
      w.drawn.push(board);
      return board.rounds.map((_, i) => ({ data: Buffer.from("png"), filename: `draftboard-r${i + 1}.png`, contentType: "image/png" }));
    },
    emojis: async () => {},
    wait: async (ms) => { w.now += ms; },
    now: () => w.now,
    appUrl: "https://example.test",
  };
  return w;
}
export type World = ReturnType<typeof draftWorld>;
