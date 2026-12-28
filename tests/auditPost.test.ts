// The /audit games post when it runs out of room: violations before watch items, and every note kept.
import { test } from "node:test";
import assert from "node:assert/strict";
import { auditMessage, runAudit } from "../src/lib/discord/audit";
import { newMessages } from "../src/lib/discord/autoAudit";
import type { Finding } from "../src/lib/league/audit";
import { presetRules } from "../src/lib/league/rules";
import type { Game, LeagueData, StatLine } from "../src/lib/league/types";
import { auditLeague, makePlayer, makeTeam } from "./fixtures/auditLeague";

const o = { url: (p = "") => `https://x.test/l/demo${p}`, footer: { text: "Demo" } };
const finding = (team: number, severity: Finding["severity"], n: number): Finding =>
  ({ team, severity, rule: severity === "violation" ? "Blowout margin" : "Season catch share", text: `number ${n} ${"x".repeat(100)}` });
/** Team AAA: one violation and 60 watch items. Team BBB, listed after it: one violation. */
const many = [finding(1, "violation", 0), ...Array.from({ length: 60 }, (_, i) => finding(1, "watch", i + 1)), finding(2, "violation", 99)];
const lines = (s: string, icon: string) => s.split("\n").filter((l) => l.startsWith(icon)).length;

test("watch items never push a violation into the ones left out", () => {
  const d = auditLeague();
  const text = auditMessage("games", { kind: "games", findings: many, notes: [], checked: "" }, d, o).embeds![0].description!;
  assert.ok(text.length <= 4096);
  assert.equal(lines(text, "🚫"), 2);
  const watch = lines(text, "⚠️");
  assert.ok(watch > 10 && watch < 60);
  assert.match(text, new RegExp(`…and ${60 - watch} more`));
  assert.match(text, /\*\*BBB Team 2\*\*.*\n🚫 Blowout margin: number 99/);
  assert.match(text, /number 1 /, "the watch items kept are the first listed");
});

test("the automatic posts still split a long list so every finding goes out once", () => {
  const messages = newMessages("games", many, auditLeague(), o);
  assert.ok(messages.length > 1);
  assert.deepEqual(messages.flatMap((m) => m.findings).sort((a, b) => a - b), many.map((_, i) => i));
  for (const m of messages) {
    const text = m.message.embeds![0].description!;
    assert.equal(lines(text, "🚫") + lines(text, "⚠️"), m.findings.length);
  }
});

test("every note of the games audit fits under a full list of findings", () => {
  const rules = presetRules("strict");
  rules.padding.playerCaps = { on: true, scope: "vsCpuPlayed", caps: { recYds: 1 }, teamPoints: null };
  rules.padding.lateLead.on = true;
  const game = (id: number, simmed: boolean | null): Game => ({ id, stage: 1, week: 0, home: 1, away: 3, hs: 21, as: 14, final: true, simmed, gotw: false });
  // many games of each kind, so the counts are as long as they get
  const games = Array.from({ length: 400 }, (_, i) => game(i + 1, i < 150 ? null : i < 300 ? true : false));
  games.push({ ...game(500, false), week: 1, final: false });
  const lines_: StatLine[] = games.filter((g) => g.final).map((g) => ({ g: g.id, p: 1, t: 1, rc: 12, rcy: 100 }));
  const d: LeagueData = {
    ...auditLeague(), teams: [makeTeam(1, "AAA", "user-one"), makeTeam(3, "CCC", "")], players: [makePlayer(1, 1, "WR")], games, lines: lines_,
    lineTeamFix: { fixed: 1234, unresolved: 123 },
  };
  const cpuGames = { "2028": { "301": { team: 1, user: "1" } } };
  /** The post for these settings shows every note whole; returns their length together. */
  const shown = (settings: Record<string, unknown>, count: number) => {
    const r = runAudit("games", d, null, settings);
    assert.equal(r.notes.length, count, r.notes.join("\n"));
    const text = auditMessage("games", r, d, o).embeds![0].description!;
    for (const n of r.notes) assert.ok(text.includes(`_${n}_`), n);
    assert.ok(text.length <= 4096);
    assert.match(text, /…and \d+ more/);
    return r.notes.map((n) => `_${n}_`).join("\n").length;
  };
  // every check's note at once: games, unknown sims, stat limits vs the CPU, /cpugame, moved lines, season, late lead
  shown({ rules, cpuGames }, 7);
  // saved rules that can't be read add a warning quoting what's wrong, and the older settings are used: past the old 900
  const length = shown({ rules: { games: { playCall: { on: "only during the regular season and never in the playoffs", share: 80 } } }, audit: { games: {} }, cpuGames }, 6);
  assert.ok(length > 900, `${length} characters`);
});
