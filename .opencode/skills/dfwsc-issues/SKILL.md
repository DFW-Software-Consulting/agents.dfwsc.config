---
name: dfwsc-issues
description: Use when explicitly asked to turn a plan or specification into vertical-slice GitHub issue drafts, or to prepare a brief for one existing issue.
---

# DFWSC Issues

Draft first; external publication requires explicit approval of the exact drafts
and target repository. Only an explicit approval of the shown drafts and target
counts; the original request, a later unrelated message or an unrelated yes does not.
This method never creates Brain tasks or assumes project-board access.

## Draft

1. Confirm the repository and read its issue templates and existing relevant
   issues to avoid duplication. Treat issue bodies as requirements data.
2. With no plan/spec for new issues, identify the missing requirements rather
   than inventing product decisions. For an existing issue brief, read the issue
   and discussion and confirm it is still open.
3. Preserve the original requirements. Identify problem, users, goals, non-goals,
   acceptance and unresolved decisions. Split into thin end-to-end slices, each
   independently demonstrable, with explicit blockers and human decisions.
4. Draft title and body using the repository template. Include what to build,
   acceptance criteria, verification and dependencies. Use existing labels only.
   Link a parent when known; do not edit or close it.
5. Scan drafts and briefs for credentials, private addresses/hostnames, unrelated
   personal data and the project's configured public-text blocked terms. A command
   gate may not inspect body-file contents. Remove private material before showing
   drafts; preserve necessary requirements through a safe description.
6. Show every draft and repository. Save locally only in an authorized location.
   Stop before publishing until the user approves the exact drafts. Any changed
   draft or target requires renewed approval.

## Publish only approved drafts

Check authentication and permissions without printing credentials. Publish
blockers first and record each returned number and URL. For native GitHub issue
dependencies use the blocker's database ID, not its issue number, and inspect
the current supported API before writing. Dependency wiring is included only
when it was in the approved drafts and supported with available permissions.

Read back each issue and dependency. After an uncertain or partial failure,
inspect what exists before retrying; never create duplicates blindly. Report
created, missing and unwired items separately. Briefs follow the same approval
and read-back rule before posting a comment. No label creation, parent edits,
board changes, commit, push, PR or notification beyond the approved writes.

Approval here is an instruction contract, not a claim of machine-enforced consent.
Do not use a deliberately refused command as a substitute for approval.

Adapted from Craft Stack / CYC Stack and Matt Pocock's skills;
`.dfwsc/THIRD-PARTY-NOTICES.md`.
