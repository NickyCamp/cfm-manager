// "Mark resolved" on the store's admin list: only league admins, only a real waiting row, and the note says who and when.
// Pure checks against a fake database; ids are made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { RESOLVE_NOTE_MAX, resolveReview, type ResolveDeps } from "../src/lib/store/resolve";
import { isSameOriginJson } from "../src/lib/store/csrf";

const RID = "11111111-2222-3333-4444-555555555555";
const NOW = new Date("2026-12-16T15:00:00.000Z");
type Row = { kind: "purchase" | "use"; messageId: string; needsReview: boolean; note: string | null };

function setup(over: Partial<ResolveDeps> = {}) {
  const rows: Row[] = [
    { kind: "purchase", messageId: `site:${RID}`, needsReview: true, note: "request in progress" },
    { kind: "use", messageId: `site:${RID}`, needsReview: true, note: "request in progress" },
    { kind: "purchase", messageId: "site:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", needsReview: false, note: null },
  ];
  const calls: string[] = [];
  const deps: ResolveDeps = {
    userId: "admin-user", isAdmin: async (id) => id === "admin-user", whoLabel: async () => "200000000000000009",
    db: {
      async resolve(kind, messageId, note) {
        calls.push(`${kind}:${messageId}`);
        const r = rows.find((x) => x.kind === kind && x.messageId === messageId && x.needsReview);
        if (!r) return "not_found";
        r.needsReview = false; r.note = note;
        return "ok";
      },
    },
    now: () => NOW, ...over,
  };
  return { rows, calls, deps };
}

test("a league admin resolves a waiting row: needs_review off, the note says who, when and why", async () => {
  const { rows, deps } = setup();
  const r = await resolveReview(deps, { kind: "purchase", requestId: RID, note: "  Refunded by hand  " });
  assert.deepEqual([r.status, r.body.ok], [200, true]);
  assert.deepEqual([rows[0].needsReview, rows[0].note], [false, "resolved by 200000000000000009 at 2026-12-16T15:00:00.000Z: Refunded by hand"]);
  assert.equal(rows[1].needsReview, true, "the use with the same request id is a different row and stays");
  const noNote = await resolveReview(deps, { kind: "use", requestId: RID });
  assert.equal(noNote.status, 200);
  assert.equal(rows[1].note, "resolved by 200000000000000009 at 2026-12-16T15:00:00.000Z");
});

test("the admin is named by their site user id when no Discord account is linked", async () => {
  const { rows, deps } = setup({ whoLabel: async (id) => id });
  await resolveReview(deps, { kind: "purchase", requestId: RID });
  assert.match(rows[0].note || "", /^resolved by admin-user at /);
  const { rows: r2, deps: d2 } = setup({ whoLabel: async () => { throw new Error("lookup failed"); } });
  await resolveReview(d2, { kind: "purchase", requestId: RID });
  assert.match(r2[0].note || "", /^resolved by admin-user at /);
});

test("nobody else can: signed out is 401, a member who isn't an admin is 403, and nothing is touched", async () => {
  const out = setup({ userId: null });
  assert.equal((await resolveReview(out.deps, { kind: "purchase", requestId: RID })).status, 401);
  const member = setup({ userId: "just-a-member" });
  const r = await resolveReview(member.deps, { kind: "purchase", requestId: RID });
  assert.equal(r.status, 403);
  const broken = setup({ isAdmin: async () => { throw new Error("db down"); } });
  assert.equal((await resolveReview(broken.deps, { kind: "purchase", requestId: RID })).status, 403, "an admin check that fails is a no");
  for (const s of [out, member, broken]) { assert.deepEqual(s.calls, []); assert.ok(s.rows.slice(0, 2).every((x) => x.needsReview)); }
});

test("bad input, a row that isn't waiting, and a database that fails", async () => {
  const { deps, calls } = setup();
  for (const input of [{}, { kind: "other", requestId: RID }, { kind: "purchase" }, { kind: "purchase", requestId: "x" }, { kind: "purchase", requestId: "../../etc" }, { kind: ["use"], requestId: RID }]) {
    assert.equal((await resolveReview(deps, input)).status, 400, JSON.stringify(input));
  }
  assert.deepEqual(calls, []);
  const none = await resolveReview(deps, { kind: "purchase", requestId: "99999999-2222-3333-4444-555555555555" });
  assert.equal(none.status, 404);
  const done = await resolveReview(deps, { kind: "purchase", requestId: RID });
  assert.equal(done.status, 200);
  assert.equal((await resolveReview(deps, { kind: "purchase", requestId: RID })).status, 404, "a second tap finds nothing waiting");
  const down = setup({ db: { resolve: async () => { throw new Error("The store isn't ready yet."); } } });
  const r = await resolveReview(down.deps, { kind: "purchase", requestId: RID });
  assert.deepEqual([r.status, r.body.error], [503, "The store isn't ready yet."]);
});

test("the admin's note is one short line", async () => {
  const { rows, deps } = setup();
  await resolveReview(deps, { kind: "purchase", requestId: RID, note: `line one\n\nline   two ${"x".repeat(500)}` });
  const note = rows[0].note || "";
  assert.ok(!note.includes("\n"));
  assert.ok(note.includes("line one line two"));
  assert.ok(note.length <= "resolved by 200000000000000009 at 2026-12-16T15:00:00.000Z: ".length + RESOLVE_NOTE_MAX);
});

test("the route's same-origin check refuses a cross-site or non-JSON request", () => {
  const h = (o: Record<string, string>) => ({ get: (n: string) => o[n.toLowerCase()] ?? null });
  assert.equal(isSameOriginJson(h({ "content-type": "application/json", origin: "https://cfm.example", host: "cfm.example" })), true);
  assert.equal(isSameOriginJson(h({ "content-type": "application/json", origin: "https://evil.example", host: "cfm.example" })), false);
  assert.equal(isSameOriginJson(h({ "content-type": "text/plain", origin: "https://cfm.example", host: "cfm.example" })), false);
  assert.equal(isSameOriginJson(h({ "content-type": "application/json", host: "cfm.example" })), false);
});
