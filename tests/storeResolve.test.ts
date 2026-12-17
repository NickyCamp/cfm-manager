// "Mark resolved" on the store's admin list: only league admins, only a real waiting row, and the note says who and when.
// Pure checks against a fake database; ids are made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { IN_PROGRESS_MS, RESOLVE_NOTE_MAX, resolveReview, stillInProgress, type ResolveDeps } from "../src/lib/store/resolve";
import { isSameOriginJson } from "../src/lib/store/csrf";
import { refundableOf, REFUND_NOT_DONE, type SitePurchase } from "../src/lib/store/refund";

const RID = "11111111-2222-3333-4444-555555555555";
const NOW = new Date("2026-12-16T15:00:00.000Z");
type Row = { kind: "purchase" | "use"; messageId: string; needsReview: boolean; note: string | null; member: string; at: string };
const MEMBER = "100000000000000001", ADMIN = "200000000000000009";
const OLD = "2026-12-16T14:00:00.000Z"; // an hour before NOW

function setup(over: Partial<ResolveDeps> = {}) {
  const rows: Row[] = [
    { kind: "purchase", messageId: `site:${RID}`, needsReview: true, note: "request in progress (x)", member: MEMBER, at: OLD },
    { kind: "use", messageId: `site:${RID}`, needsReview: true, note: "request in progress (x)", member: MEMBER, at: OLD },
    { kind: "purchase", messageId: "site:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", needsReview: false, note: null, member: MEMBER, at: OLD },
  ];
  const calls: string[] = [];
  const deps: ResolveDeps = {
    userId: "admin-user", isAdmin: async (id) => id === "admin-user", discordId: async () => ADMIN, whoLabel: async () => ADMIN,
    db: {
      async find(kind, messageId) {
        const r = rows.find((x) => x.kind === kind && x.messageId === messageId && x.needsReview);
        return r ? { discordUserId: r.member, at: r.at, note: r.note } : null;
      },
      async resolve(kind, messageId, note) {
        calls.push(`${kind}:${messageId}`);
        const r = rows.find((x) => x.kind === kind && x.messageId === messageId && x.needsReview);
        if (!r) return "not_found";
        r.needsReview = false; r.note = note;
        return "ok";
      },
      async resolveRefund() { return "not_found"; },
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
  const down = setup({ db: { find: async () => ({ discordUserId: MEMBER, at: OLD, note: null }), resolve: async () => { throw new Error("The store isn't ready yet."); }, resolveRefund: async () => "not_found" } });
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

test("an admin can't resolve their own request: another admin has to", async () => {
  const { rows, deps, calls } = setup({ discordId: async () => MEMBER });
  const r = await resolveReview(deps, { kind: "purchase", requestId: RID });
  assert.equal(r.status, 403);
  assert.match(String(r.body.error), /your own request/);
  assert.equal(rows[0].needsReview, true);
  assert.deepEqual(calls, [], "nothing was written");
  // another admin may; an admin with no linked Discord account can't be the member
  assert.equal((await resolveReview(setup({ discordId: async () => "300000000000000003" }).deps, { kind: "purchase", requestId: RID })).status, 200);
  assert.equal((await resolveReview(setup({ discordId: async () => null }).deps, { kind: "purchase", requestId: RID })).status, 200);
  assert.equal((await resolveReview(setup({ discordId: async () => { throw new Error("lookup failed"); } }).deps, { kind: "purchase", requestId: RID })).status, 200);
});

test("a request still in progress for under two minutes can't be resolved; later, or with any other note, it can", async () => {
  const young = new Date(NOW.getTime() - IN_PROGRESS_MS + 1000).toISOString(), edge = new Date(NOW.getTime() - IN_PROGRESS_MS).toISOString();
  const a = setup();
  a.rows[0].at = young;
  const r = await resolveReview(a.deps, { kind: "purchase", requestId: RID });
  assert.equal(r.status, 409);
  assert.match(String(r.body.error), /still in progress/);
  assert.equal(a.rows[0].needsReview, true);
  assert.deepEqual(a.calls, []);
  // two minutes old: allowed
  const b = setup();
  b.rows[0].at = edge;
  assert.equal((await resolveReview(b.deps, { kind: "purchase", requestId: RID })).status, 200);
  // a young row flagged for another reason (a charge that wasn't confirmed) is not "in progress": an admin may resolve it
  const c = setup();
  c.rows[0].at = young; c.rows[0].note = "the charge of 15000 wasn't confirmed: balance was 20000 before and unreadable after";
  assert.equal((await resolveReview(c.deps, { kind: "purchase", requestId: RID })).status, 200);
  assert.equal(stillInProgress({ at: young, note: "request in progress (abc)" }, NOW), true);
  assert.equal(stillInProgress({ at: edge, note: "request in progress (abc)" }, NOW), false);
  assert.equal(stillInProgress({ at: young, note: null }, NOW), false);
});

// ---------- a stuck refund: "Refund finished" or "Not refunded" ----------

const REFUND_RID = "99999999-8888-7777-6666-555555555555";
function refundSetup(over: Partial<ResolveDeps> = {}, note = `refund (request ${REFUND_RID}): item removed, 15000 Tickets not confirmed: balance was 1000 before and 1000 after`) {
  const row = { messageId: `site:${RID}`, ref: `site:${REFUND_RID}`, state: "refunding" as "refunding" | "refunded" | null, needsReview: true, note: note as string | null, member: MEMBER, at: OLD, amount: 15000, refundedAt: null as string | null, refundAmount: null as number | null };
  const calls: string[] = [];
  const deps: ResolveDeps = {
    userId: "admin-user", isAdmin: async (id) => id === "admin-user", discordId: async () => ADMIN, whoLabel: async () => ADMIN,
    db: {
      async find(kind, ref) {
        if (!row.needsReview) return null;
        if (kind === "refund" && ref === row.ref && row.state === "refunding") return { discordUserId: row.member, at: row.at, note: row.note, refundState: row.state, amount: row.amount };
        if (kind === "purchase" && ref === row.messageId) return { discordUserId: row.member, at: row.at, note: row.note, refundState: row.state, amount: row.amount };
        return null;
      },
      async resolve(kind, ref, n) { calls.push(`${kind}:${ref}`); row.needsReview = false; row.note = n; return "ok"; },
      async resolveRefund(ref, outcome, n, amount, at) {
        calls.push(`refund:${ref}:${outcome}`);
        // atomic: only while still refunding and flagged
        if (ref !== row.ref || row.state !== "refunding" || !row.needsReview) return "not_found";
        row.needsReview = false; row.note = n;
        if (outcome === "finished") { row.state = "refunded"; row.refundedAt = at; row.refundAmount = amount; } else { row.state = null; row.ref = ""; }
        return "ok";
      },
    },
    now: () => NOW, ...over,
  };
  return { row, calls, deps };
}

test("Refund finished: the purchase is refunded (time and amount), the flag is off, the note says who and when", async () => {
  const { row, deps } = refundSetup();
  const r = await resolveReview(deps, { kind: "refund", requestId: REFUND_RID, outcome: "finished", note: "gave 15,000 by hand" });
  assert.deepEqual([r.status, r.body.ok], [200, true]);
  assert.deepEqual([row.state, row.needsReview, row.refundedAt, row.refundAmount], ["refunded", false, NOW.toISOString(), 15000]);
  assert.equal(row.note, `refund finished, resolved by ${ADMIN} at ${NOW.toISOString()}: gave 15,000 by hand`);
  assert.equal((await resolveReview(deps, { kind: "refund", requestId: REFUND_RID, outcome: "finished" })).status, 404, "a second tap finds nothing waiting");
});

test("Not refunded: the claim is given back, the flag is off, and the purchase can be refunded again; the tracker counts it again", async () => {
  const { row, deps } = refundSetup();
  const r = await resolveReview(deps, { kind: "refund", requestId: REFUND_RID, outcome: "not_refunded" });
  assert.equal(r.status, 200);
  assert.deepEqual([row.state, row.ref, row.needsReview], [null, "", false]);
  assert.ok((row.note || "").startsWith(REFUND_NOT_DONE) && (row.note || "").includes(ADMIN) && (row.note || "").includes(NOW.toISOString()));
  const p: SitePurchase = { messageId: row.messageId, itemKey: "ota", qty: 1, amount: 15000, boughtAt: OLD, needsReview: row.needsReview, reviewNote: row.note, refundState: row.state, refundRequestId: null };
  const held = [{ itemId: "u-ota", name: "OTA", qty: 1, key: "ota", carried: false }];
  assert.equal(refundableOf("ota", held, [p], []).count, 1, "refundable again though its note isn't empty");
  // Refund finished instead: gone for good
  const done = refundSetup();
  await resolveReview(done.deps, { kind: "refund", requestId: REFUND_RID, outcome: "finished" });
  assert.equal(refundableOf("ota", held, [{ ...p, refundState: done.row.state, reviewNote: done.row.note }], []).count, 0);
});

test("a stuck refund needs an outcome; an outcome belongs to a refund only; a plain resolve of a refunding purchase is refused", async () => {
  const { row, deps, calls } = refundSetup();
  for (const input of [{ kind: "refund", requestId: REFUND_RID }, { kind: "refund", requestId: REFUND_RID, outcome: "resolved" }, { kind: "purchase", requestId: RID, outcome: "finished" }, { kind: "use", requestId: RID, outcome: "not_refunded" }]) {
    assert.equal((await resolveReview(deps, input)).status, 400, JSON.stringify(input));
  }
  const plain = await resolveReview(deps, { kind: "purchase", requestId: RID });
  assert.equal(plain.status, 409);
  assert.match(String(plain.body.error), /Refund finished or Not refunded/);
  assert.deepEqual(calls, [], "nothing was written");
  assert.deepEqual([row.state, row.needsReview], ["refunding", true]);
});

test("a stuck refund follows the same checks as a resolve: admins only, not their own, not still in progress", async () => {
  const out = refundSetup({ isAdmin: async () => false });
  assert.equal((await resolveReview(out.deps, { kind: "refund", requestId: REFUND_RID, outcome: "finished" })).status, 403);
  const own = refundSetup({ discordId: async () => MEMBER });
  const r = await resolveReview(own.deps, { kind: "refund", requestId: REFUND_RID, outcome: "not_refunded" });
  assert.equal(r.status, 403);
  assert.match(String(r.body.error), /your own request/);
  // a refund that started a minute ago (the purchase itself is old) is still going through
  const young = refundSetup({}, `request in progress (${REFUND_RID}), refund started ${new Date(NOW.getTime() - 60_000).toISOString()}`);
  const y = await resolveReview(young.deps, { kind: "refund", requestId: REFUND_RID, outcome: "not_refunded" });
  assert.equal(y.status, 409);
  assert.match(String(y.body.error), /still in progress/);
  for (const s of [out, own, young]) { assert.equal(s.row.state, "refunding"); assert.ok(!s.calls.some((c) => c.startsWith("refund:"))); }
  // two minutes later it can be settled
  const old = refundSetup({}, `request in progress (${REFUND_RID}), refund started ${new Date(NOW.getTime() - IN_PROGRESS_MS).toISOString()}`);
  assert.equal((await resolveReview(old.deps, { kind: "refund", requestId: REFUND_RID, outcome: "not_refunded" })).status, 200);
  // the request id is the refund's: the purchase's own id finds no refund
  const wrong = refundSetup();
  assert.equal((await resolveReview(wrong.deps, { kind: "refund", requestId: RID, outcome: "finished" })).status, 404);
});
