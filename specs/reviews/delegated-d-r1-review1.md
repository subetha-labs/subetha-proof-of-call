VERDICT: REVISE

**MUST**

- `agents/requester/src/hire.ts:457` — Reconciliation checks only calls reaching `planning`. Previously supplied calls and completed children bypass ledger/tree comparison. A missing reservation line can therefore leave ancestor usage understated while subsequent calls proceed. **Fix:** reconcile every node’s reservations and call records against the journal before resuming any work; reject missing or mismatched lines, including for supplied seqs.

- `agents/requester/src/budget-tree.ts:243` — `readHireSeqs` validates neither history states/transitions nor their binding to the journal. A corrupted `supplying` payload is sent directly; a corrupted `supplied` state silently skips recovery. **Fix:** strictly validate histories, unique seqs, action digests, payloads, and their correspondence to `child_bound`/`child_refused`/`child_ended` before network activity.

- `agents/requester/src/child-runner.ts:544` — A child can sign delegated claims containing `childTaskId`; `hire.ts:792` removes those claims from `worker-answer.json`. `answeredOrNot` then supplies the reduced claims with the original signature and `answerSignatureValid: true`, although that signature does not authenticate the supplied claims. **Fix:** reject child references in depth-one answers and verify the exact answer/claims/transcript represented by `ChildResult`.

- `agents/requester/src/child-runner.ts:468` — Real process death leaves `hire.lock` and possibly `plan.lock`. After clearing the outer lock, restart cannot resume those homes; a child’s `hire_in_progress` return can become a terminal child result. Exception-based crash tests release these locks in `finally` and miss this. **Fix:** report all blocking stale locks with actionable recovery information, preserve unfinished children on lock failures, and add subprocess-kill recovery tests. Do not automatically delete stale locks.

- `agents/requester/src/hire.ts:354` — DB-7(b) reconstruction has another crash window: after reconstructed `call_reserved`, before `call_purchase`. Next restart treats this as ordinary case (a), supplies `not_verified/not_signed`, and loses the required terminal `failed/reservation_interrupted`. **Fix:** persist an interruption marker before reconstructing the reservation, and complete that recovery idempotently. The reconstruction approach preserves accounting, but is not crash-complete as written.

- `agents/requester-mcp/src/core.ts:666` — Resumed tasks enter `#runEns`, whose expiry guard at line 588 skips all recovery after mandate expiry, including already-paid calls and pending child-result supplies. **Fix:** allow reconciliation of existing work after expiry; prohibit only new spending. Test restart after expiry with a paid child awaiting completion.

- `agents/requester-mcp/src/core.ts:669` — A crash after `hire.ts:799` persists `ended: done` but before `#finish` saves the verdict leaves the daemon registering a completed task without rebuilding its missing verdict. **Fix:** distinguish terminal hire state from completed result materialization and regenerate missing verdicts from saved evidence without contacting workers or purchasing.

**SHOULD**

- `agents/requester/src/hire.ts:490` — Ending with `seq_conflict` preserves uniqueness, but differs from DH-4’s specified `hire_seq_conflict` response. **Fix:** explicitly document the terminal-parent interpretation in the spec and test both call→hire and hire→call conflicts.

- `packages/toolkit/src/serve.ts:49` — Secret detection occurs after truncation, allowing a secret crossing the truncation boundary to leak partially. **Fix:** check the original line before truncation; use byte length for rotation accounting at line 57.

**NIT**

None.

Reviewed the R1 implementation and tests against the full spec and frozen formats. No files changed. `npm run types` passed. Targeted integration tests could not start because the read-only sandbox blocked Vite’s temporary config write.
