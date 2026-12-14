# Known issues and gotchas

- Migrations are not applied automatically. The live database has fallen
  behind the repo before.
- Two migrations are numbered 0015.
- New tables and views need an explicit `grant ... to service_role`.
- A file read at runtime by a Discord image route must be listed in
  outputFileTracingIncludes (next.config.ts). Local renders won't catch it.
- EA's Madden login fails intermittently.
- GitHub's scheduled sync runs late or skips.
- GITHUB_DISPATCH_TOKEN expiring stops site-triggered syncs silently.
- Projected extensions can be far off, especially from rookie deals.
- OmniRoute fallback: agents ask for sonnet and haiku by name. Also set
  ANTHROPIC_DEFAULT_SONNET_MODEL and ANTHROPIC_DEFAULT_HAIKU_MODEL to
  cfm-fallback.
