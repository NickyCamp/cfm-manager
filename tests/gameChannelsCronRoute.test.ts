// The game channels cron: a live check that crashes is logged. No network, no real Supabase client (with no project address
// none can be made).
import { test } from "node:test";
import assert from "node:assert/strict";
import { GET } from "../src/app/api/cron/game-channels/route";
import { logged } from "./fakeLeagues";

delete process.env.LOCAL_LEAGUE_DATA;
delete process.env.NEXT_PUBLIC_SUPABASE_URL;
process.env.SUPABASE_SERVICE_ROLE_KEY = "made-up";
process.env.CRON_SECRET = "test-secret";

test("a live check that crashes is logged", async (t) => {
  // it only asks EA in the first quarter of an hour
  t.mock.method(Date.prototype, "getUTCMinutes", () => 0);
  const req = new Request("https://example.invalid/api/cron/game-channels", { headers: { authorization: "Bearer test-secret" } });
  // the channels' own part can't run here either, and still says so by failing
  const { log } = await logged(() => assert.rejects(GET(req)));
  assert.match(log, /game channels cron: the live check failed supabaseUrl is required/);
});
