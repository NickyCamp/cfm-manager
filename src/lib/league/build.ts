// Turns one raw EA pull ({ "<file>.json": data }) into the LeagueData the
// league pages read. Runs in the sync worker after every pull.
//
// Conversion rules carried over from ncl-sync/ea/to_export.py, where each was
// checked against a real MyMadden export of the same league:
// - capHit and capReleasePenalty arrive divided by 10,000. Every other money
//   field is already in dollars.
// - winLossStreak arrives as an unsigned byte (255 = -1).
// - Playoff games not set yet come back as several TBD-vs-TBD rows per round.

import { eaPhase, OFFSEASON_STAGE } from "./phase";
import { RATING_KEYS } from "./ratings";
import { summarizeSeason } from "./prevSeason";
import { DATA_VERSION, realFinal, type Game, type LeagueData, type Player, type StatLine, type Team, type TeamGame, type Week } from "./types";
import { dropCopiedLines } from "./lineTeams";
import { leagueCap } from "./cap";

// EA's injuryType 98 = healthy. EA doesn't clear injuryLength when a player heals,
// so a healthy player can still carry his old injury's length (NCL 2026-11-13:
// 62 healthy players had one, vs 11 real injuries). Only count it with a real type.
const HEALTHY_INJURY_TYPE = 98;

type Raw = Record<string, unknown>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

function list(files: Raw, name: string): Any[] {
  const d = files[name] as Record<string, unknown> | undefined;
  if (!d) return [];
  const v = Object.values(d).find(Array.isArray);
  return (v as Any[]) || [];
}

const hex = (n: number) => "#" + (Number(n) >>> 0 & 0xffffff).toString(16).padStart(6, "0").toUpperCase();
const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : 0);
const signedByte = (n: number) => (n > 127 ? n - 256 : n);

// EA sends draftRound and draftPick one too high (Nick, 2026-11-18: the 2028 rookies showed a round late).
// Checked on NCL: Mahomes R2 #11 (really R1 #10), Josh Allen R2 #8 (R1 #7), Jayden Daniels R2 #3 (R1 #2),
// Brock Purdy R8 (R7). Undrafted players come as round 64. draftPick is the overall pick.
// Result: round 1–7 with the real overall pick, or round 0 / pick 0 for undrafted.
function draftSpot(p: Any): Player["draft"] {
  const r = num(p.draftRound) - 1;
  const drafted = r >= 1 && r <= 7;
  const ea = num(p.rookieYear);
  return { round: drafted ? r : 0, pick: drafted ? Math.max(0, num(p.draftPick) - 1) : 0, year: ea, ea };
}

// EA's rookieYear runs late by different amounts (Nick, 2026-11-18: NCL's new 2028 rookies showed as 2030).
// Checked in 2028 preseason: Mahomes 2017 and Daniels 2024 right, Cam Ward 2026 (really 2025), Fernando
// Mendoza 2028 (2026), Madden-made classes two years late (2027 → 2029, 2028 → 2030). Season minus years pro
// fit every one of them, so the draft class is worked out that way.
// Offseason: calendarYear is still the season just played, so after the draft the new class (0 years pro,
// EA's newest rookieYear, with last year's rookies also still at 0) belongs to next season.
function draftClassYears(players: Player[], year: number, offseason: boolean) {
  if (!year) return;
  const zero = players.filter((p) => p.yearsPro === 0 && p.draft.ea);
  const newest = Math.max(0, ...zero.map((p) => p.draft.ea!));
  const twoClasses = offseason && zero.some((p) => p.draft.ea! < newest);
  for (const p of players) {
    p.draft.year = year - p.yearsPro + (twoClasses && p.yearsPro === 0 && p.draft.ea === newest ? 1 : 0);
  }
}

export function buildLeagueData(files: Raw): LeagueData {
  const meta = files["meta.json"] as Any;
  const hub = files["league-hub.json"] as Any;
  const si = meta.seasonInfo;
  // Offseason = stage 2 with no games; rebuilds of older pulls are corrected too (title from the hub, not meta).
  const phase = eaPhase(si, meta.weeks || []);

  // ---------- weeks ----------
  const weeks: Week[] = (meta.weeks || [])
    .filter((w: Any) => w.gameTotalCount > 0)
    .map((w: Any) => ({ stage: w.stageIndex, week: w.weekIndex, title: w.weekTitle, games: w.gameTotalCount, played: w.gamesPlayedCount }));

  // ---------- games ----------
  const simmedByMatchup = new Map<string, boolean>();
  for (const g of hub?.gameScheduleHubInfo?.leagueSchedule || []) {
    const sg = g.seasonGameInfo || {};
    if (sg.isGamePlayed && sg.homeTeam && sg.awayTeam) simmedByMatchup.set(`${sg.homeTeam}:${sg.awayTeam}`, (sg.numberTimesPlayed || 0) === 0);
  }
  const games: Game[] = [];
  const seenTbd = new Set<string>();
  for (const name of Object.keys(files).filter((n) => /^weeks\/s\d+w\d+\/schedule\.json$/.test(n))) {
    for (const g of list(files, name)) {
      if (!g.homeTeamId && !g.awayTeamId) {
        const k = `${g.stageIndex}:${g.weekIndex}`;
        if (seenTbd.has(k)) continue;
        seenTbd.add(k);
      }
      const isCurrent = g.stageIndex === phase.stage && g.weekIndex === phase.week;
      const simmed = isCurrent ? simmedByMatchup.get(`${g.homeTeamId}:${g.awayTeamId}`) : undefined;
      const home = g.homeTeamId || 0, away = g.awayTeamId || 0;
      games.push({
        id: g.scheduleId, stage: g.stageIndex, week: g.weekIndex, home, away,
        // EA's status alone isn't enough: a 1 seed's bye slot (no opponent yet) read as finished (EML, 2028 Divisional)
        hs: num(g.homeScore), as: num(g.awayScore), final: realFinal({ final: num(g.status) >= 2, home, away }), simmed: simmed ?? null, gotw: Boolean(g.isGameOfTheWeek),
      });
    }
  }
  games.sort((a, b) => a.stage - b.stage || a.week - b.week || a.id - b.id);

  // ---------- teams ----------
  const standings = new Map(list(files, "standings.json").map((s: Any) => [s.teamId, s]));
  const pts = pointsByTeam(games);
  const teams: Team[] = list(files, "teams.json").map((t: Any) => {
    const s: Any = standings.get(t.teamId) || {};
    const p = pts.get(t.teamId) || { pf: 0, pa: 0 };
    return {
      id: t.teamId, abbr: t.abbrName, city: t.cityName, name: t.displayName, primary: hex(t.primaryColor), secondary: hex(t.secondaryColor),
      division: t.divName || s.divisionName || "", conference: s.conferenceName || (String(t.divName || "").split(" ")[0]),
      user: t.userName || "", ovr: num(t.ovrRating),
      cap: { room: num(s.capRoom), spent: num(s.capSpent), available: signed32(num(s.capAvailable)) },
      rec: {
        w: num(s.totalWins), l: num(s.totalLosses), t: num(s.totalTies), pct: num(s.winPct),
        divW: num(s.divWins), divL: num(s.divLosses), divT: num(s.divTies),
        confW: num(s.confWins), confL: num(s.confLosses), confT: num(s.confTies),
        homeW: num(s.homeWins), homeL: num(s.homeLosses), homeT: num(s.homeTies),
        awayW: num(s.awayWins), awayL: num(s.awayLosses), awayT: num(s.awayTies),
        pf: p.pf, pa: p.pa, streak: signedByte(num(s.winLossStreak)), seed: num(s.seed), rank: num(s.rank),
      },
      ranks: {
        offYds: num(s.offTotalYdsRank), defYds: num(s.defTotalYdsRank), offPass: num(s.offPassYdsRank),
        offRush: num(s.offRushYdsRank), defPass: num(s.defPassYdsRank), defRush: num(s.defRushYdsRank),
      },
    };
  });

  // ---------- players ----------
  const TIER: Record<string, string> = { ABILITY_BRONZE: "Bronze", ABILITY_SILVER: "Silver", ABILITY_GOLD: "Gold", ABILITY_INVALID: "X-Factor" };
  const players: Player[] = [];
  const seen = new Set<number>();
  // Player traits (clutchTrait, qBStyleTrait, …; added 2026-11-17 for the Discord Transactions
  // channels). Taken by name from EA's roster rows, whatever traits EA sends, so nothing is guessed.
  const traitKeys: string[] = [];
  for (const name of Object.keys(files).filter((n) => n.startsWith("rosters/"))) {
    const first = list(files, name)[0];
    if (!first) continue;
    for (const k of Object.keys(first).sort()) if (/Trait$/.test(k) && k !== "devTrait" && !traitKeys.includes(k)) traitKeys.push(k);
  }
  // Madden's trade block (Nick, 2026-11-18). Found by name (isOnTradeBlock / isOnTradingBlock …), since the
  // exact field isn't documented; if EA sends none, blockKey stays unset and only manual adds count.
  let blockKey: string | undefined;
  for (const name of Object.keys(files).filter((n) => n.startsWith("rosters/"))) {
    const first = list(files, name)[0];
    blockKey = first ? Object.keys(first).find((k) => /trad(e|ing)_?block/i.test(k)) : undefined;
    if (blockKey) break;
  }
  const traitVal = (x: unknown) => (typeof x === "boolean" ? Number(x) : num(x));
  for (const name of Object.keys(files).filter((n) => n.startsWith("rosters/"))) {
    for (const p of list(files, name)) {
      if (seen.has(p.rosterId)) continue;
      seen.add(p.rosterId);
      const fa = Boolean(p.isFreeAgent);
      players.push({
        id: p.rosterId, team: fa ? 0 : p.teamId, first: p.firstName, last: p.lastName, pos: p.position, age: num(p.age),
        ovr: num(p.playerBestOvr), dev: (Math.max(0, Math.min(3, num(p.devTrait))) as 0 | 1 | 2 | 3), jersey: num(p.jerseyNum),
        yearsPro: num(p.yearsPro), college: p.college || "", height: num(p.height), weight: num(p.weight),
        draft: draftSpot(p),
        ps: Boolean(p.isOnPracticeSquad), ir: Boolean(p.isOnIR), injury: num(p.injuryType) === HEALTHY_INJURY_TYPE ? 0 : num(p.injuryLength),
        contract: {
          length: num(p.contractLength), yearsLeft: num(p.contractYearsLeft), salary: num(p.contractSalary), bonus: num(p.contractBonus),
          capHit: Math.round(num(p.capHit) * 10000), releasePenalty: Math.round(num(p.capReleasePenalty) * 10000),
          releaseSavings: num(p.capReleaseNetSavings),
        },
        desired: { salary: num(p.desiredSalary), bonus: num(p.desiredBonus), length: num(p.desiredLength) },
        born: num(p.birthYear) > 1900 && num(p.birthMonth) && num(p.birthDay)
          ? `${num(p.birthYear)}-${String(num(p.birthMonth)).padStart(2, "0")}-${String(num(p.birthDay)).padStart(2, "0")}`
          : undefined,
        portrait: num(p.portraitId) > 0 ? { id: num(p.portraitId) } : undefined,
        abilities: (p.signatureSlotList || [])
          .filter((s: Any) => !s.isEmpty && s.signatureAbility?.signatureTitle)
          .map((s: Any) => ({ title: s.signatureAbility.signatureTitle, tier: num(s.ovrThreshold) === 0 ? "X-Factor" : TIER[s.signatureAbility.rank] || "" })),
        ratings: RATING_KEYS.map((k) => num(p[k])),
        traits: traitKeys.length ? traitKeys.map((k) => traitVal(p[k])) : undefined,
        block: blockKey && !fa && traitVal(p[blockKey]) ? true : undefined,
        slots: (p.signatureSlotList || []).map((s: Any) => ({
          ovr: num(s.ovrThreshold), locked: Boolean(s.locked),
          title: (!s.isEmpty && s.signatureAbility?.signatureTitle) || "", tier: TIER[s.signatureAbility?.rank] || "",
        })),
      });
    }
  }

  draftClassYears(players, Number(si?.calendarYear) || 0, phase.stage === OFFSEASON_STAGE);

  // ---------- stat lines ----------
  const lines = new Map<string, StatLine>();
  const line = (r: Any): StatLine => {
    const k = `${r.scheduleId}:${r.rosterId}`;
    let l = lines.get(k);
    if (!l) { l = { g: r.scheduleId, p: r.rosterId, t: r.teamId }; lines.set(k, l); }
    return l;
  };
  const weekFiles = (kind: string) => Object.keys(files).filter((n) => n.startsWith("weeks/") && n.endsWith(`/${kind}.json`));
  for (const f of weekFiles("passing")) for (const r of list(files, f)) {
    Object.assign(line(r), { pa: r.passAtt, pc: r.passComp, py: r.passYds, ptd: r.passTDs, pint: r.passInts, plng: r.passLongest, psk: r.passSacks });
  }
  for (const f of weekFiles("rushing")) for (const r of list(files, f)) {
    if (!r.rushAtt && !r.rushYds) continue;
    Object.assign(line(r), { ra: r.rushAtt, ry: r.rushYds, rtd: r.rushTDs, rlng: r.rushLongest, rfum: r.rushFum, rbt: r.rushBrokenTackles });
  }
  for (const f of weekFiles("receiving")) for (const r of list(files, f)) {
    if (!r.recCatches && !r.recYds && !r.recDrops) continue;
    Object.assign(line(r), { rc: r.recCatches, rcy: r.recYds, rctd: r.recTDs, rclng: r.recLongest, rcdrop: r.recDrops, rcyac: r.recYdsAfterCatch });
  }
  for (const f of weekFiles("defense")) for (const r of list(files, f)) {
    Object.assign(line(r), { tk: r.defTotalTackles, sk: r.defSacks, int: r.defInts, ff: r.defForcedFum, fr: r.defFumRec, dtd: r.defTDs, pd: r.defDeflections, sfty: r.defSafeties });
  }
  for (const f of weekFiles("kicking")) for (const r of list(files, f)) {
    Object.assign(line(r), { fga: r.fGAtt, fgm: r.fGMade, fglng: r.fGLongest, xpa: r.xPAtt, xpm: r.xPMade });
  }
  for (const f of weekFiles("punting")) for (const r of list(files, f)) {
    Object.assign(line(r), { pnt: r.puntAtt, pnty: r.puntYds, pntnet: r.puntNetYds, pnt20: r.puntsIn20, pntlng: r.puntLongest,
      // touchbacks and blocked punts: EA field names from public exporter code, not checked against our pulls (0 = dropped below)
      pnttb: num(r.puntTBs), pntblk: num(r.puntsBlocked) });
  }
  // Drop zero fields to keep the file small.
  for (const l of lines.values()) for (const k of Object.keys(l) as (keyof StatLine)[]) if (l[k] === 0 && !["g", "p", "t"].includes(k)) delete l[k];

  const teamGames: TeamGame[] = [];
  for (const f of weekFiles("teamstats")) for (const r of list(files, f)) {
    teamGames.push({
      g: r.scheduleId, t: r.teamId, yds: num(r.offTotalYds), passYds: num(r.offPassYds), rushYds: num(r.offRushYds),
      firstDowns: num(r.off1stDowns), third: [num(r.off3rdDownConv), num(r.off3rdDownAtt)], fourth: [num(r.off4thDownConv), num(r.off4thDownAtt)],
      redZone: [num(r.offRedZoneTDs), num(r.offRedZones)], turnovers: num(r.tOGiveaways), takeaways: num(r.tOTakeaways),
      sacks: num(r.defSacks), penalties: num(r.penalties), penaltyYds: num(r.penaltyYds),
    });
  }

  fillMissingCaps(teams, players, new Set(teams.filter((t) => !standings.has(t.id)).map((t) => t.id)));

  return {
    version: DATA_VERSION,
    builtAt: new Date().toISOString(),
    pulledAt: meta.pulledAt,
    season: {
      year: si.calendarYear, stage: phase.stage, week: phase.week,
      title: phase.title,
      secsSinceAdvance: typeof hub?.secsSinceLastAdvancedTime === "number" ? hub.secsSinceLastAdvancedTime : null,
    },
    weeks,
    teams,
    players,
    games,
    lines: [...lines.values()],
    teamGames,
    admins: maddenAdmins(hub, teams),
    traitKeys: traitKeys.length ? traitKeys : undefined,
    blockKey,
  };
}

/** A team EA sent no standings row for would read as a $0 cap: it gets its contracts' cap hits against the cap the
 *  other teams have (0 when none has one: unknown). */
function fillMissingCaps(teams: Team[], players: Player[], missing: Set<number>) {
  if (!missing.size) return;
  const room = leagueCap(teams.filter((t) => !missing.has(t.id) && t.cap.room > 0));
  for (const t of teams) {
    if (!missing.has(t.id)) continue;
    const spent = players.reduce((a, p) => (p.team === t.id ? a + p.contract.capHit : a), 0);
    t.cap = { room, spent, available: room ? room - spent : 0, fromContracts: true };
  }
}

/**
 * EA sends capAvailable as an unsigned 32-bit number, so a team over the cap wraps
 * around to about $4.29B (NCL 2026-11-16: SF $320K over showed $4,294,647,296).
 */
function signed32(n: number) {
  return n >= 2 ** 31 ? n - 2 ** 32 : n;
}

/** Madden's commissioners, from the league hub's member list (owner and admins). */
function maddenAdmins(hub: Any, teams: Team[]): NonNullable<LeagueData["admins"]> {
  const map = hub?.userAdminHubInfo?.userInfoMap || {};
  const abbr = new Map(teams.map((t) => [t.id, t.abbr]));
  const out: NonNullable<LeagueData["admins"]> = [];
  for (const u of Object.values(map) as Any[]) {
    const owner = u.isOwner || u.adminLevel === "ADMINLEVEL_OWNER";
    if (!owner && !u.isAdmin && u.adminLevel !== "ADMINLEVEL_ADMIN") continue;
    out.push({ user: String(u.userName || ""), team: abbr.get(u.team) || "", level: owner ? "owner" : "admin" });
  }
  return out;
}

/**
 * EA stops returning a player's stat lines once he leaves the league, and never
 * returns preseason player stats after the preseason. Carry over everything the
 * previous build had for the same season, with this pull winning on conflicts.
 */
/** Each team's regular-season points for and against, from the finished games. */
export function pointsByTeam(games: Game[]): Map<number, { pf: number; pa: number }> {
  const pts = new Map<number, { pf: number; pa: number }>();
  for (const g of games) {
    if (g.stage !== 1 || g.week > 17 || !g.final) continue;
    for (const [t, f, a] of [[g.home, g.hs, g.as], [g.away, g.as, g.hs]]) {
      const e = pts.get(t) || { pf: 0, pa: 0 };
      e.pf += f; e.pa += a; pts.set(t, e);
    }
  }
  return pts;
}

export function mergeHistory(prev: LeagueData | null, next: LeagueData): LeagueData {
  const capYear = detectCapYear(prev, next);
  if (capYear !== next.season.year) next = { ...next, season: { ...next.season, capYear } };
  // A new year: EA's box scores start over, so keep last season's per-game numbers for early-season props.
  if (prev && prev.season.year !== next.season.year) {
    const sum = prev.season.year === next.season.year - 1 && prev.lines.length ? summarizeSeason(prev) : null;
    return sum && Object.keys(sum.players).length ? { ...next, prevSeason: sum } : next;
  }
  if (!prev) return { ...next, lines: dropCopiedLines(next.lines, next.games) };
  const lineKey = (l: StatLine) => `${l.g}:${l.p}`;
  const lines = new Map(prev.lines.map((l) => [lineKey(l), l]));
  // EA tags lines with a player's current team; keep the team he had in that game (lineTeams.ts).
  const sides = new Map(next.games.map((g) => [g.id, [g.home, g.away]]));
  for (const l of next.lines) {
    const old = lines.get(lineKey(l)), s = sides.get(l.g);
    lines.set(lineKey(l), old && s && !s.includes(l.t) && s.includes(old.t) ? { ...l, t: old.t } : l);
  }
  const tgKey = (t: TeamGame) => `${t.g}:${t.t}`;
  const teamGames = new Map(prev.teamGames.map((t) => [tgKey(t), t]));
  for (const t of next.teamGames) teamGames.set(tgKey(t), t);
  // A saved "final" with a team missing is dropped to unplayed, so it can't block EA's later entry with the opponent.
  const games = new Map(prev.games.map((g) => [g.id, { ...g, final: realFinal(g) }]));
  for (const g of next.games) {
    const old = games.get(g.id);
    // A later pull can still list a finished game as unplayed (EA's offseason leftovers): keep the final, as
    // mergeArchived does (seasons.ts).
    if (old?.final && !g.final) continue;
    games.set(g.id, { ...g, simmed: g.simmed ?? old?.simmed ?? null, ...(old?.hadUser ? { hadUser: old.hadUser } : {}) });
  }
  const merged = [...games.values()].sort((a, b) => a.stage - b.stage || a.week - b.week || a.id - b.id);
  // Points for and against from every game kept, not only this pull's (an offseason pull can return part of the season).
  const pts = pointsByTeam(merged);
  // A traded player's earlier weeks come back under his new team's games (lineTeams.ts).
  const kept = dropCopiedLines([...lines.values()], [...games.values()]);
  const ids = new Set(next.players.map((p) => p.id));
  const needed = new Set(kept.map((l) => l.p));
  const gone = prev.players.filter((p) => !ids.has(p.id) && needed.has(p.id)).map((p) => ({ ...p, gone: true, team: 0 }));
  return {
    ...next,
    ...(prev.prevSeason ? { prevSeason: prev.prevSeason } : {}),
    teams: next.teams.map((t) => { const p = pts.get(t.id) || { pf: 0, pa: 0 }; return { ...t, rec: { ...t.rec, pf: p.pf, pa: p.pa } }; }),
    players: [...next.players, ...gone],
    games: merged,
    lines: kept,
    teamGames: [...teamGames.values()],
  };
}

/**
 * Records, on each game the last sync had as unplayed and this one has as final, which sides had a user:
 * teams change hands, so today's owners can't say whether an old game was against the CPU (audit.ts).
 * Games already final before this was kept, and a league's first sync of a season, get no record.
 */
export function recordGameUsers(prev: LeagueData | null, data: LeagueData): void {
  if (!prev || prev.season.year !== data.season.year) return;
  const unplayed = new Set(prev.games.filter((g) => !realFinal(g)).map((g) => g.id));
  const user = new Map(data.teams.map((t) => [t.id, Boolean(t.user)]));
  for (const g of data.games) {
    if (g.final && !g.hadUser && g.home && g.away && unplayed.has(g.id)) g.hadUser = { home: Boolean(user.get(g.home)), away: Boolean(user.get(g.away)) };
  }
}

/**
 * Which season EA's contracts describe (see LeagueData.season.capYear). Early in the
 * offseason Madden ticks every contract down a year and switches team caps to next
 * season's while calendarYear stays the same (NCL, 2026-11-16: years left all dropped
 * by one and every team's cap became $349.51M, the 2028 cap).
 */
export function detectCapYear(prev: LeagueData | null, next: LeagueData): number {
  const year = next.season.year;
  if (next.season.stage !== OFFSEASON_STAGE) return year;
  if (prev && prev.season.year === year && (prev.season.capYear ?? year) > year) return prev.season.capYear!;
  if (prev && prev.season.year === year) {
    // Most contracts a year shorter than last sync (or expired) = rolled over.
    const before = new Map(prev.players.map((p) => [p.id, p]));
    let both = 0, ticked = 0;
    for (const p of next.players) {
      const o = before.get(p.id);
      if (!o || o.gone || !o.team || o.contract.yearsLeft < 1) continue;
      both++;
      if (p.contract.length === o.contract.length && p.contract.yearsLeft === o.contract.yearsLeft - 1) ticked++;
    }
    if (both >= 100 && ticked / both > 0.5) return year + 1;
  }
  // No usable last sync: before the rollover last year's rookies still show 0 years pro;
  // after it nobody does until the new draft class arrives (by then capYear is stored).
  const signed = next.players.filter((p) => p.team && !p.gone);
  return signed.length > 100 && !signed.some((p) => p.yearsPro === 0) ? year + 1 : year;
}
