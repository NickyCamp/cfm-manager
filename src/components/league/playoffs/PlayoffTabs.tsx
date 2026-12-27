"use client";

// The Playoffs page's two views: the real picture (drawn on the server) and the calculator. A calculator that breaks
// takes only itself down: it's only ever drawn in the browser, inside its own error boundary.

import { Component, useState, useSyncExternalStore, type ReactNode } from "react";

const never = () => () => {};

class Guard extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(e: unknown) { console.error("playoff calculator", e); }
  render() {
    if (!this.state.failed) return this.props.children;
    return <p className="notice">The calculator ran into a problem. Reload the page to try again; the current picture is under Current.</p>;
  }
}

export function PlayoffTabs({ startOn, label, picture, children }: { startOn: "picture" | "calc"; label: string; picture: ReactNode; children: ReactNode }) {
  const [view, setView] = useState(startOn);
  const [opened, setOpened] = useState(startOn === "calc"); // the calculator isn't built until someone asks for it
  const mounted = useSyncExternalStore(never, () => true, () => false); // false on the server and until hydrated
  return (
    <>
      <div className="seg pc-tabs" role="group" aria-label="View">
        <button type="button" aria-pressed={view === "picture"} onClick={() => setView("picture")}>Current</button>
        <button type="button" aria-pressed={view === "calc"} onClick={() => { setView("calc"); setOpened(true); }}>{label}</button>
      </div>
      {!mounted && startOn === "calc" && <p className="muted small">Loading the calculator…</p>}
      <div hidden={mounted && view !== "picture"}>{picture}</div>
      {mounted && opened && <div hidden={view !== "calc"}><Guard>{children}</Guard></div>}
    </>
  );
}
