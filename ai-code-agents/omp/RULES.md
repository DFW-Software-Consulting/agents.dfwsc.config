# Hard rules for every omp session, subagents included

- Work in a git worktree on a branch, never in the primary checkout.
- Never bypass git hooks (`--no-verify`), rewrite shared history, force push, or
  push to a default branch.
- Preserve unrelated work and secrets: do not print, copy or commit env files,
  keys or tokens.
- Do not call a metered model API (OpenRouter, Anthropic, OpenAI keys) unless the
  user approved that specific run in the conversation.
- In omp an extension runs the Claude hook scripts on shell commands, file edits,
  reads, task calls, SQL and mail MCP tools, the end of a turn, prompts, subagent
  start and hand-back. The rules those scripts do not cover (the per-call model
  rule) are not enforced. Follow them anyway. `eval`, `debug`, `ssh` and the write
  operations of `github` and `gitlab` are blocked: use `bash` with `git` and `gh`.
- Report a hand-back as evidence: what you ran and what it returned. Do not claim
  success you did not check.
