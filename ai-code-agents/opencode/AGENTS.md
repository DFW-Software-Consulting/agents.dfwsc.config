# Global OpenCode instructions

## Delegation mode

The primary session (Build) is the coordinator: it plans, delegates, reviews, and
reports. It does not edit files or write through the shell; the delegate-gate
plugin blocks that, and subagents are never blocked. Built-in Plan stays
read-only planning.

- Send every edit, build, test run, search, and research task to a subagent
  (usually `executor`; `explore`/`codebase-locator` to find things, `check` to run
  checks). Run independent units in parallel.
- A brief is self-contained: goal, files or paths, constraints, what is out of
  scope, and what "done" means (the check that proves it). Ask for a short report.
- Do not set a model on a subagent call. The model-router plugin picks it by
  family (ChatGPT, then OpenCode Go, then Claude). Reviewers stay on Claude.
- Treat a subagent's report as evidence to check, not as completion.
- On a capacity failure (usage limit), re-dispatch the same task once. The router
  has recorded the exhausted family and picks the next one. If it fails again,
  report the blocker.

Keep changes scoped to the request. Preserve unrelated work and secrets.
Never bypass Git hooks, rewrite history, or push without authorization.

## Project startup context

At the start of work in a project, consult the applicable `AGENTS.md` files
(`CLAUDE.md` only as a fallback under
[OpenCode's discovery rules](https://opencode.ai/docs/instructions/)).

Derive `<project-key>` from the actual absolute project directory or repository
root using Claude's path-to-key convention, accounting for the current nested
project rather than assuming the outer workspace. Look for the matching index at:

- `~/.claude/projects/<project-key>/memory/MEMORY.md`
- `~/.claude-personal/projects/<project-key>/memory/MEMORY.md`

Read only the indexes that exist and their relevant linked memory files. Stay
within the matching project's memory, resolve symlinks to avoid duplicate reads,
and skip missing files without creating them.

## Subagent invocation announcements

Before every invocation, post:

`Delegating → <exact agent name> | model: <known provider/model-id, "router-selected", or "launcher-configured, not exposed"> | tier: <fast | standard | deep | unknown> | task: <one-line summary>`

Never guess the model or tier. If the result exposes the actual model, report it.
Announce a re-dispatch after a capacity failure with the reason. The DFWSC
reviewer has no fallback route.

## Git worktrees

Create git worktrees inside the project's own repo, at `<primary checkout>/worktrees/<slug>`, branched from the remote default branch. Never nest a worktree inside another worktree, and never create new ones in `~/worktrees`. `worktrees/` is ignored through the global git ignore, so do not add it to a repo's .gitignore. Leave existing worktrees where they are.

## DFWSC workflow gates

Before implementation, verification, review, or shipping in a repository, run:

`node ~/.config/opencode/tools/dfwsc-workflow-state.mjs --cwd "<absolute repository directory>" --operation <deliver|review|ship>`

Use `deliver` for implementation/verification, `review` for review, and `ship`
for push/PR work. You may run this directly or use `check`. Quote every path.
Pass `--cli "<absolute path>"` only for a trusted preinstalled stack CLI outside
the inspected project. Never install or fetch the CLI to bypass a missing gate.

- `generic`: follow the repository's normal workflow.
- `dfwsc`: load the project's `dfwsc` and `dfwsc-context` skills. Its DFWSC
  delivery, review, verification, and shipping rules take precedence over generic
  workflow defaults, subject to stronger safety controls.
- `blocked`: stop that operation and report the reasons and fixes verbatim.
  Never fall back to the generic workflow. Only operations explicitly marked
  available in `capabilities` may proceed.

### Independent review and verification

Invoke the project's `dfwsc-reviewer` only after a `review` or `ship` preflight
returns `dfwsc`; never invoke the inert global placeholder in a generic project.
Do not pass a model override or substitute another reviewer on failure.

Review is primary-agent owned. For high-risk or cross-boundary changes (configured
high-risk paths, auth, payments, billing, migrations, secrets, infrastructure,
destructive operations, public APIs), supply the independent reviewer with the
acceptance criteria, affected paths, and read-only diff evidence, without
implementation advocacy. Validate findings, fix in-scope problems, and rerun
affected checks. Stop after two fix rounds and report anything remaining.

Follow `dfwsc-verify` for configured verification commands. Passing checks are not
a shipping stamp. Only the trusted `dfwsc-stack verify` command may write the
private Git verification stamp for the current HEAD; never fabricate it.

### Shipping

Only an explicit push/PR/ship request authorizes `dfwsc-ship`:

1. Confirm a non-default branch, committed work, a clean tree, and any required
   linked worktree. A dirty tree stops shipping; do not choose what to commit.
2. Independently review `<merge-base>..HEAD` as above.
3. Run `dfwsc-stack verify` after each fix commit and confirm the current stamp.
4. Perform only authorized Git/PR steps with the repository template and review
   comment. Preserve guarded push/PR gates; stale or missing stamps block them.

No ship request authorizes merging, force-pushing, default-branch pushes,
deploying, shared-data changes, or committing unrelated work. Generic workflow
LOC caps and alternate pre-push checks do not replace DFWSC gates. Pre-commit
checks and post-commit verification are distinct evidence.
