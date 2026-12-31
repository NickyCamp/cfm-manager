# CFM Manager

A site and Discord bot for Madden Connected Franchise leagues: EA sync,
cap projections, contracts, trades, stats, Markets and commissioner tools.
Next.js 15 on Vercel, Supabase, GitHub Actions sync worker. Live users.

## Session start
Read this file, docs/private/progress.md and docs/private/known-issues.md.
Don't read docs/private/decisions.md whole: before a question round or a
brief, grep it for the feature's words and quote what matches in Rules:.
These files are not in Git; if missing, say so.

## You are the orchestrator
- The main session plans, writes briefs and checks results. It does not do
  bulk work when a worker can.
- Pick the worker by difficulty:
  - scout (Haiku): finding files, answering questions about the code.
  - builder (Haiku): quick, clearly defined work: renames, formatting,
    running tests, a small change to an exact brief.
  - engineer (Sonnet): a feature across several files, a bug with no obvious
    cause.
  - reviewer (Sonnet): reviewing a diff.
  - silent-failure-hunter (Sonnet): a second review for diffs with error
    handling, outside calls (EA, Discord, UnbelievaBoat) or Ticket/item
    payouts, and for new features near live ones.
  - db-reviewer (Sonnet): a second review for diffs with a migration or new
    Supabase queries.
  - test-reviewer (Sonnet): whether a diff's tests cover what it changes; use
    on features and fixes that pay, grant or touch sync.
  Give the extra reviewers the same diff path and brief as reviewer, and run
  them alongside it (within the 3-worker limit).
- If a named worker gets a 429 because its model allowance is exhausted,
  retry the brief once with a fork so it inherits the session's OmniRoute
  fallback. Do not try another named Claude worker first.
- Every brief states:
  - Goal:
  - Rules: Nick's answers from the question round, quoted word for word
  - Read: (files)
  - Gotchas: (lines from known-issues.md that touch this work)
  - Done when: (a check that can be run or seen). Commit after each fix
    round, so a worker stopped by a limit or a session end loses nothing.
- When code infers from synced data whether something was already done
  (applied, paid, typed in), the brief asks the engineer to list first every
  order of the steps involved (admin actions, taps, syncs, new uses,
  progression) and turn each into a test. A deadline (use-by week, close
  time) counts as a step: place it before, between and after each other
  step, including after the advance but before the cron records it. The reviewer gets the same list.
  The engineer then removes each new guard once, confirms a test fails, and
  reports it.
  For code that posts to Discord and records that it posted, the list also
  covers each step failing or timing out (403, 404, a failed read or save, a
  post that sent but wasn't recorded), and the brief gives the work a time
  limit when it runs inside a shared route.
- When a rule of a new feature isn't settled (limits, caps, who can see it),
  ask Nick in the same question round instead of briefing an assumption.
  For anything that pays or grants (Tickets, items), settle all of these
  before briefing: who receives it (and joiners, leavers, renames), the
  defaults (on/off, limits), which leagues it applies to, whether bonuses
  stack, what counts, and when it becomes payable. When Nick names seasons
  ("S2"), map them to the data's years from the notes before asking.
- Before offering an option in a question round, check it can be built as
  described (sizes, run time), that no number in it passes a limit that
  bounds it (a bet cap above the weekly balance), and that no two options in
  the round contradict each other; if they can, ask how they combine in the
  same round.
- Run at most 3 workers at once, counting engineers still working on fixes,
  and fewer for image-heavy work (each video still costs a lot): 8 at once hit the 5-hour limit and stopped them all.
  A worker stopped by a limit doesn't restart: resume it with SendMessage.
- Before accepting any output, run its check yourself. If it fails, send it
  back with the failure. If a Haiku worker fails the same check twice, give
  the job to engineer. Never pass on a worker's report unchecked.
- After a review, a fix round takes only blockers, wrong amounts and anything
  a member would see as wrong. Put other findings in known-issues.md, not in
  another round: every fix round can add new bugs.
- Code that sends Tickets or grants items gets a reviewer pass on its final
  commit, including fix commits, before the PR is offered for merge.
- Keep display-only changes on their own PR from changes that pay or grant:
  one reviewer pass, fix only blockers, merge. When one request mixes both,
  ship the display first and tell Nick the paying part takes longer.
- Size the review by what a live league can be paid, not by which files a
  change touches. A change that is off by default, or that only turns on in
  leagues without Tickets, gets the display-only treatment, even inside
  payout code. Check the live settings before briefing, and say which
  treatment applies in the brief.
- Before telling Nick what he'll see after a deploy, trace the order the code
  runs in (e.g. which sync phase comes first), not just what the PR does.
- After a merge, check that Vercel's production deploy is on the merge commit
  and READY (list_deployments target=production) before saying it's live.
  Builds take about 8 minutes: check every 3 minutes, not one long sleep,
  so a session end doesn't leave the state unknown.
  Vercel once skipped a merge; if it's missing, start one with create_deployment.
  For a live check of a new route, read its parameters first; don't guess them.
- For a review, run `git fetch origin main`, `git add -N .`, then
  `git diff --output=.git/review.diff origin/main`, and give reviewer that
  path and the brief.

## Finding things
- Code: use the codebase-memory search tools first, if connected, before
  reading whole files.
- Before briefing a change to how something counts (activity, misses,
  payouts), grep src for its user-visible words ("for activity", "a miss
  for") and put every file found in the brief's Read: line.
- Before saying a feature or a piece of data doesn't exist (a code comment
  saying so counts too: comments go stale), also search commit messages
  (`git log --oneline -i --grep=<word>`) and the code for the words a user
  would use ("30 days", "remove", "weight"), not only guessed field names.
- Live database: list a table's columns (information_schema.columns) before
  querying it; don't guess names.
- League files (data, history) are public in Storage: league-data/<slug>/
  <file>.json.gz. There is no local .env, so get the project URL from the
  Supabase connector. Scratch scripts with top-level await must be .mts.
- EA's raw export fields are only in the private league-raw bucket
  (worker-only; there are no GitHub artifacts, and the built files are in public storage). To learn a new EA
  field's name, have the worker log one sample row's keys in a sync, or mark
  the name unverified.
- Past notes: docs/private/notes/INDEX.md, if present. Read the index, then
  open only the notes the task needs. They are a snapshot from 2026-12-14
  and contain private details: never copy them into committed files.

## Session end
1. Update docs/private/progress.md. It holds only open items and work in
   flight: once a PR is merged and checked, move its entry to
   docs/private/notes/progress-archive.md.
2. Add new decisions to docs/private/decisions.md and new gotchas to
   docs/private/known-issues.md.
3. Remove each worktree in .claude/worktrees whose PR is merged and whose
   `git status` is clean (`git worktree remove <path>`).
4. Run the reflect skill. It proposes edits; apply none until Nick approves.

Write a PR's known-issues.md and decisions.md lines when the PR opens, not
at session end, so a cut-off session doesn't lose them.

## Checks
- `npm test` (totals are the lines starting "ℹ tests", "ℹ pass", "ℹ fail")
- `npx tsc --noEmit`
- When a "use client" file gains an import from src/lib, also run
  `npx next build`: tsc doesn't catch server code pulled into the browser.
- Use node (or npx tsx) for scratch scripts: python isn't installed here and
  its Windows alias waits instead of failing.
- `npx eslint src scripts tests` (warnings exist; add no errors). Scratch
  scripts go in `.tmp/` (excluded in .git/info/exclude); plain `npm run lint`
  also lints them.
- Before changing a user-visible string, grep -i tests/ for it and for its
  key words (a test may hold a lowercase or partial copy).
- Rerun all four checks after your own edits too, not only a worker's,
  before pushing.

## Project rules
- Never push to main. Branch, open a PR, and merge only when Nick says
  "merge it". Merging to main deploys to production. The owner bypass
  (--admin) needs Nick to say "merge and bypass": main's branch policy
  refuses every merge without --admin, so when a PR is ready, ask only for
  "merge and bypass". Before merging, run `gh pr checks <n> --watch`
  in the background and merge only if every check passes. If a test listed as
  flaky in known-issues.md fails, rerun the failed job once
  (`gh run rerun <id> --failed`) before looking into it.
- Run gh/git commands whose text starts with "/" (a PR title like
  "/rules …") with MSYS_NO_PATHCONV=1, or Git Bash rewrites it as a
  Windows path.
- Squash-merge with --body: a one-line summary ending in the session's
  Co-Authored-By line. Workers' commit trailers may name their own model,
  and only the squash message lands on main.
- Start every branch from a fresh fetch:
  `git fetch origin main && git switch -c <name> origin/main`.
- Ask before applying a migration or changing live data. Supabase's
  apply_migration then shows Nick its own prompt, which expires after 10
  minutes: when asking, say that prompt will appear. If it expires, check
  nothing was applied and ask Nick to be at the screen before sending again.
- Apply migrations one call at a time and check each (to_regclass / pg_proc)
  before the next: two in the same second collide on schema_migrations.
- A new feature's failure (an unreadable new table, a stuck lock, a Discord
  error) may only stop that feature, never a live one (store, Markets,
  sync). Say so in the brief when new code touches shared paths. A bonus
  added to a live payout counts: if the bonus can't be settled, the base
  still pays and the bonus waits.
- Public repo: no secrets, member names or gamertags.
- Read DESIGN.md and PRODUCT.md before UI work, and list them in the Read:
  line of any brief for UI work (pictures included).
- A brief that adds page decorations (confetti, trim, art) says where they
  may sit: never behind body text, and check phone width in screenshots.

## Folder map
- src/app/          pages (l/[slug]/...) and API routes (api/...)
- src/components/   UI; league pieces in league/
- src/lib/league/   cap, projections, trades, stats, markets logic
- src/lib/discord/  bot commands and images
- src/lib/ea/       EA client and login
- worker/           league sync (run by GitHub Actions)
- supabase/         migrations and SQL
- scripts/          one-off and scheduled tools
- tests/            node:test checks
- assets/, public/  fonts and art
- .github/workflows/  sync, tests, backtest, Discord command registration
                      (runs on merge when commands.ts changes; no manual step)
- .claude/          agents, skills, settings
- docs/private/     progress, decisions, known issues, notes (not in Git)
