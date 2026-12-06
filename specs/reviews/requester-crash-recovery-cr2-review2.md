REQUEST_CHANGES

- **MUST — new reporting gap:** `agents/requester/src/plan-call.ts:403`. With an old-format or unidentifiable `verify.lock` and no `deps.log`, planning refuses indefinitely without reporting the lock path or blocking row. Unlike `acquire`, `inspect` has no default logger (`packages/runtime/src/owner-lock.ts:911`). This violates CR-12/§3.7. Supply a stderr fallback to this inspection and test repeated refusals without an injected logger: one block report, unchanged lock.

Round-1 dispositions:

- **MUST 1 — resolved:** `plan-call.ts:413`. Discard preserves `verify.lock` and initializer entries; plain `rmdirSync` cannot remove a nonempty call directory.
- **MUST 2 — resolved:** `verify.ts:620`. Acquisitions receive the remaining budget, sleeps are capped, and subsequent acquisitions stop at the reserve boundary. The synchronous-filesystem exception remains.
- **SHOULD 3 — resolved:** `tests/flow.test.ts:501`. Controlled answers and an injected clock establish polling counts; real-process tests establish exclusion.
- **SHOULD 4 — resolved:** `budget.ts:124`. Loading exceptions release the acquired lock before rethrowing; the regression test checks immediate reacquisition.

Requested judgments:

- **Refusing `blocked` is acceptable.** An old-format file requires operator intervention, consistently with the other locks. Preserving it while proceeding would leave the eventual decision blocked.
- **The terminal hire refusal is acceptable for CR2.** `hire.ts:1059` retains the pre-change handling of a `plan.lock` refusal: no call number means `refused`, with `failed:lock:another_call_is_being_planned`. Retryability is not required to preserve that contract.
- **SHOULD — add hire-level coverage:** `hire.ts:1059`. Test a briefly held decision lock on the next unreserved number, asserting the terminal refusal and absence of reservation/payment.
- **Inspection can race, but is not mutual exclusion.** A recorder acquiring immediately afterward is covered by WR2: planning continues, while recording requires both reservation and purchase ledger lines (`verify.ts:241–253`). Discard preserves the late lock.
- **`budgetMs` is additive.** Omitting it preserves the original deadlines; supplying it only caps them. Decision-table ordering, takeover checks, rename and durability requirements remain unchanged. An exhausted inspection can still report structurally observable `free` or `old_format`; it cannot falsely establish death.

Checks: TypeScript and `git diff --check` passed. Reviewed the supplied source changes and relevant changed tests; no files changed. I did not run mutation-producing tests in this read-only session or independently verify the reported 3101 passes and attribution of all 26 failures to CR4.
