---
name: dfwsc
description: Use when completing a feature, bug fix, refactor, investigation, review, or verification task in a DFWSC project through a consistent understand-change-verify-handoff workflow.
---

# DFWSC Delivery

Own the requested outcome. Use the target repository's instructions and checks rather than imposing generic conventions.

Use project-local `dfwsc-diagnose` for reported failures, `dfwsc-preflight` for
standalone pre-publication review, and `dfwsc-review-fixes` for external findings.
`dfwsc-local-ci` is optional, only for explicitly requested isolated CI execution.
Use optional `dfwsc-frontend` for new pages/redesigns and `dfwsc-resume` for
checkpoints, handoffs and interrupted work.

## Workflow

1. **Frame the outcome.** Restate the requested behavior, constraints, and observable acceptance criteria. Ask only about a consequential unknown.
2. **Understand the project.** Load the `dfwsc-context` skill. Read applicable `AGENTS.md`, project guides, affected code, tests, and current diff before editing.
3. **Assess risk.** Load `dfwsc-impact` before substantive implementation. Trace indirect consumers, legacy data and concurrency, not just imports. Treat authentication, authorization, payments, billing, migrations, destructive operations, public APIs, infrastructure, and secrets as high risk.
4. **Design and make the smallest coherent change.** Use `dfwsc-design` for substantive state, data-shape, interface or cross-component changes; keep a narrow repair proportional. Follow existing boundaries and naming. Fix root causes, preserve unrelated behavior, and avoid speculative cleanup.
5. **Prove behavior.** Add or update tests when behavior changes. A bug fix should have evidence that would fail before the fix when practical.
6. **Verify.** Load the `dfwsc-verify` skill and run the narrowest relevant checks, then the configured broader checks. These checks are delivery evidence, not the shipping stamp.
7. **Review.** For high-risk or cross-boundary changes, load `dfwsc-review` and use `dfwsc-reviewer` when available. If the reviewer is installed but cannot be launched from where you are, hand the review to your coordinator rather than skipping it. Resolve findings with evidence.
8. **Hand off.** Lead with the result. Name files changed, checks run and their status, and remaining uncertainty or manual follow-up.
9. **Ship, only when the user asks.** Load `dfwsc-ship` (`/dfwsc/ship` where command routing supports it, or "ship this").

## Rules

- Do not commit, push, deploy or publish unless the user explicitly requests it (asking to ship counts; see `dfwsc-ship`). Do not migrate shared data or mutate external services without an explicit request.
- Do not weaken tests, lint rules, authorization, or validation to make checks pass.
- Do not overwrite unrelated work or expose secrets.
- Use Docker and repository task runners when the project requires them.
- Report blockers honestly; never describe unverified work as complete.
