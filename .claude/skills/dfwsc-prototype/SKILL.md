---
name: dfwsc-prototype
description: Use when explicitly asked for a throwaway prototype to answer one UI, state-model or logic design question before production implementation.
---

# DFWSC Prototype

A prototype answers a question; it is not production implementation or shipping.
Require an explicit prototype request. A request for critique, explanation or
normal feature work does not silently enter this workflow.

1. Frame one question, the decision owner, variants if useful, observable evidence
   and non-goals. Establish any time or effort budget without inventing a deadline.
2. Use a fresh isolated worktree and `prototype/<slug>` branch from the project's
   intended base. Never switch away from or modify unrelated dirty work.
3. Use synthetic/non-sensitive data and isolated services. Label fake saves,
   payments, notifications and integrations. No production mutation, deployment,
   credential acquisition or image generation without separate authorization.
4. Build only enough to test the question. For UI, show relevant desktop/phone
   and keyboard behavior; for logic, exercise decisive state/transition cases.
   Describe which shortcuts make it unsuitable for production.
5. Present the evidence and entry point. Record the question, constraints,
   tested variants, real observations and limitations in an authorized
   `PROTOTYPE.md` or temporary artifact.
6. Only the owner supplies the verdict: adopt, reject, or request another trial.
   Quote or faithfully summarize their actual decision with attribution and
   date; do not infer acceptance from silence or "looks interesting".
7. On adoption, implement properly in a separate fresh production-work branch.
   Reuse the learning, not the prototype branch: no automatic merge, cherry-pick
   or rebase of experimental code. On rejection retain the reason where authorized.

Commit or push a prototype only when explicitly requested; never open a production
PR for it automatically. Do not delete the worktree without approval. Report
unverified behavior honestly; the owner's verdict is not a test result.

Adapted from Craft Stack / CYC Stack; `.dfwsc/THIRD-PARTY-NOTICES.md`.
