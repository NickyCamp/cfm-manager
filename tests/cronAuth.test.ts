// The cron routes run only for the CRON_SECRET holder; with no secret set nothing runs, whatever the caller calls itself.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { logged } from "./fakeLeagues";
import { GET as sync } from "../src/app/api/cron/sync/route";
import { GET as gameChannels } from "../src/app/api/cron/game-channels/route";
import { GET as storeTracker } from "../src/app/api/cron/store-tracker/route";

delete process.env.SUPABASE_SERVICE_ROLE_KEY;
delete process.env.GITHUB_DISPATCH_TOKEN;
afterEach(() => { delete process.env.CRON_SECRET; });

const routes = { sync, gameChannels, storeTracker };
const req = (headers: Record<string, string> = {}) => new Request("https://example.invalid/api/cron/x", { headers });

test("no secret set: refused with 500 and logged, even for Vercel's user agent", async () => {
  for (const secret of [undefined, "", "  "]) {
    if (secret === undefined) delete process.env.CRON_SECRET; else process.env.CRON_SECRET = secret;
    for (const [name, get] of Object.entries(routes)) {
      const { result, log } = await logged(() => get(req({ "user-agent": "vercel-cron/1.0", authorization: "Bearer " })));
      assert.equal(result.status, 500, name);
      assert.match(log, /CRON_SECRET is not set/, name);
    }
  }
});

test("a wrong or missing Bearer token is refused", async () => {
  process.env.CRON_SECRET = "right";
  for (const [name, get] of Object.entries(routes)) {
    const others: Record<string, string>[] = [{ "user-agent": "vercel-cron/1.0" }, { authorization: "Bearer wrong" }, { authorization: "right" }];
    for (const headers of others) {
      assert.equal((await get(req(headers))).status, 401, `${name} ${JSON.stringify(headers)}`);
    }
  }
});

test("the secret runs the job", async () => {
  process.env.CRON_SECRET = "right";
  const r = await sync(req({ authorization: "Bearer right" }));
  assert.deepEqual(await r.json(), { started: false });
});
