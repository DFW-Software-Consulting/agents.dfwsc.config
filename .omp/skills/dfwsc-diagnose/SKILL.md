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
2. Before proposing any fix, write the error signature and search for it:
   `<error type> | <message> | <file> <function>`. In the message, replace
   personal, client and company names, emails, tokens, keys, IDs, dates, counts,
   paths, hosts and quoted values with `<x>`; keep error and status codes. Leave
   out line numbers. With no thrown error, name the symptom, normalised the same
   way. Search the error ledger; with no ledger, search project docs and git
   history. Search the parts separately too. On a match, read it and tell the
   user which fixes already failed; do not retry one unless you can say what is
   different now. With no match, say where you searched.
3. State up to three falsifiable hypotheses and their predicted observations.
4. Test one variable at a time. Record failed attempts, observations and changes
   in direction. After two disproved hypotheses recheck the symptom and boundary;
   after four, report why the approach needs reconsideration before more changes.
   A fix has failed when the symptom remains or its regression check still fails.
   Record each as "Tried and failed": what was tried, what happened, and the
   assumption behind it. It also counts as a disproved hypothesis. After two
   failed fixes, including any in a matching entry, stop: name the assumption
   they shared and a new theory before trying again.
5. Fix only a confirmed cause within authorized scope; preserve a regression test
   that fails on the original defect. No automatic source swapping or fix commits.
6. If reproduction requires unavailable data/access, continue read-only analysis
   and return the exact missing prerequisite. A suspected cause is not a fixed bug.

Write history only when authorized. Redact logs; never retain client data,
credentials, infrastructure details, or transcripts. Search for and remove only
your own temporary debug instrumentation before final checks.

## Handoff / optional error-history entry

- Signature:
- Symptom and reproduction command, actual baseline outcome:
- Confirmed cause with evidence, or suspected candidates:
- Hypotheses / experiments:
- Tried and failed (per fix): tried / happened / assumed
- Scoped fix and why it addresses the symptom:
- Regression command and executed result:
- Remaining limits / missing prerequisite / next experiment:

Keep the project ledger's own format and fit these facts into it; use this list
when there is none. Without authorization to write, give the entry in the handoff.

Adaptation credit: Craft Stack / CYC Stack and Matt Pocock's diagnosis guidance;
`.dfwsc/THIRD-PARTY-NOTICES.md`.
