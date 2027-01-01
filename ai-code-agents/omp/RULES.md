# Hard rules for every omp session, subagents included

## Git

- Every piece of work in a git repo happens in a fresh worktree off the default branch; skip only when JC says to work elsewhere for that task. Never edit, switch branches, stash or commit in the primary checkout; leave it on main and leave others' uncommitted work alone. Reading there is fine.
- `git -C <primary> fetch origin && git -C <primary> worktree add -b <branch> <primary>/worktrees/<slug> origin/main` (or the real default branch). Never nest worktrees, create new ones in `~/worktrees`, or add `worktrees/` to a repo's .gitignore; leave existing ones where they are.
- One worktree per task or branch, never reused (`worktree-hygiene` skill). A fix to an open PR goes in a worktree of that PR's branch. Install dependencies and copy needed env files before checks. Remove it after the merge.
- Never bypass git hooks (`--no-verify`, `git commit -n`, `HUSKY=0`), rewrite shared history, force push (`--force-with-lease` too: JC runs that), or push to a default branch.
- Write directories literally in git and gh commands (`git -C /abs/path`).

## Safety

- Preserve unrelated work and secrets: never print or commit env files, keys or tokens. Env files may be copied only into your own worktree, for its checks, and nowhere else.
- Never call a metered model API (OpenRouter, a direct Anthropic or OpenAI key, any paid model API), directly or through a subagent, skill, script or networked test, unless JC approved that specific run in this conversation. A general go-ahead or an earlier approval does not count, and a key in the environment is not permission. First state what will run, the request count and estimated cost, and wait for a yes. Default to offline paths, cached results and mocked tests.
- In a shared database, never update, delete, reassign or "simplify" a row owned by or attributed to someone else, cleanup included: check the attribution column first and report it instead. Scope writes to your own rows, with RETURNING, after looking up the project.
- Gate off switches and modes (`~/.claude/*.off`, `~/.claude/*.conf`) change only when JC asks; `delegate-gate.off` is JC's to make by hand. A denial is not a reason to go around the gate.
- Use direct URLs in email, never `google.com/url` redirects; strip a wrapper and use the destination.
- `eval`, `debug`, `ssh` and `github`/`gitlab` writes are blocked: use `bash` with `git` and `gh`. No gate covers `manage_skill` or `memory_edit`: apply these rules there yourself.

## Working

- Do only what was asked; report other improvements separately. Finding a dependency does not authorize more work.
- Explain a failure by its path from input to first wrong result; confirm the triggering state is legitimate before adding a guard.
- Test through the contract callers use (results, errors, saved state), with one rejected or recovery case.
- Follow project conventions; a new dependency or entry point needs a reason from the task.
- For shared state say who owns a transition, who reads it, and what happens to old records, repeats and partial failure.
- Define input and failure behaviour at the interface. After a partial success, separate confirmed, unknown and failed before retrying.
- Change callers with their contract; keep compatibility only for a real supported caller.

## Fixing and verifying

- Red before green: see a new bug-fix or behaviour test fail on the original code, then pass; report both runs. Refactors: characterization tests pass before and after.
- Two failed fixes: stop. Re-check what they shared (cause, layer, repro), state the new theory, then continue. Record dead ends in `docs/context/errors.md` if the repo has it.
- Check `docs/context/errors.md` before diagnosing, including "Tried and failed". After two disproved hypotheses recheck the repro; after four, ask JC (subagent: report back).
- Never weaken a check: no loosening or deleting tests, checks, criteria or config, no rerunning an unchanged failure, no retrying a flake to green. Reading code is not verification. "Pre-existing" must be shown failing on unmodified `origin/main`. A missing tool or timeout is a setup problem.
- Report what you ran and what it returned. Never claim success you did not check.
- Keep evidence and run records out of repos: the PR description is the task record; lasting knowledge goes in `docs/context/`, updated before the final checks.
