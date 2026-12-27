"use client";

// The Playoffs page's two views: the real picture (drawn on the server) and the calculator. A calculator that breaks
// takes only itself down.

import { Component, useState, type ReactNode } from "react";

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
  return (
    <>
      <div className="seg pc-tabs" role="group" aria-label="View">
        <button type="button" aria-pressed={view === "picture"} onClick={() => setView("picture")}>Current</button>
        <button type="button" aria-pressed={view === "calc"} onClick={() => { setView("calc"); setOpened(true); }}>{label}</button>
      </div>
      <div hidden={view !== "picture"}>{picture}</div>
      {opened && <div hidden={view !== "calc"}><Guard>{children}</Guard></div>}
    </>
  );
}
