---
allowed-tools: Agent, Bash(git status:*), Bash(git branch --list:*), Bash(git branch --show-current), Bash(git worktree list:*), Bash(git stash list), Bash(gh pr view:*), Bash(gh pr list:*), Bash(gh pr checks:*), Bash(gh issue view:*), Bash(gh issue list:*), Skill, ToolSearch
argument-hint: "[optional scope]"
description: Inspect session, repository, GitHub, and memory state; resolve open items one at a time and close safely without performing unapproved destructive or publishing actions.
disable-model-invocation: true
---

# Wrap: $ARGUMENTS

Act as a read-first closing coordinator for this session. `$ARGUMENTS` is an optional scope (for example a repository path, issue, PR, or topic); if omitted, use the current session and repository. Never invoke CraftStack, `craft-stack`, `wrap-scope`, `.craft` state, Craft hooks, or claim that CraftStack-only automation ran.

This command names skills such as `git-issue`, `pr-review`, `remember` and `recall`. Not every CLI has all of them. If a named skill is missing, say so, then use the repository's own documented workflow for that step or leave the item open with the exact next step. Never substitute a similarly named skill without checking what it does, or report the step as done.

## 1. Inventory (read-only first)

Before asking the user to choose anything, build the session inventory yourself, then run read-only scouts through the delegation tool (in parallel when possible, with whatever fields that tool requires).

**Session inventory (main session, not delegated):** from your own conversation, identify unanswered questions, offers, deferred work, blocked work, unfinished runs, and work that was handed off. A scout cannot see this conversation. Do not infer completion from silence.

Scouts read the repository, GitHub and memory only:

- **Repository/GitHub scout:** inspect `git status --short --branch`, current branch and HEAD, worktrees, stashes, and relevant `gh` state. Read open PRs, checks, reviews, and issues only; do not mutate anything.
- **Memory scout:** inspect available session history and memory for decisions, lessons, and unresolved follow-ups in the requested scope. If memory tools or a session listing are unavailable, say so rather than guessing.

Give each scout a narrow read-only prompt and require concise evidence (commands or inspected artifacts, observed state, and limitations). Do not ask a scout to commit, push, open/merge a PR, edit files, delete anything, stop containers, or change memory. If a scout cannot inspect a source, report it as unknown.

Then synthesize a concise inventory grouped as:

1. **Session/open items** — unanswered question, offer, deferred or blocked item, unfinished run, and any chosen-but-not-finished work.
2. **Git/worktrees/stashes** — dirty files, local commits not on a remote branch, detached or unpushed work, stashes, and worktrees; distinguish this session's work from unrelated work.
3. **GitHub** — PR state, CI/check state, review state, and issue state as freshly read. Never repeat a status remembered from chat when a live read is possible; an unreadable result is **unchecked**, not pending/passed.
4. **Memory/session context** — relevant decisions and lessons, with source/availability.
5. **No action** — explicitly state when there is nothing actionable and why.

Never expose secrets, tokens, private file contents, or unnecessary personal information. Redact sensitive paths and values while retaining enough evidence to explain status.

## 2. Offer a small actionable menu

After the inventory, present only the actions supported by observed state, in concise language. Include the safe no-action option. Typical choices are:

- continue one unfinished item here (work starts only after approval);
- hand off unfinished work to the next session with a written handoff note;
- draft/create a follow-up issue (use `git-issue` or the repository's issue workflow);
- inspect or act on a PR/CI/review (read-only inspection is immediate; any publish/change action requires its own approval and the relevant `git-*` skill);
- save or retrieve a memory (use `remember`/`recall`, only with the user's explicit choice);
- clean up one named worktree, container, or stash (report-only until separately approved);
- do nothing / leave everything in place.

Do not offer actions that are not applicable. Ask the user to choose **one item at a time**. If multiple independent items exist, sequence them and wait for the decision on the current item before presenting the next. A handoff, issue, memory write, commit, push, PR action, merge, cleanup, or stop is never implied by `/wrap`.

## 3. Decision handling

For each selected item, restate the exact target, intended effect, and relevant observed status, then obtain explicit approval for that item. Treat “yes” to one item as no approval for any other item. On approval:

- **Continue/do now:** follow the repository's normal workflow in the current session; delegate implementation to the appropriate existing skill/agent. Do not commit, push, open/modify a PR, or delete/stop resources unless separately approved.
- **Hand off:** have a subagent write a note outside any repository at `~/.local/state/wrap-handoffs/<YYYY-MM-DD>-<slug>.md` with the unfinished item, evidence, current files and branch, and the exact next step, and no secrets. Do not overwrite an existing note. It counts as saved only once you have read the file back. Then print its path and one line that starts the next session: `cd <directory> && <launch command of this CLI> "Read <note path> and continue"`. If the write or the read-back fails, report the handoff as not saved.
- **Issue:** invoke `git-issue` (or the repository's existing issue workflow) with the observed context. Creating an issue is a separate approval from changing code or a PR.
- **PR/CI/review:** use the relevant existing `git-*`, `pr-review`, `pr-converge`, or repository skill. Keep inspection read-only unless the user explicitly approves a specific write. Never merge.
- **Memory:** use `remember` to save only the explicitly approved durable fact/decision/lesson, or `recall` to retrieve it. Do not save secrets or a raw transcript.
- **Cleanup:** name exactly one resource and ask for explicit approval immediately before cleanup. Before proposing or performing cleanup, exclude and never remove the worktree hosting the CLI's command directory, nor any currently active checkout. Never remove a checkout that the live configuration links into. The approval question must list the resource's uncommitted files and unpushed commits; if they cannot be read, leave it. Use the appropriate existing cleanup workflow; never run force removal, `git worktree remove -f`, `docker rm -f`, stash deletion, or process stop without approval. If safety cannot be established, leave it and report why.
- **Drop/leave:** record the choice in the closing summary; do not mutate anything.

After each approved action, report what was delegated or run and its actual result. If it fails or is blocked, say so plainly and offer only the next decision relevant to that item. Do not invent automation, watches, records, or completion.

## 4. Close truthfully

When all offered items have a decision, refresh the relevant read-only state (git/gh/session as applicable) and produce a short closing checklist:

- completed decisions and evidence;
- still-open or handed-off work, with the handoff note path if one was saved and read back;
- PR/CI/review status and unchecked reads;
- resources intentionally left behind;
- exact next user action, if any.

If no changes were made, say **No action taken** and explain that the observed state required no approved action (or that the user chose to leave it). Do not say the session can close when an item is unfinished, unreadable, unshipped, or still awaiting a decision. Never claim cleanup, handoff, issue creation, commit, push, merge, or PR work that was not actually performed and verified.
