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
- In omp the main session is always the orchestrator. Its `bash` is limited to a
  short list of read-only commands (`git status`, `git diff --stat`, `git log -n 5`,
  `gh pr view 5 --json state`, `ls`, ...; one short line, no redirects or expansions;
  long output must end in `| head -n N`); before any lookup or inspection, including a
  single named path, it delegates to a lookup agent. This includes
  `cfg://tools.approvalMode`, `cfg://modelRoles`, `cfg://task.perCallModel`, web URLs,
  plain-file reads, searches and quick read-only checks; batch related keys. Use
  `scout` or `sonic` for generic lookup and `cfg://` inspection, `codebase-locator` or `Explore` for
  locating/searching, and `check` only for project verification checks. If a role is unavailable, try another lookup agent; if a delegated LOOKUP is denied by a gate, report that blocker without retrying or using a fallback; a refusal of your own call means delegate it.
  It never searches directly (no `grep`/`glob` tool, no grep, find, rg or `git grep`
  in the shell, no directory reads). Its read-only `bash` allowance is a ceiling, not permission to perform lookups, and it never directly reads or uses `bash` for a lookup; it reads only worker-named result files or
  hand-backs to verify evidence; everything
  else, including tests, builds and writes, goes to a subagent.
- Enforced in omp by extensions: the delegation gate, and the Claude hook scripts
  through the hook bridge: the git-safety gates on shell commands, the worktree and
  merge gates on file edits, the read-size, shared-database, mail and
  acceptance-criteria gates, and the advisory ones (end-of-turn reply cap and
  completion line, prompt reminders, context docs at session and subagent start,
  hand-back check on a subagent's final report). Not enforced
  here: tools such as `manage_skill` and `memory_edit` that can write, the per-call
  model gate and the display condenser (`message-display-cap`). Follow those by hand.
  `eval`, `debug`, `ssh` and the write operations of `github` and `gitlab` are
  blocked; use `bash` with `git` and `gh`.
- Skills are the same files Claude Code uses (`~/.omp/agent/skills`). For each
 matching skill, the write-capable `sonic` writes its full VERBATIM
 text to a worker-named result file; the main reads it before acting. Subagents
 load matching skills directly with `/skill:<name>` or `skill://<name>`.
- Slash commands come from the same folder as Claude Code's. Commands in a
  subfolder (for example `ce/`) are not loaded by omp.
- Context docs, worktrees, delegation and reporting rules apply unchanged.

Rules that subagents must follow too are in `RULES.md`, because omp drops every
`AGENTS.md` for subagents but keeps `RULES.md`.
