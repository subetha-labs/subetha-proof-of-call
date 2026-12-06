- **Verdict: APPROVE**

- **Findings:** No material defects found for the disposable, capped testnet preview. The round-4 finding is fixed:
  - `live/preview/server.ts:975` preserves `uncertain` and the original wall deadline when monotonic time expires first.
  - `live/preview/server.ts:828` retains the highest observed wall time; `:859` writes it on every service save.
  - `tests/preview/preview.test.ts:813` meaningfully checks failed status requests, rollback, monotonic timeout, persisted state, restart blocking, and successful resumption after a clean restart past the deadline.

- **Carry-overs to record:**
  - Deploy exactly one preview process per private, persistent state directory. Never reinitialize lost state or restore an unreconciled older counter.
  - Set the exact public HTTPS origin, disable development mode, and configure the trusted proxy to overwrite `X-Forwarded-For`. Apply TLS and slow-client controls at the proxy.
  - Clock-change shutdown remains latched: recovery requires a clean restart after clock correction; merely waiting does not re-enable that process.
  - Public callers can exhaust the allowance. Defaults bound spending to **0.66 test zUSDC**, but several addresses can consume all 60 runs in a little over a day. Sensible spending protection; no guarantee of availability for a later judge.
  - Reviewed the five changed files plus requester socket/core integration. `tsc --noEmit` passed. Tests were inspected, not executed because they write temporary state; no files were modified.
