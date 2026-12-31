import assert from "node:assert/strict";
import type { TestContext } from "node:test";

/** The pause the bot puts between its own Discord posts. It passes at once, and uses none of the time given. */
const PACE_MS = 250;

/** Runs `work` with the clock stopped, so how slow the machine is can't use up the time it was given. Once it's waiting on what
 *  never answers (`stuck`), the clock moves on by `ms` and it has to finish with that. Real time only limits how long a failing
 *  test waits. */
export async function onStoppedClock<T>(t: TestContext, ms: number, stuck: () => boolean, work: () => Promise<T>): Promise<T> {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const mocked = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: () => void, delay?: number) => (delay === PACE_MS ? setImmediate(fn) : mocked(fn, delay))) as typeof setTimeout;
  try {
    let done = false;
    const running = work().finally(() => { done = true; });
    running.catch(() => {});
    const until = async (there: () => boolean, why: string) => {
      const giveUp = performance.now() + 30_000;
      while (!there() && performance.now() < giveUp) await new Promise(setImmediate);
      assert.ok(there(), why);
    };
    await until(() => stuck() || done, "it never got to what doesn't answer");
    // a failure of `work`'s own is thrown as it is
    if (done) await running;
    assert.ok(stuck() && !done, "it finished without waiting on what doesn't answer");
    t.mock.timers.tick(ms);
    await until(() => done, `it waited longer than ${ms} ms`);
    return await running;
  } finally {
    globalThis.setTimeout = mocked;
    t.mock.timers.reset();
  }
}
