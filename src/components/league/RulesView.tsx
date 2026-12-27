"use client";
// The public Rules page (/l/<slug>/rules): the numbers at a glance, the season timeline, then the sections in groups, with
// a contents list and a search. It only draws what it's given (league/rulesView.ts). The server renders all of it; the
// search and the "you are here" mark are what JavaScript adds.
import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type SyntheticEvent } from "react";
import { KNEEL_CAPTION, KNEEL_HEAD, kneelValue, type KneelRow } from "@/lib/league/kneelChart";
import { boxed, searchGroups, searchWords } from "@/lib/league/rulesSearch";
import { TIMELINE } from "@/lib/league/ruleTimeline";
import { type CapTable, type Checks, type Chip, type Lane, type Move, type RulesView as View, type ViewGroup, type ViewSection } from "@/lib/league/rulesView";
import type { RulesBlock } from "@/lib/league/rulesText";

const TIMELINE_ID = "season-timeline";

/** The height of the site's sticky header (it wraps on a narrow phone), for what sticks under it. */
function useHeaderHeight() {
  useEffect(() => {
    const head = document.querySelector<HTMLElement>(".site-head");
    if (!head) return;
    const set = () => document.documentElement.style.setProperty("--head-h", `${head.offsetHeight}px`);
    set();
    window.addEventListener("resize", set);
    return () => { window.removeEventListener("resize", set); document.documentElement.style.removeProperty("--head-h"); };
  }, []);
}

/** The id of the section at the top of the screen. `shown`: changes when the sections on the page do. */
function useCurrentSection(shown: string) {
  const [current, setCurrent] = useState("");
  useEffect(() => {
    let frame = 0;
    const find = () => {
      frame = 0;
      const all = [...document.querySelectorAll<HTMLElement>("[data-rules-section]")];
      let at = all[0];
      for (const el of all) {
        if (el.getBoundingClientRect().top > (parseFloat(getComputedStyle(el).scrollMarginTop) || 0) + 24) break;
        at = el;
      }
      // the last ones can be too short to reach the top
      const bottom = window.scrollY > 0 && window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2;
      setCurrent((bottom && all.length ? all[all.length - 1] : at)?.id ?? "");
    };
    const onScroll = () => { frame ||= requestAnimationFrame(find); };
    find();
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    return () => { window.removeEventListener("scroll", onScroll); window.removeEventListener("resize", onScroll); cancelAnimationFrame(frame); };
  }, [shown]);
  return current;
}

function Contents({ groups, timeline, current }: { groups: ViewGroup[]; timeline: boolean; current: string }) {
  const link = (id: string, text: string) => <a href={`#${id}`} aria-current={current === id ? "location" : undefined}>{text}</a>;
  return (
    <ul className="rules-toc-list">
      {timeline && <li>{link(TIMELINE_ID, "Season timeline")}</li>}
      {groups.map((g) => (
        <li key={g.key}>
          <a className="rules-toc-group" href={`#g-${g.key}`}>{g.label}</a>
          <ul>{g.sections.map((s) => <li key={s.id}>{link(s.id, s.title)}</li>)}</ul>
        </li>
      ))}
    </ul>
  );
}

const AXIS = [
  { from: TIMELINE.offseason, to: TIMELINE.preseason, label: "Offseason" },
  { from: TIMELINE.preseason, to: TIMELINE.week(1), label: "Preseason" },
  ...Array.from({ length: 18 }, (_, i) => ({ from: TIMELINE.week(i + 1), to: TIMELINE.week(i + 2), label: `${i + 1}` })),
  { from: TIMELINE.playoffs, to: TIMELINE.end, label: "Playoffs" },
];
const columns = (x: { from: number; to: number }): CSSProperties => ({ gridColumn: `${x.from} / ${x.to}` });

function Timeline({ lanes }: { lanes: Lane[] }) {
  return (
    <section className="panel rules-timeline" id={TIMELINE_ID} data-rules-section>
      <h3>Season timeline</h3>
      <div className="tl-grid tl-axis" aria-hidden="true">
        {AXIS.map((a) => <span key={a.label} style={columns(a)}>{a.label}</span>)}
      </div>
      {lanes.map((lane) => (
        <div className="tl-lane" key={lane.key}>
          <h4>{lane.label}</h4>
          <ol className="tl-grid">
            {lane.segments.map((s) => (
              <li key={s.from} className={`tl-seg tl-${s.state}${s.mark ? " tl-narrow" : ""}`} style={columns(s)} title={s.mark ? `${s.when}: ${s.what}` : undefined}>
                {s.mark && <b className="tl-mark" aria-hidden="true">{s.mark}</b>}
                <span className="tl-words"><strong>{s.what}</strong> <span>{s.when}</span></span>
              </li>
            ))}
          </ol>
          {/* the words of the narrow boxes, which a screen reader already has from the boxes themselves */}
          {lane.segments.some((s) => s.mark) && (
            <ul className="tl-notes" aria-hidden="true">
              {lane.segments.filter((s) => s.mark).map((s) => <li key={s.from}><b className={`tl-mark tl-${s.state}`}>{s.mark}</b><strong>{s.when}:</strong> {s.what}</li>)}
            </ul>
          )}
        </div>
      ))}
    </section>
  );
}

function Chips({ title, hint, chips, className }: { title: string; hint?: string; chips: Chip[]; className: string }) {
  return (
    <>
      <h5>{title}{hint && <span className="muted"> {hint}</span>}</h5>
      <ul className={`rules-chips ${className}`}>
        {chips.map((c, i) => <li key={i}>{c.name}{c.note && <small>{c.note}</small>}</li>)}
      </ul>
    </>
  );
}

const Head = ({ back }: { back?: boolean }) => (
  <svg width="8" height="10" viewBox="0 0 8 10" fill="currentColor">
    <path d={back ? "M8 0 0 5l8 5z" : "M0 0l8 5-8 5z"} />
  </svg>
);

function Moves({ moves }: { moves: Move[] }) {
  return (
    <>
      <h5>Allowed moves</h5>
      <ul className="rules-moves">
        {moves.map((m, i) => (m.from ? (
          <li key={i}>
            <span className="sr-only">{m.words}</span>
            <span className="rules-move" aria-hidden="true">
              <span className="rules-pos">{m.from}</span>
              <span className="rules-arrow">
                <span className="rules-cond">{m.condition}</span>
                <span className="rules-line">{m.both && <Head back />}<i /><Head /></span>
                <span className="rules-approval">{m.approval ?? (m.from === m.to ? `any ${m.from} position` : "")}</span>
              </span>
              <span className="rules-pos">{m.to}</span>
            </span>
          </li>
        ) : <li key={i} className="rules-move-text">{m.words}</li>))}
      </ul>
    </>
  );
}

function Caps({ caps }: { caps: CapTable }) {
  return (
    <table className="tbl rules-caps">
      <caption>{caps.title}</caption>
      {caps.players.length > 0 && (
        <>
          <thead><tr><th scope="col">Per player in one game</th><th scope="col" className="num">Most</th></tr></thead>
          <tbody>{caps.players.map((r) => <tr key={r.label}><th scope="row">{r.label}</th><td className="num">{r.max.toLocaleString("en-US")}</td></tr>)}</tbody>
        </>
      )}
      {caps.points !== undefined && (
        <tbody>
          <tr className="rules-caps-team"><th scope="rowgroup" colSpan={2}>For the whole team in one game</th></tr>
          <tr><th scope="row">Points a user&apos;s team scores</th><td className="num">{caps.points}</td></tr>
        </tbody>
      )}
    </table>
  );
}

function Kneel({ rows }: { rows: KneelRow[] }) {
  return (
    <table className="tbl rules-caps">
      <caption>{KNEEL_CAPTION}</caption>
      <thead><tr><th scope="col">{KNEEL_HEAD[0]}</th><th scope="col" className="num">{KNEEL_HEAD[1]}</th></tr></thead>
      <tbody>{rows.map((r) => <tr key={r.timeouts}><th scope="row">{r.timeouts}</th><td className="num">{kneelValue(r)}</td></tr>)}</tbody>
    </table>
  );
}

const Text = ({ blocks }: { blocks: RulesBlock[] }) => blocks.length > 0 && (
  <div className="rules-text">
    {blocks.map((b, j) => (b.list
      ? (
        <ul key={j}>
          {b.lines.map((l, k) => (
            <li key={k}>{l}{b.subs?.[k] && <ul>{b.subs[k].map((x, n) => <li key={n}>{x}</li>)}</ul>}</li>
          ))}
        </ul>
      )
      : <p key={j}>{b.lines.join("\n")}</p>))}
  </div>
);

/** The rules from the settings: what the site checks boxed and tagged, what nothing checks after. */
function Checked({ c }: { c: Checks }) {
  return (
    <>
      {boxed(c) && (
        <div className="rules-checks">
          <span className="tag">Checked by the site</span>
          {c.banned && <Chips title="Banned" chips={c.banned} className="banned" />}
          {c.limited && <Chips title="Limited" hint="one of each per team, unless marked" chips={c.limited} className="limited" />}
          {c.moves && <Moves moves={c.moves} />}
          {c.caps && <Caps caps={c.caps} />}
          <Text blocks={c.blocks} />
        </div>
      )}
      {c.unchecked && (
        <div className="rules-text">
          <h5>Not checked by the site</h5>
          <ul>{c.unchecked.map((l, i) => <li key={i}>{l}</li>)}</ul>
        </div>
      )}
    </>
  );
}

function Section({ s }: { s: ViewSection }) {
  const empty = !(s.checks || s.blocks.length || s.kneel || s.store || s.storeNote);
  return (
    <section className="panel rules-card" id={s.id} data-rules-section>
      {s.aliases?.map((id) => <span key={id} id={id} className="rules-alias" />)}
      <h4>{s.title}</h4>
      {s.checks && <Checked c={s.checks} />}
      <Text blocks={s.blocks} />
      {s.kneel && <Kneel rows={s.kneel} />}
      {s.store && (
        <ul className="rules-store" aria-label="Store items">
          {s.store.map((i, k) => (
            <li key={k}>
              <strong>{i.name}</strong>
              <span className="rules-price">{i.price.toLocaleString("en-US")} Tickets</span>
              <span>{i.effect}</span>
              <span className="muted">{i.limit}</span>
            </li>
          ))}
        </ul>
      )}
      {s.storeNote && <p className="muted">{s.storeNote}</p>}
      {empty && <p className="muted">Nothing written here yet.</p>}
    </section>
  );
}

export function RulesView({ view }: { view: View }) {
  const [query, setQuery] = useState("");
  const layout = useRef<HTMLDivElement>(null);
  const side = useRef<HTMLDivElement>(null);
  const jump = useRef<HTMLDetailsElement>(null);
  const searching = searchWords(query).length > 0;
  const groups = searchGroups(view.groups, query);
  const found = groups.reduce((n, g) => n + g.sections.length, 0);
  const timeline = !searching && view.timeline.length > 0;
  useHeaderHeight();
  const current = useCurrentSection(groups.flatMap((g) => g.sections.map((s) => s.id)).join() + timeline);

  // keep the marked line in view in the contents, without moving the page
  useEffect(() => {
    const nav = side.current?.querySelector<HTMLElement>(".rules-toc");
    const link = nav?.querySelector<HTMLElement>("[aria-current]");
    if (!nav || !link) return;
    const top = link.getBoundingClientRect().top - nav.getBoundingClientRect().top;
    if (top < 40 || top > nav.clientHeight - 60) nav.scrollTop += top - nav.clientHeight / 3;
  }, [current]);

  const search = (text: string) => {
    setQuery(text);
    // results start at the top: someone far down the page is brought back to it
    const el = layout.current;
    if (!el) return;
    const head = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--head-h")) || 0;
    const top = el.getBoundingClientRect().top + window.scrollY - head;
    if (window.scrollY > top) window.scrollTo(0, top);
  };
  const closeJump = (e: MouseEvent) => { if ((e.target as Element).closest("a") && jump.current) jump.current.open = false; };
  // the list opens where the reader is, and Escape closes it
  const showPlace = (e: SyntheticEvent<HTMLDetailsElement>) => {
    const nav = e.currentTarget.querySelector("nav");
    const link = nav?.querySelector("[aria-current]");
    if (e.currentTarget.open && nav && link) nav.scrollTop += link.getBoundingClientRect().top - nav.getBoundingClientRect().top - 48;
  };
  const escapeJump = (e: KeyboardEvent<HTMLDetailsElement>) => {
    if (e.key !== "Escape" || !e.currentTarget.open) return;
    e.currentTarget.open = false;
    e.currentTarget.querySelector("summary")?.focus();
  };

  if (!view.groups.length) return <p className="muted">This league has no rules written yet.</p>;
  return (
    <div className="rules-layout" ref={layout}>
      <div className="rules-side" ref={side}>
        <form className="rules-search" role="search" onSubmit={(e) => e.preventDefault()}>
          <label className="sr-only" htmlFor="rules-q">Search the rules</label>
          <input id="rules-q" type="search" placeholder="Search the rules" autoComplete="off" value={query} onChange={(e) => search(e.target.value)} />
          <noscript><style>{".rules-search { display: none; }"}</style></noscript>
        </form>
        <nav className="rules-toc" aria-label="Rules contents">
          <Contents groups={groups} timeline={timeline} current={current} />
        </nav>
        <details className="rules-jump" ref={jump} onToggle={showPlace} onKeyDown={escapeJump}>
          <summary>Jump to</summary>
          <nav aria-label="Rules contents" onClick={closeJump}>
            <Contents groups={groups} timeline={timeline} current={current} />
          </nav>
        </details>
      </div>
      <div className="rules-main">
        <p className="rules-count muted" role="status">
          {searching ? (found ? `${found} ${found === 1 ? "section matches" : "sections match"}` : `No rule mentions “${query.trim()}”.`) : ""}
        </p>
        {!searching && view.tiles.length > 0 && (
          <section className="rules-glance">
            <h3>At a glance</h3>
            {/* six make two rows of three; fewer make one row */}
            <div className="stat-tiles" style={{ "--tiles": view.tiles.length > 5 ? 3 : view.tiles.length } as CSSProperties}>
              {view.tiles.map((t) => (
                <div className="tile" key={t.key}>
                  <div className="tile-label">{t.label}</div>
                  <div className={t.value.length > 8 ? "tile-value long" : "tile-value"}>{t.value}</div>
                  <div className="tile-sub">{t.sub}</div>
                </div>
              ))}
            </div>
          </section>
        )}
        {timeline && <Timeline lanes={view.timeline} />}
        {groups.map((g) => (
          <div className="rules-group" key={g.key}>
            <h3 id={`g-${g.key}`}>{g.label}</h3>
            {g.sections.map((s) => <Section key={s.id} s={s} />)}
          </div>
        ))}
      </div>
    </div>
  );
}
