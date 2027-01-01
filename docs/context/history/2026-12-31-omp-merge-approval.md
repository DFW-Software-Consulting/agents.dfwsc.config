# Merge approvals typed in omp

- Problem: `merge-gate.sh` could never accept an approval in omp, since the bridge has no transcript path, and merges normally run in a subagent.
- Chosen: the bridge records the phrase from omp's `input` event in memory and passes it to the gate. Rejected: reading omp session files (no field proves a person typed; a shell can append to them), a state file (same problem) and a `/merge` command (no reliable input source in its handler).
- A record counts only while its message is on the main session's current branch, so retracted and rewound messages do not approve.
- The store lives in `makeExtension`, outside the per-session factory. The host test shows a subagent on the main thread sees it (omp 19.8.15). From 9 at once omp uses worker threads, which load their own copy: kept denied, with a denial that says so (detected with `isMainThread` from `node:worker_threads`). Sharing across threads or a file was rejected.
- Nothing is recorded while `composer.predictions` is on, or when `OMPCODE` or `CLAUDECODE` is in omp's own environment (both are set in the shells omp and Claude Code start for agents).
- Limits are listed under "Approving a merge" in `ai-code-agents/omp/README.md`.
