REQUEST_CHANGES

Round-1 findings:

| Finding | Status |
|---|---|
| 1. Quarantine durability | **Resolved**: marker-first persistence, record reconciliation, and repair cover the identified interrupted-write cases. |
| 2. Cross-process exclusion | **Partly resolved**: active requester ownership is protected; abandoned home-wide prove ownership remains unsafe (below). |
| 3. Prove deadline | **Partly resolved**: startup delays are covered; forward clock changes during execution are not. |
| 4. Boot identity | **Resolved**: stable UUIDs replace the clock heuristic; uncertain identities fall back to process inspection. |
| 5. Pending upstream acquisition | **Resolved** for the reported cases: pending acquisition prevents completion, and late/already-closed upstreams are handled. |

1. **MUST — `agents/requester/src/transport-requester-executor.ts:386`: taking over `prove.lock` does not establish that the previous prover stopped.**  
   **Scenario:** requester A dies while proving call 1. Its supervisor begins shutdown, but the prover remains alive during the three-second SIGTERM grace. Requester B, collecting already-paid call 2, sees A’s PID gone, replaces `prove.lock`, and starts another prover. B checks only call 2’s recorded groups. Both provers can therefore run simultaneously. If A’s supervisor also died, the overlap can persist indefinitely.  
   **Fix:** retain enough information in home-wide prove ownership to identify the previous run, and confirm that run’s group empty before allowing another call’s prover. Ambiguous cleanup must block proving across the home. Add a cross-process regression that kills the owner while its prover remains alive.

2. **MUST — `agents/requester/src/transport-requester-executor.ts:198`: a lock-creation exception leaves an unreleasable lock.**  
   **Scenario:** exclusive creation succeeds, then `writeAll` fails—for example, on a full disk. The `finally` closes the descriptor but leaves an empty or partial file. No release callback reaches the caller. All subsequent acquisitions reject the malformed lock, even after disk space is restored and the process restarts. For `prove.lock`, every call in the home loses access to proving. A successful write followed by failed `fsyncSync` similarly leaves a lock owned by the still-live process.  
   **Fix:** on initialization failure, remove the file this invocation exclusively created before rethrowing, using ownership/inode checks as necessary. Test write and fsync failures for both lock types.

3. **MUST — `packages/runtime/src/gated-supervise.mjs:153`: `--until` becomes a relative timer once the gate opens.**  
   **Scenario:** the gate opens with 60 seconds remaining. Ten seconds later, the system clock advances by two minutes. The absolute deadline has passed, but the supervisor continues for roughly another 50 seconds because it never checks wall time again. A prover finishing during that interval can also be published: the success path at `transport-requester-executor.ts:777` has no deadline recheck.  
   **Fix:** monitor the absolute deadline while running, retaining a monotonic duration cap so backward corrections cannot extend execution. Recheck the deadline before accepting/publishing successful output. Add forward/backward clock-change regressions.

Other requested checks:

- I found no lock-order cycle involving `verify.lock`, `session.lock`, and `prove.lock`. Exceptions inside acquired ownership reach the release `finally`; finding 2 concerns acquisition itself.
- Token revalidation and exclusive creation prevent the inspected takeover races from producing two lock owners. Leftover guards conservatively block takeover, although the initial creation path bypasses a guard when the lock file is absent.
- The 20-minute wait is not an overall bound: in-process queue waiting occurs before its timer starts. This is an availability limitation, not a demonstrated exclusion failure.
- I found no independent harmful scenario from the session’s 60-second finishing grace, assuming the front enforces its forwarding deadline.
- The in-memory quarantine is conservative and process-lifetime sticky. Marker repair does not delete run output or clear terminal failure records.

Reviewed all 11 changed files and the surrounding verifier, filesystem helpers, and design requirements. `npm run types` and `git diff --check` passed; no files changed.

I could not verify runtime tests, actual clock-change behavior, macOS/Linux containment, or production-front deadline enforcement. Tests that create fixtures or artifacts were not run in this read-only environment.
