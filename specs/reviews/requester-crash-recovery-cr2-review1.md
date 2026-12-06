REQUEST_CHANGES

- **MUST — Planner cleanup can delete `verify.lock` outside the module.** `agents/requester/src/plan-call.ts:386` recursively removes the entire call directory, including locks; callers include `:395`, `:423` and `:488`. Concrete scenario: planning dies after writing `call.json` but before reservation; a recorder creates `verify.lock` and returns `call_not_reserved`; the next planner reuses that unreserved call number, fails key generation or quoting, and deletes the lock directory. An old-format file at the same path is likewise deleted. Although the cleanup predates this diff, it violates CR2’s preservation gate and permanent-directory requirement. Preserve lock paths during discard, with tests for old-file, held-directory and free-directory cases. The textual guard in `tests/requester-mcp.test.ts:515` misses ancestor-directory deletion.

- **MUST — The whole verification wait is not bounded to 10 seconds.** `agents/requester/src/verify.ts:611–614` can start a 500-ms sleep with less than 500 ms remaining, then start an acquisition just before the deadline with the module’s full budget. An exiting owner can therefore cause additional process lookups and waits past 10 seconds. These are not the synchronous filesystem exception. Pass the remaining budget/deadline into acquisition and cap sleeps accordingly; add a deterministic test that accounts for acquisition time, including an exiting owner.

- **SHOULD — Make exact polling-count tests deterministic.** `tests/flow.test.ts:489` and `:518` demand 20 sleeps while using real process lookups. A lookup timeout legitimately produces `blocked: budget_exhausted`, ending the loop earlier; real elapsed acquisition time can also exhaust the outer deadline. This is test flakiness, not evidence that the product should ignore uncertain identity. Use controlled acquisition results for exact counts and retain separate real-process exclusion tests.

- **SHOULD — Release ownership if budget loading throws.** `agents/requester-mcp/src/budget.ts:122` invokes `#load` without an exception-release guard; its `readdirSync` at `:130` can throw. A library caller that catches the exception receives no budget handle, while its still-live process retains `owner.lock`. This is a pre-existing exceptional-path problem, but it prevents an unqualified “release on every path” conclusion.

The gate checks otherwise look sound:

| Gate | Review result |
|---|---|
| Acquisitions use the module | Yes: `plan-call.ts:324,344`, `hire.ts:552`, `budget.ts:89`. Searches included the unchanged CLI, child runner, serve-task, MCP server and toolkit MCP entry points. No additional requester acquisition found. The recursive removal above remains a violation. |
| Reason strings | Listed reasons remain intact, including `child_hire_lock_held`, `call_ending_not_recorded:verification_in_progress` and `stale_lock`. |
| Live owners | Module ownership checks remain authoritative; bindings do not displace them. Verification timing needs the fix above. |
| Old-format files | Acquisition/inspection leaves them untouched; planner discard does not universally preserve them. |
| Older-build `owner.lock` interleavings | Safe by inspection: an old exclusive create prevents directory initialization; an initialized directory prevents old exclusive creation, including after release. `HireBudget.close` releases only its own baton (`budget.ts:203`). |
| Eligible versus takeover | Correctly separated at `core.ts:309–311,956–970` and `serve.ts:227–231`. Inspection does not acquire; queued work runs after the synchronous startup report. |

After takeover, I found no new spending or execution branch. `resumeCall` reads the existing ledger and never purchases again (`plan-call.ts:849–880`); the hire chooses resume when a reservation exists (`hire.ts:1016–1076`). Budget loading retains committed totals. Recording still requires both reservation and purchase lines (`verify.ts:237,247`), and saved verified verdicts still require evidence validation (`verify.ts:650–657`). The unchanged requester-executor transport retains persisted counters, deadline checks, authoritative no-claim handling and containment checks (`transport-requester-executor.ts:550,669–686,875–882,975`).

I found no introduced lock-order inversion: owner → hire → planner **or** decision → transport locks. Planner and decision locks are not nested; transport code does not acquire them in reverse. Verification’s comment at `verify.ts:605` suggesting nesting after `plan.lock` is misleading. Normal planner, recorder, verifier and hire paths release in `finally`; process death leaves a module-owned baton recoverable before the first protected write. Lost ownership uses the module’s `lock_lost` handling without repair.

Rulings on the proposed decisions:

- **(a)** Reject the overrun. A remaining-budget/deadline parameter is the appropriate fix. Reserving three seconds by stopping live-owner polling around seven seconds changes the existing opportunity to acquire and conflicts with the live-owner gate.
- **(b)** Accept caller logging, otherwise stderr. Passing the optional logger through hire avoids suppressing module diagnostics.
- **(c)** The inaccurate “process that is gone” startup line follows §3.7’s explicit requirement to retain today’s line. Accept for CR2; correcting it needs a specification/text amendment.
- **(d)** Accept `lock_io_error → data_directory_unusable`; the module still emits its diagnostic.
- **(e)** Accept listing persistent lock directories containing `free`, subject to fixing planner discard.

The CR4 file statically accounts for the reported **26 obsolete-expectation failures**:

| First obsolete operation/assertion | Cases |
|---|---:|
| File-style `removePlanLock()` (`requester-executor-kill.test.ts:226`) | 13 |
| Expected restart refusal (`:218`) | 1 |
| Expected absent planner lock (`:534`, `:840`) | 10 |
| Expected dead verifier to keep blocking (`:231`, called at `:898,931`) | 2 |

That explains the expected failure sites, **not proof that downstream recovery assertions pass**. Most cases stop before their purchase, attach, counter or retention checks. Those checks must remain when CR4 removes the assisted-recovery assumptions; I cannot certify that no later regression is hidden without executing the updated cases. Static tracing found no added repurchase or unauthorized re-attach path.

Reviewed the seven changed source files, all **12** changed test files shown by `git status`—not 13—and the relevant unchanged entry points, transport, lock module and CR4 test file. The killed-owner helper uses a separate process and real SIGKILL (`tests/runtime/owner-lock-daemon.ts:180`); several product-state tests combine simulated write failure with a separately killed lock holder, while delegated-kill tests kill the actual service.

`npm run types` passed. Vitest failed before running tests because the read-only sandbox denied its `.vite-temp` config-cache write. No files were edited; runtime race behavior and the reported test outcomes remain unverified here.
