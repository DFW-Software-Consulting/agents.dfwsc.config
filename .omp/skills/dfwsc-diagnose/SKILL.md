---
name: dfwsc-diagnose
description: Use when diagnosing a broken, throwing, failing, flaky or slow behavior in this project before implementing a confirmed fix.
---

# DFWSC Diagnosis

This project-local method is portable; similarly named global methods do not
replace it. Consult the project's existing error ledger (for example
`docs/context/errors.md`) and relevant history first. Preserve its format.

1. Reproduce the actual reported symptom with the smallest command/test possible.
   Record the executed baseline; for flaky behavior record attempts and rate.
2. State up to three falsifiable hypotheses and their predicted observations.
3. Test one variable at a time. Record failed attempts, observations and changes
   in direction. After two disproved hypotheses recheck the symptom and boundary;
   after four, report why the approach needs reconsideration before more changes.
4. Fix only a confirmed cause within authorized scope; preserve a regression test
   that fails on the original defect. No automatic source swapping or fix commits.
5. If reproduction requires unavailable data/access, continue read-only analysis
   and return the exact missing prerequisite. A suspected cause is not a fixed bug.

Write history only when authorized. Redact logs; never retain client data,
credentials, infrastructure details, or transcripts. Search for and remove only
your own temporary debug instrumentation before final checks.

## Handoff / optional error-history entry

- Symptom and reproduction command, actual baseline outcome:
- Confirmed cause with evidence, or suspected candidates:
- Hypotheses / experiments / failed attempts:
- Scoped fix and why it addresses the symptom:
- Regression command and executed result:
- Remaining limits / missing prerequisite / next experiment:

Adaptation credit: Craft Stack / CYC Stack and Matt Pocock's diagnosis guidance;
`.dfwsc/THIRD-PARTY-NOTICES.md`.
