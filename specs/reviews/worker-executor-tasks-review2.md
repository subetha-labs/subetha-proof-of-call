REQUEST_CHANGES

**A: approve revision 5’s target-binding correction. B: changes required to the recovery contract.** The remaining findings below concern B; none requires changing the approved target-binding approach.

1. **MUST — B, §4A WK2↔WK3 recovery contract: unowned quarantine lacks an explicit operator-authorized cleanup path.**  
   **Problem:** An unexpected entry must return `unconfirmed` and become an `origin: "unowned"` quarantine. On subsequent startup it instead enters the generic `quarantine` branch, which permits `cleaned`. However, `CallRunner.recover(input)` receives no distinction between automatic recovery and operator-authorized resolution. The runner exclusively owns deletion, while `WorkerExecutor.resolve(key)` cannot convey the operator’s confirmation specified in WK3’s brief.  
   **Scenario:** After restart, a writer could treat the quarantine’s empty supervisor list as successful containment and delete the unknown entry automatically. Alternatively, consistently refusing it leaves the required operator command unable to resolve it through the frozen seam.  
   **Proposed change:** Freeze a separate runner resolution operation or an explicit operator-authorized input. Automatic recovery of `origin: "unowned"` must remain `unconfirmed`, including across repeated restarts. Only the explicit operator path may remove it; the executor then durably resolves its quarantine. Test both paths in the reusable contract suite.

2. **MUST — B, §4A recovery handling table, WK1/WK2/WK3: execution-origin quarantine cleanup omits slot release.**  
   **Problem:** The `execution → cleaned` row explicitly releases the slot, but `quarantine → cleaned` only calls `resolveQuarantine(key)`. That method is specified as deleting the quarantine record; the responsibility table assigns slot release exclusively to the executor.  
   **Scenario:** An admitted execution remains unconfirmed through record expiry and becomes a quarantine. Later containment succeeds, the quarantine is deleted and readiness may become true, but its held slot is never explicitly released. Subsequent reservations can remain `no_capacity`.  
   **Proposed change:** Define how an execution-origin quarantine preserves slot ownership and require the executor to release that slot after confirmed cleanup and durable resolution. Specify restart reconstruction consistently. Add an expiry → quarantine → resolution → successful new reservation case to the shared suite.

3. **SHOULD — B, §4A WP1: the new exported `ApiTarget` conflicts with the existing public type.**  
   **Problem:** [`types.ts`](../../packages/protocol/src/types.ts) already exports `ApiTarget`, without `scheme`, and `index.ts` re-exports it. Adding the prescribed star export for `execution-grant.ts`, which exports a distinct `ApiTarget`, creates an ambiguous export.  
   **Scenario:** WP1 follows the frozen declarations exactly and cannot deliver the required green type check.  
   **Proposed change:** Name the new type `AcceptedApiTarget` or `WorkerExecutorApiTarget`, optionally extending the existing type with `scheme: "https"`. Preserve the existing public type and use the distinct name throughout the new contracts.

4. **SHOULD — B, §2 WT1 dependencies and §5.4 integration test: add WK2 as a prerequisite.**  
   **Problem:** WT1’s required test uses the real worker service with WK2’s fake runner, but its dependency chain reaches WP1 through WR3 and never reaches WK2.  
   **Scenario:** The requester chain finishes first; WT1 starts before the worker implementation and fixture it must test against exist.  
   **Proposed change:** Add WK2 to WT1’s dependencies. The integration test itself is appropriately scoped and should remain mandatory.

The round-1 findings are assessed as follows:

| Round-1 finding | Status | Assessment |
|---|---|---|
| 1 MUST — accepted targets | **Resolved** | Design §3.6 and WP1/WR3/WK2 now define, produce, sign, persist and compare the accepted targets. |
| 2 MUST — experiment writers | **Resolved** | WX1/WX2a are serialized; WX4 has an isolated worktree/harness; evidence records harness hashes. |
| 3 MUST — recovery seam | **Partly resolved** | The union now represents all obligations, but findings 1–2 above remain. |
| 4 MUST — per-hire transport | **Resolved** | WR3 owns the factory, adapter and resume wiring; WT1 consumes it and tests the real hire path. |
| 5 MUST — static privacy transition | **Resolved** | WD1 owns generation; WB owns the constant plus regeneration; whole-file acquisition serializes documentation work. |
| 6 SHOULD — smaller contracts | **Resolved**, with new follow-ups | Missing types and lifecycle responsibilities are supplied; the unnecessary formal declaration is removed; `suppliedSha256` is corrected. See findings above. |
| 7 SHOULD — client limits | **Resolved** | Two pinned clients and explicit tool routing preserve 256 KiB elsewhere; WE2 exercises the production adapter. |
| 8 SHOULD — local acceptance | **Resolved** | WL requires actual passes, including unskipped WET-16 and the still-supported timing condition. WZ1 depends on WL. |
| 9 SHOULD — dependency scheduling | **Resolved** | Dependency-driven starts are explicit; the stated requester chain sums to 41.5 hours. |

For **A**, byte equality without normalization is consistent with the current implementation:

- `parseFinalOrder` calls the exported `validTarget` and preserves the host/path strings.
- `planCall` passes the selected mandate API’s strings to `payer-keygen`.
- `checkedFinalOrder` rejects an order unless its host/path exactly equal `call.api.host/path`.

Thus normalization by an upstream producer would cause refusal, rather than silently authorize a different target. The new acceptance binding closes substitution of both the order and hand-over target together. Scheme is implicit in the supported HTTPS execution path; the actual order carries port and request method, which its parser fixes to 443 and GET.

**WP1 should import `validTarget` directly from `./validate.js`.** It is already exported and is exactly the validator used by the final-order parser. No edit to `witness.ts`, duplicated regex, or URL normalization is needed. Reuse `parseTaskBody` on a target-stripped projection for the unchanged v1 field rules, after independently checking the strict v2 shapes.

V1 remains untouched under the proposed design: its parser rejects the additional version/target fields, and the new parser explicitly refuses v1. WK2 owns the necessary service/store/MCP changes and must project v2 to v1 before both brain construction and execution.

The reusable recovery suite is a good arrangement. Clarify that “each input kind × each output” includes **executor rejection tests using a deliberately invalid fake**; it must not require a real runner to produce the forbidden `unexpected_entry → cleaned` result.

The ownership recheck found **no new unordered whole-file overlap** for WP1, WK1, WS3 and WX4, or subsequently WK2, WS0 and WR1, against RE §3. The later serialization rules also cover documentation generation and toolkit/requester overlaps. Two MCP clients are compatible with the current stateless worker endpoint; both must retain the recorded endpoint pin and be closed.

**Not verified:** experimental passes, other worktrees’ B2/C1 implementations, future implementations of these contracts, Router/binary behavior, hosted proxy limits, or paid runs. This was a read-only document/source review; no tests were run and no files were changed.
