VERDICT: REVISE

| # | Review 2 finding | Status |
|---|---|---|
| 1 | Operation keys overwrite accepted calls | **Fixed** — immutable sequences preserve every accepted operation; client keys cannot replace them; finalisation drains all operations. |
| 2 | Readable reservations clear payment ambiguity | **Partially** — normal closure and note-based recovery preserve ambiguity, but guarded records and orphan recovery still lose it. |
| 3 | Task storage lacks retention bounds | **Partially** — count/byte pruning works normally and protects open tasks, but failed settlement can remove protection before settlement is durable. |
| 4 | Orphan reservations lack terminal history | **Fixed** — recovery publishes an undecided record with counted spending and unavailable history, subject to guard and retention. |
| 5 | Failure projections omit limitations | **Fixed** — verdict failures and all fallback projections include `nonClaims` and `notChecked`. |
| 6 | Leaf limit accepts 513 values | **Fixed** — insertion rejects the 513th scalar; empty containers do not consume leaves. |

- **must — Guarded publication still erases ambiguity before crash recovery.** `live/src/agent-tasks.ts:898,331`. A lost planning result leaves `paymentUnknown=true`; an answer containing a forbidden value triggers the guarded projection, which preserves spending but drops `summary.payment`. Crash after publication and before settlement: recovery trusts that record, ignores the surviving paid-step note, and settles as `"none"`. The unknown ending never reaches the shared pause. **Smallest fix:** preserve the validated payment classification in guarded records and reconcile missing classification against the private note before settlement. Add a guarded-publication/crash regression test.

- **should — Recovery without working files still treats unknown records as known.** `live/src/agent-tasks.ts:357–363`. With a held reservation, a stored `summary.payment:"unknown"` and missing working files, a numeric `spent` selects `"known"`, potentially resetting an existing ambiguity streak. **Smallest fix:** inspect payment independently of spending in this branch too; preserve `"unknown"` and avoid treating an unpaid record as a successful paid ending. Test this separately from the existing case where both record and working files are absent.

- **should — Failed settlement permits pruning recovery artifacts.** `live/src/agent-tasks.ts:379,787–791`; `live/src/limits.ts:Budget.settle`; `live/src/service.ts:813`. Budget settlement removes the reservation from memory before persistence and does not report failure. If that write fails, finalisation nevertheless removes the task from `#open`, deletes working files and prunes its record. The on-disk reservation can remain held; `unresolvedTasks()` exposes inherited reservations only, and settlement has removed even those from its inherited set. A restrictive retention limit can therefore erase the exact settlement evidence. Recovery conservatively charges the whole reservation, so this is accounting/history hardening rather than an overspending blocker. **Smallest fix:** report settlement persistence success and retain working files plus pruning protection until success.

The paid-step ordering itself is sound for this implementation: `writePrivateJson` completes file fsync, rename and parent-directory fsync before `planCall` starts. A write failure prevents payment. A successful note followed by a crash before planning conservatively produces ambiguity; it does not falsely establish payment. No payment-before-note window exists in this path. Consequently, absent-note recovery counting zero despite an unreadable ledger is sound for tasks created by this version, assuming intact private files.

Same-key retries with different arguments return the original operation without executing the changed request; keys are scoped per task. Operation/key maps are bounded to seven accepted requests per task and four open tasks. No additional collision or drain defect found.

The **must** above blocks merging and publicly exposing `/mcp` in the stated small-host, testnet-only setting. The **should** items are follow-up hardening.

Reviewed the six requested files plus configuration, filesystem durability and requester planning paths. No files changed. `npm run types` passed. Targeted Vitest execution was blocked at startup by the read-only sandbox’s denial of its temporary configuration write.
