REQUEST_CHANGES

1. **MUST — `witness/src/session-store.ts:113`: filesystem errors can become “no claim.”**  
   `existsSync()` returns false for lookup failures, including inaccessible parent directories. If an existing `sessions/` directory becomes inaccessible, the view can falsely return `404 session_not_found`; more seriously, execution admission can see no session and publish an execution in the still-accessible execution store. This breaks M-3.  
   **Fix:** read directly, returning absent only for an actual `ENOENT`; propagate permission/I/O errors. Test inaccessible session storage against both the view and execution admission.

2. **MUST — `witness/src/verifier-front.ts:216`, `:242`: a paused client’s FIN does not reliably cancel admission.**  
   During a delayed facts read, the requester can close gracefully. A paused readable can retain EOF without emitting `end`/`close`; `destroyed` remains false and `writable` true. Both callbacks therefore report a live client, allowing publication and consumption of the Verifier accept after the requester has gone. The existing cancellation test supplies a boolean directly and bypasses this wire behavior.  
   **Fix:** implement bounded pre-101 disconnect detection, including EOF, without forwarding payload. Rejecting early payload is an allowed approach. Add an actual socket test that sends FIN while facts are blocked, then releases facts and asserts no claim or dial. Merely adding an `end` listener to the paused socket is insufficient.

3. **MUST — `witness/src/gateway.ts:1088`: the dial timeout does not cancel the connection.**  
   The two-second timer rejects a promise but leaves the underlying connecting socket alive. With a dropped/delayed loopback handshake or saturated listen backlog, the gateway records failure and returns capacity while TCP continues attempting to connect. It can subsequently consume the Verifier accept; a never-settling connection also retains resources beyond the advertised timeout.  
   **Fix:** make the production dial cancellable and destroy its socket when the timeout fires. Preserve the late-result safeguard for injected dial implementations. Test that timeout closes the pending socket, not merely that admission returns 502.

4. **MUST — `witness/src/verifier-front.ts:150`, `witness/src/gateway.ts:106`: F-5’s buffering bound is not enforced.**  
   A high-water mark is a backpressure threshold, not a maximum allocation or chunk size. A slow destination can retain a 64 KiB write while the paused source buffers additional bytes. The writer’s acknowledged excess directly violates “at most 64 KiB held … per direction”; accounting does not satisfy that requirement.  
   **Fix:** bound actual read allocations and combined retained read/write data, or obtain an explicit specification amendment. Test retained bytes with a blocked destination and large TCP writes; asserting `readableHighWaterMark`/`writableHighWaterMark` is insufficient.

5. **SHOULD — `tests/witness/verifier-front.test.ts:927`, `:950`, `:976`: strengthen boundary tests and reduce timing dependence.**  
   Cancellation is tested through injected flags, while the slow-header test explicitly leaves trickling connections open. Short sleeps and exact ordering from staggered delays can fail under loaded CI. Missing wire cases include pre-101 FIN, a pending dial timing out, and actual buffering under backpressure.  
   **Fix:** use explicit barriers for ordering, test observable teardown, and retain generous outer timeouts. Keep proxy header-deadline verification assigned to B3.

Deviation decisions:

| Deviation | Decision |
|---|---|
| **1 — No `live/src/main.ts` edit** | **Accept.** It already calls `startWitnessServer`, which now mounts the handler. |
| **2 — Optional configuration/dependency defaults** | **Accept.** Defaults are fail-closed for admission and preserve existing harness compatibility. |
| **3 — Accounting-only 64 KiB compliance** | **Reject.** Finding 4. |
| **4 — Listener-wide 32 KiB high-water mark** | **Accept as configuration**, but it does not establish F-5 compliance. Existing-route regression tests remain necessary. |
| **5 — Budget begins in `attachSession`** | **Accept for this synchronous handoff.** Prefer carrying an absolute deadline from the upgrade callback and checking elapsed time as well as the timer flag. |
| **6 — Deadline/8 MiB now; idle timer in B2** | **Accept.** Consistent with the stated overlap and B2 ownership. |
| **9 — Sentinel, non-session upgrade 404, missing-Host parser 400, fatal/unreadable responses** | **Accept the stated choices.** The unreadable-record handling must first satisfy finding 1. |

The shared payment mutex, authentication/signature binding, facts-only loopback target, publication-before-dial ordering, recovery state transitions, and log/record field selection otherwise follow the intended design. The failure suite genuinely launches gateway processes and sends SIGKILL; it is not merely simulated recovery.

Reviewed all eight changed files, the committed wire contract, relevant Router-facts/store/limits code, live mounting, and the referenced specifications. Changed-file ownership stays within B1; no unrelated B2 implementation was found.

**Verification limits:** `npx tsc --noEmit --incremental false` passed. `npx vitest run tests/witness` could not start because the read-only sandbox rejected Vite’s temporary file. TCP reproduction was blocked by `listen` EPERM; an in-memory paused Duplex did confirm the EOF/state issue underlying finding 2. I could not verify passing wire/crash tests, real backpressure memory measurements, or Caddy behavior. No files were changed.
