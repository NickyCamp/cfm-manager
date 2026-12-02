"use client";
// Admin → Activity forms. Each posts { action: "activity", op, ... } to /api/leagues/<slug>/admin (activityAdmin.ts).
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import type { ActivityAdminData } from "@/lib/discord/activityAdmin";
import type { Sheet } from "@/lib/discord/activity";

function useAction(slug: string) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<Record<string, { ok: boolean; text: string }>>({});
  const run = async (key: string, body: Record<string, unknown>) => {
    setBusy(key); setMsg((m) => ({ ...m, [key]: { ok: true, text: "Working… (recounting and redrawing the charts)" } }));
    try {
      const res = await fetch(`/api/leagues/${encodeURIComponent(slug)}/admin`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "activity", ...body }) });
      const j = await res.json().catch(() => ({}));
      setMsg((m) => ({ ...m, [key]: res.ok ? { ok: true, text: j.text || "Done." } : { ok: false, text: j.error || "That didn't work." } }));
      if (res.ok) router.refresh();
      return res.ok;
    } catch { setMsg((m) => ({ ...m, [key]: { ok: false, text: "Couldn't reach the server." } })); return false; }
    finally { setBusy(null); }
  };
  const note = (key: string) => (msg[key] ? <p className={`mk-msg ${msg[key].ok ? "ok" : "err"}`} role="status">{msg[key].text.replace(/\*\*/g, "")}</p> : null);
  return { run, busy, note };
}

const when = (iso: string) => new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const STATUS: Record<string, string> = { P: "✅ played", M: "❌ missed" };

export function ActivityAdmin({ slug, data }: { slug: string; data: ActivityAdminData }) {
  const { run, busy, note } = useAction(slug);
  const D = data;
  const seasons = D.sheet?.seasons || [];
  const weekOpts = D.weeks.map((w) => <option key={w.w} value={w.w + 1}>{w.label}</option>);

  // change a team's user
  const [cTeam, setCTeam] = useState(""), [cWeek, setCWeek] = useState(""), [cName, setCName] = useState(""), [cBefore, setCBefore] = useState("");
  const [pGames, setPGames] = useState<string[]>(seasons.map(() => "")), [pMiss, setPMiss] = useState<string[]>(seasons.map(() => ""));
  const team = D.teams.find((t) => t.abbr === cTeam);

  // CPU
  const [uTeam, setUTeam] = useState(""), [uFrom, setUFrom] = useState(""), [uTo, setUTo] = useState("");

  // one game
  const lastWeek = D.games.length ? D.games[D.games.length - 1].w : 0;
  const [gWeek, setGWeek] = useState(String(lastWeek));
  const weekGames = useMemo(() => D.games.filter((g) => String(g.w) === gWeek), [D.games, gWeek]);

  // users: names shown on the charts
  const [names, setNames] = useState<Record<string, string>>(() => Object.fromEntries(D.users.map((u) => [u.key, u.name])));

  // past seasons
  const [sheet, setSheet] = useState<Sheet>(() => structuredClone(D.sheet || { seasons: [], gamesPerSeason: 17, rows: [] }));
  const setRow = (i: number, patch: Partial<Sheet["rows"][number]>) => setSheet((s) => ({ ...s, rows: s.rows.map((r, k) => (k === i ? { ...r, ...patch } : r)) }));
  const setCell = (i: number, k: number, field: "games" | "misses", v: string) => setSheet((s) => ({
    ...s, rows: s.rows.map((r, j) => {
      if (j !== i) return r;
      const arr = [...(field === "games" ? r.games || s.seasons.map(() => s.gamesPerSeason) : r.misses)];
      arr[k] = v === "" ? 0 : Math.max(0, Math.floor(Number(v) || 0));
      return { ...r, [field]: arr };
    }),
  }));
  const addSeason = () => setSheet((s) => ({ ...s, seasons: [...s.seasons, `Season ${s.seasons.length + 1}`], rows: s.rows.map((r) => ({ ...r, misses: [...r.misses, 0], games: [...(r.games || s.seasons.map(() => s.gamesPerSeason)), 0] })) }));
  const dropSeason = (k: number) => setSheet((s) => ({ ...s, seasons: s.seasons.filter((_, j) => j !== k), rows: s.rows.map((r) => ({ ...r, misses: r.misses.filter((_, j) => j !== k), games: (r.games || []).filter((_, j) => j !== k) })) }));

  return (
    <div className="admin-panel">
      <section className="panel mk-setup">
        <h3>Users</h3>
        <p className="muted small">Everyone on the activity charts: the name shown (a first name or nickname) and the EA gamertag beside it. Renaming only changes the name shown, not whose games are whose. To link a past-seasons name to a gamertag, set it under Past seasons.</p>
        <div className="tbl-wrap">
          <table className="tbl mk-audit">
            <thead><tr><th>Team</th><th>Name shown</th><th>Gamertag</th><th></th></tr></thead>
            <tbody>
              {D.users.map((u) => (
                <tr key={u.key}>
                  <td>{u.team}</td>
                  <td><input style={{ width: "10em" }} value={names[u.key] ?? ""} maxLength={40} onChange={(e) => setNames((n) => ({ ...n, [u.key]: e.target.value }))} aria-label={`Name for ${u.tag || u.name}`} />{u.renamed && <span className="muted small"> renamed</span>}</td>
                  <td className="small">{u.tag || <span className="muted">not linked</span>}</td>
                  <td>
                    <button className="btn ghost" disabled={busy === `n${u.key}` || (names[u.key] ?? "") === u.name} onClick={() => run(`n${u.key}`, { op: "rename", key: u.key, name: names[u.key] })}>Save</button>
                    {u.renamed && <button className="btn ghost" disabled={busy === `n${u.key}`} onClick={() => run(`n${u.key}`, { op: "rename", key: u.key, name: "" })}>Reset</button>}
                    {note(`n${u.key}`)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="panel mk-setup">
        <h3>Change a team&apos;s user</h3>
        <p className="muted small">A new user takes over a team. Games before his first week stay with the old user (forced games too), whose numbers freeze on the all-seasons chart. For a returning user, add his past seasons and they become his starting point.</p>
        <form className="admin-row" onSubmit={(e) => {
          e.preventDefault();
          run("change", { op: "change", team: cTeam, week: cWeek, name: cName, before: cBefore, past: { games: pGames, misses: pMiss } })
            .then((ok) => { if (ok) { setCName(""); setPGames(seasons.map(() => "")); setPMiss(seasons.map(() => "")); } });
        }}>
          <select value={cTeam} onChange={(e) => { setCTeam(e.target.value); setCBefore(""); }} aria-label="Team" required>
            <option value="">Team…</option>
            {D.teams.map((t) => <option key={t.abbr} value={t.abbr}>{t.abbr} · {t.person}</option>)}
          </select>
          <select value={cWeek} onChange={(e) => setCWeek(e.target.value)} aria-label="New user's first week" required>
            <option value="">First week…</option>{weekOpts}
          </select>
          <input value={cName} onChange={(e) => setCName(e.target.value)} placeholder="New user's name" aria-label="New user's name" maxLength={40} required />
          <select value={cBefore} onChange={(e) => setCBefore(e.target.value)} aria-label="Old user (earlier games count for)">
            <option value="">Old user: automatic</option>
            {(team?.earlier || []).map((u) => <option key={u} value={u}>Old user: {u}</option>)}
          </select>
          {seasons.length > 0 && (
            <details style={{ flexBasis: "100%" }}>
              <summary className="small">Returning user? Past seasons (optional)</summary>
              <div className="admin-row">
                {seasons.map((s, k) => (
                  <span key={s} className="small">{s}:{" "}
                    <input style={{ width: "4.5em" }} inputMode="numeric" placeholder="games" value={pGames[k] ?? ""} onChange={(e) => setPGames((a) => a.map((x, j) => (j === k ? e.target.value : x)))} aria-label={`${s} games`} />{" "}
                    <input style={{ width: "4.5em" }} inputMode="numeric" placeholder="missed" value={pMiss[k] ?? ""} onChange={(e) => setPMiss((a) => a.map((x, j) => (j === k ? e.target.value : x)))} aria-label={`${s} misses`} />
                  </span>
                ))}
                <span className="hint small">Leave a season&apos;s games at 0 if he wasn&apos;t in the league then.</span>
              </div>
            </details>
          )}
          <button className="btn" disabled={busy === "change"}>Save</button>
          {note("change")}
        </form>
        {D.changes.length > 0 && (
          <ul className="small">
            {D.changes.map((c) => (
              <li key={c.at}>{c.label} <span className="muted">· {c.by}, {when(c.at)}</span>{" "}
                <button className="btn ghost" disabled={busy === `x${c.at}`} onClick={() => { if (confirm(`Remove ${c.label}?`)) run(`x${c.at}`, { op: "unchange", at: c.at }); }}>Remove</button>{note(`x${c.at}`)}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="panel mk-setup">
        <h3>CPU teams</h3>
        <p className="muted small">A team with no user for some weeks: its side of those games counts for no one (no miss, no game played). The other team&apos;s user still counts as usual.</p>
        <form className="admin-row" onSubmit={(e) => { e.preventDefault(); run("cpu", { op: "cpu", team: uTeam, from: uFrom, to: uTo }); }}>
          <select value={uTeam} onChange={(e) => setUTeam(e.target.value)} aria-label="Team" required>
            <option value="">Team…</option>
            {D.teams.map((t) => <option key={t.abbr} value={t.abbr}>{t.abbr} · {t.person}</option>)}
          </select>
          <select value={uFrom} onChange={(e) => setUFrom(e.target.value)} aria-label="From week" required>
            <option value="">From…</option>{weekOpts}
          </select>
          <select value={uTo} onChange={(e) => setUTo(e.target.value)} aria-label="To week">
            <option value="">Still a CPU</option>
            {D.weeks.map((w) => <option key={w.w} value={w.w + 1}>to {w.label}</option>)}
          </select>
          <button className="btn" disabled={busy === "cpu"}>Save</button>
          {note("cpu")}
        </form>
        {D.cpu.length > 0 && (
          <ul className="small">
            {D.cpu.map((c) => (
              <li key={c.at}>{c.label} <span className="muted">· {c.by}, {when(c.at)}</span>{" "}
                <button className="btn ghost" disabled={busy === `u${c.at}`} onClick={() => run(`u${c.at}`, { op: "uncpu", at: c.at })}>Remove</button>{note(`u${c.at}`)}
              </li>
            ))}
          </ul>
        )}
        <p className="hint small">When a new user takes over a CPU team, use Change a team&apos;s user: it ends the CPU weeks there.</p>
      </section>

      <section className="panel mk-setup">
        <h3>Fix one game</h3>
        <p className="muted small">Set either side of a game to played, missed or doesn&apos;t count. For a game still to be played or forced, <code>/set</code> in Discord is still the way.</p>
        <div className="admin-row">
          <select value={gWeek} onChange={(e) => setGWeek(e.target.value)} aria-label="Week">
            {[...new Set(D.games.map((g) => g.w))].map((w) => <option key={w} value={w}>{D.weeks.find((x) => x.w === w)?.label ?? `Week ${w + 1}`}</option>)}
          </select>
        </div>
        {weekGames.length === 0 ? <p className="muted small">No counted games here yet.</p> : (
          <div className="tbl-wrap">
            <table className="tbl mk-audit">
              <thead><tr><th>Game</th><th>Away</th><th>Home</th></tr></thead>
              <tbody>
                {weekGames.map((g) => (
                  <tr key={g.id}>
                    <td>{g.sides[0].abbr} @ {g.sides[1].abbr}<div className="muted small">{g.final ? g.score : "not final"}</div></td>
                    {g.sides.map((s) => (
                      <td key={s.abbr}>
                        <div className="small"><strong>{s.who || "—"}</strong> {s.s ? STATUS[s.s] : <span className="muted">not counted</span>}{s.fix && <span className="muted"> (fixed)</span>}</div>
                        <select value={s.fix || "auto"} disabled={busy === `g${g.id}${s.abbr}`} aria-label={`${s.abbr} in ${g.sides[0].abbr} @ ${g.sides[1].abbr}`}
                          onChange={(e) => run(`g${g.id}${s.abbr}`, { op: "fix", game: g.id, team: s.abbr, s: e.target.value })}>
                          <option value="auto">Automatic</option>
                          <option value="P">Played</option>
                          <option value="M">Missed</option>
                          <option value="none">Doesn&apos;t count</option>
                        </select>
                        {note(`g${g.id}${s.abbr}`)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {D.fixes.length > 0 && <><p className="small strong">All fixes</p><ul className="small">{D.fixes.map((f) => <li key={f.at}>{f.label} <span className="muted">· {f.by}, {when(f.at)}</span></li>)}</ul></>}
      </section>

      <section className="panel mk-setup">
        <h3>Past seasons</h3>
        <p className="muted small">
          The league&apos;s own record from before the bot, shown on #activity-tracker-cycle. Each season has games and misses per user; set games to 0 for a season a user wasn&apos;t in.
          Link each row to the user&apos;s EA gamertag so his seasons here and the bot&apos;s seasons add up as one person; a row without one goes by its name (a user you name in Change a team&apos;s user joins it).
          {D.sheetFromCode && " This is the sheet loaded when tracking started; saving here makes this page the one to edit from now on."}
        </p>
        <div className="admin-row">
          <label className="small">Games per season <input style={{ width: "4em" }} inputMode="numeric" value={sheet.gamesPerSeason} onChange={(e) => setSheet((s) => ({ ...s, gamesPerSeason: Math.max(1, Math.floor(Number(e.target.value) || 17)) }))} /></label>
          <button type="button" className="btn ghost" onClick={addSeason}>Add a season</button>
          <button type="button" className="btn ghost" onClick={() => setSheet((s) => ({ ...s, rows: [...s.rows, { name: "", team: "", ea: null, misses: s.seasons.map(() => 0), games: s.seasons.map(() => s.gamesPerSeason) }] }))}>Add a user</button>
        </div>
        <div className="tbl-wrap">
          <table className="tbl mk-audit">
            <thead>
              <tr>
                <th>User</th><th>Gamertag</th><th>Team</th>
                {sheet.seasons.map((s, k) => (
                  <th key={k}>
                    <input style={{ width: "7em" }} value={s} aria-label={`Season ${k + 1} name`} onChange={(e) => setSheet((x) => ({ ...x, seasons: x.seasons.map((y, j) => (j === k ? e.target.value : y)) }))} />
                    <button type="button" className="btn ghost" title="Remove this season" onClick={() => { if (confirm(`Remove ${s} for everyone?`)) dropSeason(k); }}>×</button>
                    <div className="muted small">games · missed</div>
                  </th>
                ))}
                <th>Left</th><th></th>
              </tr>
            </thead>
            <tbody>
              {sheet.rows.map((r, i) => (
                <tr key={i}>
                  <td><input style={{ width: "8em" }} value={r.name} onChange={(e) => setRow(i, { name: e.target.value })} aria-label="User" /></td>
                  <td><input style={{ width: "10em" }} list="act-tags" value={r.ea ?? ""} placeholder="not linked" onChange={(e) => setRow(i, { ea: e.target.value.trim() || null })} aria-label={`${r.name} gamertag`} /></td>
                  <td><select value={r.team} onChange={(e) => setRow(i, { team: e.target.value })} aria-label="Team"><option value="">—</option>{D.teams.map((t) => <option key={t.abbr} value={t.abbr}>{t.abbr}</option>)}</select></td>
                  {sheet.seasons.map((_, k) => (
                    <td key={k} className="num">
                      <input style={{ width: "3.2em" }} inputMode="numeric" value={r.games?.[k] ?? sheet.gamesPerSeason} onChange={(e) => setCell(i, k, "games", e.target.value)} aria-label="Games" />{" "}
                      <input style={{ width: "3.2em" }} inputMode="numeric" value={r.misses[k] ?? 0} onChange={(e) => setCell(i, k, "misses", e.target.value)} aria-label="Missed" />
                    </td>
                  ))}
                  <td><input type="checkbox" checked={Boolean(r.left)} onChange={(e) => setRow(i, { left: e.target.checked })} aria-label="Left the league" /></td>
                  <td><button type="button" className="btn ghost" onClick={() => setSheet((s) => ({ ...s, rows: s.rows.filter((_, j) => j !== i) }))}>Remove</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <datalist id="act-tags">{D.tags.map((t) => <option key={t} value={t} />)}</datalist>
        <div className="admin-row">
          <button className="btn" disabled={busy === "sheet"} onClick={() => run("sheet", { op: "sheet", sheet })}>Save past seasons</button>
          <button type="button" className="btn ghost" onClick={() => setSheet(structuredClone(D.sheet || { seasons: [], gamesPerSeason: 17, rows: [] }))}>Undo edits</button>
          {note("sheet")}
        </div>
      </section>

      {D.log.length > 0 && (
        <section className="panel mk-setup">
          <h3>Change log</h3>
          <ul className="small">{D.log.slice(0, 40).map((l, i) => <li key={i}><span className="muted">{when(l.at)} · {l.by}:</span> {l.text.replace(/\*\*/g, "")}</li>)}</ul>
        </section>
      )}
      <p className="hint small">Up to date as of {D.current}.</p>
    </div>
  );
}
