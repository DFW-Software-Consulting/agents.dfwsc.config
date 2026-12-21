# 2026-12-20: OMP MCP seed trim

## Why
Five servers in the OMP seed failed on every start: `railway` (CLI not installed), `bizxdata` (endpoint did not resolve), and `read-ai`, `calcom`, `brain` (401 unauthorized). OMP does not need the full OpenCode connector set.

## What
`ai-code-agents/omp/mcp.json` no longer defines `railway`, `bizxdata`, `read-ai`, `calcom` or `brain`. Kept: `vercel`, `cloudflare`, `nextcloud`, `stripe`, `coolify`, `supabase`, `playwright`, `shopify-dev-mcp`. The OMP README drops the matching setup notes.

## Live config
The live `~/.omp/agent/mcp.json` was trimmed the same day by the owner's decision (backup `mcp.json.bak-20261220-mcp-triage`). Setup never overwrites an existing live file, so the seed change only affects fresh installs.

## Follow-up (resolved)
The OMP `git-workflow` agent now declares `mcp: supabase` only, and its chains omit `brain-task-sync`: that skill needs a Brain server, and OMP has no Brain server and its `supabase` server is read-only. The agent never runs `brain-task.sh` or writes Brain rows, and reports unavailable project-task synchronization to the caller. The OMP README no longer mentions Brain sync.
