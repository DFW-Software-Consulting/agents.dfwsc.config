# 2026-12-21: OMP task model-reason wording

## What
Clarified `ai-code-agents/omp/APPEND_SYSTEM.md` so `Plan` is exempt only from the `Done when:` requirement. Because `Plan` is not a small agent, it still must include a standalone `Model reason:` line containing at least four words. The file was reworded to stay within the 3025-byte limit enforced by `delegate-gate-agent-message.test.mjs`.
