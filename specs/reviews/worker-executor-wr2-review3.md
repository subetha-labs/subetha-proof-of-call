REQUEST_CHANGES

- **MUST — genuine pre-reservation state is rejected as inconsistent.** [plan-call.ts:194](agents/requester/src/plan-call.ts:194): the planner writes `call.json` with `planned` before appending `call_reserved`. During that interval—or after a crash there—`recordUnverified` returns `call_record_inconsistent` for an untouched, genuine record. Direct evaluation confirmed `false` before reservation and `true` afterwards. `resumeCall` instead returns `call_not_reserved`. Distinguish an unreserved/in-progress call from conflicting provenance, while retaining rejection when an existing reservation disagrees. Add coverage at this write boundary. This interval is **before signing**, so this finding does not itself establish a stranded paid call.

- **SHOULD — reread the call before validating a saved verdict.** [verify.ts:613](agents/requester/src/verify.ts:613): `loadCall` runs before acquiring the verification lock, but the fresh read occurs only at line 639. If execution and another process’s verification finish meanwhile, `existingVerdict` validates the genuine verified verdict against the stale, pre-execution call. `workerBundleRecord` then rejects it because that snapshot lacks `execution`, producing `verdict_record_missing_or_modified`. Move the reread ahead of consistency and saved-verdict checks. The concurrent-finalize test does not exercise this ordering.

Round-2 dispositions:

- **Timed unknown/evicted quote MUST: resolved.** Both factories reject missing snapshots before purchase; ordinary purchases retain their original client path.
- **`planned` provenance SHOULD: partially resolved.** Injection and conflicting-record checks are present, including audit rejection, but the genuine lifecycle exception above remains.
- **Small items: partially resolved.** Nonterminal documentation and concurrent-finalize coverage are present; the reread remains too late.

For local, witness, and requester-executor calls, source comparison found unchanged call-record and ledger serialization fields and ordering. Requester-executor verdict/disclosure wording intentionally changes. The refusal paths release the verification lock and write no terminal verdict; I found no permanent loss of a paid call’s ability to obtain a verdict on a later direct retry.

Reviewed the tracked changes and all three new test files. `npm run types` passed. Vitest could not start because the read-only sandbox denied its `.vite-temp` write, so runtime regressions, byte-for-byte baseline comparisons, and the cross-process race remain unverified.
