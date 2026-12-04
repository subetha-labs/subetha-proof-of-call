REVISE

References: **D** = `docs/credential-handover-design.md`. Statuses assess the design, not implementation.

- **A — fixed.** D:129–134 records historical handover recipients, checks both directions at startup, and defines an operational expiry gate for missing history. This addresses configuration changes bypassing the proposed recipient check (`src/adapters/inbound/x402.ts:329–352`).
- **B — fixed.** D:61,69–72,118 adds generation randomness to both facilitator identities and retains rejection of `existing`. Those identities derive from route binding and requester ID (`src/adapters/inbound/subetha-exact.ts:379–390,410–414`).
- **C — fixed for the original findings.** D:102–108 removes the nonexistent balance operation, durably binds before re-reading, records re-read failures, and postpones budget consumption until verify succeeds. D:155–156,202–204 covers both promotion/binding crash boundaries. The new separation of promotion and reservation introduces the compatibility issue below.
- **D — fixed.** D:94 moves admission ahead of digest/local rejection and explicitly returns the purchase lease on every exit; D:101 distinguishes retained vault capacity. This matches the lease contract in `src/core/dynamic-gate.ts:247–258`.
- **E — fixed.** D:197–210 reconciles derived state and artifact fields rather than the last event. Completion events preserve lifecycle state (`src/core/store.ts:493–511`).
- **F — fixed.** D:167–168 explicitly counts surviving files and bytes before admission opens, then reacquires capacity for resumable orders.

**New must-fix — specify a promotion shape compatible with existing replay.** D:102 says “the same row as dynamic promotion + `handover`,” without a reservation. Actual dynamic promotion includes a `dynamic` object (`src/core/dynamic.ts:778–782`). Existing `Budget.loadDynamic()` counts every `created` row containing that object and blocks further promotions when its reservation is missing (`src/core/budget.ts:96–114`). Store reconstruction also marks such rows `dynamicInvalid` (`src/core/store.ts:142–144,399,448,788–795`). A later `handover_budget_reserved` row does not repair either existing path. This conflicts with D:34,224’s promise that existing budget behavior remains unchanged.

Explicitly define whether handover `created` omits `dynamic` and has dedicated reconstruction, or define the necessary handover-specific exclusions. Preserve existing dynamic validation. An unreserved `created` is not inherently invalid; the specified reuse of the dynamic row is the problem.

**New should-fix — avoid acquiring the purchase lease twice on resume.** D:94–95 acquires it before dispatching to §5.5, while D:155 acquires it again. With concurrency one, a valid resumable purchase can reject itself. Specify one lease per request, reused through dispatch.

**Ordering check:** Apart from those issues, no new crash/retry window is evident: `created` resumes only before forwarding; durable `source_pending` precedes verify and becomes `unknown` on restart (`store.ts:725–749`); the durable budget append precedes settle. Settlement can precede its success row, but durable intent, binding, pending, and reservation evidence already exist. Static budget replay ignores these `created` rows (`budget.ts:227–232`).

Read-only review; no files changed or tests executed.
