REQUEST_CHANGES

1. **MUST — the 200 ms rule can suppress an in-budget T8 takeover.** At [owner-lock.ts:592](packages/runtime/src/owner-lock.ts:592), the cutoff ends the acquisition, rather than merely skipping a state/start lookup. An in-memory probe returned `owner_exiting` at 2,600 ms, leaving 150 ms before the effective 2,750 ms deadline. If reaping occurs at 2,650 ms, continued polling would establish `ESRCH` and permit takeover within budget. Thus this rule cannot cause wrongful takeover, but **does more than choose between two blocked answers**. Continue bounded existence polling through the remaining budget, and add a late-reaping regression test.

2. **MUST — identity-failure prose still contradicts the table.** [Specification:222](specs/requester-crash-recovery.md:222) says a timed-out own-identity field produces its unknown-field row. However, an unknown own start does not prevent T8 for another pid; unknown machine identity does not block equal-boot decisions. The amended “same process asks twice” race row likewise incorrectly says any unreadable field blocks: unknown machine identity can still reach T7 `busy`. Qualify these statements by the evidence required by the first matching row, and align the module header and amendment summary.

Disposition: the immediate owner-timeout fix, sweep-bound qualification, cooperating-process boundary, and injected log-memory test are acceptable. T7-dead/T13 remain disabled on both platforms; T3/T8 remain enabled. The two findings above prevent final approval.

Reviewed all three new files and the specification. `tsc --noEmit` and `git diff --check` passed; the boundary probe used an in-memory filesystem. No files changed.

Could not verify: the full filesystem/process test suite under this read-only environment, real clock adjustments, reboot identity stability, or Linux runtime behavior.
