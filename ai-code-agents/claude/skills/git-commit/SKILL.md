---
name: git-commit
description: Use when asked to commit working-tree changes. Groups the changes, proposes the commit messages for approval, and once approved commits exactly those groups. Does not push, run checks or edit files.
---

# Git Commit

One job: turn the working-tree changes into approved commits.

## Inputs

- The worktree path (all commands run there, never in the primary checkout).
- An optional scope hint from the user ("only the docs changes").
- `approved`: absent on the first call; on the second call, the exact groups and messages the user approved.

## Procedure

1. Run `~/.claude/local-hooks/git-facts.sh --dir <path>`. If `detached` is true or `branch` is null, return `blocked` with `blocked_by: ["detached-head"]`.
2. Read `git -C <path> status --short --untracked-files=all` (files are listed individually; a plain short status shows an untracked directory as one line) and the diff of each changed file. If nothing changed, return `ok` with an empty `committed` list and `next: []`.
3. Leave out, and list in `skipped` with the reason, any `.env` file (not `.env.example`, `.env.sample`, `.env.template`), private key or certificate file (`*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_rsa*`, `id_ed25519*`) and credentials file. If every changed file was skipped, return `ok` with an empty `committed` list, the `skipped` list with reasons, and `next: []`. If a file you would commit contains conflict markers (`grep -lE '^(<<<<<<<|>>>>>>>) ' <files>`), return `blocked` with `blocked_by: ["conflict-markers"]` and the files in `result`. A hook will also check this once it is registered; do not rely on that.
4. Group the rest by coherent purpose, not by file type. A rename lists both the old and the new path in the group's `files` and is shown in the proposal as `old -> new`. Keep unrelated docs, config and code changes in separate commits. Honor the scope hint; a file you are unsure about is left out and listed under `unstaged`.
5. Write one message per group. Match the repo: if `commitlint` is true, or the last ten subjects in `git log --oneline` follow `type(scope): description`, use that form (imperative, lowercase, no period, at most 72 characters); otherwise match the recent subjects.
5a. Saved Brain task, only when the brain-task-sync skill (craft-brain plugin) is available; otherwise skip this silently (no trailer, nothing in the report). Run `brain-task.sh <path> get` from that skill's folder (if you do not know the folder, it is `~/.claude/local-hooks/../plugins/craft-brain/skills/brain-task-sync/brain-task.sh`). When it prints `task=<id>` (not `none`), every proposed message ends with the trailer `Brain-Task: <id>`, after a blank line and together with any other trailers (the saved short_id; if the saved value is a task uuid, use the uuid). When nothing is saved, add no trailer and no placeholder, and say once in the report that no Brain task is saved for this branch. Messages are otherwise unchanged. The trailer is plain text with no hostnames or addresses, so it is fine on public repositories. If the helper is missing or exits non-zero, report that in one line and continue as if nothing were saved; it is never a blocker.
6. Without `approved`: commit nothing. Return `needs_input` with the proposed groups (see Output).
7. With `approved`: for each approved group in order, stage each listed path, then commit with the same list. For a path that exists in the working tree run `git -C <path> add -- <file>`; for one that does not (a deleted file, or the old path of a rename) run `git -C <path> rm --cached --quiet --ignore-unmatch -- <file>`. Then run `git -C <path> commit -m "<its message>" -- <its files>`. A rename lists both paths, so the old path's deletion is committed with the new path. The path list keeps files that were already staged for other reasons out of the commit. Never `git add` without a path list, `git add .` or `commit -a`. Afterwards list any other staged paths (`git diff --cached --name-only`) in `left_staged`; do not unstage them.
8. Let git run the repository's own hooks on the commit; do not run husky, lint-staged or linters by hand.
9. If a commit fails, stop. Return `blocked` with `blocked_by` naming the cause and the last lines of output in `result.log_tail`: `message-rejected` when the commit-message hook (commitlint or `commit-msg`) refused the text, with a corrected `proposed_subject`; `hook-failed` for any other repository hook (pre-commit, lint-staged, tests); `hook-denied` when a safety hook refused the command itself (for example a commit in a primary checkout, or text that credits a coding agent), with its message in `result.hook_message`. Also list the paths still staged in `result.left_staged`. Do not fix the cause, retry on your own or commit later groups.

Never work around a denial; report it.

## Output

First call (no `approved`):

```json
{"skill":"git-commit","status":"needs_input","branch":"<branch>","head":"<sha>","blocked_by":[],"result":{"proposed":[{"subject":"...","body":"...","files":["..."]}],"unstaged":["..."],"skipped":[{"path":"...","reason":"..."}],"left_staged":["..."],"brain_task":"<id|null>"},"next":["git-commit"]}
```

`next` is a hint (the router decides); here it means: call again with `approved` set to the groups the user accepted, edited if they asked for changes.

After committing:

```json
{"skill":"git-commit","status":"ok","branch":"<branch>","head":"<sha>","blocked_by":[],"result":{"committed":[{"sha":"<sha>","subject":"...","files":["..."]}],"unstaged":["..."],"skipped":[{"path":"...","reason":"..."}],"left_staged":["..."],"brain_task":"<id|null>"},"next":["git-verify"]}
```

- `head` is the sha of the last commit made. `next` is `["git-verify"]` when something was committed.
- `brain_task` is the saved task id from the helper, or null when none is saved.
- On failure: `status` is `blocked`, `blocked_by` as in step 9, `result` is `{"committed":[...so far],"log_tail":"..."}`, `next` is `[]`.

## Does not

- Push, open a PR, or run the project's checks (that is `git-verify`).
- Edit, reformat or auto-fix any source file, including to satisfy a failing hook.
- Amend, rebase or rewrite earlier commits.
