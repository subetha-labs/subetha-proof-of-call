VERDICT: REVISE

| Original finding | Status | Assessment |
|---|---|---|
| **must:** aggregate budget resets | **Partially fixed** | Durable reservations survive restart, crashes before worker start, and task-creation failure. A committed hire without a task conservatively consumes allowance. Stale-lock takeover still permits two owners. |
| **must:** invalid environment ceilings widen authority | **Fixed** | Defaults apply only when absent; malformed values reject startup. Total `0` disables hiring; per-call `0` prevents creating any valid mandate. |
| **must:** guard misses payment credentials | **Fixed** | Registers the whole header, decoded signature/nonce, owner key, private order value and requester secret key. Narrowing avoids registering public order/response values. Text replacement preserves calls, verdict classifications and ledger accounting; the final guard can withhold an entire result but cannot erase spending. |
| **must:** filesystem-isolation overclaims | **Partially fixed** | README/spec accurately describe trusted executable code, shared UID and restricted model interface. One tool description retains an absolute overclaim; see below. |
| **must:** process cleanup | **Fixed** | Supervisor process groups, escalation, awaited cleanup, queue gating and shutdown handling address the original defect for the trusted local workers. |
| **should:** ignored worker startup/exit failures | **Fixed** | `worker_gone` promptly produces failure while retaining paid-call accounting. The optional seam is absent from the existing CLI caller, preserving live-service agent-mode behavior. |
| **should:** loader resolution outside repository | **Fixed** | Parent resolves `tsx` to an absolute module URL. |
| **should:** missing boundary tests | **Fixed** | Requested categories now have coverage, including real child processes. Concurrent stale takeover and decoded credential components need additional tests. |

- **must — `agents/requester-mcp/src/budget.ts:76–83,165`: stale-lock takeover races.** A and B both read the dead owner. A unlinks it, acquires a fresh lock and loads the budget. B then unlinks **A’s lock**, acquires its own and loads the same budget. Both can commit independently, overwrite reservations and exceed the ceiling; either can also unlink the other’s lock during `close()`. **Smallest demo fix:** refuse stale locks and require operator removal while servers are stopped; update the takeover documentation. Automatic recovery needs serialized ownership acquisition, not another read-before-unlink check. Add a controlled concurrent-takeover regression test. **This blocks merging to `main` and using this revision in the recording, even within the stated testnet scope.**

- **should — `agents/requester-mcp/src/server.ts:50`: remaining isolation overclaim.** `create_mandate` says “The worker never sees the amounts,” although its executable can read requester files under the shared UID. **Smallest fix:** use “The task given to the worker names the allowed APIs, not the mandate amounts.” README/spec otherwise distinguish the boundaries adequately. Follow-up, not an additional recording blocker.

- **should — `tests/requester-mcp.test.ts:566`: decoded-header coverage missing.** Current credential tests use an opaque bearer canary, leaving signature/nonce extraction unexercised. **Smallest fix:** add a realistic base64 JSON header and echo its signature and nonce separately; assert redaction, unchanged paid-call totals, and public fields remaining visible. Follow-up.

`reportFile` is correctly relative to the data directory; `reportFileAbsolute` remains useful and acceptable for this local tool.

Reviewed the requested source, documents and tests plus supporting reservation, filesystem, supervisor and CLI paths. `npm run types` passed. Runtime tests were not run because they write files in this read-only environment. No files changed.
