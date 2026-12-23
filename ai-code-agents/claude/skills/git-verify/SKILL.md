---
name: git-verify
description: Use when asked to verify that the current commit passes the project's checks (typecheck, lint, test) and record the result before pushing. Runs run-checks.sh once and reports; never fixes anything.
---

# Git Verify

One job: prove the current commit passes the project's checks and record the stamp.

## Inputs

- The worktree path.
- Optional `build: true` to include the build script.

## Procedure

1. Run `~/.claude/local-hooks/run-checks.sh --dir <path>` (add `--build` when asked) exactly once. Read the JSON it prints.
2. Do not edit code, do not fix failures, do not retry, do not commit.
3. Get the branch with `git -C <path> branch --show-current`, and `pushed` and `push_ahead` from `~/.claude/local-hooks/git-facts.sh --dir <path>`.

The script refuses to run on a dirty tree (modified tracked files, or untracked files that are not gitignored) because checks must describe the commit, not uncommitted edits.

## Output

Return exactly this envelope and nothing else of substance:

```json
{"skill":"git-verify","status":"ok","branch":"<branch>","head":"<sha>","blocked_by":[],"result":{"head":"<sha>","stamp":"<path>","status":"passed","results":[{"cmd":"...","exit":0,"tail":"..."}]},"next":["git-push"]}
```

- `status` is `ok` when the script reports `passed` or `none_detected`. `next` is `["git-push"]` when the branch is not pushed or `push_ahead` is above 0, otherwise `["git-pr"]`. `next` is a hint; the router decides.
- `status` is `blocked` when it reports `failed`: `blocked_by` is `["checks-failed"]`, the failing commands are the entries of `result.results` with a non-zero `exit`, and `next` is `[]`.
- `status` is `blocked` when it reports `dirty` or `dirty_after`: `blocked_by` is `["dirty-tree"]`, `next` is `[]`, and say to commit, gitignore or remove the listed paths and run again. For `dirty_after`, report whichever the script gave: the paths, or the old and new head (when a check moved HEAD).
- `status` is `blocked` when it reports `error` (exit 2): `blocked_by` is `["error"]`, `next` is `[]`, and include the script's message.

## Notes

- The stamp is tied to the commit. Any new commit or amend needs a new run.
- Untracked files that are not gitignored count as dirty, before and after the run.
- A repo opts into explicit checks with a `.claude/git-checks` file (one shell command per line, `#` comments allowed). Without it, checks come from `package.json` scripts. A file whose only non-comment line is `none` opts the repo out. A linked worktree without that file uses the main checkout's.
- In a Craft Stack project, when Craft already passed every command on this exact source, none is run again: each result has `reused` with the run and receipt. Say so in the report. `CLAUDE_CHECKS_REUSE=0` runs everything.
- The commands in that file or in `package.json` run as-is from the repository. Only use this skill on repositories the user trusts.
- Gitignored files (dependencies, build output, local env files) are still visible to the checks, so a pass means "passes on this machine at this commit".
- A check that hides its own edits from git (for example with `git update-index --assume-unchanged`) is not detected.
