---
name: dfwsc-greenlight
description: Use when the user explicitly asks to "greenlight" a plan, says "green light this", or asks to "give me a full plan / prompt for a new agent or session"; runs only when explicitly asked.
---

# DFWSC Greenlight

Turn the plan settled in this conversation into one complete prompt for a fresh
agent, save it as a handoff and reply with the line to paste. This plans and
hands over only; it builds nothing. It is not a PR readiness or merge check.

Run only when the user explicitly asks; never offer it yourself. Saving is not
approval to build, commit, push, open an issue or PR, merge or deploy.

## 1. Find the settled plan

Read this conversation. If no settled plan is visible, or a blocking decision is
still open, ask ONE clarifying question and stop. Never invent or reconstruct a
plan from the repository. Anything guessed goes under Open questions.

Check that `dfwsc-stack capabilities` lists `handoff`. If the command or
capability is missing, say so and stop; do not invent another location.

## 2. Draft the prompt

The reader has none of this conversation. Use these exact headings, in this
order, each with text ("None" when there is nothing):

1. `## Goal`: the outcome in a sentence or two.
2. `## Decisions`: each with who decided it and the date; keep the user's
   decisions apart from proposals.
3. `## Evidence`: facts checked, with the file, command or result, and the
   status of each open thread.
4. `## Steps`: ordered and concrete.
5. `## Non-goals`: what the next agent must not do.
6. `## Acceptance criteria`: observable checks, including what must stay the same.
7. `## Repo rules`: the project's worktree, branch, check and publication rules.
8. `## Open questions`: nonblocking only; the next agent asks them all in one
   round before building.
9. `## Stop point`: where the next agent stops and what it reports.
10. `## Next safe action`: the first action, with the authorization still in force.

The save command enforces only Goal, Decisions, Evidence, Non-goals, Acceptance
criteria and Next safe action. Before saving, check yourself that Steps, Repo
rules, Open questions and Stop point are present and have text.

## 3. Save

Write the draft to a file in the OS temporary folder, readable only by you (for
example one made by `mktemp`). Never put credentials or client data in it: the
command rejects recognized credentials but cannot detect client data. When edits
must be delegated, a worker writes the draft.

Run `dfwsc-stack handoff save --kind plan --name short-slug --from FILE`, then
remove the draft, also when the save is refused. If it is refused for
secret-looking text, remove the value, name where it is kept and save again;
never bypass the check.

## 4. Reply

Give the user the returned `pasteLine` as the one line to paste into the new
session.

Adapted from Craft Stack / CYC Stack; `.dfwsc/THIRD-PARTY-NOTICES.md`.
