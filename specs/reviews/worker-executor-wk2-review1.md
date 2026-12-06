REQUEST_CHANGES

1. **MUST — `agents/worker-service/src/executor.ts:725,733,737,1009` — Unauthenticated responses and work are distinguishable.** Malformed `execute_call` returns `handover_invalid`, while a well-formed request with a wrong secret returns `{"error":"unauthorized"}`. MCP schema failures introduce another response path. Known-task failures skip execution-store reads; unknown-task failures perform synchronous reads, and retained records introduce additional parsing/hash work. This violates the authentication boundary explicitly requested here, although the malformed-input test follows design 7.2’s original wording. **Fix:** normalize unauthenticated failures, including malformed tool arguments; use a uniform authentication lookup/comparison path with dummy comparisons for missing records. Preserve detailed refusals for authenticated callers. Add handler-level negative tests and timing/work-order checks.

2. **MUST — `agents/worker-service/src/service.ts:500` — `supply_result` exposes executor-task existence before authentication.** Parser selection depends on the stored task. A syntactically valid v2 supply with an incorrect secret returns `unauthorized` for an existing executor task but `supply_shape` for an unknown task. I reproduced those exact responses with a read-only, in-memory probe. **Fix:** authenticate the bounded task identity/secret envelope before selecting the task-specific supply parser; return the same unauthorized answer for missing tasks and wrong secrets.

3. **MUST — `agents/worker-service/src/executor.ts:487,511` — Unexpected non-directory entries can enter automatic owned cleanup.** If an unfinished execution’s `runToken` names a regular file, the executor calls `recover({kind:"execution", entryPresent:false})` before subsequently classifying that file as unexpected. Execution-origin quarantines have the same problem. The supplied fake deletes the named file on this path. Thus automatic recovery can delete an unexpected entry, contrary to design 7.4. **Fix:** classify the complete listing before invoking recovery. A present non-directory entry must never enter an owned-removal path; retain/quarantine it and keep the executor off. Test files and symlinks matching execution and quarantine tokens.

4. **MUST — `agents/worker-service/src/executor.ts:480,393` — Signing failure prevents containment, and startup can nevertheless enable the executor.** Missing `taskOf`, a missing task, or a rejected signature causes recovery to skip the runner entirely. Recoverable order/session plaintext remains on disk. If the run directory is absent, readiness checks only for `cleanup:"unconfirmed"` and ignores the still-`pending` obligation and `statement_unavailable` reason. My in-memory probe returned:
   ```
   { enabled: true, reasons: ["statement_unavailable"] }
   recoverCalls: 0
   ```
   **Fix:** make containment independent of statement creation. Attempt recovery for every eligible obligation, retain the information needed to finish its statement, and prohibit readiness while startup cleanup remains unresolved or a fatal reconciliation error remains.

5. **MUST — `agents/worker-service/src/executor.ts:678,701,749,1013,1123` — Store failures do not actually switch the executor off.** These catches return one `executor_off` response or merely log, without clearing readiness. For example, an unreadable retained record can make `execution_state` fail while `enabled()` remains true and the service continues signing new v2 acceptances. The store’s cached slot consistency is not a substitute for the executor recording every observed storage fault. **Fix:** consistently latch storage failures into executor-off state, including collection and bundle-read failures; permit re-enablement only after explicit successful reconciliation. Add fault-injection tests checking subsequent acceptance, reservation, and admission.

6. **MUST — `tests/worker-service/executor-fakes.ts:532,541` — Part 1 is not reusable against the real runner as supplied.** `makeBed` uses the harness’s witness origin and binary digest, but `reserveFor` constructs accepted views with the fake defaults, and `admitCall` signs grants for the fixed example origin. A real harness with a local witness or actual binary digest fails with `witness_not_allowed` or `binary_pin` before reaching the runner. `prepareCall` only fixes the direct runner test. **Fix:** let the harness prepare valid executor admissions—including accepted task, pin, origin, registered grant/order and deadlines—and use that path throughout Part 1. Validate portability with a second harness whose origin and digest differ from the defaults.

7. **SHOULD — `agents/worker-service/src/main.ts:55` — Lock acquisition lacks the required backoff.** A transient `locked` during another process’s acquisition exits the service immediately. Reconciliation correctly does not proceed, but the binding WK1 retry requirement is missing. **Fix:** retry `locked` with bounded backoff before serving tools; distinguish it from other startup failures.

8. **SHOULD — `agents/worker-service/src/mcp.ts:97,222` — Strict top-level validation is bypassed over MCP.** `sentOf` discards unknown members before the strict protocol parser sees them. A hand-over with an extra top-level member can therefore be accepted over MCP while the direct executor test rejects it. **Fix:** preserve unknown members for validation or reject them at the boundary, with fixed, sanitized errors. Test this through the real handler.

9. **SHOULD — `agents/worker-service/src/mcp.ts:257` — Drain health is not exposed.** `WorkerExecutor.health()` exists, but the HTTP listener only serves `/mcp`; nothing publishes the specified `executor:"drained"` health answer. **Fix:** wire executor health into an operator-visible health response and test pause → paused → drained.

The writer’s decisions:

| Decision | Verdict |
|---|---|
| Internal `EXECUTOR_UNAUTHORIZED` sentinel | Accept the representation and service mapping; reject the inconsistent surrounding failure paths above. |
| `unknown` inputs; malformed grant deferred until after authentication, replay and checks 4–5 | Accept. The protocol parser guarantees the remaining envelope is valid; existing executions correctly return conflict. |
| `StoredTaskView.executor.deliverySha256` | Accept: it preserves the acceptance’s pin across configuration changes. |
| Optional `taskOf` | Reject as currently implemented: omitting it disables essential recovery behavior. |
| Optional `storageCheck`, `log`, `collectEveryMs` | Accept as trusted dependency/test seams. Production wiring uses the real storage check and collector default. |
| Restarted tasks remain live | Accept while an unsupplied request remains within its deadline. |
| Existing reservation honored while paused | Accept; consistent with drain semantics. |
| Unexpected run-root contents at reservation disable execution until restart | Accept as conservative containment. |
| Terminal state published with `cleanup:"unconfirmed"` | Accept; terminal outcome and containment are separate, provided capacity remains held. |
| MCP refusals use `isError:true` | Accept. |
| Execution/run-directory configuration rules | Accept the lexical separation rules, including a dedicated execution directory beneath the data directory but outside `tasks/`. |

The accepted-target validation covers all five substitution cases against the persisted v2 body. Order canonicalization/digest/id checks, requester signature, worker grantee, witness allow-list, and all three 27,000 ms margins are present. Well-formed replay lookup precedes admission checks. The v1 projection occurs before brain construction; response release requires matching digests. Consumption, retention values, and normal cleanup-before-slot-release ordering look correct.

Part 2 correctly uses only the deliberately invalid fake. Missing negative coverage includes the findings above, rejected `on` callbacks preventing further guarded actions, and failures during recovery publication. Several current tests encode the implementation’s behavior rather than the stronger requested boundary.

All nine changed files are within WK2 ownership. Pre-existing worker-service test files are untouched. `npx tsc --noEmit` passed. The focused Vitest command could not start because its config-cache write was denied by the read-only environment.

I could not verify the 155 existing tests’ runtime results, the full new suite, measured timing distinguishability, real-runner compatibility, actual process containment, or filesystem/power-loss recovery.
