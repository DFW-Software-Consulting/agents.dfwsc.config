# Failures, partial effects and restoration

Match the project's result types, exceptions and reporting conventions. Add a
distinction only when the caller needs it; do not impose a new error taxonomy.

| Boundary | Contract to establish | Verification |
| --- | --- | --- |
| Read/parse | Empty data versus unavailable, invalid or unauthorized | Exercise valid empty, malformed and failed reads |
| Multiple effects | What committed, what remains pending, who recovers | Inject failure after the first committed effect |
| Retry/timeout | Failed versus unknown outcome, idempotency, attempt/deadline owner | Repeat with the same identity and conflicting input |
| Recreate/undo | Stored identity, fields, references and access metadata that must survive | Compare semantic stored records, not just the UI |

A catch returning `[]` after any read error can turn an outage into apparently
valid empty data, then overwrite real content on save. Handle only the specific
not-found condition when first-run defaults are actually the product contract.
Preserve useful diagnostic causes internally without leaking raw errors or
credentials through responses. Log at the boundary that owns reporting.

If order creation commits and email times out, retrying the whole operation can
create a duplicate order. Return the committed order and an explicit unknown
confirmation only if the product accepts that outcome. If delivery is required,
use the existing transactional intent/outbox mechanism. A stable key alone does
not prove idempotency: bind it to the committed effect and reject incompatible
reuse. Keep attempts bounded and cancellation ownership explicit. Do not add
infrastructure where the requirement does not need it.

## Recreating records

Inspect schema, writers and importers before choosing a restore payload. A UI
projection can omit valid fields or permissions. Separate client-edit allowlists
from trusted server-owned snapshots; never accept client-forged ownership or
access metadata to obtain a complete restore.

Test a valid field absent from the UI, nondefault access metadata where relevant,
and failure/retry. Compare stored semantics and references, allowing only declared
service-managed changes. Two identically lossy projections do not prove preservation.

## Legitimate exceptions

Optional telemetry can be disposable under an actual tolerated-loss contract;
required audit records are not telemetry. A catch that translates, cleans up,
rolls back or adds useful context can be necessary even if it rethrows. Local
transactions do not roll back external effects. Review both the rule and its
counter-case before making a finding.
