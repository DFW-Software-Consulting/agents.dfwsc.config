# omp global instructions

Follow the user's private global rules, imported here from the Claude Code setup.
omp never reads `~/.claude` on its own, so this import is the only link:

@~/.claude/CLAUDE.md

## Adapter: Claude Code terms in omp

The imported rules were written for Claude Code. In omp:

- The `Agent` tool is omp's `task` tool. Subagent types map to omp agents by
  name (see `~/.omp/agent/agents`); an agent that does not exist there is not
  available. Pass a model only where the imported rules require one and omp's
  role or agent settings do not already pick it.
- In omp the main session is always the orchestrator and has no shell, so even
  the quick read-only checks the imported rules allow the main session go to a
  subagent.
- Enforced in omp by extensions: the delegation gate, and, for shell commands
  only, seven bridged gates (git guard, commit, PR, checks, public text, worktree,
  no agent mention). Everything else the rules call "enforced by hook" is not
  enforced here: file tools, MCP tools, `eval`, end-of-turn checks (reply cap,
  completion line, hand-back checks), and the read-size, shared-database, merge and
  per-call model gates. Follow those by hand.
- Skills are the same files Claude Code uses (`~/.omp/agent/skills`). Load one
  with `/skill:<name>` or by reading `skill://<name>`.
- Slash commands come from the same folder as Claude Code's. Commands in a
  subfolder (for example `ce/`) are not loaded by omp.
- Context docs, worktrees, delegation and reporting rules apply unchanged.

Rules that subagents must follow too are in `RULES.md`, because omp drops every
`AGENTS.md` for subagents but keeps `RULES.md`.
