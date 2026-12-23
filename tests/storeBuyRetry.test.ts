// A buy whose answer is lost keeps its request id, so trying again (the same dialog or a reopened one) can't charge twice.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { post, sendBuy, sendRun, unansweredBuy, type Reply } from "../src/lib/store/post";
import { openRun, type RunStep } from "../src/lib/store/plan";

/** The tab's sessionStorage (CI's Node has none). It stays through a reload; the page's own memory doesn't. */
const tab = new Map<string, string>();
const fake = { getItem: (k: string) => tab.get(k) ?? null, setItem: (k: string, v: string) => { tab.set(k, v); }, removeItem: (k: string) => { tab.delete(k); } };
Object.defineProperty(globalThis, "sessionStorage", { configurable: true, writable: true, value: fake });

/** The store's requests as a freshly loaded page has them: the module read again, with empty memory. */
function reloaded(): typeof import("../src/lib/store/post") {
  const load = createRequire(__filename);
  delete load.cache[load.resolve("../src/lib/store/post")];
  return load("../src/lib/store/post");
}

const item = { key: "ota", price: 100 };
const reply = (over: Partial<Reply>): Reply => ({ ok: false, status: 409, code: "", error: "no", errors: [], needsAdmin: false, lost: false, body: {}, ...over });
const bought = reply({ ok: true, status: 200, error: "" });
const lost = reply({ status: 0, lost: true });

/** A `post` that answers with `answers` in turn and notes the request ids sent. */
function server(...answers: Reply[]) {
  const ids: string[] = [];
  const send: typeof post = async (_slug, _path, body) => { ids.push((body as { requestId: string }).requestId); return answers.shift()!; };
  return { send, ids };
}

/** A dialog's own new id: sendBuy sends the kept one instead when there is one. */
const open = (_slug: string, fresh: string) => fresh;

async function withFetch<T>(fetcher: () => Promise<Response>, run: () => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  globalThis.fetch = fetcher as typeof fetch;
  try { return await run(); } finally { globalThis.fetch = real; }
}

test("post: no answer, a gateway's page and a cut-off body are lost; a route's refusal isn't", async () => {
  const get = (f: () => Promise<Response>) => withFetch(f, () => post("lg", "buy", {}));
  const none = await get(async () => { throw new TypeError("fetch failed"); });
  assert.equal(none.lost, true);
  assert.equal(none.status, 0);
  assert.equal((await get(async () => new Response("<html>timeout</html>", { status: 504 }))).lost, true);
  assert.equal((await get(async () => new Response('{"ok":tr', { status: 200 }))).lost, true);
  const refused = await get(async () => Response.json({ ok: false, error: "Not enough Tickets." }, { status: 409 }));
  assert.equal(refused.lost, false);
  assert.equal(refused.error, "Not enough Tickets.");
  assert.equal((await get(async () => Response.json({ ok: true }))).ok, true);
});

test("a lost buy keeps its id through closing and reopening, until the server says it was already sent", async () => {
  const s = server(lost, reply({ code: "duplicate" }));
  const first = await sendBuy("a", item, open("a", "id-1"), s.send);
  assert.equal(first.unsure, true);
  const again = await sendBuy("a", item, open("a", "id-2"), s.send);
  assert.deepEqual(s.ids, ["id-1", "id-1"]);
  assert.equal(again.retry, true);
  assert.equal(again.unsure, false);
  assert.equal(open("a", "id-3"), "id-3", "settled: the next buy is a new purchase");
});

test("a refusal after a lost try keeps the id: some come before the server looks for the first one", async () => {
  const s = server(lost, reply({ code: "price_changed" }), reply({ code: "busy" }), bought);
  await sendBuy("b", item, open("b", "id-1"), s.send);
  for (let i = 0; i < 2; i++) assert.equal((await sendBuy("b", item, open("b", "new"), s.send)).unsure, true);
  assert.equal((await sendBuy("b", item, open("b", "new"), s.send)).unsure, false);
  assert.deepEqual(s.ids, ["id-1", "id-1", "id-1", "id-1"]);
});

test("an answered buy, bought or refused, leaves nothing behind", async () => {
  for (const answer of [bought, reply({ code: "funds" })]) {
    const s = server(answer);
    const r = await sendBuy("c", item, "id-1", s.send);
    assert.equal(r.unsure, false);
    assert.equal(unansweredBuy("c", item.key), undefined);
  }
});

test("the id is kept while the request is still going, and apart for each league and item", async () => {
  let during: (string | undefined)[] = [];
  await sendBuy("d", item, "id-1", async () => { during = [unansweredBuy("d", item.key), unansweredBuy("e", item.key), unansweredBuy("d", "dev")]; return bought; });
  assert.deepEqual(during, ["id-1", undefined, undefined]);
});

test("a lost buy keeps its id through a reload of the page", async () => {
  const s = server(lost, bought);
  await sendBuy("r", item, "id-1", s.send);
  const page = reloaded();
  assert.notEqual(page.sendBuy, sendBuy, "a new copy of the module");
  assert.equal(page.unansweredBuy("r", item.key), "id-1");
  const again = await page.sendBuy("r", item, "id-2", s.send);
  assert.deepEqual(s.ids, ["id-1", "id-1"]);
  assert.equal(again.unsure, false);
  assert.equal(reloaded().unansweredBuy("r", item.key), undefined, "cleared in storage too");
});

test("only a certain answer clears a lost buy's id", async () => {
  for (const [answer, cleared] of [
    [bought, true], [reply({ code: "duplicate" }), true], [reply({ code: "funds" }), true], [reply({ code: "not_in_store" }), true], [reply({ code: "ub" }), true],
    [lost, false], [reply({ code: "limit" }), false], [reply({ code: "unavailable" }), false], [reply({ status: 401 }), false],
    [reply({ code: "needs_admin", needsAdmin: true }), false],
  ] as const) {
    tab.clear();
    const s = server(lost, answer);
    const page = reloaded();
    await page.sendBuy("s", item, "id-1", s.send);
    await page.sendBuy("s", item, "id-2", s.send);
    assert.equal(page.unansweredBuy("s", item.key), cleared ? undefined : "id-1", `${answer.code || answer.status}`);
  }
});

test("a first try that may have charged without saying so keeps its id", async () => {
  const s = server(reply({ code: "unconfirmed", needsAdmin: true }));
  assert.equal((await sendBuy("t", item, "id-1", s.send)).unsure, true);
});

test("storage the browser refuses falls back to the page's memory", async () => {
  const real = globalThis.sessionStorage;
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, get: () => { throw new Error("SecurityError"); } });
  try {
    const s = server(lost, bought);
    await sendBuy("u", item, "id-1", s.send);
    await sendBuy("u", item, "id-2", s.send);
    assert.deepEqual(s.ids, ["id-1", "id-1"]);
  } finally { Object.defineProperty(globalThis, "sessionStorage", { configurable: true, writable: true, value: real }); }
});

// ---------- the calculator and the store page ----------

const step: RunStep = { kind: "ota", key: item.key, label: "OTA", ubItemId: "ub-1", buy: true, price: item.price, add: { AWR: 1 } } as RunStep;
const run = () => { let n = 0; return openRun(null, "plan", 1, () => `run-${++n}`, 1); };

test("a buy lost on the store page is retried by the calculator with the same id, after a reload too", async () => {
  tab.clear();
  const s = server(lost, bought, bought);
  await sendBuy("v", item, "store-id", s.send);
  assert.equal(await reloaded().sendRun("v", 7, [step], run(), () => {}, s.send), null);
  assert.deepEqual(s.ids, ["store-id", "store-id", "run-2"], "the buy, the same buy again, then the use");
});

test("a buy lost in the calculator is retried by the store page with the same id", async () => {
  tab.clear();
  const s = server(lost, reply({ code: "duplicate" }));
  const r = run();
  const stop = await sendRun("w", 7, [step], r, () => {}, s.send);
  assert.equal(stop?.buying, true);
  assert.equal(r.bought.size, 0);
  await reloaded().sendBuy("w", item, "store-id", s.send);
  assert.deepEqual(s.ids, ["run-1", "run-1"]);
});

test("both pages buy through sendBuy, never post on their own", () => {
  for (const f of ["src/components/league/store/StoreClient.tsx", "src/app/l/[slug]/archetypes/StorePlan.tsx"]) {
    assert.doesNotMatch(readFileSync(f, "utf8"), /post\([^)]*"buy"/, f);
  }
});
