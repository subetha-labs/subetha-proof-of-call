REQUEST_CHANGES

- **MUST 1 — Resolved.** `agents/requester/src/report.ts:157` reconciles worker-executor verdicts with the ledger before rendering. Both production CLI paths use the input builders (`cli.ts:197`, `cli.ts:212`). The direct `renderReport` limitation is acceptable as a trusted-input rendering boundary. The disagreement tests cover home-based call reports and task reports; they do **not** exercise `reportInputFromEvidence`.

- **MUST 2 — Resolved.** `agents/requester/src/task-verdict.ts:83` requires the saved `attributed === true`, all three evidence flags, and ledger agreement. Contradictory saved predicates cannot produce attributed rows.

- **MUST 3 — Still open; blocking.** `agents/requester/src/hire.ts:1089` does **not** validate an `already_decided` verdict as `verifyCall` would. `recordUnverified` returns `already_decided` immediately upon finding a ledger verdict (`verify.ts:221`), before validating the saved verdict. The hire then checks only a ledger boolean and `#verdictOf`, which checks only call number, `verified`, and null reason (`hire.ts:1105`).

  **Scenario:** a ledger says verified, but the saved verdict belongs to another order, or `response.bin` has changed. `verifyCall` would reject these through identity and evidence validation (`verify.ts:360`, `verify.ts:434`). This branch can instead send `verified`, including a digest of the changed response. A missing verdict is silently converted into a supplied `not_verified` ending rather than stopping.

  Two related bypasses remain:
  - `hire.ts:1057`: `resumeCall` returning `decided` advances using the same weak predicate. A later run therefore does not reliably preserve the promised stop on broken saved records.
  - `hire.ts:513`: interrupted repair does **not** use `#afterRecording`. An existing ledger verdict skips validation entirely; `already_decided` is also accepted without validation before supplying `failed`.

  Use a shared authoritative saved-decision reader with the applicable `verifyCall` validation, and stop resumably on invalid or missing records. Cover valid and corrupted verified decisions, missing verdicts, subsequent resume, and interrupted repair.

- **MUST 4 — Resolved.** `agents/requester/src/hire.ts:588` rechecks the saved acceptance signature against the recorded worker address before new reservations. Already-reserved calls bypass the new-call acceptance gate and remain recoverable. The corruption test verifies zero new spending and execution reservations.

- **MUST 5 — Resolved.** `agents/requester/src/hire-ens.ts:295` removes both global mode dependencies before applying the selector. Tests cover recorded witness mode, no mode record, and a selector-selected worker-executor home.

- **SHOULD — Error-path cleanup: resolved by inspection.** `tests/requester-remote/worker-executor-adapter.test.ts:533`, `:545`, `:565` cover unavailable workers, failed large-client initialization, and mid-call exceptions with server-side socket counters.
- **SHOULD — Continue after refused reservation: resolved.** `tests/requester-remote/worker-executor-hire.test.ts:602` checks that the next seq succeeds with only one purchase.
- **SHOULD — Body-privacy states: resolved.** `tests/requester-remote/worker-executor-hire.test.ts:1155` explicitly checks demonstrated, inconclusive, and contrary wording.

For existing modes, **stopping when no ending is durable is the correct policy**. A stale `verify.lock` can now leave the hire pending indefinitely where it previously finished by supplying an unsupported `not_verified`. This is the existing stale-lock recovery limitation, exposed at hire level; `call_ending_not_recorded:verification_in_progress` and the call-number log make it diagnosable. Automatic recovery is not implemented.

The worker does not wait indefinitely: its supply timer and wall deadline still close the task (`agents/worker-service/src/service.ts:675`, `:780`). It may time out before a later requester run, reducing completion availability compared with the old premature notification. That is preferable to inventing a durable outcome.

Resume supports **one logical accepted supply**, not exactly one network invocation: persisted payloads may be retried after lost acknowledgments, and the worker deduplicates them (`service.ts:570`). If the worker has already closed, it accepts no late supply. The new lock test demonstrates recovery before closure, not every deadline or crash case.

Reviewed the task’s changed sources and tests, including all three requested untracked files, plus supporting verification, resume, CLI, and worker-service paths. No files changed. **`tsc --noEmit` passed.** I did not run filesystem-writing or socket tests under the read-only constraint; runtime results, real process-kill recovery, and the omitted branches remain unverified.
