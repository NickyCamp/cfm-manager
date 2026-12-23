// A one-row leagues table for the lock tests (leagueLock.test.ts, leagueLockLegacy.test.ts).
type Op = { kind: "select" | "update"; cols: string; filtered: boolean };

/** `rev` false: the settings_rev column doesn't exist. `fail`: answer an error instead. */
export function fakeLeagues(id: string, settings: Record<string, unknown> = {}, rev = true) {
  const row = { id, slug: id, name: "L", is_public: true, settings, settings_rev: 1 };
  const hooks: { fail?: (op: Op) => boolean } = {};
  const state = { row, hooks, writes: 0 };
  const from = () => {
    const tests: [string, unknown][] = [];
    const op: Op = { kind: "select", cols: "", filtered: false };
    let patch: Record<string, unknown> = {}, one = false;
    const run = () => {
      if (hooks.fail?.(op)) return { data: null, error: { message: "timeout" } };
      if (!rev && op.cols.includes("settings_rev")) return { data: null, error: { code: "42703", message: "column leagues.settings_rev does not exist" } };
      // "settings->>key" is the legacy claim's condition
      const get = (c: string) => (c.startsWith("settings->>") ? (row.settings as Record<string, unknown>)[c.slice(11)] ?? null : (row as Record<string, unknown>)[c]);
      const hit = tests.every(([c, v]) => get(c) === v);
      if (op.kind === "update" && hit) { Object.assign(row, patch); row.settings_rev++; state.writes++; }
      const data = hit ? [structuredClone(row)] : [];
      return { data: one ? data[0] ?? null : data, error: null };
    };
    const where = (c: string, v: unknown) => { tests.push([c, v]); op.filtered = true; return q; };
    const q = {
      select: (c: string) => { op.cols = `${c},`; return q; },
      update: (p: Record<string, unknown>) => { op.kind = "update"; patch = p; return q; },
      eq: where,
      is: where,
      filter: (c: string, _o: string, v: unknown) => where(c, v),
      limit: () => q,
      maybeSingle: () => { one = true; return q; },
      then: (ok: (v: unknown) => unknown, no?: (e: unknown) => unknown) => Promise.resolve().then(run).then(ok, no),
    };
    return q;
  };
  return Object.assign(state, { client: () => ({ from }) as never });
}

/** Runs `fn` with console.error collected instead of printed. */
export async function logged<T>(fn: () => Promise<T>): Promise<{ result: T; log: string }> {
  const { error } = console;
  const lines: string[] = [];
  console.error = (...a: unknown[]) => { lines.push(a.join(" ")); };
  try { return { result: await fn(), log: lines.join("\n") }; }
  finally { console.error = error; }
}
