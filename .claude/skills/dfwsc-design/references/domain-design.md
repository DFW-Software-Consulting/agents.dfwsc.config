# Domain rules and ownership

Use the smallest existing operation that can preserve the invariant. A domain
framework, class hierarchy or service layer is not required.

1. State what must remain true before and after one real operation.
2. Locate authoritative data, every permitted writer and dependent readers.
3. Keep shared policy in one inspectable owner; let callers translate its result.
4. Check successful and rejected transitions for partial mutation.
5. Preserve old callers and stored forms through explicit compatibility boundaries.

For example, booking and availability display may both need closure/capacity
precedence. One shared decision can return closed, full or available while
booking owns its write and display owns its presentation. Derive remaining
capacity from authoritative counts rather than saving another synchronized flag.
This pure decision does **not** make check-then-write atomic: concurrent booking
needs the project's transaction, conditional update or other consistency boundary.

Use a lifecycle enum when states are mutually exclusive; keep independently
meaningful facts such as archived and paid separate. Reject corrupt state rather
than clamping it into plausible values.

## Counter-cases

- Similar syntax may represent deliberately different role policies.
- A one-caller local rule can stay inline.
- Caches and read models may duplicate data deliberately; preserve invalidation,
  freshness and reconciliation. A stale display must not authorize a write.
- Legacy representations can be supported contracts, not dead code.
- Separation of responsibility need not mean separate files.

During review, show a plausible requirement change and the callers that must be
edited together before calling duplication a defect. Preserve fitting exceptions.
