VERDICT: REVISE

- **must — [agent-tasks.ts:293](<repo>/live/src/agent-tasks.ts:293): Ambiguous payment failures release budget.** If `plan-call` signs/purchases and then times out or exits without readable stdout, `signed` becomes false, the response says “Nothing was paid,” and expiry settles zero. Durable reservations on `main` will not fix this incorrect settlement. **Fix:** reconcile the requester’s ledger after every planning attempt and before every settlement; retain the reservation when the outcome cannot be established.

- **must — [agent-tasks.ts:357](<repo>/live/src/agent-tasks.ts:357): Calls can execute after the final history snapshot.** `finish` leaves the task open while queued; a concurrent `call_paid_api` is accepted behind it. The report is generated before that call, while closure waits for it afterward. An in-memory reproduction saved an empty history although the subsequent call succeeded. Concurrent finishes also remain admissible without a request bound. **Fix:** synchronously transition to `finishing`, reject subsequent mutations, drain previously accepted calls, then generate and save the final record.

- **must — [agent-tasks.ts:190](<repo>/live/src/agent-tasks.ts:190), [agent-tasks.ts:370](<repo>/live/src/agent-tasks.ts:370): MCP history is neither durable nor consistently ledger-derived.** Expiry/shutdown deletes paid tasks without publishing a record; startup deletes surviving task directories. Even successful `finish` builds public `calls` and `paidCalls` from memory, omitting numbered reservations whose planning failed after signing. **Fix:** persist a sanitized ledger-derived history for every terminal outcome, recover interrupted tasks before deletion, and use verdict calls/counts in public records.

- **must — [agent-tasks.ts:201](<repo>/live/src/agent-tasks.ts:201), [service.ts:314](<repo>/live/src/service.ts:314): MCP bypasses the web-run queue.** Its private `#serial` neither joins the web queue nor observes `maxQueue`. Web and MCP jobs can independently wait for the same pacing allowance and then proceed together. Additionally, session identifiers read mutable `task.requests` at execution time: concurrent requests can reuse an identifier, hiding an earlier unverified session when a later call closes it. **Fix:** use one shared execution/pacing gate and capture an immutable request sequence before enqueueing.

- **must — [agent-tasks.ts:211](<repo>/live/src/agent-tasks.ts:211): The four-task limit excludes tasks being prepared.** Registration happens only after awaited `prepare`; six simultaneous starts were accepted in a reproduction. This permits excess reservations and concurrent child processes. **Fix:** reserve the open-task slot synchronously before preparation and release it on failure.

- **must — [mcp.ts:83](<repo>/live/src/mcp.ts:83): No Host/Origin validation protects MCP.** The installed SDK skips validation unless explicitly enabled. `Sec-Fetch-Site` alone does not stop DNS rebinding: a browser using the attacker’s rebound hostname remains same-origin and can reach a locally accessible funding service. **Fix:** validate configured hosts and supplied Origins before dispatch, permitting absent Origin for native clients; enable the SDK protections or equivalent middleware.

- **must — [task-verdict.ts:171](<repo>/agents/requester/src/task-verdict.ts:171): Valid JSON can bypass whole-value matching.** A 74-byte response containing `"note":"planted 9999 price"` and an unrelated 17-level nested array makes `jsonLeaves` return `undefined`; `quotedAt(response, "9999")` then returns `["(text)"]`. A substring planted inside a JSON string becomes backed. **Fix:** distinguish non-JSON from valid JSON exceeding parser limits; fail closed on the latter.

- **must — [task-report.ts:99](<repo>/agents/requester/src/task-report.ts:99), [task-verdict.ts:207](<repo>/agents/requester/src/task-verdict.ts:207): “Full” grounding overstates answer coverage.** The answer is not matched to the claims. A response `{"ok":true}`, a claim containing `true`, and unrelated uncited prose produce `grounding:"full"`. Short quotes and contradictory claims likewise pass the deliberately lexical check. The report does not explicitly disclose unchecked sentences, and MCP omits `nonClaims`. **Fix:** label this “All submitted quotes matched,” prominently state that answer coverage and claim meaning are unchecked, and include those limitations in public results.

- **should — [brains.ts:145](<repo>/agents/worker/src/brains.ts:145): Claude inherits the complete parent environment.** Running the worker from a shell containing requester credentials passes those credentials to Claude despite the stated separation. An empty working directory and disabled model tools do not filter environment variables. **Fix:** supply an explicit environment allowlist for the CLI’s required runtime/authentication variables, excluding requester secrets.

- **should — [agent-tasks.ts:258](<repo>/live/src/agent-tasks.ts:258): Timed-out tool calls cannot be safely retried.** Disconnecting closes the MCP transport but does not cancel the queued payment operation. Retrying the same arguments requests another paid call; there is no operation identifier or open-task status endpoint for recovering the first result. **Fix:** accept an idempotency key and expose persisted pending/completed operation status.

- **should — [agent-tasks.ts:186](<repo>/live/src/agent-tasks.ts:186): Idle tasks cheaply monopolize availability.** One address can occupy all four slots and reserve 96,000 without making a call. Expiry runs only on subsequent task operations, so idle reservations can continue reducing web-run availability beyond ten minutes. **Fix:** schedule expiry independently and limit idle/open tasks per admission identity.

- **should — [tests/live-mcp.test.ts:52](<repo>/tests/live-mcp.test.ts:52), [tests/agent-mode.test.ts:239](<repo>/tests/agent-mode.test.ts:239): Tests miss the failure boundaries above.** In-process steps bypass child termination and missing stdout; MCP scenarios are sequential. The unverified-claim assertion also passes for an empty claims array. **Fix:** add barrier-controlled concurrency, post-sign termination, disconnect/retry, expiry/restart history, mixed web/MCP pacing, Origin/Host, and deep-JSON cases; assert nonempty expected claims before `every`.

Clean — Payment policy: no worker-controlled profile, recipient, amount, or target bypass found; profile selection and route binding use the matched mandate entry, with caps/counts checked before signing.

Clean — Requester ledger: reservations are fsynced before signing; the ordinary payment-before-ledger crash window is avoided.

Clean — Ordinary grounding: unknown/unverified calls cannot back quotes; supported JSON preserves numeric spelling/sign and matches complete decoded scalar values.

Clean — Public output: fixed tool descriptions, explicit untrusted-response framing, escaped report text, bounded bodies, and output guards; no direct credential disclosure found.

Clean — IDs: 96-bit random task IDs resist guessing; they function as bearer capabilities, not visitor-bound ownership.

Clean — Compatibility/model parsing: legacy profile fallback and single-call wrapper remain intact; prompts use stdin without shell interpolation, model turns are bounded, and Anthropic errors are suppressed.

Reviewed the requested files plus ledger, limits, process wrappers, and installed MCP transport. No files changed. `npm run types` passed. Vitest could not start because its cache write was denied by the read-only sandbox. Read-only probes reproduced the grounding, admission, finalization, and ambiguous-settlement failures above.
