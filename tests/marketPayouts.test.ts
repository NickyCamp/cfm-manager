// The Markets weekly-prize cards (#previous-week-payouts): Pay sends only what it claimed, lines that may already have been
// sent stay out of the Pay total, a send is never lost or repeated, and the watcher only accepts a reply that matches.
// A small in-memory market_ledger; UnbelievaBoat and Discord are fakes. No network, no database; every id and name is made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cardMoney, payoutButton, watchForRun, type PayDeps, type RunWatch } from "../src/lib/discord/payouts";
import { markFromSite, owedByMember } from "../src/lib/payoutLines";
import { discordLinkOf, moveTickets } from "../src/lib/tickets";

const LEAGUE = "league-a", KEY = "2027-1-3.abc", USER = "user-a";
const DISCORD = "111111111111111111", OTHER = "222222222222222222", ADMIN = "999999999999999999", ADMIN2 = "888888888888888888";
const NOW = Date.parse("2027-01-10T12:00:00Z");
const FLAG_NOTE = "Unused stake the bot couldn't send to UnbelievaBoat (move 7: check UnbelievaBoat first, it may have gone through)";
const CFG = { guildId: "guild", field: "cash" as const };

type Row = Record<string, unknown>;
type Op = { kind: "select" | "update"; patch: Row | null; filters: string[] };

/** market_ledger, with the filters the payout code uses. `fail` answers an error instead; `before` runs just before a write. */
function ledger(rows: Row[]) {
  const hooks: { fail?: (op: Op) => boolean; before?: (op: Op) => void } = {};
  const writes: Op[] = [];
  const like = (pattern: string) => new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/[%*]/g, ".*")}$`);
  const test1 = (r: Row, col: string, op: string, v: string): boolean => {
    if (op === "not") { const [o, ...rest] = v.split("."); return r[col] != null && !test1(r, col, o, rest.join(".")); }
    if (op === "is") return r[col] == null;
    if (op === "like") return r[col] != null && like(v).test(String(r[col]));
    throw new Error(`unknown filter ${op}`);
  };
  const from = () => {
    const tests: ((r: Row) => boolean)[] = [];
    const op: Op = { kind: "select", patch: null, filters: [] };
    const add = (name: string, t: (r: Row) => boolean) => { op.filters.push(name); tests.push(t); return q; };
    const run = () => {
      if (op.kind === "update") hooks.before?.(op);
      if (hooks.fail?.(op)) return { data: null, error: { message: "timeout" } };
      const hit = rows.filter((r) => tests.every((t) => t(r)));
      if (op.kind === "update") { writes.push(op); hit.forEach((r) => Object.assign(r, op.patch)); }
      return { data: structuredClone(hit), error: null };
    };
    const q = {
      select: () => q,
      update: (p: Row) => { op.kind = "update"; op.patch = p; return q; },
      eq: (c: string, v: unknown) => add(`eq ${c}`, (r) => r[c] === v),
      in: (c: string, v: unknown[]) => add(`in ${c}`, (r) => v.includes(r[c])),
      is: (c: string) => add(`is ${c}`, (r) => r[c] == null),
      not: (c: string, o: string, v: string | null) => add(`not ${c}`, (r) => (o === "is" ? r[c] != null : r[c] != null && !like(String(v)).test(String(r[c])))),
      like: (c: string, v: string) => add(`like ${c}`, (r) => test1(r, c, "like", v)),
      or: (s: string) => add(`or ${s}`, (r) => s.split(",").some((part) => { const [c, o, ...v] = part.split("."); return test1(r, c, o, v.join(".")); })),
      limit: () => q,
      // answers on a later turn, as the network would, so two taps really overlap
      then: (ok: (v: unknown) => unknown, no?: (e: unknown) => unknown) => new Promise((r) => setImmediate(r)).then(run).then(ok, no),
    };
    return q;
  };
  return { rows, writes, hooks, client: () => ({ from }) as never };
}

let nextId = 0;
const line = (amount: number, over: Row = {}): Row => ({
  id: ++nextId, league_id: LEAGUE, user_id: USER, report_key: KEY, amount, note: "2027 Week 3 prize", applied_at: null, applied_by: null, ...over,
});
const unsure = (amount: number, over: Row = {}) => line(amount, { applied_by: "check UnbelievaBoat · move 12", ...over });

type Move = { ok: boolean; id: number | null; error?: string; balance?: number };
function world(rows: Row[], o: { move?: Move; link?: PayDeps["link"]; messages?: unknown[] } = {}) {
  const db = ledger(rows);
  const sent: number[] = [];
  let clock = NOW;
  const deps: PayDeps = {
    db: db.client,
    link: o.link ?? (async () => ({ id: DISCORD, name: "Member" })),
    move: (async (a: { amount: number }) => { sent.push(a.amount); return o.move ?? { ok: true, id: 41, balance: 9000 }; }) as PayDeps["move"],
    dc: (async () => ({ ok: true, status: 200, data: (o.messages ?? []) as never })) as PayDeps["dc"],
    sleep: async (ms: number) => { clock += ms; },
    now: () => clock,
  };
  const tap = (kind: string, cfg: typeof CFG | null = CFG, admin = ADMIN, embeds: object[] = [{ description: "card" }]) =>
    payoutButton(LEAGUE, `${kind}|${KEY}|${USER}`, "Admin", embeds, cfg, { adminId: admin, channelId: "ch" }, deps);
  return { db, rows, sent, deps, tap, later: (ms: number) => { clock += ms; } };
}

type Reply = { type: number; data: Record<string, unknown> };
type Shown = { footer: { text: string }; description?: string; title?: string; fields: { name: string; value: string }[] };
const embedOf = (r: Reply) => (r.data.embeds as Shown[])[0];
const buttons = (r: Record<string, unknown>) => ((r.components as { components: { custom_id: string; label: string }[] }[])[0]?.components ?? []);
const ids = (r: Reply) => buttons(r.data).map((b) => b.custom_id.split("|")[0]);
const said = (r: Reply) => String(r.data.content);

// ---------- what a card asks for ----------

test("a new card's Pay total leaves out lines that may already have been sent, and shows them apart", () => {
  const card = cardMoney(KEY, USER, [
    { id: 1, amount: 5000, note: "prize", appliedBy: "check UnbelievaBoat · move 12" },
    { id: 2, amount: 2000, note: "prize", appliedBy: null },
    { id: 3, amount: 300, note: FLAG_NOTE, appliedBy: null },
    { id: 4, amount: 100, note: "prize", appliedBy: "paying 1 abc" },
  ]);
  assert.equal(card.net, 2000);
  assert.equal(card.unclearSum, 5400);
  assert.deepEqual(card.payable.map((r) => r.id), [2]);
  assert.match(card.buttons[0].label, /^Pay 2,000 /);
  assert.deepEqual(card.buttons.map((b) => b.custom_id.split("|")[0]), ["mpp", "mpx", "mpr"]);
  assert.match(card.fields[0].value, /5,400 Tickets from an earlier Pay may already have been sent: check UnbelievaBoat \(move 12, 7\)/);
  // only unclear lines: nothing to pay, nothing to auto-clear
  const only = cardMoney(KEY, USER, [{ id: 1, amount: 5000, note: "prize", appliedBy: "check x" }]);
  assert.deepEqual([only.net, only.payable.length, only.buttons.map((b) => b.custom_id.split("|")[0])], [0, 0, ["mpx", "mpr"]]);
});

test("Pay sends exactly the new line, and the unsure one stays as it was", async () => {
  const w = world([unsure(5000), line(2000)]);
  const r = await w.tap("mpp");
  assert.deepEqual(w.sent, [2000]);
  assert.equal(w.rows[0].applied_at, null);
  assert.equal(w.rows[0].applied_by, "check UnbelievaBoat · move 12");
  assert.match(String(w.rows[1].applied_by), /paid move 41/);
  assert.match(embedOf(r).footer.text, /Paid 2,000 Tickets/);
  assert.match(embedOf(r).fields[0].value, /5,000 Tickets/);
  assert.deepEqual(ids(r), ["mpx", "mpr"]);
});

test("a may-have-gone-through credit is left out of Pay until an admin says it didn't go through", async () => {
  const w = world([line(300, { note: FLAG_NOTE }), line(2000)]);
  await w.tap("mpp");
  assert.deepEqual(w.sent, [2000]);
  assert.equal(w.rows[0].applied_by, null);
  const freed = await w.tap("mpr");
  assert.match(String(w.rows[0].applied_by), /^confirmed not sent/);
  assert.deepEqual(ids(freed), ["mpp"]);
  assert.match(buttons(freed.data)[0].label, /Pay 300 /);
  await w.tap("mpp");
  assert.deepEqual(w.sent, [2000, 300]);
});

test("a confirmed credit stays confirmed through a refused send and a cancelled command", async () => {
  const w = world([line(300, { note: FLAG_NOTE, applied_by: "confirmed not sent · Admin" })], { move: { ok: false, id: 5, error: "UnbelievaBoat 403: no" } });
  await w.tap("mpp");
  assert.equal(w.rows[0].applied_by, "confirmed not sent");
  await w.tap("mpp", null);
  assert.match(String(w.rows[0].applied_by), /^waiting/);
  await w.tap("mpu");
  assert.equal(w.rows[0].applied_by, "confirmed not sent");
});

test("I ran it on the unsure lines marks only those, and undoing it doesn't make them payable", async () => {
  const w = world([unsure(5000), line(2000)]);
  await w.tap("mpx");
  assert.ok(w.rows[0].applied_at);
  assert.equal(w.rows[1].applied_at, null);
  await w.tap("mpu");
  assert.match(String(w.rows[0].applied_by), /^check UnbelievaBoat/);
  await w.tap("mpp");
  assert.deepEqual(w.sent, [2000]);
});

test("an older card's buttons never release or pay unsure lines in one tap", async () => {
  const w = world([unsure(5000)]);
  for (const kind of ["mpp", "mpa", "mpu"]) {
    const r = await w.tap(kind);
    assert.deepEqual(ids(r), ["mpx", "mpr"], kind);
  }
  assert.deepEqual(w.sent, []);
  assert.equal(w.db.writes.length, 0);
});

test("a send that may still be running can't be marked or released", async () => {
  const w = world([line(5000, { applied_by: `paying ${ADMIN} ${NOW.toString(36)}` })]);
  for (const kind of ["mpx", "mpr"]) assert.match(said(await w.tap(kind)), /may still be on its way/);
  assert.equal(w.db.writes.length, 0);
  w.later(3 * 60_000);
  await w.tap("mpr");
  assert.equal(w.rows[0].applied_by, null);
});

// ---------- one send ----------

test("a double tap, or two admins at once, send once", async () => {
  const w = world([line(2000), line(500)]);
  const [a, b] = await Promise.all([w.tap("mpp"), w.tap("mpp", CFG, ADMIN2)]);
  assert.deepEqual(w.sent, [2500]);
  assert.equal([a, b].filter((r) => r.type === 4 && /already paying/.test(said(r))).length, 1);
});

test("only what the claim got is sent", async () => {
  const w = world([line(2000), line(500)]);
  w.db.hooks.before = (op) => { if (String(op.patch?.applied_by).startsWith("paying")) w.rows[1].applied_at = "2027-01-10"; };
  await w.tap("mpp");
  assert.deepEqual(w.sent, [2000]);
});

test("a claim worth nothing is let go and not sent", async () => {
  const w = world([line(2000), line(-2500)]);
  w.rows.push(line(1000));
  w.db.hooks.before = (op) => { if (String(op.patch?.applied_by).startsWith("paying")) w.rows[2].applied_at = "2027-01-10"; };
  const r = await w.tap("mpp");
  assert.deepEqual(w.sent, []);
  assert.match(said(r), /nothing to send/);
  assert.deepEqual([w.rows[0].applied_by, w.rows[1].applied_by], [null, null]);
});

// ---------- the Discord link and the manual fallback ----------

test("a failed link lookup changes nothing and sends nothing", async () => {
  const w = world([line(2000)], { link: async () => { throw new Error("auth down"); } });
  for (const cfg of [CFG, null]) assert.match(said(await w.tap("mpp", cfg)), /Couldn't look up their Discord link/);
  assert.deepEqual(w.sent, []);
  assert.equal(w.db.writes.length, 0);
});

test("discordLinkOf throws on a lookup error and is null only without a link", async () => {
  const auth = (answer: unknown) => ({ auth: { admin: { getUserById: async () => answer } } }) as never;
  await assert.rejects(discordLinkOf(USER, auth({ data: { user: null }, error: { message: "boom" } })), /boom/);
  assert.equal(await discordLinkOf(USER, auth({ data: { user: { app_metadata: {} } }, error: null })), null);
  assert.equal((await discordLinkOf(USER, auth({ data: { user: { app_metadata: { discord_id: DISCORD } } }, error: null })))?.id, DISCORD);
});

test("the fallback doesn't overwrite a claim made after it read the card", async () => {
  const w = world([line(2000)]);
  const claim = `paying ${ADMIN2} ${NOW.toString(36)}`;
  w.db.hooks.before = () => { w.rows[0].applied_by = claim; };
  const r = await w.tap("mpp", null);
  assert.match(said(r), /Someone is already paying this card/);
  assert.equal(w.rows[0].applied_by, claim);
  assert.equal(r.command, undefined);
});

test("I ran it on a waiting card marks only the lines the command was for", async () => {
  const w = world([unsure(5000), line(2000)]);
  await w.tap("mpp", null);
  await w.tap("mpr");
  const r = await w.tap("mpa");
  assert.ok(w.rows[1].applied_at);
  assert.equal(w.rows[0].applied_at, null);
  assert.match(buttons(r.data)[0].label, /Pay 5,000 /);
});

// ---------- recording the send ----------

test("a paid stamp that fails three times: said, claim kept, second Pay refused", async () => {
  const w = world([line(2000)]);
  let tries = 0;
  w.db.hooks.fail = (op) => String(op.patch?.applied_by).includes("paid move") && ++tries > 0;
  const r = await w.tap("mpp");
  assert.equal(tries, 3);
  assert.match(embedOf(r).footer.text, /Sent 2,000 Tickets \(move 41\) but couldn't record it/);
  assert.match(String(w.rows[0].applied_by), /^paying/);
  assert.deepEqual(ids(r), ["mpx"]);
  assert.match(said(await w.tap("mpp")), /already paying/);
  w.later(10 * 60_000);
  await w.tap("mpp");
  await w.tap("mpp", null);
  assert.deepEqual(w.sent, [2000]);
  assert.match(String(w.rows[0].applied_by), /^paying/);
});

test("a stamp that fails once is tried again", async () => {
  const w = world([line(2000)]);
  let tries = 0;
  w.db.hooks.fail = (op) => String(op.patch?.applied_by).includes("paid move") && ++tries === 1;
  const r = await w.tap("mpp");
  assert.match(embedOf(r).footer.text, /Paid 2,000/);
  assert.match(String(w.rows[0].applied_by), /paid move 41/);
});

test("a clear refusal lets the card go", async () => {
  for (const error of ["UnbelievaBoat 403: no", "UnbelievaBoat 404: unknown", "Couldn't log the Ticket move: x"]) {
    const w = world([line(2000)], { move: { ok: false, id: 5, error } });
    const r = await w.tap("mpp");
    assert.equal(w.rows[0].applied_by, null, error);
    assert.deepEqual(ids(r), ["mpp", "mpa"], error);
  }
});

test("a refusal that can't be released says so and keeps the claim", async () => {
  const w = world([line(2000)], { move: { ok: false, id: 5, error: "UnbelievaBoat 403: no" } });
  w.db.hooks.fail = (op) => op.kind === "update" && op.patch?.applied_by === null;
  const r = await w.tap("mpp");
  assert.match(embedOf(r).footer.text, /couldn't be unlocked/);
  assert.match(String(w.rows[0].applied_by), /^paying/);
});

test("a timeout, a 408 or a server error keeps the lines from being paid", async () => {
  for (const error of ["The operation was aborted due to timeout", "UnbelievaBoat 408: request timeout", "UnbelievaBoat 502: bad gateway"]) {
    const w = world([line(2000)], { move: { ok: false, id: 5, error } });
    const r = await w.tap("mpp");
    assert.equal(w.rows[0].applied_by, "check UnbelievaBoat · move 5", error);
    assert.deepEqual(ids(r), ["mpx", "mpr"], error);
    await w.tap("mpp");
    assert.deepEqual(w.sent, [2000], error);
  }
});

test("if the check mark can't be saved the claim still holds", async () => {
  const w = world([line(2000)], { move: { ok: false, id: 5, error: "timeout" } });
  w.db.hooks.fail = (op) => String(op.patch?.applied_by).startsWith("check");
  const r = await w.tap("mpp");
  assert.match(String(w.rows[0].applied_by), /^paying/);
  assert.deepEqual(ids(r), ["mpx", "mpr"]);
});

// ---------- undo ----------

test("a card sent through UnbelievaBoat can't be undone", async () => {
  const w = world([line(2000)]);
  await w.tap("mpp");
  assert.match(said(await w.tap("mpu")), /can't be undone/);
  assert.ok(w.rows[0].applied_at);
});

test("the admin panel never reopens a sent line, or applies one being paid", async () => {
  const at = "2027-01-10T00:00:00Z";
  const rows = [line(2000, { applied_at: at, applied_by: "Admin · paid move 41" }), line(500, { applied_at: at, applied_by: "Admin (site)" }),
    line(100, { applied_by: `paying ${ADMIN} abc` }), line(200)];
  const db = ledger(rows);
  const all = rows.map((r) => Number(r.id));
  const undo = await markFromSite(db.client(), LEAGUE, "undo", all, "Commish");
  assert.match(undo.ok ? undo.text : "", /Skipped 1 already sent/);
  assert.ok(rows[0].applied_at);
  assert.equal(rows[1].applied_at, null);
  const apply = await markFromSite(db.client(), LEAGUE, "apply", all, "Commish");
  assert.match(apply.ok ? apply.text : "", /Skipped 1 being paid/);
  assert.equal(rows[2].applied_at, null);
  assert.ok(rows[1].applied_at && rows[3].applied_at);
  assert.equal(rows[0].applied_by, "Admin · paid move 41");
});

// ---------- the site's owed list ----------

const owedRow = (id: number, amount: number, appliedBy: string | null = null, note = "prize", userId = USER) => ({ id, userId, user: "Member", amount, kind: "credit", note, appliedBy });

test("the site's list owes only free lines, and shows unsure and in-progress ones apart", () => {
  const [m] = owedByMember([
    owedRow(1, 2000),
    owedRow(2, 5000, "check UnbelievaBoat · move 12"),
    owedRow(3, 300, null, FLAG_NOTE),
    owedRow(4, 700, `paying ${ADMIN} ${(NOW - 10 * 60_000).toString(36)}`), // never recorded
    owedRow(5, 100, `paying ${ADMIN} ${NOW.toString(36)}`), // in flight
    owedRow(6, 40, `waiting ${ADMIN} abc`),
    owedRow(7, 50, "confirmed not sent · Admin", FLAG_NOTE),
  ], NOW);
  assert.deepEqual([m.net, m.ids], [2050, [1, 7]]);
  assert.equal(m.lines.length, 2);
  assert.deepEqual([m.check!.amount, m.check!.lines.length, m.busy], [6000, 3, 140]);
});

test("a member with nothing free gets no amount and no lines to mark", () => {
  const [a, b] = owedByMember([owedRow(1, 5000, "check x"), owedRow(2, 80, "waiting 1 abc", "prize", "user-b")], NOW);
  assert.deepEqual([a.net, a.ids, a.check!.amount, a.busy], [0, [], 5000, null]);
  assert.deepEqual([b.net, b.ids, b.check, b.busy], [0, [], null, 80]);
});

// ---------- the Ticket move log ----------

test("a 408 is logged as may have gone through, another 4xx as refused", async () => {
  const keys = ["NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "UNBELIEVABOAT_TOKEN"] as const;
  const before = keys.map((k) => process.env[k]), realFetch = globalThis.fetch;
  process.env.NEXT_PUBLIC_SUPABASE_URL = "http://db.test";
  process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.UNBELIEVABOAT_TOKEN = "test";
  try {
    for (const [status, unsureMove] of [[408, true], [403, false]] as const) {
      let logged = "";
      globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).includes("unbelievaboat.com")) return new Response(JSON.stringify({ message: "no" }), { status });
        if (init?.method === "POST") return new Response(JSON.stringify({ id: 5 }), { status: 201, headers: { "content-type": "application/json" } });
        logged = String(JSON.parse(String(init?.body)).error);
        return new Response(null, { status: 204 });
      }) as typeof fetch;
      const r = await moveTickets({ cfg: CFG, leagueId: LEAGUE, book: 20271, userId: USER, discordId: DISCORD, amount: 500, kind: "payout", reason: "test" });
      assert.equal(r.ok, false);
      assert.equal(logged.includes("may have gone through: check UnbelievaBoat"), unsureMove, `${status}: ${logged}`);
    }
  } finally {
    globalThis.fetch = realFetch;
    keys.forEach((k, i) => { if (before[i] === undefined) delete process.env[k]; else process.env[k] = before[i]; });
  }
});

// ---------- watching for the command ----------

const reply = (text: string, id = "1000") => ({ id, author: { id: "ub", bot: true }, interaction_metadata: { name: "add-money", user: { id: ADMIN } }, embeds: [{ description: text }] });

async function watched(messages: unknown[], rows = [line(500)], fail?: (op: Op) => boolean) {
  const w = world(rows, { messages });
  const pay = await w.tap("mpp", null);
  w.db.hooks.fail = fail;
  const update = await watchForRun(pay.watch as RunWatch, pay.data.embeds as [], "Admin", w.deps);
  return { w, update };
}

test("a reply for someone else, or for another amount, doesn't mark a waiting card", async () => {
  for (const text of [`Added 5,000 to <@${OTHER}>'s balance`, `Added 500 to <@${OTHER}>'s balance`, `Added 5,000 to <@${DISCORD}>'s balance`, "Added 500 Tickets", `<@${DISCORD}> you're missing an amount`]) {
    const { w, update } = await watched([reply(text)]);
    assert.equal(w.rows[0].applied_at, null, text);
    assert.equal(w.rows[0].applied_by, null, text); // released when the wait ran out
    assert.match((update!.embeds as Shown[])[0].footer.text, /Didn't see/, text);
  }
});

test("a reply with this member and this amount marks it", async () => {
  for (const text of [`✅ Added <:ticket:500500500500500500>500 to <@${DISCORD}>'s cash balance`, `Added **500** to <@!${DISCORD}>.`]) {
    const { w } = await watched([reply(text)]);
    assert.ok(w.rows[0].applied_at, text);
    assert.match(String(w.rows[0].applied_by), /msg 1000/);
  }
});

test("a reply isn't used when the bot can't tell whether it already paid a card", async () => {
  const { w } = await watched([reply(`Added 500 to <@${DISCORD}>`)], [line(500)], (op) => op.filters.includes("like applied_by"));
  assert.equal(w.rows[0].applied_at, null);
});

test("the watcher keeps the warning and buttons for unsure lines", async () => {
  const { update } = await watched([reply(`Added 500 to <@${DISCORD}>`)], [unsure(5000), line(500)]);
  assert.match((update!.embeds as Shown[])[0].fields[0].value, /5,000 Tickets/);
  assert.deepEqual(buttons(update!).map((b) => b.custom_id.split("|")[0]), ["mpu", "mpx", "mpr"]);
});
