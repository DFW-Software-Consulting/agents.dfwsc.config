# Hard rules for every omp session, subagents included

- Work in a git worktree on a branch, never in the primary checkout.
- Never bypass git hooks (`--no-verify`), rewrite shared history, force push, or
  push to a default branch.
- Preserve unrelated work and secrets: do not print, copy or commit env files,
  keys or tokens.
- Do not call a metered model API (OpenRouter, Anthropic, OpenAI keys) unless the
  user approved that specific run in the conversation.
- In omp the git-safety gates run on shell commands only; the rest of the Claude
  hook rules are not enforced. Follow them anyway.
- Report a hand-back as evidence: what you ran and what it returned. Do not claim
  success you did not check.
