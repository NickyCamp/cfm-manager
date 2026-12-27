"use client";

// The playoff calculator (Nick, 2026-12-26): pick the games left and watch the seeds follow, then pick the bracket from
// those seeds. After the regular season only the bracket is left. Everything is worked out in the browser from what the
// page was sent; the picks live in the URL and nowhere else.

import { useEffect, useMemo, useState } from "react";
import { recText, type Picture } from "@/lib/league/playoffs";
import { decodeScenario, encodeScenario, openGames, regularDone, scenarioImagePath, scenarioPicture, type Pick3, type Picks, type ScData, type ScGame, type ScTeam } from "@/lib/league/scenario";
import { appliedPicks, bracket, type BracketPicks } from "@/lib/league/scenarioBracket";
import { TeamBadge } from "@/components/league/TeamBadge";
import { BracketPicker } from "./BracketPicker";
import { Chances } from "./Chances";
import { MARK_LEGEND, SeedTable } from "./SeedTable";

const STALE = "This scenario link doesn't match the current schedule, so its picks aren't applied.";

export function Calculator({ slug, data, code, version }: { slug: string; data: ScData; code: string; version: string }) {
  const [start] = useState(() => (code ? decodeScenario(data, code) : null));
  const [picks, setPicks] = useState<Picks>(() => (start?.ok ? start.picks : {}));
  const [rounds, setRounds] = useState<BracketPicks>(() => (start?.ok ? start.bracket : {}));
  const [touched, setTouched] = useState(false); // until then the URL (and any note about it) is left as it came

  const pic = useMemo(() => scenarioPicture(data, picks), [data, picks]);
  const teams = useMemo(() => new Map(data.teams.map((t) => [t.id, t])), [data]);
  const tree = useMemo(() => bracket(data, pic, rounds), [data, pic, rounds]);
  const applied = appliedPicks(tree);
  const share = encodeScenario(data, picks, applied);
  const done = regularDone(data); // then the seeds are the real ones and only the bracket is left
  const simulated = !done && openGames(data).every((g) => g.p != null); // the odds need the model's chance for every game left
  const open = openGames(data);
  const weeks = [...new Set(open.map((g) => g.w))];
  const picked = open.filter((g) => picks[g.id]).length;
  const playoffLeft = tree ? tree.slots.filter((s) => !s.real?.f).length : 0;
  const confs = Object.keys(pic.conf);

  useEffect(() => {
    if (touched) window.history.replaceState(null, "", share ? `?s=${share}` : window.location.pathname);
  }, [touched, share]);

  // games the link picked that have been played since (bracket ones too)
  const played = start?.ok ? start.played + Object.keys(start.bracket).filter((k) => tree?.slots[Number(k)]?.real?.f).length : 0;
  const note = touched || !start ? ""
    : !start.ok ? STALE
    : played ? `${played} of the games picked in this link ${played === 1 ? "has" : "have"} been played since, so the real ${played === 1 ? "result counts" : "results count"}.` : "";

  const pickGame = (id: number, v: Pick3) => {
    setTouched(true);
    setPicks((p) => {
      const next = { ...p };
      if (next[id] === v) delete next[id]; else next[id] = v;
      return next;
    });
  };
  const pickRound = (slot: number, team: number) => {
    setTouched(true);
    setRounds((p) => {
      const next = { ...p };
      if (next[slot] === team) delete next[slot]; else next[slot] = team;
      return next;
    });
  };
  const reset = () => { setTouched(true); setPicks({}); setRounds({}); };

  return (
    <div className="pc">
      <div className="pc-bar">
        <p className="pc-count" aria-live="polite">
          {done ? <><strong>{Object.keys(applied).length}</strong> of {playoffLeft} playoff games picked</> : <><strong>{picked}</strong> of {open.length} games picked</>}
        </p>
        <button type="button" className="btn btn-quiet pc-btn" onClick={reset} disabled={!share}>Reset</button>
        <CopyLink code={share} picture={share ? scenarioImagePath(slug, share, version) : ""} />
        {share
          ? <a className="btn btn-quiet pc-btn" href={scenarioImagePath(slug, share, version)} download={`${slug}-playoff-scenario.png`}>Download picture</a>
          : <button type="button" className="btn btn-quiet pc-btn" disabled>Download picture</button>}
      </div>
      {note && <p className="notice" role="status">{note}</p>}
      <p className="muted pc-intro">
        {done ? "Tap the winner of each playoff game still to be played." : "Tap a winner (or Tie) for the games left and the seeds follow."} Tap a pick again to clear it. Your picks are saved only in the link.
      </p>

      {!done && (
        <nav className="pc-jump" aria-label="Jump to">
          <a href="#pc-seeds">Seeds</a>
          {tree && <a href="#pc-bracket">Bracket</a>}
          {simulated && <><a href="#pc-odds">Odds</a><a href="#pc-needs">What my team needs</a></>}
        </nav>
      )}

      {/* the strip sticks only as far as the games and their seeds go */}
      {!done && <div>
      <SeedStrip pic={pic} />
      <div className="pc-cols">
        <section aria-labelledby="pc-games-h">
          <h3 className="po-h" id="pc-games-h">Games left</h3>
          {weeks.map((w, i) => (
            <Week key={w} week={w} first={i === 0} games={open.filter((g) => g.w === w)} picks={picks} teams={teams} pic={pic} onPick={pickGame} />
          ))}
        </section>
        <section aria-labelledby="pc-seeds-h" id="pc-seeds">
          <h3 className="po-h" id="pc-seeds-h">{picked ? "Seeds with your picks" : "Seeds"}</h3>
          <div className="pc-seeds">
            {confs.map((cf) => <SeedTable key={cf} slug={slug} conf={cf} seeds={pic.conf[cf]} />)}
          </div>
          <p className="hint">{MARK_LEGEND} A picked game has no score, so the tiebreakers that use points count only games already played.</p>
        </section>
      </div>
      </div>}

      {tree && (
        <section aria-labelledby="pc-bracket-h" id="pc-bracket">
          <h3 className="po-h" id="pc-bracket-h">{done ? "Bracket" : picked ? "Bracket from your seeds" : "Bracket from today's seeds"}</h3>
          <BracketPicker bracket={tree} teams={teams} onPick={pickRound} />
        </section>
      )}

      {simulated && <Chances data={data} picks={picks} pic={pic} />}
    </div>
  );
}

function Week({ week, first, games, picks, teams, pic, onPick }: {
  week: number; first: boolean; games: ScGame[]; picks: Picks; teams: Map<number, ScTeam>; pic: Picture; onPick: (id: number, v: Pick3) => void;
}) {
  const picked = games.filter((g) => picks[g.id]).length;
  const side = (g: ScGame, id: number, v: Pick3) => {
    const t = teams.get(id), c = pic.T.get(id);
    return (
      <button type="button" className="pc-side" aria-pressed={picks[g.id] === v} aria-label={`${t?.city} ${t?.name} win`} onClick={() => onPick(g.id, v)}>
        <TeamBadge team={t} size={26} />
        <span className="pc-abbr">{t?.abbr}</span>
        {c && <span className="pc-rec">{recText(c.w, c.l, c.t)}</span>}
      </button>
    );
  };
  return (
    <details className="pc-week" open={first || undefined}>
      <summary><span>Week {week + 1}</span><span className="muted small">{picked} of {games.length} picked</span></summary>
      <ul>
        {games.map((g) => (
          <li className="pc-game" key={g.id}>
            {side(g, g.a, "a")}
            <button type="button" className="pc-tie" aria-pressed={picks[g.id] === "t"} aria-label={`${teams.get(g.a)?.name} at ${teams.get(g.h)?.name} ends in a tie`} onClick={() => onPick(g.id, "t")}>Tie</button>
            {side(g, g.h, "h")}
          </li>
        ))}
      </ul>
    </details>
  );
}

/** Both conferences' seven seeds, kept in view while picking. */
function SeedStrip({ pic }: { pic: Picture }) {
  // it sticks under the site header, whose height depends on the screen and on being signed in
  const [top, setTop] = useState<number>();
  useEffect(() => {
    const head = document.querySelector(".site-head");
    if (!head) return;
    const watch = new ResizeObserver(() => setTop(head.getBoundingClientRect().height));
    watch.observe(head);
    return () => watch.disconnect();
  }, []);
  return (
    <a className="pc-strip" style={{ top }} href="#pc-seeds" aria-label="Seeds with your picks; go to the full tables">
      {Object.entries(pic.conf).map(([cf, seeds]) => (
        <span className="pc-strip-conf" key={cf}>
          <b>{cf}</b>
          {seeds.slice(0, 7).map((s) => (
            <span className="pc-strip-seed" key={s.c.id} title={`#${s.seed} ${s.c.name}`}>
              <i>{s.seed}</i>
              <TeamBadge team={s.c.team} size={28} />
            </span>
          ))}
        </span>
      ))}
    </a>
  );
}

function CopyLink({ code, picture }: { code: string; picture: string }) {
  const [state, setState] = useState<{ for: string; url?: string } | null>(null);
  const copy = async () => {
    // Discord gives up on a slow preview: have the picture drawn (and cached) before the link is pasted
    if (picture) fetch(picture, { credentials: "omit" }).catch(() => {});
    const url = `${window.location.origin}${window.location.pathname}${code ? `?s=${code}` : ""}`;
    try {
      await navigator.clipboard.writeText(url);
      setState({ for: code });
    } catch {
      setState({ for: code, url }); // no clipboard (an in-app browser): show the link to copy by hand
    }
  };
  const done = state?.for === code;
  return (
    <>
      <button type="button" className="btn btn-primary pc-btn" onClick={copy} disabled={!code}>{done && !state?.url ? "Link copied" : "Copy link"}</button>
      {done && state?.url && <input className="pc-url" readOnly value={state.url} aria-label="Scenario link" onFocus={(e) => e.currentTarget.select()} />}
    </>
  );
}
