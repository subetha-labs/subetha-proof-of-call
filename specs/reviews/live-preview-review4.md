- **Verdict: REQUEST_CHANGES**

- **Findings**
  1. **[P2] A restart can clear clock protection while an earlier mandate remains spendable** — `live/preview/server.ts:963–964` (related: `781`, `825–827`).
     
     Reproduced: admit a known task, then have status requests fail. At monotonic minute 15, step the wall clock backward 10 minutes. Admissions correctly stop, but at monotonic minute 23 the watcher persists `timed_out`; wall time and persisted `lastSeenWall` are now minute 13. Restarting finds neither a backward-clock discrepancy nor an open run and permits admission, although the original 20-minute mandate remains unexpired.
     
     `lastSeenWall` advances only on saves, so unsuccessful watcher ticks do not preserve the earlier observed time. The lifetime cap remains intact, but the restart loses the intended protection against admitting another run.
     
     **Smallest fix:** when the watcher reaches its monotonic deadline after detecting clock drift, persist the run as `uncertain`, retaining its original wall deadline, rather than terminal `timed_out`. A restart must continue blocking until that deadline. Add this failed-status → backward-step → timeout → restart regression test; the existing restart test only steps backward past an already-saved timestamp.

- **Carry-overs to record**
  - The other three round‑3 fixes are present: conservative POST classification, ambiguity retained until explicit acknowledgement, and “Reserved budget” with “Paid” conditional on the inbound transaction.
  - No request-controlled submit parameters or concurrent-admission bypass found. Public outcomes are rebuilt field by field, and page rendering uses text nodes.
  - Deploy exactly one preview process per state directory; preserve the state across restarts. Set the exact public origin, disable development mode, and have the trusted proxy overwrite `X-Forwarded-For`.
  - Defaults bound exposure to **0.66 test zUSDC**. Distributed visitors can exhaust the lifetime allowance in a little over a day; failed admitted runs also consume it. Monitor `acceptingRuns` and `stoppedBecause`, not merely `/healthz`’s HTTP status.
  - Reviewed the preview server/README, both preview test files, and requester submit/client/core integration. **TypeScript check passed.** The clock regression was reproduced entirely in memory. The filesystem-writing test suite was not run under the read-only constraint. No files changed.
