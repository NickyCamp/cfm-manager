// A buy whose answer is lost keeps its request id, so trying again (the same dialog or a reopened one) can't charge twice.
import { test } from "node:test";
import assert from "node:assert/strict";
import { post, sendBuy, unansweredBuy, type Reply } from "../src/lib/store/post";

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

/** What the dialog does when it opens: the kept id, else a new one. */
const open = (slug: string, fresh: string) => unansweredBuy(slug, item.key) ?? fresh;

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
