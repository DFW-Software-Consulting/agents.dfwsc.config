---
name: dfwsc-frontend
description: Use when building a new page, site, application screen or visual redesign and verifying its complete desktop, mobile and keyboard journey.
---

# DFWSC Frontend

Start with what a visitor needs to decide or do, not a decorative hero. Existing
brand assets, components, data, routing and project accessibility rules win.
A narrow UI repair stays narrow and preserves the identity.

## Inventory before styling

In the existing plan or project-approved design record, identify:

- visitors, their first-visit and returning jobs;
- in-scope pages or states, records and facts they compare;
- real assets and provenance, what is known now and what is unknown;
- one task from entry through choice, validation and confirmation to return;
- loading, empty, error and retry states relevant to that task;
- checkable proof, not fabricated statistics, testimonials or availability.

For a demonstration, keep invented data identifiable and say which behavior is
local or simulated. Never imply a real booking, payment or save took place.
Do not generate images, expand the brief into more pages, or add dependencies
without the corresponding authorization.

## Choose the opening from the job

| Visitor's decision | Useful opening |
| --- | --- |
| Find an option | Search and comparable records with deciding facts |
| Buy an item | Real inventory, price, fulfillment and the next action |
| Judge a service | Inspectable work and evidence of the result |
| Evaluate software | The actual product at readable size |
| Resume work | The task, current state and relevant controls |
| Attend or join | The people, next date and practical entry information |

Choose canvas, typography, color, spacing and a distinguishing detail from the
subject and existing identity. Explain why those choices support the job.
Do not impose picture counts, link quotas, page height, or a ban on a font/color
pair. A text-led working surface need not imitate a photographic homepage.
Do not pad content or controls to satisfy a metric.

## Build and observe the connected journey

Build the first meaningful screen and its first transition together before
repeating the pattern. Follow the same selected record or criteria to the
destination, including back/return behavior. Use
[the journey checklist](references/journey-checks.md) and record the actual
observations in the project's existing evidence location or temporary artifacts.
No new permanent document is mandatory.
Keep temporary screenshots and reports outside the working tree so they do not
dirty publication verification or get committed accidentally.

Journeys that write must use local/disposable test data and sandbox providers.
A dev or preview URL does not establish isolation: confirm its database and
provider targets before creating, retrying or deleting records. Shared-data or
live-provider writes require explicit authorization for those effects. If no
isolated target is available, mark the write-dependent scenarios unverified.

Test at desktop and narrow phone widths chosen for the project, and with the
keyboard. Use the host's documented browser API and current handles. Do not
modify application CSS, layouts, build configuration or dependencies just to
instrument an audit. An optional accessibility scanner belongs in a separate
authorized harness; a scanner pass is not a complete accessibility audit.

## Handoff

Give the working entry point, observed desktop/phone renders, completed journey,
one visible design decision, placeholder/invented facts and remaining limitations.
If no browser or service is available, identify the exact unverified scenarios;
do not infer rendered quality from a build or screenshot filename.

Adapted from Craft Stack / CYC Stack; `.dfwsc/THIRD-PARTY-NOTICES.md`.
