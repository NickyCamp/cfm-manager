import { test } from "node:test";
import assert from "node:assert/strict";
import { eaReason } from "../src/lib/ea/loginRetry";

test("keeps only EA's error name and code", () => {
  const reply = '{"error":{"component":1,"errorcode":1073807360,"errorname":"ERR_SYSTEM"}}';
  assert.equal(eaReason(reply), "ERR_SYSTEM 1073807360");
});

test("never copies the rest of a reply", () => {
  assert.equal(eaReason('{"sessionKey":"secret"}'), "an unrecognized reply");
  assert.equal(eaReason("<html>503</html>"), "a web page instead of a login reply");
  assert.equal(eaReason(undefined), "");
});
