REQUEST_CHANGES

- **MUST — `agents/worker-service/src/runner.ts:484,576`: cleanup retries can claim durability without syncing removal.** If `rmSync` succeeds but `fsyncDirectory` fails—or the service dies between them—the next recovery/resolution sees `ENOENT` and returns success immediately. The executor can then durably publish `cleanup: "done"` or remove the quarantine while the deletion on the separate run filesystem remains uncommitted. A subsequent machine crash can restore residue after its cleanup obligation was closed. **Fix:** fsync the run-root directory before returning success on the already-absent paths too; a failed sync must remain unconfirmed. Add fault-injection tests covering removal followed by failed fsync, then retry.

- **SHOULD — `agents/worker-service/src/runner.ts:335–341`: recheck the absolute deadline after persisting `attach_sent`.** If that durable write stalls past `deadlineAtMs`, the runner still initiates an outbound attach: the negative remaining duration is clamped to one millisecond. It can report an attach failure instead of `timeout:execution_max`. **Fix:** check expiry after the awaited update and before invoking `attach`; test by advancing the injected clock inside that callback.

- **SHOULD — `agents/worker-service/src/runner.ts:317,335`: the attach nonce is not persisted as design §3.4 requires.** After a crash following the request, the record cannot identify the nonce actually presented. The durable latch and no-retry rule preserve the important at-most-once property, so I do **not** identify a replay vulnerability here. However, the missing interface field does not authorize silently dropping the requirement. **Fix:** coordinate a WK1 record/schema addition and WK2 `RunUpdate`/publication change, with WK3 supplying the nonce; alternatively obtain an explicit design amendment accepting latch-only persistence. The runner must continue to avoid writing the store itself.

- **SHOULD — `agents/worker-service/src/runner.ts:225–229,365,420`: `run_fs_full` is a heuristic presented as a definite cause.** A session can leave less than 1% free and fail for an unrelated reason; conversely, exhausted inodes or unavailable reserved blocks can cause allocation failure while this check reports space remaining. **Fix:** distinguish “low space observed” from confirmed ENOSPC/EDQUOT, or retain the session/proof failure when the binary supplies no authoritative storage-error signal. Test an unrelated nonzero exit with low free space.

- **SHOULD — `tests/worker-service/executor-run.test.ts:38` and `executor-kill.test.ts:340`: strengthen the uncovered boundaries.** The inherited rejection test rejects only `attach_sent`; the simultaneous supervisor/service death test exercises only the session. **Fix:** parameterize rejection across every update, add the deadline and fsync cases above, and exercise simultaneous death during proof plus crashes around the directory rename. Plant `oracle.json` explicitly: checking its absence is weaker when the stand-in never creates it.

The supervisor change is appropriately additive. I verified that the original **22,451 bytes** of `tests/runtime/gated-supervise.test.ts` are byte-identical to `3fb6daa`; additions follow that exact prefix. Without the option, the wrapper literal and argument vector remain equivalent to C1. Passing the validated integer through `"$1"` offers no shell-injection route. On dash, a smaller effective limit still truthfully satisfies **“never more than n KiB”**, although it does not implement an identical effective limit across platforms.

The main execution ordering otherwise looks sound: forwarder before supervisor; awaited durable callbacks before guarded actions; canonical order bytes at the requested modes; allow-listed environment; discarded output; one attach and one proof; response decoded before cleanup; bundle returned to the executor. The wall-clock mapping is appropriate for production’s `now = Date.now`. The session grace is consistent with the existing transport and remains capped by the overall execution deadline.

The token-directory rename does **not** create an identity-loss window for process-crash recovery. Before the prover gate, its identity is durable and its argument vector already contains its own token. Recovery uses that argument vector, not whether the renamed directory survived. Before the rename, no prover binary has run; after it, the same recorded identity applies.

The attach client uses the allow-listed origin, explicit TLS verification, no redirects, protocol refusal readers and the request’s own nonce for the 101. It sends no body or Router credential header. Real-witness interoperability remains unproven.

`executor-resolve` takes both locks without retrying and uses startup reconciliation before resolution. That reconciliation **can delete other owned, confirmed-gone residue without the operator naming each execution**, as expressly required. I found no automatic route that deletes an unnamed **unowned** entry. The operator message precedes the named unowned deletion. A matching live service’s locks prevent the command from proceeding.

The tests contain substantive behavioral assertions: eleven inherited contract cases, nine real SIGKILL points with both restart switch settings, marker searches including hex, containment, quarantine, and storage mechanisms. They kill the real executor stack in a test daemon, **not the listening `main.ts` service**. Modeling `liveGroup`/`holdRunGroups` as ambiguous identities is reasonable for testing “cannot confirm gone”; a recognizable live group is intentionally killed by C1. The separate surviving-binary test provides the complementary containment check. Mount teardown attempts detachment, verifies it, and preserves the backing directory on uncertainty.

The writer’s numbered **decisions 1–10 were not supplied or located**, so I cannot reliably attach verdicts to those numbers. My dispositions on the identifiable choices are:

1. Additive supervisor option: **accept**.
2. Conservative shell-dependent limit: **accept**, with the documented meaning.
3. Absolute deadline mapping: **accept**, with the post-write check above.
4. Session grace capped by execution deadline: **accept**.
5. Token-directory rename: **accept** for recovery identification.
6. Omitted durable nonce: **reject as an undocumented specification deviation**.
7. Free-space inference: **revise**.
8. Separate automatic/operator cleanup paths: **accept**, after fixing durability.
9. Ambiguous-identity contract harness: **accept** with its stated interpretation.
10. Deferred integration evidence: **conditional acceptance**.

Before WK3 approval, fix the durability defect and obtain passing focused tests on a writable host, including the capped-filesystem cases. WS1 interoperability and listening-service end-to-end coverage belong naturally in WE1. Real-binary WET-10 remains a WK3-assigned obligation that can be executed alongside WE2 when the lab is available; it must remain explicitly outstanding. Linux deployment validation and host resource evidence belong in WX-3 before that host advertises the capability.

Reviewed all eleven changed files; ownership matches the WK3 row, including the comment-only `executor.ts` change. `tsc --noEmit` and `git diff --check` passed. **Could not verify:** runtime test results—Vitest failed before collection with sandbox `EPERM`—actual capped-mount teardown, Linux behavior, real binary/SRS compatibility, real-witness TLS interoperability, listening-service behavior, or physical power-loss durability.
