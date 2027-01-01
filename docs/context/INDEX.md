# Context docs

- [hooks-overview.md](hooks-overview.md) : read when adding, changing or debugging a script under ai-code-agents/claude/local-hooks or hooks, when you need to know which hook enforces a rule, or when asking about run-checks or the git-verify skill
- [hooks-testing.md](hooks-testing.md) : read when running or writing the hook test suites, changing the CI workflow or the tests/ci scripts, or reviewing a hook change
- [hooks-shipping.md](hooks-shipping.md) : read when a hook change is ready to merge, you add a new hook, or need to know how it reaches a live session
- [git-workflow-skills.md](git-workflow-skills.md) : read when changing or running the git commit, push, PR or issue skills, brain-task-sync, the git-workflow agent, or git-facts.sh, or when you need the chain, envelope or which hook enforces a git rule
- [repo-layout.md](repo-layout.md) : read when you are new to the repo, touching setup-agent-configs.sh or OpenCode launch/config wiring, or unsure which directory is linked into a tool config, or when changing the dfwsc or craft-brain plugins
- [errors.md](errors.md) : read before proposing a fix for a hook, test, git or command-header problem; it lists past failures with fixes
- [history/2026-12-27-omp-hidden-reply-default.md](history/2026-12-27-omp-hidden-reply-default.md) : read when you want the reason the omp reply-drafter was once the default for every reply, and why it is now opt-in
- [history/2026-12-31-omp-merge-approval.md](history/2026-12-31-omp-merge-approval.md) : read when changing how a merge is approved in omp, or to see why it uses the input event
- [history/2026-11-15-hooks-buildout.md](history/2026-11-15-hooks-buildout.md) : read when you want the reason a hook exists or the lessons from building them
- [history/2026-11-17-live-config-and-hooks.md](history/2026-11-17-live-config-and-hooks.md) : read when you want the reason live skills and agents are served from the main worktree, or the lessons from the headless cap, commit-message check and schema hint
- [history/2026-11-23-completion-gate.md](history/2026-11-23-completion-gate.md) : read when you want the reason the completion gate exists or its known false positives and negatives
- [history/2026-12-20-omp-mcp-seed-trim.md](history/2026-12-20-omp-mcp-seed-trim.md) : read when you want the reason five MCP servers were dropped from the OMP seed
- [history/2026-12-21-task-model-reason.md](history/2026-12-21-task-model-reason.md) : read when you want the reason task model-reason wording was clarified
