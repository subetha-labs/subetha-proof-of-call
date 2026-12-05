REQUEST_CHANGES

1. **MUST #1 — Resolved.** W1 step 5 now correctly distinguishes an unavailable store from failed recovery. The code preserves identical retrieval after recovery failure, disables new admissions, and retains earlier refusal precedence. One minor diagnostic omission remains below.

2. **MUST #2 — Partially resolved; still MUST fix.** In `live/DEPLOY.md`, the exit-1 row still promises **“the obligation stays open.”** That is not guaranteed. `resolveQuarantine()` deletes the quarantine before `releaseSlot()` runs; a subsequent failure returns `unconfirmed`. The execution-record path likewise publishes `cleanup: "done"` before releasing the slot. See [executor.ts:1205](agents/worker-service/src/executor.ts:1205) and [executor.ts:1237](agents/worker-service/src/executor.ts:1237).

   Replace that promise with: **“Completion could not be confirmed; cleanup or record resolution may already have occurred. Do not assume the key remains outstanding.”** The revised mutation warning, causes, and exit-4 qualification otherwise address the finding.

3. **MUST #3 — Resolved.** Design §3.4 now distinguishes `attach_sent` / `attached` from later states. Its normal recovery outcomes match `#recovered()`, and the no-reattach explanation matches the runner’s fresh nonce and durable latch.

4. **SHOULD #4 — Resolved.** Six attempts, five retries, and waits of 250, 500, 1,000, 2,000 and 4,000 ms match `startupWithLockRetry()`.

5. **SHOULD #5 — Resolved.** The command calls `executor.startup()` before producing its own outcome/listing lines. The revised output description correctly allows startup diagnostics first.

6. **SHOULD #6 — Substantially resolved; one consistency edit remains.** The §7.4 exception, three runbook qualifications, and §18.7 row match the invalid-name branch: no quarantine publication, no key, entry retained, readiness blocked. However, §7.1 still universally says an unattributed directory leaves an unconfirmed quarantine. Qualify it with **“except entries whose names cannot be recorded, handled by §7.4’s fail-closed exception.”** The cross-reference makes the intended exception discoverable, so this is SHOULD, not a separate blocker.

**Additional SHOULD — W1’s recovery-failure causes are incomplete.** `grant_recovery_failed` also covers failure to remove temporary files: `#recoverGrants()` calls `grants.removeTemps()` inside the same catch as listing and limit restoration. `removeTemps()` can throw during removal even when listing succeeds. Add temporary-file cleanup failure to the parenthetical explanation.

Reviewed the supplied changes to both documentation files against the committed implementation; no files changed. Other checked passages—including drain scope, toolkit parsing, startup reporting, and storage-refusal detection—revealed no additional actionable discrepancy.

Could not verify: execution of tests or failure injection in this read-only review; historical claims about completed development tests/releases; or Linux, systemd, tmpfs, Caddy and production-host behavior. The revised documentation was reviewed from the supplied diff, not from updated files in this checkout.
