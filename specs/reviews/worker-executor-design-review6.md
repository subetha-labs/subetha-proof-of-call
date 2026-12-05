REQUEST_CHANGES

WX-1 and WX-2a support **PASS for the recorded experimental scope**. Revision 6 and the matching task edits need one blocking correction.

1. **MUST — Design §2; tasks §4A WP1 and WR2: reservation budget uses nonexistent timeouts.**  
   **Problem:** The 60,000 ms reservation threshold is justified as purchase 30,000 + finalize 10,000 + downstream margins. Committed code instead uses:
   - Purchase: `DEFAULT_EXECUTE_TIMEOUT_MS = 180_000` in `packages/router-client/src/client.ts`, used by `privatePurchase`; `agents/requester/src/router.ts` does not override it.
   - Finalize: 60,000 ms in `agents/requester/src/plan-call.ts:322`.

   The stated formula therefore requires approximately **244,000 ms**, exceeding even the fixed 120,000 ms reservation lifetime.  
   **Scenario:** A purchase takes long enough that W’s reservation expires before its successful answer reaches R. R pays but cannot hand over—even with a long-lived credential. Implementing the published 60,000 literally does not provide the budget the design claims.  
   **Proposed change:** Explicitly reconcile the worker-mode purchase/finalize budgets, reservation lifetime and pre-signing threshold. Specify the actual enforced timeouts and their owning task; do not silently shorten shared timeouts for other modes. Add a boundary case covering a slow purchase followed by finalize and hand-over.

2. **SHOULD — Design §11.1, line 6: requester-side deadline loss is not disclosed explicitly.**  
   **Problem:** The text covers worker misconduct and slow W↔S links, but not R missing registration before W receives anything.  
   **Scenario:** A paused or slow requester misses `K_reg`; payment is retained although no worker call was attempted.  
   **Proposed change:** Add: “Delays on this requester or during registration can also leave a call paid and not verified before the worker receives its credential; that payment is not refunded.” This outcome itself is acceptable: **WR-6 expressly permits it**, and the once-only charge and no-repurchase rules preserve the loss bounds.

3. **SHOULD — Design §§2 and 15: distinguish measurements from policy choices and guarantees.**  
   **Problem:** The six recursive thresholds are derived, but 35,000, 2,000 and 60,000 are policy choices. The explanation mostly reveals this, without labeling all three explicitly. Also, a floor guaranteed **at issue** does not guarantee 40 seconds remaining when the purchase answer reaches R.  
   **Scenario:** Purchase-response delay consumes some of the advertised “about 7.7 seconds.” A successful two-second pre-check also does not establish the 300 ms/1 Mbit/s condition.  
   **Proposed change:** Label the three values “unmeasured policy bounds”; describe the available registration time using actual expiry minus current time. Retain the pre-check as a coarse refusal heuristic, not network-scope certification.

4. **SHOULD — Tasks §§1 and 9: stale integration status.**  
   **Problem:** Newly added statements say B2/C1 are integrated, while adjacent retained text says they remain in progress/not integrated.  
   **Scenario:** A writer follows the obsolete prerequisite status.  
   **Proposed change:** Update those status sentences. The revision otherwise preserves the ownership tables and dependency graph.

The remaining judgments are:

- **Gates:** WX-1 meets its stated attestation/decryption criterion, including the separate process and renamed-away requester directory. It demonstrates neither isolation nor Verifier rejection of substituted targets. WX-2a meets the requirements’ conservative-harness criterion: real cryptographic operations, pin hashing, supervised binary start, durable writes, facts reads and shaped HTTPS hops. JSON signing stand-ins and the lane-C supervisor limit implementation fidelity; they do not negate those operations. Fixture wrapping and the sibling binary are acceptable recorded substitutions. Ten runs provide an observed maximum, not a general worst-case guarantee. Untimed reservation leaves that budget unvalidated. WX-2b remains mandatory.
- **Thresholds/front:** Successive rounding gives **23/24/25/27/29/32 seconds** correctly. Carrying the front’s additional downstream budget in `T_admit` is coherent with the committed 15-second attach and 10-second dial floors. It remains conditional on downstream timing; W’s gate recheck handles elapsed overruns.
- **Money:** The miss table is coherent for the honest supplied flow. A cheap improvement is to check actual remaining lifetime immediately after purchase, before expensive finalization, and stop already-hopeless work. This saves work, not the settled payment; it cannot eliminate post-payment timing risk.
- **Digest:** The proposed three-party definition matches committed code. `"lab"` strips permitted whitespace but does **not** sort arbitrary keys; `"exact"` requires canonical bytes. R sending those canonical bytes makes W’s digest match R and the front. The harness’s sorted-key digest is correctly excluded from the production definition.
- **Other edits:** Forwarder-before-supervisor, `executor/private/secret.json` cleanup, hex-marker searches, and pre-payment check placement are consistent. §7.2 correctly stops treating the negative control as proof of Verifier target enforcement; requirements WM-3’s Verifier-specific property remains unverified. §15 otherwise states the experimental limitations adequately.

**Could not verify:** the external harness source, raw run records, sibling binary/SRS provenance or supervisor-copy equivalence independently. I reviewed the evidence reports, changed specifications, prior reviews and relevant committed code; I changed no files and ran no experiments or tests.
