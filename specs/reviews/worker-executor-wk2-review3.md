REQUEST_CHANGES

Round-2 disposition:

| Finding | Status |
|---|---|
| 1. Recovery bundle-read fault | **Resolved** — faults latch, containment continues, and unfinished state survives for recovery. |
| 2. Work before authentication | **Resolved**, but the replacement introduces the authentication regression below. |
| 3. Stopped executions reported as progressing | **Resolved** — state queries and replays return `executor_off`; terminal records remain retrievable. |
| 4. Supply authentication fallthrough | **Resolved** — executor-enabled services reject failed authentication before selecting a parser. |

**MUST — `service.ts:485–488,507–513`: failed authentication is now indistinguishable from a missing task.**

Scenario: an execution record remains retained after its task-store entry disappears; public `accept_task` subsequently recreates that ID with a different secret. A request using the **old** secret fails `authenticatedEnvelope()`, but `viewFor()` passes `undefined` to the executor. The executor interprets that as a missing task and authenticates against the retained record’s old digest. State queries—and matching replays—therefore succeed despite the present task’s different secret. This reverses round 2’s verified digest-precedence behavior.

An in-memory probe using the real service and executor confirmed:

- Through `service.executionState()`: successful retained `failed` state.
- Directly supplying the present task’s digest to the executor: `unauthorized`.

Preserve the distinction between **task absent** and **task present but authentication failed**. Retained-record authentication must apply only to absence. Keep full view construction after authentication, and add service-level regression coverage for different live/retained secrets.

Other requested checks found no new defect:

- Launch follows successful consumption; replay returns before launch. The running-map entry exists before the fresh admission’s answer is computed.
- The stopped-state guard does not mask published terminal states.
- Releasing the slot after confirmed containment does not enable new reservations while `store_unreadable` remains latched.
- Dummy comparisons do not independently authorize missing tasks.

**WK2 is not yet approved as the basis for WK3, WR3, WT1 and WE1**, pending the authentication fix. The other round-1/2 dispositions remain unchanged.

Reviewed the nine supplied changed files and relevant execution-store behavior; no files changed. `npx tsc --noEmit` passed.

I could not verify the runtime suites because Vitest’s configuration-cache write was denied, or verify measured timing, real-runner compatibility, actual process containment, or filesystem/power-loss recovery.
