REQUEST_CHANGES

- **MUST — saved bundle binding is not checked when returning a recorded verified verdict.** `agents/requester/src/verify.ts:229–231`: after a successful verification, change one byte of `bundle.json`, leaving the verdict and ledger intact. Verification still returns `verified: true, recorded: "earlier"`. For `by: "requester"`, `proofCheckFailure` ignores `decryptedBundleSha256` (`agents/requester/src/verdict.ts:86`); merely passing the digest does not validate it. Similarly, changing/removing `status.json`’s attest does not affect `routerChecksOf`. Only verified **orphans** receive the additional audit checks. Validate the saved bundle against the session digest and Router attest on the ordinary recorded-verdict path too. Add regressions with an existing ledger line for changed bundle bytes and missing/changed attest. This remains an E-7 gap.

- **SHOULD — optional payment metadata bypasses exact non-claim validation.** `agents/requester/src/verify.ts:195–196`: adding a syntactically valid `inboundPayment` to a genuine verdict permits arbitrary additional non-claim strings and an unsupported recipient-check assertion. Reconcile payment metadata with the call’s authoritative record and compare the complete list against `callNonClaims("requester-executor", payment)`.

Round-3 dispositions:

| Finding | Disposition |
|---|---|
| MUST 1: `recordUnverified` leaves plaintext | **Resolved for the authorized production call sites.** The three asynchronous paths await cleanup, including `already_decided`. |
| MUST 2: cleanup queues behind local work | **Resolved.** The queue check and queue insertion have no intervening await; contention returns `busy`. |
| MUST 3: saved-verdict validation | **Substantially resolved, but incomplete.** The reported field edits are checked; the bundle-binding gap above remains. |
| SHOULD 4: stale `verify.lock` | **Deferred, not fixed.** The comment accurately describes manual removal. E1 must distinguish assisted recovery from automatic crash recovery. |

The `#interrupted` reasoning is correct for valid records and normal crash recovery. `plan-call.ts:294–325` orders tree reservation, home reservation, then signing; execution comes later. `hire.ts:373` also rejects a signed call during interrupted repair. A session cannot have run through that legitimate state. Arbitrarily deleted/corrupted ledger history is outside that reasoning.

The contention residuals are acceptable as **deferred cleanup**, with the stated retry triggers: cleanup must not bypass session ownership or E-5. A home never used again has no recovery invocation; verifying another call is not a home sweep. These limits do not establish unconditional or immediate E-6 removal. Quarantined output is explicitly protected by E-5. An unloadable call record is an unresolved corruption/recovery case, not successful E-6 cleanup; it requires repair before cleanup can proceed.

Reviewed all changed production files and both added test files. TypeScript checking passed with `tsc --noEmit --incremental false`; no files were changed.

Could not verify runtime test results, real-kill recovery, or actual process-group cleanup in this read-only environment. The findings above are from code-path inspection.
