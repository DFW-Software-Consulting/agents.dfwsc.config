# Engineering review

The target project's instructions, formatter, generated-file rules, domain model
and tooling take precedence. Apply these questions to the change and its affected
behavior, not to unrelated cleanup.

## Information, not narration

Keep comments that explain a constraint, rationale, compatibility requirement or
non-obvious invariant. Remove comments that merely translate the next statement,
abandoned code and debug residue introduced by the change. Preserve licenses,
tool directives and meaningful public API documentation.

`// Sort events` repeats the code. A tie-break explanation that protects stable
pagination carries information. A comment saying "intentional" cannot authorize
losing a required save or audit effect.

## Responsibility, not line counts

Find the owner of each consequential rule. Long files, nesting and repeated
syntax are investigation signals, not defects by themselves. Extract a helper
when it owns a useful decision, hides complexity or supports real reuse.
Preserve adapters, compatibility paths, layout containers and focus boundaries
that have a contract. Explicit props can be clearer than a new global store.

## Facts, not assertions

Validate external and legacy values at their actual boundary. Derive types from
the authoritative schema where possible. Moving three unsafe casts into one
variable does not make the data safe. Do not add broad `any`, blanket ignores,
invented defaults or lint suppression merely to silence diagnostics. A legitimate
suppression is narrow and explains a real tooling limitation.

## Truthful outcomes

Trace both success and a plausible rejection or failure through the real caller.
Do not convert an outage into an empty collection, report a save before commit,
or retry a write with an unknown outcome. See
[failure handling](failure-handling.md). Keep loading, loaded-empty, unavailable,
unauthorized and failed states distinguishable where consumers need them.

Use semantic controls, accessible names, keyboard operation and the project's
contrast/reflow requirements. Do not import another project's libraries, labels,
colors or state architecture as universal standards.

## Review evidence

Read the complete diff, including removed behavior and changed tests. Trace
input, ownership, mutation, output and failure; ask whether a test can detect
the promised regression rather than mirror the implementation.

Report a concrete trigger, location and consequence for each finding. Repair and
recheck, or explain why the suspected defect is not valid. No minimum finding
count, deletion quota or boilerplate acknowledgment proves quality.

Existing lint/type/test commands establish only what they actually check.
Semantic review is a separate judgment; neither a model review nor loading this
guide establishes correctness or live host enforcement.
