---
name: dfwsc-impact
description: Use when assessing affected consumers and risks before substantive changes to shared state, storage, interfaces, configuration, or concurrent behavior.
---

# DFWSC Impact

Read-only discovery does not authorize changes to every affected component.
Scale analysis to risk; a local wording edit can use two lines.

1. Read relevant context and error history, revalidating against code.
2. Describe changed behavior and the compatibility fact it depends on.
3. Trace writers and readers of data, not just imports: legacy stored records,
   wire formats and generated clients, string registrations and config,
   jobs/webhooks, other services, derived UI and simultaneous/repeated actions.
4. Separate risks from connections actually checked and cleared. Label unknowns.
5. Give every risk the cheapest meaningful check; add authorization, reload,
   retry and concurrency scenarios where relevant.

| Changed behavior | Affected consumer/connection | Risk or cleared | Evidence for safety fact | Check |
| --- | --- | --- | --- | --- |
| Compatibility boundary | Writer/reader or indirect connection | Risk, cleared, or unknown | File/line, semantic walk-through, executed test, or live observation | Exact scenario and command |

An import-only search cannot establish shared-state or interface safety. State
which categories were absent and how checked. Prefer executed regression evidence
for legacy-data boundaries; do not upgrade reasoning into an executed result.
Hand the table to implementation and verification; revisit it when checks expose
a missed consumer.

Adaptation credit: Craft Stack / CYC Stack; `.dfwsc/THIRD-PARTY-NOTICES.md`.
