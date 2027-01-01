---
name: git-push
description: Use when asked to push the current branch to its remote after it was committed and verified. Publishes the branch with upstream tracking and reports; never forces or retries around a failure.
---

# Git Push

One job: publish the current branch.

## Inputs

- The worktree path.
- The branch and the `head` sha expected to be pushed (from `git-commit` or `git-verify`).
- Optional remote name; when given it overrides `push_remote` from the facts.

## Procedure

1. Run `~/.claude/local-hooks/git-facts.sh --dir <path>`. If the repo has no remote, `branch` is null (detached HEAD), or `head` in the facts differs from the expected sha, return `blocked` with `blocked_by` of `["no-remote"]`, `["detached-head"]` or `["head-mismatch"]`. If `push_remote` is null (several remotes, none named origin) and no remote was given, return `blocked` with `blocked_by: ["remote-ambiguous"]` and the remote names (`git remote`) in `result`, without pushing; the caller names the remote.
2. Read `pushed`, `push_ahead` and `push_behind` from the facts. If `pushed` is true and `push_behind` is above 0, return `blocked` without pushing: `["diverged"]` when `push_ahead` is also above 0, `["behind"]` otherwise, with both counts in `result`. Say that rebasing or merging is the user's call. If `pushed` is true and both counts are 0, push nothing and return `ok` (nothing new to publish).
3. Run once `git -C <path> push -u <remote> <branch>`, where `<remote>` is the given remote or `push_remote`. `new_branch` is true when `pushed` was false in step 2.
4. If the push is rejected as non-fast-forward, return `blocked` with `blocked_by: ["diverged"]` and stop. If a hook denies it because the commit has no passing recorded code review (the message names `record-review.sh`), return `blocked` with `blocked_by: ["review-missing"]` and the message in `result.log_tail`; do not review the branch yourself, the caller gets the review from a separate reviewer and records it. If it fails for any other reason, including another hook denial or a remote hook, return `blocked` with `blocked_by: ["push-failed"]` and the last lines of output in `result.log_tail`.
5. On success, re-run `git-facts.sh` and report `push_ref` as `upstream`. When the brain-task-sync skill (craft-brain plugin) is available, read the saved Brain task with `brain-task.sh <path> get` from that skill's folder (if you do not know the folder, it is `~/.claude/local-hooks/../plugins/craft-brain/skills/brain-task-sync/brain-task.sh`); otherwise report `brain_task` as null and say nothing. Report it as `brain_task` (the id, or null when it prints `task=none`); nothing else changes. If the helper is missing or exits non-zero, report that in one line and continue as if nothing were saved; it is never a blocker.

A force push or a push to the default branch is denied by a hook; do not try to work around it. Repository pre-push hooks run inside `git push`, so do not run them yourself. The remote-tracking counts come from the last fetch, so a stale count is possible; the push itself is the final test.

## Output

```json
{"skill":"git-push","status":"ok","branch":"<branch>","head":"<sha>","blocked_by":[],"result":{"pushed_sha":"<sha>","remote":"origin","upstream":"origin/<branch>","new_branch":true,"brain_task":"<id|null>"},"next":["git-pr"]}
```

- On `blocked`, `result` holds `log_tail` (for `review-missing`, the gate's message) and, for `diverged` and `behind`, `ahead` and `behind`; `next` is `[]`. `next` is a hint; the router decides.

## Does not

- Commit, verify, open a PR or change any file.
- Force push, delete remote branches, push tags, or push anything but the current branch.
- Resolve diverged history or retry with different flags.
