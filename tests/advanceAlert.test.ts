// The advance alert in the league's update channel tags the LeagueMember role (Nick, 2026-12-22), or @everyone without one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { leagueChanges, leagueMemberRoleOf } from "../src/lib/discord/changes";
import type { LeagueData } from "../src/lib/league/types";

const at = (week: number) => ({ season: { year: 2027, stage: 1, week, title: `Week ${week + 1}`, secsSinceAdvance: null } }) as unknown as LeagueData;

test("the advance alert tags the LeagueMember role and only it", () => {
  const [m] = leagueChanges(at(3), at(4), "Test League", "https://x", "test", "555");
  assert.match(m.content!, /^<@&555> \*\*Test League\*\* has advanced to \*\*2027 Week 5\*\*!/);
  assert.doesNotMatch(m.content!, /@everyone/);
  assert.deepEqual(m.allowed_mentions, { parse: [], roles: ["555"] });
});

test("without the role it still uses @everyone", () => {
  const [m] = leagueChanges(at(3), at(4), "Test League", "https://x", "test");
  assert.match(m.content!, /^@everyone /);
  assert.deepEqual(m.allowed_mentions, { parse: ["everyone"] });
});

test("no advance, no alert", () => {
  assert.deepEqual(leagueChanges(at(3), at(3), "Test League", "https://x", "test", "555"), []);
});

test("the role is found by name, never @everyone's own id", () => {
  const roles = [{ id: "g", name: "LeagueMember" }, { id: "1", name: "Admin" }, { id: "2", name: "League Member " }];
  assert.equal(leagueMemberRoleOf(roles, "g"), "2");
  assert.equal(leagueMemberRoleOf([{ id: "3", name: "leaguemember" }], "g"), "3");
  assert.equal(leagueMemberRoleOf([{ id: "1", name: "Members" }], "g"), null);
});
