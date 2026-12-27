---
name: dfwsc-local-ci
description: Use when explicitly running pull-request checks locally in disposable isolated resources rather than real project services.
---

# DFWSC Isolated Local CI (optional)

This is guidance, not a workflow interpreter. Read actual PR workflow triggers,
`needs`, matrices, services, env and each step before execution. Stop if Docker or
required isolation is unavailable. Identify unsupported actions; never replace a
job with an easier check while calling it equivalent.

- Use a disposable worktree outside the project at the selected branch HEAD.
  Disclose that hosted PR checks may instead run a merge-result commit.
- Maintain an exact inventory of owned worktree paths, container IDs, networks,
  volumes and allocated ports. Use unique names/labels and disposable services.
- Mount only that job workspace and owned volumes. Never mount the home directory
  or Docker socket into job containers, use privileged containers, load shell
  credentials, or reuse a real database, cache or existing stack.
- Missing secrets/services and unsupported actions yield SKIPPED or BLOCKED with
  reasons, not weakened jobs. Do not read `.env` to satisfy missing secrets.
- Cleanup only inventoried, still-owned resources. Never prune globally or remove
  by broad patterns. Use non-forced `git worktree remove` after verifying the
  disposable tree is clean; if dirty, retain it and report its exact path and
  cleanup prerequisite. Forced removal requires separate explicit permission.

Report PASS / FAIL / SKIPPED per job and step, diagnostics, head versus merge
differences, ownership inventory, cleanup outcome and any retained resources.
Only state that pre-existing resources were untouched when actually established.

Adaptation credit: Craft Stack / CYC Stack local-CI method;
`.dfwsc/THIRD-PARTY-NOTICES.md`.
