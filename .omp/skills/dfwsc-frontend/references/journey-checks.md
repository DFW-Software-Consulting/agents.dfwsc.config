# Rendered journey checks

Choose checks relevant to the requested surface. Existing project conformance
requirements take precedence; WCAG 2.2 AA is a useful target where none is stated,
not a certification produced by this checklist.
Use isolated test data and sandbox providers for write/retry scenarios. Confirm
the actual backing services; preview environments may share production data.
Without explicit permission for live/shared effects, unavailable isolation means
unverified, not permission to exercise a real write.

| Scenario | Observe | Evidence |
| --- | --- | --- |
| Entry, desktop and phone | Deciding material and main action remain readable; no accidental overflow or lost image subject | Width, route, render and observed state |
| Primary action | Correct record/criteria reach the next state; confirmation matches the actual committed result | Named action and resulting identity/state |
| Keyboard | Logical order, visible focus, named semantic controls; dialog focus and return focus work | Actual navigation, activation and dismissal |
| Validation/error/retry | Error is discoverable; input survives where appropriate; retry does not duplicate effects | Trigger, response, retained input and persistence |
| Empty/loading | Loaded-empty differs from not loaded; no invented data or false successful save | Actual empty and delayed response |
| Reload/back/return | Required state persists or resets by contract; history and focus remain usable | Reload/back sequence and resulting state |
| Permission/session change | Server-owned authorization still holds; stale UI cannot authorize a write | Relevant signed-out/other-resource test |
| Access and reflow | Labels, names, informative/decorative image alternatives, contrast, target spacing and zoom/reflow | Automated candidates plus manual observations |
| Motion | Reduced-motion preference respected where applicable | Actual preference and observed behavior |

For repeated cards or rows, compare the facts in consistent units/positions.
Numbers, status and unknown values must reflect real data. Do not hide a failing
control from assistive technology to satisfy a scan.

For each result distinguish executed pass, executed failure, not applicable with
reason, and unverified with the missing prerequisite. Keep screenshots and scanner
reports separate from claims about persistence, server authorization and task
completion. Avoid sensitive customer records in captures.
