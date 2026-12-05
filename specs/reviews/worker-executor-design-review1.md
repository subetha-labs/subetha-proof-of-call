REQUEST_CHANGES

The core architecture supports the owner’s intent: R remains the payer, W executes, R verifies independently, and worker attribution is a separate claim. The design nevertheless has defects in admission privacy, record semantics, replay, recovery, and resource bounds.

**Separately, recorded WX-1/WX-2 passes remain required for design approval.** The current WX-2 procedure cannot yet establish its gate.

Reviewed the draft [design](../worker-executor-design.md), approved requirements and reviews 1–4, requester-executor requirements/design/tasks, committed `verifier-session.ts`, and relevant worker-service, requester, protocol, and Router-facts adapter code. No files changed.

**Findings**

1. **MUST — §§3.4, 5.3: grantee authentication happens after purchase-state disclosure.**  
   **Problem:** Matching a registration’s digest is treated as ownership before verifying the grantee signature. Existing claims, missing cached credentials, deadlines, and mode state can be returned first. Even `grantee_mismatch` explicitly distinguishes a registered purchase from an unknown one. A grant is not a record-reading credential; WF-2 requires unauthorized purchases to remain indistinguishable.  
   **Scenario:** Someone possessing copied grant fields but lacking W’s key submits a matching digest and learns `session_exists`, `execution_exists`, or `final_order_unavailable`.  
   **Change:** Verify the signature against the registered grantee before returning purchase-dependent information or reading Router facts. Unknown registration, wrong digest, and unauthorized signer should share the public refusal. Preserve bounded pre-authentication work. Extend WET-3 to compare responses across these cases, including completed purchases and gateway restart.

2. **MUST — §§3.3, 5.3, 8.3: the grant view cannot faithfully represent every permitted winning path.**  
   **Problem:** Its session object requires `attachedBy`, but payer sessions gain no such internal field under this design. Witness execution can also win after registration, yet the view derives status only from session records. Furthermore, the view exposes the registration’s digest without explicitly establishing that the winning session used that grant. Section 8.3 accepts any `failed` session as evidence of attachment, although the inherited contract includes failures before dialing.  
   **Scenario:** R registers a grant, then a payer attach or witness execution wins the shared claim. Retrieval must report the truth, rather than construct an invalid view, report an untouched/lapsed registration, or associate the winning execution with the grant.  
   **Change:** Define the new view for all three winners, with an explicit execution-path discriminator and the session’s actual grant binding. Attribution must require the grantee path, matching session grant digest and key, and evidence that attachment occurred; a pre-dial failure is insufficient. Keep the old v1 view unchanged. Add WET-2/3/11 cases for every winner and failure reason.

3. **MUST — §§6, 7.2: identical hand-over replay is checked too late.**  
   **Problem:** Validation first requires `seq` to be the brain’s currently published request. WW-8/WW-9 require authenticated identical replay throughout record retention, including after the task progresses or restarts.  
   **Scenario:** Call 1 completes and `supply_result` advances the brain to call 2. A delayed duplicate `execute_call` for call 1 is refused instead of returning its retained result.  
   **Change:** After bounded parsing and task-secret authentication, look up the retained execution by task/seq and compare the hand-over digest. Return identical retained work before checking current seq, reservation expiry, grant freshness, or task execution eligibility. Apply those checks only to first admission. Add replay-after-supply, task-completion, and restart cases to WET-8.

4. **MUST — §§7.3–7.4: terminal-state crash windows leave plaintext behind.**  
   **Problem:** `bundle_ready` is persisted before removing the run directory. Startup recovery is described as processing nonterminal records; the terminal row only says to keep the bundle.  
   **Scenario:** SIGKILL occurs after the durable `bundle_ready` write but before removal. On restart, the order and session plaintext survive indefinitely despite the terminal result. The analogous failure/publication boundary also needs coverage.  
   **Change:** Recover cleanup for terminal records too, with an explicit durable cleanup obligation or deterministic run-directory reconciliation. Confirm containment before deletion, retain only the allowed bundle/statement, and quarantine ambiguous identities. WET-9/10 must kill between terminal publication and cleanup, not merely “at each state.”

5. **MUST — §7.4: restarting the proof contradicts the worker-specific restart rule.**  
   **Problem:** WW-9 specifies failed mid-call recovery, with an already complete bundle still returned. WU-2 explicitly says R’s retry/restart rules do not carry over. The design instead re-proves `session_done`/`proving` records and resets the execution-time allowance from restart.  
   **Scenario:** W crashes during proving; recovery starts more compute and extends the promised call bound, rather than returning the required failed state.  
   **Change:** For S1, remove proof restart: recover a durably complete bundle; otherwise terminate and report failure. If proof resumption is desired, it needs an explicit requirements revision with cumulative attempt/time bounds. Update WET-9 and the failure matrix accordingly.

6. **MUST — §7.1: the stated storage and retention bounds lack an enforceable design.**  
   **Problem:** Refusing a reservation when existing retained bytes exceed 4 MiB does not prevent an admitted process from exceeding that cap. “The task record’s own lifetime” also supplies no finite execution-record retention policy: the inspected `TaskStore` has no expiry/deletion mechanism.  
   **Scenario:** A call starts just below the retained-byte cap and writes more session output; repeated abandoned tasks leave execution records indefinitely.  
   **Change:** Define how capacity is reserved for maximum run output plus bundle publication, or how writes are bounded and execution terminated before exceeding the published cap. Specify a finite `recordRetainUntil`, garbage collection, restart behavior, and accounting for temporary files. Test growth during execution, atomic-publication overhead, expired records, and restart in WET-8.

7. **MUST — §§2, 15/WX-2: the experiment can pass without establishing the required timing margin.**  
   **Problem:** The stand-ins omit material work: actual TLS/MCP exchanges, signature handling, binary pin verification, supervisor startup, and the actual sequence of durable writes. Replacing a failed facts-listener setup with a generic HTTP round trip weakens the procedure further. Passing these approximations is not the required end-to-end measurement. The instruction to replace remaining-time thresholds with “each interval × 1.5” is also incorrect: remaining time must cover the **sum of downstream work**, including reaching P.  
   **Scenario:** A short registration interval produces a small registration threshold, while hand-over, attachment, startup, and provider contact consume much longer. The resulting checks admit calls the measurement never demonstrated safe.  
   **Change:** Measure the actual path, or a demonstrably conservative harness containing the same relevant operations, with credentials configured to the minimum lifetime. Treat missing real facts reads as inconclusive. Derive each threshold from measured downstream duration plus margin; preserve the inherited front constraints. Record session completion against `sessionBy`, and explicitly scope any pass to the measured deployment/network conditions.

8. **SHOULD — §§2, 9: specify the requester’s reservation and deadline rechecks.**  
   **Problem:** The reserve result includes expiry, but the transport description does not say how R ensures it is still live when buying. There is no explicit R-side remaining-time recheck immediately before hand-over.  
   **Scenario:** Quote/signing delays exhaust the reservation, or registration consumes the remaining hand-over margin; R still purchases or sends the credential and relies on W to refuse.  
   **Change:** Persist reservation expiry, check it before the purchase boundary, and recheck the downstream deadline budget before handing over. Specify pre-quote witness availability checking in `reserve`. Add delayed-quote/registration cases to WET-8/12/13.

9. **SHOULD — §§5.1, 5.3–5.4: complete the per-key/per-payer limit specification.**  
   **Problem:** Registration publication lists rate limits per address/principal; grantee concurrency is specified, but the full WF-5 accounting for registration/admission work by payer and grantee is not.  
   **Scenario:** Several authenticated principals or addresses submit work targeting one grantee, while the advertised tests claim a per-key bound that has no defined value or enforcement point.  
   **Change:** Publish and specify the relevant rate/pending budgets, authentication point for attributing work to each key, and release rules. Retain global/address limits before authentication. Make WET-5 assert each actual published limit.

10. **SHOULD — §§3.5, 6–9: finish the worker wire contract before task splitting.**  
    **Problem:** Reservation replay, validation-refusal envelopes, execution-state lookup failures, signed refusal behavior, record expiry, and raw-response hashing need exact definitions. `execute_call` returns the same state object, potentially including a retained bundle, but only `execution_state` receives the larger response allowance.  
    **Scenario:** An identical `execute_call` replay returns a ~350 KiB bundle through a client parser still limited to 256 KiB; or W hashes `suppliedTextOf(payload)` while R hashes raw response bytes.  
    **Change:** Freeze these shapes and vectors, define `responseSha256` over exact raw response bytes, and apply appropriate response limits to both tools and their client parsers. Test maximum-size responses through the actual MCP/proxy chain. Also define whether repeated `reserve_execution` returns the existing reservation without renewal.

11. **SHOULD — §15/WX-1 and WX-3: strengthen what the procedures demonstrate.**  
    **Problem:** Listing `W/` proves which files were copied, not that a same-user process cannot read R’s directory. WX-3 measures proof resources but does not explicitly measure the session footprint required by its gate.  
    **Scenario:** Evidence claims process isolation based solely on an empty working directory; host approval overlooks session-plus-service resource pressure.  
    **Change:** Either enforce file access separation or accurately report only the secrets supplied to W and verify the invoked commands require no others. Measure both session and proof on the deployment host. WX-1’s attestation/decryption checks and negative controls are otherwise appropriate.

12. **SHOULD — §§5.2, 7.3, 17: distinguish a simplicity decision from impossibility.**  
    **Problem:** “A second attempt cannot be made safe” and “capacity reservation is the alternative” are too strong.  
    **Scenario:** The first attach receives a definite attempt-neutral refusal, with no prior uncertain attempt. That differs from a lost `101` or restart after sending.  
    **Change:** Keeping one attempt is acceptable for S1. Explain it as a conservative policy. A bounded retry after a proven non-consuming first refusal, or R refreshing registration before initial hand-over, does not inherently require reserving witness capacity. Neither guarantees recovery from every restart race.

13. **NIT — §§6, 13:** directories need `0700`; order files need `0600`. Also change “Ids `WR-T…`” to `WET-…`.

**Coverage assessment**

The table maps every S1 family. “Weak” means the requirement has prose or a broad test reference, but lacks a sufficient procedure/assertion or is affected by the findings above.

| Requirements | Design and tests | Assessment |
|---|---|---|
| WG-1–WG-6 | §§3–5; WET-1–4 | Covered structurally; WG-6 view/retrieval semantics need finding 2. |
| WF-1–WF-7 | §§3, 5; WET-1–6, 15 | WF-2/4/5 weak or defective: findings 1, 2, 9. Add explicit refusal of grantee record reads. |
| WW-1–WW-11 | §§3.5, 6–7, 15; WET-1, 7–10, 13; WX-3 | WW-4/7/8/9/10 defective above. WW-2 outbound-origin/redirect restrictions and WW-3 startup credential rejection need explicit tests. WW-6 refusal cases need wire definitions. |
| WR-1–WR-8 | §§4, 8–10, 12; WET-11–13, 16 | WR-1 budget/policy reuse needs mode-on regression assertions; WR-5 needs digest vectors; WR-6/7 affected by timing and view defects. |
| WM-1–WM-7 | §§1, 3–5, 8, 11–12; WET-3, 11–16; WX-4 | Broad coverage. WM-4 aggregate-loss assertions are weak; WM-6 affected by finding 2. Privacy remains unestablished. |
| WD-1–WD-7 | §11; WET-14, 17 | Good structure. Explicitly include requester-executor’s revised privacy texts, README, worker descriptions, and run citations in WET-14. |
| WC-1–WC-3 | §12; WET-13, 15 | WC-2/3 covered. WC-1 lacks explicit default-selection, acknowledgement, and existing-configuration preservation tests. |
| WT-1–WT-10 | §§4–8, 10; WET-2–5, 10–13 | WT-4 needs direct hostile target substitution tests. WT-7 needs policy/amount/aggregate-budget assertions beyond crash tests. WT-10 needs attach/error/log marker tests, not only registration storage. |
| WA-1–WA-9, WA-12 | §13; WET-1–17; WX-1–4 | WA-9’s independent-operator demonstration has no dedicated test/evidence identifier. WA-12 is not yet satisfied by the broad coverage claims. |
| WO-1–WO-4 | §§5.5, 12, 15; WET-6, 16–17; WX-3 | WO-1 needs assertions that S launches no executor/prover. WO-4’s worker-side switch/drain behavior needs an explicit design rule and test. |
| WX-1–WX-4 | §15 | Procedures present; findings 7/11 apply. No pass inferred. |
| WU-1–WU-3 | Reuse throughout; WET-15/16 | Add explicit inherited-test mapping. A mode-off suite does not establish inherited properties in the new mode. |
| WS-1–WS-5 | §§4, 6–8; WET-7–10, 12 | Mapped, with recovery/bounds defects above. |
| WN-4 | §§14.2, 17 | Design present; **no explicit S1 test id** for refusal before resolution/payment. |

WC-4, WN-1–WN-3, WS-6, WA-10a/b, and WA-11’s nested execution are later-stage work, not missing S1 implementation.

**Security, verification, and failure conclusions**

The new signing headers provide sound domain separation. The grant binds purchase, order, request digest, exact final order, grantee, witness origin, nonce, and expiry. The grantee request inherits those bindings through the grant digest. The execution statement inherits witness/mode binding through grant and acceptance digests; acceptance/answer v2 preserve the existing modes. Add mutation vectors for every bound field and cross-origin replay, rather than relying only on cross-text substitution tests.

Keeping R’s Router credentials **in gateway memory only** is compatible with WG-4–WG-6 and F-7: the witness already receives them, W never does, and logs/records must not retain them. Scope their use to the registered purchase, bound their lifetime, and remove them on terminal paths. No credentials at rest are needed. Gateway-restart loss is an availability limitation within the disclosed financial bound, not a reason to weaken authorization.

R’s verification path is otherwise correctly separated:

- Wrong/missing bundle, wrong Router digest/status, failed proof, or failed decryption → **not verified; not attributed**.
- Valid verified bundle but missing/mismatching grant, authenticated grant view, or W statement → **verified; worker not attributed**, naming the failed evidence.
- All checks pass → **verified; worker attributed to the key**, without claiming a particular person or machine executed it.

Offline audit should explicitly revalidate saved text digests/signatures, witness origin, session-path binding, and exact bundle bytes. Missing or inconsistent records must fail the relevant predicate.

The failure matrix covers the principal dishonest-worker financial cases. I found no described path that necessarily charges more than the approved purchase total. It needs the additional cleanup, storage-bound, completed-task replay, alternate-claim-winner, reservation-expiry, and uncertain-attach cases above. After an unknown attach outcome, R should report uncertainty until an authenticated view resolves it; “attach failed” does not necessarily mean no claim was consumed.

**Positions on §17’s four open questions**

1. **Restart survival:** Optional for S1; accept bounded paid loss, but remove the pointless credential refresh after W is irreversibly failed.
2. **One attach attempt:** Accept for simplicity; the claimed absence of cheaper safe alternatives is overstated.
3. **Inline bundle:** Accept for S1 after maximum-size testing of both returning tools, client parsers, MCP framing, and proxy behavior.
4. **Signed bounds:** Useful but optional; publish fixed/versioned bounds now and avoid expanding acceptance unless different workers need materially different promises.

**Positions on §17’s ten decisions**

1. **Agree:** Separate paths/versions preserve the committed session contract.
2. **Agree conditionally:** Memory-only owner credentials are justified; restart loss must remain explicit.
3. **Agree:** One attempt is a permissible conservative S1 policy.
4. **Agree:** Existing MCP transport is the smallest suitable channel.
5. **Agree:** One slot held through completion provides understandable admission.
6. **Agree:** Outcome plus exact raw-response digest avoids retransmitting plaintext.
7. **Agree:** Binary digest/origin are useful commitments, not proof of execution.
8. **Agree:** Evidence-controlled privacy state is appropriate, with consistency tests across both modes.
9. **Agree conditionally:** Payer membership and grantee concurrency are correct; complete all required accounting.
10. **Agree:** Explicit sub-hire refusal is the correct S1 cut.

**Task ownership and size**

Disjoint implementation is feasible after freezing the new protocol and internal store contracts. The §16 opening dependency sentence should include C1 and B1/B4 explicitly, and honor the later CZ/D/E ownership it already flags. Assign `protocol/index.ts`, shared toolkit exports, and documentation integration to single owners.

No defect requires changing the committed payer wire format or the specified `startGated`/`startForwarder` APIs. Sibling grant parsers/error builders are necessary: existing `sessionErrorBody` requires a view for `session_exists`, which the grantee path intentionally must not disclose.

The requester transport boundary does need clarification: its existing `reserve` input has profile/request identifiers, but no seq or reservation expiry result. Specify an additive context/result extension or bind that information in a per-call adapter; merely mentioning `PlanCallOptions.workerSeq` does not freeze the interface.

For the smallest honest S1, cut proof resumption, ineffective post-failure re-registration, nested execution, and extra capability endpoints. Keep inline bundle return, one slot, and one attach attempt. Do not cut independent verification, attribution evidence, crash cleanup, bounded resources, or experimental gates.

Could not verify: WX-1–WX-4 outcomes; real Router/binary behavior; minimum-lifetime deployment timing; MCP/Caddy response limits; worker-host containment and resource usage; provider credential consumption; or response-body privacy. The absent requester-executor files were reviewed through their specified interfaces, not implementations. This was a read-only design review; no runtime tests or experiments were executed.
