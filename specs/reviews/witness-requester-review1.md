REVISE

**must**

1. **Witness decryption can bypass Router binding.** `agents/requester/src/verify.ts:225` checks binding only when status is already `delivered_private`, but line 235 permits decryption for other terminal statuses, including `unknown` and `rejected`. After an unsuccessful attest, the saved bundle can therefore reach `payer-decrypt` without satisfying §6.3. The eventual negative verdict does not meet Q-5’s requirement to reject before decryption.  
   **Fix:** Require successful `routerBundleBound` and on-disk byte equality before *every witness decryption*. Test unsuccessful terminal statuses, missing attest data, and `attest.result = "unknown"`; assert zero decrypt calls.

2. **Verification permits a witness-to-local transport downgrade.** `agents/requester/src/verify.ts:164` selects the supplied/default transport without checking `call.execution.transport` or its witness origin. Omitting `deps.transport` for a saved witness call selects local collection and skips all witness-only Router digest checks. A local handoff result can consequently be verified under weaker rules.  
   **Fix:** Bind verification to the persisted transport and origin; refuse mismatches before collection. Preserve compatibility for legacy local calls without execution metadata. Add tests for an omitted transport, a local substitution, and a different witness origin.

3. **The supplied diff deletes an unrelated document.** `specs/ens-registration.md:1` is deleted despite being outside lane R ownership and unrelated to T4a–T4c.  
   **Fix:** Remove this deletion from the submitted patch. The deletion is present in the prompt’s diff but **not** in this checkout’s staged diff; reconcile those review artifacts before merging.

**should**

1. **Explicit refusals are retried during verification/resume.** `agents/requester/src/transport-witness.ts:272` ignores persisted `lastState: "refused:…"`. A subsequent GET returning `execution_not_found` causes another POST at line 299. For example, the existing scripted `payer_mismatch` refusal would be followed by successful admission if the test called `verify()`. The test at `tests/requester-remote/witness-transport.test.ts:135` claims terminal refusal but stops after planning.  
   **Fix:** Preserve terminal refusals through collection/resume and record an unverified outcome, or explicitly define which refusals are retryable. Extend the test through verification and assert POST/signature counters and the final verdict.

2. **`recordUnverified` bypasses verification exclusion.** `agents/requester/src/verify.ts:58` checks the ledger and writes a verdict without acquiring `verify.lock`. It can run while `verifyCall` is awaiting network or lab work, producing conflicting verdict lines; cross-process interleavings can also overwrite a verified verdict file.  
   **Fix:** Share the per-call verification lock and recheck the ledger under it. Test concurrent verification and unverified recording.

3. **Recovery before the first send differs from resume row 5.** `agents/requester/src/transport-witness.ts:261` performs GET only when `sent === true`. A crash after persisting the execution request but before persisting `sent` resumes directly with POST, whereas §6.1 specifies GET for an existing execution record.  
   **Fix:** Distinguish initial start from recovery and require GET on recovery, then POST only after authoritative `404 execution_not_found`. Add the missing crash-before-send test asserting request order.

4. **Crash coverage does not establish the claimed boundary coverage.** `tests/requester-remote/plan-call-resume.test.ts:122` injects failure while writing `call_signed`, which occurs **after** signing; it does not test the stated reservation-before-signing boundary. Artifact writes are not individually interrupted, and there is no persisted-request-before-send recovery test. Several cases also stop without asserting eventual terminal evidence.  
   **Fix:** Add explicit boundary injections, including each handover artifact write and execution persistence/signature/sent writes. Assert terminal outcomes and unchanged purchase/inbound-signature counters after repeated resume. Expand view-binding tests beyond payment ID to idempotency key, final-order digest, and origin.

5. **HTTP response size is checked after full buffering.** `agents/requester/src/transport-witness.ts:110` calls `response.arrayBuffer()` before enforcing `MAX_EXEC_VIEW_BYTES`. An oversized response can exhaust memory despite the protocol limit.  
   **Fix:** Read with a byte limit and cancel the response stream on overflow.

**nit**

None.

No issue found in reservation-before-signing ordering, purchase/inbound-signature retry prevention, unchanged policy checks, locally constructed signing text, request headers/shapes, 128-bit witness request IDs, canonical final-order hashing, or staging publication. The frozen protocol is unchanged. The two `ProofCheck` forms and D2-B refusal seam appear correct; local verdict behavior appears preserved by inspection.

Reviewed all supplied requester and test changes against the specified design, requirements, and frozen protocol. `npm run types` and staged diff whitespace checks passed. Runtime tests were not run because this session permits only filesystem reads; the tests create files and an HTTP server. No files were changed.
