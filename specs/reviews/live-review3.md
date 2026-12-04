VERDICT: APPROVE WITH CHANGES

| # | Review-2 finding | Status | Assessment |
|---|---|---|---|
| 1 | Corrupt budget recovery | Fixed | Validation completes before state is installed; rejected budgets cannot be reconciled or overwritten, and private recovery files survive. Calendar-validation nit below. |
| 2 | Missing budget resets caps | Fixed | Ordinary startup refuses paid admission; explicit initialization rejects existing budgets and nonempty runs/work/recovery/evidence directories. No new spending reset found. |
| 3 | Clock rollback | Fixed | Backward dates preserve consumption and refuse admission; spending persists the forward day. Observation-only persistence caveat below. |
| 4 | Unbounded/unsafe group cleanup | Partially | Cleanup waits are bounded and post-exit group signalling is avoided, but supervisor exit does not establish descendant termination. |
| 5 | Payment starts after shutdown request | Fixed | The synchronous cancellation gate precedes the paid step and durably records its start. No intervening asynchronous gap. |
| 6 | systemd interrupts draining | Fixed | Direct Node invocation, `KillMode=mixed`, and the documented 60-second step/380-second stop configuration align with [systemd semantics](https://www.freedesktop.org/software/systemd/man/latest/systemd.kill.html). |
| 7 | Unsupported payment assertions | Fixed | Missing transaction references now express uncertainty; not-verified wording follows payment status. No new substantive misstatement found. |
| 8 | Unclean replacement records | Partially | Execution and private recovery are separated correctly; redaction cannot undercount spending, and recovery has no serving route. The final fallback remains unchecked. |
| 9 | Reports public before validation | Fixed | Private generation → guard → durable atomic publication; only reports named by public records are served. No new exposure found. |
| 10 | Concurrent usage-file compaction | Fixed | Dedicated `LIVE_USAGE_FILE`, explicit sole-writer requirement, and durable replacement address the race under the documented deployment. |
| 11 | Per-address availability | Partially | Eight in-progress requests and a five-second POST-body deadline address the reported attack; [Caddy read-deadline syntax](https://caddyserver.com/docs/caddyfile/options) is valid. Proxy connection limiting and target-host sizing remain unvalidated. |
| 12 | Repeated ambiguous outcomes | Partially | Persistent pause, private evidence and explicit resume work for new admissions; already queued paid runs bypass the pause. |

- **should — Supervisor death permits surviving tools.** `live/src/steps.ts:203`, `live/src/supervise.mjs:66`. An unexpected supervisor SIGKILL leaves its tool alive, yet the exit handler calls `finish(false)` after one second and suppresses cleanup failure. Reproduced with the actual executor: return after **1,055 ms**, tool still alive, **zero cleanup-failure callbacks**. The service can then read an unfinished ledger or start another tool. Group-wide SIGKILL also does not prove every member has finished exiting. **Smallest fix:** distinguish an explicit “group empty” acknowledgement from the early outcome report; absent confirmed cleanup, invoke the fatal cleanup path so systemd removes the unit’s remaining processes. Add supervisor-death and Linux cleanup tests.

- **should — Queued payments bypass newly activated safety state.** `live/src/service.ts:600`. Queue several paid runs before the ambiguity threshold is reached: after pausing, all remaining reservations still reach `planCall`, because the gate checks only stopping. The same omission affects a budget-write failure or clock rollback occurring while requests wait. **Smallest fix:** recheck `#paidOff(this.#now())` immediately before marking the paid step begun; cancel unpaid runs and release their reservations when unavailable. Test a populated queue when the threshold trips.

- **should — Final public projection is not checked.** `live/src/service.ts:297`. If a forbidden value matches a retained field or fixed fallback text—for example `withheld.invalid`—both earlier checks reject the record, but the last fallback is nevertheless persisted. HTTP guarding prevents ordinary delivery, but the claimed persistence guarantee remains false. **Smallest fix:** check the final serialization too; if no clean representation exists, withhold public persistence/publication while retaining private execution and accounting state.

- **nit — Calendar validation accepts impossible dates.** `live/src/limits.ts:91`. `Date.parse` normalizes dates such as `2026-02-30`, so an edited invalid budget can be accepted and subsequently rewritten. **Smallest fix:** require the parsed date’s ISO day to equal the input.

- **nit — The day mark is not always durable when observed.** `live/src/limits.ts:185`. A status read on a later day advances only memory; restarting with an earlier clock forgets that observation. This does **not** recreate the original spent-allowance reset, because reservations and settlements persist their day. **Smallest fix:** persist forward transitions or narrow the documentation from “latest day seen” to the latest durably recorded accounting day.

**No remaining must blocks switching paid runs ON in the stated dedicated-host, approximately 2-test-USDC setting with a small Router lifetime budget.** The findings above are follow-up hardening, not approval for larger balances or shared-host operation.

Reviewed: budget, service, runner, executor/supervisor, HTTP, public wording, deployment configuration and relevant live tests. No files changed. `tsc --noEmit` passed; Vitest could not start because the read-only sandbox denied its `.vite-temp` write. Linux/systemd/Caddy integration was not executed.
