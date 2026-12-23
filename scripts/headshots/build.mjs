// The nflverse players file turned into headshots.json's rows, refusing a file that doesn't look whole: a changed or
// cut-off download must fail the weekly run, never empty the committed file. See update.mjs for the row's shape.
import { normName } from "./norm.mjs";

// Players whose last NFL season is older than this can't be on a current Madden roster.
const MIN_LAST_SEASON = 2022;
/** Fewer players than this is a broken download (5,256 on 2026-12-23). */
export const MIN_PLAYERS = 3000;
/** Nor may a run keep less than this share of what the current file holds. */
export const MIN_SHARE = 0.8;
export const COLUMNS = ["display_name", "first_name", "common_first_name", "football_name", "last_name", "birth_date", "college_name", "rookie_season", "draft_year", "last_season", "position_group", "headshot"];

function parseCsv(text) {
  const rows = [];
  let row = [], field = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else q = false; }
      else field += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n") { row.push(field.replace(/\r$/, "")); rows.push(row); row = []; field = ""; }
    else field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  const [head = [], ...body] = rows;
  return { head, players: body.filter((r) => r.length === head.length).map((r) => Object.fromEntries(head.map((h, i) => [h, r[i]]))) };
}

/**
 * The rows to write, and how many players the source had. Throws when an expected column is missing, or when there are
 * too few rows: under MIN_PLAYERS, or under MIN_SHARE of `current` (the rows in the file now).
 * @param {string} csv
 * @param {number} current
 */
export function buildHeadshots(csv, current) {
  const { head, players } = parseCsv(csv);
  const missing = COLUMNS.filter((c) => !head.includes(c));
  if (missing.length) throw new Error(`nflverse players: missing column(s) ${missing.join(", ")}`);
  const out = [];
  for (const p of players) {
    if (!(Number(p.last_season) >= MIN_LAST_SEASON)) continue;
    const m = /static\.www\.nfl\.com\/image\/(upload|private)\/[^/]*\/(?:v\d+\/)?(league\/[a-z0-9]+)$/i.exec(p.headshot || "");
    if (!m) continue;
    const names = new Set();
    for (const first of [p.first_name, p.common_first_name, p.football_name]) {
      if (first && p.last_name) names.add(normName(`${first} ${p.last_name}`));
    }
    if (p.display_name) names.add(normName(p.display_name));
    names.delete("");
    if (!names.size) continue;
    out.push([[...names], p.birth_date || "", p.college_name || "", Number(p.rookie_season) || Number(p.draft_year) || 0, p.position_group || "", `${m[1]}/${m[2]}`, normName(p.last_name)]);
  }
  const floor = Math.max(MIN_PLAYERS, Math.ceil(current * MIN_SHARE));
  if (out.length < floor) throw new Error(`nflverse players: only ${out.length} usable rows (need ${floor}, the file has ${current}); nothing written`);
  out.sort((a, b) => a[0][0].localeCompare(b[0][0]));
  return { rows: out, source: players.length };
}
