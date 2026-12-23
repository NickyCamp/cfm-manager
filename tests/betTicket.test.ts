// The site's bet ticket when the member's play-money wallet couldn't be read: the page is sent the starting balance in its
// place, which the ticket must not show as theirs or fill in from. Rendered to text; no browser, no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { MarketTrade } from "../src/components/league/markets/MarketTrade";
import type { SharedState } from "../src/lib/marketStore";

// the components are compiled for Next, which needs no React in scope
(globalThis as { React?: typeof React }).React = React;

const ticket = (holdingsFailed: boolean) => {
  const shared = { member: true, signedIn: true, currency: "usd", unit: 1, cash: 1000, positions: [], fills: [], leaderboard: [], holdingsFailed } as unknown as SharedState;
  const outcomes = [{ id: "1", label: "Made Up", p: 0.5, prev: 0.5, state: "open" as const }];
  return renderToStaticMarkup(createElement(AppRouterContext.Provider, { value: {} as never },
    createElement(MarketTrade, { slug: "test", mkey: "game-5", title: "A game", settled: false, outcomes, hidden: 0, teams: [], index: {}, shared })));
};

test("a play-money wallet that was read shows its cash and fills from it", () => {
  const html = ticket(false);
  assert.match(html, /Cash: \$1,000/);
  assert.match(html, />Max<\/button>/);
});

test("one that couldn't be read shows a dash and has no Max", () => {
  const html = ticket(true);
  assert.match(html, /Cash: —\. Couldn&#x27;t read it just now/);
  assert.doesNotMatch(html, /Cash: \$/);
  assert.doesNotMatch(html, />Max<\/button>/);
});
