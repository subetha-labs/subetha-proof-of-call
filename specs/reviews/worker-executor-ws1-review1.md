REQUEST_CHANGES

1. **MUST — [witness/src/gateway.ts:1672](witness/src/gateway.ts:1672): shutdown does not fence grant admission.**  
   `stop()` clears `#grantCallers`, but neither `workerExecutorOn` nor `GrantBounds.cancelled()` observes shutdown. A registration awaiting Router facts when `stop()` runs can subsequently publish and repopulate the credential map at line 2065—even after the owner lock is released. New registrations also remain admissible while the listener stays open during execution drain. This violates shutdown credential disposal and can publish outside the lifetime of the owner lock.

   **Fix:** introduce a stopping flag, set it synchronously before clearing credentials, reject new grant work, and check it after awaited operations and immediately before publication. Preserve authenticated retrievals. Test a registration held in its facts read across `stop()`, plus requests arriving during shutdown.

2. **MUST — [witness/src/main.ts:278](witness/src/main.ts:278): the disabled feature adds a fatal dependency to the existing service.**  
   A file at `<data>/grants`, inaccessible grant directory, or grant-directory sync failure now makes `witnessFromEnv()` throw, preventing payer sessions and witness executions from starting even though worker-executor is off. The new test explicitly establishes this regression. The gateway already supports isolating this failure to grant routes.

   **Fix:** retain the gateway’s fail-closed grant-store handling without aborting the existing service. Grant operations should report unavailable/internal errors, while payer operations remain usable. Test this through the production wiring.

3. **SHOULD — [tests/witness/grant-failures.test.ts:236](tests/witness/grant-failures.test.ts:236): add coverage for the untested boundaries.**  
   The shutdown test checks only credentials already present when `stop()` runs, so it misses finding 1. Also add the acknowledged missing cases: pre-authentication budget exhaustion, the 1,024-entry credential cap, and throwing limit operations—especially `closeRegistration` on both existing payer paths. Verify outcomes, claim publication, and capacity/accounting release.

The remaining implementation is substantially consistent with WS1:

- **Payer paths:** the two added `#grantClaimed()` calls perform no storage access. `closeRegistration()` exceptions are caught; they cannot interrupt a payer attach or prevent an admitted witness execution from being enqueued. The payer claim/dial/write ordering and default `101` builder remain unchanged. This conclusion excludes the startup regression above.
- **Registration:** ownership precedes registration lookup and grant-dependent validation; signature recovery uses the purchase’s payer. Replay returns the current view without renewing credentials or charging grant limits. Charge/publication/refund is synchronous under the purchase mutex; `PublishUncertain` is fatal.
- **Grantee admission:** G4 uses only the local registration and performs signature recovery for each ordinary unauthorized case. Router and claim reads follow authentication. The shared mutex and session store enforce one claim across all three paths. The three attribution fields survive parsing/recovery; `attachedAtMs` is durable before the front writes `101`. The shared watch and relay preserve early-byte cancellation, destroy-on-end, and the retained-buffer bound.
- **Views and credentials:** claim attribution comes from the session record, owner authorization gates reads, and unreadable stores fail closed. Credentials are purchase-scoped, capped before publication, and discarded on the implemented terminal paths, expiry sweep, and fatal shutdown. Restart does not restore them. The shutdown race is the exception.
- **Ownership:** changed files fall within WS1’s allocation. `live/src/main.ts` already mounts `startWitnessServer`, so the grant routing requires no separate live-file change.

For the decisions/deviations visible in the diff:

| Decision | Assessment |
|---|---|
| Default false; main leaves activation to WS2 | Accept |
| Drop credentials at the claim | Accept: subsequent dialing needs no facts read |
| Registration 401 before 400 | Accept: committed WP1 precedence |
| Grant outliving purchase deadlines → `409 deadline_too_close` | Accept |
| Retrieval does not reverify the signature | Accept: owner-authenticated retrieval of an already validated digest |
| G8 order/intent mismatch → `409 order_mismatch` | Accept |
| Pre-authentication budget → 429; unexpected fault → 503 | Accept as fixed, non-view responses |
| Refused attach retains the open-registration place | Accept: refusal is neither claim nor expiry |
| Grant-store failure aborts main startup | Reject: finding 2 |
| `record_synced` crash seam | Accept for process-kill tests; a throwing hook is not evidence of storage-failure behavior |
| Registration excluded from session drain count | Accept under §5.5’s stated grantee-admission/session accounting; it does not excuse publishing after shutdown |
| Restricted-profile membership and pause/withdraw now; stages/publication in WS2 | Accept |

The new tests mostly exercise observable behavior: real sockets, accepts, store contents, races, and process kills. SIGKILL tests establish process-crash recovery, not power-loss durability. The heap test has useful positive controls, but demonstrates marker absence from snapshots after work settles—not secure erasure or immediate disappearance at the claim boundary.

**Verification:** `tsc --noEmit` and `git diff --check` passed. The 14 existing witness test files are unchanged; their shared harness is modified.

**Could not verify:** runtime test results, including real-kill and heap assertions, because Vitest failed at startup with `EPERM` writing its generated config in the read-only environment. I also could not verify Linux, power-loss behavior, or the writer’s exact numbered list of 17 decisions, which was not supplied separately.
