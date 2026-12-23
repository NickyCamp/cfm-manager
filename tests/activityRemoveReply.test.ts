// /activitychannels Remove's answer never says the channels were deleted when one wasn't.
import { test } from "node:test";
import assert from "node:assert/strict";
import { removeReply } from "../src/lib/discord/activity";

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
