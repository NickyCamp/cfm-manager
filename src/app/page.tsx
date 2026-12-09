import Link from "next/link";
import { redirect } from "next/navigation";
import { currentUser, supabaseConfigured } from "@/lib/supabase/server";

// What a league gets, grouped by who it's for (PRODUCT.md: users and commissioners both, site + Discord as one).
const GETS: { title: string; who: string; items: [string, string][] }[] = [
  {
    title: "For every team",
    who: "Track your franchise without digging through Madden menus.",
    items: [
      ["Your team, one tap away", "Roster, cap by year, schedule and stats for the team you run."],
      ["Cap & contracts", "Every deal year by year, dead money and future-year cap projections."],
      ["Standings, scores & playoffs", "Box scores for every game and the playoff picture with real tiebreakers."],
      ["Player cards & pages", "Collectible cards by dev trait, ratings over time and game logs."],
      ["Power rankings", "Who's actually good, weighted by who each team has beaten."],
    ],
  },
  {
    title: "For commissioners",
    who: "Run the league from one place instead of spreadsheets.",
    items: [
      ["Trade Tool", "Both teams' cap hits and new dead money, plus a trade score, before anyone accepts."],
      ["Activity tracking", "Games played and missed by user, across the season and the whole cycle."],
      ["Rule audits", "Banned abilities, position changes and stat limits checked for you."],
      ["Transactions & draft picks", "Every trade, signing, cut, dev change and traded pick in order."],
      ["Admin panel", "Change a team's user, fix a game, amnesty a contract."],
    ],
  },
  {
    title: "In your Discord",
    who: "A bot that works off the same data as the site.",
    items: [
      ["Game channels", "A channel per game each week, tagging both teams."],
      ["League feeds", "Scores, trades, signings, dev and rating changes posted after every sync."],
      ["Lookups", "Players, teams, schedules, game logs, rivalries and power rankings in any server you're in."],
      ["Markets", "Mock prediction markets on games, props and awards, with every bet logged in public."],
    ],
  },
];

export default async function Home() {
  if (supabaseConfigured() && (await currentUser())) redirect("/dashboard");

  return (
    <main>
      <section className="hero">
        <div className="wrap hero-grid">
          <div>
            <h1>Your Madden franchise league, on every phone in the league.</h1>
            <p>
              Sign in with your EA account, pick your Connected Franchise league, and CFM Manager builds its site
              and Discord bot: cap and contracts, standings, trades, activity and more, refreshed from EA after every advance.
            </p>
            <div className="hero-actions">
              <Link className="btn btn-primary" href="/login?next=/connect">Set up your league</Link>
              <Link className="btn btn-quiet" href="/login">Sign in</Link>
            </div>
          </div>
          <figure className="capsheet" aria-label="Example: a team's cap sheet">
            <h3>Packers cap sheet</h3>
            <div className="sub">2027 regular season, week 11</div>
            <table>
              <tbody>
                <tr><td>Jordan Love, QB</td><td className="num">$55.4M</td></tr>
                <tr><td>Rashan Gary, EDGE</td><td className="num">$28.1M</td></tr>
                <tr><td>Xavier McKinney, S</td><td className="num">$16.9M</td></tr>
                <tr><td>Tucker Kraft, TE</td><td className="num">$12.3M</td></tr>
                <tr><td>Dead money</td><td className="num">$6.2M</td></tr>
              </tbody>
            </table>
            <div className="meter" role="img" aria-label="88% of the cap used"><span /></div>
            <div className="room"><span>$287.4M spent</span><span>$38.6M room</span></div>
          </figure>
        </div>
      </section>

      <section className="section">
        <div className="wrap">
          <h2>Everything your league needs, in one place</h2>
          <div className="gets">
            {GETS.map((g) => (
              <div key={g.title}>
                <h3>{g.title}</h3>
                <p className="gets-for">{g.who}</p>
                <ul className="pages-list">
                  {g.items.map(([t, d]) => (
                    <li key={t}><strong>{t}</strong><span>{d}</span></li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className="section" style={{ paddingTop: 0 }}>
        <div className="wrap">
          <h2>Running in about five minutes</h2>
          <ol className="steps">
            <li>
              <h3>Create an account</h3>
              <p>An email and a password. That&apos;s it.</p>
            </li>
            <li>
              <h3>Connect EA</h3>
              <p>Sign in on EA&apos;s own page, then paste back the address it sends you to.</p>
            </li>
            <li>
              <h3>Pick your league</h3>
              <p>Choose it from your franchise list and share the link with your league.</p>
            </li>
          </ol>
        </div>
      </section>

      <section className="section mb-promo" style={{ paddingTop: 0, paddingBottom: 56 }}>
        <div className="wrap mb-promo-row">
          <div>
            <h2>Macro Builder</h2>
            <p>
              Pick any Madden 27 formation, offense or defense, and draw your macro on it: zones, blitzes, man
              matchups, hot routes and pre-snap adjustments. Send the link to your friends. No account needed.
            </p>
          </div>
          <Link className="btn btn-primary" href="/macro">Open Macro Builder</Link>
        </div>
      </section>

      <footer className="site-foot">
        <div className="wrap">
          CFM Manager is a fan project. It isn&apos;t affiliated with or endorsed by EA, the NFL or the NFLPA.
        </div>
      </footer>
    </main>
  );
}
