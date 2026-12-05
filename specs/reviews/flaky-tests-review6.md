APPROVE

No MUST findings.

- **SHOULD — `tests/requester-remote/toolkit-ens.test.ts:124–141`:** Record the existing virtual-time hazard as a follow-up. Polling advances the shared clock toward the 60,000 ms idle deadline while allowing only a short real wait for worker progress. This can produce `idle_timeout` or distort the pacing comparison. It predates this change and does not block it; address polling/clock coordination separately.

Review conclusions:

- **Mock coverage:** `fsHooks.fsyncDir` calls the imported `fsyncSync` internally (`packages/runtime/src/fsutil.ts:28`), so the mock reaches it. It also reaches direct file syncs in `writePrivate`, the requester ledger, plan-call, and worker-service store. Hook wrappers do not bypass the mocked import.
- **Properties preserved:** None of the three files counts fsyncs or injects fsync failures. The crash/restart cases reconstruct state from files still visible to the OS; they do not simulate power loss. Ordering assertions remain meaningful, including budget-before-cleanup (`tests/live-service.test.ts:550`) and recovery-record-before-payment (`:875`). Injected `writeBudget`/`writeRecovery` failures remain effective.
- **Hoisting/default export:** The factories at `tests/live-judge-items.test.ts:22`, `tests/live-service.test.ts:17`, and `tests/requester-remote/toolkit-ens.test.ts:49` are correctly hoisted. `importOriginal` avoids recursion, factories reference no uninitialized outer variables, and both named and default-import access receive the no-op. Current Vitest configuration retains file isolation.
- **Awaiting completion:** `tests/live-judge-items.test.ts:227` is faithful. All assertions precede the added wait; none requires runs to remain active afterward. The existing teardown already awaited the same completion.
- **Remedy choice:** Prefer this narrowly scoped module mock for this patch. Existing `fsHooks` exposes directory sync, not every file sync, so replacing that hook alone would be incomplete. A comprehensive injected sync seam could be cleaner if broadly needed, but adding production plumbing is unnecessary here.

Reviewed the three changed files and supporting filesystem, service, durability-test, and installed Vitest implementation paths. No files changed.

Checks: `git diff --check` and `tsc --noEmit` passed. I did not rerun the filesystem-writing suites in this read-only review, independently reproduce the reported load timings, or dynamically instrument mock interception.
