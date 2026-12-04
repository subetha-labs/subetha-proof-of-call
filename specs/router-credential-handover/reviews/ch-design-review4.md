APPROVE

- **Promotion shape compatible with existing replay — fixed (design).** `docs/credential-handover-design.md:102–107` explicitly omits `dynamic`, introduces dedicated `handoverFieldsOf` reconstruction and fail-closed `handoverInvalid`, and specifies handover-based ownership and dispatch. This avoids the reservation requirement imposed by `src/core/budget.ts:96–114` and `src/core/store.ts:142–144,448`, unlike existing dynamic promotion (`src/core/dynamic.ts:778–782`). Static budget replay only consumes `budget_reserved` events (`budget.ts:227–232`).

  The dependent integration points are covered by design lines 107, 132, 195 and 227: owner-key enforcement (`orchestrator.ts:1639–1648`), dispatch (`1673–1683`), offer access (`1705–1719`), and status projection (`323–365,1701–1703`). Implementation must use the specified handover branches: these existing dynamic-dependent paths do not provide handover support automatically. Dedicated reconstruction also avoids feeding a lone top-level `upstream` into `dynamicFieldsOf`, which would mark it invalid (`store.ts:90–96`).

- **Purchase lease acquired twice on resume — fixed (design).** Design lines 94–95 acquire the lease before resume dispatch; line 159 explicitly reuses that lease and reacquires only vault capacity. Line 94 requires release on every exit. This matches the single-lease lifecycle in `src/core/dynamic-gate.ts:247–258` and removes the concurrency-one self-rejection.

**New must-fix:** None identified from the v3.1 edits.  
**New should-fix:** None.

Read-only review of the design, prior review, and cited code. No files modified; no tests run. These conclusions assess design completeness, not implemented behavior.
