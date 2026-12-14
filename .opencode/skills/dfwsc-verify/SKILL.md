---
name: dfwsc-verify
description: Use when verifying a DFWSC code change with project-owned checks and reporting exact pass, failure, skip, and limitation evidence.
---

# DFWSC Verification

For implementation work use `dfwsc-stack verify-worktree`: a source-bound receipt
does not require committing and never authorizes push/PR. Plain `verify` remains
clean-HEAD publication verification. Hosts without completion hooks rely on guidance.
Finalize authorized documentation before final verification; any later edit needs
fresh evidence.

Map acceptance criteria to named scenarios, affected consumers and actual checks:

| Criterion | Scenario | Command | Outcome | Limitation |
| --- | --- | --- | --- | --- |
| Required behavior | Persistence/reload, retry/error, authorization where relevant | Exact check | Executed pass/fail or not run | What remains unknown |

Separate executed results, semantic review, and agent assertions. Suite counts
do not prove an unexecuted journey. Call a failure pre-existing only after an
actual baseline run; keep new failures and baseline failures separately visible.
Never bypass configured failures to publish.

Verification must use the target project's real tooling.

## Steps

1. Read `.dfwsc/config.json` and relevant CI, package, Makefile, or project guide commands.
2. Select checks that cover the affected behavior. Start with focused tests for fast feedback.
3. Run configured broader checks before declaring implementation work complete.
4. If a command fails, distinguish a new regression from a pre-existing or environmental failure. Do not rerun unchanged failures without a reason.
5. Record the exact command, exit status, and useful failure summary.

## Output

Report:

- `Passed`: commands that completed successfully.
- `Failed`: commands and concise diagnostics.
- `Skipped`: applicable checks not run and why.
- `Unverified`: behavior requiring unavailable services, credentials, environments, or human review.

## Rules

- Never change tests or configuration only to obtain a pass.
- Focused tests do not replace broader configured checks.
- A build, typecheck, or lint pass does not prove runtime behavior.
- Do not claim a command ran when it was inferred from CI or documentation.
