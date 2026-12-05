<!-- Witness gateway, independent review round 2: Codex CLI, gpt-6-astra, read-only, 2026-12-05, on the round-1 fixes
and the switch to the final T3b facts read. Verbatim output. All three findings applied afterwards (scheduler
re-checks the fence before starting a dispatched job; fatal checks after every await and before any state change,
spawn or directory change; bundle files of failed/expired records reconciled), with regression tests; not
re-reviewed (one re-review was allowed). -->

VERDICT: REVISE

1. **must** — `witness/src/scheduler.ts:110`: **A dispatched-but-not-started job survives `fence()`.** `#pump()` removes the job from the queue before scheduling `setImmediate`; fencing clears only the remaining queue. Reproduced with `enqueue(); fence(); await drain()`: `{fenced:true, ran:true}`. Thus the round-1 fencing fix remains incomplete. Recheck `#fenced` inside the callback before invoking `next.job()`, while still clearing `#running` and resolving drain waiters. Add this exact regression test.

2. **must** — `witness/src/gateway.ts:701`: **Fatal state does not stop the active execution’s continuation.** When `nodeExec` reports cleanup failure, it invokes `cleanupFailed()` and resolves with code 124. The gateway then publishes `failed` and removes the execution directory while the executor group may still be alive. Likewise, a fatal condition during the awaited facts read can still be followed by a session spawn. `#guarded` checks fatal state only when an exception occurs. Check fatal state after asynchronous boundaries and before spawning or modifying execution artifacts; leave the record, ticket and directory for containment-checked restart recovery. Test cleanup failure from the running executor and fatal fencing during a pending facts read.

3. **should** — `witness/src/gateway.ts:276`: **Incomplete stored bundles can escape retention permanently.** A crash between the bundle-file publication and digest publication leaves an incomplete pair. If runtime session output is subsequently missing, recovery marks the record failed but leaves those bundle files. `evict()` handles only bundle-ready records and eviction tombstones, so these files are neither counted nor removed. Reconcile leftover bundle files for failed/expired records, including interrupted cleanup, and test the crash between the two publications.

`PublishUncertain`, terminal-write fencing with `#held`, eviction-tombstone reconciliation, and periodic maintenance otherwise address the named round-1 issues. Waiting for authenticated owner credentials on recovered admissions preserves the original payer authorization.

Validation: `npm run types` passed; the filesystem-free scheduler reproduction confirmed finding 1. The witness suite was not run because it writes temporary files and this review environment is read-only. No files changed.
