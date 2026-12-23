// The public trade log gives each trade's date and time to the second, as the notes that point admins to it do.
import { test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AuditTable } from "../src/components/league/markets/AuditTable";

(globalThis as { React?: unknown }).React = React;

test("a trade's row shows date and time to the second, Eastern", () => {
  const row = (id: number, at: string) => ({ id, at, userId: "u", user: "Member", market: "game-1", outcome: "a", side: "yes", kind: "buy", qty: 1, amount: 5, before: 0.5, after: 0.6, voided: null });
  const rows = [row(2, "2026-12-23T22:00:41Z"), row(1, "2026-12-23T22:00:12Z")] as unknown as Parameters<typeof AuditTable>[0]["rows"];
  const html = renderToStaticMarkup(React.createElement(AuditTable, { slug: "lg", rows, index: {} }));
  assert.match(html, /Dec 23, 5:00:41 PM ET/);
  assert.match(html, /Dec 23, 5:00:12 PM ET/);
});
