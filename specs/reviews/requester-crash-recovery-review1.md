REQUEST_CHANGES

The baton approach is suitable for process-crash recovery, and the existing resume path largely supports the proposed safety claims. The specification needs changes around durability, identity rules, and quarantine resolution before implementation.

1. **MUST — §3.1–3.2: specify durable initialization and supported filesystem semantics.**  
   Scenario: power fails after the directory rename but before its contents become durable. Restart can find an empty lock directory, which §3.2 permanently blocks. The claim that first-use crashes leave either a temporary directory or a complete baton is therefore unsupported.

   The cited worker implementation explicitly synchronizes **both** the baton directory and its parent for this reason (`agents/worker-service/src/execution-store.ts:655`). Add the required synchronization ordering, failure handling, and crash tests. Define the supported local filesystems; “not NFS” is not a complete support contract.

   Named-source rename provides the required competition primitive under the single-baton invariant: two takers cannot both move the same source. It is not a general exclusive-create operation, however: rename can replace an existing empty directory. Correct §3.1’s assertion that initialization fails whenever the destination exists. Atomic namespace change also does not imply persistence. See [rename semantics](https://man7.org/linux/man-pages/man2/rename.2.html) and [directory synchronization requirements](https://man7.org/linux/man-pages/man2/fsync.2.html).

2. **MUST — CR-1…4, §3.2, §3.8: reconcile the identity decision rules and progress promise.**  
   The document currently gives incompatible answers:

   - CR-4 forbids takeover with any unknown identity field or another machine; R1 does not require machine identity and permits `ESRCH` despite an unknown start value.
   - CR-4 forbids another namespace; R2 deliberately permits recovery after reboot, when namespace identity can change.
   - CR-1 promises progress after any kill, while zombies, unknown identity, and same-resolution PID reuse can remain blocked.
   - Step 4 compares only the current PID and start value before checking boot identity. After reboot, a coincidentally matching PID and Linux start tick can incorrectly return `busy` instead of applying R2.

   Specify a decision table with explicit precedence, required evidence for each rule, and qualified progress guarantees. Test each row, including conflicting fields. This is necessary to make “each negative case” objectively reviewable (`specs/requester-crash-recovery.md:116`, `:176`).

   Start-value precision is primarily an **availability** issue: reuse within the same tick/second produces equality and conservatively blocks. A changing start value for the *same live process* is the dangerous case. CR1 must explicitly test across `exec`, clock adjustment, locale/TZ changes, and supported platform versions; repeated ordinary reads alone are insufficient. Apple’s [`ps` implementation](https://raw.githubusercontent.com/apple-oss-distributions/adv_cmds/main/ps/print.c) formats `p_starttime.tv_sec`, supporting the stated second resolution, but that alone does not establish every required stability property.

3. **MUST — §3.6: handle marker-only quarantines already produced by the code.**  
   Scenario: requester dies after writing `cleanup-unconfirmed.json` but before saving `failed:cleanup_unconfirmed`. This is an intentional write order (`agents/requester/src/transport-requester-executor.ts:563`). Another reachable marker-only case is abandoned-prover recovery, whose callback writes the marker without changing the call state (`:454`).

   Step 3 handles neither case: its marker-only recovery branch requires `failed:cleanup_resolved`. Depending on interpretation, the command either cannot resolve the quarantine or reaches marker removal without checking the responsible run.

   Define reconciliation for marker plus nonterminal call, marker plus missing/malformed record, and marker plus already-resolved call. Check all authoritative recorded identities, including the prove-lock run. Missing evidence must remain blocked. Add real-kill coverage between marker publication and state publication.

4. **MUST — CR-10/11, §3.6: define command locking, transaction boundaries, and truthful failure guarantees.**  
   Several concrete scenarios contradict “nothing changed”:

   - `HireBudget.open` can create/persist a budget (`agents/requester-mcp/src/budget.ts:96`).
   - Taking over locks changes filesystem state.
   - `confirmGroupGone` may kill an identified group before a subsequent identity returns ambiguous (`packages/runtime/src/gated-exec.ts:327`).
   - Processing multiple calls sequentially could resolve one before another fails unless all checks precede all mutations.

   Distinguish lock maintenance and permitted containment signals from protected business records. Specify acquisition order, locks retained until commit, all-call preflight, and error behavior. The stated precondition “no requester runs” is not established merely by `owner.lock`: direct verification does not take it. Include `verify.lock` where necessary to exclude concurrent verdict operations; `recordUnverified` takes that lock independently (`agents/requester/src/verify.ts:67`).

   Specify durable resolution-record publication, cleanup, terminal-state publication, and marker removal, including interrupted retries. Preserve the original resolution evidence rather than silently replacing it on retry. The CR3 review gate’s literal prohibition on **any write before confirmation** also needs the same lock-maintenance exception (`specs/requester-crash-recovery.md:349`).

5. **MUST — §3.6: distinguish published bundles from partial output explicitly.**  
   “As `cleanupDecided` does” is unsafe guidance for the promised evidence preservation. That method preserves `bundle.local.json` only when the current state is `bundle_ready`; otherwise it deletes it (`agents/requester/src/transport-requester-executor.ts:514`). Quarantining a call changes that state to `failed:cleanup_unconfirmed`, potentially after publication.

   Define how the resolver recognizes and preserves a committed bundle, including the rename-before-digest crash. Never infer “partial” solely from the quarantine state. Test published bundle, digest, saved verdict, claim view, and payment artifacts byte-for-byte.

   The new state already fits `SessionState`’s `failed:${string}` union (`agents/requester/src/transport-local.ts:50`). Required reader coverage should nevertheless explicitly include:

   - `readExecution` / `updateExecution` (`transport-local.ts:108`, `:124`);
   - quarantine detection, cleanup terminal detection, and resume dispatch (`transport-requester-executor.ts:402`, `:523`, `:599`, `:649`);
   - `sessionPhase` and quarantine outcome handling (`plan-call.ts:80`, `:505`);
   - quarantine-dependent pending verification and saved-verdict validation (`verify.ts:142`, `:280`, `:398`);
   - audit’s requirement for `bundle_ready` evidence (`audit.ts:135`).

   These do not all necessarily need code changes, but CR3 must demonstrate their behavior and preserve existing verdict evidence.

6. **MUST — §§5–6: complete the safety test matrix and file ownership rule.**  
   Every never-list item appears substantially in CR-4/CR-6, but not every item has an explicit discriminating test. Add cases for age-only takeover, replacement-owner release/takeover, two-entry directories, PID-lookup exit races, start-value collisions, clock/exec stability, initialization/release crashes, old/new build contention, and no reattach after a claim or inconclusive view. Attach count ≤3 alone does **not** test authoritative no-claim evidence.

   E1’s assisted tests must become automatic as proposed, including the saved-verdict crash boundaries. Also explicitly qualify the overall progress claim: C1 still has empty-file and dead-`.takeover` guard states (`transport-requester-executor.ts:224`, `:273`). Leaving those out of scope is defensible; claiming end-to-end automatic recovery after *every* kill is not.

   The WR2/WR3/WT1 ordering is broadly correct. Extend the whole-file reservation rule explicitly to **CR3’s `plan-call.ts` edit** against CZ1/CZ3, and CR2’s `hire.ts` edit against WN1. Different sections of one file do not permit concurrent ownership. The existing task rules require serialization (`specs/worker-executor-tasks.md:145`, `:157`). Keep the independent APPROVE gate.

7. **SHOULD — §3.1 and §3.7: bound synchronous latency and make reporting achievable.**  
   A two-second synchronous lookup is acceptable as a documented conservative fallback, but repeated inspection, eight acquisition rounds, and verification polling can multiply that delay and stall unrelated daemon work. Set a total acquisition/inspection budget and test timeout behavior.

   `inspect` cannot report an actual takeover before the queued hire acquires the lock. Distinguish “eligible for takeover” at startup from the later successful takeover, and define deduplication for “logged once.”

The existing resume logic supports the core money-safety argument:

| Recorded condition | Existing behavior after acquiring the lock |
|---|---|
| Reserved, unsigned | Ends `not_signed`; no purchase |
| Signed, no purchase outcome | Reads status, records uncertainty; never repurchases |
| Confirmed purchase | Uses saved artifacts/deadlines; resumes execution |
| `prepared` / `supervised` | Containment check, then bounded attach |
| `attach_sent` / `unknown` / retryable refusal | Reattach only after authoritative no-claim view |
| `attached` / `gate_opened` | Terminal interrupted session |
| `session_done` | Recover committed bundle or bounded local proof |
| `bundle_ready` | Verify existing output |
| Terminal refusal / failure | No new attach |
| Saved verdict | Validate and complete the existing decision |

Evidence: `plan-call.ts:648`, `:657`, `:669`; `transport-requester-executor.ts:606`, `:640`, `:644`, `:669`, `:876`; `verify.ts:280`, `:398`. Hire resumes a reserved call and only plans an unreserved sequence (`hire.ts:653`, `:680`). I found no takeover-specific reason to reset counters or extend deadlines.

A dead owner’s children **can still be alive when its outer lock is taken over**. That is acceptable: ownership recovery is not containment evidence. The existing session/prove checks must remain mandatory before protected work or deletion. A stopped live owner remains busy; an exit between PID checks should conservatively block or retry, never turn an unreadable start into death.

Conservative zombie handling is acceptable, despite gated-exec ignoring zombies, provided CR-1 admits that limitation. Old empty files must remain blocked. Manual removal for downgrade is also acceptable. Foreign namespaces and shared-host filesystems should remain unsupported and fail closed; a free baton itself carries no persistent host affiliation, so §3.8 should not imply automatic detection of every unsupported shared-volume deployment.

My views on the open questions:

- **OQ-1: Yes.** Including `owner.lock` and `hire.lock` is an engineering necessity for unattended `poc serve` restart.
- **OQ-2: Lean no, but this is a product-owner decision.** A repeated explicit `plan-call` requests another call under current semantics (`plan-call.ts:206`). Mandate limits bound the loss, but do not make consuming the remaining mandate equivalent to resuming one interrupted operation. Document that consequence and test it. A refusal while undecided would be a separate behavioral change.
- **OQ-3: No.** An override violates the accepted containment requirement; it is not an unresolved implementation preference. Also remove “reboot always resolves it”: unavailable identity/listing evidence and unrecoverable lock formats can still block afterward.

Reviewed the document against HEAD `250a981`, the cited requester/runtime/worker code, and the requirements/design/task documents. The worktree contained only the stated untracked document; I changed nothing. I did not run implementation tests, power-loss experiments, actual PID reuse/clock-change tests, or verify E1’s unintegrated branch and live task ownership. macOS identity stability and cross-reboot `kern.uuid` behavior remain unverified acceptance conditions.
