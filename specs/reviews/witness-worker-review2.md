**REVISE**

Round 1 fixes:

1. **Resolved** — status validation and guarded `Response` construction fix the crash. A separate timeout defect remains below.
2. **Resolved** — takeover is serialized and the owner is re-read under the exclusive lock.
3. **Resolved** — recovered requests have a deadline; supply cancels the timer.
4. **Resolved** — abort prevents further turns/calls; capacity remains held until the brain settles.
5. **Resolved** — hosted configuration rejects `claude-cli`.
6. **Resolved** — model failures and service-generated answers retain the no-call label.
7. **Resolved** — neither `specs/ens-registration.md` nor the frozen protocol module appears in the diff.

New finding:

- **must** — `packages/identity/src/safe-fetch.ts:402` (local path removed from the reviewer's link): An HTTP **101 Upgrade** bypasses the `response` handler. Node closes the unhandled upgraded connection, and this handler clears the deadline without settling the fetch promise. A malicious worker can therefore hang the requester indefinitely. Explicitly reject upgrades and destroy their sockets; ensure premature closure rejects instead of merely cancelling the timer. Add a real TLS 101 regression test. Reproduced using Node’s HTTP parser with an in-memory socket.

Checklist: **1 finding** (above); **2–6 ok** on inspection.

Reviewed all 18 changed files. Type checking passed. Vitest could not start because its config-cache write was denied by the read-only sandbox; the transport reproducer ran successfully. No files changed.

---

Author's record (not part of the review): the round 2 must (101 Upgrade / premature close leaving the fetch pending) was applied: `request.on("upgrade")` destroys the socket and rejects `safe_fetch_upgrade_refused`; `request.on("close")` rejects `safe_fetch_closed` unless already settled; real TLS regression test for a 101 answer and a truncated body. Not re-reviewed (one re-review was allowed). `npm run types` and `npm test` pass after the fix.
