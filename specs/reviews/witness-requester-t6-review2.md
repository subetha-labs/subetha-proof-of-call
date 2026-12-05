REVISE

**Round-1 findings**

| Finding | Status | Assessment |
|---|---|---|
| Must 1: reconcile pending seqs before polling | Resolved | Persisted unfinished seqs are resumed first; lost-ack tests cover `done` and another seq. |
| Must 2: independently derive audit validity | Partly resolved | Fresh validity and flag comparisons are implemented; saved-record identity validation remains incomplete (below). |
| Must 3: full Router predicate | Resolved | Full predicate, purchase binding, witness attest binding and parsed release checks are present. |
| Must 4: fresh plaintext for quotes | Resolved | Quote matching uses freshly decrypted bytes and derived validity. |
| Must 5: recompute supplied digests | Partly resolved | Hire is fixed; audit still falls back to stored digests when text is missing. |
| Must 6: call-number assertion under lock | Resolved | Assertion precedes reservation, quotes, signing and purchase; regression test checks zero activity. |
| Should: damaged evidence reporting | Partly resolved | Decryption errors and malformed answers are handled; malformed call/hire records can still abort auditing. |
| Should: adversarial coverage | Partly resolved | Important tests were added; remaining cases are identified below. |
| Nit | None | — |

**must**

1. **Missing supplied text can still produce a valid audited signature.**  
   `agents/requester/src/audit.ts:155–159,208–211`  
   Deleting `supplied[i].text` leaves its old `textSha256` in the reconstructed transcript. `consistent` becomes false, but signature verification ignores it, so the audit reports `answerSignatureValid: true` against a transcript it could not reconstruct. This is the remaining round-1 must 5 issue.  
   **Fix:** never substitute a stored digest for missing text. Mark the transcript unverifiable and the answer signature invalid when required text is absent; compare that result with saved validity. Add a missing-text test.

2. **Expired acceptance is accepted before spending. — New**  
   `agents/requester/src/hire.ts:280–293`  
   Acceptance validity checks the signature but never checks `hire.expiresAtMs` against the current time. A delayed `accept_task` response—or retry of persisted input whose acceptance expired—can authenticate and proceed to quotes and payment while the mandate remains valid. This violates requirements K-3.  
   **Fix:** enforce expiry when accepting a newly received acceptance, before persisting it as valid or beginning planning. Add delayed-response and expired-input retry tests asserting zero quotes, signatures and purchases. Already accepted hires need separate resume semantics; acceptance expiry should not prevent recovery of paid calls.

3. **Deleting the stored proof check is silently repaired by the audit. — New**  
   `agents/requester/src/audit.ts:140–144`  
   Removing `proofCheck` from an otherwise verified verdict produces no disagreement: the audit synthesizes `{by:"requester", verifiedBundleBeforeDecrypt:true}`. Section 6.5 requires checking the **stored** proof check, so missing evidence must not be replaced with a successful assertion.  
   **Fix:** report missing or malformed expected `proofCheck` and validate the actual stored value. Keep independently derived proof validity separate. Add a deletion test.

4. **Saved verdict identity mismatches are not reported. — New**  
   `agents/requester/src/audit.ts:86–96`  
   The saved verdict is reduced to its boolean without validating its `callNumber`, `orderId` or `paymentId`; the ledger verdict is selected by call number alone. Changing only a verified verdict’s `orderId` can therefore leave the audit reporting zero disagreements, although normal `recordedCalls()` rejects that verdict.  
   **Fix:** validate saved verdict identifiers against the reservation and call record, and ledger verdict order IDs against the reservation. Report mismatches independently of the validity booleans. Add identifier-mutation tests.

**should**

1. **Validate damaged records before dereferencing them.**  
   `agents/requester/src/audit.ts:91–104,189–201`  
   A version-tagged `call.json` missing `api` or `tls` throws at line 104. A version-tagged hire missing `worker` or `supplied` likewise throws outside the existing catches. One damaged record prevents the report and remaining calls from being audited.  
   **Fix:** validate record structure and isolate per-call/hire failures into explicit report entries. Test malformed nested fields and verify other calls still appear in the report.

2. **Complete recovery and corruption coverage.**  
   `tests/requester-remote/hire.test.ts:239–409`  
   Dedicated recovery tests for `received`, `refused` and `call_ended` remain absent, as do missing-verdict and malformed-record tests.  
   **Fix:** add those cases alongside the regressions above; assert purchase counts, persisted payload equality, and explicit audit disagreements.

**nit**

- None.

**No issue found:** duplicate-purchase prevention in the reviewed seq paths; persistence of `planning` before planning and complete `supplying` payloads before sending; byte-for-byte payload reuse; pre-reservation failures retaining no reserved call number; known-seq conflicts and request-counter handling; `task_closed` not recording acknowledgement. Acceptance and answer recovery use the resolved address, and worker verification does not change call verdicts or quote rules.

The audit contains no Router/worker network calls or ledger appends. Temporary key copies are beneath a private directory and removed in `finally`. MCP aliases, status persistence and the requested script introduce no additional issue identified here. Deferred lane-W integration is understood.

Reviewed all nine changed files and supporting specification/protocol/planner/verdict code. No files changed. `npm run types` passed. Targeted tests could not start because the read-only sandbox rejected Vitest’s temporary configuration write (`EPERM`).
