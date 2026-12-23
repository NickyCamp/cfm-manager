// Sign-in links can't be used to put a visitor into someone else's account: only the site's own pages may post to the
// routes that start a session, and a link for an account that isn't already signed in waits for a tap that names it.
// Fakes only, no network.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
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

function fakeAuth(o: { current?: User | null; link?: User | null; linkError?: { name?: string; status?: number; message: string }; currentError?: { name?: string; status?: number; message: string }; session?: null; otpError?: { message: string } } = {}) {
  const done: string[] = [];
  standInSupabaseUser({ auth: {
    getUser: async (jwt?: string) => {
      if (jwt) return { data: { user: o.linkError ? null : o.link === undefined ? LINK : o.link }, error: o.linkError ?? null };
      if (o.currentError) return { data: { user: null }, error: o.currentError };
      return { data: { user: o.current ?? null }, error: o.current ? null : { name: "AuthSessionMissingError", status: 400, message: "Auth session missing!" } };
    },
    setSession: async () => { done.push("setSession"); return { error: null }; },
    verifyOtp: async () => { done.push("verifyOtp"); return { data: { session: o.session === undefined ? { access_token: "at", refresh_token: "rt" } : o.session }, error: o.otpError ?? null }; },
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

test("finish/session: already this account signs in without asking", async () => {
  const done = fakeAuth({ current: LINK });
  assert.equal((await post(own)).status, 200);
  assert.deepEqual(done, ["setSession"]);
});

test("finish/session: a signed-out visitor is told the link's account, and nothing is saved before the tap", async () => {
  const done = fakeAuth({ current: null });
  const ask = await post(own);
  assert.equal(ask.status, 409);
  assert.deepEqual(await ask.json(), { confirm: LINK.id, email: LINK.email, current: null });
  assert.deepEqual(done, []);
  assert.equal((await post(own, { confirm: "u-someone" })).status, 409);
  assert.deepEqual(done, []);
  // a cross-site request is refused even with the right id
  assert.equal((await post({ ...own, origin: "https://evil.test", "sec-fetch-site": "cross-site" }, { confirm: LINK.id })).status, 403);
  assert.deepEqual(done, []);
  assert.equal((await post(own, { confirm: LINK.id })).status, 200);
  assert.deepEqual(done, ["setSession"]);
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
  // the link is used, but no session is saved here: the finish page names the account and asks
  assert.equal(ok.headers.get("location"), `${SITE}/auth/finish?next=%2Fdashboard#access_token=at&refresh_token=rt`);
  assert.equal(ok.headers.get("set-cookie"), null);
  assert.deepEqual(done, ["verifyOtp"]);
});

test("confirm/verify: a used link goes to the error page; a step with no session goes on without signing in", async () => {
  const send = () => verify(new Request(`${SITE}/auth/confirm/verify`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", origin: SITE, "sec-fetch-site": "same-origin", host: "site.example.test" }, body: "token_hash=h&type=email_change&next=/dashboard",
  }));
  let done = fakeAuth({ otpError: { message: "Token has expired" }, session: null });
  assert.equal((await send()).headers.get("location"), `${SITE}/login?error=link`);
  done = fakeAuth({ session: null });
  assert.equal((await send()).headers.get("location"), `${SITE}/dashboard`);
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
  assert.deepEqual(await finishRequest(tokens, undefined, answer(409, { confirm: "u-link", email: LINK.email, current: null })), { state: "switch", confirm: "u-link", email: LINK.email, current: null });
  const out = renderToStaticMarkup(React.createElement(SwitchAccount, { email: LINK.email, current: null, busy: false, onSwitch: () => {} }));
  assert.match(out, /signs you in to <strong>link@example\.test<\/strong>/);
  assert.doesNotMatch(out, /signed in as|Switch account/);
  assert.match(out, />Sign in<\/button>/);
  assert.match(out, />Cancel<\/a>/);
});

test("the page takes the link's tokens out of the address before it uses them", () => {
  const page = fs.readFileSync("src/app/auth/finish/FinishSignIn.tsx", "utf8");
  const out = page.indexOf("window.history.replaceState(null, \"\", window.location.pathname + window.location.search)");
  assert.ok(out > 0 && out < page.indexOf("signIn({ access_token, refresh_token })"));
  assert.match(page, /if \(read\.current\) return;/);
});
