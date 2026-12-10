# Emergency runbook: site broken and Claude tokens are out

Last updated 2026-12-10. Keep your OmniRoute API key out of this file.

## 1. Get the site back first (no AI needed)

1. Vercel, then the cfm-manager project, then Deployments.
2. Find the last deployment that worked, open its menu, and choose Promote to Production (or Instant Rollback).
3. Check the site loads. Most breakages are fixed at this point.

Or in git, from `A:\Projects\cfm-manager`:

```
git log --oneline
git revert <bad-commit>
git push
```

If the problem is in Supabase (database), do not let an AI change tables or run migrations until you have a backup or know exactly what changed.

## 2. Fix it with the OmniRoute fallback

OmniRoute runs on this PC at `http://localhost:20128` (Docker Desktop must be running).
The combo `cfm-fallback` tries Claude Opus 5.5 first, then ChatGPT (Codex) if Claude fails or is out of quota.

In PowerShell:

```
cd A:\Projects\cfm-manager
git pull
git checkout -b fix-<short-name>
$env:ANTHROPIC_BASE_URL = "http://localhost:20128"
$env:ANTHROPIC_AUTH_TOKEN = "<your OmniRoute key, from Dashboard > API Manager, key My-PC>"
$env:ANTHROPIC_MODEL = "cfm-fallback"
$env:ANTHROPIC_SMALL_FAST_MODEL = "cfm-fallback"
claude
```

Claude Code will warn that the model name `cfm-fallback` isn't recognized. That warning is normal.

To force Codex only (for example if Claude keeps erroring), change the model line to the Codex model listed in the combo (shown in OmniRoute under Combos as `codex/gpt-5.6-sol`).

## 3. How to ask for the fix

- Paste the exact error from the Vercel deployment log or the browser console.
- Ask for one small fix. Example: "The build fails with this error. Find the cause and fix only that."
- Ask it to explain what it changed before you accept it.
- Do not ask for new features or big refactors with the fallback model.

## 4. Check, then ship

1. `git diff` and read the changes.
2. `git push` the branch from PowerShell, then open the Vercel preview and test the broken page.
3. Merge only when the preview works.

## If something won't connect

- OmniRoute not loading: start Docker Desktop and wait for the container to be running.
- Dashboard checks: Providers page (Claude Code and OpenAI Codex should both say connected), Combos page (`cfm-fallback` should list both models), Request Logs (shows each request and which model answered).
- Codex 429 or quota errors: ChatGPT Plus has 5-hour and weekly limits. Wait for the reset or use a smaller model variant.
- Undo a bad local edit: `git checkout <file>` for one file, or `git restore .` to discard all uncommitted changes.
