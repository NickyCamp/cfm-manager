// A made-up league with its Discord server, for the bot's failed-save tests: an in-memory stand-in for Supabase (through
// standInSupabaseAdmin), a fake Discord (globalThis.fetch) and a league data file in a temp folder (LOCAL_LEAGUE_DATA).
// No network, no real Supabase client; every id and name is made up.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { standInSupabaseAdmin } from "../../src/lib/supabase/server";
import type { LeagueData } from "../../src/lib/league/types";

export type Row = Record<string, unknown>;
type Fail = { message: string; code?: string };
export type Op = { table: string; kind: "select" | "update" | "insert" | "upsert" | "delete"; payload?: Row };

// ---------- the database ----------

export function fakeSupabase(tables: Record<string, Row[]>) {
  const hooks: {
    /** An error to answer with instead of doing the operation. */
    fail?: (op: Op) => Fail | null | undefined;
    /** Runs before an operation: another writer getting in first. */
    before?: (op: Op) => void;
    rpc?: (name: string, args: Row) => { data: unknown; error: Fail | null };
    user?: (id: string) => { data: { user: Row | null }; error: Fail | null };
  } = {};
  const users: Row[] = [];
  let ids = 1000;
  const get = (r: Row, col: string): unknown => col.split(/->>?/).reduce<unknown>((v, k) => (v == null ? v : (v as Row)[k]), r);
  const like = (pattern: string) => new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/[%*]/g, ".*")}$`);
  const from = (table: string) => {
    const tests: ((r: Row) => boolean)[] = [];
    const op: Op = { table, kind: "select" };
    let payload: Row[] = [], one = false, head = false, cols = "", span: [number, number] | null = null;
    const sorts: [string, boolean][] = [];
    const add = (t: (r: Row) => boolean) => { tests.push(t); return q; };
    const shape = (r: Row) => (!cols.includes("->") ? r : Object.fromEntries(cols.split(",").map((c) => {
      const [alias, p] = c.includes(":") ? c.trim().split(":") : [c.trim(), c.trim()];
      return [alias, get(r, p) ?? null];
    })));
    const run = () => {
      op.payload = payload[0];
      hooks.before?.(op);
      const failed = hooks.fail?.(op);
      if (failed) return { data: null, count: null, error: failed };
      const rows = (tables[table] ||= []);
      if (op.kind === "insert" || op.kind === "upsert") {
        const added = payload.map((p) => ({ id: ids++, created_at: new Date().toISOString(), ...structuredClone(p) }));
        rows.push(...added);
        return { data: one ? added[0] : added, error: null };
      }
      let hit = rows.filter((r) => tests.every((t) => t(r)));
      if (op.kind === "delete") { tables[table] = rows.filter((r) => !hit.includes(r)); return { data: null, error: null }; }
      if (op.kind === "update") {
        for (const r of hit) {
          Object.assign(r, structuredClone(payload[0]));
          if (table === "leagues" && payload[0].settings) r.settings_rev = Number(r.settings_rev) + 1; // migration 0011's trigger
        }
      }
      if (head) return { data: null, count: hit.length, error: null };
      if (sorts.length) hit = [...hit].sort((x, y) => {
        for (const [c, asc] of sorts) {
          const a = get(x, c) as number | string, b = get(y, c) as number | string;
          if (a !== b) return (a < b ? -1 : 1) * (asc ? 1 : -1);
        }
        return 0;
      });
      if (span) hit = hit.slice(span[0], span[1] + 1);
      const out = hit.slice(0, 1000).map(shape);
      return { data: structuredClone(one ? (out[0] ?? null) : out), error: null };
    };
    const q = {
      select: (c?: string, o?: { head?: boolean }) => { cols = c ?? ""; head = Boolean(o?.head); return q; },
      insert: (p: Row | Row[]) => { op.kind = "insert"; payload = Array.isArray(p) ? p : [p]; return q; },
      upsert: (p: Row | Row[]) => { op.kind = "upsert"; payload = Array.isArray(p) ? p : [p]; return q; },
      update: (p: Row) => { op.kind = "update"; payload = [p]; return q; },
      delete: () => { op.kind = "delete"; return q; },
      single: () => { one = true; return q; },
      maybeSingle: () => { one = true; return q; },
      order: (c: string, o?: { ascending?: boolean }) => { sorts.push([c, o?.ascending !== false]); return q; },
      limit: () => q, abortSignal: () => q,
      range: (f: number, t: number) => { span = [f, t]; return q; },
      eq: (c: string, v: unknown) => add((r) => get(r, c) === v),
      neq: (c: string, v: unknown) => add((r) => get(r, c) !== v),
      in: (c: string, v: unknown[]) => add((r) => v.includes(get(r, c))),
      is: (c: string) => add((r) => get(r, c) == null),
      not: (c: string) => add((r) => get(r, c) != null),
      contains: () => add(() => false),
      like: (c: string, v: string) => add((r) => like(v).test(String(get(r, c)))),
      lt: (c: string, v: number | string) => add((r) => (get(r, c) as number | string) < v),
      gt: (c: string, v: number | string) => add((r) => (get(r, c) as number | string) > v),
      gte: (c: string, v: number | string) => add((r) => (get(r, c) as number | string) >= v),
      lte: (c: string, v: number | string) => add((r) => (get(r, c) as number | string) <= v),
      or: (s: string) => add((r) => s.split(",").some((part) => { const [c, o, ...v] = part.split("."); return o === "like" ? like(v.join(".")).test(String(get(r, c))) : get(r, c) === v.join("."); })),
      then: (ok: (v: unknown) => unknown, no?: (e: unknown) => unknown) => Promise.resolve().then(run).then(ok, no),
    };
    return q;
  };
  const client = {
    from,
    rpc: (name: string, args: Row) => {
      const out = hooks.rpc?.(name, args) ?? { data: null, error: null };
      return { abortSignal() { return this; }, then: (ok: (v: unknown) => unknown, no?: (e: unknown) => unknown) => Promise.resolve(out).then(ok, no) };
    },
    auth: { admin: {
      getUserById: async (id: string) => hooks.user?.(id) ?? { data: { user: users.find((u) => u.id === id) ?? null }, error: null },
      listUsers: async () => ({ data: { users: users.map((u) => structuredClone(u)) }, error: null }),
    } },
  };
  return { client, hooks, users, tables };
}

// ---------- Discord ----------

export type Call = { method: string; path: string; body: Row };
type Channel = { id: string; name: string; type: number; parent_id?: string };
/** "throw": the call times out. "hang": it's never answered. */
export type Answer = Response | "throw" | "hang" | undefined;

export const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });

export type FakeDiscord = {
  channels: Channel[]; calls: Call[]; roles: Row[]; ids: number;
  /** An answer of the test's own for a call. */
  on?: (method: string, path: string, body: Row) => Answer;
  add(c: Partial<Channel> & { name: string }): string;
  sent(method: string, path: RegExp): Call[];
  fetch: typeof fetch;
};

export function fakeDiscord(guildId: string): FakeDiscord {
  const d: FakeDiscord = {
    channels: [] as Channel[],
    calls: [] as Call[],
    roles: [{ id: "role-admin", name: "Admin", permissions: "0" }] as Row[],
    ids: 0,
    add(c) { const ch = { id: `c${++d.ids}`, type: 0, ...c }; d.channels.push(ch); return ch.id; },
    sent: (method, path) => d.calls.filter((c) => c.method === method && path.test(c.path)),
    fetch: (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = String(input);
      if (!url.startsWith("https://discord.com/api/v10")) return new Response("", { status: 404 });
      const p = url.slice("https://discord.com/api/v10".length).split("?")[0], method = init.method || "GET";
      const raw = init.body instanceof FormData ? String(init.body.get("payload_json")) : typeof init.body === "string" ? init.body : "";
      const body = (raw ? JSON.parse(raw) : {}) as Row;
      d.calls.push({ method, path: p, body });
      const own = d.on?.(method, p, body);
      if (own === "throw") throw new DOMException("The operation timed out.", "TimeoutError");
      if (own === "hang") return new Promise<Response>(() => {});
      if (own) return own;
      let m: RegExpExecArray | null;
      if (p === "/users/@me") return json({ id: "bot" });
      if (p === `/guilds/${guildId}/roles`) return json(d.roles);
      if (p.startsWith(`/guilds/${guildId}/members/`)) return json({ roles: [] });
      if (p === `/guilds/${guildId}/channels`) {
        if (method === "GET") return json(d.channels);
        const id = d.add(body as Channel);
        return json({ id });
      }
      if ((m = /^\/channels\/([^/]+)$/.exec(p))) {
        const ch = d.channels.find((c) => c.id === m![1]);
        if (!ch) return json({ message: "Unknown Channel" }, 404);
        if (method === "DELETE") d.channels = d.channels.filter((c) => c !== ch);
        if (method === "PATCH") Object.assign(ch, body);
        return json({ ...ch, guild_id: guildId });
      }
      if (/\/messages$/.test(p)) return method === "GET" ? json([]) : json({ id: `m${++d.ids}` });
      return json({});
    }) as typeof fetch,
  };
  return d;
}

// ---------- the league ----------

const NAMES = [["Carolina", "Panthers", "CAR"], ["Los Angeles", "Rams", "LA"], ["Pittsburgh", "Steelers", "PIT"], ["Miami", "Dolphins", "MIA"]];
const zero = { w: 0, l: 0, t: 0, pct: 0, divW: 0, divL: 0, divT: 0, confW: 0, confL: 0, confT: 0, homeW: 0, homeL: 0, homeT: 0, awayW: 0, awayL: 0, awayT: 0, pf: 0, pa: 0, streak: 0, seed: 0, rank: 0 };

/** Week 2 of 2027 (week index 1): games 1-2 were last week (game 2 never played), games 3-4 are this week's. */
export function smallLeague(): LeagueData {
  const teams = NAMES.map(([city, name, abbr], k) => ({
    id: k + 1, abbr, city, name, primary: "#203731", secondary: "#ffb612", division: "NFC South", conference: "NFC", user: `user${k + 1}`, ovr: 80,
    cap: { room: 20_000_000, spent: 200_000_000, available: 20_000_000 }, rec: { ...zero }, ranks: { offYds: 1, defYds: 1, offPass: 1, offRush: 1, defPass: 1, defRush: 1 },
  }));
  const players = teams.map((t) => ({
    id: 100 + t.id, team: t.id, first: "Pat", last: `Player${t.id}`, pos: "WR", age: 25, ovr: 80, dev: 0, jersey: 10, yearsPro: 3, college: "State", height: 72, weight: 200,
    draft: { round: 1, pick: t.id, year: 2024 }, ps: false, ir: false, injury: 0, abilities: [],
    contract: { length: 4, yearsLeft: 3, salary: 3_000_000, bonus: 2_000_000, capHit: 3_500_000, releaseSavings: 2_000_000, releasePenalty: 1_500_000 },
  }));
  const game = (id: number, week: number, away: number, home: number, final: boolean) =>
    ({ id, stage: 1, week, away, home, as: final ? 17 : 0, hs: final ? 21 : 0, final, simmed: final ? false : null, gotw: false });
  return {
    version: 1, builtAt: "2027-09-10T00:00:00.000Z", pulledAt: "2027-09-10T00:00:00.000Z",
    season: { year: 2027, stage: 1, week: 1, title: "Week 2", secsSinceAdvance: null },
    weeks: [], teams, players, lines: [], teamGames: [],
    games: [game(1, 0, 2, 1, true), game(2, 0, 4, 3, false), game(3, 1, 1, 3, false), game(4, 1, 2, 4, false)],
  } as unknown as LeagueData;
}

let made = 0;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "discord-world-"));
process.env.LOCAL_LEAGUE_DATA = dir;
process.env.DISCORD_BOT_TOKEN = "test";
process.env.EA_TOKEN_KEY = "test-key";
process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));

/** A fresh league (its own id, slug and server, so no cache carries over), installed as the database and as Discord. */
export function discordWorld(o: { settings?: Row; data?: LeagueData; slug?: string; tables?: Record<string, Row[]> } = {}) {
  const n = ++made;
  const id = `league-${n}`, guild = `guild-${n}`, slug = o.slug ?? `tst${n}`;
  const data = o.data ?? smallLeague();
  fs.writeFileSync(path.join(dir, `${slug}.json`), JSON.stringify(data));
  const db = fakeSupabase({
    leagues: [{ id, slug, name: "Test League", is_public: true, settings_rev: 1, last_synced_at: null, settings: { discord: { guildId: guild }, ...structuredClone(o.settings ?? {}) } }],
    ...(o.tables ?? {}),
  });
  const discord = fakeDiscord(guild);
  standInSupabaseAdmin(db.client);
  globalThis.fetch = discord.fetch;
  const row = () => db.tables.leagues[0];
  const settings = () => row().settings as Row;
  /** Every save of the settings `when` picks now fails (the lock claims of other runs still work). */
  const failSave = (when: (next: Row, now: Row) => boolean) => {
    db.hooks.fail = (op) => (op.table === "leagues" && op.kind === "update" && when(op.payload!.settings as Row, settings()) ? { message: "write failed" } : null);
  };
  const changes = (key: string) => (next: Row, now: Row) => JSON.stringify(next[key]) !== JSON.stringify(now[key]);
  const lg = () => structuredClone({ id, slug, name: "Test League", is_public: true, settings: settings() });
  return { id, slug, guild, data, db, discord, row, settings, lg, failSave, changes };
}
