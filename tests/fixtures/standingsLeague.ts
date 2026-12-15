// A small made-up league for the /standings and /playoffs pictures: 32 teams in 2 conferences x 4 divisions,
// a round-robin schedule, the first `played` weeks final. Made-up colors and no users. Used by tests and the .tmp preview script.
import type { Game, LeagueData, Team } from "../../src/lib/league/types";

const CITIES = [
  "Buffalo", "Miami", "Boston", "Gotham", "Baltimore", "Cincinnati", "Cleveland", "Pittsburgh",
  "Houston", "Indianapolis", "Jacksonville", "Nashville", "Denver", "Kansas City", "Las Vegas", "San Diego",
  "Dallas", "New York", "Philadelphia", "Washington", "Chicago", "Detroit", "Green Bay", "Minnesota",
  "Atlanta", "Carolina", "New Orleans", "Tampa", "Arizona", "Los Angeles", "San Francisco", "Seattle",
];
const NAMES = [
  "Bisons", "Dolphins", "Minutemen", "Knights", "Ravens", "Tigers", "Browns", "Steelers",
  "Texans", "Colts", "Jaguars", "Titans", "Broncos", "Chiefs", "Raiders", "Chargers",
  "Thunderhawks XLV", "Giants", "Eagles", "Commanders", "Bears", "Lions", "Packers", "Vikings",
  "Falcons", "Panthers", "Saints", "Buccaneers", "Cardinals", "Rams", "Forty Niners", "Seahawks",
];
const ABBR = [
  "BUF", "MIA", "BOS", "GOT", "BAL", "CIN", "CLE", "PIT", "HOU", "IND", "JAX", "TEN", "DEN", "KC", "LV", "SD",
  "DAL", "NYG", "PHI", "WAS", "CHI", "DET", "GB", "MIN", "ATL", "CAR", "NO", "TB", "ARI", "LA", "SF", "SEA",
];
const DIVS = ["East", "North", "South", "West"];

const hex = (n: number) => `#${n.toString(16).padStart(6, "0")}`;
// Colors from a hue wheel; every fifth team gets a very dark primary so the dark-color fallback shows.
function colors(i: number) {
  const h = (i * 47) % 360;
  const rgb = (hh: number, s: number, l: number) => {
    const f = (n: number) => { const k = (n + hh / 30) % 12, a = s * Math.min(l, 1 - l); return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)))); };
    return (f(0) << 16) | (f(8) << 8) | f(4);
  };
  return { primary: hex(rgb(h, 0.7, i % 5 === 4 ? 0.1 : 0.42)), secondary: hex(rgb((h + 180) % 360, 0.6, 0.55)) };
}

function rng(seed: number) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 2 ** 32; };
}

/** `played`: how many regular-season weeks (of 17) are final. */
export function standingsLeague(played = 12, seed = 7): LeagueData {
  const rand = rng(seed);
  const strength = CITIES.map(() => rand());
  const base = (i: number) => ({ conference: i < 16 ? "AFC" : "NFC", division: `${i < 16 ? "AFC" : "NFC"} ${DIVS[Math.floor((i % 16) / 4)]}` });
  const games: Game[] = [];
  // circle method: 31 rounds of 16 games each; the first 17 are the season
  const ring = CITIES.map((_, i) => i);
  let gid = 1;
  for (let wk = 0; wk < 17; wk++) {
    for (let k = 0; k < 16; k++) {
      const a = ring[k], b = ring[31 - k];
      const home = wk % 2 ? a : b, away = wk % 2 ? b : a;
      const final = wk < played;
      let hs = 0, as = 0;
      if (final) {
        const pHome = 1 / (1 + Math.exp(-(strength[home] - strength[away]) * 3.2));
        const r = rand();
        const base = 13 + Math.floor(rand() * 14), margin = 1 + Math.floor(rand() * 14);
        if (r < 0.012) { hs = as = base; }
        else if (rand() < pHome) { hs = base + margin; as = base; }
        else { hs = base; as = base + margin; }
      }
      games.push({ id: gid++, stage: 1, week: wk, home: home + 1, away: away + 1, hs, as, final, simmed: false, gotw: false });
    }
    ring.splice(1, 0, ring.pop()!); // rotate everyone but the first
  }
  const teams: Team[] = CITIES.map((city, i) => {
    const id = i + 1, mine = games.filter((g) => g.final && (g.home === id || g.away === id));
    const rec = { w: 0, l: 0, t: 0, pct: 0, divW: 0, divL: 0, divT: 0, confW: 0, confL: 0, confT: 0, homeW: 0, homeL: 0, homeT: 0, awayW: 0, awayL: 0, awayT: 0, pf: 0, pa: 0, streak: 0, seed: 0, rank: 0 };
    for (const g of mine) {
      const home = g.home === id, pf = home ? g.hs : g.as, pa = home ? g.as : g.hs, opp = (home ? g.away : g.home) - 1;
      const sameDiv = base(opp).division === base(i).division, sameConf = base(opp).conference === base(i).conference;
      const key = pf > pa ? "W" : pf < pa ? "L" : "T";
      rec.pf += pf; rec.pa += pa;
      if (key === "W") rec.w++; else if (key === "L") rec.l++; else rec.t++;
      const bump = (k: "div" | "conf" | "home" | "away") => { (rec as Record<string, number>)[`${k}${key}`]++; };
      if (sameDiv) bump("div");
      if (sameConf) bump("conf");
      bump(home ? "home" : "away");
      rec.streak = key === "T" ? 0 : key === "W" ? (rec.streak > 0 ? rec.streak + 1 : 1) : (rec.streak < 0 ? rec.streak - 1 : -1);
    }
    rec.pct = mine.length ? (rec.w + rec.t / 2) / mine.length : 0;
    return {
      id, abbr: ABBR[i], city, name: NAMES[i], ...colors(i), ...base(i), user: "", ovr: 70 + Math.floor(strength[i] * 20),
      cap: { room: 300_000_000, spent: 250_000_000, available: 50_000_000 }, rec,
      ranks: { offYds: 1, defYds: 1, offPass: 1, offRush: 1, defPass: 1, defRush: 1 },
    };
  });
  [...teams].sort((a, b) => b.rec.pct - a.rec.pct).forEach((t, i) => { t.rec.rank = i + 1; });
  return {
    version: 1, builtAt: "2028-11-01T00:00:00Z", pulledAt: "2028-11-01T00:00:00Z",
    season: { year: 2028, stage: 1, week: played, title: `Week ${played + 1}`, secsSinceAdvance: null },
    weeks: [], teams, players: [], games, teamGames: [], lines: [],
  };
}
