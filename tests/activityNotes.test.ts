import { test } from "node:test";
import assert from "node:assert/strict";
import { _test, type ActivityState } from "../src/lib/discord/activity";
import type { LinkedLeague } from "../src/lib/discord/links";
import type { LeagueData } from "../src/lib/league/types";

// The sync worker writes what a run returns into the league's sync report and the workflow log, both public.
test("a run's returned note names teams only; the Discord post still names the users", async () => {
  const team = (id: number, abbr: string, user: string) => ({ id, abbr, user, name: abbr, city: abbr });
  const d = {
    pulledAt: "2026-01-20T00:00:00.000Z",
    season: { year: 2027, stage: 1, week: 2, title: "Week 3" },
    teams: [team(1, "NO", "TestAccountOne"), team(2, "ATL", "TestAccountTwo")],
    games: [{ id: 7, stage: 1, week: 0, away: 1, home: 2, as: 14, hs: 10, final: true, simmed: false, forced: { kind: "sim" } }],
    weeks: [], players: [], lines: [],
  } as unknown as LeagueData;
  const st: ActivityState = {
    categoryId: "c", channelId: "ch", seasonChannelId: "s", cycleChannelId: "y", totalsMessageId: "t",
    season: 2027, start: "1:0", games: {}, wrapped: ["1:0", "1:1"],
  };
  st.games["7"] = { wk: "1:0", how: "played", by: { "1": { u: "TestAccountOne", s: "P" }, "2": { u: "TestAccountTwo", s: "P" } } };

  const posts: string[] = [];
  const realFetch = globalThis.fetch, realError = console.error;
  console.error = () => {}; // the charts can't be drawn under the test runner, and runActivity logs that
  const env = ["DISCORD_BOT_TOKEN", "NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY"] as const;
  const before = env.map((k) => process.env[k]);
  process.env.DISCORD_BOT_TOKEN = "test";
  process.env.NEXT_PUBLIC_SUPABASE_URL = "http://localhost:1";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test";
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).includes("discord.com")) posts.push(String(init?.body ?? ""));
    const body = String(url).includes("discord.com") ? { id: "1" } : [{ id: "L1", settings: {}, settings_rev: 1 }];
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const result = await _test.runActivity({ id: "L1", slug: "one", name: "One", is_public: true, settings: {} } as LinkedLeague, st, d);
    assert.equal(result, "Activity: recounted NO @ ATL.");
    assert.ok(posts.some((p) => p.includes("Recounted") && p.includes("TestAccountOne")));
  } finally {
    globalThis.fetch = realFetch;
    console.error = realError;
    env.forEach((k, i) => { if (before[i] === undefined) delete process.env[k]; else process.env[k] = before[i]; });
  }
});
