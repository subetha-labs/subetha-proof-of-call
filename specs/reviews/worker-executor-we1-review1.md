REQUEST_CHANGES

- **MUST — Complete the assigned WET-20 coverage.** `tests/integration/worker-executor-inherited.test.ts:62,85,129,151`: importing E1 with the capability enabled still exercises its original transports. The additional cases do not cover every inherited-table row through worker-executor: missing/thin areas include aggregate budget exhaustion, grant-path lapse/restart recovery, byte/buffering limits and destroy-on-end, adversarial supervisor containment/gating, failed proof/decryption, and v2 supply-timeout/restart-answer behavior. Environment and core-limit assertions alone do not establish containment. Add the missing cases or identify existing tests that satisfy each row **in this mode**.

- **MUST — Exercise uncertain attachment across requester death.** `tests/integration/worker-executor-kill.test.ts:229,394,445`: all paid kill cases recover successfully; restart explicitly waits for worker completion. None establishes that `attach_outcome_unknown` survives a real requester kill, remains unresolved while the authenticated view is unavailable, and resolves without another purchase/attach. This is expressly part of WET-12. Also add grant/session recovery across a gateway restart for the inherited recovery row; `restartGateway()` currently has no caller in these new tests.

- **MUST — Close the plaintext-scan gaps.** `tests/integration/worker-executor-kill.test.ts:196,206,221–223`; `tests/integration/worker-executor-e2e.test.ts:150,569`; `tests/integration/worker-executor-old-worker.test.ts:86`:
  - Exclude the exact fixture/control files, not the entire binary directory via `startsWith(binDir)`.
  - Include `RESPONSE` in requester output and worker-log scans in kill cases.
  - Scan the listening-service case’s complete application-controlled root, not only its three worker directories.
  - Scan old-worker captured output and application-controlled artifacts, including its extracted working tree, excluding dependencies explicitly.
  
  Worker run roots are covered in the ordinary kill cases. Retention assertions establish immediate cleanup and stored deadlines, **not actual deletion at those deadlines**; describe that evidence accurately.

- **MUST — Preserve the non-description assertions of the skipped tests.** `tests/integration/worker-executor-inherited.test.ts:47–56,177`: description equality does not compensate for skipping the old-reader/current-reader parsing checks or the inherited setup refusal for an unlisted payer. Retain those assertions against the mode-enabled description, adapting only the expected mode lists.

- **SHOULD — Make old-build extraction genuinely bounded and distinguish failure from absence.** `tests/integration/worker-executor-harness.ts:1198–1211`: synchronous `git`/`tar` calls have no timeout; Vitest’s hook timeout cannot interrupt a blocked `spawnSync`. An archive failure also silently becomes “old commit unavailable.” Add subprocess timeouts, throw on archive failure after successful commit lookup, and clean up if symlink creation fails.

- **SHOULD — Fail closed when process inspection fails.** `tests/integration/worker-executor-harness.ts:1073`: returning `[]` when `ps` fails lets both cleanup and “no processes remain” assertions succeed without evidence. Report inspection failure instead.

The implemented kill mechanism is sound on inspection: separate OS requester, liveness immediately before SIGKILL, asserted SIGKILL exit, and durable-state checks. The filesystem pause follows the real directory fsync; `verdict_line` intentionally stops before the ledger write, after `verdict.json`. Successful cases have positive lower bounds, so their money/attach assertions are not merely vacuous maxima.

`removeLeftoverLocks` removes only entries with the four authorized names, recursively within those entries; it does not follow directory symlinks or independently remove handover/session/prove locks, quarantine markers, or records. It runs after confirmed requester death. I found no live requester descendant holding these locks.

Worker kills belong to WK3; witness kill mechanics belong to WS1/B1. WE1 still needs the recovery integration noted above. The timeout boundary matrix already exists in WR2’s tests; the specification does not clearly require every timing case crossed with SIGKILL. A real old worker rejecting v2 satisfies WET-13—forcing that build to produce a v1 acceptance is unnecessary. Using `restricted` is appropriate for the current release gate.

Reviewed all six named files and the cited specifications. Tracked/staged diffs are empty. Old/current dependency manifests and lockfiles match; sharing `node_modules` does not substitute new application code. Missing-commit cases explicitly call `context.skip()`.

**Not verified:** runtime results, shallow-clone reporter output, full mode-off suite, or the claimed five consecutive runs. This read-only environment prevents running these artifact-writing tests.
