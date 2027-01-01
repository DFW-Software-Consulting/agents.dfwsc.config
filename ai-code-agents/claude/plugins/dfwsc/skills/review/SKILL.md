---
name: review
description: Use when reviewing DFWSC changes, especially high-risk or cross-boundary work, for concrete correctness, security, data-contract, and verification defects.
---

# DFWSC Review

Review the final change against the user's request and the repository's own rules.
Use `${CLAUDE_PLUGIN_ROOT}/skills/design/references/code-standards.md`, `domain-design.md` and
`failure-handling.md` under that skill's references directory for relevant
ownership, compatibility and partial-effect questions. Project conventions win;
these guides are semantic review criteria, not additional automated checks.

## Modes

- **Local** (default): the steps below, reviewing the working tree or branch diff.
- **PR**: used when given a PR number. See PR mode at the end.

## Local review record handoff

The reviewer remains read-only. After collecting the verdict, findings, and reasons, the coordinator persists the local record through the installed CLI:

```text
dfwsc-stack review-record --target PATH --verdict approved|rejected|blocked [--finding TEXT] [--reason TEXT] [--mode worktree|publication]
dfwsc-stack review-status --target PATH [--mode worktree|publication]
```

Classify findings with `MUST-FIX:` or `BLOCKING:` (or structured `blocking:true`/severity) when they block approval; unresolved blockers must never be marked approved. `approved` is accepted only when the current configured verification receipt exists, all recorded checks succeeded, and no blocking/MUST-FIX finding remains. Missing, failed, unverified, or stale evidence cannot support a pass. `rejected` and `blocked` may be recorded to preserve the outcome and reasons, but `review-status` is passing only for a current approved record; otherwise it exits nonzero. The coordinator must persist after review collection, not delegate write permission to a read-only reviewer. Before invoking these commands, probe `dfwsc-stack capabilities` and require JSON `ok:true` with both `review-record` and `review-status` in `capabilities`; do not infer support from a version string.

## Local steps

1. Capture the requested outcome, acceptance criteria, and affected paths.
2. Inspect the final diff plus relevant producers, consumers, tests, schemas, and configuration.
3. For high-risk work, invoke `dfwsc-reviewer` with the criteria, affected paths, diff evidence and relevant engineering reference paths, but without implementation advocacy. If you cannot launch it (for example, you are a delegated worker), hand the request back to the coordinator with the criteria, paths, and diff range; do not skip it or substitute your own review.
4. Validate each finding against current code. Fix valid findings within scope or report why they remain.
5. Re-run checks affected by review-driven edits.

## Review priorities

1. Data loss, authorization bypass, secret exposure, payment or billing errors.
2. Incorrect state transitions, stale or conflicting sources of truth, unsafe migrations.
3. API and data-contract regressions across producers and consumers.
4. Missing error handling, concurrency failures, and operational blind spots.
5. Tests that cannot fail for the intended regression or omit important boundaries.

## Output

List findings by severity with file and line references. If none remain, state that clearly and disclose review scope and verification gaps.

## Rules

- Do not inflate style preferences into findings.
- Matching patterns is not proof of correctness.
- Reviewer provenance is not a substitute for tests or runtime evidence.

## PR mode

PR mode reports; it does not edit the repository.

When the work is split across agents, the reviewer that writes the findings is not the agent that fetches or posts. An authorized Git runner does the fetch (step 1) and the posting (steps 3 to 6) and copies the reviewer's report as written; it does not author or change findings. See `dfwsc:ship` for the full roles.

1. Fetch. Get `<owner>/<repo>` from `gh repo view --json nameWithOwner`, and pass `-R <owner>/<repo>` on every `gh` call. Run `gh pr view <n> --json title,body,files,headRefName,headRefOid` and `gh pr diff <n>`. Record headRefOid and re-fetch it after review; if it changed, re-review rather than attach a stale verdict. If `gh` is unavailable or unauthenticated (for example a sandbox without network), stop and hand back.
2. Review using the review priorities and rules above, against the PR title and body as the requested outcome. Do not run the local fix and re-check steps.
3. Write the report to a temp file. Use a new report file each run: remove any existing file at the path first (or pick a fresh name), never append to or reuse an earlier report. Before posting, confirm the file's first line is the marker and its heading is for the current PR. The first line of the body is exactly this hidden marker:

   ```text
   <!-- dfwsc-review -->
   ```

   Then:

   - a heading;
   - a 2-4 sentence assessment;
   - a verdict: `Ready to merge` when no MUST-FIX is open (SHOULD-FIX and CONSIDER may remain); `Merge after addressing must-fix items` whenever MUST-FIX is open and the fixes are local to the change; `Needs rework` when a MUST-FIX needs a redesign;
   - findings under MUST-FIX, SHOULD-FIX, and CONSIDER, each with `file:line`, the problem, and fix steps;
    - on a re-review, a `Changes since the last review` section marking each earlier finding resolved or open;
    - a final line `<!-- reviewed-head: <exact headRefOid reviewed> -->` binding this review to that commit;
    - use exactly `**Verdict:** Ready to merge` for that verdict; findings remain under their own headings.

4. Scan the body before posting. Remove private IPs, email addresses, internal hostnames (`localhost`, `.local`, `.internal`, `.lan`), and the project's `safety.publicText.blockedTerms` from `.dfwsc/config.json`; if that file is missing there are no blockedTerms. Repo paths and file names (such as `.claude/`) are not findings for this scan. The public-text gate does not see file content, so this scan is the only check.
5. Post once. In every `gh api` write call (PATCH or POST), write the `repos/<owner>/<repo>/...` endpoint as a literal endpoint with the real owner and repo substituted into the command text, not a shell variable or substitution, because command-checking hooks may deny write calls whose endpoint they cannot read. Get the login with `gh api user --jq .login`. List comments with `gh api --paginate repos/<owner>/<repo>/issues/<n>/comments` and use the numeric `id`. Match a comment whose body's first line is exactly the marker and whose `user.login` is that login; if several match, amend the newest. To amend: `gh api --method PATCH repos/<owner>/<repo>/issues/comments/<id> -F body=@<file>`. Otherwise post new: `gh api repos/<owner>/<repo>/issues/<n>/comments -F body=@<file>`, which returns the id.
6. Verify. Re-fetch that comment id and compare the body to the file, ignoring trailing whitespace. Never post a second review comment.
