REQUEST_CHANGES

1. **MUST — `agents/worker-service/src/executor.ts:675–677` — Recovery still ignores a storage fault.**  
   Scenario: startup finds a `proving` record, but reading its retained bundle throws an I/O error. Recovery treats this as an absent bundle, signs `prove_interrupted`, cleans up, and enables the executor. An in-memory fault-injection probe returned:
   ```json
   {"report":{"enabled":true,"reasons":[]},"state":"failed"}
   ```
   **Fix:** latch the read failure while continuing containment. Distinguish an unreadable bundle from a confirmed absent bundle; preserve the information needed to retry recovery. Also audit the startup/readiness catches that record reasons without latching.

2. **MUST — `agents/worker-service/src/service.ts:464`, `:149–163` — Task-dependent work still precedes authentication.**  
   Scenario: an attacker supplies candidate task IDs with a wrong secret—or merely omits the secret. `viewFor()` reads the task and calls `taskViewOf()` before the executor checks the envelope. Existing tasks cause transcript traversal; executor tasks additionally hash the acceptance. Unknown tasks do neither. Counting one task-store call and one execution-store call does not establish the promised uniform work path.
   
   **Fix:** validate the complete bounded envelope first, authenticate using minimal identity/digest data, and construct the full task view only after authentication. The underlying filesystem reads also remain variable-work; do not describe the entire operation as constant-time.

3. **MUST — `agents/worker-service/src/executor.ts:1117–1119` — Recovered, stopped executions are advertised as still progressing.**  
   Scenario: recovery confirms containment, but statement signing fails. The record becomes `cleanup:"done"` while retaining `attached` or `proving`. Both state queries and identical replays return that non-terminal state successfully, although no process can advance it. A probe confirmed:
   ```json
   {"cleanup":"done","answer":{"ok":true,"state":"attached"}}
   ```
   The slot is released correctly; the defect is the misleading requester response, which persists until another successful startup or expiry.
   
   **Fix:** retain the internal recovery state, but return `executor_off` for unfinished records that are not running in this process until terminal publication succeeds. Cover state queries and replays.

4. **SHOULD — `agents/worker-service/src/service.ts:517–523` — Failed supply authentication still falls through to detailed parsing.**  
   The original existing-versus-unknown v2 response oracle is removed. However, a wrong-secret v2 supply now reaches the v1 parser and returns `supply_shape`, rather than the coordinator’s single `unauthorized` answer. A v1-shaped supply additionally reaches the old `authorized()` timing branch.
   
   **Fix:** on executor-enabled services, return `unauthorized` immediately when envelope authentication fails; select the appropriate supply parser only after successful authentication. Preserve unchanged behavior for services without an executor if required.

Round-1 disposition:

| Finding | Status | Assessment |
|---|---|---|
| 1. Authentication boundary | **Partly resolved** | Three-tool response normalization works for object arguments; pre-authentication task-dependent work remains. |
| 2. Supply parser oracle | **Partly resolved** | Original response distinction removed; unauthorized fallthrough remains. |
| 3. Unexpected entries entering owned cleanup | **Resolved** | Complete classification now protects files, symlinks, and multiply claimed names during startup. |
| 4. Signing failure preventing containment/readiness | **Resolved** | Containment proceeds and readiness remains off. Finding 3 above is a consequence of the replacement behavior. |
| 5. Storage failures not disabling execution | **Partly resolved** | Most paths latch; recovery’s bundle-read catch remains a concrete exception. |
| 6. Harness portability | **Resolved** | Admissions use harness-provided bodies and handovers; the second configuration exercises differing origin, pin, and API. |
| 7. Lock backoff | **Resolved** | Six attempts wait **7.75 seconds total**: 250 + 500 + 1,000 + 2,000 + 4,000 ms, excluding startup work. The default never reaches an 8-second sleep. |
| 8. Unknown members stripped | **Resolved** | Extra members reach authenticated strict validation. |
| 9. Drain health unavailable | **Resolved** | `/health` exposes the four-state answer. |

Other requested checks:

- **Loose schemas:** HTTP bodies remain capped at 256 KiB before JSON parsing. Deep nesting can reach the handler within that byte budget, but the loose schemas use `unknown` values rather than recursively validating them. Authenticated protocol parsing applies depth bounds. I found no concrete newly unbounded handler operation here. Non-object `arguments` can still fail the SDK’s JSON-RPC/MCP envelope validation; “the SDK refuses no input” is too broad.
- **Authentication digest selection:** A task outside this mode still performs the executor-store read, hash, and comparison before rejection. The dummy comparison uses equal-sized buffers. A present task’s digest takes precedence over the retained record’s digest, so knowing only an old retained secret does not authenticate against a live task with a different secret.
- **Detailed refusals:** Apart from the supply fallthrough, I found no cross-task detailed-response bypass.
- **Latch abuse:** Restart-only recovery is acceptable fail-closed behavior. I found no valid tool argument that independently manufactures a storage exception: identifiers and sequences are bounded, and normal capacity exhaustion returns refusals. A requester can expose an existing disk fault, but that is not equivalent to creating one.
- **Health:** The response contains only aggregate executor status. Host/Origin checks are not operator authentication, so permitted network clients can observe availability; that matches the specified exposure. Compute health after access/method checks as a small cleanup.

The reported v1 flaws are not execution-authorization bypasses, but their paths also serve executor tasks. They cannot support a claim of service-wide task-existence privacy. Fix `authorized()`’s missing-task comparison before making that claim. Treat `accept_task` existence disclosure as an explicit protocol decision: public task creation already exposes identifier collisions, and the new `acceptExecutor()` also returns `task_conflict`. This need not block execution safety, but it should not be described as exclusively untouched v1 behavior.

Reviewed all nine changed files, plus relevant store, protocol, and installed SDK paths. No files changed. `npx tsc --noEmit` passed.

I could not verify runtime suite results because Vitest’s cache write was denied, measured timing distinguishability, real-runner compatibility, actual process containment, or filesystem/power-loss recovery.
