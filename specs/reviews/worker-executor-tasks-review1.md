REQUEST_CHANGES

1. **MUST — §4A, WP1/WK2/WR3: the accepted task cannot support the required target check.**  
   `TaskBody` in `packages/protocol/src/witness.ts:459` contains only API ids and descriptions; `parseTaskBody` rejects additional API fields. `hire.ts` deliberately removes targets when constructing that body. WK2 therefore cannot compare the order’s host/path against the target accepted for the brain’s requested API, as design §7.2 requires. Comparing against `ExecuteCallInput.target` alone lets a hostile requester substitute both together.  
   **Change:** freeze a versioned, acceptance-bound API-target representation, including its parser, digest/signature binding and persistence. Assign its protocol definition to WP1 and its production/consumption to WR3/WK2, preserving v1. This needs an explicit design correction, not a writer’s inference.

2. **MUST — §3 and WX1/WX2a/WX4: the experiment harness has overlapping writers.**  
   The evidence files are disjoint, but design §15 specifies one mutable Router file, `tests/wire/wx-worker-executor.local.test.ts`, for the experiments. WX1 and WX2a run concurrently; WX4 depends on “WX1’s harness,” not completion or exclusive ownership. Those three pairs can collide if they follow the cited procedure. Being uncommitted and outside the increment branch does not remove file ownership.  
   **Change:** give each experiment a separate Router worktree/harness, or explicitly serialize modifications to that file under one writer. Record the harness revision used by each result.

3. **MUST — §4A, WK1↔WK2↔WK3: the frozen recovery seam excludes quarantine records.**  
   `ExecutionStore.list()` returns `QuarantineRecord[]`, but `CallRunner.recover()` accepts only `ExecutionRecord`. A quarantine record lacks the required execution fields. Returning `"quarantine"` also does not specify how an unexpected run-root entry becomes a durable, addressable quarantine obligation. This matters after expiry and restart, precisely when containment information must survive.  
   **Change:** freeze a discriminated recovery input/output covering execution records, quarantine records and unexpected entries, with ownership of persistence, containment confirmation and slot release. Include these cases in WK2’s fake contract and WK3’s real contract tests.

4. **MUST — §4A, WR3/WT1: the production per-hire transport handoff is unspecified.**  
   The repository constructs transports through `transportFor(home): RequesterTransport` before `hireEns` establishes the worker connection. The new transport requires that connection’s port and pinned worker identity. WR3 says it constructs the transport per hire, while WT1 owns the toolkit/core wiring; neither freezes the dependency passed between them. WT1 can start without WR1, WR2 or WR3. Writers must invent how mode, witness access, signing and the worker connection meet, or leave the existing transport active.  
   **Change:** define the per-hire factory/options contract and its owner, including the MCP adapter and resume path. Add the necessary dependency or a deliberately frozen injectable seam. Require a toolkit-to-real-hire integration test, not just separate mode-selection and transport tests.

5. **MUST — WB/WD1, §§3 and 5.7: a constant-only WB cannot update every privacy surface.**  
   WD1 writes static README/docs text while the state is inconclusive. WB owns only `BODY_PRIVACY_STATE`. Changing that constant cannot update Markdown, so the promised state transition across every surface has no implementing owner. Conversely, pre-writing demonstrated claims in WD1 would violate the gate.  
   **Change:** give WB ownership of the static-text transition, serialized with S and other documentation owners, or assign an explicit generation mechanism before WB. Preserve historical run labels according to the evidence at the time rather than rewriting their history.

6. **SHOULD — §4A and briefs: finish the smaller interface contracts.**  
   `StoredTaskView` and `StorageFsSeam` are neither defined here nor exported by the current code. The runner’s construction dependencies, bundle publication/signing responsibilities and response-memory disposal are unspecified. WR2 is said to declare WR1’s class formally, but does not own `transport-worker-executor.ts`.  
   **Change:** name/export the missing types, define runner construction and lifecycle responsibilities, and either assign that later class edit to WR2 or remove the unnecessary formal-declaration promise. Correct `digests.supplied` to the actual `AnswerDigests.suppliedSha256`.

7. **SHOULD — WR3/WE2: explicitly assign the client response-limit change.**  
   The real MCP client in `hire.ts` uses `pinnedFetch`, whose default response cap is 256 KiB. A maximum bundle encoded in JSON exceeds it. `PinnedFetchOptions.maxBytes` already exists, so no identity-package edit is inherently necessary. However, globally increasing it would also widen other tools contrary to design §3.5.  
   **Change:** explicitly assign per-tool response-limit selection and parser enforcement to WR3, preserving 256 KiB elsewhere. WE2 must use this production adapter for both bundle-returning tools.

8. **SHOULD — §2, WZ1 and enabling rules: make local acceptance an actual dependency.**  
   WZ1 lists WE1, CZ2 and E3, but not WE2/WX2b/WG. It can therefore start before S1’s real-binary acceptance and timing gate, despite the prose requiring S1 local acceptance first. “WX2b recorded” also does not explicitly mean a passing, still-supported condition.  
   **Change:** depend on a named S1-local-acceptance gate, or WG with explicit passing prerequisites. Keep WZ1 independent of WF3, as required.

9. **SHOULD — §2: correct the critical path and distinguish dependencies from waves.**  
   Even with all RE prerequisites available, the listed requester path is WP1 7 → WR1 7 → WR2 6 → WR3 5 → WE1 7 → WG 2 = **34 hours**, not 31. WE2 5 → WX2b 2 gives the same final length. External RE work, experiment completion and review rounds add further constraints.  
   **Change:** recalculate after fixing the interfaces. State that eligible tasks start by dependency rather than waiting for an entire wave; WD1, for example, need not wait for unrelated WV3 tasks.

The file-ownership audit otherwise supports the early-start claims:

- **WP1, WK1, WS3 and WX4:** their listed files in this repository are mutually disjoint and disjoint from unfinished RE tasks. The worker routes are indeed in WS3’s owned `live/deploy/witness.Caddyfile`. WX4’s shared external harness is the exception described above.
- **WK2, WS0 and WR1:** their listed files are mutually disjoint and disjoint from B2/C1/C2/C3 and later RE implementation files. WK1’s bounds argument successfully avoids a WP1 dependency.
- **Later shared files:** the global serialization rule covers WR2/WR3/WN1 versus CZ1 on `hire.ts`, WR3 versus CZ1 on `task-verdict.ts`, WR3 versus CZ2 on reports, WT1 versus CZ2 on `core.ts`, toolkit overlaps with CZ1/CZ3/F2, and WD1 versus S on whole documentation files. No additional in-repository unordered file intersection was found under that rule. “Stage lines only” must never be interpreted as permission for concurrent whole-file copies.

Coordinator-selected ordering is workable for CZ1–CZ3 and S, provided **all files of a task are acquired together before cutting its worktree** and the existing RE dependency order remains intact. No additional fixed CZ-before-worker order is inherently required. Retain the explicit **F2 → WF4** order. Also reconcile design §16’s older blanket “RE owners first” instructions with this task document; writers receive both.

WR1’s structural transport seam is sound: `ExecutionTransport` itself has no `kind` member, and the optional reservation additions are structurally compatible. Formal `RequesterTransport` compatibility can wait for WR2’s union extension. WK2’s fake-runner approach is also reasonable, but the recovery contract needs finding 3 resolved before it is frozen.

Coverage is complete **at the identifier level**: every S1 requirement and WET-1…WET-21 has a named owner. The practical holes are the target representation, production transport wiring and static privacy transition above. Split coverage of WET-4/5/8/10/11/12/13/14 is intentional, not conflicting duplicate ownership. WS-6 is implemented/tested by WN1/WN2; §4 should say that rather than describing it only as a gap.

Design implementation ownership is traceable: §§2–4 to WP1/WR1 and timing tasks; §5 to WS0–WS3; §§6–7 to WK1–WK3; §§8–9 to WR1–WR3; §10 to those implementations plus WE1; §11 to WP1 and surface owners/WD1/WB; §12 to WT1 and rollout; §13 to the assigned WET tasks; §14 to WZ*/WN*; §15 to experiments. Sections 16–18 are process, decisions and review coverage rather than separate implementation modules.

The questioned exports **do exist**: `HireBinding`, `TaskBody`, `AnswerDigests`, `acceptanceText` and `answerText` are exported from `witness.ts` and re-exported by `index.ts`. The cited session JSON helpers, patterns, transport result types, `TransportCall`, gateway `Answer` and `AttachSessionResult` also exist. `SupervisorIdentityRef` matches C1’s specified shape, but C1’s eventual implementation remains unverified.

Owner actions, the distinction between protocol and operator privacy, S2’s product priority and cutting S3 first are consistent with requirements. WX3 is correctly placed before host advertising; WX4 and WB correctly gate affirmative privacy claims/public availability, subject to finding 5. WX1/WX2a remain conditions of design approval, not completed gates.

The on-disk tasks draft has **no numbered decisions 1–8 list**. If the intended reference is design §17’s first eight decisions:

1. **Accept:** separate grant paths/versions preserve the frozen payer contract.
2. **Accept:** memory-only owner credentials and explicit restart loss match the approved scope.
3. **Accept:** one attach attempt is a valid conservative S1 policy.
4. **Accept:** existing MCP transport is suitable, with the actual client limits implemented.
5. **Accept:** one slot, released only after confirmed cleanup.
6. **Accept:** raw-response digest binding and W’s own model input match WR-5.
7. **Accept:** signed binary and witness commitments support refusal before payment.
8. **Accept in principle:** evidence chooses the release constant; WB’s static-surface ownership must be corrected.

Not verified: experimental results, uncommitted work in other worktrees, eventual B2/C1/C2/C3 implementations, hosted configuration, binary behaviour or paid runs. This was a read-only document/source review; no tests were run and no files were changed.
