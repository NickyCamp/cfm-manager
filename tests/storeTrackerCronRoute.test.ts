// The store tracker cron: a crashed run is logged and answered 500, so Vercel shows it. No network, no real Supabase client
// (without the service key none can be made).
import { test } from "node:test";
import assert from "node:assert/strict";
import { GET } from "../src/app/api/cron/store-tracker/route";
import { storeTrackerCron } from "../src/lib/discord/storeTracker";
import { logged } from "./fakeLeagues";

delete process.env.SUPABASE_SERVICE_ROLE_KEY;
process.env.CRON_SECRET = "test-secret";

test("a run that crashes is logged and answered 500", async () => {
  const req = new Request("https://example.invalid/api/cron/store-tracker", { headers: { authorization: "Bearer test-secret" } });
  const { result, log } = await logged(() => GET(req));
  assert.equal(result.status, 500);
  assert.match(log, /store tracker cron failed.*SUPABASE_SERVICE_ROLE_KEY/);
});

test("not being able to list the leagues is a crash too, not a 200", async () => {
  const q = { select: () => q, not: async () => ({ data: null, error: { message: "timeout" } }) };
  await logged(() => assert.rejects(storeTrackerCron(() => ({ from: () => q }) as never), /couldn't list leagues: timeout/));
});
