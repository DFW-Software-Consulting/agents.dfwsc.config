---
name: preflight
description: Self-review a change against the things CodeRabbit actually flags, fix them, then hand a clean branch to CodeRabbit. Use before pushing a branch or opening a PR, when the user says "check this before I push", "preflight this", "review before CodeRabbit sees it", "catch anything obvious first", "run my PR review before I open the PR", or asks to tidy a change up ahead of review. Works in any repo.
---

# Preflight

Catch the findings CodeRabbit is going to raise anyway, before the PR opens.

This is not a second opinion on architecture. `code-reviewer` does that, and it asks
different questions. Preflight is narrower: it walks the diff looking for the
specific, repetitive things that come back on review, fixes them, then runs one
full local review (Pass 3) and gets out of the way.

## Why this exists, and why the checklist is what it is

Since 2026-08-28 CodeRabbit reviews a PR once when it opens and skips every push
after that. A second review has to be asked for by hand (`@coderabbitai review`),
and across most repos nobody asks. So **the opening review is usually the only
review a branch will ever get**, and whatever ships in it is what ships.

That makes the state of the branch at PR-open time worth more than it used to be.

The checklist below is a practical ordering of recurring review themes, not a
statistical study. Most findings are cheap and mechanical and would otherwise cost
a full review round-trip, so start with the broadest themes and let the
repository's own review history refine the order.

## Scope: the diff, not the repo

Review **changed lines only**, plus anything that reads what changed. A preflight
that wanders into pre-existing code produces a list nobody acts on and buries the
two things that mattered.

```bash
git diff --stat $(git merge-base HEAD origin/main)..HEAD
git diff $(git merge-base HEAD origin/main)..HEAD
```

Use the repository's actual default branch ref when it is not `origin/main`.

If the diff is larger than roughly 800 lines, say so and ask whether to preflight
the whole thing or the riskiest files. Do not silently review a fraction of it.

## Pass 1: the free ones

Run these first because they are pure mechanics, they need no judgement, and they
are embarrassing to spend a review round-trip on.

- **House style rules.** Read the repo's `AGENTS.md`, `CLAUDE.md`, contributor
  guide and `.coderabbit.yaml` where present, and apply what they say. Apply only
  what is actually written down: do not invent style rules, and do not flag
  punctuation. Em dashes in particular are fine in code, comments and repo docs,
  and CodeRabbit no longer flags them.
- **Debug leftovers.** `console.log`, commented-out blocks, `.only` on a test,
  temporary timeouts, a hardcoded local URL.
- **Test hygiene.** Fake timers installed without being restored in `afterEach`
  came back repeatedly. So did tests that assert nothing.
- **Anything the repo's own linters would catch.** Run them. Do not reason about
  what they would say.
- **The Fallow gate, if the repo has one.** Look for a `fallow` workflow in
  `.github/workflows/`, a `.fallowrc*`, or a `fallow:audit` package script. It is
  a required check in some repositories and a common first-push failure, usually
  one new or edited function over the complexity limit. Run exactly what CI runs,
  against the same base.

  Read the repository's workflow or script definition to get the exact command, and
  run it with the repository's declared package manager. The gate fails only on
  findings the branch *introduced*. It also prints inherited ones, so a long list
  can still pass. Add `-- --format json` to the command and read `verdict` and
  `attribution` for the real answer, and check `introduced: true` on each finding
  to see which ones are yours. Fix a complexity finding by extracting a small helper,
  or by dropping a branch you added (a defensive `?? null` counts as one).
  Suppressing with `// fallow-ignore-next-line` is a last resort, and it needs a
  reason on the line.

## Pass 2: the recurring review themes

For each changed file, ask only what applies.

**1. Error handling and failure paths.** What happens when the call fails, the row
is missing, the parse throws? A promise with no rejection path, a `catch` that
swallows, a failure that logs and continues as though it succeeded. Trace at least
one unhappy path per new function.

**2. Guards and input validation.** Does the input get checked before it is used?
Non-finite numbers, out-of-range values, strings where an enum was meant, a
user-supplied id used without an ownership check.

**3. Null, undefined and the optional case.** The value that is usually there.
Optional chaining that hides a real bug rather than handling it. An empty array or
empty string travelling through as though it were data.

**4. Data integrity, where the change touches storage.** This is often the most
expensive category to get wrong:
   - A view over an RLS-gated table needs `WITH (security_invoker = true)`.
   - RLS is not access control on its own. Postgres checks GRANTs first.
   - PostgREST upserts cannot target partial unique indexes. Use a real `UNIQUE`.
   - Dropping a column? Search the database, not just the code. Functions, views,
     policies and triggers embed column names where no grep will find them.
   - Migrations must be idempotent, and one logical change per PR.

Then, if the diff touches them:

- **Secrets and config.** A key in a command-line argument, in a committed file,
  or logged. A new env var that is read but never documented or added to the
  deploy scope.
- **Dates and timezones.** Naive local time where UTC was meant; a date compared
  as a string.
- **Auth and permissions.** A new route or query that does not scope to the
  caller. Service-role credentials reachable from frontend code.
- **Pagination and limits.** An API call with a default page size treated as the
  complete set. This one is quiet: it works on small data and is wrong later.

## Pass 3: the full review

Run the `pr-review` skill in local mode on the same merge-base diff:
`pr-review --local` (base `origin/main`, or the base you used above). It applies
the standard review checklist and returns a report of findings, a remediation plan
and what works well. In local mode it never posts anything to GitHub.

If `pr-review` is not installed, apply the same six priorities yourself, in order:

1. Correctness: edge cases, null/undefined handling, off-by-one errors, races.
2. Data safety: unsafe migrations or destructive SQL, multi-step writes without a
   transaction.
3. Security: injection, missing authn/authz on new routes, unvalidated input, XSS.
4. Performance: N+1 behaviour, new unindexed queries, unbounded lists.
5. Error handling: swallowed errors, leaking internals.
6. Test gaps on changed critical paths.

Only report findings verified against the diff. No speculative findings, no
linter nits.

Handle the findings like the other passes: fix the finding, not the file. Anything
you deliberately leave goes in the "left, with reason" list in the hand-off.

## Pass 4: confirm it runs

Findings are worthless if the branch is broken. Run what the repo actually gates on,
not a proxy for it. Run the repository's own documented typecheck, build, test and
lint commands. Take them from the repository's README, contributor guide, package
scripts, build config or CI workflow. If the repository defines separate typecheck
and build commands, run both; a green check for one is not evidence for the other.

Include the repo's other required checks when they can run locally: any Fallow
audit from Pass 1, migration linters or schema checks, and the test suite. A local
pre-commit hook is not a substitute. Hooks often scope to staged files or get
skipped with `--no-verify`, so run the checks yourself. If no check command is
documented, inspect the repository's own config and CI files to find the exact
one rather than inventing a command. Re-run the checks after the Pass 3 fixes,
since those can break what passed before.

See `verification-before-completion`: evidence before assertions.

## Then hand off

Fix what you found, commit, push, open the PR. CodeRabbit's opening review then
lands on a branch that has already had the cheap stuff taken out of it.

Report what you fixed and, separately, **anything you found but deliberately left**,
with the reason. A finding you chose not to act on is useful to the reviewer; a
finding you quietly dropped is not.

## What this does not do

- **It does not replace CodeRabbit.** It makes CodeRabbit's one review count.
  Never skip the PR, and never tell the user a preflight means the change is
  reviewed.
- **The local review never posts to GitHub.** It reports back to you, in the
  session. Nothing is commented on or amended on any PR.
- **It does not gate the merge.** If the user wants to push with findings
  outstanding, that is their call. Say what is outstanding and push.
- **It does not touch schema.** Migrations still need explicit human review before
  `mcp__supabase__apply_migration`. Flagging a problem in a migration is in scope;
  applying one is not.
- **It does not rewrite the whole file.** Fix the finding. A preflight that returns
  a large refactor costs more review time than it saved.

## When it is worth skipping

A one-line copy change, a docs typo, a revert. Preflight earns its keep on a diff
with logic in it. Say you are skipping it and why, rather than running it for form.
