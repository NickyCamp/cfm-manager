"use client";
// The Free Agents big board: the Players table's look and controls (pinned name, sortable headers, filters mirrored into
// the URL, pages) over every available free agent, his ask and the teams he fits (freeAgentBoard.ts).
import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import type { AgentRow } from "@/lib/league/freeAgentBoard";
import { DEV_LABEL } from "@/lib/league/types";
import { money } from "@/lib/league/format";
import { DevIcon } from "./DevIcon";
import { TeamBadge } from "./TeamBadge";
import { POS_GROUPS, POS_ORDER, type TeamLite } from "./PlayersTable";

type Filters = { q: string; grp: string; pos: string; ovrMin: string; fit: string };
const DEFAULTS: Filters = { q: "", grp: "", pos: "", ovrMin: "", fit: "" };
const PAGE_SIZES = [50, 100, 250, 500];
/** Fit teams shown before "+N more". */
const FITS_SHOWN = 4;

type SortKey = "n" | "pos" | "age" | "ovr" | "dev" | "arch" | "years" | "salary" | "bonus" | "hit" | "fits";
const SORTS: SortKey[] = ["n", "pos", "age", "ovr", "dev", "arch", "years", "salary", "bonus", "hit", "fits"];
const TEXT_SORTS = new Set<SortKey>(["n", "pos"]);

function readInitial(init: Record<string, string>) {
  const f: Filters = { ...DEFAULTS };
  for (const k of ["q", "grp", "pos", "ovrMin", "fit"] as const) if (init[k]) f[k] = init[k];
  const sort = SORTS.find((s) => s === init.sort) ?? "ovr";
  return { f, sort, dir: (init.dir === "asc" ? 1 : init.dir === "desc" ? -1 : TEXT_SORTS.has(sort) ? 1 : -1) as 1 | -1, size: Number(init.size) || 100 };
}

/** null: nothing to sort him by, so he goes last whichever way the column points. */
function sortValue(r: AgentRow, k: SortKey): string | number | null {
  switch (k) {
    case "n": { const sp = r.n.indexOf(" "); return `${r.n.slice(sp + 1)} ${r.n.slice(0, sp)}`.toLowerCase(); }
    case "pos": { const i = POS_ORDER.indexOf(r.pos); return i < 0 ? 99 : i; }
    case "arch": return r.arch?.[1] ?? null;
    case "years": return r.ask?.years ?? null;
    case "salary": return r.ask?.salary ?? null;
    case "bonus": return r.ask?.bonus ?? null;
    case "hit": return r.ask?.capHit ?? null;
    case "fits": return r.fits.length;
    default: return r[k];
  }
}

export function FreeAgentsTable({ slug, teams, rows, initial }: { slug: string; teams: TeamLite[]; rows: AgentRow[]; initial: Record<string, string> }) {
  const start = useMemo(() => readInitial(initial), [initial]);
  const [f, setF] = useState<Filters>(start.f);
  const [sort, setSort] = useState<SortKey>(start.sort);
  const [dir, setDir] = useState<1 | -1>(start.dir);
  const [size, setSize] = useState(PAGE_SIZES.includes(start.size) ? start.size : 100);
  const [page, setPage] = useState(0);
  const [open, setOpen] = useState<Set<number>>(new Set());

  const teamById = useMemo(() => new Map(teams.map((t) => [t.id, t])), [teams]);
  const hasArch = rows.some((r) => r.arch);
  const columns = hasArch ? 11 : 10;
  const set = <K extends keyof Filters>(k: K, v: Filters[K]) => { setF((o) => ({ ...o, [k]: v })); setPage(0); };

  // Mirror the view into the URL (replaceState, so Back still leaves the page).
  useEffect(() => {
    const sp = new URLSearchParams();
    (Object.keys(DEFAULTS) as (keyof Filters)[]).forEach((k) => { if (f[k] !== DEFAULTS[k]) sp.set(k, f[k]); });
    if (sort !== "ovr") sp.set("sort", sort);
    if (!(sort === "ovr" && dir === -1)) sp.set("dir", dir === 1 ? "asc" : "desc");
    if (size !== 100) sp.set("size", String(size));
    const s = sp.toString();
    window.history.replaceState(null, "", `/l/${slug}/free-agents${s ? `?${s}` : ""}`);
  }, [f, sort, dir, size, slug]);

  const fitTeam = teamById.has(Number(f.fit)) ? Number(f.fit) : 0;

  const filtered = useMemo(() => {
    const q = f.q.trim().toLowerCase();
    const grpPos = POS_GROUPS.find(([g]) => g === f.grp)?.[1];
    const ovrMin = Number(f.ovrMin) || 0;
    return rows.filter((r) => {
      if (grpPos && !grpPos.includes(r.pos)) return false;
      if (f.pos && r.pos !== f.pos) return false;
      if (r.ovr < ovrMin) return false;
      if (fitTeam && !r.fits.some((x) => Math.abs(x) === fitTeam)) return false;
      return !q || r.n.toLowerCase().includes(q);
    });
  }, [rows, f, fitTeam]);

  const sorted = useMemo(() => {
    // rows arrive best first (OVR, then the bigger ask), and a stable sort keeps that order among equals
    return [...filtered].sort((a, b) => {
      const va = sortValue(a, sort), vb = sortValue(b, sort);
      if (va === null || vb === null) return Number(va === null) - Number(vb === null);
      return (typeof va === "string" ? va.localeCompare(vb as string) : va - (vb as number)) * dir;
    });
  }, [filtered, sort, dir]);

  const pages = Math.max(1, Math.ceil(sorted.length / size));
  const pg = Math.min(page, pages - 1);
  const shown = sorted.slice(pg * size, pg * size + size);

  const clickSort = (k: SortKey) => {
    if (k === sort) setDir((d) => (d === 1 ? -1 : 1));
    else { setSort(k); setDir(TEXT_SORTS.has(k) ? 1 : -1); }
    setPage(0);
  };
  const th = (k: SortKey, label: string, title?: string, cls = "num") => (
    <th className={`${cls} sortable${sort === k ? " sorted" : ""}`} title={title} aria-sort={sort === k ? (dir === 1 ? "ascending" : "descending") : undefined}>
      <button type="button" onClick={() => clickSort(k)}>{label}<span className="sort-arrow" aria-hidden>{sort === k ? (dir === 1 ? "▲" : "▼") : ""}</span></button>
    </th>
  );

  const posChoices = f.grp ? POS_GROUPS.find(([g]) => g === f.grp)?.[1].filter((p) => rows.some((r) => r.pos === p)) ?? [] : [];
  const activeCount = (Object.keys(DEFAULTS) as (keyof Filters)[]).filter((k) => f[k] !== DEFAULTS[k]).length;

  const fitCell = (r: AgentRow) => {
    if (!r.fits.length) return <span className="muted small">No team fits</span>;
    const all = open.has(r.id);
    let list = all ? r.fits : r.fits.slice(0, FITS_SHOWN);
    // the team being filtered on is always in view
    const picked = fitTeam ? r.fits.find((x) => Math.abs(x) === fitTeam) : undefined;
    if (picked !== undefined && !list.includes(picked)) list = [...list.slice(0, -1), picked];
    const more = r.fits.length - list.length;
    return (
      <div className="fa-fits">
        {list.map((x) => {
          const t = teamById.get(Math.abs(x));
          if (!t) return null;
          const role = x > 0 ? "Starter" : "Backup";
          return (
            <Link key={t.id} href={`/l/${slug}/teams/${t.abbr.toLowerCase()}`} className={`fa-fit${x > 0 ? " starter" : ""}${t.id === fitTeam ? " picked" : ""}`} title={`${t.city} ${t.name}: ${role}`}>
              <TeamBadge team={t} />
              <span className="sr-only">{t.city} {t.name}</span>
              <span className="fa-role">{role}</span>
            </Link>
          );
        })}
        {(more > 0 || (all && r.fits.length > FITS_SHOWN)) && (
          <button type="button" className="pl-link" aria-expanded={all} onClick={() => setOpen((o) => { const n = new Set(o); if (!n.delete(r.id)) n.add(r.id); return n; })}>
            {all ? "Show fewer" : `+${more} more`}
          </button>
        )}
      </div>
    );
  };

  return (
    <div className="players-tool">
      <div className="filters">
        <nav className="week-chips" aria-label="Position group">
          {["", ...POS_GROUPS.map(([g]) => g)].map((g) => (
            <a key={g || "all"} href="#" aria-current={f.grp === g ? "page" : undefined} onClick={(e) => { e.preventDefault(); setF((o) => ({ ...o, grp: g, pos: "" })); setPage(0); }}>{g || "All"}</a>
          ))}
        </nav>
        {posChoices.length > 1 && (
          <nav className="week-chips sub" aria-label="Position">
            {["", ...posChoices].map((p) => (
              <a key={p || "all"} href="#" aria-current={f.pos === p ? "page" : undefined} onClick={(e) => { e.preventDefault(); set("pos", p); }}>{p || `All ${f.grp}`}</a>
            ))}
          </nav>
        )}

        <div className="pl-filter-grid">
          <label className="pl-field grow">
            <span>Search</span>
            <input type="search" value={f.q} onChange={(e) => set("q", e.target.value)} placeholder="Player name" />
          </label>
          <label className="pl-field">
            <span>Fits team</span>
            <select value={fitTeam || ""} onChange={(e) => set("fit", e.target.value)}>
              <option value="">Any team</option>
              {teams.map((t) => <option key={t.id} value={t.id}>{t.city} {t.name}</option>)}
            </select>
          </label>
          <label className="pl-field narrow">
            <span>Overall at least</span>
            <input type="number" inputMode="numeric" min={0} max={99} value={f.ovrMin} onChange={(e) => set("ovrMin", e.target.value)} placeholder="Any" />
          </label>
        </div>

        <div className="pl-summary">
          <span><strong>{sorted.length.toLocaleString()}</strong> free agent{sorted.length === 1 ? "" : "s"}</span>
          {activeCount > 0 && <button type="button" className="pl-link" onClick={() => { setF(DEFAULTS); setPage(0); }}>Clear {activeCount} filter{activeCount === 1 ? "" : "s"}</button>}
        </div>
      </div>

      <div className="panel pl-scroll">
        <table className="tbl pl-tbl">
          <thead>
            <tr className="pl-group-row">
              <th colSpan={hasArch ? 6 : 5} className="pl-sticky-cell" />
              <th colSpan={4} className="pl-group">Madden&apos;s ask</th>
              <th className="pl-group" />
            </tr>
            <tr>
              {th("n", "Player", "Sort by last name", "pl-name")}
              {th("pos", "Pos", "Position", "")}
              {th("age", "Age")}
              {th("ovr", "OVR", "Overall")}
              {th("dev", "Dev", "Dev trait", "")}
              {hasArch && th("arch", "Best archetype", "Sort by its rating", "")}
              {th("years", "Yrs", "Years asked for")}
              {th("salary", "Total salary", "Base salary over the whole deal")}
              {th("bonus", "Bonus", "Signing bonus")}
              {th("hit", "Yr 1 cap hit", "Cap hit in the deal's first year; the site's estimate for a deal longer than a year")}
              {th("fits", "Teams he fits", "Sort by how many teams", "")}
            </tr>
          </thead>
          <tbody>
            {shown.map((r) => (
              <tr key={r.id}>
                <td className="pl-name"><Link href={`/l/${slug}/players/${r.id}`}>{r.n}</Link></td>
                <td>{r.pos}</td>
                <td className="num">{r.age}</td>
                <td className="num strong">{r.ovr}</td>
                <td className="nw">{r.dev ? <span className={`dev dev-${r.dev}`}><DevIcon dev={r.dev} size={14} />{DEV_LABEL[r.dev]}</span> : <span className="muted small dev-name"><DevIcon dev={0} size={14} />Normal</span>}</td>
                {hasArch && <td className="nw">{r.arch ? <>{r.arch[0]} <strong>{r.arch[1]}</strong></> : <span className="muted">—</span>}</td>}
                {r.ask ? (
                  <>
                    <td className="num">{r.ask.years}</td>
                    <td className="num">{money(r.ask.salary)}</td>
                    <td className="num">{money(r.ask.bonus)}</td>
                    <td className="num strong">{money(r.ask.capHit)}</td>
                  </>
                ) : (
                  <td colSpan={4} className="muted small">no ask in Madden&apos;s export</td>
                )}
                <td>{fitCell(r)}</td>
              </tr>
            ))}
            {shown.length === 0 && (
              <tr><td colSpan={columns} className="muted" style={{ padding: 24 }}>{rows.length ? "No free agents match these filters." : "No free agents in the latest sync."}</td></tr>
            )}
          </tbody>
        </table>
      </div>

      <div className="pl-pager">
        <label className="pl-field inline">
          <span>Per page</span>
          <select value={size} onChange={(e) => { setSize(Number(e.target.value)); setPage(0); }}>
            {PAGE_SIZES.map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
        </label>
        {pages > 1 && (
          <div className="pl-pages">
            <button type="button" disabled={pg === 0} onClick={() => setPage(pg - 1)}>‹ Prev</button>
            <span>Page {pg + 1} of {pages}</span>
            <button type="button" disabled={pg >= pages - 1} onClick={() => setPage(pg + 1)}>Next ›</button>
          </div>
        )}
      </div>
      <p className="hint">
        Starter: he beats the weakest starter at his position, or the team is short there. Backup: he beats the first backup by 3 or more OVR, or the team has none. Kickers and punters only count as starters.
        Starting spots: WR 3, CB 3, DT 2, every other position 1. The team&apos;s cap space now has to cover the first-year cap hit of his ask (with no ask, need alone counts).
        Teams where he&apos;d start come first, then backup spots, each by biggest upgrade. Practice squads aren&apos;t counted.
        For a deal longer than one year, the Yr 1 cap hit is the site&apos;s estimate.
        {hasArch && " EA doesn't send archetype ratings; Best archetype is estimated from his ratings."}
      </p>
    </div>
  );
}
