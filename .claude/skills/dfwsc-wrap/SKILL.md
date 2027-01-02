---
name: dfwsc-wrap
description: Use when the user asks to wrap up a finished piece of work and see what is left; runs only when the user explicitly asks to wrap up.
---

# DFWSC Wrap

Report what is left from the work, then clean up only what the user approves.
Never offer it yourself, also when the work looks finished. No task tracker is
read or updated, and this adds no new config key.

## 1. Report

The report changes nothing: no `git fetch`, no `verify`, no file or remote
writes. Anything you cannot read is "unknown", never "none" or "clean". Keep
what you checked now apart from what is unchecked or only remembered. Report:

- Finished work and how it was checked (command, result and revision). An old
  pass is history, not a current check.
- PRs with state, draft or ready (`isDraft`) and checks:
  `gh pr list --state all --head <branch>` for each branch (plain `gh pr list`
  hides merged PRs), `gh pr list --state open --limit 200` for open PRs with no
  local branch, and `gh pr view`.
- Uncommitted, untracked, stashed and unpushed work:
  `git --no-optional-locks -C <worktree> status --ignored --untracked-files=all`.
  Unpushed commits show in `git log <branch> --not --remotes`. That does not
  cover detached worktrees: check their HEAD the same way, or report it unknown.
  Stashes are shared by all worktrees: run `git reflog show refs/stash`, only
  when `git for-each-ref refs/stash` prints it.
- Worktrees and local branches: `git worktree list` (`--porcelain` shows locked
  and detached ones) and `git for-each-ref refs/heads`.
- Follow-ups from this conversation with no open issue
  (`gh issue list --search <terms>` for each).

`git log <branch> --not --remotes` reads local remote-tracking refs, which can be
stale without a fetch. Read the live remote tip with `git ls-remote <remote>`,
and for each "pushed" or "unpushed" say which one you relied on.

## This task

An item is this task's only with evidence: this session created it for this
task, the user named it as part of this task, or a loaded handoff records it as
this task's work. Show that evidence for each item. Names, age and author are
not evidence. Everything unproven goes under "Other (not touched)". With no
record at all, ask which branch or PR is the task. Never offer to clean up the
default branch or the primary checkout.

## 2. Clean up

Offer one named, approved action at a time, only for this task's items. Recheck
immediately before each action; an approval covers only that action on that
target. If the recheck differs from what was approved, stop and ask again.

Uncommitted or unpushed work is never deleted. Do not offer removal or deletion,
and say why, for a worktree or branch with a detached HEAD, a locked worktree,
one in the middle of a rebase, merge, cherry-pick or bisect, a repository with
no remote or no working `gh`, or any state that reads "unknown".

"On the remote" means a live `git ls-remote` ref is the branch tip, or contains it
(`git merge-base --is-ancestor <tip> <live-commit>`). If you do not have that
commit locally, it is unknown.

With `safety.requireLinkedWorktree` on, removal, branch deletion and push are
denied from the primary checkout; run them from a linked worktree that will
remain, and if none is allowed give the user the command. If a gate denies an
action, report it, give the user the command to run and never work around it.
Never offer pushing commits, merging, marking a pull request ready or draft,
dropping stashes or discarding changes.

### Remove a worktree

Only when it has no tracked or untracked changes and every commit is on the
remote or the tip is the head of a merged PR (`headRefOid`). Use the status
command above with `--untracked-files=all`: under a config that hides untracked
files, a plain removal deletes them. `git -C <worktree> ls-files -v` must show
no lowercase or `S` entries, because edits to those are hidden from status.

A commit made while detached and then left is lost with the worktree's HEAD
reflog, so also read `git -C <worktree> reflog show HEAD` and check each commit
in it with `git -C <worktree> for-each-ref --contains <id>`. If no ref contains
a commit, list its ID and subject (`git -C <worktree> log -1 --oneline <id>`).
Removal is not offered, unless an amend or rebase moved HEAD off it: then the
approval names each such commit and says that removing the worktree loses it for
good. An amend or rebase moved HEAD off a commit when, for any of its lines, the
line above (the next move) says `commit (amend)` or `(start): checkout`, or the
commit is an ancestor (`git merge-base --is-ancestor`) of one under a
`(start): checkout` line; anything else does not count. A reflog that is
missing, empty or unreadable is "unknown", so removal is not offered.

Also run `find <worktree> -mindepth 2 \( -name .git -o -name HEAD \)`. A clone
or worktree inside an ignored folder shows only as `!! folder/`, and removal
deletes its unsaved work. Any `.git` hit, or a `HEAD` file in a folder that also
holds `objects` and `refs` (a bare repository), means removal is not offered. A
plain removal also deletes ignored files without any warning. List what
`status --ignored` shows in the request before the user approves it: a
dependency or build folder may be one entry with its file count, but only after
checking it for env and key files, which are always listed by name; list every
other ignored file individually.

Run `git worktree remove <path>`. Never use `--force`, and never delete the
folder by hand. Removing the worktree you are working in also works, but later
commands there fail, so do it last.

### Delete a local branch

Only when the branch is not checked out anywhere (so only after its worktree is
gone) and its tip is on the remote or is the head of a merged PR, and only with
`git branch -d <branch>`. Its success is not proof the branch was merged: Git
also accepts a branch that is merged only into its upstream, or into the branch
checked out where you run it. If no allowed directory is left to run it from,
give the user the command.

A squash-merged branch may be refused. Report that. Then, only when the merged
PR's head equals the branch tip, give `git branch -D <branch>` with the expected
tip, for the user to run after they confirm it has not moved. Never run a forced
delete yourself.

### Create a GitHub issue

Show the title, body and repository, scan the draft for credentials, private
hosts and personal data, and follow the approval and read-back rules in
`dfwsc-issues`.

### Delete a merged branch on GitHub

Offer it only for this task's branch, when its PR is merged, the live remote tip
equals the merged PR's head and no open PR uses it as head or base. `<remote>`
must point to the PR's head repository. Run both open-PR checks with `-R` on the
head repository and on the base repository
(`gh pr list -R <owner>/<repo> --state open --head <branch>`, then
`--base <branch>`). Never the default or a protected branch; if you cannot tell
whether it is protected, do not offer it. Name the branch in the approval, then
recheck with `git ls-remote <remote> refs/heads/<branch>` and run
`git push <remote> --delete refs/heads/<branch>`, so a tag with the same name is
not touched. A push that lands between the recheck and the delete would be lost,
so delete right after the recheck, and report the deleted commit ID. If GitHub
already deleted it, say so.
