VERDICT: REVISE

- **should — Counter leaks if reservation throws.** `src/core/handover.ts:1278`: `vault.reserve(paymentId)` runs after incrementing `promotionsInFlight` but before entering its `finally`. A thrown reservation error—for example, `invalid_payment_id` from a malformed ledger payment ID—permanently consumes a promotion slot until restart. **Smallest fix:** include reservation in the cleanup `try/finally`; test a throwing reservation followed by a valid purchase.

- **should — Transient double counting rejects eligible purchases.** `src/core/handover.ts:1267,1290–1294`: the store applies `created` before the awaited `journalAppend()` continuation calls `leaveFlight()`. Another purchase’s queued continuation can run between those operations. With limit 2 and one newly applied promotion, it observes store count 1 plus in-flight count 1 and incorrectly rejects. **Smallest fix:** track pending payment IDs and count only those absent from the store, or serialize admission through completion of promotion. Add a test targeting this interleaving.

Recipient-history fix passes inspection: checks precede listening, exceptions close the journal and trigger adapter cleanup, static and dynamic/private profiles are covered, and enabled-handover enforcement remains unchanged.

Reviewed the changed source/tests and supporting store, vault, ledger, and config paths. `npm run types` passed; filesystem-backed tests were not run under read-only access.
