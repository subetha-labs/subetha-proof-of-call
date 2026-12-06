APPROVE

Round-1 findings:

1. **Resolved — storage errors.** Both stores read directly and propagate permission, I/O, missing-directory, and malformed-record failures. Admission fails closed.
2. **Resolved — pre-101 FIN.** `watchClient` actively reads during authentication, detects FIN and early payload, and cancels admission. Actual socket tests cover both cases.
3. **Resolved — dial timeout.** The production timeout destroys the connecting socket. Late connections are destroyed; the injected dial retains its late-result safeguard.
4. **Resolved against the amended 256 KiB requirement.** Production socket configuration and one-write-at-a-time forwarding support the stated bound. Blocked-destination measurement tests were added. I could not independently run those TCP measurements.
5. **Resolved — boundary tests.** Explicit barriers replace staggered ordering, teardown is asserted, and FIN, dial timeout, and retained-buffer cases are covered.

No new MUST findings.

- **Watcher and 101 handoff:** `watch.release()` pauses the socket and removes its listeners before writing the 101. The relay installs its listeners before resuming. Legitimate bytes arriving between the 101 write and its callback remain buffered; the watcher cannot reject or discard them. Its data listener does not survive into relay backpressure.
- **ENOENT/list race:** There is no intervening JavaScript execution between these synchronous operations, so normal gateway publication cannot race them. External directory removal followed by restoration between the two syscalls could still produce false absence. This is outside the single-owner publication path; the check should not be described as atomic protection against concurrent external storage replacement.
- **Retained-byte guard:** I found no concrete production-socket scenario where ordinary backpressure triggers the 256 KiB cutoff. An in-memory check confirmed one pending write, 128 KiB retained while blocked, and forwarding resumption after completion.
- **Dial seam:** The injected promise remains uncancellable until it resolves, as documented. Production uses the cancellable implementation.

Reviewed all nine changed files: the three front test/harness files and `gateway.ts`, `http.ts`, `main.ts`, `session-store.ts`, `store.ts`, `verifier-front.ts`. No files changed.

**Verification limits:** TypeScript passed (`npx tsc --noEmit --incremental false`). Vitest could not start because the read-only sandbox denied Vite’s temporary config file. I could not verify the full wire/crash suite, real TCP buffering measurements, delayed-handshake cancellation, or Caddy behavior. Coordinator-owned specification and protocol-constant amendments remain pending integration.
