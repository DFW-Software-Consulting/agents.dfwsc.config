---
name: dfwsc-preflight
description: Use when reviewing committed and uncommitted changes before publication, independently of shipping, and fixing only authorized findings.
---

# DFWSC Preflight

No commit, push, issue, PR, deploy or merge is authorized by this method.

1. Read project standards, scope and current status. Run
   `dfwsc-stack preflight --base <confirmed-base-ref>` for a range inventory.
   Without an explicit base the helper requires local `origin/HEAD`; do not guess
   when unset. Validate the base commit and merge-base; stop if either fails.
2. Review committed changes from that merge-base, staged/unstaged changes and
   relevant untracked files. The helper inventories, not reviews, them. Its JSON
   includes attribution diagnostics; missing optional Deck/Craft metadata remains
   unknown and does not block local preflight.
   Disclose large/binary/untracked changes and any partial review; split a large
   review into bounded passes without claiming unseen files were cleared.
3. Check project rules, leftover debug/test scaffolding, negative paths,
   authorization and indirect consumers using `dfwsc-impact`.
4. Validate findings against current code. Fix only within authorized scope,
   add regression tests for defects, then rerun focused and all declared local
   checks through `dfwsc-verify` / `verify-worktree`.
5. Report fixed, remaining, failed, skipped and unverified items, the exact range,
   files reviewed and check evidence. Failed checks never become a silent pass.

Ship may reuse this review but retains its explicit authorization and clean-HEAD
publication stamp sequence. A preflight inventory is not verification evidence.

Adaptation credit: selected Craft Stack / CYC Stack methods;
`.dfwsc/THIRD-PARTY-NOTICES.md`.
