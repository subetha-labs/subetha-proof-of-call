REQUEST_CHANGES

Revision 2 resolves most round-1 issues, but four design defects remain. These require design decisions before task splitting; they are separate from recording WX-1/WX-2a passes.

Reviewed the uncommitted design, round-1 review, amended requirements §§7–8, requester-executor carry-overs, and committed B1 files at `28b8280`: `verifier-front.ts`, `session-store.ts`, `gateway.ts`, and `store.ts`. No files changed.

**Findings**

1. **MUST — §7.1: the advertised storage maximum is not enforced.**

   **Problem:** Polling the run directory every 250 ms does not establish the 32 MiB maximum or the 64 MiB total maximum. The front’s 8 MiB-per-direction network limit does not bound the executor’s local output, serialization overhead, proof intermediates, or writes between samples. Moreover, admission can reserve almost all remaining capacity; there is no guaranteed additional headroom beyond the reserved 32 MiB.

   **Scenario:** With retained artifacts near the admission limit, a running process crosses 32 MiB between samples. Even a modest overshoot exceeds the advertised total before termination. A prover can also generate local data without receiving another network byte. WET-8’s assertion that the total *never* exceeds 64 MiB cannot follow from this design.

   **Proposed change:** Require an enforceable storage boundary for all call-generated files, with publication and record-update overhead included in admission accounting. A required quota/capped filesystem is one possible design; another needs a justified maximum write/expansion bound. Keep polling as early termination, but do not describe network-byte limits or measured WX-3 sizes as a hard disk bound. Making the capped filesystem merely recommended is insufficient.

2. **MUST — §§3.3, 5.3/G12, 8.3: `attachedAtMs` claims more than committed B1 records.**

   **Problem:** The design defines this timestamp as evidence that the Verifier was dialled **and the 101 was written**, while claiming to reuse the payer record semantics unchanged. B1 durably writes `attachedAtMs` in `gateway.ts` immediately after a successful dial, before returning to the front. The front subsequently checks whether the client disappeared and attempts to write the 101.

   **Scenario:** A client disconnects during the dial, or the gateway crashes after persisting `attached` and before writing the 101. The retained record has `attachedAtMs`; no upgrade response was written. This applies to payer winners too, which the new grant view must represent truthfully.

   **Proposed change:** Preserve the payer behavior and define the shared timestamp as successful Verifier connection, without claiming it proves a written/received 101. Explicitly decide whether that evidence satisfies the grantee attachment predicate. If stronger evidence is required, introduce a separately defined grantee-only field and its crash semantics. Test the post-dial/pre-101 boundary and client disappearance during dialing.

3. **MUST — §§7.1, 7.3–7.5: collection can override the containment/cleanup obligation.**

   **Problem:** Recovery says an unconfirmed group or unowned directory is quarantined and “nothing is deleted” until operator resolution. The collector independently removes an expired record “with anything left of it” and deletes unreferenced temporary files at startup. There is no rule making containment reconciliation take precedence or retaining the supervisor identity and cleanup obligation after record expiry.

   **Scenario:** A restart leaves an execution `cleanup: "unconfirmed"` because its group cannot be confirmed gone. At `recordRetainUntilMs`, the collector deletes its artifacts and record despite that state, losing the durable identity needed for later containment and potentially deleting files still used by the process.

   **Proposed change:** Make containment and cleanup status authoritative over garbage collection. Expiry can end requester access, but must not delete unresolved cleanup metadata or artifacts. Preserve a minimal quarantine/cleanup record until resolution, account for its storage, and keep admission disabled as specified. State startup ordering explicitly. Also make executor-slot release wait for confirmed termination; publishing a terminal result alone must not admit competing execution.

4. **MUST — §§2, 15/WX-2a: upstream thresholds do not preserve downstream minimums, and the harness still omits relevant writes.**

   **Problem:** `T_handover` and `T_register` use measured durations alone, while W separately requires the larger `T_admit`, and the gate requires at least 10 seconds. These downstream admission floors are not propagated upstream. The timing harness also omits B1’s durable post-dial `attached` publication and does not clearly include the worker’s post-101 state/gate writes in any measured interval.

   **Scenario:** On a fast condition, measured downstream work plus margin is only a few seconds. R passes the derived hand-over check with, for example, 12 seconds remaining, but W necessarily refuses because `T_admit` is at least approximately 15 seconds. Separately, slow filesystem writes after the 101 consume credential lifetime outside the stated interval sums.

   **Proposed change:** Define thresholds recursively so each upstream check covers travel/work to the next check **plus that check’s required remaining time**, as well as the measured downstream completion budget. Define contiguous timing boundaries through provider receipt, including durable attached-state and gate publications. Update WX-2a to perform the relevant durable writes actually required by B1 and the worker design. This concerns the procedure and formulas, not the absence of experiment results.

5. **SHOULD — §§3.5, 7.1: retention deadlines and expiry responses are inconsistent.**

   **Problem:** Collection runs every 60 seconds, but the contract and WET-8 say artifacts are gone at the deadline. The collector also says *every tool* returns `execution_not_found` after record expiry, whereas the tool table gives different authentication/reservation outcomes and first-admission validation has no explicit expired-execution lookup outcome.

   **Scenario:** A request arrives just after retention expiry but before the next collector pass; one implementation returns the bundle, another refuses it. After deletion, `execute_call` can fall into normal first-admission checks instead of the promised unknown result.

   **Proposed change:** Separate logical access expiry from physical deletion, state any bounded deletion grace, and reconcile the per-tool expiry cases. Keep the one-reservation-per-seq rule effective after execution-record collection. Exact encodings can remain with the protocol task.

**Round-1 disposition**

“Resolved” below means resolved at design level, not demonstrated by running its tests.

| Round-1 finding | Status | Assessment |
|---|---|---|
| 1 — authentication before disclosure | Resolved | G4 and the uniform pre-authentication 404 establish the correct boundary; no facts/session/execution lookup before authentication. |
| 2 — all winning paths and attribution | Partly | `claim.path`, actual session grant binding, and pre-dial failure handling are corrected. Timestamp semantics still conflict with B1: finding 2 above. |
| 3 — retained identical replay | Resolved | Authenticated lookup precedes current seq, expiry, reservation and execution eligibility. Retaining the secret digest supports authentication after task removal. |
| 4 — terminal crash cleanup | Partly | Durable cleanup obligation and terminal-record reconciliation close the original crash window. Collector precedence remains defective: finding 3. |
| 5 — proof restart | Resolved | No resumed proof; recover an already complete bundle or fail. Execution time is not reset. |
| 6 — storage and finite retention | Partly | Finite retention and admission accounting are added; the hard storage guarantee remains unsupported. |
| 7 — timing experiment | Partly | Real operations, downstream sums and scoped evidence improve it substantially. Finding 4 remains. |
| 8 — requester rechecks | Resolved | Fresh witness availability, pre-signing reservation margin and pre-hand-over deadline checks are explicit. Threshold calculation is covered separately above. |
| 9 — per-key/per-payer budgets | Resolved | Values, authentication points, charge/release rules and published-limit tests are defined. |
| 10 — worker wire contract | Partly | Replay/refusal cases, statement policy, raw-body digest and both enlarged responses are specified. Retention boundary cases need reconciliation. |
| 11 — WX-1 isolation / WX-3 resources | Resolved | WX-1 accurately limits its claim; WX-3 measures session, proof and combined host impact. |
| 12 — conservative policy versus impossibility | Resolved | One attempt is now justified as the S1 policy. |
| 13 — permissions and test prefix | Resolved | Directory/file modes and WET naming are corrected. |

The secret digest is an **authentication verifier**, not the execution lookup key: the design correctly identifies retained executions by `(task, seq)` and authenticates before returning them.

**Previously weak or missing coverage**

| Coverage item | Status | Revision-2 coverage |
|---|---|---|
| WG-6: alternate winners and retrieval | Partly | WET-2 covers all winners; attachment semantics need finding 2. |
| WF-2/4/5: privacy, forbidden reads, limits | Resolved | WET-2/3/5 explicitly cover these. |
| WW-2/3: outbound origins, redirects, startup credentials | Resolved | WET-7 has direct negative cases. |
| WW-4/7/8/9/10: validation, cleanup, replay, bounds | Partly | Stronger WET-7–10 coverage; findings 1 and 3 remain. |
| WW-6: wire/refusal cases | Partly | WET-1 freezes the cases; retention boundary remains. |
| WR-1/5: policy reuse and digest vectors | Resolved | WET-12/20 and raw-byte vectors, including invalid UTF-8. |
| WR-6/7: timing and attribution | Partly | Findings 2 and 4 remain. |
| WM-4/6/7: aggregate loss, attribution, privacy | Partly | Aggregate-loss assertions are explicit; attribution needs correction. WX-4 remains an evidence gate, accurately identified as unproved. |
| WD: inherited texts, README, descriptions, run labels | Resolved | WET-14 explicitly includes these surfaces. |
| WC-1: default, acknowledgement, preservation | Resolved | WET-18 supplies the missing cases. |
| WT-4/7/10: hostile targets, financial policy, markers | Resolved | WET-7, WET-12 and WET-2 directly cover them. |
| WA-9/12: independent operator and coverage mapping | Partly | WET-21 supplies the operator evidence identifier; §18.3 supplies the mapping. Mapped tests cannot establish still-defective bounds/timing semantics. |
| WO-1/4: no witness execution, worker drain | Resolved | WET-3 asserts no executor/prover spawn; §7.5/WET-6 define pause, honored reservations, hard switch and retained reads. Cleanup precedence still needs finding 3. |
| WX-1–4 procedures | Partly | Finding 11 is resolved; timing procedure needs finding 4. No pass inferred. |
| WU: inherited properties with mode enabled | Resolved | WET-20 and its property table close the mode-off-only gap. |
| WS: crash and resource safeguards | Partly | Findings 1 and 3 remain. |
| WN-4: refusal before resolution/payment | Resolved | WET-19 supplies explicit zero-operation counters. |

The additional round-1 requests for signing-field mutation vectors, offline audit revalidation, uncertain attach outcomes, ownership sequencing, and an additive transport boundary are also addressed. WET-18–21 are useful, appropriately scoped additions.

**Compatibility with committed B1**

The architecture fits B1 without changing the payer wire contract:

- The shared purchase mutex and durable session record can arbitrate payer, grantee and witness-execution claims.
- `sessionViewOf` explicitly projects old fields, allowing internal grant metadata without adding fields to the old view.
- The internal strict record parser must be extended to validate and preserve the three new fields, including through recovery.
- A sibling grant classifier/error serializer is necessary and already specified; the payer serializer cannot supply the new codes-only responses.
- The existing relay can carry the grantee stream after the new upgrade handshake.

However, compatibility is **not complete as written** because of finding 2. The design should also explicitly adopt the Wave-2 carry-overs as authoritative: any client byte before 101 cancels the attach; store errors never mean absence; retained buffering is **256 KiB per direction**. Preserve those behaviors in the shared front tests. B1’s pre-dial recheck uses already-read facts and current margins; WX-2a’s additional facts read is conservative extra work, not a description of B1.

The statements that these B1 files do not exist and were not read are now stale. Likewise, §18.2 should describe the requirements amendment as accepted rather than pending.

**Requirements amendment and task-splitting decision**

The coordinator’s amendment in requirements §§7–8 is **consistent and acceptable**. WX-2a is the conservative-operation harness required with WX-1 before design approval; WX-2b checks the implemented path before restricted acceptance. Requiring WX-2b at S1 local acceptance is compatible with that ordering. Thresholds covering downstream work plus margin, scoped to measured conditions, are the right requirement.

The design is **not yet a sufficient task-splitting baseline** because findings 1–4 leave implementers with incorrect guarantees or conflicting lifecycle semantics. Once corrected, its protocol-first ownership and dependency structure are sufficient; low-level API and test-fixture choices can be settled in task briefs.

**Could not verify:** WX-1–4 results, real Router/binary behavior, maximum bundle transport through MCP/Caddy, host resource/containment behavior, or requester-side files still under review on another branch. I performed static review only and ran no tests or experiments.
