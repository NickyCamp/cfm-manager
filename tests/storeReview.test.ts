// The admin's "needs an admin" list: a read that fails is logged and shown as "couldn't load" (null), never as an empty list. Fakes only.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { SupabaseClient } from "@supabase/supabase-js";
import { loadReview, type Setup } from "../src/lib/store/site";
import { logged } from "./fakeLeagues";

/** A client whose every read answers `answer`, whatever the query chain. */
function client(answer: { data: unknown; error: { message: string; code?: string } | null }) {
  const chain: Record<string, unknown> = new Proxy({}, {
    get: (_t, k) => (k === "then" ? (ok: (v: unknown) => void) => ok(answer) : () => chain),
  });
  return () => ({ from: () => chain }) as unknown as SupabaseClient;
}

const setup = { lg: { id: "league-1", slug: "lg", settings: {} }, cfg: {}, starts: [] } as unknown as Setup;

test("loadReview: a list that can't be read is null and logged", async () => {
  const r = await logged(() => loadReview(setup, null, client({ data: null, error: { message: "db down" } })));
  assert.equal(r.result, null);
  assert.match(r.log, /store: couldn't read the requests that need an admin: db down/);
});

test("loadReview: an empty list that was read is empty, not null", async () => {
  const r = await logged(() => loadReview(setup, null, client({ data: [], error: null })));
  assert.deepEqual(r.result, []);
});
