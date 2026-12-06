APPROVE

No remaining MUST-level blocker found. Three SHOULD improvements remain.

- **MUST 1 — Closed, with assertion hardening recommended.** The added cases exercise the missing WET-20 paths. The adversarial descendant installs a real SIGTERM handler and signals readiness before the parent proceeds (`tests/requester-remote/fake-executor.mjs:116`). The integration assertion checks `group_unconfirmed`, no proof, cleanup complete, slot free, and no surviving process-group member (`worker-executor-inherited.test.ts:441`). Gateway restart coverage exercises both pre-attach credential loss and post-session persistence.
- **MUST 2 — Closed.** `worker-executor-kill.test.ts:484` genuinely reaches `attach_outcome_unknown`. It asserts **no verdict file and no verdict ledger line before SIGKILL**, checks the requester alive, then restarts with the view still unavailable. Another view read occurs without a decision or additional purchase/registration/attach. Only after restoring the view does it assert one unverified, unattributed verdict and unchanged counters.
- **MUST 3 — Closed.** `worker-executor-harness.ts:1209` scans the whole world root using text and hex markers, with exact fixture exclusions. Kill outputs and worker logs, the `main.ts` world, and old-worker output/tree checks are covered. Retention comments correctly distinguish immediate cleanup and stored deadlines from eventual deletion.
- **MUST 4 — Closed.** `worker-executor-inherited.test.ts:142` and `:172` restate RT-13 and RT-26, preserving their reader, retention, stage-sequence, setup-refusal and credential-output assertions while adapting mode lists.
- **SHOULD 5 — Partially closed.** Git/archive/extraction are bounded and archive/extraction failures throw. However, `worker-executor-harness.ts:1324` still skips on **every nonzero `git cat-file` exit**, including repository access/corruption failures. Distinguish confirmed missing objects from other failures.
- **SHOULD 6 — Closed.** `worker-executor-harness.ts:1116` bounds `ps`, throws on failure, and requires the current process in its listing.

Two further SHOULD improvements:

- **`worker-executor-inherited.test.ts:504` — Make timeout setup deterministic.** The hold is installed after observing `execute_call`; the response-drop assertion also assumes execution produced the held response before the eight-second timeout. Install the hold before launching the hire and explicitly establish completed execution/held-response readiness before testing expiry. The conditional signature assertion at `:521` should also require the verdict rather than silently allow its absence.
- **`worker-executor-inherited.test.ts:363` — Assert the budget refusal reason.** Any `call_refused` currently satisfies this assertion. Require the expected budget reason and preferably exact charges `[11000, 11000]`; otherwise a different third-call refusal could pass under the budget-test name.

The supply-timeout **verified and attributed** outcome is specified behavior, not an accidental acceptance. [Design §7.3, step 9](specs/worker-executor-design.md:1097) expires the in-memory response; retained execution results remain accessible after task completion. [§§8.2–8.3](specs/worker-executor-design.md:1200) independently determine verification and attribution from the bundle, grant, session record and statement—not whether the brain received a supply row.

I found no additional missing WET-20 property when existing mode-specific tests are included: asset/target refusals are in `worker-executor-plan.test.ts:761`, v2 supply/answer binding in `executor-tools.test.ts:275`, and buffering/gate cases exist at the cited locations. Add these first two references to the header table for completeness.

A real eight-second timer and reported **80–158 seconds overall** are acceptable for this process-heavy integration suite. The concern is the setup race above, not elapsed runtime itself.

Reviewed all six requested files. `tsc --noEmit` passed. I did **not** rerun the integration suite under the read-only filesystem restriction, so the reported 63 passes, two skips and five-run stability remain writer-provided evidence. No files changed.
