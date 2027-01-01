"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";

// Main tabs: the week-to-week league pages.
const TABS = [
  ["", "Home"],
  ["standings", "Standings"],
  ["scores", "Scores"],
  ["teams", "Teams"],
  ["players", "Players"],
  ["free-agents", "Free Agents"],
  ["cap", "Cap"],
  ["transactions", "Transactions"],
  ["leaders", "Leaders"],
  ["markets", "Markets"],
] as const;

// League-wide tools: shown up by the league name instead of in the main tab row (and in the phone menu).
const TOOLS = [
  ["rules", "Rules"],
  ["power", "Power Rankings"],
  ["live", "Live"],
  ["playoffs", "Playoffs"],
  ["draft", "Draft"],
  ["dev", "Dev tracker"],
  ["abilities", "Abilities"],
  ["archetypes", "Archetype calc"],
  ["contracts", "Contract tool"],
  ["trades", "Trade Tool"],
] as const;

// Commissioner tools: only for the league's admins, kept apart from what members use.
const COMMISH = [
  ["admin", "Admin"],
  ["admin/activity", "Activity"],
  ["admin/audit", "Audits"],
  ["admin/amnesty", "Amnesty"],
] as const;

// The store tab: only for leagues with UnbelievaBoat and the store tracker on (layout.tsx decides).
const STORE_TAB = ["store", "Store"] as const;
// Special redemptions: only while this member has something to pick or items to use (layout.tsx decides), so events stay a surprise.
const REDEEM_TAB = ["redeem", "Redeem"] as const;

export type MyTeam = { abbr: string; name: string } | null;

function useActive(slug: string) {
  const path = usePathname();
  const base = `/l/${slug}`;
  const active = (seg: string) => {
    if (!seg) return path === base;
    if (seg === "scores") return path.startsWith(`${base}/scores`) || path.startsWith(`${base}/games`);
    if (seg === "teams") return path.startsWith(`${base}/teams`) || path.startsWith(`${base}/players/`);
    if (seg === "players") return path === `${base}/players`;
    if (seg === "admin") return path === `${base}/admin`;
    return path === `${base}/${seg}` || path.startsWith(`${base}/${seg}/`);
  };
  return { path, base, active };
}

export function LeagueTools({ slug, admin = false }: { slug: string; admin?: boolean }) {
  const { base, active } = useActive(slug);
  return (
    <div className="league-tools-wrap">
      <nav className="league-tools" aria-label="League tools">
        {TOOLS.map(([seg, label]) => (
          <Link key={seg} href={`${base}/${seg}`} aria-current={active(seg) ? "page" : undefined}>{label}</Link>
        ))}
      </nav>
      {admin && (
        <nav className="league-tools commish" aria-label="Commissioner tools">
          <span className="commish-label">Commissioner</span>
          {COMMISH.map(([seg, label]) => (
            <Link key={seg} href={`${base}/${seg}`} aria-current={active(seg) ? "page" : undefined}>{label}</Link>
          ))}
        </nav>
      )}
    </div>
  );
}

export function LeagueNav({ slug, admin = false, myTeam = null, store = false, redeem = false }: { slug: string; admin?: boolean; myTeam?: MyTeam; store?: boolean; redeem?: boolean }) {
  const { path, base, active } = useActive(slug);
  const tabs = [...TABS, ...(store ? [STORE_TAB] : []), ...(redeem ? [REDEEM_TAB] : [])];
  const [open, setOpen] = useState(false);
  useEffect(() => { setOpen(false); }, [path]);
  useEffect(() => {
    if (!open) return;
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [open]);

  // "My team": straight to the team this user runs (their roster, cap, schedule).
  const mineHref = myTeam ? `${base}/teams/${myTeam.abbr.toLowerCase()}` : "";
  const onMine = Boolean(mineHref) && (path === mineHref || path.startsWith(`${mineHref}/`));
  const isOn = (seg: string) => (seg === "teams" && onMine ? false : active(seg));
  const href = (seg: string) => (seg ? `${base}/${seg}` : base);

  const current = (onMine && "My team")
    || tabs.find(([seg]) => isOn(seg))?.[1]
    || [...TOOLS, ...COMMISH].find(([seg]) => active(seg))?.[1]
    || (active("redeem") && "Redeem") // reached without its tab
    || "Home";

  let i = 0; // stagger index across all phone-menu groups
  const item = (key: string, to: string, label: string, on: boolean) => (
    <Link key={key} href={to} aria-current={on ? "page" : undefined} style={{ transitionDelay: open ? `${i++ * 25}ms` : "0ms" }}>{label}</Link>
  );

  return (
    <>
      <nav className="league-nav" aria-label="League">
        {TABS.slice(0, 1).map(([seg, label]) => (
          <Link key={seg} href={href(seg)} aria-current={isOn(seg) ? "page" : undefined}>{label}</Link>
        ))}
        {myTeam && <Link href={mineHref} className="my-team" aria-current={onMine ? "page" : undefined} title={`The ${myTeam.name}, your team`}>My team</Link>}
        {tabs.slice(1).map(([seg, label]) => (
          <Link key={seg} href={href(seg)} aria-current={isOn(seg) ? "page" : undefined}>{label}</Link>
        ))}
      </nav>
      {/* Phones: one button that opens the full menu: league pages, tools, and (for admins) commissioner tools. */}
      <button type="button" className="league-menu-btn" aria-expanded={open} aria-controls="league-menu" onClick={() => setOpen((o) => !o)}>
        <span>{current}</span><span aria-hidden className={`chev ${open ? "up" : ""}`}>▾</span>
      </button>
      <div id="league-menu" className={`league-menu ${open ? "open" : ""}`}>
        {item("home", base, "Home", isOn(""))}
        {myTeam && item("mine", mineHref, `My team · ${myTeam.name}`, onMine)}
        {tabs.slice(1).map(([seg, label]) => item(seg, href(seg), label, isOn(seg)))}
        <div className="league-menu-h">Tools</div>
        {TOOLS.map(([seg, label]) => item(seg, href(seg), label, active(seg)))}
        {admin && <div className="league-menu-h">Commissioner</div>}
        {admin && COMMISH.map(([seg, label]) => item(seg, href(seg), label, active(seg)))}
      </div>
    </>
  );
}
