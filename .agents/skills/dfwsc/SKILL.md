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
checkpoints, handoffs and interrupted work, and `dfwsc-greenlight` only when the
user asks to greenlight a settled plan. Use `dfwsc-recap` when the user is lost
or asks for a recap of this session.
Use `dfwsc-wrap` only when the user explicitly asks to wrap up.

## Workflow

1. **Frame the outcome.** Restate the requested behavior, constraints, and observable acceptance criteria. Ask only about a consequential unknown.
2. **Understand the project.** Load the `dfwsc-context` skill. Read applicable `AGENTS.md`, project guides, affected code, tests, and current diff before editing.
3. **Assess risk.** Load `dfwsc-impact` before substantive implementation. Trace indirect consumers, legacy data and concurrency, not just imports. Treat authentication, authorization, payments, billing, migrations, destructive operations, public APIs, infrastructure, and secrets as high risk.
4. **Design.** Use `dfwsc-design` for substantive state, data-shape, interface or cross-component changes; keep a narrow repair proportional.
5. **Challenge high-risk plans.** Only for work step 3 classed as high risk, before the first project edit: give `dfwsc-reviewer` the plan, acceptance criteria and impact table, without arguing for the plan. Ask it to attack the requirements and premise, affected consumers, and edge cases (old data, repeats, concurrency, empty input, unauthorized access); to look for gaps in the impact table, not rebuild it; to back each finding with evidence or label it hypothetical; and to list dismissed concerns with reasons. Resolve each finding, or have the user accept it, before building. If you cannot launch the reviewer from where you are, hand the challenge to your coordinator and wait. If no reviewer is available at all, do the same pass yourself, say it was not independent, and get the user's go-ahead before editing. If work proves high risk after editing began, stop and challenge first.
6. **Make the smallest coherent change.** Follow existing boundaries and naming. Fix root causes, preserve unrelated behavior, and avoid speculative cleanup.
7. **Prove behavior.** Add or update tests when behavior changes. A bug fix should have evidence that would fail before the fix when practical.
8. **Verify.** Load the `dfwsc-verify` skill and run the narrowest relevant checks, then the configured broader checks. These checks are delivery evidence, not the shipping stamp.
9. **Review.** For high-risk or cross-boundary changes, load `dfwsc-review` and use `dfwsc-reviewer` when available. If the reviewer is installed but cannot be launched from where you are, hand the review to your coordinator rather than skipping it. Resolve findings with evidence.
10. **Hand off.** Lead with the result. Name files changed, checks run and their status, and remaining uncertainty or manual follow-up.
11. **Ship, only when the user asks.** Load `dfwsc-ship` (`/dfwsc/ship` where command routing supports it, or "ship this").

## Corrections

When the user says the result is wrong ("that's not it"), before editing again:

1. Quote what they said was wrong.
2. Name the acceptance criterion that was missing or misread, as something you can observe, and add it to the list. Keep the earlier criteria unless the user drops them.
3. Fix it, then recheck the new and earlier criteria. The next handoff shows the result for each.

After two misses on the same point, stop and ask one focused question instead of guessing again.
A correction does not widen the scope beyond what the user asked for, or grant new permission.
If the fix changes a challenged high-risk plan, challenge the changed part first.

## Rules

- Do not commit, push, deploy or publish unless the user explicitly requests it (asking to ship counts; see `dfwsc-ship`). Do not migrate shared data or mutate external services without an explicit request.
- Do not weaken tests, lint rules, authorization, or validation to make checks pass.
- Do not overwrite unrelated work or expose secrets.
- Use Docker and repository task runners when the project requires them.
- Report blockers honestly; never describe unverified work as complete.
