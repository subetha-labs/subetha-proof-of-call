REQUEST_CHANGES

The revision addresses much of round 1, but the resolver still has crash-retry and concurrency contradictions.

**MUST findings**

1. **§3.1 — A competing initializer can report acquisition before initialization is durable.**  
   Scenario: A completes step 3, then pauses before syncing the parent. B finds the complete directory, renames `free`, and reports `held` without syncing that parent. This violates CR-2 and the review gate’s “before acquisition is reported” requirement. A failed step 4 leaves the same gap for subsequent callers. Require every acquisition that may encounter unfinished initialization to establish the necessary durability itself; add concurrent-initializer and failed-parent-sync cases to L-10.

2. **§3.6 reconciliation versus C1–C3 — The retry rules reject an expected interrupted transaction.**  
   Scenario: C1 durably records the destination state, then the command dies before C3. On retry, the execution state still differs from the resolution record’s destination. The reconciliation table calls this contradictory evidence and exits 1, although C1 explicitly requires following that existing record and completing the transaction. Define valid intermediate states, including the recorded source state, and distinguish them from actual contradictions. Q-5 must exercise fresh-process retries at these boundaries.

3. **§3.6 locks/C4 — Scanning before deleting the marker does not exclude a concurrent marker-only quarantine.**  
   Scenario: direct verification of non-target call B finds an ambiguous group and writes the marker naming B, then pauses before writing B’s failed state. The resolver’s scan sees no new failed state and deletes B’s marker. If B’s verifier dies there, both durable indications of its quarantine are gone despite an unconfirmed run.  
   This follows the existing marker-before-state sequence at `transport-requester-executor.ts:563–568`. Serialize final reconciliation/removal against **all** possible quarantine writers, including already-running non-target verification. Q-9 needs this exact interleaving, not only a fully published failed state.

4. **CR-11, §3.6 C4, §3.7, Q-1 — Exit 1 has incompatible guarantees.**  
   Scenario: the command completes C1–C3 for A, then discovers another quarantined call at C4. C4 prescribes exit 1, but CR-11 and Q-1 promise no protected record changed on exit 1. Use an explicitly partial/incomplete result after any protected mutation, with truthful output. Also include `cleanup-resolution.json` among protected records and specify invalid-record handling consistently: reconciliation currently says exit 1, whereas C1 says exit 5.

5. **§3.6 marker-only reconciliation — “Its own next step 0 would have ended it the same way” is false.**  
   Scenario: an abandoned prover leaves its call at `session_done`, with valid committed output, attempts remaining and time remaining. Another call encounters that prover and writes the marker. Once the group is gone, the original call’s step 0 succeeds; existing `#drive`/`#prove` can continue proving. Likewise, a renamed bundle without its recorded digest is promoted to `bundle_ready` by existing recovery. The resolver instead deletes the retained output and publishes `failed:cleanup_resolved`.  
   Closing these calls can be an explicit operator-command policy, but it must be described as intentional forfeiture of otherwise recoverable progress—not equivalent recovery. Reconcile that policy with the document’s preservation claims and add these specific marker-only cases to Q-3/Q-10.

**SHOULD findings**

- **§3.6 concluding paragraph:** “A resolved call without a verdict gets its not-verified verdict” contradicts C3’s restoration of `bundle_ready`. Qualify this to calls resolved to `failed:cleanup_resolved`.
- **§5.1 L-9:** Changing the reader’s timezone/locale does not itself demonstrate stability under a system-clock adjustment. Require either the actual adjustment test or platform-specific evidence that the start value is independent of it. Keep T7/T13 disabled without that evidence.

**Disposition of round-1 findings**

| Finding | Disposition |
|---|---|
| 1. Durable initialization, rename semantics, filesystem scope | **Partial.** Ordered initialization and scope are clearer; concurrent initialization still bypasses durability (MUST 1). |
| 2. Identity precedence and qualified progress | **Addressed in design.** The table and platform gate are coherent; strengthen L-9 as above. |
| 3. Marker-only quarantine and prove-lock evidence | **Partial.** Evidence collection improved; marker concurrency and the claimed recovery equivalence remain wrong (MUST 3, 5). |
| 4. Locks, preflight, transaction, truthful failures | **Partial.** Acquisition order and all-call preflight help; retry and post-write outcomes remain inconsistent (MUST 2–4). |
| 5. Bundle preservation and state readers | **Substantially addressed.** Preservation is explicit; acceptance depends on resolving transaction validity and clarifying terminalization. |
| 6. Discriminating tests and whole-file reservations | **Addressed structurally.** Add the concrete failure interleavings above; the present matrix does not settle them. |
| 7. Budgets and reporting | **Mostly addressed.** `eligible` and logging frequency are clear; exit-1 reporting still needs correction. |

OQ-1 and OQ-3 are explicit decisions. OQ-2 now clearly records the pending decision, default behavior, spending consequence and L-20; that adequately documents the default.

**Verdicts on the writer’s departures/additions**

- **(i) Accept.** Within the stated exclusions for clones/restores/shared homes, equal boot identifiers can establish the common kernel without requiring machine identity. T5 appropriately blocks contradictory machine evidence.
- **(ii) Accept conditionally.** Later baton transitions need not be durable if crash recovery yields a valid earlier baton and reboot identity invalidates the former owner. This does not excuse the initialization race in MUST 1. Actual filesystem crash behavior remains unverified.
- **(iii) Accept.** An explicit, undetected filesystem contract is a legitimate scope choice. It must remain prominent in user-facing deployment documentation.
- **(iv) Accept the matching-digest restoration rule.** The current code writes the digest with `bundle_ready`, and the audit requires that state. Restoring it preserves relevant evidence and does not enable another attach/session/proof. Always publishing `failed:cleanup_resolved` would unnecessarily break that audit consistency.
- **(v) Accept the narrow preservation change.** Existing `cleanupDecided` would otherwise delete the preserved bundle. Define “valid resolution record” consistently with interrupted transactions, and ensure this exception grants only retention—not permission to prove or reinterpret a saved verdict.

Reviewed the revision against HEAD `250a981`, particularly `transport-requester-executor.ts`, `transport-local.ts`, `verify.ts`, `audit.ts`, `plan-call.ts`, and requester-executor requirements/design. No files changed; status showed only the untracked specification.

I could not verify implementation tests, E1’s unintegrated branch, actual power-loss behavior on the listed filesystems, or platform identity stability. The original round-1 review was not available; dispositions above use your supplied seven-item account.
