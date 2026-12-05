REQUEST_CHANGES
LOCKS: APPROVE
RESOLVER: REQUEST_CHANGES

The lock document is approved for implementation as it stands. The split preserves the lock requirements, IDs and test ownership. Moving `serve.ts` and L-14 into CR2, retaining L-15…L-20 in CR4, and assigning `holds` to CR3 are consistent with the dependency and file-reservation rules.

Resolver findings:

1. **MUST — §3.5, §3.6: H needs crash-safe ordering for its terminal state write.**  
   For `session_done` with exhausted attempts, H removes the output and publishes `failed:prove_failed`. If killed after removal but before publication, the retry sees missing output, leaves `session_done` unchanged, and subsequent recovery produces `session_output_missing`. This defeats the stated reason-preservation guarantee. Specify a durable terminal-state write **before** output removal, or persist an equivalent recovery decision. Test kills between these operations, for both exhausted attempts and an expired deadline.

2. **MUST — §3.5: specify an explicit decided-call override.**  
   The table retains committed output for `session_done` with attempts and time remaining, whereas the closing sentence says decided calls retain no run directory. A saved verdict can coexist with that state after a crash before cleanup. Existing `cleanupDecided` removes its output regardless of remaining proof allowance ([implementation](agents/requester/src/transport-requester-executor.ts:498)). Make verdict detection and its precedence explicit; add a test asserting immediate removal without a later sweep.

3. **MUST — §3.2, Q-9: define validation of ownership proofs at mutation time.**  
   `holds(plan.lock)` has a useful current-ownership definition, but passing its boolean result can preserve stale authorization. Likewise, the existing `HeldLock` exposes only `release` and `record`; possession of that object does not establish that it remains held. Specify transport-side validation bound to the exact home/path, current token and unreleased acquisition, immediately before mutation. Test a released session-lock object, a proof from another home, and a previously true `holds` result after release. `planCall` already holds `plan.lock` across `reserve`, so fresh validation can preserve its behavior.

4. **SHOULD — §3.5: reconcile partial-bundle cleanup with `#prove`.**  
   Existing `#prove` removes `bundle.local.json.tmp*` before checking output validity or exhausted attempts ([implementation](agents/requester/src/transport-requester-executor.ts:867)). H lists that removal for the recoverable-output row but omits it for exhausted/expired and missing-output rows. Specify the same cleanup for those rows.

Other checks: ordinary undecided-state run-directory retention matches the implementation. C0 names an already validated U call and preserves a retry path through source/destination classification; I found no new intrinsically unresolvable marker case. Unreadable U bundles are rejected before protected changes, and C4’s unlink-success/fsync-failure reporting is correctly distinguished.

Reviewed both untracked specifications against HEAD `250a981`, including the executor, planning flow and design §5.5. No files changed or tests run. Implementation behavior, platform guarantees and kill tests remain unverified; the original round-3 document was unavailable for a literal before/after comparison.
