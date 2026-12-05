REQUEST_CHANGES

1. **Approve — `requester-executor-transport.test.ts`.** The fake binary exits with code 7 when its incomplete stream closes, supporting the diagnosis. SIGSTOP keeps a token-bearing member alive after the supervisor dies; SIGKILL can terminate it while stopped. This strengthens the live-process cleanup exercise. The unchanged assertions check cleanup outcomes, though they do not independently prove read/delete ordering.

2. **Approve — `gateway-double.ts`.** Disabling the server’s idle keep-alive timeout removes the identified race from this shared fixture. Explicit teardown still closes connections, and scripted connection failures remain available. Node documents that `keepAliveTimeout = 0` disables this timeout; the precise failure threshold also depends on Node’s timeout buffer. [Node HTTP documentation](https://nodejs.org/api/http.html#serverkeepalivetimeout)

3. **Request changes — `delegated-service.test.ts:486–510`.** Clock injection is appropriate, but the late-restart assertion does **not distinguish the intended regression**:
   - Publishing the hire sets `deadlineAtMs` to approximately `atMs + 60_050`.
   - Restart schedules the minimum of the child deadline and that wall deadline.
   - If restart incorrectly uses `this.now() + childWaitMs`, the late restart still closes after **49 ms**, passing the 10-second poll with the same reason and answer.

   Arrange a wall deadline comfortably beyond the late restart’s observation window, so granting a fresh child wait actually fails this test. This masking issue also existed in the old timing assertion. The separate 400 ms sleep → 3-second poll change is reasonable.

**(a)** A bounded re-list is sound hardening if it retains all identity checks and refuses cleanup while ambiguity persists. Never signal an unidentified member or infer emptiness merely because its token disappeared. A subsequent complete listing showing neither members nor token bearers supplies the existing required evidence.

**(b)** A bounded retry is worth considering, but this reserve endpoint is **not currently idempotent**: `postSlot` rejects an outstanding reservation with `no_capacity`, rather than returning the previous slot. A lost success response therefore cannot be transparently recovered by retrying. Add replay semantics keyed to the authenticated principal and request identity before treating arbitrary ambiguous failures as safely recoverable.

Reviewed all three changed files and the related executor, recovery, service-timer, transport, and gateway paths. `git diff --check` and TypeScript checking passed. No files changed. I did not run the filesystem-writing test suites under the read-only constraint or independently reproduce the reported process-list frequencies and starvation experiment.
