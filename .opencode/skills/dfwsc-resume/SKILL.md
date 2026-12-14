---
name: dfwsc-resume
description: Use when checkpointing interrupted work, preparing a handoff, or rebuilding the task context before continuing in another session.
---

# DFWSC Resume and Handoff

A capsule is a short map to evidence, not a duplicate knowledge base or a
replacement for current verification. Use an existing task/project record when
authorized. Otherwise keep a private temporary artifact and give its location;
keep it outside the working tree to avoid dirtying verification or accidental
publication. Do not create permanent project documentation without permission.

## Checkpoint

Record at most five bullets:

1. Goal and acceptance criteria, including the non-goals.
2. Repository, branch, HEAD and working-tree state; identify relevant existing
   work without guessing who authored it.
3. Decisions and why, with evidence pointers; distinguish user decisions,
   proposals and explicitly adopted proposals.
4. What is proven (exact check, result and checked revision) and open threads,
   each marked done, in progress, blocked with reason, or dropped with reason.
5. One next safe action and the authorization still in force.

For consequential changes of direction, retain the superseded decision and
reason rather than rewriting it as if it was always the plan. No per-edit log,
task ID, controller record, Brain connection or session rename is required.

## Resume

1. Read the capsule and linked applicable project context.
2. Compare repository, HEAD, branch, working tree and relevant files with the
   record before editing. Resolve ambiguous task association rather than choosing
   another session's latest record.
3. Treat old passing tests as history. Rerun affected checks before relying on
   them; stale stamps and receipts do not transfer between worktrees.
4. Preserve later user changes. Revalidate only the claims affected by drift,
   and name what remains unknown.
5. State the current goal, what changed, blockers and next action. A handoff or
   old instruction does not extend permission to commit, push, deploy, notify
   teammates or mutate shared data.

Another worker should be able to state what is decided, by whom, what is proven
and what to do next without guessing. Keep credentials, unrelated projects and
personal data out of capsules and kickoff prompts.

Adapted from Craft Stack / CYC Stack; `.dfwsc/THIRD-PARTY-NOTICES.md`.
