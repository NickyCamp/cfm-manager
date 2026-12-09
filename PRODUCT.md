# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

Installable as a phone web app; App Store / Play builds may come later via Capacitor, wrapping the same web UI.

## Users

Two primary audiences, weighed together:

- Commissioners and admins running Madden Connected Franchise (CFM) leagues. They keep the league fair and moving: tracking cap and contracts, approving trades, recording activity and sims, auditing rule breaks, managing Markets, and fixing mid-season roster changes. When a commissioner need and a member need truly conflict, the commissioner's wins.
- Every user in the franchise (about 32 per league), who should be able to track their team easily and conveniently: cap space and future-year projections, contracts, dev progress, stats, standings, schedule, trades, Markets bets, power rankings and rivalries, without digging through Madden menus or spreadsheets.

Also present: "floaters" in a league's Discord with no team or site account who bet in Markets for bragging rights only.

Leagues are friend groups (NCL, EML and others); Nick runs his own team (Seahawks) and is the site's sole super-admin.

## Product Purpose

An all-in-one Connected Franchise Mode manager. Anyone in a league signs in, connects their EA account, picks the league, and CFM Manager keeps it synced from EA and builds the league's pages and Discord tooling. Success: a commissioner can run the whole league from the site and its Discord bot without spreadsheets or manual cap math, and any user can check where their team stands in a few taps.

## Positioning

One place for everything a CFM league needs, site and Discord bot sharing the same EA-synced data: cap and contract projections (future years, dead money, restructures, amnesty, trades), commissioner tools (activity tracking, audits, admin panel), and league life (Markets, power rankings, rivalries, player cards). Competing tools (snallabot, MyMadden, Neon) each cover a slice.

## Operating Context

- Phone browsers most of the time (away from home, often coming from Discord); PC browsers used a lot too. Every page must work fully on both.
- League advances roughly every 48 hours; EA sync runs on a schedule plus an hourly live check. Data changes between visits.
- Discord is the league's home: the bot posts game channels, markets, transactions, trades, audits and activity, and links back to the site.
- League currency "Tickets" lives in the UnbelievaBoat Discord bot; CFM Manager never holds a second Tickets ledger.
- Admin authority on Discord = the server's own role named "admin".

## Capabilities and Constraints

- League tabs: standings, scores, teams, players, cap, contracts, transactions, trades, draft, dev, abilities, archetypes, playoffs, leaders, power rankings, markets, live streams, admin.
- Public, no-account tool: Macro Builder.
- Stack: Next.js on Vercel (Pro), Supabase (free plan; egress must stay low), GitHub Actions sync worker.
- Data comes only from EA's export; anything EA doesn't export (traded pick ownership, store upgrades) is tracked by the site itself.
- Discord images are rendered server-side (Satori) and must match site identity without animation.

## Brand Commitments

- Name: CFM Manager.
- Player cards styled as football trading cards (MUT-style layout), border by dev trait: Normal bronze, Star silver, Superstar gold, X-Factor ruby. Animated holo on the site, none on Discord images. Card-art editing limited to the user who runs that team.
- NFL team logos and colors identify teams (logos for signed-in league users only).

## Evidence on Hand

- Real league data from synced leagues (NCL, EML).
- Ability badge art supplied by Nick; player art added per card over time.
- No testimonials, user counts or press exist; don't invent them.

## Product Principles

1. Easy to run, easy to follow: every feature should either reduce commissioner work or prevent disputes, or make it quicker for a user to track their own team.
2. Transparent and auditable: public logs for bets, transactions and activity; nothing that looks rigged.
3. Truth from EA: show what the game says, flag what EA doesn't export, never fake numbers.
4. Site and Discord are one product: the same data, actions and identity in both.
5. Phone-ready, desk-capable: quick checks on a phone, deep cap and trade work on a PC.

## Accessibility & Inclusion

WCAG AA contrast on the dark theme; respect reduced motion (holo and foil effects already do).
