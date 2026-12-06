APPROVE

Reviewed all four untracked files under `tests/integration/`. No blocking test-code findings remain.

- **MUST 1 — Resolved.** `requester-executor-kill-daemon.ts:123` awaits real planning, prints its result, then blocks without verification. `requester-executor-kill.test.ts:530` checks the released planning lock and absent verdict ledger entry, requires SIGKILL, and callers read the durable session state before restarting. The additional cases reach their named states.
  - **Margins:** `:568–580` reaches `prepared` before advancing the shared clock by 15 seconds. The fixture’s 40-second credential lifetime becomes 25 seconds; the exact refusal and zero requests/starts prevent a vacuous pass.
  - **Unusable view:** `:590–601` reaches the durable attach latch, drops the restart’s view response, and requires exactly one view, no attach, and `session_interrupted`.
  - Omitting a separate attempt-neutral/refusal + existing-view case is acceptable: the neutral-state test exercises classification, and the unknown/existing-view test exercises their shared recovery branch.

- **MUST 2 — Resolved.** `requester-executor-kill.test.ts:845–866` checks retention while verification remains locked: exact run-directory count, secret digest and sole plaintext location, or published bundle digest with no run directory/plaintext. `:460–487` establishes uncommitted plaintext before killing and confirms removal afterward.

- **MUST 3 — Resolved, with a nonblocking robustness suggestion.** `requester-executor-harness.ts:904–941` scans the entire world root for text and lower/uppercase hex, excluding only the control fixture. `requester-executor-kill.test.ts:198–200` checks captured requester output and gateway logs. **SHOULD:** await child `close` before final output inspection (`:122–133`); `exit` does not guarantee stdout/stderr have finished draining.

- **SHOULD 4 — Mostly resolved.** `requester-executor-harness.ts:891–901` correctly checks decoded nonce equality and authoritative preceding same-purchase 404 responses. However, “every case” is overstated: terminal refusal, failed-session, digest-mismatch, prove-bound, and quarantine cases omit the helper (`requester-executor-kill.test.ts:671`, `:691`, `:713`, `:889`, `:958`). Apply it through a shared assertion. Existing request-count assertions make this nonblocking.

- **SHOULD 5 — Resolved for the reported lifecycle issues.** Setup unwinding and exhaustive cleanup are implemented at `requester-executor-harness.ts:483–515`, `:820–826`; daemon groups are recorded at `requester-executor-kill-daemon.ts:108–112`; spawn errors settle completion at `requester-executor-kill.test.ts:122–125`.

The remaining **60-second sleeps are acceptable for E1** (`requester-executor-kill.test.ts:788`, `:962`). Readiness and immediate pre-kill liveness assertions prevent an already-finished binary from silently satisfying those scenarios; quarantine also checks surviving members after recovery. Heavy scheduling delays can still cause failures, so an explicit hold remains a future reliability improvement.

Both product issues remain accurately presented as **assisted recovery**, with lock refusal asserted before manual removal (`requester-executor-kill.test.ts:214–233`, `:930–938`).

Verification: `tsc --noEmit --incremental false` passed. I did not rerun filesystem-writing integration tests in this read-only review; the reported five 39/39 runs and full-suite pass remain independently unverified. No files changed.
