// /activitychannels Remove's answer never says the channels were deleted when one wasn't.
import { test } from "node:test";
import assert from "node:assert/strict";
import { removeActivityChannels, removeReply } from "../src/lib/discord/activity";

const kept = "#activity-payouts couldn't be deleted: delete it by hand. The category is left in place too: delete it once that channel is gone.";

test("a failed save with a channel left says both, and never that they were deleted", () => {
  const r = removeReply(kept, false);
  assert.match(r, /#activity-payouts couldn't be deleted/);
  assert.match(r, /couldn't be saved\. Run Remove again/);
  assert.doesNotMatch(r, /were deleted/);
});

test("a failed save with everything removed, and the saved cases", () => {
  assert.equal(removeReply(undefined, false), "The activity channels were deleted, but that couldn't be saved. Run Remove again.");
  assert.match(removeReply(undefined, true), /^Activity tracking removed/);
  assert.match(removeReply(kept, true), /delete it by hand/);
});

const channels = { channelId: "1", seasonChannelId: "2", cycleChannelId: "3", categoryId: "9" };
/** removeActivityChannels with Discord answering `status[id]` (else ok), and what it asked to delete. */
async function removal(status: Record<string, number>, payouts: { problem?: string } = {}) {
  const asked: string[] = [];
  const real = console.error;
  console.error = () => {};
  try {
    const problem = await removeActivityChannels(channels, {
      dc: async (_method, path) => {
        const id = path.split("/").pop()!;
        asked.push(id);
        const s = status[id] ?? 200;
        return { ok: s < 300, status: s, data: {} };
      },
      payouts: async () => payouts,
    });
    return { problem, asked };
  } finally { console.error = real; }
}

test("a channel that's already gone (404) is no problem", async () => {
  const r = await removal({ "1": 404, "9": 404 });
  assert.equal(r.problem, undefined);
  assert.deepEqual(r.asked, ["1", "2", "3", "9"]);
});

test("a channel Discord won't delete is named, and the category is kept", async () => {
  for (const s of [403, 429, 500]) {
    const r = await removal({ "2": s });
    assert.match(r.problem!, /couldn't delete <#2>: delete it by hand\..*category is left in place/);
    assert.deepEqual(r.asked, ["1", "2", "3"]);
  }
  const both = await removal({ "1": 500 }, { problem: kept.split(" The category")[0] });
  assert.match(both.problem!, /<#1>.*#activity-payouts.*those channels are gone/);
});

test("a category that won't delete is a problem, and the reply doesn't say the channels were deleted", async () => {
  const r = await removal({ "9": 500 });
  assert.match(r.problem!, /category/);
  assert.doesNotMatch(removeReply(r.problem, true), /the channel and its counts/);
});
