REQUEST_CHANGES

- **MUST — round-1 SHOULD 3 remains incomplete:** `agents/requester/src/router.ts:98`. After 1,025 distinct quotes, the oldest snapshot is evicted. A timed purchase of that quote bypasses binding/request-ID checks because missing snapshots return no refusal and the timed client has `allowUnissuedQuotes: true`. I reproduced this with mocked fetch: the ordinary path rejected the modified quote; the timed path sent one purchase request. Refuse unknown/evicted quotes on the timed path, or retain validation through the issuing client. Add eviction coverage for both factories.

- **SHOULD — validate and test `planned` consistency:** `agents/requester/src/plan-call.ts:173`, `:668`; `agents/requester/src/audit.ts:166`. Existing `execution.transport` takes precedence, so adding conflicting `planned` metadata to an executed local/witness call does **not** switch its rules. However, adding `planned` to a pre-execution local/witness call does switch it to worker-executor rules. Neither loader nor audit validates that provenance; saved-verdict validation trusts the selected mode. This can change attribution/non-claims, invalidate an existing verdict, or produce `execution_not_requested`. Add explicit conflict/injection tests and define validation against available independent mode evidence. This is a tampered-record robustness issue, not evidence of a false verified/attributed result.

Round-1 dispositions and requested checks:

- **MUST 1: resolved for genuine worker-executor records.** The first durable call record retains the mode; early-stop rereading, orphan recovery, and forged-attribution checks are covered.
- **MUST 2: resolved for the v2 malformed-row cases.** Rows are checked before dereferencing; malformed rows produce findings and prevent reconstruction.
- **Early return:** `verify.ts:624` can answer while another process is still finalizing, including from a stale loaded snapshot. The return itself records no verdict or ledger event; it is retryable, not proof that execution ended. Add a concurrent-finalize test and correct the terminal-sounding comment. Callers must not automatically treat this reason as terminal.
- **V1 null-row crash:** `audit.ts:292` remains a **SHOULD follow-up**, not a WR2 MUST; it predates this change.
- **Priority A:** normal existing-mode planning retains its timeouts, arguments, and record/verdict keys. Requester-executor wording and rejection of old-wording saved verdicts are intentional exceptions documented in the change. I found no additional ordinary-path regression.
- The ledger ownership extension and documented missing-statement deferral match the coordinator decisions.

Reviewed the tracked changes and all three untracked test files; changed nothing. Type checking and `git diff --check` passed. The mocked eviction reproduction passed. I did not run the filesystem-writing test suites in this read-only environment or verify live Router/worker behavior.
