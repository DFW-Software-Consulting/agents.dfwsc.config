---
name: dfwsc-design
description: Use when designing a substantive change to state, data shapes, interfaces, or behavior across components before implementation.
---

# DFWSC Design

Read the project's conventions and affected callers first. A narrow repair can
use a few lines in the existing plan; this method creates no mandatory document,
controller run, approval ceremony, or dependency.

1. **Sketch the caller first.** Show the API request, call site, component props,
   or CLI invocation that should work. Derive the interface from real usage.
2. **Name the shape and owner.** Show the actual type or record, invariant,
   authoritative state, permitted writers and dependent readers. Read
   [domain design](references/domain-design.md) for shared business rules.
3. **Preserve compatibility.** Describe missing fields, legacy records, old
   callers and conflicting representations. State the boundary that translates
   or rejects them. A cast or fallback is not validation.
4. **Resolve consequential choices.** Compare real alternatives when ownership
   or a public contract is uncertain. Otherwise name the fitting existing pattern;
   do not invent alternatives or a new abstraction for its own sake.
5. **Trace failure and partial effects.** Read
   [failure handling](references/failure-handling.md) for I/O, retries, restoration
   and uncertain outcomes. Identify what can commit before another step fails.
6. **Slice vertically.** Start with one observable path across the necessary
   layers, then order thin slices. Map each acceptance criterion and affected
   consumer to a concrete check, including relevant rejection and legacy cases.
7. **Name reconsideration conditions.** Say what observation would invalidate
   the design: repeated workarounds, incompatible callers, or an unmet consistency
   requirement. Return to design when one occurs; do not keep patching around it.

For user-facing changes, walk the complete journey, not just the changed
component. Update the impact analysis when new connections appear; a connection
is not permission to edit another component.

## Handoff

Give the chosen approach and reason, caller sketch, shape/legacy mapping,
ordered slices and checks, reconsideration conditions, and unresolved product
decisions. Do not implement through a consequential unknown. Use
[engineering review](references/code-standards.md) during implementation and
review. These are review criteria, not automated proof or universal style rules.

Adapted from Craft Stack / CYC Stack; see `.dfwsc/THIRD-PARTY-NOTICES.md`.
