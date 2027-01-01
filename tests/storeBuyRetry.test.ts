// A buy, use or refund whose answer is lost keeps its request id, so trying again (the same dialog or a reopened one) can't
// act twice.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { post, sendBuy, sendRefund, sendRun, sendUse, unansweredBuy, unansweredBuyQty, unansweredRefund, unansweredUse, type Reply } from "../src/lib/store/post";
import React, { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { BuyDialog } from "../src/components/league/store/StoreClient";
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

const ME = "user-me";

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
  const first = await sendBuy("a", item, open("a", "id-1"), ME, s.send);
  assert.equal(first.unsure, true);
  const again = await sendBuy("a", item, open("a", "id-2"), ME, s.send);
  assert.deepEqual(s.ids, ["id-1", "id-1"]);
  assert.equal(again.retry, true);
  assert.equal(again.unsure, false);
  assert.equal(open("a", "id-3"), "id-3", "settled: the next buy is a new purchase");
});

test("a refusal after a lost try keeps the id: some come before the server looks for the first one", async () => {
  const s = server(lost, reply({ code: "price_changed" }), reply({ code: "busy" }), bought);
  await sendBuy("b", item, open("b", "id-1"), ME, s.send);
  for (let i = 0; i < 2; i++) assert.equal((await sendBuy("b", item, open("b", "new"), ME, s.send)).unsure, true);
  assert.equal((await sendBuy("b", item, open("b", "new"), ME, s.send)).unsure, false);
  assert.deepEqual(s.ids, ["id-1", "id-1", "id-1", "id-1"]);
});

test("an answered buy, bought or refused, leaves nothing behind", async () => {
  for (const answer of [bought, reply({ code: "funds" })]) {
    const s = server(answer);
    const r = await sendBuy("c", item, "id-1", ME, s.send);
    assert.equal(r.unsure, false);
    assert.equal(unansweredBuy("c", item.key, ME), undefined);
  }
});

test("the id is kept while the request is still going, and apart for each league and item", async () => {
  let during: (string | undefined)[] = [];
  await sendBuy("d", item, "id-1", ME, async () => { during = [unansweredBuy("d", item.key, ME), unansweredBuy("e", item.key, ME), unansweredBuy("d", "dev", ME)]; return bought; });
  assert.deepEqual(during, ["id-1", undefined, undefined]);
});

test("a lost buy keeps its id through a reload of the page", async () => {
  const s = server(lost, bought);
  await sendBuy("r", item, "id-1", ME, s.send);
  const page = reloaded();
  assert.notEqual(page.sendBuy, sendBuy, "a new copy of the module");
  assert.equal(page.unansweredBuy("r", item.key, ME), "id-1");
  const again = await page.sendBuy("r", item, "id-2", ME, s.send);
  assert.deepEqual(s.ids, ["id-1", "id-1"]);
  assert.equal(again.unsure, false);
  assert.equal(reloaded().unansweredBuy("r", item.key, ME), undefined, "cleared in storage too");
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
    await page.sendBuy("s", item, "id-1", ME, s.send);
    await page.sendBuy("s", item, "id-2", ME, s.send);
    assert.equal(page.unansweredBuy("s", item.key, ME), cleared ? undefined : "id-1", `${answer.code || answer.status}`);
  }
});

test("a first try that may have charged without saying so keeps its id", async () => {
  const s = server(reply({ code: "unconfirmed", needsAdmin: true }));
  assert.equal((await sendBuy("t", item, "id-1", ME, s.send)).unsure, true);
});

test("storage the browser refuses falls back to the page's memory", async () => {
  const real = globalThis.sessionStorage;
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, get: () => { throw new Error("SecurityError"); } });
  try {
    const s = server(lost, bought);
    await sendBuy("u", item, "id-1", ME, s.send);
    await sendBuy("u", item, "id-2", ME, s.send);
    assert.deepEqual(s.ids, ["id-1", "id-1"]);
  } finally { Object.defineProperty(globalThis, "sessionStorage", { configurable: true, writable: true, value: real }); }
});

// ---------- the calculator and the store page ----------

const step: RunStep = { kind: "ota", key: item.key, label: "OTA", ubItemId: "ub-1", buy: true, price: item.price, add: { AWR: 1 } } as RunStep;
const run = () => { let n = 0; return openRun(null, "plan", 1, () => `run-${++n}`, 1); };

test("a buy lost on the store page is retried by the calculator with the same id, after a reload too", async () => {
  tab.clear();
  const s = server(lost, bought, bought);
  await sendBuy("v", item, "store-id", ME, s.send);
  assert.equal(await reloaded().sendRun("v", 7, [step], run(), () => {}, ME, s.send), null);
  assert.deepEqual(s.ids, ["store-id", "store-id", "run-2"], "the buy, the same buy again, then the use");
});

test("a buy lost in the calculator is retried by the store page with the same id", async () => {
  tab.clear();
  const s = server(lost, reply({ code: "duplicate" }));
  const r = run();
  const stop = await sendRun("w", 7, [step], r, () => {}, ME, s.send);
  assert.equal(stop?.buying, true);
  assert.equal(r.bought.size, 0);
  await reloaded().sendBuy("w", item, "store-id", ME, s.send);
  assert.deepEqual(s.ids, ["run-1", "run-1"]);
});

test("another account in the same tab never picks up the id", async () => {
  tab.clear();
  const s = server(lost, bought);
  await sendBuy("x", item, "mine-1", ME, s.send);
  assert.equal(unansweredBuy("x", item.key, "user-other"), undefined);
  await reloaded().sendBuy("x", item, "theirs-1", "user-other", s.send);
  assert.deepEqual(s.ids, ["mine-1", "theirs-1"]);
  assert.equal(reloaded().unansweredBuy("x", item.key, ME), "mine-1");
});

// ---------- uses and refunds ----------

/** A `post` that answers in turn and keeps what was sent. */
function sent(...answers: Reply[]) {
  const all: { path: string; body: Record<string, unknown> }[] = [];
  const send: typeof post = async (_slug, path, body) => { all.push({ path, body: body as Record<string, unknown> }); return answers.shift()!; };
  return { send, all, ids: () => all.map((x) => x.body.requestId) };
}

test("a lost use and a lost refund keep their ids through a reload, apart from each other, the buy and other accounts", async () => {
  tab.clear();
  const s = sent(lost, lost, reply({ code: "duplicate" }), reply({ code: "duplicate" }));
  await sendUse("y", "ub-1", { players: [{ id: 7 }] }, "use-1", ME, s.send);
  await sendRefund("y", { key: "ota", price: 100 }, "ref-1", ME, s.send);
  assert.equal(unansweredBuy("y", "ota", ME), undefined);
  assert.equal(unansweredUse("y", "ub-1", "user-other"), undefined);
  assert.equal(unansweredRefund("y", "ota", "user-other"), undefined);
  const page = reloaded();
  assert.equal(page.unansweredUse("y", "ub-1", ME), "use-1");
  assert.equal(page.unansweredRefund("y", "ota", ME), "ref-1");
  const use = await page.sendUse("y", "ub-1", { players: [{ id: 8 }] }, "use-2", ME, s.send);
  const refund = await page.sendRefund("y", { key: "ota", price: 100 }, "ref-2", ME, s.send);
  assert.deepEqual(s.ids(), ["use-1", "ref-1", "use-1", "ref-1"]);
  assert.deepEqual([use.retry, use.unsure, refund.retry, refund.unsure], [true, false, true, false]);
  assert.equal(reloaded().unansweredUse("y", "ub-1", ME), undefined);
  // what goes to the routes
  assert.deepEqual(s.all.slice(2), [
    { path: "use", body: { ubItemId: "ub-1", requestId: "use-1", players: [{ id: 8 }] } },
    { path: "refund", body: { itemKey: "ota", requestId: "ref-1", amount: 100 } },
  ]);
});

test("after a lost try only an answer given past the request-id check clears a use's or a refund's id", async () => {
  const use = (send: typeof post, fresh: string) => sendUse("z", "ub-1", {}, fresh, ME, send);
  const refund = (send: typeof post, fresh: string) => sendRefund("z", { key: "ota", price: 100 }, fresh, ME, send);
  for (const [act, key, answer, cleared] of [
    [use, "use", reply({ code: "not_held" }), true], [use, "use", reply({ code: "limit" }), true], [use, "use", reply({ code: "invalid" }), true], [use, "use", bought, true],
    [use, "use", reply({ code: "busy" }), false], [use, "use", reply({ code: "unavailable" }), false], [use, "use", reply({ code: "needs_admin", needsAdmin: true }), false], [use, "use", lost, false],
    [refund, "refund", reply({ code: "ub" }), true], [refund, "refund", bought, true],
    // "can't be refunded here" comes before the look
    [refund, "refund", reply({ code: "not_refundable" }), false], [refund, "refund", reply({ code: "busy" }), false], [refund, "refund", lost, false],
  ] as const) {
    tab.clear();
    const s = sent(lost, answer);
    await act(s.send, "first");
    await act(s.send, "second");
    const kept = [...tab.keys()].some((k) => k.startsWith(`cfm-${key}:`));
    assert.equal(kept, !cleared, `${key} ${answer.code || answer.status}`);
    // the page's memory too, for the next case
    if (kept) await act(sent(bought).send, "done");
  }
});

test("a first answer, used or refused, leaves no use or refund id behind", async () => {
  tab.clear();
  for (const answer of [bought, reply({ code: "not_refundable" }), reply({ code: "invalid" })]) {
    assert.equal((await sendUse("q", "ub-1", {}, "u", ME, sent(answer).send)).unsure, false);
    assert.equal((await sendRefund("q", { key: "ota", price: 100 }, "r", ME, sent(answer).send)).unsure, false);
  }
  assert.equal(tab.size, 0);
});

test("the store page and the calculator send through the helpers, never post on their own", () => {
  for (const f of ["src/components/league/store/StoreClient.tsx", "src/app/l/[slug]/archetypes/StorePlan.tsx"]) {
    assert.doesNotMatch(readFileSync(f, "utf8"), /post\([^)]*"(buy|use|refund)"/, f);
  }
  const page = readFileSync("src/components/league/store/StoreClient.tsx", "utf8");
  for (const call of [/sendBuy\(slug, item, requestId, viewer\)/, /sendUse\(slug, held\.itemId, request, requestId, viewer\)/, /sendRefund\(slug, refund, requestId, viewer\)/]) assert.match(page, call);
});

test("the calculator's use and the Use dialog share the kept id", async () => {
  tab.clear();
  // lost in the dialog, sent again by the calculator (the item is held, so there is nothing to buy)
  const held = { ...step, buy: false } as RunStep;
  const s = sent(lost, reply({ ok: true, status: 200 }));
  await sendUse("cu", "ub-1", { players: [{ id: 7 }] }, "dialog-1", ME, s.send);
  assert.equal(await sendRun("cu", 7, [held], run(), () => {}, ME, s.send), null);
  assert.deepEqual(s.ids(), ["dialog-1", "dialog-1"]);
  assert.deepEqual(s.all[1].body, { ubItemId: "ub-1", requestId: "dialog-1", players: [{ id: 7, add: { AWR: 1 } }] });
  assert.equal(unansweredUse("cu", "ub-1", ME), undefined);
  // and lost in the calculator, sent again by the dialog
  const t = sent(lost, reply({ code: "duplicate" }));
  assert.equal((await sendRun("cv", 7, [held], run(), () => {}, ME, t.send))?.buying, false);
  await sendUse("cv", "ub-1", {}, "dialog-2", ME, t.send);
  assert.deepEqual(t.ids(), ["run-2", "run-2"]);
});

test("a retry the server itself refused shows its answer, not \"No answer came back\"", () => {
  const page = readFileSync("src/components/league/store/StoreClient.tsx", "utf8");
  assert.equal(page.match(/setUnsure\(still\); setRefused\(!r\.lost\);/g)?.length, 3);
  assert.equal(page.match(/unsure && !refused && /g)?.length, 3);
  assert.match(readFileSync("src/app/l/[slug]/archetypes/StorePlan.tsx", "utf8"), /unsure && !\(stopped && !stopped\.reply\.lost\) && /);
});

test("a buy of several sends the quantity (one sends none), and a lost one is tried again under the same id", async () => {
  tab.clear();
  const bodies: Record<string, unknown>[] = [];
  const answers = [lost, reply({ code: "duplicate" }), bought];
  const send: typeof post = async (_slug, _path, body) => { bodies.push(body as Record<string, unknown>); return answers.shift()!; };
  await sendBuy("q3", { ...item, quantity: 3 }, "id-1", ME, send);
  assert.equal((await sendBuy("q3", { ...item, quantity: 2 }, "id-2", ME, send)).unsure, false);
  await sendBuy("q3", { ...item, quantity: 1 }, "id-3", ME, send);
  assert.deepEqual(bodies, [
    { itemKey: item.key, requestId: "id-1", price: item.price, quantity: 3 },
    { itemKey: item.key, requestId: "id-1", price: item.price, quantity: 2 },
    { itemKey: item.key, requestId: "id-3", price: item.price },
  ]);
});

test("the quantity is kept with the unanswered id, through a reload, until a certain answer", async () => {
  tab.clear();
  await sendBuy("k1", { ...item, quantity: 3 }, "id-1", ME, sent(lost).send);
  assert.equal(unansweredBuyQty("k1", item.key, ME), 3);
  // a try that sends no quantity (the calculator's) doesn't change what was kept
  await sendBuy("k1", item, "id-2", ME, sent(lost).send);
  assert.equal(unansweredBuyQty("k1", item.key, ME), 3);
  assert.equal(reloaded().unansweredBuyQty("k1", item.key, ME), 3);
  await sendBuy("k1", { ...item, quantity: 3 }, "id-3", ME, sent(reply({ code: "duplicate" })).send);
  assert.equal(unansweredBuyQty("k1", item.key, ME), undefined);
  assert.equal(tab.size, 0);
});

test("after a lost try of several, a limit's \"room\" refusal forgets the id (the quantity can be changed); \"limit\" doesn't", async () => {
  for (const [code, cleared] of [["room", true], ["limit", false]] as const) {
    tab.clear();
    const s = sent(lost, reply({ code }));
    await sendBuy(`k2-${code}`, { ...item, quantity: 3 }, "id-1", ME, s.send);
    await sendBuy(`k2-${code}`, { ...item, quantity: 3 }, "id-2", ME, s.send);
    assert.equal(unansweredBuy(`k2-${code}`, item.key, ME) === undefined, cleared, code);
    assert.equal(unansweredBuyQty(`k2-${code}`, item.key, ME), cleared ? undefined : 3, code);
  }
});

/** The Buy dialog as it opens: its markup, and its elements so a button can be pressed. */
function openDialog(slug: string, row: { most?: number }, onDone: (t: string) => void) {
  const props = { slug, viewer: ME, item: { key: "ota", label: "OTA", group: "g", price: 15_000, ...row }, balance: 100_000, onClose: () => {}, onStuckClose: () => {}, onDone };
  let tree: ReactNode = null;
  const Open = () => (tree = BuyDialog(props));
  Object.assign(globalThis, { React });
  const html = renderToStaticMarkup(createElement(AppRouterContext.Provider, { value: {} as never }, createElement(Open)));
  const find = (node: ReactNode, want: (e: ReactElement<Record<string, unknown>>) => boolean): ReactElement<Record<string, unknown>> | undefined => {
    if (Array.isArray(node)) { for (const n of node) { const hit = find(n, want); if (hit) return hit; } return undefined; }
    if (!isValidElement<Record<string, unknown>>(node)) return undefined;
    return want(node) ? node : find(node.props.children as ReactNode, want);
  };
  const button = () => find(tree, (e) => e.type === "button" && e.props.className === "btn btn-primary")!;
  return { html, press: () => (button().props.onClick as () => Promise<void>)() };
}

test("a reopened dialog shows and sends the unanswered try's quantity and total, with the picker locked", async () => {
  tab.clear();
  await sendBuy("k3", { key: "ota", price: 15_000, quantity: 3 }, "id-1", ME, sent(lost).send);
  const done: string[] = [];
  // the page's limits now say 2 fit: the try in doubt was of 3, and that is what is tried again
  const d = openDialog("k3", { most: 2 }, (t) => done.push(t));
  assert.match(d.html, /<input id="store-qty"[^>]*disabled=""[^>]*value="3"|<input id="store-qty"[^>]*value="3"[^>]*disabled=""/);
  // both buttons, whether or not the page's limit would have stopped "+" anyway
  for (const html of [d.html, openDialog("k3", { most: 9 }, () => {}).html]) {
    assert.equal(html.match(/<button[^>]*disabled=""[^>]*aria-label="One (fewer|more)"|<button[^>]*aria-label="One (fewer|more)"[^>]*disabled=""/g)?.length, 2);
  }
  assert.match(d.html, /45,000 Tickets/);
  assert.match(d.html, />Try again</);
  const bodies: unknown[] = [], real = globalThis.fetch;
  globalThis.fetch = (async (_url: string, init: RequestInit) => { bodies.push(JSON.parse(String(init.body))); return { ok: true, status: 200, json: async () => ({ ok: true }) }; }) as unknown as typeof fetch;
  try { await d.press(); } finally { globalThis.fetch = real; }
  assert.deepEqual(bodies, [{ itemKey: "ota", requestId: "id-1", price: 15_000, quantity: 3 }]);
  assert.deepEqual(done, ["Bought 3 x OTA for 45,000 Tickets"]);
  assert.equal(unansweredBuy("k3", "ota", ME), undefined);
});

test("a new dialog starts at one, open to change, and its button and total follow the quantity", () => {
  tab.clear();
  const d = openDialog("k4", { most: 4 }, () => {});
  assert.match(d.html, /<input id="store-qty"[^>]*value="1"/);
  assert.doesNotMatch(d.html, /<input id="store-qty"[^>]*disabled/);
  assert.match(d.html, />Buy for 15,000</);
  // a picked quantity can't be clicked in here: the wiring from it to what is shown and sent
  const page = readFileSync("src/components/league/store/StoreClient.tsx", "utf8");
  for (const wired of [/const item = \{ \.\.\.row, quantity: qty \};/, /const total = item\.price \* qty, name = unitsOf\(item\.label, qty\);/, /`Buy for \$\{fmt\(total\)\}`/, /onChange=\{\(e\) => pick\(e\.target\.value\)\}/]) assert.match(page, wired);
});
