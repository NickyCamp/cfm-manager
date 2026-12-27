// The seasonal look by date (src/lib/theme.ts): the table, and the script <head> runs before the first paint.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { themeAt, themeScript } from "../src/lib/theme";

const CASES: [string, string | null][] = [
  ["2026-12-25T23:59:59-05:00", null],
  ["2026-12-26T12:00:00-05:00", "newyear"],
  ["2026-12-31T23:59:59-05:00", "newyear"],
  ["2027-01-07T23:59:59-05:00", "newyear"],
  ["2027-01-08T00:00:00-05:00", null],
  // the same edge written in UTC: January 8 has started there five hours before New York
  ["2027-01-08T00:00:00Z", "newyear"],
  ["2027-01-08T04:59:59Z", "newyear"],
  ["2027-01-08T05:00:00Z", null],
  ["2027-12-31T12:00:00-05:00", null],
];

/** Run the <head> script at a moment and return what it put on <html>. */
function scriptAt(iso: string, documentElement?: unknown): string | null {
  let set: string | null = null;
  const at = Date.parse(iso);
  runInNewContext(themeScript(), {
    Date: { now: () => at },
    document: { documentElement: documentElement ?? { setAttribute: (name: string, value: string) => { assert.equal(name, "data-theme"); set = value; } } },
  });
  return set;
}

test("New Year's look through January 7, New York time, and the normal look after", () => {
  for (const [iso, want] of CASES) assert.equal(themeAt(Date.parse(iso))?.name ?? null, want, iso);
});

test("the <head> script agrees with the table", () => {
  for (const [iso, want] of CASES) assert.equal(scriptAt(iso), want, iso);
});

test("the <head> script never throws: a failure leaves the normal look", () => {
  assert.doesNotThrow(() => scriptAt("2026-12-31T00:00:00Z", { setAttribute: () => { throw new Error("no"); } }));
});

test("a later season is one more entry", () => {
  const themes = [
    { name: "newyear", from: "2026-12-26T00:00:00-05:00", until: "2027-01-08T00:00:00-05:00", color: "#000000" },
    { name: "next", from: "2027-01-08T00:00:00-05:00", until: "2027-02-15T00:00:00-05:00", color: "#111111" },
  ];
  assert.equal(themeAt(Date.parse("2027-01-08T00:00:00-05:00"), themes)?.name, "next");
  assert.equal(themeAt(Date.parse("2027-02-15T00:00:00-05:00"), themes), null);
});
