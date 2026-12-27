"use client";
// Admin -> Rules: builds the league's rules (leagues.settings.rules, rules.ts), from scratch or from a template. Every setting
// and written section is here; Save posts the whole document to the admin API with the version it was opened on. Anything
// that goes wrong stays inside this tab. The admin panel keeps it mounted while another tab is open, so unsaved changes stay.
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Component, Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { parseAbilityRules, parsePositionRules, unknownAbilityNames } from "@/lib/league/audit";
import { money } from "@/lib/league/format";
import { KNEEL_TIMES, KNEEL_TITLE, timeoutWords } from "@/lib/league/kneelChart";
import { groupForTitle, isSectionGroup, SECTION_GROUP_LABEL, SECTION_GROUPS } from "@/lib/league/ruleGroups";
import { ABILITY_TIERS, CAP_STATS, checkRules, isPreset, MAX_SECTIONS, presetRules, RULE_PRESETS, TEXT_MAX, TITLE_MAX, type CapStat, type LeagueRules, type PresetKey } from "@/lib/league/rules";
import { basePreset, formErrors, fromForm, groupState, indentLines, PRESET_HINT, PRESET_LABEL, resetGroup, RULE_GROUPS, templateOf, toForm, type GroupKey, type RulesForm } from "@/lib/league/rulesForm";

export type RulesEditorData = {
  rules: LeagueRules;
  /** rulesVersion of the saved settings: the save is refused if they changed since. */
  version: string;
  /** Why what's shown isn't exactly what's saved. */
  note?: string;
  unreadable: boolean;
  /** Something is saved (else these are the site's defaults). */
  stored: boolean;
  /** Every ability name the lists can match. */
  titles: string[];
};

type Saved = { base: RulesForm; version: string; unreadable: boolean; stored: boolean; note?: string };
const savedFrom = (d: RulesEditorData): Saved => ({ base: toForm(d.rules), version: d.version, unreadable: d.unreadable, stored: d.stored, note: d.note });
type Change = (f: (draft: RulesForm) => void) => void;

function Check({ label, checked, onChange, disabled }: { label: ReactNode; checked: boolean; onChange: (on: boolean) => void; disabled?: boolean }) {
  return (
    <label className="rules-check">
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span>{label}</span>
    </label>
  );
}

function Num({ value, onChange, label }: { value: string; onChange: (v: string) => void; label: string }) {
  return <input inputMode="decimal" value={value} aria-label={label} onChange={(e) => onChange(e.target.value)} />;
}

/** A written section's text, with a way to put a line under the one above (a sub-point): the two buttons, or Tab and
 *  Shift+Tab on a bullet line. On any other line Tab moves on as usual, so the box can always be left. */
function SectionText({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const box = useRef<HTMLTextAreaElement>(null);
  const indent = (by: 1 | -1, bulletsOnly: boolean) => {
    const el = box.current;
    if (!el) return false;
    const next = indentLines(el.value, el.selectionStart, el.selectionEnd, by, bulletsOnly);
    if (!next || next.text.length > TEXT_MAX) return false;
    onChange(next.text);
    // once the new text is in the box
    requestAnimationFrame(() => { el.focus(); el.setSelectionRange(next.start, next.end); });
    return true;
  };
  return (
    <>
      <label className="rules-wide">
        <span>Text</span>
        <textarea
          ref={box} className="prose" rows={8} maxLength={TEXT_MAX} value={value} onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Tab" && !e.ctrlKey && !e.altKey && !e.metaKey && indent(e.shiftKey ? -1 : 1, true)) e.preventDefault(); }}
        />
      </label>
      <div className="admin-row">
        <button type="button" className="btn btn-quiet" onClick={() => indent(1, false)}>Indent line</button>
        <button type="button" className="btn btn-quiet" onClick={() => indent(-1, false)}>Outdent line</button>
        <span className="muted small">An indented bullet shows under the bullet above it (the line above must start with a dash). Tab and Shift+Tab do the same on a bullet.</span>
      </div>
    </>
  );
}

/** A rule with its switch and, under it, its numbers. */
function Rule({ label, on, onToggle, children, disabled }: { label: ReactNode; on: boolean; onToggle: (on: boolean) => void; children?: ReactNode; disabled?: boolean }) {
  return (
    <div className="rules-rule">
      <Check label={label} checked={on} onChange={onToggle} disabled={disabled} />
      {children && <div className="rules-sub">{children}</div>}
    </div>
  );
}

function Editor({ slug, initial, onDirty }: { slug: string; initial: RulesEditorData; onDirty: (dirty: boolean) => void }) {
  const router = useRouter();
  const [saved, setSaved] = useState(() => savedFrom(initial));
  const [form, setForm] = useState(saved.base);
  const [seen, setSeen] = useState(initial.version);
  const [pick, setPick] = useState<PresetKey>(basePreset(initial.rules.preset));
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string; reload?: boolean } | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [openSection, setOpenSection] = useState<number | null>(null);
  const dirty = JSON.stringify(form) !== JSON.stringify(saved.base);
  // the page was refreshed with rules saved elsewhere: take them, unless there are changes here (their save will then be refused)
  if (initial.version !== seen && !dirty) {
    const next = savedFrom(initial);
    setSeen(initial.version); setSaved(next); setForm(next.base);
  }
  const set: Change = (f) => { setMsg(null); setForm((cur) => { const d = structuredClone(cur); f(d); return d; }); };

  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);
  // closing or reloading the tab, and following a link inside the site
  useEffect(() => {
    if (!dirty) return;
    const unload = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    const click = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = (e.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!a || (a.target && a.target !== "_self") || a.origin !== window.location.origin || (a.pathname === window.location.pathname && a.hash)) return;
      if (!window.confirm("Leave without saving your rule changes?")) { e.preventDefault(); e.stopPropagation(); }
    };
    window.addEventListener("beforeunload", unload);
    document.addEventListener("click", click, true);
    return () => { window.removeEventListener("beforeunload", unload); document.removeEventListener("click", click, true); };
  }, [dirty]);

  const load = (key: PresetKey) => {
    if (!window.confirm(`Replace every setting and written section here with the ${PRESET_LABEL[key]} template? Nothing is saved until you press Save.`)) return;
    // the automatic posts switch isn't a rule, so a template doesn't change it
    setForm({ ...toForm(presetRules(key)), autoAudit: form.autoAudit }); setErrors([]); setOpenSection(null);
    setMsg({ ok: true, text: `${PRESET_LABEL[key]} loaded. Press Save to use it.` });
  };
  const reset = (group: GroupKey, label: string) => {
    const next = resetGroup(form, group);
    const shown = (f: RulesForm) => JSON.stringify([f[group], group === "sections" ? f.kneelChart : null]);
    if (shown(next) === shown(form)) return;
    if (!window.confirm(`Put ${label.toLowerCase()} back to the ${PRESET_LABEL[basePreset(form.preset)]} template's?`)) return;
    setForm(next); setMsg(null); setOpenSection(null);
  };

  const save = async () => {
    const payload = fromForm(form);
    const checked = checkRules(payload);
    if (!checked.ok) { setErrors(formErrors(checked.errors)); setMsg({ ok: false, text: "Nothing was saved. Fix what's listed below." }); return; }
    setErrors([]);
    // saved rules that can't be read are only overwritten on a yes
    if (saved.unreadable && !window.confirm("Replace the unreadable rules? What's saved now is lost.")) return;
    setBusy(true); setMsg({ ok: true, text: "Saving…" });
    try {
      const res = await fetch(`/api/leagues/${encodeURIComponent(slug)}/admin`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "rules", rules: payload, version: saved.version, ...(saved.unreadable ? { replaceUnreadable: true } : {}) }),
      });
      const j = (await res.json().catch(() => ({}))) as { text?: string; error?: string; rules?: LeagueRules; version?: string };
      if (res.ok && j.rules && j.version) {
        const base = toForm(j.rules);
        setSaved({ base, version: j.version, unreadable: false, stored: true }); setForm(base);
        setMsg({ ok: true, text: j.text || "Rules saved." });
        router.refresh();
      } else setMsg({ ok: false, text: j.error || "That didn't work.", reload: res.status === 409 });
    } catch { setMsg({ ok: false, text: "Couldn't reach the server." }); }
    finally { setBusy(false); }
  };

  const match = templateOf(form);
  const status = match ? `These settings are the ${PRESET_LABEL[match]} template.`
    : !saved.stored && !dirty ? "Nothing is saved yet: the audits use the site's default checks."
      : `Custom${isPreset(form.preset) ? `, started from ${PRESET_LABEL[form.preset]}` : ""}.`;
  const resetLabel = `Reset to ${PRESET_LABEL[basePreset(form.preset)]} template`;
  const lists = { banned: form.abilities.banned.text, limited: form.abilities.limited.text };
  const abilityErrors = parseAbilityRules(lists).errors;
  const unknown = unknownAbilityNames(lists, initial.titles);
  const moveErrors = parsePositionRules(form.positions.changes).errors;

  const { abilities: ab, positions: pos, games: g, padding: pad, cuts, trades, signings, skillPoints: sp, sections } = form;
  const move = (i: number, by: number) => {
    set((d) => { const [x] = d.sections.splice(i, 1); d.sections.splice(i + by, 0, x); });
    setOpenSection((cur) => (cur === i ? i + by : cur === i + by ? i : cur));
  };

  // the kneel chart sits under the section about the mercy rule, which is where the Rules page and /rules show it
  const mercy = sections.findIndex((s) => /mercy/i.test(s.title));
  const kneelChart = (
    <Rule label="Kneel-out chart, shown with the mercy rule on the Rules page and in /rules" on={form.kneelChart.on} onToggle={(on) => set((d) => { d.kneelChart.on = on; })}>
      <p className="muted small">
        By the defense&apos;s timeouts: the most time left at which the offense can kneel the game out from a fresh 1st down.
        Type minutes and seconds (1:20), or <code>can&apos;t</code>.
        {mercy < 0 && ` No section has “Mercy” in its title, so the chart shows as a section of its own, “${KNEEL_TITLE}”.`}
      </p>
      <div className="rules-grid rules-kneel-times">
        {KNEEL_TIMES.map((_, n) => (
          <label key={n}>
            {timeoutWords(n)}
            <input value={form.kneelChart.times[n]} maxLength={8} autoComplete="off" aria-label={`Kneel time with ${timeoutWords(n)}`} onChange={(e) => set((d) => { d.kneelChart.times[n] = e.target.value; })} />
          </label>
        ))}
      </div>
    </Rule>
  );

  const body: Record<GroupKey, ReactNode> = {
    abilities: (
      <>
        <datalist id="ability-titles">{initial.titles.map((t) => <option key={t} value={t} />)}</datalist>
        <Rule label="Banned abilities" on={ab.banned.on} onToggle={(on) => set((d) => { d.abilities.banned.on = on; })}>
          <label className="rules-wide">
            <span className="muted small">One per line. <code>Bazooka unless THP 96</code> allows it at 96 or more; <code>Backyard*</code> matches anything starting with Backyard.</span>
            <textarea rows={8} maxLength={TEXT_MAX} spellCheck={false} aria-label="Banned abilities" value={ab.banned.text} onChange={(e) => set((d) => { d.abilities.banned.text = e.target.value; })} />
          </label>
        </Rule>
        <Rule label="Limited abilities (1 per roster unless the line says more)" on={ab.limited.on} onToggle={(on) => set((d) => { d.abilities.limited.on = on; })}>
          <label className="rules-wide">
            <span className="muted small"><code>Acrobat (per side)</code> is 1 on offense and 1 on defense; <code>Lurker / Lurk Artist</code> is 1 between them; <code>Juke Box max 2</code>; lines starting with # are notes.</span>
            <textarea rows={8} maxLength={TEXT_MAX} spellCheck={false} aria-label="Limited abilities" value={ab.limited.text} onChange={(e) => set((d) => { d.abilities.limited.text = e.target.value; })} />
          </label>
        </Rule>
        <p className="muted small">Bronze, Silver and Gold all count, and so do practice-squad players. Ability names: <input list="ability-titles" placeholder="look up a name…" aria-label="Look up an ability name" /></p>
        {abilityErrors.length > 0 && <p className="mk-msg err">Couldn&apos;t read: {abilityErrors.join(" · ")}</p>}
        {unknown.length > 0 && <p className="mk-msg err">Not a Madden ability we know of, and nobody in the league has it, so it can&apos;t match anything yet (check the spelling): {unknown.join(", ")}</p>}
        <Rule label="Team ability caps" on={ab.teamCaps.on} onToggle={(on) => set((d) => { d.abilities.teamCaps.on = on; })}>
          <p className="muted small">Leave a box empty for no limit.</p>
          <div className="rules-grid">
            <label>All abilities <Num label="Most abilities a team" value={ab.teamCaps.total} onChange={(v) => set((d) => { d.abilities.teamCaps.total = v; })} /></label>
            {ABILITY_TIERS.map((t) => <label key={t}>{t} <Num label={`Most ${t} abilities a team`} value={ab.teamCaps.perTier[t]} onChange={(v) => set((d) => { d.abilities.teamCaps.perTier[t] = v; })} /></label>)}
            <label>On offense <Num label="Most abilities on offense" value={ab.teamCaps.offense} onChange={(v) => set((d) => { d.abilities.teamCaps.offense = v; })} /></label>
            <label>On defense <Num label="Most abilities on defense" value={ab.teamCaps.defense} onChange={(v) => set((d) => { d.abilities.teamCaps.defense = v; })} /></label>
          </div>
        </Rule>
        <Rule label="Duplicate abilities (ones on the limited list follow their own line)" on={ab.duplicates.on} onToggle={(on) => set((d) => { d.abilities.duplicates.on = on; })}>
          <div className="admin-row">
            <label>The same ability at most <Num label="Most of the same ability" value={ab.duplicates.max} onChange={(v) => set((d) => { d.abilities.duplicates.max = v; })} /> per</label>
            <select aria-label="Count duplicates per" value={ab.duplicates.scope} onChange={(e) => set((d) => { d.abilities.duplicates.scope = e.target.value as typeof ab.duplicates.scope; })}>
              <option value="team">team</option><option value="side">side of the ball</option><option value="group">position group</option>
            </select>
          </div>
        </Rule>
      </>
    ),
    positions: (
      <>
        <Rule label="Check position changes" on={pos.on} onToggle={(on) => set((d) => { d.positions.on = on; })}>
          <label className="rules-wide">
            <span className="muted small">Allowed moves, one per line: <code>DT -&gt; EDGE</code>, <code>OL &lt;-&gt; OL</code> (both ways), <code>EDGE -&gt; DT if WT &gt;= 280</code>, <code>CB -&gt; S if AGE &gt;= 30 and SPD &lt;= 87</code>. Groups: OL, OT, OG, LB, OLB, EDGE, DL, S, DB. Conditions use the player just before the move: WT, HT (inches), AGE, OVR or a rating (SPD, STR, THP…). <code>or</code> allows either condition, and <code>(needs approval)</code> at the end makes an admin approve each such move. Anything not listed isn&apos;t allowed.</span>
            <textarea rows={8} maxLength={TEXT_MAX} spellCheck={false} aria-label="Allowed position changes" value={pos.changes} onChange={(e) => set((d) => { d.positions.changes = e.target.value; })} />
          </label>
          {moveErrors.length > 0 && <p className="mk-msg err">Couldn&apos;t read: {moveErrors.join(" · ")}</p>}
          <div className="admin-row">
            <label>Changes allowed through Week <Num label="Last week for position changes" value={pos.lastWeek} onChange={(v) => set((d) => { d.positions.lastWeek = v; })} /> of the regular season</label>
          </div>
          <p className="muted small">The preseason and offseason are open; the playoffs are always closed.</p>
        </Rule>
        <Rule label="A Superstar or X-Factor changes position once per season" on={pos.eliteOnce} onToggle={(on) => set((d) => { d.positions.eliteOnce = on; })} />
        <Rule label="Tell the re-sign stage apart from the rest of the offseason" on={pos.resignStage.on} onToggle={(on) => set((d) => { d.positions.resignStage.on = on; if (!on) d.positions.resignStage.eliteBlockedIfMovedEarlier = false; })}>
          <Check label="A Superstar or X-Factor who already moved this season can't move again at the re-sign stage" checked={pos.resignStage.eliteBlockedIfMovedEarlier} disabled={!pos.resignStage.on} onChange={(on) => set((d) => { d.positions.resignStage.eliteBlockedIfMovedEarlier = on; })} />
        </Rule>
        <Rule label="Rules for moving back to an original position" on={pos.moveBack.on} onToggle={(on) => set((d) => { d.positions.moveBack.on = on; })}>
          <Check label="It needs that change's requirements at the time (off: free in a later season)" checked={pos.moveBack.requireRules} onChange={(on) => set((d) => { d.positions.moveBack.requireRules = on; })} />
          <Check label="A player just traded for or signed can revert before his new team plays" checked={pos.moveBack.newArrivalException} onChange={(on) => set((d) => { d.positions.moveBack.newArrivalException = on; })} />
        </Rule>
        <Rule label="Allow a rookie TE or OL to move to LS with the store's Long Snapper School" on={pos.longSnapper.on} onToggle={(on) => set((d) => { d.positions.longSnapper.on = on; })} />
      </>
    ),
    games: (
      <>
        <p className="muted small">User teams only. Per-game rules skip simmed games; season totals count them.</p>
        <Rule label="Catches in a game" on={g.catchGame.on} onToggle={(on) => set((d) => { d.games.catchGame.on = on; })}>
          <div className="admin-row">
            <label>A player with <Num label="Catches" value={g.catchGame.catches} onChange={(v) => set((d) => { d.games.catchGame.catches = v; })} /> or more catches can have at most</label>
            <label><Num label="Share of team catches in a game, percent" value={g.catchGame.share} onChange={(v) => set((d) => { d.games.catchGame.share = v; })} /> % of his team&apos;s</label>
          </div>
        </Rule>
        <Rule label="Season catch share" on={g.seasonCatch.on} onToggle={(on) => set((d) => { d.games.seasonCatch.on = on; })}>
          <div className="admin-row"><label>No player over <Num label="Season catch share, percent" value={g.seasonCatch.share} onChange={(v) => set((d) => { d.games.seasonCatch.share = v; })} /> % of team catches</label></div>
        </Rule>
        <Rule label="Passing and rushing TD split (season)" on={g.tdSplit.on} onToggle={(on) => set((d) => { d.games.tdSplit.on = on; })}>
          <div className="admin-row"><label>Passing TDs at most <Num label="Passing TD share, percent" value={g.tdSplit.passShare} onChange={(v) => set((d) => { d.games.tdSplit.passShare = v; })} /> % of passing + rushing TDs</label></div>
        </Rule>
        <Rule label="Play-calling split (each game)" on={g.playCall.on} onToggle={(on) => set((d) => { d.games.playCall.on = on; })}>
          <div className="admin-row"><label>Neither passing nor running over <Num label="Play-calling share, percent" value={g.playCall.share} onChange={(v) => set((d) => { d.games.playCall.share = v; })} /> % of plays</label></div>
          <div className="admin-row"><label>In a game decided by <Num label="Lopsided game margin (0 turns this off)" value={g.playCall.blowoutMargin} onChange={(v) => set((d) => { d.games.playCall.blowoutMargin = v; })} /> points or more (0: never), the loser may pass and the winner may run up to <Num label="Lopsided game share, percent" value={g.playCall.blowoutShare} onChange={(v) => set((d) => { d.games.playCall.blowoutShare = v; })} /> %</label></div>
        </Rule>
        <div className="rules-rule">
          <Check label="Count games whose sim status the site never saw as user games" checked={g.includeUnknown} onChange={(on) => set((d) => { d.games.includeUnknown = on; })} />
          <Check label="Include the playoffs" checked={g.includePlayoffs} onChange={(on) => set((d) => { d.games.includePlayoffs = on; })} />
        </div>
      </>
    ),
    roster: (
      <Rule label="Check the active roster size (practice squad not counted)" on={form.roster.on} onToggle={(on) => set((d) => { d.roster.on = on; })}>
        <div className="admin-row"><label>Exactly <Num label="Roster size" value={form.roster.size} onChange={(v) => set((d) => { d.roster.size = v; })} /> players</label></div>
      </Rule>
    ),
    cap: (
      <Rule label="Check cap space" on={form.cap.on} onToggle={(on) => set((d) => { d.cap.on = on; })}>
        <div className="admin-row">
          <label>At least $ <Num label="Lowest cap space in dollars" value={form.cap.min} onChange={(v) => set((d) => { d.cap.min = v; })} /></label>
          <span className="muted small">{Number.isFinite(Number(form.cap.min)) ? money(Number(form.cap.min)) : ""}</span>
          <select aria-label="When cap space is checked" value={form.cap.from} onChange={(e) => set((d) => { d.cap.from = e.target.value as "regular" | "always"; })}>
            <option value="regular">From the first regular-season game until the offseason</option>
            <option value="always">At all times</option>
          </select>
        </div>
      </Rule>
    ),
    padding: (
      <>
        <Rule label="Winning margin limit" on={pad.blowout.on} onToggle={(on) => set((d) => { d.padding.blowout.on = on; })}>
          <div className="admin-row"><label>A user wins by at most <Num label="Winning margin" value={pad.blowout.margin} onChange={(v) => set((d) => { d.padding.blowout.margin = v; })} /> points</label></div>
        </Rule>
        <Rule label="Stat limits per game" on={pad.playerCaps.on} onToggle={(on) => set((d) => { d.padding.playerCaps.on = on; })}>
          <div className="admin-row">
            <select aria-label="Which games the limits cover" value={pad.playerCaps.scope} onChange={(e) => set((d) => { d.padding.playerCaps.scope = e.target.value as typeof pad.playerCaps.scope; })}>
              <option value="all">Every user game</option>
              <option value="vsCpuPlayed">Only a user playing the CPU (not simmed)</option>
            </select>
          </div>
          <p className="muted small">Most per player in one game. Leave a box empty for no limit.</p>
          <div className="rules-grid">
            {(Object.keys(CAP_STATS) as CapStat[]).map((k) => (
              <label key={k}>{CAP_STATS[k].label[0].toUpperCase() + CAP_STATS[k].label.slice(1)} <Num label={`Most ${CAP_STATS[k].label}`} value={pad.playerCaps.caps[k]} onChange={(v) => set((d) => { d.padding.playerCaps.caps[k] = v; })} /></label>
            ))}
            <label>Points a user scores <Num label="Most points a user scores" value={pad.playerCaps.teamPoints} onChange={(v) => set((d) => { d.padding.playerCaps.teamPoints = v; })} /></label>
          </div>
        </Rule>
        <Rule label="Late-lead aggression (shown in the rules; the site can't check it)" on={pad.lateLead.on} onToggle={(on) => set((d) => { d.padding.lateLead.on = on; })}>
          <div className="admin-row"><label>With a lead of <Num label="Lead" value={pad.lateLead.lead} onChange={(v) => set((d) => { d.padding.lateLead.lead = v; })} /> or more</label></div>
        </Rule>
        <label className="rules-wide rules-rule">
          <span>Other padding rules <span className="muted small">one per line, not checked</span></span>
          <textarea className="prose" rows={3} maxLength={TEXT_MAX} value={pad.text} onChange={(e) => set((d) => { d.padding.text = e.target.value; })} />
        </label>
      </>
    ),
    cuts: (
      <>
        <p className="muted small">Listed for an admin to check, in the week the site first sees the cut.</p>
        <Rule label="Check cuts" on={cuts.on} onToggle={(on) => set((d) => { d.cuts.on = on; })}>
          <Check label="In the offseason and preseason" checked={cuts.offseason.on} onChange={(on) => set((d) => { d.cuts.offseason.on = on; })} />
          <div className="admin-row"><label>Needs permission at <Num label="Offseason cut rating" value={cuts.offseason.ovr} onChange={(v) => set((d) => { d.cuts.offseason.ovr = v; })} /> OVR or higher</label></div>
          <Check label="During the season, through the last week below" checked={cuts.season.on} onChange={(on) => set((d) => { d.cuts.season.on = on; })} />
          <div className="admin-row"><label>Needs permission at <Num label="Season cut rating" value={cuts.season.ovr} onChange={(v) => set((d) => { d.cuts.season.ovr = v; })} /> OVR or higher</label></div>
          <Check label="No cuts after the last week (listed exceptions need an admin's OK)" checked={cuts.late.on} onChange={(on) => set((d) => { d.cuts.late.on = on; })} />
          <div className="admin-row"><label>Last week <Num label="Last week for cuts" value={cuts.lastWeek} onChange={(v) => set((d) => { d.cuts.lastWeek = v; })} /></label></div>
          <Check label="A Superstar or X-Factor needs permission whatever his rating" checked={cuts.elite} onChange={(on) => set((d) => { d.cuts.elite = on; })} />
        </Rule>
      </>
    ),
    trades: (
      <Rule label="Check trades" on={trades.on} onToggle={(on) => set((d) => { d.trades.on = on; })}>
        <Check label="Earlier trade deadline (the game already blocks trades outside free agency through the NFL deadline)" checked={trades.window.on} onChange={(on) => set((d) => { d.trades.window.on = on; })} />
        <div className="admin-row"><label>Through Week <Num label="Last week for trades" value={trades.window.lastWeek} onChange={(v) => set((d) => { d.trades.window.lastWeek = v; })} /></label></div>
        <Check label="Trades per season (picks-only trades don't count)" checked={trades.seasonLimit.on} onChange={(on) => set((d) => { d.trades.seasonLimit.on = on; })} />
        <div className="admin-row"><label>At most <Num label="Trades per season" value={trades.seasonLimit.max} onChange={(v) => set((d) => { d.trades.seasonLimit.max = v; })} /> a team</label></div>
        <Check label="1st-round picks a team can hold in one draft" checked={trades.firstRounders.on} onChange={(on) => set((d) => { d.trades.firstRounders.on = on; })} />
        <div className="admin-row"><label>At most <Num label="1st-round picks" value={trades.firstRounders.max} onChange={(v) => set((d) => { d.trades.firstRounders.max = v; })} /></label></div>
        <Check label="No trading or cutting a player traded for that season" checked={trades.noFlip.on} onChange={(on) => set((d) => { d.trades.noFlip.on = on; })} />
        <Check label="No getting back a player traded away until after the draft" checked={trades.reacquire.on} onChange={(on) => set((d) => { d.trades.reacquire.on = on; })} />
      </Rule>
    ),
    signings: (
      <Rule label="Check signings" on={signings.on} onToggle={(on) => set((d) => { d.signings.on = on; })}>
        <Check label="No re-signing a player cut that season" checked={signings.resignCut.on} onChange={(on) => set((d) => { d.signings.resignCut.on = on; })} />
        <Check label="Limit on Preseason Week 1 signings" checked={signings.preseason.on} onChange={(on) => set((d) => { d.signings.preseason.on = on; })} />
        <div className="admin-row"><label>At most <Num label="Preseason Week 1 signings" value={signings.preseason.max} onChange={(v) => set((d) => { d.signings.preseason.max = v; })} /> still on the roster after that week</label></div>
      </Rule>
    ),
    names: <Rule label="No player name changes, except a rookie renamed with the store's Rookie Name item" on={form.names.on} onToggle={(on) => set((d) => { d.names.on = on; })} />,
    skillPoints: (
      <Rule label="Unspent skill point limits (shown in the rules; the site can't check them yet)" on={sp.on} onToggle={(on) => set((d) => { d.skillPoints.on = on; })}>
        {sp.limits.map((l, i) => (
          <div className="admin-row" key={i}>
            <label>From season <Num label={`Limit ${i + 1}: season`} value={l.season} onChange={(v) => set((d) => { d.skillPoints.limits[i].season = v; })} /></label>
            <label>going into Week <Num label={`Limit ${i + 1}: week`} value={l.week} onChange={(v) => set((d) => { d.skillPoints.limits[i].week = v; })} /></label>
            <label>nobody has <Num label={`Limit ${i + 1}: points`} value={l.points} onChange={(v) => set((d) => { d.skillPoints.limits[i].points = v; })} /> or more points</label>
            <button type="button" className="btn btn-quiet" onClick={() => set((d) => { d.skillPoints.limits.splice(i, 1); })}>Remove</button>
          </div>
        ))}
        <button type="button" className="btn btn-quiet" disabled={sp.limits.length >= 10} onClick={() => set((d) => { d.skillPoints.limits.push({ season: "1", week: "1", points: "10" }); })}>Add a limit</button>
      </Rule>
    ),
    sections: (
      <>
        <p className="muted small">
          Rules the site shows but doesn&apos;t check, in this order, on the Rules page and in <code>/rules</code>. Anyone can read them: no names or private notes.
          Start a line with <code>- </code> for a bullet, and indent a bullet to put it under the one above. A section titled &quot;Store items&quot; also lists the league&apos;s store items.
        </p>
        {sections.map((s, i) => (
          <Fragment key={i}>
            <details className="rules-section" open={openSection === i} onToggle={(e) => { const open = e.currentTarget.open; setOpenSection((cur) => (open ? i : cur === i ? null : cur)); }}>
              <summary>{i + 1}. {s.title || <span className="muted">No title</span>}</summary>
              <label className="rules-wide">
                <span>Title</span>
                <input value={s.title} maxLength={TITLE_MAX} onChange={(e) => set((d) => { d.sections[i].title = e.target.value; })} />
              </label>
              <label className="rules-wide">
                <span>Group on the Rules page</span>
                <select value={s.group ?? ""} onChange={(e) => set((d) => { const g = e.target.value; if (isSectionGroup(g)) d.sections[i].group = g; else delete d.sections[i].group; })}>
                  <option value="">By its title ({SECTION_GROUP_LABEL[groupForTitle(s.title)]})</option>
                  {SECTION_GROUPS.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
                </select>
              </label>
              <SectionText value={s.body} onChange={(v) => set((d) => { d.sections[i].body = v; })} />
              <div className="admin-row">
                <button type="button" className="btn btn-quiet" disabled={i === 0} onClick={() => move(i, -1)}>Move up</button>
                <button type="button" className="btn btn-quiet" disabled={i === sections.length - 1} onClick={() => move(i, 1)}>Move down</button>
                <button type="button" className="btn btn-quiet" onClick={() => { if (window.confirm(`Delete "${s.title || "this section"}"?`)) { set((d) => { d.sections.splice(i, 1); }); setOpenSection(null); } }}>Delete</button>
              </div>
            </details>
          {i === mercy && kneelChart}
          </Fragment>
        ))}
        {mercy < 0 && kneelChart}
        <div className="admin-row">
          <button type="button" className="btn btn-quiet" disabled={sections.length >= MAX_SECTIONS} onClick={() => { set((d) => { d.sections.push({ title: "", body: "" }); }); setOpenSection(sections.length); }}>Add a section</button>
          <span className="muted small">{sections.length} of {MAX_SECTIONS}</span>
        </div>
      </>
    ),
  };

  return (
    <form className="rules-editor" onSubmit={(e) => { e.preventDefault(); }}>
      <section className="panel">
        <h3>League rules</h3>
        <p className="muted small">
          What the audits check and what members read on the <Link href={`/l/${slug}/rules`}>Rules page</Link> and in <code>/rules</code>.
          Who breaks them: <Link href={`/l/${slug}/admin/audit`}>Rule audits</Link>.
        </p>
        {saved.note && <p className="mk-msg err">{saved.note}{saved.unreadable ? " What's below is what's being used instead; saving replaces the unreadable rules." : ""}</p>}
        <p><strong>{status}</strong></p>
        <div className="admin-row">
          <label>Start from a template
            <select value={pick} onChange={(e) => setPick(e.target.value as PresetKey)}>
              {(Object.keys(RULE_PRESETS) as PresetKey[]).map((k) => <option key={k} value={k}>{PRESET_LABEL[k]}</option>)}
            </select>
          </label>
          <button type="button" className="btn btn-quiet" disabled={busy} onClick={() => load(pick)}>Load into the form</button>
        </div>
        <p className="muted small">{PRESET_HINT[pick]} Loading changes nothing until you save.</p>
      </section>

      <fieldset className="rules-body" disabled={busy}>
        <section className="panel">
          <Rule label="Post new audit findings in Discord after each sync" on={form.autoAudit.on} onToggle={(on) => set((d) => { d.autoAudit.on = on; })}>
            <p className="muted small">
              All three audits post what&apos;s new in the Audits channels, without pinging anyone (run <code>/auditchannels</code> once if the channels don&apos;t exist).
              The first sync after you turn this on posts nothing: what the audits find then counts as already seen. A new season starts the list over.
            </p>
          </Rule>
        </section>
        {RULE_GROUPS.map(([key, label]) => (
          <details className="panel" key={key}>
            <summary>{label} <span className="muted small">{groupState(form, key)}</span></summary>
            {body[key]}
            <div className="admin-row">
              <button type="button" className="btn btn-quiet" onClick={() => reset(key, label)}>{resetLabel}</button>
            </div>
          </details>
        ))}
      </fieldset>

      {errors.length > 0 && (
        <div className="mk-msg err" role="alert">
          <ul>{errors.map((e, i) => <li key={i}>{e}</li>)}</ul>
        </div>
      )}
      <div className="cat-bar">
        <div className="cat-bar-text" role="status">
          {msg ? <p className={msg.ok ? undefined : "cat-bar-bad"}>{msg.text}</p> : <p className="muted">{dirty ? "Unsaved changes." : "No changes."}</p>}
        </div>
        <div className="cat-tools">
          {msg?.reload && <button type="button" className="btn btn-quiet" onClick={() => window.location.reload()}>Reload</button>}
          <button type="button" className="btn btn-quiet" disabled={busy || !dirty} onClick={() => { if (window.confirm("Throw away your unsaved changes?")) { setForm(saved.base); setErrors([]); setMsg(null); setOpenSection(null); } }}>Discard changes</button>
          <button type="button" className="btn btn-primary" disabled={busy || (!dirty && !saved.unreadable && saved.stored)} onClick={save}>{saved.unreadable ? "Replace the unreadable rules" : "Save rules"}</button>
        </div>
      </div>
    </form>
  );
}

/** A crash in the editor stays in its tab. */
class Boundary extends Component<{ children: ReactNode }, { broken: boolean }> {
  state = { broken: false };
  static getDerivedStateFromError() { return { broken: true }; }
  render() {
    return this.state.broken ? <section className="panel"><p>The rules editor ran into a problem. Reload the page to try again.</p></section> : this.props.children;
  }
}

export function RulesEditor(props: { slug: string; initial: RulesEditorData | null; onDirty: (dirty: boolean) => void }) {
  const { initial, ...rest } = props;
  if (!initial) return <section className="panel"><p className="muted">The league&apos;s rules couldn&apos;t be loaded. Reload the page to try again.</p></section>;
  return <Boundary><Editor initial={initial} {...rest} /></Boundary>;
}
