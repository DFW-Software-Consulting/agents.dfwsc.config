---
name: dfwsc-ship
description: Use when the user asks to ship, open a PR for, or get a finished DFWSC branch ready to merge, including review, verification, push, and a single amended PR review comment.
---

# DFWSC Ship

The canonical name is `dfwsc-ship`. Users invoke it as `/dfwsc/ship` where command routing supports it, or by saying "ship this". It is the only publication workflow; there is no separate readiness or "green light" flow.

Working-tree receipts (`dfwsc-stack verify-worktree`) are pre-commit evidence only.
They never replace the clean-HEAD publication stamp from plain `verify`.

Before hosted publication, the coordinator records the publication-bound review outcome (the reviewer itself remains read-only):
`dfwsc-stack review-record --target PATH --mode publication --verdict approved|rejected|blocked [--finding TEXT] [--reason TEXT]`.
Use `dfwsc-stack review-status --target PATH --mode publication` to consume it; only a current approved record is passing. Classify unresolved blockers as `MUST-FIX:` or `BLOCKING:` (or structured `blocking:true`/severity) and never approve while they remain. A stale, missing, failed, or unverified check receipt never becomes a passing review, and rejected/blocked outcomes remain reportable.

Take committed work on a branch to a reviewed, verified, pushed pull request. Invoking this skill is the user's explicit request to push and open or update a PR; the `dfwsc` rule against commit and push does not apply to the steps below, and nothing beyond them.

## Target

A named PR, PR URL, or branch is accepted only when it resolves to this checkout and its head SHA equals `git rev-parse HEAD`. If it resolves to another checkout, branch, or SHA, stop and hand back; never verify, push, or create a PR for that target. Otherwise, "ship this" targets only the current checkout's branch and HEAD; never infer another worktree, branch, or PR.

## Steps

0. **Preconditions.** Require a branch other than the default and committed work (and a linked worktree if the project's config sets `safety.requireLinkedWorktree`). If the tree is dirty, stop and say so; ship does not choose what to commit.
1. **Preflight.** Run `git fetch origin`, then set base = `git merge-base HEAD origin/<default>` (default branch from `gh repo view --json defaultBranchRef` or `git symbolic-ref refs/remotes/origin/HEAD`). Load `dfwsc-review` in local mode on `<base>..HEAD`. Fix in-scope MUST-FIX and SHOULD-FIX findings and commit. If any fixes were made here, they count as fix round 1.
2. **Verify.** Run `dfwsc-stack verify`. If the command is not available, stop and report not ready; never fetch it with `npx` or a package manager. It needs a clean tree and writes a stamp tied to HEAD, so run it after every fix commit. If verify cannot run (no `verification.commands` configured) or fails, stop and report not ready.
   When local review is required, run `dfwsc-stack capabilities` and require JSON `ok:true` with both `review-record` and `review-status` in `capabilities`. If the probe or either capability is missing, stop with an actionable message to use the matching checkout CLI (for example, invoke `node <checkout>/bin/dfwsc-stack.mjs ...`) rather than silently bypassing review. Once available, persist the coordinator's verdict with `review-record --mode publication`, then run a fresh `review-status --mode publication` immediately before hosted publication; only a current approved result (`passing:true`) may proceed. Missing, stale, rejected, blocked, or nonzero status blocks publication. A read-only reviewer may still return findings; only the coordinator persists the record.
3. **Already-merged guard.** Before pushing or creating a PR, run `gh pr list --head <branch> --state all --json number,state,headRefOid,mergedAt,isCrossRepository,headRepositoryOwner`. If the query fails or its output cannot be parsed (for example `gh` is unavailable or unauthenticated), stop and hand back; do not treat it as no PRs and do not push. Only entries from this repository count for this guard and for step 5 PR reuse: ignore entries where `isCrossRepository` is true or `headRepositoryOwner.login` does not equal this repository's owner. Compare each entry's `state`, `mergedAt`, and `headRefOid` with the current HEAD. If an entry is `MERGED`, has a non-null `mergedAt`, and its `headRefOid` equals the current HEAD, stop: never open a second PR for that HEAD. If any merged entry for that branch has a different `headRefOid`, stop and require a new branch before publishing; make no ancestry calculation or assumption.
4. **Push.** Run `git push -u origin <branch>`. Always use `-u` so the branch tracks its own remote branch, not the base it was cut from.
5. **Pull request.** After the guard passes, reuse the open same-repository PR for this exact branch and current HEAD (`gh pr list --head <branch> --json number,headRefOid,isCrossRepository,headRepositoryOwner`; ignore entries from other head repositories by checking `headRepositoryOwner.login` against this repository's owner); otherwise `gh pr create` using the repository's PR template.
6. **PR review.** Load `dfwsc-review` in PR mode with the PR number. It posts one comment, or amends the existing one.
7. **Fix loop.** For MUST-FIX and SHOULD-FIX findings: fix, commit, verify, push, re-run PR review (amends the same comment). A round is one batch of fixes followed by a re-review. Stop after 2 fix rounds in total and hand back what remains.
8. **Hosted readiness.** Readiness is GitHub-only; this workflow neither reads nor writes Craft Brain or project boards. Run `dfwsc-stack pr-ready --repo <owner>/<repo> --pr <n>` after the last push and current-head review. Inspect its canonical attribution record (Deck ID is supplied only with a caller-supplied `--deck-id`, which is format-checked, not verified; never infer it). Conflicting, malformed, unavailable or stale attribution is not publication authorization. If the trusted installed CLI lacks `pr-ready`, stop not ready; never fetch or install it to bypass the gate. Wait for current-head CI with a background `gh pr checks <n> --watch` when supported, then recheck readiness. Missing checks, approvals, permissions or conflicts mean not ready; report them without rerunning failures until green. CodeRabbit is project-dependent, never an assumed organization policy. Use `--coderabbit auto` by default; `required` or `off` must come from an explicit user decision or approved policy in the base commit's project instructions (read via GitHub at the PR base SHA, not the PR's edited copy). Include that source and flag in the report. Do not override policy to bypass review; absent approval capability is a blocker, not permission to change settings.
9. **Report.** Give the PR URL, head SHA, readiness result, open findings, and checks run. Keep the two-fix-round budget; do not start an unlimited converge or Stop-hook loop.

## Roles and handoffs

When the steps are split across agents, one coordinator owns the sequence and these roles stay separate. Loading this skill gives no agent powers its own permissions do not grant.

- **Coordinator:** owns the step order, launches `dfwsc-reviewer` for review, routes valid findings to an implementation worker, and counts fix rounds across every handoff.
- **Implementation worker:** makes and commits fixes for the findings it was given. It may run focused checks; those are not a stamp.
- **Check runner:** runs `dfwsc-stack verify` exactly. A different command, or another runner's passing output, never substitutes for it.
- **Git runner:** runs only the authorized Git and PR steps above. It hands review or fix needs back to the coordinator instead of launching workers or editing code.
- **PR review (step 6):** the Git runner fetches the PR metadata and diff (PR mode step 1) and returns them to the coordinator. The coordinator gives them to `dfwsc-reviewer`, which writes the findings and verdict on its own. The Git runner then posts or amends that report as written (PR mode steps 3 to 6), using only those GitHub actions. It never writes, edits, or adds findings; if the public-text scan finds something to remove, it hands the report back for redaction. The reviewer never runs commands or uses the network.
- An agent that cannot perform its step (no subagent, shell, or Git access) stops and hands back what is needed; it never skips the step or substitutes its own.
- Each handoff states the authorization in force: this skill's push and PR steps and commits for in-scope findings only. It is never permission to commit unrelated changes, merge, deploy, or change shared data.

## Verification evidence

- Checks run before a commit (focused tests, pre-commit hooks, `dfwsc-verify`) are pre-commit evidence. They never create or replace the verification stamp.
- Only `dfwsc-stack verify` on the clean, committed HEAD writes the stamp. Never write, copy, or edit a stamp by hand.
- A missing, stale, or config-changed stamp blocks push and PR creation; run verify again. A matching stamp satisfies only that gate; every other gate still applies.

## Ready

Ready means no MUST-FIX finding is open, the verify stamp matches HEAD, the branch is pushed, the PR exists, and the GitHub-only `pr-ready` gate returned `ready: true` for its current head. This workflow neither reads nor writes Craft Brain or project boards. Otherwise report not ready and list the missing evidence and open findings. Readiness is an observed snapshot, not permission to merge or proof of every possible hosting policy.

## Rules

- Never merge, never force-push, never push to the default branch.
- Never skip hooks or weaken a check to get a pass.
- If `gh` is missing, unauthenticated, or offline, stop after the last completed step and hand back.
- Do not widen scope: fix only findings in the branch's own change.
