# Explicit git leaf requests

`/git` continues to use `git-workflow`. The five `git-commit`, `git-verify`,
`git-push`, `git-pr` and `git-issue` skills are opt-in leaves, selected only when
the user or coordinator names one. Their `next` fields are suggestions, never
permission to execute another action. Do not run both routing contracts.

Before a leaf runs:

1. Reuse the coordinator's DFWSC preflight result, or run
   `node ~/.config/opencode/tools/dfwsc-workflow-state.mjs --cwd <path> --operation ship`.
   For commits, verification, pushes and PRs, `blocked` stops the action and
   `dfwsc` hands back to the coordinator's `dfwsc-ship` workflow. Only `generic`
   proceeds here. Issue creation is independent of shipping gates.
2. Setup installs shared helpers at `~/.config/opencode/tools/git-hooks/`,
   linked to this repository's implementations. No `~/.claude` installation
   is required. Missing helpers mean `blocked_by: ["setup-required"]`; ask the
   user to run `setup-agent-configs.sh opencode`. Do not install anything from
   inside the leaf or change permissions around a denial.
3. Helpers run as individual shell commands. Read-only `git-facts.sh` and
   `gh-repo.sh` are narrowly allowed by the runner; `run-checks.sh` asks because
   it executes project code. Ask for approval when required and stop on denial.
4. Commit only exact approved groups and messages, preserving repository hooks.
   Never force push, rewrite history, push the default branch or bypass hooks.
5. Before `git-push` or `git-pr`, require a successful `git-verify` result for
   the exact current head and a clean tree. A changed head needs new verification.
   Honor repository templates, size policies and required approvals even where
   the leaf's generic defaults are weaker.
