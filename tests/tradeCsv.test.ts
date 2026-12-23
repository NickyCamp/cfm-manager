// The trade log download: names can't become spreadsheet formulas, and unread voids give no file rather than one that
// shows voided bets as standing. Fakes only (tests/fixtures/discordWorld.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { discordWorld } from "./fixtures/discordWorld";
import { logged } from "./fakeLeagues";
import { csvCell } from "../src/lib/csv";
import { standInSupabaseUser } from "../src/lib/supabase/server";
import { auditTrades } from "../src/lib/marketStore";
import { prizeBook } from "../src/lib/marketMode";
import { getLeagueData } from "../src/lib/league/load";
import { GET } from "../src/app/api/leagues/[slug]/markets/trades/route";

test("csvCell: formula starts are quoted off, numbers and ordinary text stay", () => {
  for (const [v, out] of [["=1+1", "'=1+1"], ["+A1", "'+A1"], ["-cmd|x", "'-cmd|x"], ["@SUM(A1)", "'@SUM(A1)"], ["\tx", "'\tx"], ["\rx", "\"'\rx\""], ['=HYPERLINK("a","b")', `"'=HYPERLINK(""a"",""b"")"`],
    ["-25", "-25"], ["-2.50", "-2.50"], ["Member", "Member"], ["a,b", "\"a,b\""], [null, ""], [12, "12"]] as const) assert.equal(csvCell(v), out, JSON.stringify(v));
});

const trade = (league: string, id: number, user: string) => ({ id, league_id: league, season: 20271, user_id: user, market_key: "game-3", outcome_id: "1", side: "yes", kind: "buy", qty: 5, amount: 100, created_at: "2027-09-01T00:00:00Z" });

test("auditTrades: unread voids throw", async () => {
  const w = discordWorld();
  w.db.tables.market_trades = [trade(w.id, 1, "u")];
  assert.equal((await auditTrades(w.id, 20271)).length, 1);
  w.db.hooks.fail = (op) => (op.table === "market_trade_voids_live" ? { message: "read failed" } : null);
  await assert.rejects(auditTrades(w.id, 20271), /read failed/);
});

test("the download: a name starting with = is inert, and a failed read gives no file", async (t) => {
  const w = discordWorld({ settings: { tickets: { mode: "prize" } } });
  const d = (await getLeagueData(w.slug))!;
  w.db.tables.market_trades = [{ ...trade(w.id, 1, "u"), season: prizeBook(2027, d.season.week) }];
  w.db.tables.ea_connections = [{ user_id: "u", persona_name: "=cmd()" }];
  const before = { ...process.env };
  process.env = { ...before, NEXT_PUBLIC_SUPABASE_URL: "http://stand-in.invalid", NEXT_PUBLIC_SUPABASE_ANON_KEY: "stand-in", SUPABASE_SERVICE_ROLE_KEY: "stand-in" };
  delete process.env.LOCAL_LEAGUE_DATA;
  standInSupabaseUser({ from: w.db.client.from, auth: { getUser: async () => ({ data: { user: null } }) } });
  t.after(() => { process.env = before; standInSupabaseUser(null); });
  const get = () => GET(new Request("https://example.test/x"), { params: Promise.resolve({ slug: w.slug }) });
  const ok = await get();
  assert.equal(ok.status, 200);
  const csv = await ok.text();
  assert.ok(csv.split("\n").length > 2, csv);
  assert.match(csv, /,'=cmd\(\),/);
  w.db.hooks.fail = (op) => (op.table === "market_trade_voids_live" ? { message: "read failed" } : null);
  const r = await logged(get);
  assert.equal(r.result.status, 502);
});
