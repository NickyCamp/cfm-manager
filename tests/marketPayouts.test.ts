// The Markets weekly-prize cards (#previous-week-payouts): Pay sends only what it claimed, lines that may already have been
// sent stay out of the Pay total, a send is never lost or repeated, and the watcher only accepts a reply that matches.
// A small in-memory market_ledger; UnbelievaBoat and Discord are fakes. No network, no database; every id and name is made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cardMoney, payoutButton, postPayoutReport, watchForRun, type PayDeps, type ReportDeps, type RunWatch } from "../src/lib/discord/payouts";
import { markFromSite, owedByMember } from "../src/lib/payoutLines";
import { discordLinkOf, moveTickets } from "../src/lib/tickets";

const LEAGUE = "league-a", KEY = "2027-1-3.abc", USER = "user-a";
const DISCORD = "111111111111111111", OTHER = "222222222222222222", ADMIN = "999999999999999999", ADMIN2 = "888888888888888888";
const NOW = Date.parse("2027-01-10T12:00:00Z");
/** applied_by for the lines the watcher let go. */
const RELEASED = /^confirmed not sent, released [0-9a-z]+$/;
const FLAG_NOTE = "Unused stake the bot couldn't send to UnbelievaBoat (move 7: check UnbelievaBoat first, it may have gone through)";
const CFG = { guildId: "guild", field: "cash" as const };

type Row = Record<string, unknown>;
type Op = { table: string; kind: "select" | "update" | "insert" | "delete"; patch: Row | null; filters: string[]; from?: number };

/** market_ledger, with the filters the payout code uses. `fail` answers an error instead; `before` runs just before a write. */
function ledger(rows: Row[], moves: Row[] = []) {
  /** `lose`: the operation happens and its answer doesn't arrive. `noReplies`: migration 0035 hasn't been run (a code:
   *  the one that answers). */
  const hooks: { fail?: (op: Op) => boolean; lose?: (op: Op) => boolean; before?: (op: Op) => void; noReplies?: boolean | string } = {};
  const writes: Op[] = [];
  /** market_used_replies: message_id is its primary key. */
  const replies: Row[] = [];
  const like = (pattern: string) => new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/[%*]/g, ".*")}$`);
  const test1 = (r: Row, col: string, op: string, v: string): boolean => {
    if (op === "not") { const [o, ...rest] = v.split("."); return r[col] != null && !test1(r, col, o, rest.join(".")); }
    if (op === "is") return r[col] == null;
    if (op === "like") return r[col] != null && like(v).test(String(r[col]));
    if (op === "eq") return r[col] === v;
    throw new Error(`unknown filter ${op}`);
  };
  const from = (table: string) => {
    const tests: ((r: Row) => boolean)[] = [];
    const op: Op = { table, kind: "select", patch: null, filters: [] };
    const add = (name: string, t: (r: Row) => boolean) => { op.filters.push(name); tests.push(t); return q; };
    let columns: string[] | null = null, one = false, span = [0, 999];
    const run = () => {
      if (op.kind === "update") hooks.before?.(op);
      if (hooks.fail?.(op)) return { data: null, error: { message: "timeout" } };
      if (table === "market_used_replies" && hooks.noReplies) return { data: null, error: { message: "no table", code: typeof hooks.noReplies === "string" ? hooks.noReplies : "PGRST205" } };
      if (table === "market_used_replies" && op.kind === "insert") {
        if (replies.some((r) => r.message_id === op.patch!.message_id)) return { data: null, error: { message: "duplicate key", code: "23505" } };
        replies.push({ ...op.patch });
        return { data: null, error: null };
      }
      const hit = (table === "market_ticket_moves" ? moves : table === "market_ledger" ? rows : table === "market_used_replies" ? replies : []).filter((r) => tests.every((t) => t(r)));
      if (op.kind === "delete") { for (const r of hit) replies.splice(replies.indexOf(r), 1); return { data: null, error: null }; }
      if (op.kind === "update") { writes.push(op); hit.forEach((r) => Object.assign(r, op.patch)); }
      if (op.kind === "insert") { const row: Row = { id: moves.length + 1, ...op.patch }; moves.push(row); return { data: one ? { id: row.id } : [row], error: null }; }
      // only what was asked for, and at most 1,000 rows a request, like Supabase
      const out = hit.slice(span[0], Math.min(span[1] + 1, span[0] + 1000)).map((r) => (columns ? Object.fromEntries(columns.map((c) => [c, r[c]])) : r));
      return { data: structuredClone(one ? out[0] ?? null : out), error: null };
    };
    const q = {
      select: (cols?: string) => { columns = cols ? cols.split(",").map((c) => c.trim()) : null; return q; },
      update: (p: Row) => { op.kind = "update"; op.patch = p; return q; },
      insert: (p: Row) => { op.kind = "insert"; op.patch = p; return q; },
      delete: () => { op.kind = "delete"; return q; },
      single: () => { one = true; return q; },
      maybeSingle: () => { one = true; return q; },
      order: () => q,
      range: (f: number, t: number) => { span = [f, t]; op.from = f; return q; },
      eq: (c: string, v: unknown) => add(`eq ${c}`, (r) => r[c] === v),
      in: (c: string, v: unknown[]) => add(`in ${c} ${v.join()}`, (r) => v.includes(r[c])),
      is: (c: string) => add(`is ${c}`, (r) => r[c] == null),
      not: (c: string, o: string, v: string | null) => add(`not ${c}`, (r) => (o === "is" ? r[c] != null : r[c] != null && !like(String(v)).test(String(r[c])))),
      like: (c: string, v: string) => add(`like ${c}`, (r) => test1(r, c, "like", v)),
      or: (s: string) => add(`or ${s}`, (r) => s.split(",").some((part) => { const [c, o, ...v] = part.split("."); return test1(r, c, o, v.join(".")); })),
      gte: (c: string, v: string) => add(`gte ${c}`, (r) => String(r[c]) >= v),
      lte: (c: string, v: string) => add(`lte ${c}`, (r) => String(r[c]) <= v),
      limit: () => q,
      // answers on a later turn, as the network would, so two taps really overlap
      then: (ok: (v: unknown) => unknown, no?: (e: unknown) => unknown) => new Promise((r) => setImmediate(r)).then(() => {
        const out = run();
        return hooks.lose?.(op) ? { data: null, error: { message: "timeout" } } : out;
      }).then(ok, no),
    };
    return q;
  };
  return { rows, moves, replies, writes, hooks, client: () => ({ from }) as never };
}

let nextId = 0;
const line = (amount: number, over: Row = {}): Row => ({
  id: ++nextId, league_id: LEAGUE, user_id: USER, report_key: KEY, amount, note: "2027 Week 3 prize", applied_at: null, applied_by: null, ...over,
});
const unsure = (amount: number, over: Row = {}) => line(amount, { applied_by: "check UnbelievaBoat · move 12", ...over });
const waitingFor = (ago: number) => `waiting ${ADMIN} ${(NOW - ago).toString(36)}`;

type Move = { ok: boolean; id: number | null; error?: string; balance?: number };
function world(rows: Row[], o: { move?: Move; link?: PayDeps["link"]; messages?: unknown[]; log?: Row[] } = {}) {
  const db = ledger(rows, o.log);
  const sent: number[] = [], paths: string[] = [];
  let clock = NOW;
  const deps: PayDeps = {
    db: db.client,
    link: o.link ?? (async () => ({ id: DISCORD, name: "Member" })),
    move: (async (a: { amount: number }) => { sent.push(a.amount); return o.move ?? { ok: true, id: 41, balance: 9000 }; }) as PayDeps["move"],
    dc: (async (_method: string, path: string) => { paths.push(path); return { ok: true, status: 200, data: (o.messages ?? []) as never }; }) as PayDeps["dc"],
    sleep: async (ms: number) => { clock += ms; },
    now: () => clock,
  };
  /** A button as older cards posted it, or with a 4th part: `mpp|1000`, `mpu|cancel`. */
  const tap = (kind: string, cfg: typeof CFG | null = CFG, admin = ADMIN, embeds: object[] = [{ description: "card" }]) =>
    payoutButton(LEAGUE, [kind.split("|")[0], KEY, USER, ...kind.split("|").slice(1)].join("|"), "Admin", embeds, cfg, { adminId: admin, channelId: "ch" }, deps);
  return { db, rows, sent, paths, deps, tap, later: (ms: number) => { clock += ms; } };
}

type Reply = { type: number; data: Record<string, unknown> };
type Shown = { footer: { text: string }; description?: string; title?: string; fields: { name: string; value: string }[] };
const embedOf = (r: Reply) => (r.data.embeds as Shown[])[0];
const rowsOf = (r: Record<string, unknown>) => (r.components as { components: { custom_id: string; label: string }[] }[]).map((x) => x.components);
const buttons = (r: Record<string, unknown>) => rowsOf(r).flat();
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
  assert.match(card.rows[0][0].label, /^Pay 2,000 /);
  assert.deepEqual(card.rows.map((r) => r.map((b) => b.custom_id.split("|")[0])), [["mpp"], ["mpx", "mpr"], ["mpx", "mpr"], ["mpx", "mpr"]]);
  assert.match(card.fields[0].value, /5,400 Tickets from an earlier Pay may already have been sent: check UnbelievaBoat \(move 12, 7\)/);
  // only unclear lines: nothing to pay, nothing to auto-clear
  const only = cardMoney(KEY, USER, [{ id: 1, amount: 5000, note: "prize", appliedBy: "check x" }]);
  assert.deepEqual([only.net, only.payable.length, only.rows.flat().map((b) => b.custom_id.split("|")[0])], [0, 0, ["mpx", "mpr"]]);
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
  await w.tap("mpu|undo");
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

// ---------- posting the report ----------

/** Posts the report with the fake database and a stubbed Discord that answers cards with `cardStatus`; the database
 *  refuses every write unless `accept`, and `writes` records them. */
async function report({ cardStatus = 200, lines, accept = false }: { cardStatus?: number; lines?: Row[]; accept?: boolean } = {}) {
  const before = process.env.DISCORD_BOT_TOKEN, realFetch = globalThis.fetch, realError = console.error;
  process.env.DISCORD_BOT_TOKEN = "test";
  const db = ledger(lines ?? [
    { id: 1, user_id: USER, kind: "credit", amount: 2000, note: "prize", applied_at: null, applied_by: null },
    { id: 2, user_id: USER, kind: "credit", amount: 5000, note: "prize", applied_at: null, applied_by: "check UnbelievaBoat · move 12" },
  ]);
  const posted: { components?: { components: { label: string }[] }[]; embeds: { title: string; description: string }[] }[] = [];
  const logged: string[] = [];
  let keyWrites = 0;
  db.hooks.fail = (op) => {
    if (op.kind !== "update") return false;
    keyWrites++;
    return !accept;
  };
  const deps: ReportDeps = {
    db: db.client,
    ledger: (async () => db.rows.map((r) => ({ id: r.id, userId: r.user_id, kind: r.kind, market: null, amount: r.amount, note: r.note, appliedBy: r.applied_by }))) as never,
    settings: async () => null,
    names: async () => new Map([[USER, "Member"]]),
    closes: (async () => new Map()) as ReportDeps["closes"],
    link: async () => ({ id: DISCORD, name: "Member" }),
  };
  console.error = (...a: unknown[]) => { logged.push(a.map(String).join(" ")); };
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    assert.match(url, /^https:\/\/discord\.com\//);
    if (url.endsWith("/messages")) posted.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ id: "channel" }), { status: url.endsWith("/messages") && posted.length > 1 ? cardStatus : 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const d = { season: { year: 2027, stage: 1, week: 4, title: "Week 4" }, teams: [], games: [] };
    const r = await postPayoutReport({ slug: "tst", leagueId: LEAGUE, guildId: "guild", categoryId: "cat", d: d as never, book: {} as never, tickets: CFG }, deps);
    return { r, posted, logged, keyWrites, writes: db.writes, rows: db.rows };
  } finally {
    globalThis.fetch = realFetch;
    console.error = realError;
    if (before === undefined) delete process.env.DISCORD_BOT_TOKEN; else process.env.DISCORD_BOT_TOKEN = before;
  }
}

test("the report posts each send's buttons on its own row, and logs a report key it couldn't save", async () => {
  const { r, posted, logged, keyWrites } = await report();
  assert.match(r.text, /1 member, add 2,000, remove 0 Tickets\.$/);
  const card = posted[1];
  assert.deepEqual(card.components!.map((row) => row.components.map((b) => b.label)), [["Pay 2,000 Tickets"], ["Earlier: I ran it ✓", "Earlier: Not paid (try again)"]]);
  assert.match(card.embeds[0].title, /\+2,000 Tickets/);
  assert.match(posted[0].embeds[0].description, /\*\*5,000\*\* Tickets from earlier sends aren't in that total/);
  assert.equal(keyWrites, 3);
  assert.ok(logged.some((l) => /payout ledger write report .*timeout/.test(l)), logged.join("\n"));
});

test("a card that fails to post is logged and counted", async () => {
  const { r, logged } = await report({ cardStatus: 500 });
  assert.match(r.text, /1 card failed to post/);
  assert.ok(logged.some((l) => l.startsWith("payouts card post")), logged.join("\n"));
});

test("the net-zero write marks only the free lines, and only while they're still free", async () => {
  const row = (id: number, amount: number, applied_by: string | null = null) => ({ id, user_id: USER, kind: "credit", amount, note: "prize", applied_at: null, applied_by, created_at: "2027-01-09T00:00:00Z" });
  const { writes, rows } = await report({ accept: true, lines: [row(1, 500), row(2, -500), row(3, 5000, "check UnbelievaBoat · move 12"), row(4, 100, `waiting ${ADMIN} ${Date.now().toString(36)}`)] });
  const zero = writes.filter((w) => w.patch!.applied_at);
  assert.equal(zero.length, 1);
  assert.equal(zero[0].patch!.applied_by, "nothing to apply (net 0)");
  assert.deepEqual(zero[0].filters.find((f) => f.startsWith("in id "))!.slice(6).split(",").sort(), ["1", "2"]);
  assert.ok(zero[0].filters.includes("is applied_at"));
  assert.ok(zero[0].filters.includes("or applied_by.is.null,applied_by.like.confirmed%"));
  assert.deepEqual(rows.filter((r) => r.applied_at).map((r) => r.id), [1, 2]);

  // a command nobody waited out may have been run, so it can't cancel anything out
  const expired = `waiting ${ADMIN} ${(Date.now() - 60 * 60_000).toString(36)}`;
  const held = await report({ accept: true, lines: [row(1, 500), row(2, -500, expired)] });
  assert.equal(held.writes.filter((w) => w.patch!.applied_at).length, 0);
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

test("a paid stamp that fails three times: said, marked sent, never paid again", async () => {
  const w = world([line(2000)]);
  let tries = 0;
  w.db.hooks.fail = (op) => String(op.patch?.applied_by).includes("paid move") && ++tries > 0;
  const r = await w.tap("mpp");
  assert.equal(tries, 3);
  assert.match(embedOf(r).footer.text, /Sent 2,000 Tickets \(move 41\) but couldn't record it/);
  assert.equal(w.rows[0].applied_by, "sent move 41 · not recorded");
  assert.deepEqual(ids(r), ["mpx"]);
  w.later(10 * 60_000);
  for (const cfg of [CFG, null]) assert.deepEqual(ids(await w.tap("mpp", cfg)), ["mpx"]);
  assert.match(said(await w.tap("mpr")), /confirmed this was sent \(move 41\)/);
  assert.deepEqual(w.sent, [2000]);
  assert.equal(w.rows[0].applied_by, "sent move 41 · not recorded");
  await w.tap("mpx");
  assert.ok(w.rows[0].applied_at);
});

test("if the sent mark can't be saved either, the claim holds and only Mark sent is offered", async () => {
  const w = world([line(2000)]);
  w.db.hooks.fail = (op) => /paid move|^sent move/.test(String(op.patch?.applied_by));
  const r = await w.tap("mpp");
  assert.match(String(w.rows[0].applied_by), /^paying/);
  assert.deepEqual(ids(r), ["mpx"]);
  assert.match(said(await w.tap("mpp")), /already paying/);
  assert.deepEqual(w.sent, [2000]);
});

test("a card with an older unsure send still gets buttons for each after a stamp failure", async () => {
  const w = world([unsure(5000), line(2000)]);
  w.db.hooks.fail = (op) => String(op.patch?.applied_by).includes("paid move");
  const r = await w.tap("mpp");
  assert.deepEqual(rowsOf(r.data).map((row) => row.map((b) => b.custom_id.split("|")[0])), [["mpx", "mpr"], ["mpx"]]);
  assert.match(embedOf(r).fields[0].value, /#2: 2,000 Tickets · move 41 · sent, but not recorded/);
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

// ---------- several sends on one card ----------

const press = (w: ReturnType<typeof world>, r: Reply, action: string, row: number) => {
  const b = rowsOf(r.data)[row].find((x) => x.custom_id.startsWith(`${action}|`))!;
  return payoutButton(LEAGUE, b.custom_id, "Admin", r.data.embeds as [], CFG, { adminId: ADMIN, channelId: "ch" }, w.deps);
};

test("each send to check has its own buttons, and answering one leaves the others", async () => {
  const w = world([unsure(5000), unsure(700, { applied_by: "check UnbelievaBoat · move 13" }), unsure(100), line(300, { note: FLAG_NOTE })]);
  const shown = await w.tap("mpp");
  assert.equal(rowsOf(shown.data).length, 3, "two checked moves and a flagged credit");
  assert.match(rowsOf(shown.data)[0][0].label, /#1, 5,100/);
  const after = await press(w, shown, "mpr", 1);
  assert.deepEqual(w.rows.map((r) => r.applied_by), ["check UnbelievaBoat · move 12", null, "check UnbelievaBoat · move 12", null]);
  assert.match(rowsOf(after.data)[0][0].label, /Pay 700 /);
  await press(w, after, "mpx", 1);
  assert.deepEqual(w.rows.map((r) => Boolean(r.applied_at)), [true, false, true, false]);
  assert.equal(w.rows[0].applied_by, "checked sent · move 12 · Admin");
});

test("an older mpx or mpr with no send named acts only when there's just one", async () => {
  const w = world([unsure(5000), unsure(700, { applied_by: "check UnbelievaBoat · move 13" })]);
  for (const kind of ["mpx", "mpr"]) {
    const r = await w.tap(kind);
    assert.match(embedOf(r).footer.text, /More than one send/);
    assert.equal(rowsOf(r.data).length, 2);
  }
  assert.equal(w.db.writes.length, 0);
});

test("only five rows fit: the card says so", () => {
  const card = cardMoney(KEY, USER, [1, 2, 3, 4, 5, 6].map((id) => ({ id, amount: 100, note: "prize", appliedBy: `check UnbelievaBoat · move ${id}` })));
  assert.equal(card.rows.length, 5);
  assert.match(card.fields[0].value, /first 5/);
  const withPay = cardMoney(KEY, USER, [...[1, 2, 3, 4, 5].map((id) => ({ id, amount: 100, note: "prize", appliedBy: `check UnbelievaBoat · move ${id}` })), { id: 9, amount: 50, note: "prize", appliedBy: null }]);
  assert.equal(withPay.rows.length, 5);
  assert.match(withPay.fields[0].value, /first 4/);
});

test("Not paid is refused when the move log says the send was done, or can't be read", async () => {
  const log = (status: string) => [{ id: 12, league_id: LEAGUE, status }];
  const done = world([unsure(5000)], { log: log("done") });
  assert.match(said(await done.tap("mpr")), /confirmed this was sent \(move 12\)/);
  assert.equal(done.db.writes.length, 0);
  const unread = world([unsure(5000)], { log: log("failed") });
  unread.db.hooks.fail = (op) => op.table === "market_ticket_moves";
  assert.match(said(await unread.tap("mpr")), /Couldn't check/);
  assert.equal(unread.db.writes.length, 0);
  const failed = world([unsure(5000)], { log: log("failed") });
  await failed.tap("mpr");
  assert.equal(failed.rows[0].applied_by, null);
});

test("a button on a card with no lines says the card is out of date", async () => {
  const w = world([line(2000, { report_key: "older" })]);
  for (const kind of ["mpp", "mpa", "mpu", "mpx", "mpr"]) assert.match(said(await w.tap(kind)), /out of date: post the report again/, kind);
});

test("I ran it is tried three times, and a failure says not to run the command again", async () => {
  const w = world([line(2000)]);
  await w.tap("mpp", null);
  let tries = 0;
  w.db.hooks.fail = (op) => op.kind === "update" && ++tries > 0;
  assert.match(said(await w.tap("mpa")), /don't run the command again/);
  assert.equal(tries, 3);
  tries = 0;
  w.db.hooks.fail = (op) => op.kind === "update" && ++tries === 1;
  await w.tap("mpa");
  assert.ok(w.rows[0].applied_at);
});

test("a command given out under 5 minutes ago is in progress; after that it's to be checked, never payable by age", async () => {
  const card = (ago: number) => cardMoney(KEY, USER, [{ id: 1, amount: 2000, note: "prize", appliedBy: waitingFor(ago) }, { id: 2, amount: 50, note: "prize", appliedBy: null }], NOW);
  assert.deepEqual([card(60_000).net, card(60_000).rows.flat().map((b) => b.custom_id.split("|")[0])], [50, ["mpp", "mpa", "mpu"]]);
  for (const ago of [6 * 60_000, 30 * 86400_000]) {
    assert.deepEqual([card(ago).net, card(ago).unclearSum, card(ago).rows.flat().map((b) => b.custom_id.split("|")[0])], [50, 2000, ["mpp", "mpx", "mpr"]]);
  }
  const owed = (ago: number) => owedByMember([owedRow(1, 2000, waitingFor(ago))], NOW)[0];
  assert.deepEqual([owed(60_000).net, owed(60_000).busy], [0, 2000]);
  assert.deepEqual([owed(6 * 60_000).net, owed(6 * 60_000).busy, owed(6 * 60_000).check!.amount], [0, null, 2000]);

  const fresh = world([line(2000, { applied_by: waitingFor(60_000) }), line(50)]);
  await fresh.tap("mpp");
  assert.deepEqual(fresh.sent, [50]);
  assert.match(said(await fresh.tap("mpp")), /command is waiting/);
  const old = world([line(2000, { applied_by: waitingFor(6 * 60_000) }), line(50)]);
  await old.tap("mpp");
  assert.deepEqual(old.sent, [50]);
  assert.equal(old.rows[0].applied_at, null);
  // only that line left: Pay offers the check buttons and sends nothing
  const r = await old.tap("mpp");
  assert.deepEqual(old.sent, [50]);
  assert.match(embedOf(r).footer.text, /Check UnbelievaBoat before paying again/);
  assert.deepEqual(ids(r), ["mpx", "mpr"]);
});

test("a command nobody waited out is only answered by its own two buttons", async () => {
  const expired = () => world([line(2000, { applied_by: waitingFor(60 * 60_000) })]);
  // the old command's I ran it and Cancel change nothing: they show what to check
  for (const kind of ["mpa", `mpa|${(NOW - 60 * 60_000).toString(36)}`, "mpu|cancel", `mpu|cancel|${(NOW - 60 * 60_000).toString(36)}`, "mpu"]) {
    const w = expired();
    const r = await w.tap(kind);
    assert.equal(w.db.writes.length, 0, kind);
    assert.match(embedOf(r).footer.text, /can't be answered with that button/, kind);
    assert.deepEqual(ids(r), ["mpx", "mpr"], kind);
  }
  const ran = expired();
  await ran.tap("mpx");
  assert.ok(ran.rows[0].applied_at);
  const not = expired();
  await not.tap("mpr");
  assert.deepEqual([not.rows[0].applied_at, not.rows[0].applied_by], [null, null]);
});

test("a card sent through UnbelievaBoat can't be undone", async () => {
  const w = world([line(2000)]);
  await w.tap("mpp");
  assert.match(said(await w.tap("mpu")), /can't be undone/);
  assert.ok(w.rows[0].applied_at);
});

test("the admin panel never reopens a sent line, or applies one that may have been sent", async () => {
  const at = "2027-01-10T00:00:00Z";
  const rows = [line(2000, { applied_at: at, applied_by: "Admin · paid move 41" }), line(500, { applied_at: at, applied_by: "Admin (site)" }),
    line(100, { applied_by: `paying ${ADMIN} abc` }), line(200), unsure(300), line(400, { applied_by: "sent move 9 · not recorded" }), line(600, { note: FLAG_NOTE })];
  const db = ledger(rows);
  const all = rows.map((r) => Number(r.id));
  const apply = await markFromSite(db.client(), LEAGUE, "apply", all, "Commish");
  assert.match(apply.ok ? apply.text : "", /^Marked 1 line applied\. Skipped 6:/);
  assert.deepEqual(rows.map((r) => Boolean(r.applied_at)), [true, true, false, true, false, false, false]);
  const undo = await markFromSite(db.client(), LEAGUE, "undo", all, "Commish");
  assert.match(undo.ok ? undo.text : "", /^Marked 2 lines not applied\. Skipped 5:/);
  assert.equal(rows[0].applied_by, "Admin · paid move 41");
  assert.ok(rows[0].applied_at);
});

test("the admin panel leaves a command that was just given out, and one nobody waited out", async () => {
  const rows = [line(100, { applied_by: waitingFor(60_000) }), line(200, { applied_by: waitingFor(6 * 60_000) })];
  const r = await markFromSite(ledger(rows).client(), LEAGUE, "apply", rows.map((x) => Number(x.id)), "Commish", new Date(NOW));
  assert.match(r.ok ? r.text : "", /Skipped 2: being paid or waiting for a command, to be checked on the card/);
  assert.deepEqual(rows.map((x) => Boolean(x.applied_at)), [false, false]);
});

test("undoing a checked-as-sent line on the site sends it back to check, not to payable", async () => {
  const rows = [line(500, { applied_at: "2027-01-10", applied_by: "checked sent · move 12 · Admin" })];
  await markFromSite(ledger(rows).client(), LEAGUE, "undo", [Number(rows[0].id)], "Commish");
  assert.deepEqual([rows[0].applied_at, rows[0].applied_by], [null, "check UnbelievaBoat · move 12"]);
});

// ---------- Cancel and Undo ----------

test("Cancel only releases a waiting command: once paid it changes nothing", async () => {
  const w = world([line(2000)]);
  const waiting = await w.tap("mpp", null);
  const token = NOW.toString(36);
  assert.deepEqual(buttons(waiting.data).map((b) => b.custom_id.split("|").slice(3).join(" ")), [token, `cancel ${token}`]);
  await w.tap("mpa");
  const writes = w.db.writes.length;
  assert.match(said(await w.tap("mpu|cancel")), /Already marked paid/);
  assert.equal(w.db.writes.length, writes);
  assert.ok(w.rows[0].applied_at);
  const released = world([line(2000, { applied_by: waitingFor(60_000) })]);
  await released.tap("mpu|cancel");
  assert.equal(released.rows[0].applied_by, null);
  assert.match(said(await released.tap("mpu|cancel")), /nothing was changed/);
});

test("an older Cancel tapped just after the card was marked paid asks before reopening it", async () => {
  for (const by of ["Admin (by hand)", "Admin · msg 1000", "checked sent · g1 · Admin"]) {
    const w = world([line(2000, { applied_at: new Date(NOW - 9 * 60_000).toISOString(), applied_by: by })]);
    const r = await w.tap("mpu");
    assert.equal(w.db.writes.length, 0, by);
    assert.match(embedOf(r).footer.text, /tap Undo/);
    assert.equal(buttons(r.data)[0].custom_id, `mpu|${KEY}|${USER}|undo`);
    await w.tap("mpu|undo");
    assert.equal(w.rows[0].applied_at, null, by);
  }
  const later = world([line(2000, { applied_at: new Date(NOW - 11 * 60_000).toISOString(), applied_by: "Admin (by hand)" })]);
  await later.tap("mpu");
  assert.equal(later.rows[0].applied_at, null);
  // while something is waiting, the old button is still a Cancel
  const waiting = world([line(2000, { applied_by: waitingFor(60_000) }), line(50, { applied_at: new Date(NOW).toISOString(), applied_by: "Admin (by hand)" })]);
  await waiting.tap("mpu");
  assert.equal(waiting.rows[0].applied_by, null);
  assert.ok(waiting.rows[1].applied_at);
});

// ---------- the amount on the button ----------

test("Pay sends nothing when the amount isn't the one on the button", async () => {
  const w = world([line(2000), line(500)]);
  const r = await w.tap("mpp|2000");
  assert.deepEqual(w.sent, []);
  assert.equal(w.db.writes.length, 0);
  assert.match(embedOf(r).footer.text, /amount changed to 2,500 Tickets, so nothing was sent/);
  assert.equal(buttons(r.data)[0].custom_id, `mpp|${KEY}|${USER}|2500`);
  assert.match(embedOf(await w.tap("mpp|9")).footer.text, /amount changed/);
  assert.deepEqual(w.sent, []);
  await w.tap("mpp|2500");
  assert.deepEqual(w.sent, [2500]);
});

test("a claim that comes out different from the button is let go, not sent", async () => {
  const w = world([line(2000), line(500)]);
  w.db.hooks.before = (op) => { if (String(op.patch?.applied_by).startsWith("paying")) w.rows[1].applied_at = "2027-01-10"; };
  const r = await w.tap("mpp|2500");
  assert.deepEqual(w.sent, []);
  assert.equal(w.rows[0].applied_by, null);
  assert.equal(buttons(r.data)[0].custom_id, `mpp|${KEY}|${USER}|2000`);
});

// ---------- Not paid on a claim with no move id ----------

const CLAIMED = NOW - 30 * 60_000;
const stale = () => line(2000, { applied_by: `paying ${ADMIN} ${CLAIMED.toString(36)}` });
const logged = (over: Row = {}) => ({ id: 77, league_id: LEAGUE, user_id: USER, kind: "payout", amount: 2000, status: "done", created_at: new Date(CLAIMED + 2000).toISOString(), ...over });

test("Not paid is refused when the move log has a done or sending payout from that claim", async () => {
  for (const status of ["done", "sending"]) {
    const w = world([stale()], { log: [logged({ status })] });
    assert.match(said(await w.tap("mpr")), /may have been sent \(move 77\)/, status);
    assert.equal(w.db.writes.length, 0);
  }
});

test("Not paid goes through when no payout in the log can be that claim's", async () => {
  for (const other of [{ status: "failed" }, { amount: 900 }, { kind: "refund" }, { user_id: "user-b" },
    { created_at: new Date(CLAIMED - 5 * 60_000).toISOString() }, { created_at: new Date(CLAIMED + 20 * 60_000).toISOString() }]) {
    const w = world([stale()], { log: [logged(other)] });
    await w.tap("mpr");
    assert.equal(w.rows[0].applied_by, null, JSON.stringify(other));
  }
  const unread = world([stale()]);
  unread.db.hooks.fail = (op) => op.table === "market_ticket_moves";
  assert.match(said(await unread.tap("mpr")), /Couldn't check/);
  assert.equal(unread.db.writes.length, 0);
});

// ---------- a card that may hold sent money ----------

const COMMAND_CARD = [{ title: "Member · +2,000 Tickets", description: `<@${DISCORD}>\n**Net: +2,000 Tickets**\n\`\`\`\n/add-money target: <@${DISCORD}> amount: 2000\n\`\`\`` }];

test("after an unclear or unrecorded send, the card shows no Net or command for those Tickets", async () => {
  const cases: [Move, (op: Op) => boolean][] = [
    [{ ok: false, id: 5, error: "timeout" }, () => false],
    [{ ok: true, id: 41 }, (op) => String(op.patch?.applied_by).includes("paid move")],
    [{ ok: false, id: 5, error: "UnbelievaBoat 403: no" }, (op) => op.kind === "update" && op.patch?.applied_by === null],
  ];
  for (const [move, fail] of cases) {
    const w = world([line(2000)], { move });
    w.db.hooks.fail = fail;
    const card = embedOf(await w.tap("mpp", CFG, ADMIN, COMMAND_CARD));
    assert.doesNotMatch(card.description!, /add-money|2,000/, card.footer.text);
    assert.match(card.description!, /\*\*Net: 0 Tickets\*\*/);
    assert.match(card.title!, /· 0 Tickets$/);
  }
});

test("a seen command that couldn't be recorded takes the command off the card", async () => {
  const w = world([line(500)], { messages: [reply(`Added 500 to <@${DISCORD}>`)] });
  const pay = await w.tap("mpp", null, ADMIN, [{ description: `**Net: +500 Tickets**\n/add-money target: <@${DISCORD}> amount: 500` }]);
  w.db.hooks.fail = stamping;
  const update = await watchForRun(pay.watch as RunWatch, pay.data.embeds as [], "Admin", w.deps);
  assert.doesNotMatch((update!.embeds as Shown[])[0].description!, /add-money/);
});

test("a watch that never read the channel says so", async () => {
  const w = world([line(500)]);
  w.deps.dc = (async () => ({ ok: false, status: 403, data: {} })) as PayDeps["dc"];
  const pay = await w.tap("mpp", null);
  const realError = console.error;
  console.error = () => {};
  try {
    const update = await watchForRun(pay.watch as RunWatch, pay.data.embeds as [], "Admin", w.deps);
    assert.match((update!.embeds as Shown[])[0].footer.text, /couldn't read this channel.*Don't run it again without checking UnbelievaBoat/);
    assert.match(String(w.rows[0].applied_by), /^check UnbelievaBoat · unseen /);
    w.later(60 * 60_000);
    await w.tap("mpp");
    assert.deepEqual(w.sent, []);
  } finally { console.error = realError; }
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
    owedRow(6, 40, waitingFor(60_000)),
    owedRow(7, 50, "confirmed not sent · Admin", FLAG_NOTE),
  ], NOW);
  assert.deepEqual([m.net, m.ids], [2050, [1, 7]]);
  assert.equal(m.lines.length, 2);
  assert.deepEqual([m.check!.amount, m.check!.lines.length, m.busy], [6000, 3, 140]);
});

test("a member with nothing free gets no amount and no lines to mark", () => {
  const [a, b] = owedByMember([owedRow(1, 5000, "check x"), owedRow(2, 80, waitingFor(60_000), "prize", "user-b")], NOW);
  assert.deepEqual([a.net, a.ids, a.check!.amount, a.busy], [0, [], 5000, null]);
  assert.deepEqual([b.net, b.ids, b.check, b.busy], [0, [], null, 80]);
});

// ---------- the Ticket move log ----------

test("a 408 is logged as may have gone through, another 4xx as refused", async () => {
  const before = process.env.UNBELIEVABOAT_TOKEN, realFetch = globalThis.fetch;
  process.env.UNBELIEVABOAT_TOKEN = "test";
  try {
    for (const [status, unsureMove] of [[408, true], [403, false]] as const) {
      const db = ledger([]);
      globalThis.fetch = (async () => new Response(JSON.stringify({ message: "no" }), { status })) as typeof fetch;
      const r = await moveTickets({ cfg: CFG, leagueId: LEAGUE, book: 20271, userId: USER, discordId: DISCORD, amount: 500, kind: "payout", reason: "test" }, db.client());
      const logged = String(db.moves[0].error);
      assert.equal(r.ok, false);
      assert.match(r.error!, new RegExp(`^UnbelievaBoat ${status}`)); // what Pay's refusal rule reads
      assert.equal(db.moves[0].status, "failed");
      assert.equal(logged.includes("may have gone through: check UnbelievaBoat"), unsureMove, `${status}: ${logged}`);
    }
  } finally {
    globalThis.fetch = realFetch;
    if (before === undefined) delete process.env.UNBELIEVABOAT_TOKEN; else process.env.UNBELIEVABOAT_TOKEN = before;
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

test("a reply that mentions someone else, or has numbers but not this amount, doesn't mark a waiting card", async () => {
  for (const text of [
    `Added 500 to <@${OTHER}>'s balance`, `<@${DISCORD}> and <@!${OTHER}>: added 500`, // another member, whatever the amount
    `Added 5,000 to <@${DISCORD}>'s balance`, `<@${DISCORD}> you have 20 Tickets`, `Added 50 to ${DISCORD}`, // this member, wrong amount
    "Added 5,000 Tickets", "Added 50 Tickets", // nobody, wrong amount
    "Something went wrong", `<@${ADMIN}>, something went wrong`, // no numbers, and the member isn't named
  ]) {
    const { w, update } = await watched([reply(text)]);
    assert.equal(w.rows[0].applied_at, null, text);
    assert.match(String(w.rows[0].applied_by), RELEASED, text); // released when the wait ran out
    assert.match((update!.embeds as Shown[])[0].footer.text, /Didn't see/, text);
  }
});

test("a reply with this exact amount, or naming this member with no numbers at all, marks it", async () => {
  for (const text of [
    `✅ Added <:ticket:500500500500500500>500 to <@${DISCORD}>'s cash balance`, `<@${ADMIN}> added 500 to <@${DISCORD}>`, `Added 500 to ${DISCORD}`,
    `Added <:coin:123456789012345678> to <@!${DISCORD}> <#123456789012345678>.`, `Added to ${DISCORD}.`, // no numbers
    "Added **500** Tickets", "Added 500 to the balance",
  ]) {
    const { w } = await watched([reply(text)]);
    assert.ok(w.rows[0].applied_at, text);
    assert.match(String(w.rows[0].applied_by), /msg 1000/);
  }
});

const stamping = (op: Op) => String(op.patch?.applied_by).includes("msg 1000") && Boolean(op.patch?.applied_at);

test("a seen command that can't be recorded is never left for Pay to send", async () => {
  let tries = 0;
  const { w, update } = await watched([reply(`Added 500 to <@${DISCORD}>`)], [line(500)], (op) => stamping(op) && ++tries > 0);
  assert.equal(tries, 3);
  assert.equal(w.rows[0].applied_by, "check UnbelievaBoat · seen msg 1000");
  assert.match((update!.embeds as Shown[])[0].footer.text, /couldn't be recorded: tap I ran it, don't run it again/);
  assert.deepEqual(buttons(update!).map((b) => b.custom_id.split("|")[0]), ["mpx", "mpr"]);
  w.db.hooks.fail = undefined;
  w.later(60 * 60_000);
  await w.tap("mpp");
  assert.deepEqual(w.sent, []);
  await w.tap("mpx");
  assert.ok(w.rows[0].applied_at);
});

test("if nothing can be written after a seen command, the card still offers I ran it", async () => {
  const { w, update } = await watched([reply(`Added 500 to <@${DISCORD}>`)], [line(500)], (op) => op.kind === "update");
  assert.deepEqual(buttons(update!).map((b) => b.custom_id.split("|")[0]), ["mpa"]);
  w.db.hooks.fail = undefined;
  await w.tap("mpa");
  assert.ok(w.rows[0].applied_at);
});

test("when the card can't be read at the end of the wait, it's left as it is", async () => {
  const { w, update } = await watched([], [line(500)], (op) => op.kind === "select");
  assert.equal(update, null);
  assert.match(String(w.rows[0].applied_by), /^waiting/);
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

// ---------- the last review's follow-ups ----------

test("Undo while another command is out leaves those lines out of Pay and keeps their buttons", async () => {
  const w = world([line(2000, { applied_at: new Date(NOW - 3_600_000).toISOString(), applied_by: "Admin (by hand)" }), line(700, { applied_by: waitingFor(60_000) })]);
  const r = await w.tap("mpu|undo");
  assert.equal(w.rows[0].applied_at, null);
  assert.equal(w.rows[1].applied_by, waitingFor(60_000));
  assert.deepEqual(buttons(r.data).map((b) => b.custom_id.split("|")[0]), ["mpp", "mpa", "mpu"]);
  assert.match(buttons(r.data)[0].label, /Pay 2,000 /);
});

test("an older Cancel just after a site mark asks first", async () => {
  const w = world([line(2000, { applied_at: new Date(NOW - 60_000).toISOString(), applied_by: "Commish (site)" })]);
  assert.match(embedOf(await w.tap("mpu")).footer.text, /tap Undo/);
  assert.equal(w.db.writes.length, 0);
});

test("a maybe-sent card loses the command even when its printed Net already matches", async () => {
  const w = world([line(2000)], { move: { ok: false, id: 5, error: "timeout" } });
  const card = embedOf(await w.tap("mpp", CFG, ADMIN, [{ description: "**Net: 0 Tickets**\n/add-money amount: 2000" }]));
  assert.doesNotMatch(card.description!, /add-money/);
});

test("a sent-but-not-recorded or still-locked card loses the command even when its printed Net already matches", async () => {
  const embeds = [{ description: "**Net: 0 Tickets**\n/add-money amount: 2000" }];
  const unrecorded = world([line(2000)]);
  unrecorded.db.hooks.fail = (op) => String(op.patch?.applied_by).includes("paid move");
  const stuck = world([line(2000)], { move: { ok: false, id: 5, error: "UnbelievaBoat 403: no" } });
  stuck.db.hooks.fail = (op) => op.kind === "update" && op.patch?.applied_by === null;
  const realError = console.error;
  console.error = () => {};
  try {
    for (const [w, said] of [[unrecorded, /couldn't record it/], [stuck, /couldn't be unlocked/]] as const) {
      const card = embedOf(await w.tap("mpp", CFG, ADMIN, embeds));
      assert.match(card.footer.text, said);
      assert.doesNotMatch(card.description!, /add-money/);
    }
  } finally { console.error = realError; }
});

test("the unreadable-channel card drops the command and keeps the warning and buttons", async () => {
  const w = world([unsure(5000), line(500)]);
  w.deps.dc = (async () => ({ ok: false, status: 403, data: {} })) as PayDeps["dc"];
  const pay = await w.tap("mpp", null, ADMIN, [{ description: `**Net: +500 Tickets**\n/add-money target: <@${DISCORD}> amount: 500` }]);
  const realError = console.error;
  console.error = () => {};
  try {
    const update = (await watchForRun(pay.watch as RunWatch, pay.data.embeds as [], "Admin", w.deps))!;
    const card = (update.embeds as Shown[])[0];
    assert.doesNotMatch(card.description!, /add-money/);
    assert.match(card.fields[0].value, /5,000 Tickets/);
    // the unseen command's lines are to be checked like the earlier send: no Pay, two answers for each
    assert.deepEqual(buttons(update).map((b) => b.custom_id.split("|")[0]), ["mpx", "mpr", "mpx", "mpr"]);
  } finally { console.error = realError; }
});

test("a Take card or a member with no Discord link never sends", async () => {
  const take = world([line(-500)]);
  const r = await take.tap("mpp");
  assert.deepEqual(take.sent, []);
  assert.match(r.command!, new RegExp(`^/remove-money target: <@${DISCORD}> amount: 500`));
  const unlinked = world([line(2000)], { link: async () => null });
  const u = await unlinked.tap("mpp");
  assert.deepEqual(unlinked.sent, []);
  assert.match(u.command!, /Add 2,000 Tickets by hand/);
});

test("a command handed out between Pay's read and its write isn't taken over", async () => {
  for (const cfg of [CFG, null]) {
    for (const before of [null, "confirmed not sent · Admin"]) {
      const w = world([line(2000, { applied_by: before })]);
      const theirs = `waiting ${ADMIN2} ${NOW.toString(36)}`;
      w.db.hooks.before = () => { w.rows[0].applied_by = theirs; };
      const r = await w.tap("mpp", cfg);
      assert.match(said(r), /already paying/, `${cfg ? "send" : "fallback"} ${before}`);
      assert.deepEqual(w.sent, []);
      assert.equal(w.rows[0].applied_by, theirs);
    }
  }
});

test("a button doesn't overwrite a line that changed after it was read", async () => {
  const cases: [string, () => Row][] = [
    ["mpx", () => unsure(5000)], ["mpr", () => unsure(5000)],
    ["mpa", () => line(2000, { applied_by: waitingFor(60_000) })], ["mpu|cancel", () => line(2000, { applied_by: waitingFor(60_000) })],
  ];
  for (const [kind, make] of cases) {
    for (const change of [{ applied_by: "paying 1 zzz" }, { applied_at: "2027-01-10T11:59:00Z" }]) {
      const w = world([make()]);
      let now: Row = {};
      w.db.hooks.before = () => { Object.assign(w.rows[0], change); now = { ...w.rows[0] }; };
      assert.match(said(await w.tap(kind)), /That card changed/, `${kind} ${Object.keys(change)}`);
      assert.deepEqual(w.rows[0], now, `${kind} ${Object.keys(change)}`);
    }
  }
});

test("the watcher ignores another admin's command, the wrong command and a person's message", async () => {
  const good = reply(`Added 500 to <@${DISCORD}>`);
  for (const [what, message] of [
    ["another admin", { ...good, interaction_metadata: { name: "add-money", user: { id: ADMIN2 } } }],
    ["remove-money", { ...good, interaction_metadata: { name: "remove-money", user: { id: ADMIN } } }],
    ["a person", { ...good, author: { id: "someone", bot: false } }],
  ] as const) {
    const { w } = await watched([message]);
    assert.equal(w.rows[0].applied_at, null, what);
  }
});

test("a reply that already paid another card doesn't pay this one", async () => {
  const other = line(500, { report_key: "other", applied_at: "2027-01-10T11:00:00Z", applied_by: "Admin · msg 1000" });
  const { w } = await watched([reply(`Added 500 to <@${DISCORD}>`)], [line(500), other]);
  assert.equal(w.rows[0].applied_at, null);
});

test("the watcher asks Discord for messages from just before the Pay tap", async () => {
  const { w } = await watched([reply(`Added 500 to <@${DISCORD}>`)]);
  const after = (BigInt(NOW - 5_000) - BigInt(1420070400000)) << BigInt(22);
  assert.deepEqual(w.paths, [`/channels/ch/messages?after=${after}&limit=50`]);
});

test("the watch stops, writing nothing, once the card is cancelled or marked by hand", async () => {
  for (const change of [{ applied_by: null }, { applied_at: "2027-01-10T12:00:05Z", applied_by: "Other (by hand)" }]) {
    const w = world([line(500)]);
    const pay = await w.tap("mpp", null);
    let sleeps = 0;
    const sleep = w.deps.sleep;
    w.deps.sleep = async (ms) => { if (++sleeps === 2) Object.assign(w.rows[0], change); await sleep(ms); };
    const writes = w.db.writes.length;
    assert.equal(await watchForRun(pay.watch as RunWatch, pay.data.embeds as [], "Admin", w.deps), null);
    assert.equal(sleeps, 2);
    assert.equal(w.db.writes.length, writes);
  }
});

test("a command is in progress to the last millisecond of 5 minutes, a claim in flight to that of 2", async () => {
  const owed = (ago: number) => { const m = owedByMember([owedRow(1, 2000, waitingFor(ago))], NOW)[0]; return [m.busy, m.check?.amount ?? null, m.net]; };
  assert.deepEqual([owed(5 * 60_000 - 1), owed(5 * 60_000)], [[2000, null, 0], [null, 2000, 0]]);
  const claim = (ago: number) => world([line(2000, { applied_by: `paying ${ADMIN} ${(NOW - ago).toString(36)}` })]);
  const young = claim(2 * 60_000 - 1);
  assert.match(said(await young.tap("mpr")), /still be on its way/);
  const old = claim(2 * 60_000);
  await old.tap("mpr");
  assert.equal(old.rows[0].applied_by, null);
});

test("the move log is searched from a minute before the claim to ten minutes after", async () => {
  for (const [offset, blocks] of [[-59_000, true], [-61_000, false], [10 * 60_000, true], [10 * 60_000 + 1_000, false]] as const) {
    const w = world([stale()], { log: [logged({ created_at: new Date(CLAIMED + offset).toISOString() })] });
    await w.tap("mpr");
    assert.equal(w.rows[0].applied_by === null, !blocks, String(offset));
  }
});

test("a send that throws is unclear, and isn't tried again", async () => {
  const w = world([line(2000)]);
  let calls = 0;
  w.deps.move = (async () => { calls++; throw new Error("socket hang up"); }) as PayDeps["move"];
  await w.tap("mpp");
  assert.equal(w.rows[0].applied_by, "check UnbelievaBoat · move ?");
  await w.tap("mpp");
  assert.equal(calls, 1);
});

test("the site marks more than 1,000 lines, and reports a failed read or write", async () => {
  const make = () => Array.from({ length: 1050 }, () => line(1));
  const rows = make(), db = ledger(rows);
  const r = await markFromSite(db.client(), LEAGUE, "apply", rows.map((x) => Number(x.id)), "Commish");
  assert.deepEqual(r, { ok: true, text: "Marked 1050 lines applied." });
  assert.ok(rows.every((x) => x.applied_at));
  const realError = console.error;
  console.error = () => {};
  try {
    for (const kind of ["select", "update"] as const) {
      const some = make().slice(0, 3), broken = ledger(some);
      broken.hooks.fail = (op) => op.kind === kind;
      assert.deepEqual(await markFromSite(broken.client(), LEAGUE, "apply", some.map((x) => Number(x.id)), "Commish"), { ok: false, error: "timeout" }, kind);
      assert.ok(some.every((x) => !x.applied_at));
    }
  } finally { console.error = realError; }
});

// ---------- a command nobody could confirm is never payable by age ----------

/** Runs the watcher quietly, then taps Pay an hour later: what that sent. */
async function payAfterAnHour(w: ReturnType<typeof world>, watch: () => Promise<unknown>) {
  const realError = console.error;
  console.error = () => {};
  try {
    const update = await watch();
    w.db.hooks.fail = undefined;
    w.later(60 * 60_000);
    await w.tap("mpp");
    return update as Record<string, unknown> | null;
  } finally { console.error = realError; }
}
const run = (w: ReturnType<typeof world>, pay: Awaited<ReturnType<ReturnType<typeof world>["tap"]>>) => () => watchForRun(pay.watch as RunWatch, pay.data.embeds as [], "Admin", w.deps);

test("an outage that stops the card being written leaves its lines to check, not to pay", async () => {
  // the reply is seen, and neither "paid" nor "check" can be saved
  const w = world([line(500)], { messages: [reply(`Added 500 to <@${DISCORD}>`)] });
  const pay = await w.tap("mpp", null);
  w.db.hooks.fail = (op) => op.kind === "update";
  await payAfterAnHour(w, run(w, pay));
  assert.match(String(w.rows[0].applied_by), /^waiting/);
  assert.deepEqual(w.sent, []);
});

test("a wait whose release can't be saved offers I ran it or Cancel, and never turns into a Pay", async () => {
  const w = world([line(500)]);
  const pay = await w.tap("mpp", null);
  w.db.hooks.fail = (op) => op.kind === "update";
  const update = await payAfterAnHour(w, run(w, pay));
  assert.match((update!.embeds as Shown[])[0].footer.text, /couldn't be unlocked/);
  assert.deepEqual(buttons(update!).map((b) => b.custom_id.split("|")[0]), ["mpa", "mpu"]);
  assert.deepEqual(w.sent, []);
});

test("when the last look fails, or a reply can't be judged, the lines wait for an admin", async () => {
  // the channel is read at first, then Discord stops answering
  const gone = world([line(500)]);
  let looks = 0;
  gone.deps.dc = (async () => (++looks < 3 ? { ok: true, status: 200, data: [] } : { ok: false, status: 500, data: {} })) as PayDeps["dc"];
  // the reply is there, but whether it already paid a card can't be read
  const unjudged = world([line(500)], { messages: [reply(`Added 500 to <@${DISCORD}>`)] });
  // or whether it can be taken
  const untaken = world([line(500)], { messages: [reply(`Added 500 to <@${DISCORD}>`)] });
  for (const [w, fail] of [[gone, undefined], [unjudged, (op: Op) => op.filters.includes("like applied_by")], [untaken, (op: Op) => op.table === "market_used_replies"]] as const) {
    const pay = await w.tap("mpp", null);
    w.db.hooks.fail = fail;
    const update = await payAfterAnHour(w, run(w, pay));
    assert.match(String(w.rows[0].applied_by), /^check UnbelievaBoat · unseen/);
    assert.match((update!.embeds as Shown[])[0].footer.text, /can't tell whether \/add-money was run/);
    assert.deepEqual(w.sent, []);
    assert.equal(w.rows[0].applied_at, null);
  }
});

// ---------- one reply, one card ----------

/** Two cards for the same amount, both watching when one reply arrives: both pass the ledger check before either marks. */
async function twoCards(noReplies = false) {
  const w = world([line(500, { report_key: KEY }), line(500, { report_key: "other", user_id: USER })], { messages: [reply("Added 500 Tickets")] });
  w.db.hooks.noReplies = noReplies;
  const pay = (key: string) => payoutButton(LEAGUE, `mpp|${key}|${USER}`, "Admin", [{ description: "card" }], null, { adminId: ADMIN, channelId: "ch" }, w.deps);
  const first = await pay(KEY), second = await pay("other");
  let checks = 0;
  let release!: () => void;
  const both = new Promise<void>((ok) => { release = ok; });
  const client = w.db.client() as unknown as { from: (t: string) => Record<string, unknown> };
  const db: PayDeps["db"] = () => ({ from: (t: string) => {
    const q = client.from(t) as { like: (...a: unknown[]) => unknown; then: (ok: (v: unknown) => unknown, no?: (e: unknown) => unknown) => Promise<unknown> };
    const like = q.like.bind(q), then = q.then.bind(q);
    q.like = (...a) => { like(...a); q.then = (ok, no) => then(async (v) => { if (++checks === 2) release(); await both; return ok(v); }, no); return q; };
    return q;
  } }) as never;
  const deps = { ...w.deps, db };
  await Promise.all([first, second].map((p) => watchForRun(p.watch as RunWatch, p.data.embeds as [], "Admin", deps)));
  return w;
}

test("one UnbelievaBoat reply marks one card, even when two watch at once", async () => {
  const w = await twoCards();
  assert.deepEqual(w.rows.map((r) => Boolean(r.applied_at)).sort(), [false, true]);
  assert.deepEqual(w.db.replies.map((r) => r.message_id), ["1000"]);
});

test("without migration 0035 the watcher works as before", async () => {
  const { w } = await watched([reply(`Added 500 to <@${DISCORD}>`)]);
  assert.ok(w.rows[0].applied_at);
  const old = world([line(500)], { messages: [reply(`Added 500 to <@${DISCORD}>`)] });
  old.db.hooks.noReplies = true;
  const pay = await old.tap("mpp", null);
  await run(old, pay)();
  assert.ok(old.rows[0].applied_at);
});

test("a reply that marked nothing because the card changed is left for another card", async () => {
  const w = world([line(500)], { messages: [reply(`Added 500 to <@${DISCORD}>`)] });
  const pay = await w.tap("mpp", null);
  w.db.hooks.before = (op) => { if (String(op.patch?.applied_by).includes("msg 1000")) w.rows[0].applied_by = null; };
  assert.equal(await run(w, pay)(), null);
  assert.equal(w.db.replies.length, 0);
});

// ---------- the report when a Discord link can't be looked up ----------

test("a report says it couldn't check a link, not that there is none, and asks for nothing by hand", async (t) => {
  const { discordWorld } = await import("./fixtures/discordWorld");
  const { standInSupabaseAdmin } = await import("../src/lib/supabase/server");
  const { marketBook } = await import("../src/lib/league/markets");
  const w = discordWorld();
  t.after(() => standInSupabaseAdmin(null));
  w.db.tables.market_ledger = [{ id: 1, league_id: w.id, book: 20271, user_id: "u1", kind: "credit", amount: 500, note: "prize", applied_at: null, applied_by: null, created_at: "2027-09-09T00:00:00Z" }];
  w.db.hooks.user = () => ({ data: { user: null }, error: { message: "auth is down" } });
  const realError = console.error;
  console.error = () => {};
  try {
    await postPayoutReport({ slug: w.slug, leagueId: w.id, guildId: w.guild, categoryId: "cat", d: w.data, book: marketBook(w.data), tickets: CFG });
  } finally { console.error = realError; }
  const card = w.discord.sent("POST", /\/messages$/).map((c) => (c.body.embeds as Shown[])[0]).find((e) => e.description?.includes("Net:"))!;
  assert.match(card.description!, /couldn't check their Discord link/);
  assert.match(card.description!, /tap Pay, which checks again/);
  assert.doesNotMatch(card.description!, /no Discord linked|by hand/);
});

test("a card's lines are all read, past 1,000, so debits beyond them aren't left out of a Pay", async () => {
  // 1,000 credits, then debits that leave less owed than the first page says
  const lines = [...Array.from({ length: 1000 }, () => line(1)), line(-900)];
  const w = world(lines);
  assert.match(said(await w.tap("mpp")), /1,001 unpaid lines, more than a button can mark at once\. Nothing was sent/);
  assert.match(said(await w.tap("mpa|free|100")), /Nothing was changed/);
  assert.deepEqual(w.sent, []);
  assert.ok(w.rows.every((r) => !r.applied_at && !r.applied_by));
});

// ---------- "I ran it" and Cancel answer for their own command ----------

type Pressed = { custom_id: string; label: string };
/** Taps a button exactly as a card posted it. */
const tapOn = (w: ReturnType<typeof world>, b: Pressed) => w.tap(b.custom_id.split("|").filter((_, i) => i !== 1 && i !== 2).join("|"), null);
const button = (r: Record<string, unknown>, kind: string) => buttons(r).find((b) => b.custom_id.split("|")[0] === kind)!;
const OLD = 3_600_000;
/** A card with a command nobody waited out (2,000) and a free line (500), then a new command for the free one. */
async function oldAndNew() {
  const w = world([line(2000, { applied_by: waitingFor(OLD) }), line(500)]);
  const r = await w.tap("mpp", null);
  assert.deepEqual(ids(r), ["mpa", "mpu", "mpx", "mpr"]);
  const untouched = () => assert.deepEqual([w.rows[0].applied_at, w.rows[0].applied_by], [null, waitingFor(OLD)]);
  return { w, r, untouched };
}

test("an old and a new command on one card: I ran it marks only the new one's line, and Undo reopens only that", async () => {
  const { w, r, untouched } = await oldAndNew();
  const done = await tapOn(w, button(r.data, "mpa"));
  assert.ok(w.rows[1].applied_at);
  untouched();
  assert.deepEqual(ids(done), ["mpu", "mpx", "mpr"]);
  await tapOn(w, button(done.data, "mpu"));
  assert.deepEqual([w.rows[1].applied_at, w.rows[1].applied_by], [null, null]);
  untouched();
  await w.tap("mpp");
  assert.deepEqual(w.sent, [500]);
});

test("an old and a new command on one card: Cancel releases only the new one's line", async () => {
  const { w, r, untouched } = await oldAndNew();
  await tapOn(w, button(r.data, "mpu"));
  assert.equal(w.rows[1].applied_by, null);
  untouched();
});

test("an old command's own buttons change nothing while another command is out", async () => {
  const { w, untouched } = await oldAndNew();
  const writes = w.db.writes.length, t = (NOW - OLD).toString(36);
  for (const kind of [`mpa|${t}`, `mpu|cancel|${t}`]) assert.match(embedOf(await w.tap(kind)).footer.text, /can't be answered with that button/, kind);
  assert.equal(w.db.writes.length, writes);
  untouched();
  assert.equal(w.rows[1].applied_at, null);
});

test("two commands out: each has its own buttons, and an older button that names none doesn't guess", async () => {
  const w = world([line(2000, { applied_by: waitingFor(60_000) }), line(700, { applied_by: waitingFor(30_000) }), line(50)]);
  const card = cardMoney(KEY, USER, w.rows.map((r) => ({ id: Number(r.id), amount: Number(r.amount), note: "prize", appliedBy: r.applied_by as string | null })), NOW);
  assert.deepEqual(card.rows[0].map((b) => b.label), ["Pay 50 Tickets", "I ran it ✓ · 700", "Cancel · 700", "I ran it ✓ · 2,000", "Cancel · 2,000"]);
  assert.equal(new Set(card.rows[0].map((b) => b.custom_id)).size, 5);
  for (const kind of ["mpa", "mpu|cancel"]) assert.match(said(await w.tap(kind)), /Two commands are out on this card/, kind);
  assert.equal(w.db.writes.length, 0);
  await tapOn(w, card.rows[0][3]);
  assert.deepEqual(w.rows.map((r) => Boolean(r.applied_at)), [true, false, false]);
  assert.equal(w.rows[1].applied_by, waitingFor(30_000));
});

test("I ran it after its command was let go marks what's free; once that's marked, the same button does nothing", async () => {
  const w = world([line(500)]);
  const pay = await w.tap("mpp", null);
  const update = await run(w, pay)();
  assert.equal(w.rows[0].applied_by, `confirmed not sent, released ${NOW.toString(36)}`);
  const ran = button(update!, "mpa");
  assert.equal(ran.custom_id, `mpa|${KEY}|${USER}|${NOW.toString(36)}|r`);
  await tapOn(w, ran);
  assert.ok(w.rows[0].applied_at);
  w.rows.push(line(80));
  assert.match(said(await tapOn(w, ran)), /Nothing on this card is left from that command, so nothing was marked/);
  assert.equal(w.rows[1].applied_at, null);
});

test("I ran it for a command the watcher couldn't see leaves other lines alone", async () => {
  const w = world([line(500)]);
  const pay = await w.tap("mpp", null);
  w.deps.dc = (async () => ({ ok: false, status: 500, data: {} })) as PayDeps["dc"];
  await quiet(run(w, pay));
  w.rows.push(line(80));
  const writes = w.db.writes.length;
  assert.match(embedOf(await w.tap(`mpa|${NOW.toString(36)}`)).footer.text, /can't be answered with that button/);
  assert.equal(w.db.writes.length, writes);
});

// ---------- what the watcher does when it can't be sure ----------

/** Runs `fn` with console.error collected. */
async function quiet<T>(fn: () => Promise<T>, log: string[] = []): Promise<T> {
  const real = console.error;
  console.error = (...a: unknown[]) => { log.push(a.join(" ")); };
  try { return await fn(); } finally { console.error = real; }
}
const answer = (data: unknown) => ({ ok: true, status: 200, data: data as never });
const UNSEEN = /^check UnbelievaBoat · unseen /;
/** After the watch: held for an admin, and a Pay an hour later sends nothing. */
async function held(w: ReturnType<typeof world>) {
  assert.match(String(w.rows[0].applied_by), UNSEEN);
  w.db.hooks.fail = undefined;
  w.later(60 * 60_000);
  await w.tap("mpp");
  assert.deepEqual(w.sent, []);
  assert.equal(w.rows[0].applied_at, null);
}

test("one good look, then Discord or the card can't be read: the lines are held", async () => {
  const gone = world([line(500)]);
  let looks = 0;
  gone.deps.dc = (async () => { if (looks++) throw new Error("down"); return answer([]); }) as PayDeps["dc"];
  const first = await gone.tap("mpp", null);
  await quiet(run(gone, first));
  await held(gone);

  const dark = world([line(500)]);
  const second = await dark.tap("mpp", null);
  let reads = 0;
  dark.db.hooks.fail = (op) => op.table === "market_ledger" && op.kind === "select" && ++reads <= 24; // every look, not the last read
  await quiet(run(dark, second));
  await held(dark);
});

test("an answer that isn't a list of messages, or a full page, isn't a clean look", async () => {
  const chatter = Array.from({ length: 50 }, (_, i) => ({ id: String(2000 + i), author: { id: "x", bot: false }, content: "hi" }));
  for (const data of [{}, chatter]) {
    const w = world([line(500)]);
    w.deps.dc = (async () => answer(data)) as PayDeps["dc"];
    const pay = await w.tap("mpp", null);
    const log: string[] = [];
    await quiet(run(w, pay), log);
    assert.equal(log.some((l) => l.startsWith("payout watch messages: not a list")), !Array.isArray(data));
    await held(w);
  }
});

test("when Discord fails and the hold can't be saved, the card offers I ran it or Cancel, and nothing is sent", async () => {
  const w = world([line(500)]);
  const pay = await w.tap("mpp", null);
  w.deps.dc = (async () => ({ ok: false, status: 500, data: {} })) as PayDeps["dc"];
  w.db.hooks.fail = (op) => op.kind === "update";
  const update = await quiet(run(w, pay));
  assert.deepEqual(buttons(update!).map((b) => b.custom_id.split("|")[0]), ["mpa", "mpu"]);
  w.db.hooks.fail = undefined;
  w.later(60 * 60_000);
  await w.tap("mpp");
  assert.deepEqual(w.sent, []);
});

test("a paid or released card doesn't ask to check lines whose command has since grown old", async () => {
  for (const messages of [[reply(`Added 500 to <@${DISCORD}>`)], []]) {
    const w = world([line(500)]);
    const pay = await w.tap("mpp", null);
    w.deps.dc = (async () => { w.later(6 * 60_000); return answer(messages); }) as PayDeps["dc"];
    const update = await run(w, pay)();
    assert.ok(!buttons(update!).some((b) => /^mp[xr]/.test(b.custom_id)), `${messages.length}`);
    assert.ok(!(update!.embeds as Shown[])[0].fields?.some((f) => /Check UnbelievaBoat/.test(f.name)), `${messages.length}`);
  }
});

// ---------- whose reply it is ----------

test("a reply taken by this card's earlier command doesn't pay its next one", async () => {
  const w = world([line(500)], { messages: [reply(`Added 500 to <@${DISCORD}>`)] });
  w.db.replies.push({ message_id: "1000", league_id: LEAGUE, user_id: USER, report_key: KEY, token: `waiting ${ADMIN} abc` });
  const pay = await w.tap("mpp", null);
  await run(w, pay)();
  assert.equal(w.rows[0].applied_at, null);
});

test("a claim whose answer was lost is this command's own on the next look; unreadable, the lines are held", async () => {
  for (const lookupFails of [false, true]) {
    const w = world([line(500)], { messages: [reply(`Added 500 to <@${DISCORD}>`)] });
    const pay = await w.tap("mpp", null);
    let lost = 0;
    w.db.hooks.lose = (op) => op.table === "market_used_replies" && op.kind === "insert" && !lost++;
    if (lookupFails) w.db.hooks.fail = (op) => op.table === "market_used_replies" && op.kind === "select";
    await quiet(run(w, pay));
    if (lookupFails) await held(w);
    else assert.match(String(w.rows[0].applied_by), /msg 1000/);
  }
});

test("a mark that landed but whose answer was lost keeps the reply taken and shows the card paid", async () => {
  const w = world([line(500)], { messages: [reply(`Added 500 to <@${DISCORD}>`)] });
  const pay = await w.tap("mpp", null);
  let lost = 0;
  w.db.hooks.lose = (op) => stamping(op) && !lost++;
  const update = await quiet(run(w, pay));
  assert.match((update!.embeds as Shown[])[0].footer.text, /Paid/);
  assert.ok(w.rows[0].applied_at);
  assert.equal(w.db.replies.length, 1);
});

test("when it can't be read whether the reply marked a line, it stays taken", async () => {
  const w = world([line(500)], { messages: [reply(`Added 500 to <@${DISCORD}>`)] });
  const pay = await w.tap("mpp", null);
  w.db.hooks.before = (op) => { if (stamping(op)) w.rows[0].applied_by = null; };
  let looks = 0;
  w.db.hooks.fail = (op) => op.filters.includes("like applied_by") && ++looks > 1;
  assert.equal(await quiet(run(w, pay)), null);
  assert.equal(w.db.replies.length, 1);
});

test("a missing replies table is known by either code", async () => {
  const w = world([line(500)], { messages: [reply(`Added 500 to <@${DISCORD}>`)] });
  w.db.hooks.noReplies = "42P01";
  const pay = await w.tap("mpp", null);
  await run(w, pay)();
  assert.ok(w.rows[0].applied_at);
});

// ---------- cards around the 1,000-line limit ----------

test("exactly 1,000 lines still pay", async () => {
  const w = world(Array.from({ length: 1000 }, () => line(1)));
  await w.tap("mpp");
  assert.deepEqual(w.sent, [1000]);
  assert.ok(w.rows.every((r) => r.applied_at));
});

test("a card whose second page can't be read sends nothing", async () => {
  const w = world(Array.from({ length: 1001 }, () => line(1)));
  w.db.hooks.fail = (op) => op.table === "market_ledger" && op.from === 1000;
  assert.match(said(await w.tap("mpp")), /Couldn't read that card/);
  assert.deepEqual(w.sent, []);
  assert.equal(w.db.writes.length, 0);
});

test("Undo of over 1,000 paid lines changes nothing", async () => {
  const w = world(Array.from({ length: 1001 }, () => line(1, { applied_at: new Date(NOW - OLD).toISOString(), applied_by: "Admin (by hand)" })));
  assert.match(said(await w.tap("mpu|undo")), /1,001 paid lines, more than a button can reopen at once\. Nothing was changed/);
  assert.equal(w.db.writes.length, 0);
});

// ---------- what a let-go command's "I ran it" marks ----------

test("a line said not to be paid during the wait isn't marked by the command's I ran it", async () => {
  const w = world([unsure(300), line(500)]);
  const pay = await w.tap("mpp", null);
  await w.tap("mpr"); // the earlier 300 never arrived: free again
  const update = await run(w, pay)();
  assert.match(buttons(update!)[0].label, /Pay 800 /);
  await tapOn(w, button(update!, "mpa"));
  assert.deepEqual(w.rows.map((r) => Boolean(r.applied_at)), [false, true]);
  await w.tap("mpp");
  assert.deepEqual(w.sent, [300]);
});

test("a line reopened during the wait isn't marked by the command's I ran it", async () => {
  const w = world([line(300, { applied_at: new Date(NOW - 3_600_000).toISOString(), applied_by: "Admin (by hand)" }), line(500)]);
  const pay = await w.tap("mpp", null);
  await w.tap("mpu|undo");
  const update = await run(w, pay)();
  await tapOn(w, button(update!, "mpa"));
  assert.deepEqual(w.rows.map((r) => Boolean(r.applied_at)), [false, true]);
});

test("an I ran it that names no command marks only what it was shown for", async () => {
  // an older button after its command was let go, stamped or (before this) not
  const w = world([line(500)]);
  const pay = await w.tap("mpp", null);
  await run(w, pay)();
  for (const rows of [w, world([line(500)])]) {
    const writes = rows.db.writes.length;
    assert.match(said(await rows.tap("mpa")), /nothing was marked\. If you already ran it or paid by hand, use Mark applied/);
    assert.equal(rows.db.writes.length, writes);
  }
  // a let-go line netting against another isn't "nothing to pay" for an older button
  const netted = world([line(500, { applied_by: "confirmed not sent, released abc" }), line(-500)]);
  assert.match(said(await netted.tap("mpa")), /nothing was marked/);
  // one that really is nothing to pay still marks
  const zero = world([line(500), line(-500)]);
  await zero.tap("mpa");
  assert.ok(zero.rows.every((r) => r.applied_at));
});

test("after a refused send, I ran it marks only the amount that was refused", async () => {
  for (const freed of [false, true]) {
    const w = world([line(500)], { move: { ok: false, id: 5, error: "UnbelievaBoat 403: no" } });
    const card = await w.tap("mpp");
    const ran = button(card.data, "mpa");
    assert.equal(ran.custom_id, `mpa|${KEY}|${USER}|free|500`);
    if (freed) w.rows.push(line(300));
    const r = await tapOn(w, ran);
    assert.deepEqual(w.rows.map((x) => Boolean(x.applied_at)), freed ? [false, false] : [true]);
    if (freed) assert.match(said(r), /has changed since that button was posted/);
  }
});

// ---------- every command keeps both its buttons ----------

const pairOf = (ms: number) => [`mpa|${KEY}|${USER}|${ms.toString(36)}`, `mpu|${KEY}|${USER}|cancel|${ms.toString(36)}`];
const idsOf = (r: Record<string, unknown>) => buttons(r).map((b) => b.custom_id);

test("the watcher's cards keep the buttons of another command still out", async () => {
  const paidStamp = (op: Op) => String(op.patch?.applied_by).includes("msg 1000");
  const cases: { name: string; messages?: unknown[]; down?: boolean; fail?: (op: Op) => boolean; footer: RegExp }[] = [
    { name: "paid", messages: [reply(`Added 500 to <@${DISCORD}>`)], footer: /Paid/ },
    { name: "seen, not recorded", messages: [reply(`Added 500 to <@${DISCORD}>`)], fail: (op) => stamping(op), footer: /couldn't be recorded/ },
    { name: "nothing can be written", messages: [reply(`Added 500 to <@${DISCORD}>`)], fail: (op) => op.kind === "update" && paidStamp(op), footer: /couldn't be recorded/ },
    { name: "not sure", down: true, footer: /can't tell whether/ },
    { name: "let go", footer: /Didn't see/ },
    { name: "couldn't be let go", fail: (op) => op.kind === "update", footer: /couldn't be unlocked/ },
  ];
  for (const c of cases) {
    const w = world([line(500)], { messages: c.messages });
    const first = await w.tap("mpp", null);
    w.rows.push(line(700));
    w.later(1000);
    await w.tap("mpp", null); // a second command, for the 700
    if (c.down) w.deps.dc = (async () => ({ ok: false, status: 500, data: {} })) as PayDeps["dc"];
    w.db.hooks.fail = c.fail;
    const update = (await quiet(run(w, first)))!;
    assert.match((update.embeds as Shown[])[0].footer.text, c.footer, c.name);
    for (const id of pairOf(NOW + 1000)) assert.ok(idsOf(update).includes(id), `${c.name}: ${id}`);
    assert.equal(new Set(idsOf(update)).size, idsOf(update).length, c.name);
    // the first command's own: I ran it wherever it can still be answered
    const own = c.name === "let go" ? `${pairOf(NOW)[0]}|r` : pairOf(NOW)[0];
    assert.equal(idsOf(update).includes(own), ["nothing can be written", "let go", "couldn't be let go"].includes(c.name), c.name);
  }
});

test("with several commands out, each one shown has both its buttons, in rows of at most five", async () => {
  const w = world([line(500, { applied_by: waitingFor(60_000) }), line(700, { applied_by: waitingFor(30_000) }), line(900, { applied_by: waitingFor(10_000) }), line(50)]);
  const card = cardMoney(KEY, USER, w.rows.map((r) => ({ id: Number(r.id), amount: Number(r.amount), note: "prize", appliedBy: r.applied_by as string | null })), NOW);
  const check = (rows: { custom_id: string }[][], commands: number[]) => {
    assert.ok(rows.length <= 5 && rows.every((r) => r.length <= 5));
    for (const ago of commands) {
      const [ran, cancel] = pairOf(NOW - ago);
      const row = rows.find((r) => r.some((b) => b.custom_id === ran));
      assert.ok(row?.some((b) => b.custom_id === cancel), `${ago}: both, side by side`);
    }
  };
  check(card.rows, [60_000, 30_000, 10_000]);
  const marked = await w.tap(`mpa|${(NOW - 60_000).toString(36)}`);
  check(rowsOf(marked.data), [30_000, 10_000]);
  assert.ok(buttons(marked.data).some((b) => b.custom_id === `mpu|${KEY}|${USER}|undo`));
});

// ---------- a rebuilt card keeps the let-go command's I ran it ----------

const LET_GO = /Released without a reply/;
const fieldNames = (r: Record<string, unknown>) => ((r.embeds as Shown[])[0].fields || []).map((f) => f.name);
const letGoButton = (r: Record<string, unknown>) => buttons(r).find((b) => b.custom_id === `mpa|${KEY}|${USER}|${NOW.toString(36)}|r`);
/** 500's command was given and the watcher let it go; an earlier 300 is still to be checked, and 200 was already paid. */
async function letGo() {
  const w = world([unsure(300), line(500), line(200, { applied_at: new Date(NOW - 3_600_000).toISOString(), applied_by: "Admin (by hand)" })]);
  const pay = await w.tap("mpp", null);
  const update = (await run(w, pay)())!;
  const onlyC = async (card: Record<string, unknown>) => {
    const ran = letGoButton(card);
    assert.ok(ran, "the command's I ran it");
    assert.equal(ran.label, "I ran it ✓ · 500");
    assert.ok(fieldNames(card).some((n) => LET_GO.test(n)));
    const other = structuredClone(w.rows[0]);
    const done = await tapOn(w, ran);
    assert.deepEqual(w.rows[0], other); // only c's line
    assert.ok(w.rows[1].applied_at);
    assert.ok(!letGoButton(done.data));
    assert.ok(!fieldNames(done.data).some((n) => LET_GO.test(n)));
  };
  return { w, update, onlyC };
}

test("the watcher's card says the lines were released without a reply, and its I ran it marks them", async () => {
  const { update, onlyC } = await letGo();
  await onlyC(update);
});

test("Not paid on another line after a release keeps the released command's I ran it", async () => {
  const { w, onlyC } = await letGo();
  const rebuilt = await w.tap("mpr");
  assert.match(buttons(rebuilt.data)[0].label, /Pay 800 /);
  await onlyC(rebuilt.data);
});

test("so do Mark sent on another line, an Undo, a repriced Pay and a new report", async () => {
  const sent = await letGo();
  await sent.onlyC((await sent.w.tap("mpx")).data);
  const undone = await letGo();
  await undone.onlyC((await undone.w.tap("mpu|undo")).data);
  const repriced = await letGo();
  await repriced.onlyC((await repriced.w.tap("mpp|9")).data);
  const report = await letGo();
  const card = cardMoney(KEY, USER, report.w.rows.slice(0, 2).map((r) => ({ id: Number(r.id), amount: Number(r.amount), note: "prize", appliedBy: r.applied_by as string | null })), NOW);
  assert.ok(card.rows.flat().some((b) => b.custom_id === `mpa|${KEY}|${USER}|${NOW.toString(36)}|r`));
  assert.ok(card.fields.some((f) => LET_GO.test(f.name)));
});

test("a refused Pay of released lines gives them back to the command that let them go", async () => {
  const w = world([line(500)], { move: { ok: false, id: 5, error: "UnbelievaBoat 403: no" } });
  const pay = await w.tap("mpp", null);
  await run(w, pay)();
  const card = await w.tap("mpp");
  assert.equal(w.rows[0].applied_by, `confirmed not sent, released ${NOW.toString(36)}`);
  assert.ok(letGoButton(card.data));
  await tapOn(w, letGoButton(card.data)!);
  assert.ok(w.rows[0].applied_at);
});
