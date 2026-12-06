APPROVE

No new MUST or SHOULD defects identified.

| Round-1 finding | Disposition |
|---|---|
| MUST 1 — ingress boundary | **Accept amendment.** Incomplete headers create neither a claim nor a Verifier connection. Under the specified withdraw/deadline/pause procedure, I found no concrete additional loss of a paid call. The new test covers restart, refusal under pause, and subsequent attachability. |
| MUST 2 — authentication accounting | **Resolved** — `witness/src/gateway.ts:1157–1163` retains admission until authentication settles, including after the budget answers. Capacity covers the attached session without a counting gap. |
| MUST 3 — catalogue consistency | **Resolved** — `witness/src/gateway.ts:537` validates set equality; environment construction also rejects mismatches. Order differences are accepted. I found no legitimate configuration rejected under the amended contract. |
| MUST 4 — pause content | **Resolved** — `witness/src/gateway.ts:149` accepts only `withdraw` or `withdraw\n`. Other content pauses. |
| SHOULD 1 — disclosures | **Resolved** — `witness/src/gateway.ts:1555` publishes both disclosures at every stage; the exact-key assertion is updated. |
| SHOULD 2 — listener lifecycle | **Resolved** — `witness/src/main.ts:207` registers shutdown ownership. Listener startup failure fences the scheduler and calls `stop()`, which drains running work and releases the owner lock. Stop/rebind and rollback tests are present. |

The production timeout is wired on this path: `witnessFromEnv()` supplies `httpRouterFacts()`, whose purchase read passes `AbortSignal.timeout(10_000)` to native `fetch` (`witness/src/router-facts.ts:133,152`). That signal also governs response-body consumption. An injected facts promise can remain pending indefinitely, but I found no equivalent unbounded production facts read.

Reviewed all seven changed files, plus the facts adapter, scheduler, store locking, and catalogue structure. No files changed. `npm run types` passed.

Could not verify runtime tests: Vitest failed before execution because the read-only sandbox denied Vite’s temporary configuration write. Consequently, timeout behavior, listener rebinding, rollback, relay timings, and Linux/Caddy deployment behavior were not experimentally verified.
