REVISE

- **must-fix — Unassigned startup protection (D §5.3).** T-2 stores registered recipients, but no task explicitly performs both historical collision checks: current legacy recipients against past handover recipients, and current handover recipients against legacy purchases in the journal. Assign registration and startup rejection to T-7, with restart/configuration-change tests in both directions. Assign the required authorization-expiry waiting rule to T-9’s operational instructions. T-1’s configuration validation alone cannot cover persisted history.

- **must-fix — Standalone composition lacks a completion test.** T-7 says handover works without `dynamic`/`private`, but neither its completion conditions nor T-8 explicitly requires exercising that configuration. D §10 requires real-client wire coverage in this configuration. Add it for both assets, exercising actual composition, `forOffer()` dispatch, guarded transport, and restart reconciliation before accepting requests.

- **should-fix — T-4 needs an explicit regression matrix.** Existing tests passing plus sabotage of one `to` check does not establish coverage of *all* x402 EVM instances. Require matching-recipient success and mismatched-recipient rejection before external calls for each existing adapter configuration, including nonce-bound and non-bound instances; retain existing nonce-binding behavior. T-8’s cross-entry tests complement these checks.

- **should-fix — T-6 is too large for one reviewable diff.** It combines order lifecycle, payment sequencing, issuance, persistence, recovery, and fault injection. Divide it into ordered, independently tested milestones: order creation/indexing; purchase through settlement; issuance/vault persistence; recovery/complete reporting. Preserve its existing acceptance and sabotage requirements across those milestones.

- **note — Remaining coverage and ordering.** Every AC number is assigned. T-2 explicitly covers legacy store/budget replay, and T-5 explicitly preserves private-rail tests and zero paid sends. Apart from separating pure configuration checks from history-dependent startup checks, no unavoidable later-task dependency was identified: core tests can use earlier components and fakes before HTTP composition.

Reviewed the task file, requirements v2.4, design v3.1, prior review, and relevant code excerpts. No files changed; no tests run.
