# Domain hooks

Hooks that only matter for one domain (for example craft repos or dfwsc repos) live here and are run by the router, `local-hooks/hook-router.sh`, instead of being registered one by one in the user settings.

## Layout

```
domains/<domain>/<Event>/<name>        executable, name must not start with _ or .
```

`<domain>` is a name from `~/.claude/hook-domains.conf` (lines `name=path`, `~` allowed, `#` comments, first match wins). Without that file the defaults are `craft=$HOME/craftDigital` and `dfwsc=$HOME/dfwsc`. A repo belongs to the domain whose root holds its MAIN checkout; a linked worktree anywhere counts as its main repo's domain. For a Bash call the target directories of `cd` and `git -C` decide, for Edit, Write, MultiEdit, NotebookEdit and Read the file's directory, otherwise the payload cwd.

## Adding a domain hook

1. Drop an executable file into `domains/<domain>/<Event>/`. It reads the hook payload JSON on stdin and behaves exactly like a directly registered hook (same output format, exit codes, stderr).
2. Add headers in its first 20 lines as needed:
   - `# matcher: <regex>` : full match against `tool_name` on PreToolUse, PostToolUse and PostToolUseFailure. No header means every tool.
   - `# timeout: <seconds>` : default 10, capped at the router's budget minus 2.
   - `# swallow-errors` : mirrors a registration ending in `2>/dev/null || true`: stderr is dropped, any exit becomes 0, stdout is kept.
3. Add a test. No settings edit is needed for an event the router is registered on: SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, PostToolUseFailure, Stop, SubagentStart, SubagentStop, PreCompact. SessionEnd is not routed.

With one matching child the router execs it, so everything is native. With several, they run in parallel and the results are merged: exit 2 if any child exits 2 (stderr of those children); PreToolUse decision deny > defer > ask > allow; any `block` blocks; additionalContext values are concatenated and prefixed with the child name; plain stdout counts as context only on UserPromptSubmit, SessionStart, PostToolUse and PostToolUseFailure; a child that exits with anything other than 0 or 2, or times out, is ignored and logged. A router fault is logged to `~/.cache/claude-hooks/hook-router.log` and exits 0. Off: `CLAUDE_HOOK_ROUTER=off` or the 12-hour `~/.claude/hook-router.off`.

## Policy: what is never routed

Do not route a general safety gate or a tool- or resource-keyed gate (shared-db-write-gate, brain-schema-hint, worktree-gate, commit-gate and the like). They stay registered directly in the user settings, so a router fault or an unknown domain can never switch them off.

A future domain-specific deny gate is also registered directly and calls the shared resolver in its own script (`_hook_domain.py`, module or CLI). It must fail closed: if the domain is unknown (empty answer, resolver error, missing conf), the gate runs. It may skip itself only when the resolver positively names another domain.
