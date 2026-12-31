# OMP ordinary-reply hidden-drafter default

Superseded on 2026-12-31: ordinary replies are answered directly and `reply-drafter` / `/expand` are opt-in. The host test now asserts that an ordinary prompt makes no `task` call and that an explicit draft request still saves and expands. The notes below describe the earlier default.

- `ai-code-agents/omp/APPEND_SYSTEM.md` now directs the main session to delegate every ordinary user-facing final reply, including short replies, to the blocking `reply-drafter`; native `expand`, tool-only turns and child sessions remain excluded.
- This is explicitly a soft default: direct model output may stream and no hard pre-display cap is claimed. The parent must show the host-minted bounded hand-back verbatim, including its marker, without re-drafting it; save failure must be reported without exposing the full draft.
- `ai-code-agents/omp/test/hidden-reply-host.test.mjs` exercises short and long ordinary prompts against a loopback scripted model in disposable HOME, verifies the child does not inherit the default, and verifies bare `expand` is local and retrieves the saved full draft.
- The host fixture uses only localhost and no credentials or metered providers. Its mock requires both the ordinary-replies heading and affirmative delegation language, and child-isolation checks use the current heading.
