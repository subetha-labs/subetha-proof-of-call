REVISE

All three round-1 **must** findings are resolved. Two **should** findings remain partly resolved, and one new ambiguity-handling issue remains.

**must**

No outstanding must findings.

- **Round-1 must 1 — Resolved.** `agents/requester/src/verify.ts:255` now requires Router binding and on-disk byte equality before every witness decryption, regardless of terminal status.
- **Round-1 must 2 — Resolved.** `agents/requester/src/verify.ts:193` rejects transport/origin mismatches before collection. Legacy calls default to local.
- **Round-1 must 3 — Resolved.** The submitted/staged changes no longer delete `specs/ens-registration.md`. The frozen protocol is unchanged.

**should**

1. **Round-1 should 3 — Partly resolved: unsigned execution-record recovery still skips GET.**  
   `agents/requester/src/transport-witness.ts:302` reads first only when `sent` or `text` exists. However, `startExecution` persists an initial `execution.json` before signing. A crash after that publication, or during signature persistence, leaves an existing record without either field; resume directly POSTs. This still differs from §6.1 row 5, although it does not repeat a purchase.  
   **Fix:** Distinguish recovery from initial start internally, and require GET for every recovered execution record. Add a test crashing after initial record publication but before signature persistence; assert GET precedes POST.

2. **Round-1 should 4 — Partly resolved: crash coverage still misses durability boundaries and terminal assertions.**  
   `tests/requester-remote/plan-call-resume.test.ts:44` implements “after” by throwing immediately after `writeSync`, before the enclosing ledger append reaches `fsync`. Thus the new reservation test establishes “bytes written before signing,” not the claimed durable-reservation boundary. Execution-signature persistence is still untested, and cases such as the published-order/digest crash and request-never-arrived recovery stop without asserting eventual terminal evidence and repeated-resume counters.  
   **Fix:** Inject after the completed durable operation, add the initial-record/signature-persistence boundaries, and carry each recoverable case through verification and repeated resume while asserting purchase, inbound-signature, and admission counters.

3. **New: unexpected HTTP statuses can trigger immediate re-signing and POST.**  
   `agents/requester/src/transport-witness.ts:257` handles `signature_expired` before checking the HTTP status. Consequently, `500 {"error":"signature_expired"}` triggers another signature and POST immediately, rather than treating the answer as ambiguous and recovering through GET. Likewise, line 288 can persist a terminal refusal from a mismatched status/code pair.  
   **Fix:** Validate error status/code pairs against `GATEWAY_ERRORS`. Only a valid `400 signature_expired` should enter the expiry retry path; unexpected combinations should remain ambiguous. Test a 500 carrying `signature_expired`, asserting no immediate second POST/signature and GET-based recovery.

Other round-1 should findings:

- **Should 1 — Resolved.** Terminal refusals persist and prevent resend in both `start` and `collect`; transient refusals recover through GET.
- **Should 2 — Resolved.** `recordUnverified` acquires `verify.lock` and rechecks the ledger under it.
- **Should 5 — Resolved.** Response bodies are streamed with a byte limit and cancellation on overflow.

**nit**

None.

No additional issue found in purchase/inbound-signature retry prevention, reservation-before-signing ordering, unchanged policy checks, locally constructed signing text, handover artifact ordering, canonical final-order hashing, staging publication, gateway/view/Router digest binding, either `ProofCheck` predicate branch, or the D2-B refusal seam. Local verdict behavior appears preserved by inspection. Request shapes, headers, signature lifetime limits, request IDs, and lane ownership otherwise conform.

Reviewed the seven requester source files, `tests/fakes.ts`, and all five `tests/requester-remote` files against the specified documents and frozen protocol. The unrelated untracked `hire.ts` was outside this review.

`npm run types` and `git diff --cached --check` passed. Runtime tests were not run because this session is filesystem-read-only and those tests create files and HTTP servers. No files were changed.
