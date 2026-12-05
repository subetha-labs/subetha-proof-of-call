VERDICT: REVISE

C1–C9:

- **C1:** ok — the recorded projection and journal omissions justify mandatory T3b, payer recording and refusal of older purchases.
- **C2:** The compact-byte binding follows; queued/restarted `admitted` executions lack a specified way to recover those bearer bytes.
- **C3:** ok — requiring status, attestation result and exact digest addresses the recorded failed-attestation behaviour.
- **C4:** ok — repository `decideVerdict` permits an absent worker result.
- **C5:** Re-prove follows conditionally from the recorded behaviour; recovery does not explicitly reserve scheduler capacity for it. Linux validation remains outstanding.
- **C6:** ok — shared-principal admission, owner/payer binding, larger request ids and public Router routing follow.
- **C7:** ok — number pinning plus hash recheck follows; the live read and direct-resolver fallback remain implementation checks.
- **C8:** ok — unavailable hand-over material justifies conservative termination without repurchase.
- **C9:** Unit containment follows from the documented service arrangement; stale-lock handling prevents automatic recovery as currently described. D1-B lacks an equivalent containment contract.

Findings:

1. **must — Design §§3, 6.1; tasks T1/T4a: local transport loses required input.**  
   `LocalHandoffTransport.start(call, ctx)` cannot reproduce today’s hand-off: neither `CallRecord` nor `ctx` contains the Verifier address. Current `plan-call.ts` gets it from `handover.verifier.address`; the proposed saved artifacts do not preserve it. After restart, the local hand-off cannot be reconstructed. **Smallest fix:** define and durably persist a typed local hand-over input, including Verifier address and deadlines, and pass it through the transport contract. Keep it out of the witness HTTP request.

2. **must — Design §§4.2, 4.4, 5.3; tasks T2b/T3a: `admitted` recovery has no defined execution-input source.**  
   A crash immediately after record publication loses the in-memory `finalOrderB64`. Recovery says to re-queue, but does not specify rereading the Router work file, rechecking its digest, or terminating if it disappeared. Writing the bearer into the persistent record would contradict §4.4. **Smallest fix:** persist non-secret execution metadata and the expected digest; explicitly reacquire and validate the final order before a queued session starts, including after restart. Missing bytes or an unavailable Router session must produce a terminal failure, never reconstruction from weaker fields.

3. **must — Design §6.1; requirements AT-5; tasks T4a: finalize recovery trusts file existence.**  
   A crash while `payer-finalize-order` writes `order_final.json` can leave a partial file. The resume table treats “final order present” as finalized, while C2 says the binary refuses overwriting. **Smallest fix:** finalize into a disposable path, validate the complete order, atomically publish it with the required durability, and only then consider it finalized. Remove incomplete staging output on recovery. Add this crash boundary to AT-5.

4. **must — Design §§4.5, 5.3; tasks T2b/T2c: recovered proving bypasses the stated reservation procedure.**  
   The recovery table explicitly re-takes capacity only for `admitted`; `session_done`/`proving` directly re-run prove. Multiple recovered executions could launch proofs outside the shared scheduler. **Smallest fix:** require every recovered prove to acquire a ticket and enqueue through the same scheduler before admission resumes; specify ticket release on all terminal paths.

5. **must — Design §3; tasks T1: the proposed frozen formats are incomplete or contradictory.**  
   An evicted bundle must omit `b64`, but `ExecutionView.bundle` requires it. `CallPort`/`CallOutcome` are named without a complete contract. `CallRecord` is said to store `finalOrderSha256`, but its listed extension omits that field. **Smallest fix:** complete these definitions and make retained versus evicted bundles a discriminated union before freezing parsers and lane interfaces.

6. **must — Tasks “Schedule / Consequences”; requirements §4: D2-B silently removes mandatory acceptance evidence.**  
   The reduced T10 replaces required real runs with doubles, including AT-10, which is explicitly real-only. It also removes the deployed restart check precisely where containment remains untested. The estimated finish still reaches hour 36 against a 35-hour budget. **Smallest fix:** provide a D2-B schedule preserving mandatory real tests, or explicitly revise the requirements and submission scope before implementation. The current schedule cannot claim compliance.

7. **should — Design §§4.7, 5.3; tasks T10: automatic restart and manual lock removal are not reconciled.**  
   After a crash, persistent `owner.lock` prevents reaching containment checks and re-prove. Plaintext retained under `RuntimeDirectoryPreserve=restart` consequently remains until intervention. **Smallest fix:** explicitly document operator-assisted recovery, its cleanup procedure and restart test sequence; or specify a safe process-lifetime locking mechanism that permits supervised recovery.

8. **should — Design §§4.6, 5.3, 12: D1-B is not merely a configuration change.**  
   A Router container or sidecar need not provide the dedicated systemd cgroup whose only process is the gateway. The current startup check would refuse recovery there. **Smallest fix:** require an equivalent dedicated containment boundary for D1-B, or mark that branch unsupported pending its recovery design.

9. **should — Tasks schedule and dependency table: the accelerated timeline is incorrect.**  
   Transferring T4d makes R finish at hour 15, but I still finishes at 17; T7 therefore cannot start at 15. T7 also retains conditional `T3a(/b)` notation although T3b is mandatory. **Smallest fix:** use hour 17, approximately two additional contingency hours, and an explicit T3b dependency including authorization to run its reviewed branch build.

10. **should — Design §4.6; tasks T2c: “no bodies in logs” needs an explicit runner rule.**  
    `packages/runtime/src/lab.ts` writes complete stdout/stderr to private log files and explicitly warns they can contain private material. Reusing it does not establish body-free logs. **Smallest fix:** prohibit raw lab-output persistence for witness execution, or specify an allowlisted logging path and verify it with fixture secrets.

Freeze readiness: **not yet**. The ownership-plus-payer-signature construction and Router-derived final-order binding are internally sound on the recorded evidence. Resolve findings 1–5, then freeze the complete types and executable vectors. Explicitly distinguish final-order struct-order serialization from §7’s sorted-key canonical JSON. `packages/protocol/src/witness.ts` does not yet exist in this checkout, so no implemented parser or vector set was available to approve.

Reviewed the three specs and cited repository code, plus the existing verdict, file-writing and worker hand-off implementations. No files changed; no tests run.
