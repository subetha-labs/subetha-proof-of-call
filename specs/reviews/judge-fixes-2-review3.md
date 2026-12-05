REQUEST_CHANGES

- **MUST — `live/src/hire.ts:1747`:** Saved views containing `verification` bypass recalculation. A round-2 saved VERIFIED with an unclean root ending or root count mismatch remains VERIFIED. Recompute tree totals and verification when reading saved views.
- **MUST — `live/src/hire.ts:1663`:** `ledgerReservedCalls: null` makes `other` undefined and skips comparison. With an otherwise clean verdict, an unreadable/missing child ledger still yields VERIFIED. Require a readable, matching count; missing legacy fallback counts must also fail closed.

**SHOULD / NIT:** None.

The two original checks are fixed for newly computed views. The sub-worker input read exposes only the validated `ended` field, not its task secret. In-memory probes confirmed clean plain/nested hires remain VERIFIED—and reproduced the null-ledger false positive.

Reviewed badge, persistence, rendering, and related tests. `npm run types` passed; filesystem-writing tests were not run under read-only constraints.
