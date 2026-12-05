VERDICT: REVISE

- **must** — `agents/requester/src/hire-ens.ts:148–169`: Snapshot selection occurs before `hireWorker` acquires `hire.lock` and rereads the record. While one invocation awaits resolution, another can persist an authenticated hire and exit `worker_gone`. The first invocation then resumes that record using its independently selected endpoint/pin, potentially sending the recorded task secret and accepting payment-driving actions from another worker. Select the snapshot and construct the client under the same lock as record loading; add a concurrent-start regression test.

- **must** — `agents/requester-mcp/src/server.ts:168–169`: Invalid ENS configuration calls `process.exit(1)` after `HireBudget.open()` creates `owner.lock`, without closing the budget. Correcting the configuration still leaves startup blocked until manual lock removal. Validate ENS configuration before acquiring the budget lock, or release ownership on this failure path.

Checks: `tsc --noEmit` passed. Runtime tests were not run because they create files and this review is read-only.
