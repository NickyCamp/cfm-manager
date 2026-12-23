// Sign-in links can't be used to put a visitor into someone else's account: only the site's own pages may post to the
// routes that start a session, and a link for another account waits for a tap. Fakes only, no network.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { standInSupabaseUser } from "../src/lib/supabase/server";
import { isSameOrigin, isSameOriginJson } from "../src/lib/store/csrf";
import { POST as session } from "../src/app/auth/finish/session/route";
import { POST as verify } from "../src/app/auth/confirm/verify/route";
import { finishRequest } from "../src/app/auth/finish/finishRequest";
import { SwitchAccount } from "../src/app/auth/finish/SwitchAccount";

(globalThis as { React?: unknown }).React = React;
afterEach(() => standInSupabaseUser(null));

type User = { id: string; email: string };
const LINK: User = { id: "u-link", email: "link@example.test" };
const MINE: User = { id: "u-mine", email: "mine@example.test" };

function fakeAuth(o: { current?: User | null; link?: User | null; linkError?: { name?: string; status?: number; message: string }; currentError?: { name?: string; status?: number; message: string } } = {}) {
  const done: string[] = [];
  standInSupabaseUser({ auth: {
    getUser: async (jwt?: string) => {
      if (jwt) return { data: { user: o.linkError ? null : o.link === undefined ? LINK : o.link }, error: o.linkError ?? null };
      if (o.currentError) return { data: { user: null }, error: o.currentError };
      return { data: { user: o.current ?? null }, error: o.current ? null : { name: "AuthSessionMissingError", status: 400, message: "Auth session missing!" } };
    },
    setSession: async () => { done.push("setSession"); return { error: null }; },
    verifyOtp: async () => { done.push("verifyOtp"); return { error: null }; },
  } });
  return done;
}

const SITE = "https://site.example.test";
const own = { "content-type": "application/json", origin: SITE, host: "site.example.test", "sec-fetch-site": "same-origin" };
const post = (headers: Record<string, string>, body: Record<string, unknown> = {}) =>
  session(new Request(`${SITE}/auth/finish/session`, { method: "POST", headers, body: JSON.stringify({ access_token: "a", refresh_token: "r", ...body }) }));

test("isSameOrigin: Sec-Fetch-Site decides when sent, else the Origin's host", () => {
  const h = (x: Record<string, string>) => new Headers(x);
  assert.equal(isSameOrigin(h({ "sec-fetch-site": "same-origin" })), true);
  for (const site of ["cross-site", "same-site", "none"]) assert.equal(isSameOrigin(h({ "sec-fetch-site": site, origin: SITE, host: "site.example.test" })), false, site);
  assert.equal(isSameOrigin(h({ origin: SITE, host: "site.example.test" })), true);
  assert.equal(isSameOrigin(h({ origin: "https://evil.test", host: "site.example.test" })), false);
  assert.equal(isSameOrigin(h({ origin: "null", host: "site.example.test" })), false);
  assert.equal(isSameOrigin(h({ host: "site.example.test" })), false);
  assert.equal(isSameOriginJson(h({ origin: SITE, host: "site.example.test", "content-type": "text/plain" })), false);
});

test("finish/session: another site, or a body that isn't JSON, starts no session", async () => {
  const done = fakeAuth();
  const others: Record<string, string>[] = [
    { ...own, origin: "https://evil.test", "sec-fetch-site": "cross-site" },
    { "content-type": "application/json", origin: "https://evil.test", host: "site.example.test" },
    { "content-type": "application/json", host: "site.example.test" },
    { ...own, "content-type": "text/plain" },
  ];
  for (const headers of others) assert.equal((await post(headers)).status, 403, JSON.stringify(headers));
  assert.deepEqual(done, []);
});

test("finish/session: signed out, or already this account, signs in without asking", async () => {
  for (const current of [null, LINK]) {
    const done = fakeAuth({ current });
    assert.equal((await post(own)).status, 200);
    assert.deepEqual(done, ["setSession"]);
  }
});

test("finish/session: a link for another account waits for a tap, then switches", async () => {
  const done = fakeAuth({ current: MINE });
  const ask = await post(own);
  assert.equal(ask.status, 409);
  assert.deepEqual(await ask.json(), { confirm: LINK.id, email: LINK.email, current: MINE.email });
  assert.deepEqual(done, []);
  assert.equal((await post(own, { confirm: "u-someone" })).status, 409);
  assert.equal((await post(own, { confirm: LINK.id })).status, 200);
  assert.deepEqual(done, ["setSession"]);
});

test("finish/session: a bad link, or Supabase not answering, changes nothing", async () => {
  let done = fakeAuth({ current: MINE, linkError: { status: 403, message: "invalid JWT: token is expired" } });
  assert.equal((await post(own)).status, 400);
  done = fakeAuth({ linkError: { name: "AuthRetryableFetchError", status: 0, message: "fetch failed" } });
  assert.equal((await post(own)).status, 503);
  // who is signed in can't be checked: not treated as nobody
  done = fakeAuth({ currentError: { status: 503, message: "unavailable" } });
  assert.equal((await post(own)).status, 503);
  assert.deepEqual(done, []);
});

test("confirm/verify: another site's form uses no link; the site's own does", async () => {
  const send = (headers: Record<string, string>) => verify(new Request(`${SITE}/auth/confirm/verify`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: "token_hash=h&type=email&next=/dashboard",
  }));
  const done = fakeAuth();
  const no = await send({ origin: "https://evil.test", "sec-fetch-site": "cross-site", host: "site.example.test" });
  assert.equal(no.headers.get("location"), `${SITE}/login?error=link`);
  assert.equal((await send({})).headers.get("location"), `${SITE}/login?error=link`);
  assert.deepEqual(done, []);
  const ok = await send({ origin: SITE, "sec-fetch-site": "same-origin", host: "site.example.test" });
  assert.equal(ok.status, 303);
  assert.equal(ok.headers.get("location"), `${SITE}/dashboard`);
  assert.deepEqual(done, ["verifyOtp"]);
});

test("the sign-in page: switch is asked, expiry is put plainly, a lost connection is an error", async () => {
  const bodies: unknown[] = [];
  const answer = (status: number, body: unknown) => (async (_u: unknown, init?: RequestInit) => { bodies.push(JSON.parse(String(init!.body))); return new Response(JSON.stringify(body), { status }); }) as typeof fetch;
  const tokens = { access_token: "a", refresh_token: "r" };
  assert.deepEqual(await finishRequest(tokens, undefined, answer(409, { confirm: "u-link", email: LINK.email, current: MINE.email })), { state: "switch", confirm: "u-link", email: LINK.email, current: MINE.email });
  assert.deepEqual(await finishRequest(tokens, "u-link", answer(200, { ok: true })), { state: "in" });
  assert.deepEqual(bodies, [tokens, { ...tokens, confirm: "u-link" }]);
  assert.deepEqual(await finishRequest(tokens, undefined, answer(400, { error: "Token has expired" })), { state: "failed", why: "That sign-in link has expired or was already used." });
  assert.deepEqual(await finishRequest(tokens, undefined, (async () => { throw new Error("offline"); }) as typeof fetch), { state: "failed", why: "offline" });
  const html = renderToStaticMarkup(React.createElement(SwitchAccount, { email: LINK.email, current: MINE.email, busy: false, onSwitch: () => {} }));
  assert.match(html, /signs you in to <strong>link@example\.test<\/strong>/);
  assert.match(html, /signed in as <strong>mine@example\.test<\/strong>/);
  assert.match(html, /Switch account/);
});
