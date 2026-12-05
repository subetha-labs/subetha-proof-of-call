REQUEST_CHANGES

- **MUST — `agents/requester/src/plan-call.ts:508` and `:510`: the post-tree refusal breaks delegated recovery.** After `treeReserve` succeeds, a recorder wins or holds `verify.lock`; the planner returns without `callNumber` or `call_reserved`. `Hire.#plan` consequently moves the seq to `refused` (`hire.ts:667`), then eventually `supplied`. On reopening, `reconcileNode` throws `tree_reservation_without_call_reserved` because the journaled seq is no longer `planning` (`hire.ts:901`). This affects existing delegated kinds despite worker-executor sub-hires being excluded from S1.

  The charge consumes both money allowance and call count along the ancestor path, reducing capacity for siblings and subsequent calls. **No repair releases it.** The existing interrupted-reservation repair deliberately retains the charge and completes the home ledger (`hire.ts:355`), but these terminal returns bypass that recovery path. Acquire/check the decision lock before charging the tree and retain it through both reservations, or explicitly preserve a recoverable interrupted state. Add a real delegated-hire regression covering both refusal branches and reopening.

- **SHOULD — `tests/requester-remote/worker-executor-verify.test.ts:926`: exercise contention inside the critical section.** The new tests cover verdict-first, reservation-first, and an already-busy lock, but their `treeReserve` hook does not actually charge a tree. Add an attempt to acquire/record after the planner’s locked check and before its append, plus the delegated recovery test above.

The round-4 check-to-append race itself is closed: exclusive creation of the shared lock prevents a recorder acquiring it between those operations. `recordUnverified` reads both records under that lock. This conclusion depends on all participants respecting the lock and nobody removing a live owner’s marker.

`verification_in_progress` is a new terminal planning outcome for existing kinds: the hire does not retry that seq. Without a tree charge, a later planning attempt can proceed after the lock clears if no verdict exists. I did not find ordinary fresh-call `verifyCall` contention here—it returns before acquiring the lock when deadlines are absent. The delegated failure above is the blocking consequence.

Reviewed the tracked changes, all three new test files, and budget/reconciliation paths. `npm run types` passed. Runtime tests and real cross-process/kill interleavings were not executed in this read-only environment; mutation-test claims were not independently verified. No files changed.
