**REVISE**

- **MUST — `packages/protocol/src/delegated.ts:623,639,702,746`:** Hire and call sequences are tracked independently. A call can reserve an already-bound/refused hire seq, and a hire can bind an already-reserved call seq. Cross-check both maps in both checks and replay; reject cross-kind reuse. Add tests in both directions.

- **MUST — `packages/protocol/src/delegated.ts:635,701`:** `child_ended` does not prevent further reservations: both the live check and journal replay accept new spending by an ended child. Reject reservations whose path contains an ended node; add negative tests.

- **SHOULD — `packages/protocol/src/delegated.ts:619`:** Replay compares child budgets against original parent limits, not remaining limits required by `checkHire`. A parent with 50 remaining accepts a journal binding a 60-budget child. Validate remaining total/calls at binding and test exhausted-parent histories.

- **SHOULD — `packages/protocol/src/delegated.ts:848,860`:** Unresolved results still accept arbitrary reasons. Require `reason === "child_unresolved"` and add a negative vector.

- **SHOULD — `specs/delegated-d.md:72`; `tests/delegated-protocol.test.ts:355`:** DB-7 now specifies the crash boundary, but tests only exercise reservation lookup/rejection. Add the tree-only recovery test asserting terminal `reservation_interrupted`, unchanged charges, and no planning/signing. Require matching reservation identity across journals, not merely matching `callNumber`.

- **NIT — `packages/protocol/src/delegated.ts:430`:** Stale `D-4.6` reference remains; replace with `DB-1..DB-7`.

Refusal replay, mandate digest/root binding, and shared persistence ownership are resolved. Reviewed all three requested files; no changes. **19 tests pass** using the native config loader; TypeScript checking passes.
