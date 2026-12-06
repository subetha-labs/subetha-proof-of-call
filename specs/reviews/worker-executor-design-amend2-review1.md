REQUEST_CHANGES

- **MUST — Design §8.4, line 1271:** “all three when the member and the ledger disagree” overstates the task-row behavior. `agents/requester/src/task-verdict.ts:75–84` returns the individually missing flags whenever any are missing; it returns all three only when none are missing but attribution cannot be established. For example, saved `attributed:false`, `statement:false`, with ledger `attributed:true` produces only `statement` missing. The report does discard all three on disagreement (`agents/requester/src/report.ts:173–174`). Describe these behaviors separately.

- **MUST — Design §10, line 1405:** The “statement missing / invalid” row now says the record keeps `statement_missing`, contradicting the following rows. That code applies to an absent statement; malformed statements produce `statement_malformed`, and substantive failures produce their corresponding codes (`packages/protocol/src/execution-grant.ts:1253–1261`; `agents/requester/src/worker-execution-port.ts:359–393`). Rename this row to “statement missing.”

- **SHOULD — Design §2:** Refresh the acknowledged stale references. The timed purchase implementations are at `agents/requester/src/router.ts:196–213` and `:284–304`; the planner passes the timeout at `agents/requester/src/plan-call.ts:520`. These reference-only defects need not block this amendment.

- **SHOULD — Tasks §4A:** Document the optional transport constructor members at `agents/requester/src/transport-worker-executor.ts:118–132`, including `acceptanceSha256`, `sleep`, `pollMs`, `maxPollMs`, and `lockWaitMs`. Their omission need not block this amendment. The separate `WorkerExecutorModeDeps.sleep` **is** documented in the added block.

The remaining amended behavior and added signatures match the inspected implementation. The largest-bundle adapter test uses the real MCP client and pinned fetch (`tests/requester-remote/worker-executor-adapter.test.ts:155–197`); deployment-proxy verification remains WE2 work, correctly identified as pending.

Reviewed both documentation files against the requested source files and supporting parser, attribution, MCP, and test code. Tasks §10 is untouched. No added secret or absolute local path found. `git diff --check` passed; no files changed.

Not independently verified: runtime test results, the exact historical 350,370-byte measurement, deployment-proxy behavior, or historical review acceptance. This was a static, read-only review.
