# Global OpenCode instructions

## Normal workflow

Use built-in Build for implementation and built-in Plan for read-only planning.
Work directly by default. Specialists and independent reviewers are optional:
invoke them when the user asks, a loaded skill calls for them, or project rules
require them. Do not turn every task into a delegation chain.

Keep changes scoped to the request. Preserve unrelated work and secrets.
Never bypass Git hooks, rewrite history, or push without authorization.

## Subagent invocation announcements

Before every invocation, post:

`Delegating → <exact agent name> | model: <known provider/model-id or "launcher-configured, not exposed"> | tier: <fast | standard | deep | unknown> | task: <one-line summary>`

Never guess the model or tier. If the result exposes the actual model, report it.
On a capacity failure, retry only if existing configuration supplies an approved
fallback; announce the old route, new route, and reason first. Otherwise report
the blocker. The DFWSC reviewer has no fallback route.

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
