---
name: dfwsc-recap
description: Use when the user says I'm lost, asks where are we, or asks for a recap of the current session.
---

# DFWSC Recap

Give one short card about the current session, then stop. A recap changes nothing.

## The card

About 15 lines that fit on one screen, in plain words with no jargon:

- **Trying to**: the goal.
- **Done**: mark each item "checked: how, on what revision" or "not checked".
- **In progress or blocked**: what is running or stuck, and why.
- **Need from you**: exactly one decision or next step. If nothing is needed,
  say so instead of making something up.

Write "unknown" for anything you do not know. Never fill it in or guess.
An old passing result is history, not a current check. Give the revision it ran
on, and say so if files changed since.

## Limits

- You may read this conversation and run read-only commands: `git status`,
  `git log`, `git diff --stat`, `dfwsc-stack status` if present, and
  `gh pr view` only when the task has a PR.
- Do not run tests, `dfwsc-stack verify` or `verify-worktree` (they write
  receipts), or `git fetch`.
- Do not edit or save anything, launch agents, or start the next step, even when
  it is obvious. A recap starts no new work.
- Report work already running in the background as in progress. Do not stop or
  restart it. After the card, stop and wait for the user.

`dfwsc-resume` is for a new or interrupted session: it rebuilds context and
rechecks the repository. A recap is for the current session and never saves. If
the user wants to stop or move to another session, the Need line may say "ask me
to pause this work", and no more.
