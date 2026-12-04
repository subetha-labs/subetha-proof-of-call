VERDICT: REVISE

| # | Review 1 finding | Status |
|---|---|---|
| 1 | Ambiguous failures release budget | **Fixed** — ledger consumption decides settlement; unreadable books retain the cap. Pause handling remains defective below. |
| 2 | Calls execute after final history snapshot | **Partially** — closing and ordinary draining work; operation-key collisions can bypass draining. |
| 3 | History is neither durable nor ledger-derived | **Partially** — normal terminal paths recover ledger history; reservations without working files receive no terminal record. |
| 4 | MCP bypasses web execution/pacing queue | **Fixed** — paid calls share admission, queue, pacing and stop gates; session sequences are captured synchronously. |
| 5 | Preparing tasks evade slot limit | **Fixed** — slots are registered before preparation awaits. |
| 6 | Missing Host/Origin validation | **Fixed** — explicit allowlists and SDK DNS-rebinding protection precede dispatch. |
| 7 | Complex JSON falls back to text matching | **Fixed** — complex/non-JSON responses fail closed; no text fallback remains. |
| 8 | “Full grounding” overstates coverage | **Partially** — normal results clearly describe quote matching and unchecked meaning; fallback records omit limitations arrays. |
| 9 | Claude inherits parent environment | **Fixed** — explicit runtime/authentication allowlist excludes requester credentials. |
| 10 | Timed-out calls cannot safely be retried | **Partially** — pending/status/keyed retries work normally; key collisions corrupt operation tracking. |
| 11 | Idle tasks monopolize slots indefinitely | **Fixed** — independent expiry timer and two-task per-address cap. |
| 12 | Tests miss failure boundaries | **Partially** — substantial concurrency/recovery coverage added; collision and readable-ledger ambiguity cases remain untested, and post-sign termination is simulated. |

- **must — Operation keys can overwrite accepted calls.** [agent-tasks.ts:466](<repo>/live/src/agent-tasks.ts:466), [agent-tasks.ts:634](<repo>/live/src/agent-tasks.ts:634). Submit the first call with `idempotencyKey: "op-2"`, then a second call without a key. Both occupy the same map entry. If shutdown or a pause cancels the queued second call while the first is executing, finalisation waits only for the cancelled replacement. It can snapshot the ledger, settle the reservation and delete working files before the first call finishes. An in-memory probe confirmed two accepted jobs became one tracked operation and finalisation removed working storage with the first unresolved. **Smallest fix:** retain every accepted operation under an immutable internal sequence; maintain a separate client-key lookup. Add this cancellation/draining regression test.

- **must — Readable reservations incorrectly clear payment ambiguity.** [agent-tasks.ts:638](<repo>/live/src/agent-tasks.ts:638), [service.ts:808](<repo>/live/src/service.ts:808). When planning reserves/signs and loses stdout, the call correctly returns `payment: "unknown"`. At closure, however, any readable consumption total changes settlement classification to `"known"`, resetting the ambiguity streak and discarding private evidence. Repeated such failures therefore never trigger the pause that equivalent scenario runs trigger. Recovery repeats this conflation. A reservation establishes the amount to count, not whether signing occurred. **Smallest fix:** track/reconcile payment certainty separately from consumption, preserve unresolved ambiguity through closure/recovery, and feed it into the shared pause mechanism.

- **should — Task storage has no retention bound.** [agent-tasks.ts:756](<repo>/live/src/agent-tasks.ts:756). Visitors can repeatedly start and finish tasks without paid calls, returning their entire reservation while permanently accumulating records/reports. `retainRuns` prunes only scenario runs. Rate limits bound growth per hour, not lifetime disk consumption on the small host. **Smallest fix:** prune closed task artifacts under a count/byte limit, preserving anything needed for unsettled-budget recovery.

- **should — Missing working files leave no terminal history.** [agent-tasks.ts:304](<repo>/live/src/agent-tasks.ts:304). Recovery conservatively charges an orphan reservation but publishes nothing when neither working files nor a record exists. Its task remains unknown to `task_status` despite counted spending. **Smallest fix:** publish a guarded `decided:false`, recovered record identifying the counted amount and unavailable history.

- **should — Failure projections omit `nonClaims` and `notChecked`.** [agent-tasks.ts:727](<repo>/live/src/agent-tasks.ts:727), [agent-tasks.ts:743](<repo>/live/src/agent-tasks.ts:743). Failed verdict generation produces empty arrays; guarded fallback records omit them entirely. **Smallest fix:** populate these from protocol constants independently of verdict availability, subject to the final output guard.

- **nit — The 512-value limit accepts 513 leaves.** [task-verdict.ts:124](<repo>/agents/requester/src/task-verdict.ts:124). The check occurs before insertion and uses `>`, so a document ending with its 513th scalar succeeds. **Smallest fix:** reject scalar insertion once 512 leaves exist; test the exact boundary.

The two **must** findings block merging and publicly exposing `/mcp`, including with the stated testnet balance and Router budget. The **should** findings are follow-up hardening for that setting.

Response publication has the requested size/hash checks, plain-text MIME, `nosniff`, sandbox CSP and per-API publication switch. These prevent active-content execution; the guard cannot identify arbitrary sensitive API content beyond its known forbidden values. Free scenario runs remain queue/rate/retention bounded and use the offline refusal path. No new address-field or `<noscript>` injection issue found.

Reviewed the requested implementation/tests plus ledger, planning, budget, guard and process-wrapper paths. No files changed. `npm run types` passed; Vitest startup was blocked by the read-only sandbox’s denial of its temporary config write.
