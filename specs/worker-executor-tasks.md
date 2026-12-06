# Worker-executor mode: tasks

Status: **Phase 3: tasks. Draft, revision 3** (after [review 1](reviews/worker-executor-tasks-review1.md) and
[review 2](reviews/worker-executor-tasks-review2.md); what changed: section 11). Phase 1 approved at
requirements revision 3 with the WX-2a/WX-2b amendment; Phase 2 approved at design revision 5 (revision 4 at
commit `5014229`; revision 5, the accepted task binding each API's target, approved in this document's review
round 2). **WX-1 and WX-2a have recorded passes** (2026-12-05; design 15, "Recorded results"); they forced the
design's revision 6 (design 18.5), and this document's edits for it are listed in section 11 ("Edits for design
revision 6"); WX-2b remains required before restricted acceptance. Implements [`worker-executor-design.md`](worker-executor-design.md)
("design 7.3" etc.) for [`worker-executor-requirements.md`](worker-executor-requirements.md) (ids WU-, WM-, WG-,
WF-, WW-, WR-, WN-, WC-, WO-, WD-, WT-, WS-, WA-, WX-, WDD-; tests WET-). It is run **alongside** the
requester-executor increment ([`requester-executor-tasks.md`](requester-executor-tasks.md), "RE tasks"; its task
ids A1, B1, … are used here unprefixed). This document's task ids all start with `W`. The **Wave 1 and Wave 2
carry-overs** at the end of the RE tasks document are binding context for every task here.

## 1. How the work is run

- **One task, one writer, one worktree.** Each task is written in its own git worktree, cut from the tip of the
  increment's branch `task/requester-executor` at the moment the task starts — after every task it depends on,
  here **or in the RE tasks**, has been integrated.
- **The writer does not commit, push or merge.** The coordinator runs the independent review on the writer's
  actual diff (section 6) and, **only after APPROVE**, integrates: the task's files are **copied into the
  increment branch and committed there** by the coordinator. There is no branch merge. Findings are fixed by the
  same writer in the same worktree and reviewed again.
- **File ownership is disjoint among tasks that can run at the same time — across both increments** (section 3).
  A task edits only the files listed for it. A needed change elsewhere is reported to the coordinator, not made.
- **A task starts when its own dependencies are integrated — not when a wave "opens".** Waves only group tasks
  for reading; WD1, for example, does not wait for unrelated WV3 tasks.
- **All files of a task are acquired together, before its worktree is cut.** A task is not started while any
  file in its list is held by a running task of either increment. Ownership is of whole files: "the stage lines
  only" or "one constant only" describes what a task may change, never a licence for two writers to hold copies
  of the same file at once.
- **Experiments in the Router checkout follow the same rule.** Each experiment has its own Router worktree and
  its own harness file (section 3); every result records the sha256 of the harness file it was produced with.
- **Every task leaves types and the full suite green**: `npm run types` and the full `npm test` pass in the
  task's worktree before it is handed to review, with only that task's changes on top of its base. Commands as
  RE tasks section 1 (npm, not pnpm; "types, focused, full"; a skipped test is reported as skipped).
- **State of the RE increment** (2026-12-05, updated): A1, A2, B4, B1, **B2 (`fa555a2`) and C1 (`539272e`)
  integrated**; C2, C3, CZ1–CZ3, D1, B3, E1–E3, G, F1, F2, ZL, ZF, S still to come. Section 3 orders every shared
  file after its RE owner.
- **The experiments the design's approval needed have passed** (WX-1 PASS; WX-2a PASS for condition C: round
  trip ≤ 300 ms, ≥ 1 Mbit/s per direction). WP1 ships condition C's thresholds as the one published set (design
  2, revision 6); the rollout is limited to that network scope; WX2b may only raise the values or narrow the
  scope.
- Sections: **S1** (one worker, one call at a time, USDC, to restricted testnet acceptance) is specified in
  full; **S2** (zUSDC) and **S3** (nested hires) are later waves with shorter briefs (5.8).
- Hours are estimates of focused work, with the same honesty note as the RE tasks: optimistic, without
  contingency or review rounds, not a demonstrated feasibility. No date is attached; nothing on the never-cut
  list is dropped for a date.

## 2. Waves and task table

| Wave | Content | Runs |
|---|---|---|
| **WV0** (**done: both PASS**, 2026-12-05) | WX1, WX2a: the two experiments the design's approval needs | run outside the increment branch; the two evidence files are to be integrated by the coordinator |
| **WV1** (can start now) | WP1 (protocol module); WK1 (worker execution store, storage checks, collector); WS3 (deployment files); WX4 (body-privacy experiment) | in parallel; all on files no RE task owns or will own |
| **WV2** | WK2 (worker tools and validation, after WP1 + WK1); WS0 (grant store and limit counters, after WP1); WR1 (requester transport and attribution, after WP1) | in parallel; still independent of B2, C1, C2, C3 |
| **WV3** | WS1 → WS2 (witness, after B2 and WS0); WK3 (the real runner and crash recovery, after C1 and WK2); WR2 → WR3 → WT1 (requester planning, verification, hire, after C2 and WR1; the toolkit after C3 and WR3) | the three chains in parallel |
| **WV4** | WD1 (texts, after D1); WE1 (integration on doubles, kills, old worker); WE2 (local real binary, maximum bundle); WX2b (timing on the real path, with WE2) | WD1 ∥ WE1 ∥ WE2; WX2b after WE2 |
| **WV5** | WG: final review of the whole worker-executor diff | — |
| **WV6** | WF1 (witness host) ∥ WF2 + WX3 (worker host) → WF3 (the paid run WA-8) → WB (body-privacy state) → WF4 (public stage) ; WF5 (independent operator) — rollout, **needs the owner** (section 7) | as the owner's actions allow |
| **WV7** (S2) | WZ1 (zUSDC in this mode, local) → WZ2 (paid) | after S1's local acceptance and the RE tasks CZ2, E3; WZ2 after WF3 and ZF |
| **WV8** (S3) | WN1 (nested: child transport) → WN2 (nested tests) | after WZ1 |

| Id | Wave | Title | Implements (requirements; design) | Depends on | Tests it adds | Est. h | Gate |
|---|---|---|---|---|---|---:|---|
| WX1 | WV0 | Router attestation across parties | WX-1; design 15 | — (one writer runs WX1 then WX2a, one after the other) | evidence | 2 | ★ |
| WX2a | WV0 | Timing harness against the minimum credential lifetime | WX-2a, WR-6; design 2, 15 | — | evidence | 4 | ★ |
| WP1 | WV1 | Protocol module: grant, registration, view, grantee request, worker tools, statement, **task body v2 with the accepted targets**, acceptance and answer v2, bounds, texts, vectors | WG-1…WG-3, WF-6, WW-1, WW-4 (the accepted target's format), WW-6, WW-10, WR-5, WD-1…WD-7 (strings); design 3 (with 3.6), 11, 2 (constants) | — | WET-1 | 8 | ★ |
| WK1 | WV1 | Worker execution store: records, reservations, quarantine, storage checks and accounting, collector | WW-8, WW-9, WW-10; design 7.1, 3.5 (expiry), 7.4 (records, quarantine) | — | WET-8 (store, storage, retention parts) | 6.5 | ★ |
| WS3 | WV1 | Deployment files: grant routes, witness and worker env examples, capped run root, runbook | WO-2, WO-3, WO-4; design 5.5, 7.1, 7.5 | B4 (integrated) | the Caddyfile and env-example checks | 1.5 | ★ |
| WX4 | WV1 | Body-privacy experiment | WX-4, WM-7; design 15 | — (its own Router worktree and harness file, copied from WX1's at a recorded sha256) | evidence | 4 | ★ |
| WK2 | WV2 | Worker service: capability, acceptance v2, the three tools, validation, replay, pause and drain, supply and answer v2 | WW-1…WW-4, WW-6, WW-8, WO-4, WR-5 (W side), WT-4; design 3.5, 3.6 (accepting and persisting the v2 task body; the target check against it), 6, 7.1, 7.2, 7.5, 11.3 | WP1, WK1 | WET-7, WET-8 (reservation, replay parts), WET-6 (worker side), WET-10 (double part) | 7.5 | ★ |
| WS0 | WV2 | Witness grant store and limit counters | WG-4…WG-6 (storage), WF-5 (counters), WT-10; design 5.1 step 11, 5.4 | WP1 | WET-4 (storage part), WET-5 (counter unit part) | 3 | ★ |
| WR1 | WV2 | Requester: worker-executor transport, worker port, attribution | WG-1, WG-6, WR-2, WR-6, WR-8, WM-5, WM-6; design 2, 4, 8.1, 8.3, 9 | WP1 | WET-11 (predicates), WET-8 (requester side), WET-12 (transport latches, in-process) | 7 | ★ |
| WS1 | WV3 | Witness: registration, grantee admission, grant front, grant view | WG-4…WG-6, WF-1…WF-5, WM-2, WO-1, WT-1…WT-3; design 3.3, 3.4, 5.1–5.4 | **B2**, WS0 | WET-2, WET-3, WET-4, WET-5 | 8 | ★ |
| WS2 | WV3 | Witness: stage, restricted membership, pause file, published limits and description | WF-7, WO-2, WO-4, WD-7 (witness texts, both modes); design 5.4, 5.5, 11.3, 12 | WS1 | WET-6 (witness side), WET-5 (published = enforced), WET-14 (witness strings) | 3 | ★ |
| WK3 | WV3 | Worker: the real runner (supervisor, forwarder, grantee attach), crash recovery, the supervisor's file-size option | WW-2, WW-5, WW-7, WW-9, WS-3; design 6, 7.1 (mechanisms 2, 3), 7.3, 7.4 | **C1**, WK2 | WET-9, WET-10 (real binary part), WET-8 (per-file limit, poll, capped filesystem) | 8 | ★ |
| WR2 | WV3 | Requester: the fourth transport kind in planning, verification, verdict, audit; both modes' texts by body-privacy state | WR-1…WR-4, WR-7, WD-1…WD-3, WD-7, WT-7; design 8.2–8.4, 9, 11.1, 11.2 | **C2**, WR1 (and the order rule of section 3 with CZ1, CZ3) | WET-11 (verdict, audit), WET-12 (money, resume), WET-14 (requester strings) | 6 | ★ |
| WR3 | WV3 | Requester: hire flow — **the per-hire transport factory, the MCP adapter with its per-tool response limit, the resume path**; the v2 task body with targets; acceptance v2, per-seq reservation, supply and answer v2, attribution in the task verdict and reports, sub-hire refusal | WW-1 (R side), WW-4 (R produces the accepted targets), WR-5, WR-7, WC-2, WC-3, WN-4, WD-3; design 3.5, 3.6, 8.4, 9, 12, 14.2 (last sentence) | WR2 (and the order rule with CZ2) | WET-13 (hire part), WET-19, WET-11 (report texts), the adapter's limit tests | 7 | ★ |
| WT1 | WV3 | Toolkit: mode selection, acknowledgement, no downgrade, default at the public stage, binary pins; **wiring the mode into a real hire through WR3's factory** | WC-1…WC-3, WDD-4; design 12 | **C3**, WP1, **WR3**, **WK2** (the real worker service and its fake runner, which the integration test runs against) (and the order rule with CZ1, CZ3) | WET-13 (toolkit part), WET-18, **the toolkit-to-real-hire integration test** | 4.5 | ★ |
| WD1 | WV4 | Texts: README, docs, toolkit README, written as generated regions; the generator; the cross-surface string test | WD-1…WD-7; design 11 | **D1**, WR2, WS2, WK2 | WET-14 (all surfaces) | 3.5 | ★ |
| WE1 | WV4 | Integration on doubles: end to end, real kills on R, the old worker, inherited tests with the mode on, mode off | WA-2…WA-7, WA-12, WU-1…WU-3; design 13 | WS2, WK3, WR3, WT1 | WET-12 (real kills), WET-13 (old worker), WET-15, WET-20, WET-3/5 (end to end) | 7 | ★ |
| WE2 | WV4 | Local real-binary end to end with a local Router; maximum-size bundle through MCP and the reverse proxy | WA-1, WR-5; design 13 | WS2, WK3, WR3, WT1 | WET-16 | 5 | ★ |
| WX2b | WV4 | Timing on the real path; the constants that ship | WX-2b, WR-6; design 2, 15 | WE2 | evidence; the constants' test | 2 | ★ |
| WG | WV5 | Final review of the whole diff | all | everything above | — | 2 | ★ |
| **WL** | WV5 | **Gate: S1 local acceptance** — recorded by the coordinator, no writer: WG approved; WE1 and WE2 green with **WET-16 passed, not skipped**; WX1 PASS; WX2a PASS; WX2b PASS **for a network condition that is still the supported one** (a recorded FAIL, INCONCLUSIVE, or a pass for a condition since withdrawn does not satisfy it) | WA-1…WA-7, WA-12; requirements section 8 (S1 "locally accepted") | WG, WE1, WE2, WX1, WX2a, WX2b | — | 0 | — |
| WF1 | WV6 | Witness host: grant routes, `restricted` | WO-2; design 5.5 | WG, F1 of the RE tasks, **WOA-1** | the refusals of WA-8 shown on the host | 2 | ★ |
| WF2 | WV6 | Worker host: capped run root, executor on; WX3 on that host | WO-3, WW-11, WX-3; design 7.1, 15 | WG, **WOA-2** | evidence (WX-3) | 4 | ★ |
| WF3 | WV6 | The paid run WA-8 | WA-8, WD-5; design 13 | WF1, WF2, **WOA-3** | WET-17 | 3 | ★ |
| WB | WV6 | Body-privacy state: the constant set from WX4's recorded result **and every static text regenerated for that state** | WM-7, WD-7; design 11 | WX4 (recorded), WD1; serialized with S and every other holder of the documentation files | WET-14 re-run in the new state | 1 | ★ |
| WF4 | WV6 | Public stage; toolkit release | WO-2, WC-1 | WF3, WB = demonstrated, **F2 of the RE tasks** (the toolkit's version and pins), **WOA-1, WOA-5** | — | 1 | ★ |
| WF5 | WV6 | Independent-operator run | WA-9 (operator part), WD-5 | WF3, **WOA-4** | WET-21 | 2 | ★ |
| WZ1 | WV7 | zUSDC in this mode, local: the combination table | WC-4, WA-10a; design 14.1 | **WL**, CZ2, E3 (not WF3: local acceptance does not wait for the paid run) | the three modes × two assets | 3 | ★ |
| WZ2 | WV7 | zUSDC in this mode, paid | WA-10b | WZ1, WF3, ZF, **WOA-3** | evidence | 2 | ★ |
| WN1 | WV8 | Nested hires: the child's transport bound to the sub-worker | WN-1…WN-3; design 14.2 | WZ1, WR3, WT1 | unit tests of the child binding | 4 | ★ |
| WN2 | WV8 | Nested hires: end to end on doubles | WA-11 | WN1 | the nested e2e | 3 | ★ |

Every ★ is an independent review of the task's actual diff or evidence (section 6); nothing is integrated without
APPROVE.

**Estimates** (implementation hours; reviews in addition, about 0.75 h per task and round): WV0 6; WV1 20;
WV2 17.5; WV3 36.5; WV4 17.5; WV5 2; WV6 13; S2 5; S3 7. **S1 to local acceptance (WV0–WV5): 99.5 implementation
hours plus about 16 of review ≈ 116 person-hours.** The longest dependency chain inside this increment is the
requester's: **WP1 8 → WR1 7 → WR2 6 → WR3 7 → WT1 4.5 → WE1 7 → WG 2 = 41.5 working hours** (the worker chain
WP1 → WK2 → WK3 → WE1 → WG is 32.5; WE2 → WX2b in place of WE1 gives the same length as WE1's). That figure
assumes C1, C2, C3 and B2 are already integrated when each is needed and that the experiments have passed; it
contains no review rounds and no contingency — **an optimistic figure, not a demonstrated feasibility**. The
external dependencies (the RE tasks, WX1 and WX2a, review rounds) will lengthen it. WV6 waits for the owner.

## 3. File ownership and order

Only the named task edits a file. "new" = created by it. A file that an RE task also owns is marked **⚠ after X**:
the worker-executor task is cut only after X is integrated.

| Task | Files (only this task edits them while it runs) |
|---|---|
| WX1, WX2a | new `evidence/worker-executor-wx1.md`, `evidence/worker-executor-wx2a.md`. In the Router checkout (uncommitted there): **one Router worktree, one writer, the two experiments strictly one after the other** — recorded here as serialized under one writer, which is how they are being run; harness files `tests/wire/wx1-worker-executor.local.test.ts` and `tests/wire/wx2a-worker-executor.local.test.ts` (where design 15 names a single file `wx-worker-executor.local.test.ts`, these per-experiment files apply; a result already produced with the single file records that file's sha256). Each evidence file records the sha256 of the harness file it was produced with |
| WP1 | new `packages/protocol/src/execution-grant.ts`; `packages/protocol/src/index.ts` (one export line; A1's, integrated — no RE task edits it again); new `tests/execution-grant-protocol.test.ts` |
| WK1 | new `agents/worker-service/src/execution-store.ts`; new `agents/worker-service/src/storage-check.ts`; new `tests/worker-service/execution-store.test.ts`; new `tests/worker-service/storage-check.test.ts` |
| WS3 | `live/deploy/witness.Caddyfile`; `live/deploy/proof-of-call-live.witness.env.example`; `live/deploy/proof-of-call-worker.env.example`; `live/deploy/proof-of-call-worker-01.env.example`; `live/deploy/proof-of-call-worker.service`; `live/deploy/proof-of-call-worker-01.service`; `live/DEPLOY.md` (all B4's or nobody's; B4 integrated; no later RE task edits them — F1 and ZF write evidence files only); new `tests/witness/grant-deploy-files.test.ts` |
| WX4 | new `evidence/body-privacy-wx4.md`. In the Router checkout: **its own Router worktree** (not WX1's) and its own harness file `tests/wire/wx4-body-privacy.local.test.ts`, started from a copy of WX1's harness whose sha256 the evidence records; it never edits WX1's or WX2a's file |
| WK2 | `agents/worker-service/src/{service,mcp,config,main,store}.ts`; new `agents/worker-service/src/executor.ts` (the state machine over the `CallRunner` seam of section 4A); new `tests/worker-service/executor-tools.test.ts`; new `tests/worker-service/executor-validation.test.ts`; new `tests/worker-service/executor-fakes.ts`; the existing `tests/worker-service/**` where acceptance v1 is asserted (additions only) |
| WS0 | new `witness/src/grant-store.ts`; new `witness/src/grant-limits.ts`; new `tests/witness/grant-store.test.ts`; new `tests/witness/grant-limits.test.ts` |
| WR1 | new `agents/requester/src/transport-worker-executor.ts`; new `agents/requester/src/worker-execution-port.ts`; new `agents/requester/src/attribution.ts`; new `tests/requester-remote/worker-executor-transport.test.ts`; new `tests/requester-remote/worker-executor-attribution.test.ts`; new `tests/requester-remote/worker-executor-doubles.ts` |
| WS1 | new `witness/src/grant-front.ts`; `witness/src/gateway.ts` **⚠ after B2**; `witness/src/verifier-front.ts` **⚠ after B2** (exports only: the pre-`101` client watch and the `101` writer made reusable; no behaviour change); `witness/src/session-store.ts` **⚠ after B1 (integrated); B2 does not own it**; `witness/src/http.ts` **⚠ after B1 (integrated)**; `witness/src/main.ts` **⚠ after B2**; `live/src/main.ts` (mounting the grant upgrade handler only) **⚠ after B1 (integrated)**; `tests/witness/front-harness.ts` **⚠ after B2** (additions only); new `tests/witness/grant-registration.test.ts`, `grant-admission.test.ts`, `grant-view.test.ts`, `grant-failures.test.ts` |
| WS2 (after WS1) | `witness/src/gateway.ts`; `witness/src/main.ts`; `tests/witness/front-harness.ts`; new `tests/witness/grant-stages.test.ts`, `grant-limits-published.test.ts` |
| WK3 (after WK2) | new `agents/worker-service/src/runner.ts`; new `agents/worker-service/src/attach-client.ts`; `agents/worker-service/src/{executor,main}.ts`; `packages/runtime/src/gated-supervise.mjs` and `packages/runtime/src/gated-exec.ts` **⚠ after C1 — the one additive option of design 7.1 and nothing else**; `tests/runtime/gated-supervise.test.ts` **⚠ after C1** (additions only); new `tests/worker-service/executor-run.test.ts`, `executor-kill.test.ts`, `executor-kill-daemon.ts`, `executor-storage.test.ts` |
| WR2 | `packages/protocol/src/witness.ts` (the additive extension of section 4A; A1's, integrated — no RE task edits it again); `packages/protocol/src/types.ts` (A2's, integrated — no RE task edits it again); `agents/requester/src/transport-local.ts` **⚠ after C1**; `agents/requester/src/plan-call.ts`, `verify.ts`, `verdict.ts`, `audit.ts` **⚠ after C2, and the order rule below with CZ1, CZ3**; `agents/requester/src/router.ts` (**one optional member of `RouterPort.privatePurchase`'s input and its use in the file's two port factories, nothing else**; no RE task has edited it yet — **CZ1 owns it later: order rule with CZ1**); `agents/requester/src/hire.ts` (the non-claims call only) **⚠ after C2, order rule with CZ1**; new `tests/requester-remote/worker-executor-plan.test.ts`, `worker-executor-verify.test.ts`, `worker-executor-audit.test.ts` |
| WR3 (after WR2) | `agents/requester/src/hire.ts` **⚠ after C2**; `agents/requester/src/hire-ens.ts` (no RE task owns it); new `agents/requester/src/hire-transport.ts` (the per-hire factory and the MCP adapter, section 4A); `agents/requester/src/task-verdict.ts` **⚠ order rule with CZ1**; `agents/requester/src/report.ts`, `task-report.ts` **⚠ order rule with CZ2**; new `tests/requester-remote/worker-executor-hire.test.ts`, `worker-executor-adapter.test.ts` |
| WT1 (after WR3) | `packages/toolkit/src/**` **⚠ after C3, order rule with CZ1, CZ3**; `agents/requester-mcp/src/core.ts` **⚠ after C3, order rule with CZ2**; new `tests/requester-remote/worker-executor-toolkit.test.ts`, `worker-executor-toolkit-hire.test.ts` |
| WD1 | `README.md`, `docs/**`, `packages/toolkit/README.md` **⚠ after D1; whole files held for the task's duration, so never while S or another documentation task runs; it does not change the stage lines**; `specs/README.md` **⚠ after D1**; new `scripts/sync-body-privacy-texts.mjs`; new `tests/worker-executor-texts.test.ts` |
| WE1 | new `tests/integration/worker-executor-harness.ts`, `worker-executor-e2e.test.ts`, `worker-executor-kill.test.ts`, `worker-executor-kill-daemon.ts`, `worker-executor-old-worker.test.ts`, `worker-executor-inherited.test.ts` |
| WE2 | new `tests/integration/worker-executor-relays.ts`, `worker-executor-local-real.test.ts` |
| WX2b (after WE2) | new `evidence/worker-executor-wx2b.md`; `packages/protocol/src/execution-grant.ts` (the threshold constants only) and their vector in `tests/execution-grant-protocol.test.ts` |
| WF1, WF2, WF3, WF5 | one evidence file each: new `evidence/worker-executor-wf1-witness.md`, `evidence/worker-executor-wx3-<host>.md`, `evidence/worker-executor-wf3-wa8.md`, `evidence/worker-executor-independent-operator.md` |
| WB (after WD1; never while S, WD1, D1 or WF4 holds a file below) | `packages/protocol/src/execution-grant.ts` (the `BODY_PRIVACY_STATE` constant only); **and, acquired together for the one step, every file that contains a generated body-privacy region**: `README.md`, `docs/**`, `packages/toolkit/README.md` — changed only by running `scripts/sync-body-privacy-texts.mjs`, nothing typed by hand. Evidence files are not among them and are never rewritten |
| WF4 (after WF3, WB) | new `evidence/worker-executor-wf4-availability.md`; `packages/toolkit/src/pins.ts` and `packages/toolkit/package.json` (the version only) **⚠ after F2** |
| Stage lines | not a task here: the stage lines of `README.md`, the toolkit README and `docs/ARCHITECTURE.md` stay **S's** (RE tasks). After WF3, WF4 and WF5 the coordinator runs S once more for this mode's line |
| WZ1 | new `tests/integration/worker-executor-zusdc.test.ts` |
| WZ2 | new `evidence/worker-executor-wz2-zusdc.md` |
| WN1 | `agents/requester/src/child-runner.ts` **⚠ after C3**; `packages/protocol/src/delegated.ts` (one reason code); `agents/requester/src/hire.ts` (removing WN-4's refusal for this mode); new `tests/requester-remote/worker-executor-child.test.ts` |
| WN2 | new `tests/integration/worker-executor-nested.test.ts` |

**The order rule for files that RE tasks not yet started also own** (`plan-call.ts`, `verify.ts`, `verdict.ts`,
`audit.ts`, `hire.ts`, `task-verdict.ts`: CZ1, CZ3; `report.ts`, `task-report.ts`, `core.ts`: CZ2;
`packages/toolkit/src/**`: CZ1, CZ3, F2; README and docs: D1, S). These files are **one serial chain across both
increments**. A worker-executor task and an RE task that share a file never run at the same time: whichever is
cut first is integrated before the other is cut, and the later one is written on top of it. The default, used
unless the coordinator records another order in the execution record: **RE chain first where the RE task has
already started; otherwise the worker-executor task first** (WR2, WR3, WT1 right after C2 / C3), so that neither
increment waits on the Router work CZ1 depends on. D1 is always before WD1.

**Shared files inside this increment, and the order that keeps one writer on each:**
`packages/protocol/src/execution-grant.ts`: WP1 → WX2b (constants) → WB (one constant).
`agents/worker-service/src/executor.ts`, `main.ts`: WK2 → WK3. `witness/src/gateway.ts`, `main.ts`,
`tests/witness/front-harness.ts`: (B2 →) WS1 → WS2. `agents/requester/src/hire.ts`: (C2 →) WR2 → WR3 (→ WN1).
`packages/toolkit/src/**`: (C3 →) WT1 → **F2 (RE: version and pins)** → WF4 (version) — F2 before WF4 always.
`README.md`, `docs/**`, `packages/toolkit/README.md`: (D1 →) WD1 → then S, WB and any later documentation task
strictly one at a time, each holding the whole files it touches.

**Parallel-safety check.** For every pair that may run at the same time, the intersection of owned files:

| Pair (may overlap in time) | Intersection |
|---|---|
| WP1 ∥ WK1 ∥ WS3 ∥ WX4 | none (protocol module, index, its test — worker-service store and storage files — `live/deploy/**`, `live/DEPLOY.md` — one evidence file) |
| WV1 tasks ∥ B2 | none (B2: `witness/src/gateway.ts`, `verifier-front.ts`, `main.ts`, `tests/witness/front-harness.ts`, two new tests) |
| WV1 tasks ∥ C1 | none (C1: `packages/runtime/gated-*`, `agents/requester/src/{forwarder,transport-requester-executor,transport-local,plan-call,verdict}.ts`, `tests/runtime/**`, three `tests/requester-remote/*` files) — WP1's `index.ts` line is not C1's |
| WK2 ∥ WS0 ∥ WR1 | none (`agents/worker-service/src/**`, `tests/worker-service/**` — new `witness/src/grant-{store,limits}.ts` and tests — three new files in `agents/requester/src/`, three new tests) |
| WK2, WS0, WR1 ∥ B2, C1, C2, C3 | none: WS0's two new witness files are not B2's; WR1's three new requester files are none of C1's, C2's or C3's; `agents/worker-service/**` is edited by no RE task |
| WS1 or WS2 ∥ WK3 ∥ WR2 or WR3 or WT1 (these three are one chain, never parallel with each other) | none (witness files — worker-service and `packages/runtime/gated-*` — `packages/protocol/src/{witness,types}.ts` and `agents/requester/src/**` — `packages/toolkit/src/**`, `core.ts`) |
| WK3 ∥ C2, C3 | none (C1 is integrated before WK3 is cut; C2 and C3 do not own `packages/runtime/**`) |
| WR2 or WR3 ∥ C3 | none (C3: toolkit, `core.ts`, `child-runner.ts`) |
| WT1 ∥ C2 | none |
| WR2, WR3, WT1 ∥ CZ1, CZ2, CZ3 | **never parallel** — the order rule above |
| WD1 ∥ WE1 ∥ WE2 | none (texts — two disjoint sets of new integration files) |
| WE1, WE2 ∥ E1, E2, E3 | none (different new files under `tests/integration/`) |
| WF1 ∥ WF2 | none (one evidence file each) |

**Not edited by any task here:** `packages/protocol/src/verifier-session.ts`; `agents/requester/src/forwarder.ts`,
`transport-requester-executor.ts`, `transport-witness.ts`; `agents/worker/**`; `witness/src/{store,executor,
router-facts,scheduler,containment,limits}.ts`; `packages/identity/**`; `packages/router-client/**`; `live/src/**`
except the one mount in `live/src/main.ts`; `demo/**`; root `package.json`, `package-lock.json` (no new
dependency). No file of the Router repository.

**Integration order:** WP1, WK1, WS3 → WS0, WK2, WR1 → (after B2) WS1 → WS2; (after C1) WK3; (after C2) WR2 →
WR3 → (after C3) WT1 → (after D1) WD1 → WE1, WE2 → WX2b → WG → **WL (the gate)** → the evidence files of WV6 →
WB → (after F2) WF4.

## 4. Coverage

**Design test ids → task.** WET-1 WP1 · WET-2, WET-3, WET-4 WS1 (WET-4's storage part WS0) · WET-5 WS0
(counters), WS1 (enforcement), WS2 (published = enforced), WE1 (end to end) · WET-6 WS2 (witness), WK2 (worker
pause and switch) · WET-7 WK2 · WET-8 WK1 (store, accounting, retention), WK2 (reservation, replay), WK3 (capped
filesystem, per-file limit, poll), WR1 (requester side: reservation expiring, hand-over deadline) · WET-9 WK3 ·
WET-10 WK2 (doubles), WK3 (real binary) · WET-11 WR1 (predicates), WR2 (verdict, audit), WR3 (report texts) ·
WET-12 WR1 (in-process latches), WR2 (money, resume), WE1 (real kills) · WET-13 WR3 (hire), WT1 (toolkit), WE1
(the real old worker) · WET-14 WP1 (strings), WS2, WR2, WK2 (each surface), WD1 (README, docs, evidence labels,
the cross-surface test), WB (re-run per state) · WET-15 WE1 · WET-16 WE2 · WET-17 WF3 · WET-18 WT1 · WET-19 WR3
· WET-20 WE1 · WET-21 WF5. **Every WET id has a task.**

**Requirement ids → task.**

| Requirements | Tasks |
|---|---|
| WU-1…WU-3 | WE1 (WET-20), every task's "unchanged" checks |
| WM-1, WM-3 | WR2 (unchanged verification), WE2 |
| WM-2 | WS1 (credentials in memory only), WK2 (no credential on W) |
| WM-4 | WR2 (aggregate loss), WE1 |
| WM-5 | WR1 (no attach path in R), WS1 (one claim), WT1 (no downgrade) |
| WM-6 | WR1, WR2, WR3 |
| WM-7, WA-9 | WX4, WB, WF5 |
| WG-1…WG-3 | WP1, WR1 |
| WG-4…WG-6 | WS0, WS1 |
| WF-1…WF-5 | WP1, WS0, WS1 |
| WF-6 | WP1, WE1 (WET-15) |
| WF-7 | WS2 |
| WW-1 | WP1, WK2, WR3 |
| WW-2, WW-3, WW-4, WW-6 | WK2 (WW-2's connection rule: WK3; WW-4's accepted targets: format WP1, produced by WR3, checked by WK2) |
| WW-5, WW-7, WW-9 | WK3 (records: WK1) |
| WW-8, WW-10 | WK1, WK2 |
| WW-11, WO-3 | WF2 / WX3 |
| WR-1, WR-3, WR-4, WR-7 | WR2 |
| WR-2, WR-6, WR-8 | WR1 (thresholds: WX2a, WX2b) |
| WR-5 | WP1, WK2, WR3, WE2 |
| WN-4 | WR3 · WN-1…WN-3: WN1, WN2 |
| WC-1…WC-3 | WT1, WR3, WE1 · WC-4: WZ1, WZ2 |
| WO-1 | WS1 · WO-2: WS2, WS3, WF1, WF4 · WO-4: WS2, WK2, WS3 |
| WD-1…WD-7 | WP1 (strings), WR2, WR3, WS2, WK2 (surfaces), WD1, WB; WD-5: WF3, WF5 |
| WT-1…WT-3, WT-8, WT-10 | WS0, WS1 · WT-4: WK2 · WT-5, WT-6: WR1, WR2 · WT-7: WR2, WE1 · WT-9: WT1, WR3, WE1 |
| WS-1…WS-5 | WK2, WK3, WR1 · WS-6: WN1, WN2 |
| WA-1 | WE2 · WA-2 WR1, WR2, WE1 · WA-3 WS1 · WA-4 WT1, WR3, WE1 · WA-5 WK1, WK2, WK3 · WA-6 WS1, WS2, WE1 · WA-7 WE1 · WA-8 WF3 · WA-10a WZ1 · WA-10b WZ2 · WA-11 WN2 · WA-12 WG (against design 18.3) |
| WX-1 | WX1 · WX-2a WX2a · WX-2b WX2b · WX-3 WF2 · WX-4 WX4 |

**Gaps, stated.** No task adds an automated test for: the operator command `executor-resolve` beyond WET-9's two
cases (its plumbing is WK3's); monitoring of the new events (a runbook item of WF1 and WF2). WA-9's operator part
has evidence (WF5), not an automated test. **WS-6 is not a gap: it is implemented by WN1 and tested by WN2**
(S3); in S1 no sub-hire exists in this mode (WN-4, WR3, WET-19), so there is nothing for it to protect yet.

## 4A. Interfaces between tasks

The one place where cross-task shapes are written. The owner exports exactly this; a consumer assumes exactly
this. A needed change is reported to the coordinator and made by the owner, here first. Field-level contents are
the design's (3.2–3.5); this section fixes names, signatures and where they live.

**Decision that makes the first wave disjoint:** everything new of the protocol lives in the **new module**
`execution-grant.ts` — including the acceptance and answer v2 builders and this mode's disclosure and non-claim
strings, which the design sketched "next to v1" in `witness.ts` / `types.ts`. Those two files receive only the
additive extension listed under WR2.

**WP1** — `packages/protocol/src/execution-grant.ts`:

```ts
// versions, tokens, paths, headers
export const GRANT_VERSION: "subetha-execution-grant-v1";
export const GRANT_VIEW_VERSION: "subetha-grant-view-v1";
export const GRANTEE_REQUEST_VERSION: "subetha-grantee-session-request-v1";
export const GRANT_UPGRADE_TOKEN: "subetha-verifier-grant-stream/1";
export const HEADER_GRANT_SESSION_REQUEST: "x-subetha-grant-session-request";
export const GRANT_PATH: "/v1/verifier-grants";
export function grantViewPath(paymentId: string): string;        // /v1/verifier-grants/{id}
export function grantSessionPath(paymentId: string): string;     // /v1/verifier-grants/{id}/session
export const MAX_GRANT_AHEAD_MS: 120000; export const MAX_GRANT_BODY_BYTES: 2048;

// the grant (text 7.5), registration, view
export interface ExecutionGrant { version: typeof GRANT_VERSION; paymentId: string; orderId: string; intentSha256: string;
  finalOrderSha256: string; grantee: string; nonce: string; expiresAtMs: number; payerSignature: string }
export function grantText(f: { witnessOrigin: string; paymentId: string; orderId: string; intentSha256: string;
  finalOrderSha256: string; grantee: string; nonce: string; expiresAtMs: number }): string;
export function grantTextOf(grant: ExecutionGrant, witnessOrigin: string): string;
export function grantSha256(text: string): string;
export function parseExecutionGrant(value: unknown): Parsed<ExecutionGrant>;
export type GrantStatus = "registered" | "lapsed" | "claimed";
export type ClaimPath = "grantee" | "payer" | "witness-executor";
export interface GrantView { /* design 3.3, exactly */ }
export function parseGrantView(value: unknown): Parsed<GrantView>;     // strict, per-path members
export function grantViewIsOwn(view: GrantView, expect: { origin: string; paymentId: string }): boolean;

// the grantee's attach (text 7.6)
export interface GranteeSessionRequest { version: typeof GRANTEE_REQUEST_VERSION; paymentId: string; grantSha256: string;
  nonce: string; expiresAtMs: number; granteeSignature: string }
export function granteeSessionText(f: { witnessOrigin: string; paymentId: string; grantSha256: string; nonce: string; expiresAtMs: number }): string;
export function encodeGranteeRequest(r: GranteeSessionRequest): string;
export function decodeGranteeRequest(headerValue: unknown, pathPaymentId: string): Parsed<GranteeSessionRequest>;
export function classifyGrantRequest(method: string, path: string, rawHeaders: readonly string[], headLength: number, allowedHosts?: readonly string[]):
  { route: "register" } | { route: "view"; paymentId: string } | { route: "attach"; paymentId: string }
  | { route: "refuse"; status: number; code: GrantError | "not_found" };
export function grantSwitchingProtocolsHead(nonce: string): string;
export function parseGrantSwitchingProtocols(statusCode: number, headers: Readonly<Record<string, string | string[] | undefined>>, rawHeaders: readonly string[], nonce: string): boolean;

// errors: codes only on the grantee path; a view only with grant_exists on the owner path
export type GrantError = SessionError | "grant_invalid" | "grant_not_found" | "grant_exists" | "grant_not_registered";
export const GRANT_ERRORS: Readonly<Record<GrantError, number>>;
export function grantErrorBody(code: GrantError, extra?: { retryAfterMs?: number; view?: GrantView }): string;
export function parseGrantError(status: number, body: unknown): { code: GrantError; retryAfterMs?: number; view?: GrantView } | undefined;
export const GRANT_NOT_REGISTERED_BODY: string;                         // the one byte-identical 404 body (design 3.4)

// worker tools (design 3.5)
export interface ReserveExecutionInput { taskId: string; taskSecret: string; seq: number }
export interface ExecuteCallInput { /* design 3.5 */ }
export interface ExecutionStateInput { taskId: string; taskSecret: string; seq: number }
export type WorkerRefusalCode = "no_capacity" | "executor_off" | "seq_not_current" | "reservation_consumed" | "reservation_expired"
  | "reservation_unknown" | "handover_invalid" | "handover_conflict" | "grant_invalid" | "grant_signer" | "grant_grantee"
  | "witness_not_allowed" | "deadline_too_close" | "order_not_canonical" | "order_digest" | "order_mismatch" | "target_mismatch"
  | "binary_pin" | "execution_not_found";
export type WorkerRefusal = { ok: false; reason: WorkerRefusalCode; retryAfterMs?: number };
export type ReserveExecutionOutput = { ok: true; reservationId: string; expiresAtMs: number } | WorkerRefusal;
export type WorkerExecutionState = "admitted" | "attached" | "session_done" | "proving" | "bundle_ready" | "failed";
export interface ExecutionStateOk { /* design 3.5 */ }
export type ExecutionStateOutput = ExecutionStateOk | WorkerRefusal;
export function parseReserveExecutionOutput(v: unknown): Parsed<ReserveExecutionOutput>;
export function parseExecutionStateOutput(v: unknown): Parsed<ExecutionStateOutput>;   // the worker's contract, strict
// amended 2026-12-06 (coordinator decision, accepted in review; the statement fix): the requester's reading, beside
// the strict one. Only for `bundle_ready` with a bundle that passed every bundle rule: an absent or malformed
// statement gives the bundle without a statement and `statementDefect`; every other rule refuses as above (design 3.5).
export type ExecutionStatementDefect = "statement_missing" | "statement_malformed";
export function parseExecutionStateAnswer(v: unknown): Parsed<ExecutionStateOutput> & { readonly statementDefect?: ExecutionStatementDefect };
export function parseExecuteCallInput(v: unknown): Parsed<ExecuteCallInput>;
export function handoverSha256(input: ExecuteCallInput): string;        // canonical JSON without taskSecret
export const MAX_WORKER_EXECUTION_RESPONSE_BYTES: 524288;
export const WORKER_EXECUTOR_TOOLS: { reserve: "reserve_execution"; execute: "execute_call"; state: "execution_state" };

// statement (7.7), acceptance v2, answer and supply v2
export function executionStatementText(f: { acceptanceSha256: string; taskId: string; seq: number; paymentId: string; grantSha256: string;
  outcome: "bundle" | "failed"; bundleSha256?: string; reason?: string }): string;
// task body v2 with the accepted targets (design 3.6) — worker-executor hires only; v1 TaskBody and parseTaskBody untouched
export const TASK_BODY_V2_VERSION: "subetha-task-body-v2";
// Named AcceptedApiTarget: `ApiTarget` already exists in types.ts (no `scheme`) and is re-exported by index.ts; it is not changed.
export interface AcceptedApiTarget { readonly scheme: "https"; readonly host: string; readonly port: 443; readonly path: string; readonly method: "GET" }
export interface TaskBodyV2 { readonly version: typeof TASK_BODY_V2_VERSION; readonly taskId: string; readonly instruction: string;
  readonly apis: readonly { readonly id: string; readonly description: string; readonly target: AcceptedApiTarget }[]; readonly maxCalls: number }
export function parseTaskBodyV2(value: unknown): Parsed<TaskBodyV2>;                  // strict; refuses a v1 body
export function taskBodyV2Sha256(task: TaskBodyV2): string;                           // the acceptance's "task sha256" line
export function apiTargetsSha256(apis: TaskBodyV2["apis"]): string;                   // [[id, scheme, host, port, path, method]…] sorted by id
export function acceptedTargetOf(task: TaskBodyV2, apiId: string): AcceptedApiTarget | undefined;
export function targetMatchesOrder(target: AcceptedApiTarget, order: { host: string; path: string }): boolean;   // byte equality; the constants checked
export function taskBodyV1Of(task: TaskBodyV2): TaskBody;                             // ids and descriptions only: what the model is given
export interface AcceptTaskInputV2 { readonly hire: HireBinding; readonly task: TaskBodyV2; readonly taskSecret: string;
  readonly executor: { readonly mode: "worker-executor"; readonly witnessOrigin: string } }
export function parseAcceptTaskInputV2(value: unknown): Parsed<AcceptTaskInputV2>;

export interface ExecutorCommitment { mode: "worker-executor"; deliverySha256: string; witnessOrigin: string; targetsSha256: string }
// v2 texts follow the v1 builders of witness.ts (`acceptanceText(hire, task)` at :755, `answerText(digests)` at :804):
// the same lines in the same order with the v2 first line; the acceptance's "task sha256" is taskBodyV2Sha256, and it has
// the three added lines of design 3.5 (mode, executor, targets sha256).
export function acceptanceTextV2(hire: HireBinding, task: TaskBodyV2, executor: { deliverySha256: string; witnessOrigin: string }): string;
export function acceptanceExecutorOf(text: string): Parsed<ExecutorCommitment>;      // fails for a v1 text
export interface SupplyResultInputV2 { taskId: string; taskSecret: string; seq: number; outcome: string; callNumber?: number; responseSha256?: string }
export function suppliedRowsSha256V2(rows: readonly (readonly [number, string, number | null, string | null])[]): string;
export function answerTextV2(digests: AnswerDigests): string;                         // digests.suppliedSha256 = suppliedRowsSha256V2(…)
export function responseSha256(rawBody: Uint8Array): string;

// bounds and thresholds (milliseconds, bytes)
export const WORKER_EXECUTOR_BOUNDS_V1: { reservationMs: 120000; executionMaxMs: 240000; runFsBytesMax: 33554432;
  execDirBytesMax: 16777216; callDataReserveBytes: 655360; bundleRetainAfterDeadlineMs: 600000;
  recordRetainAfterDeadlineMs: 86400000; deletionGraceMs: 120000; maxExecutionRecords: 256; callsAtOnce: 1 };
// Design 2, revision 6: ONE published set — WX-2a's condition C. WX2b may only raise a value or narrow the condition.
export const WORKER_EXECUTOR_THRESHOLDS: { tRegisterMs: 32000; tHandoverMs: 29000; tAdmitMs: 27000; tGateMs: 23000;
  minIssuedCredentialLifetimeMs: 35000;      // required of the quote's private.policy.minCredentialLifetimeMs, before signing
  purchaseTimeoutMs: 30000; finalizeTimeoutMs: 10000;   // this transport kind only; the shared 180,000 / 60,000 are not changed
  minReservationRemainingMs: 60000; maxPrecheckRoundTripMs: 2000;   // with minIssuedCredentialLifetimeMs: unmeasured policy bounds
  condition: "C: RTT <= 300 ms and >= 1 Mbit/s per direction on R-S, R-W and W-S; WX-2a harness, 2026-12-05" };
// The order digest is NOT new: `canonicalFinalOrder(input, mode).sha256` / `finalOrderSha256(canonicalBytes)` of witness.ts
// (:1242, :1207) — re-exported use only; execution-grant.ts defines no other canonical form (design 3.2).
/** Decodes ExecuteCallInput.finalOrderB64 and requires it to be ALREADY canonical ("exact"): the bytes W hashes, checks and writes. */
export function handoverOrderOf(input: ExecuteCallInput): Parsed<{ readonly bytes: Buffer; readonly sha256: string; readonly order: FinalOrder }>;
// texts
// amended 2026-12-06 (coordinator decision, accepted in review): the type, the state and the three sentences live in
// the leaf module `packages/protocol/src/body-privacy.ts` (no imports; not exported by the barrel), loaded by both
// this module and `types.ts`; this module re-exports the type and the state (the same binding) and keeps
// `bodyPrivacySentence`, which throws `WitnessFormatError` (the leaf cannot import it without a cycle).
export type BodyPrivacyState = "demonstrated" | "inconclusive" | "contrary";   // re-exported from body-privacy.ts
export const BODY_PRIVACY_STATE: BodyPrivacyState;                      // "inconclusive" until WB; re-exported from body-privacy.ts
export function bodyPrivacySentence(state?: BodyPrivacyState): string;
export function workerExecutorDisclosures(state?: BodyPrivacyState): readonly string[];   // design 11.1, lines 3–7
export function workerExecutorNonClaims(state?: BodyPrivacyState): readonly string[];     // design 11.2
export function workerInstructionsExecutor(): string;                   // design 11.3
export function witnessDisclosureWorkerExecutor(state?: BodyPrivacyState): string;
export function runLabel(operatedBySubEtha: boolean, operator?: string, state?: BodyPrivacyState): string;
export const WORKER_EXECUTOR_FORBIDDEN_PHRASES: readonly string[];
```

**WK1** — `agents/worker-service/src/execution-store.ts`, `storage-check.ts` (no import from WP1: bounds are a
constructor argument, results are WK1's own unions; WK2 maps them to wire codes):

```ts
export interface ExecutorBounds { reservationMs: number; executionMaxMs: number; runFsBytesMax: number; execDirBytesMax: number;
  callDataReserveBytes: number; bundleRetainAfterDeadlineMs: number; recordRetainAfterDeadlineMs: number; deletionGraceMs: number; maxExecutionRecords: number }
export type CleanupStatus = "pending" | "done" | "unconfirmed";
export interface SupervisorIdentityRef { pgid: number; token: string; bootId: string; startedAtMs: number }   // C1's SupervisorIdentity, structurally
export interface ExecutionRecord { version: "subetha-worker-execution-v1"; taskId: string; seq: number; taskSecretSha256: string;
  taskDeadlineAtMs: number; handoverSha256: string; paymentId: string; grantSha256: string; state: string; runToken: string;
  supervisors: readonly SupervisorIdentityRef[]; attachSentAtMs?: number; gateOpenedAtMs?: number;
  failure?: { stage: string; reason: string }; bundle?: { sha256: string; bytes: number };
  statement?: { text: string; signer: string; signature: string };
  bundleRetainUntilMs: number; recordRetainUntilMs: number; cleanup: CleanupStatus; admittedAtMs: number; updatedAtMs: number }
/** A cleanup obligation that outlives requester access. `key` addresses it (operator command, resolve):
 *  "<taskId>-<seq>" for origin "execution"; "entry-<sha256 of the run-root entry name>" for origin "unowned". */
export interface QuarantineRecord { version: "subetha-worker-quarantine-v1"; key: string; origin: "execution" | "unowned";
  taskId?: string; seq?: number;            // origin "execution" only
  runToken?: string;                        // the run directory's name, when one is known
  entryName?: string;                       // origin "unowned": the run-root entry as found
  /** Whether this obligation holds the executor slot. Copied from the execution record's slot ownership when the
   *  record is rewritten as a quarantine; always false for origin "unowned". Persisted, so a restart rebuilds it. */
  holdsSlot: boolean;
  supervisors: readonly SupervisorIdentityRef[]; cleanup: "pending" | "unconfirmed"; createdAtMs: number; recordRetainUntilMs?: number }
export type ReserveResult = { ok: true; reservationId: string; expiresAtMs: number }
  | { ok: false; reason: "no_capacity" | "consumed" | "expired" | "storage" | "record_limit"; retryAfterMs?: number };
export class ExecutionStore {
  constructor(dir: string, bounds: ExecutorBounds, now?: () => number);
  lock(): void;                                                     // single instance; throws if held
  reserve(taskId: string, seq: number): ReserveResult;              // same id and expiry on repeat; never renewed
  consume(taskId: string, seq: number, reservationId: string, record: ExecutionRecord): "ok" | "unknown" | "expired" | "consumed";
  /** Releases the slot held by this execution or by the execution-origin quarantine with this key ("<taskId>-<seq>").
   *  Durable; only the executor calls it, and only after confirmed cleanup. A no-op if that key does not hold it. */
  releaseSlot(key: string): void;
  /** Who holds the slot. **Rebuilt at construction from what is on disk, never from memory**: a live unconsumed
   *  reservation; else an execution record whose `cleanup` is not "done"; else a quarantine record with
   *  `holdsSlot: true`. At most one exists; more than one is a store error (fail closed: executor off). */
  slotHolder(): { key: string; kind: "reservation" | "execution" | "quarantine" } | undefined;
  slotHeld(): boolean;
  read(taskId: string, seq: number): { kind: "record"; record: ExecutionRecord; expired: boolean } | { kind: "quarantine"; record: QuarantineRecord } | undefined;  // fail closed
  publish(record: ExecutionRecord): void;                           // temp + fsync + rename + fsync dir; size-checked
  publishBundle(taskId: string, seq: number, bytes: Uint8Array): { sha256: string; bytes: number };
  readBundle(taskId: string, seq: number): Buffer | undefined;      // undefined after bundleRetainUntilMs, by the clock
  usedBytes(): number;                                              // block-rounded; temps and quarantine included
  list(): { records: ExecutionRecord[]; quarantine: QuarantineRecord[]; unreadable: string[] };
  removeTemps(): number;
  collect(): { bundles: number; records: number; quarantined: number };   // acts only on cleanup "done"; rewrites others as quarantine at expiry
  publishQuarantine(record: QuarantineRecord): void;                // durable, size-checked, counted in usedBytes()
  readQuarantine(key: string): QuarantineRecord | undefined;
  resolveQuarantine(key: string): void;                             // deletes the quarantine record; the caller has already cleaned
}
/** The filesystem calls `checkRunRoot` makes, injectable for tests. */
export interface StorageFsSeam { statfs(path: string): { blocks: number; bsize: number }; stat(path: string): { dev: number; isDirectory: boolean };
  readdir(path: string): string[]; accessWrite(path: string): void }
export type StorageCheck = { ok: true; totalBytes: number } | { ok: false; reason: "run_root_missing" | "run_root_inaccessible" | "run_root_same_filesystem" | "run_root_not_capped" };
export function checkRunRoot(runRoot: string, execDir: string, maxBytes: number, fs?: StorageFsSeam): StorageCheck;   // identity, cap, accessibility — never contents
export function listRunRoot(runRoot: string): { name: string; isDirectory: boolean }[];
export function unboundedLocalAllowed(listenHost: string, witnessOrigins: readonly string[]): boolean;
```

**WK2 ↔ WK3** — `agents/worker-service/src/executor.ts` (WK2 writes the state machine against this seam with a
fake; WK3 supplies the real one in `runner.ts`):

**Who does what — fixed, so the fake and the real runner are interchangeable:**

| Responsibility | Owner |
|---|---|
| Everything under the run root (creating the run directory, the order file, removing them); starting and stopping process groups; **confirming containment**; the one outbound connection | the **runner** (`CallRunner`), and nobody else |
| Every durable record change (`ExecutionStore.publish`, `publishQuarantine`, `resolveQuarantine`); copying the bundle out (`publishBundle`); signing the 7.7 statement; holding the response text in memory and dropping it; **releasing the slot** (`releaseSlot`) | the **executor** (`WorkerExecutor`), and nobody else. The runner never touches the store |
| Order | the executor persists **before** it asks the runner for the action a write guards (the runner reports the moment through `on`, the executor publishes, then the runner proceeds — `on` is awaited); the executor releases the slot only after confirmed cleanup: in a normal execution after the runner returned `"done"` from `cleanup`; at startup after `recover` answered `cleaned`; for a quarantine after `recover` answered `cleaned` or `resolveByOperator` succeeded and the quarantine was durably resolved (the handling table below) |

```ts
/** What the task store tells the executor about a task. Built by service.ts from StoredTask; undefined when the task is gone. */
export interface StoredTaskView { readonly taskId: string; readonly taskSecretSha256: string; readonly deadlineAtMs: number;
  readonly live: boolean;                                   // accepted, not ended, before its deadline
  readonly requester: string;                               // the hire's payer address (signer of grants)
  readonly executor?: { readonly witnessOrigin: string; readonly acceptanceSha256: string; readonly task: TaskBodyV2 };  // present exactly for a worker-executor hire
  readonly currentRequest?: { readonly seq: number; readonly apiId: string } }   // the brain's published request, if any

export type RunUpdate =                                     // each is a durable state the executor publishes before the runner continues
  | { at: "supervisor_started"; supervisor: SupervisorIdentityRef }
  | { at: "attach_sent" } | { at: "attached" } | { at: "gate_opened" } | { at: "session_done" }
  | { at: "prover_started"; supervisor: SupervisorIdentityRef };
export type RunResult =
  | { outcome: "bundle"; bundle: Buffer; responseText: string; responseSha256: string }     // bundle read from the run root, size-checked
  | { outcome: "failed"; failure: { stage: "attach" | "session" | "prove" | "timeout" | "storage"; reason: string } };

/** What recovery is asked about: every stored obligation and every run-root entry is exactly one of these. */
export type RecoveryInput =
  | { kind: "execution"; record: ExecutionRecord; entryPresent: boolean }     // cleanup not "done", or state not terminal
  | { kind: "quarantine"; record: QuarantineRecord; entryPresent: boolean }   // survives expiry and restarts
  | { kind: "unexpected_entry"; name: string; isDirectory: boolean };         // a run-root entry no record names
export type RecoveryOutput =
  | { kind: "cleaned" }                 // containment confirmed AND the entry (if any) removed, by the runner
  | { kind: "unconfirmed" };            // nothing was deleted

export interface CallRunner {
  /** Design 7.3 steps 1–6: run directory, supervisor, attach, gate, session, proof. Awaits `on` at each update. Never throws. */
  run(call: { record: ExecutionRecord; grant: ExecutionGrant; finalOrder: Buffer; target: AcceptedApiTarget;
              deadlines: ExecuteCallInput["deadlines"]; witnessOrigin: string; deadlineAtMs: number },
      on: (update: RunUpdate) => Promise<void>): Promise<RunResult>;
  /** Design 7.3 step 8 for a call of THIS process: confirm the groups gone, then remove the run directory. */
  cleanup(record: ExecutionRecord): Promise<"done" | "unconfirmed">;
  /** AUTOMATIC recovery (startup). Design 7.4 steps (iv)–(v) for one input: containment check of every recorded
   *  identity, then removal. For an OWNED input (an execution record, or a quarantine of origin "execution") it
   *  answers `cleaned` when every recorded identity was confirmed gone — including the valid pre-launch case of an
   *  owned record with NO identity (a crash after `admitted` was published and before a supervisor was started:
   *  nothing ran, design 7.4 `failed{restart: not_started}` with cleanup done; any run directory the record names is
   *  removed). For `unexpected_entry` and for a quarantine of origin "unowned" it ALWAYS answers `unconfirmed` and
   *  deletes nothing — at the first start and at every later one: for those, an empty identity list is not
   *  containment. The shared contract suite has both cases. */
  recover(input: RecoveryInput): Promise<RecoveryOutput>;
  /** OPERATOR-AUTHORIZED resolution — a different operation, reachable only from `WorkerExecutor.resolve` (the
   *  `executor-resolve` command), never from startup. `operatorConfirmed: true` is the operator's statement that
   *  nothing of this obligation is running. Origin "execution": the containment check is still made, and `cleaned`
   *  only if it passes. Origin "unowned": the operator's statement is the containment evidence; the runner removes
   *  the named run-root entry and answers `cleaned` (or `unconfirmed` if the entry cannot be removed). */
  resolveByOperator(input: { record: QuarantineRecord; entryPresent: boolean; operatorConfirmed: true }): Promise<RecoveryOutput>;
  /** Lists the run root (for reconciliation); undefined when it cannot be listed. */
  listRunRoot(): { name: string; isDirectory: boolean }[] | undefined;
  /** Hashes the configured binary now. */
  binarySha256(): Promise<string>;
}
```

What the executor does with a `RecoveryOutput` (WK2 implements this; the fake and the real runner are both
tested against it):

| Input | `cleaned` | `unconfirmed` |
|---|---|---|
| `execution` | publish the record's recovered state by design 7.4's table with `cleanup: "done"`; then `releaseSlot(key)` | publish `cleanup: "unconfirmed"`; slot not released; executor off |
| `quarantine`, origin `"execution"` (from `recover` at startup, or from `resolveByOperator`) | in this order: `resolveQuarantine(key)` (durable) → **`releaseSlot(key)` if the record has `holdsSlot: true`** → readiness re-evaluated; if no other obligation is unresolved the executor becomes ready and a new reservation is granted | leave the record (its `holdsSlot` unchanged); executor off |
| `quarantine`, origin `"unowned"`, from `recover` | **never**: automatic recovery must answer `unconfirmed`; the executor treats `cleaned` here as a contract violation, changes nothing and stays off | leave the record; executor off — at every restart, however many |
| `quarantine`, origin `"unowned"`, from `resolveByOperator` | `resolveQuarantine(key)` (durable); no slot to release (`holdsSlot` is false); readiness re-evaluated | leave the record; executor off |
| `unexpected_entry` (from `recover`) | **never**: the executor treats `cleaned` here as a contract violation, changes nothing and stays off | `publishQuarantine({ origin: "unowned", key: "entry-…", entryName, holdsSlot: false, supervisors: [], cleanup: "unconfirmed", … })`; executor off. Only `executor-resolve` clears it, through `resolveByOperator` |

**Slot ownership through a quarantine.** When the collector rewrites an expired execution record as a
quarantine record (design 7.1), it sets `holdsSlot` to whether that execution holds the slot — which it does
exactly when its `cleanup` is not `"done"`. The slot therefore stays held, on disk, across the rewrite and
across restarts (`slotHolder()` is rebuilt from the files), and it is released by the executor, and only by it,
after the quarantine's confirmed cleanup and durable resolution. A crash between `resolveQuarantine` and
`releaseSlot` leaves no holder on disk, so the rebuilt state is "free": the two steps cannot leave the slot
held with nothing to resolve. `WorkerExecutor.resolve(key)` is the only caller of `resolveByOperator`.

```ts
export class WorkerExecutor {
  constructor(deps: { store: ExecutionStore; runner: CallRunner; sign: (text: string) => Promise<string>; address: string;
    config: ExecutorConfig; now: () => number });
  startup(): Promise<{ enabled: boolean; reasons: string[] }>;       // design 7.4's order; readiness after reconciliation
  enabled(): boolean;
  reserve(input: ReserveExecutionInput, task: StoredTaskView | undefined): ReserveExecutionOutput;
  execute(input: ExecuteCallInput, task: StoredTaskView | undefined): Promise<ExecutionStateOutput>;
  state(input: ExecutionStateInput, task: StoredTaskView | undefined): ExecutionStateOutput;
  /** In memory only; cleared when taken, at the supply timeout, when the task ends, and at shutdown. */
  takeResponse(taskId: string, seq: number): { text: string; sha256: string } | undefined;
  resolve(key: string): Promise<"resolved" | "unconfirmed" | "unknown">;   // the operator command's body
}
export interface ExecutorConfig { on: boolean; pauseFile?: string; witnessOrigins: readonly string[]; deliveryBin: string;
  srsDat: string; deliverySha256: string; runDir: string; executionDir: string; storage: "capped" | "unbounded-local" }
```

Environment names (WK2 parses, WS3 documents): `WORKER_EXECUTOR`, `WORKER_EXECUTOR_PAUSE_FILE`,
`WORKER_WITNESS_ORIGINS`, `SUBETHA_ZKTLS_DELIVERY_BIN`, `SUBETHA_ZKTLS_SRS_DAT`, `WORKER_DELIVERY_SHA256`,
`WORKER_RUN_DIR`, `WORKER_EXECUTION_DIR`, `WORKER_EXECUTOR_STORAGE`; witness: `WITNESS_WORKER_EXECUTOR`
(`0|restricted|1`), the existing `WITNESS_SESSION_PAUSE_FILE`.

**WK3** — `packages/runtime/src/gated-exec.ts` gains the optional `fileSizeLimitKiB?: number` in `startGated`'s
options and `gated-supervise.mjs` the optional leading argument `--fsize-kib <n>`; absent = C1's behaviour
unchanged. `agents/worker-service/src/attach-client.ts`: `attachGrantee(options: { origin: string; paymentId:
string; request: GranteeSessionRequest; timeoutMs: number }): Promise<{ ok: true; socket: Duplex } | { ok: false;
code: string }>` (one connection, no redirect, sends nothing after the head until the `101`).
`agents/worker-service/src/runner.ts`: `createRunner(deps: { config: ExecutorConfig; bounds: ExecutorBounds;
startGated; confirmGroupGone; startForwarder; attach: typeof attachGrantee; signText: (text: string) =>
Promise<string>; address: string; now: () => number }): CallRunner` — the three C1 functions are passed in (as
RE tasks section 4A types them), so the runner is constructed in `main.ts` and tested with real and scripted
ones. Lifecycle: one runner per service process; it keeps no state between calls except the handles of the call
in progress; it never reads or writes `WORKER_EXECUTION_DIR`; on process exit it leaves everything for the next
start's recovery.

**WS0** — `witness/src/grant-store.ts`, `grant-limits.ts`:

```ts
export interface GrantRegistration { version: "subetha-witness-grant-record-v1"; paymentId: string; orderId: string; intentSha256: string;
  finalOrderSha256: string; grantSha256: string; grantee: string; payer: string; nonce: string; expiresAtMs: number; registeredAtMs: number }
export class GrantStore { constructor(dataDir: string); read(paymentId: string): GrantRegistration | undefined;   // fail closed, as SessionStore.read
  write(r: GrantRegistration): void; list(): { records: GrantRegistration[]; unreadable: string[] }; removeTemps(): number }
export class GrantLimits { constructor(values: GrantLimitValues, now?: () => number);
  chargeRegistration(payer: string, grantee: string): { ok: true } | { ok: false; retryAfterMs: number };   // rate + open count, atomically
  closeRegistration(payer: string, grantee: string): void;          // at claim (any path) and at expiry
  chargeAttach(grantee: string): { ok: true } | { ok: false; retryAfterMs: number };
  takeGranteeSession(grantee: string): boolean; releaseGranteeSession(grantee: string): void;
  published(): GrantLimitValues }
export interface GrantLimitValues { registrationsPerMinute: { perPayer: number; perGranteeKey: number };
  openRegistrations: { perPayer: number; perGranteeKey: number }; attachesPerMinute: { perGranteeKey: number }; concurrent: { perGranteeKey: number } }
```

**WS1** — `witness/src/gateway.ts` gains `registerGrant(input): Promise<Answer>`, `readGrant(input):
Promise<Answer>`, `attachGrantee(input): Promise<AttachSessionResult>` (the same result type as `attachSession`,
with `releaseCapacity`), `GatewayDeps.grants?`, `GatewayConfig.workerExecutor?`; `session-store.ts`'s
`SessionRecord` gains the optional `path?: "grantee"`, `attachedBy?: string`, `grantSha256?: string` (all three or
none; `sessionViewOf` unchanged); `grant-front.ts` exports `grantUpgradeHandler(gateway, options)` and the
`POST` / `GET` handlers mounted by `http.ts`. WS2 adds `setWorkerExecutor(stage)` and the `verifierGrants`,
`disclosures.workerExecutor` members of `describe()`.

**WR1** — `agents/requester/src/worker-execution-port.ts`, `transport-worker-executor.ts`, `attribution.ts`:

```ts
export interface WorkerExecutionPort {
  reserve(seq: number): Promise<ReserveExecutionOutput | { ok: false; reason: "transport" }>;
  execute(input: Omit<ExecuteCallInput, "taskId" | "taskSecret">): Promise<ExecutionStateOutput | { ok: false; reason: "transport" }>;
  state(seq: number): Promise<ExecutionStateOutput | { ok: false; reason: "transport" }>;
}
export interface GrantWitnessAccess { origin: string; describe(): Promise<unknown>;
  register(grant: ExecutionGrant, ownerKey: string): Promise<{ status: number; body: unknown }>;
  view(paymentId: string, ownerKey: string): Promise<{ status: number; body: unknown }> }
export class WorkerExecutorTransport /* structurally an ExecutionTransport<TransportCall>. It carries no `implements` clause and is
  never edited again: once WR2 has widened `RequesterTransport["kind"]`, an instance is assignable to RequesterTransport as it is */ {
  readonly kind: "worker-executor"; readonly witnessOrigin: string;
  constructor(deps: { port: WorkerExecutionPort; witness: GrantWitnessAccess; workerAddress: string; payerAddress: string;
    signText: (text: string) => Promise<string>; home: string; now: () => number; thresholds?: typeof WORKER_EXECUTOR_THRESHOLDS });
  reserve(input: { profileId: string; requestId: string; worker?: { seq: number } }): Promise<{ ok: true; slotId?: string; expiresAtMs?: number } | { ok: false; reason: string; retryAfterMs?: number }>;
  start(call: TransportCall, ctx: { ownerKey: string; finalOrder: Buffer; idempotencyKey: string; slotId?: string }): Promise<TransportStartResult>;
  collect(call: TransportCall, ctx: { ownerKey: string }): Promise<TransportCollectResult>;
}
export interface Attribution { attributed: boolean; grant: boolean; sessionRecord: boolean; statement: boolean; reason?: string }
export function computeAttribution(input: { verified: boolean; callDir: string; workerAddress: string; witnessOrigin: string;
  acceptanceSha256: string; taskId: string; seq: number; bundleSha256?: string }): Attribution;   // from saved files only (design 8.3, 8.4 audit)
export function noBundleReason(view: GrantView | undefined): "no_session" | "session_interrupted" | "no_bundle" | "claimed_by_other_path" | "attach_outcome_unknown";
```

**Amended 2026-12-06 (coordinator decision, accepted in review): the optional members of the constructor's deps**
(`WorkerExecutorTransportDeps`, `agents/requester/src/transport-worker-executor.ts`; a caller that passes none gets
the design's behaviour):

```ts
  readonly acceptanceSha256?: string | (() => string | undefined);  // sha256 (acceptanceSha256V2) of THIS hire's verified v2 acceptance text,
      // a value or a function read when a bundle arrives; W's statement is checked against it before anything of it is stored.
      // Absent: the bundle is still collected, the record says `statement_unchecked`, and the call cannot be attributed
  readonly sleep?: (ms: number) => Promise<void>;   // the pause between two polls of `execution_state`; default a real timer
  readonly pollMs?: number;                         // collect's first poll interval, doubling up to maxPollMs; default 1,000 (design 8.1)
  readonly maxPollMs?: number;                      // the largest poll interval; default 5,000
  readonly lockWaitMs?: number;                     // how long `collect` waits for another process that owns this call right now
                                                    // (the per-call lock); default 30,000; then `execution_unreachable` (`handover_busy`)
```

WR1 writes into `calls/<n>/execution.json` the members `reservation`, `grant`, `grantRegistration`, `handover`,
`workerState`, `statement` and the file `calls/<n>/grant-view.json`, through its own reader and writer; WR2 makes
`readExecution` accept them.

**WR2** — the additive protocol extension of design 9, exactly (the approved section 4A of the RE tasks is not
changed; these are optional additions):

```ts
// packages/protocol/src/witness.ts
export type ExecutionTransportKind = "local" | "witness" | "requester-executor" | "worker-executor";
export type TransportReserveResult = { readonly ok: true; readonly slotId?: string; readonly expiresAtMs?: number }
  | { readonly ok: false; readonly reason: string; readonly retryAfterMs?: number };
// ExecutionTransport.reserve(input: { profileId; requestId; readonly worker?: { readonly seq: number } })
// packages/protocol/src/types.ts
export interface Verdict { /* unchanged members */ readonly attribution?: { attributed: boolean; grant: boolean; sessionRecord: boolean; statement: boolean; reason?: string } }
export function callNonClaims(transport: ExecutionTransportKind, payment?: …): readonly string[];   // fourth kind → workerExecutorNonClaims()
// agents/requester/src/plan-call.ts
export interface PlanCallOptions { /* unchanged members */ readonly workerSeq?: number }
```

**Amended 2026-12-06 (coordinator decision, accepted in review; a deviation from the block above, accepted in WR2's
review):** `types.ts` imports nothing from `execution-grant.ts` at run time — that import made a
module-initialization cycle that stopped real processes. Its one run-time import is the leaf module
`body-privacy.ts` (WP1's block above), from which `WITNESS_NON_CLAIMS[1]` follows the state. The mode's lines are
passed in by the caller:

```ts
// packages/protocol/src/types.ts
export function callNonClaims(transport: ExecutionTransportKind, payment?: Pick<InboundRecord, "asset" | "recipientCheck">,
  modeLines?: readonly string[]): readonly string[];
  // worker-executor: modeLines required (throws without them); requester-executor: optional (without them the design's
  // own list); local, witness: fixed lists, modeLines refused
export function taskNonClaims(witness?: { readonly ensWorker: boolean; readonly commonOperator?: boolean;
  readonly mode?: "witness-executor" | "requester-executor" | "worker-executor"; readonly inboundAsset?: InboundAsset;
  readonly modeLines?: readonly string[] }): readonly string[];   // modeLines as in callNonClaims
// agents/requester/src/verdict.ts — the callers that build the lines for the release's state
export function modeNonClaims(kind: ExecutionTransportKind, state?: BodyPrivacyState): readonly string[] | undefined;   // undefined for local, witness
export function verdictNonClaims(kind: ExecutionTransportKind, payment?: Pick<InboundRecord, "asset" | "recipientCheck">,
  state?: BodyPrivacyState): readonly string[];
```

**WR3** — the per-hire transport hand-off. **Single owner: WR3** (the factory, the MCP adapter, the hire and
resume paths that call it). Today a transport is made by `transportFor(home)` **before** the worker connection
exists (`packages/toolkit/src/mcp.ts:60`, `agents/requester-mcp/src/core.ts:91`, `:916`,
`agents/requester/src/hire-ens.ts:212`, `:254`) and reaches the hire as `HireDeps.transport`
(`agents/requester/src/hire.ts:86`). This mode's transport needs that connection and the pinned worker address.
The seam, additive (a caller that passes nothing new behaves exactly as today):

```ts
// agents/requester/src/hire-transport.ts (new)
/** What the mode needs that exists before any worker is known. Assembled by the toolkit (WT1); injectable in tests. */
export interface WorkerExecutorModeDeps { readonly witness: GrantWitnessAccess; readonly signText: (text: string) => Promise<string>;
  readonly payerAddress: string; readonly deliveryPins: readonly string[]; readonly now?: () => number;
  readonly thresholds?: typeof WORKER_EXECUTOR_THRESHOLDS }
/** What only the hire knows, once the hire record exists. */
export interface HireTransportContext { readonly home: string; readonly taskId: string;
  readonly worker: { readonly address: string; readonly port: WorkerExecutionPort } }
export type HireTransportFactory = (ctx: HireTransportContext) => RequesterTransport;
export function workerExecutorTransportFactory(deps: WorkerExecutorModeDeps): HireTransportFactory;
/** The production MCP adapter: the three tools over the hire's worker client. `execute` and `state` go through a
 *  client whose pinned fetch has maxBytes = MAX_WORKER_EXECUTION_RESPONSE_BYTES and are parsed with that limit;
 *  every other tool of the hire keeps the default 256 KiB client. */
export function workerExecutionPortOf(clients: { readonly standard: WorkerClient; readonly large: WorkerClient },
  task: { readonly taskId: string; readonly taskSecret: string }): WorkerExecutionPort;
// agents/requester/src/hire.ts — additive
export interface HireDeps { /* unchanged members, `transport` included */ readonly transportForHire?: HireTransportFactory;
  readonly workerExecutor?: { readonly deliveryPins: readonly string[]; readonly witnessOrigin: string } }
```

Rules: when `transportForHire` is present the hire uses it **instead of** `transport` for every call of that
hire — built once after the hire record is written or loaded (so a **resumed** hire builds it the same way from
the recorded snapshot and the lazily connected client, `hire-ens.ts:163-169`), and passed to `planCall`,
`resumeCall` and `verify`; when it is absent nothing changes. `hire-ens.ts` opens the second (`large`) client
with `pinnedFetch(pin, { ...fetchOptions, maxBytes: MAX_WORKER_EXECUTION_RESPONSE_BYTES })`
(`PinnedFetchOptions.maxBytes` exists, `packages/identity/src/safe-fetch.ts:242`; no identity-package edit) and
closes both. The dependency spreads of `hire-ens.ts:249-254` and `core.ts:916` already pass unknown `HireDeps`
members through; where one does not, the pass-through line is WR3's in `hire-ens.ts` and WT1's in `core.ts`.

**Amended 2026-12-06 (coordinator decision, accepted in review): WR3's additions, all optional:**

```ts
// agents/requester/src/hire.ts
export interface WorkerClient { /* unchanged members */
  callRaw?(tool: string, args: Readonly<Record<string, unknown>>): Promise<string> }   // the RAW tool text; the three execution tools only
export interface HireDeps { /* as above */
  readonly workerLarge?: WorkerClient }      // a second client to the same worker, 512 KiB; only execute_call and execution_state go through it
export type HireEnd = /* unchanged members */ | "mode_unavailable";   // no valid v2 acceptance; decided before anything is quoted, signed or paid
// agents/requester/src/hire-transport.ts
export interface WorkerExecutorModeDeps { /* as above */ readonly sleep?: (ms: number) => Promise<void> }   // the pause between two polls
export function workerExecutorHireDeps(deps: WorkerExecutorModeDeps): { readonly transportForHire: HireTransportFactory;
  readonly workerExecutor: { readonly deliveryPins: readonly string[]; readonly witnessOrigin: string } };   // both members from one set of deps
// agents/requester/src/hire-ens.ts
export interface EnsSeamDeps { /* unchanged members */
  readonly workerExecutorFor?: (home: string) => Pick<HireDeps, "transportForHire" | "workerExecutor"> | undefined }
```

With `workerExecutor` given, `transportForHire`, `workerLarge` and `callRaw` on both clients are required, and the
hire refuses `mode_unavailable` without them (design 9, amended). `hire-ens.ts` opens `workerLarge` itself
(`EnsHireDeps` omits it). When `workerExecutorFor` is given, the `transportForHire` and `workerExecutor` members
given directly are removed before its answer for the home applies.

**WT1** assembles `WorkerExecutorModeDeps` in `packages/toolkit/src/mcp.ts` (the witness access, `signText` and
`payerAddress` it already builds for `WitnessTransport`, plus `DELIVERY_SHA256_PINS` from `pins.ts`) and, for a
home in this mode, passes `transportForHire: workerExecutorTransportFactory(deps)` and `workerExecutor` — and no
`WitnessTransport` — through `core.ts` to the hire. It exports `modeFor` accepting `"worker-executor"`,
`--mode worker-executor`, `--acknowledge-worker-executor`, and `DELIVERY_SHA256_PINS: readonly string[]`.

**WD1 ↔ WB** — generated regions. A body-privacy sentence in a static file is never typed: it sits between the
markers `<!-- body-privacy:<id> -->` and `<!-- /body-privacy:<id> -->`, where `<id>` names one of the protocol
module's text functions (`sentence`, `worker-executor-disclosure`, `requester-executor-disclosure`,
`witness-disclosure`, `run-label-subetha`). `scripts/sync-body-privacy-texts.mjs` (WD1's; `node
scripts/sync-body-privacy-texts.mjs [--check]`) rewrites every region in `README.md`, `docs/**` and
`packages/toolkit/README.md` from those functions for the **current** `BODY_PRIVACY_STATE`; `--check` fails if a
region differs or a body-privacy sentence stands outside a region. The texts of all three states therefore exist
only in the protocol module (WP1, vector-tested there); **no demonstrated wording is present in any static file
before WB**.

## 5. Implementation briefs

Each brief is handed to its writer verbatim, with the three worker-executor documents, the RE design, and the RE
tasks document (for its section 4A and its carry-overs). The **common rules, acceptance commands and report
format of RE tasks section 5 apply unchanged** (do not edit outside your list; do not commit, push or merge; no
hosted system; no secret read, printed or placed; testnets only in fixtures; never weaken or skip an existing
test; "types, focused, full"; the five-part report).

### 5.1 WV0 — experiments already running

**WX1, WX2a.** Procedures: design 15, as written (WX2a: revision 3's added-operations list is part of it). Files:
the evidence files only; the harness stays uncommitted in the Router checkout. Provide per evidence file: date,
commits of both repositories, binary sha256, platform, commands, numbers, PASS / FAIL / INCONCLUSIVE, and for
WX2a the six derived thresholds with the condition they hold for. Checklist: [WX-1] supplied-secrets list, the
repeat with R's directory moved away, the payload-bytes comparison, both negative controls; [WX-2a] every real
operation performed or the result is INCONCLUSIVE; `E` enforced; a preliminary run under the revision 1
procedure is labelled preliminary. Hand-off: WX2a's numbers go to WP1 (if it is still open) or to WX2b.
**Done (2026-12-05): both PASS**, summarised with their deviations in design 15 ("Recorded results"). As run,
one harness file (`tests/wire/wx-worker-executor.local.test.ts`, sha256 `03c5d655…79bee4`) held both
experiments under the one writer — the single-file case section 3 allows for, recorded with its sha256.
**Ownership in the Router checkout:** one writer, one Router worktree, WX1 finished before WX2a's harness file
is touched; the two harness files of section 3; each evidence file states the harness file's name and sha256 at
the time of the run it reports, so a later edit of a harness cannot silently change what a result means.

### 5.2 WV1 — can start now

### WP1 — Protocol module (WV1)

Context: every other task consumes these shapes; nothing else may define a wire shape of this mode.
Read: requirements WG, WF-6, WW-1, WW-6, WW-10, WR-5, WD, WM-7; design 2 (constants), 3 (all), 11;
`packages/protocol/src/verifier-session.ts` whole, with its module header's nine decisions, and the Wave 1
carry-overs (use its helpers — `parseSessionJson`, `sessionJsonWithinBounds`, the id and hex patterns — rather
than re-implementing rules); `packages/protocol/src/witness.ts` for texts 7.1, 7.2 and `canonicalJson`.
Files: section 3 (WP1). **You do not edit `witness.ts`, `types.ts` or `verifier-session.ts`.**
Provide: section 4A (WP1), exactly; `BODY_PRIVACY_STATE = "inconclusive"`; **the thresholds of design 2,
revision 6, as literal values with the condition string** (section 4A) and a vector that checks the recursion's
ordering (`tRegisterMs ≥ tHandoverMs ≥ tAdmitMs ≥ tGateMs ≥ 10,000`, `minIssuedCredentialLifetimeMs = tRegisterMs
+ 3,000 ≤ 40,000`). **The final-order digest** (design 3.2, revision 6): you add no hashing rule —
`handoverOrderOf` calls `canonicalFinalOrder(decoded, "exact")` from `witness.ts`; `parseExecuteCallInput`
checks the base64 and the size only and leaves canonicality to `handoverOrderOf` (so `order_not_canonical` and
`order_digest` stay distinct refusals); vectors: canonical bytes accepted; the same order pretty-printed, with
another key order, with a trailing newline → refused; the digest equal to `canonicalFinalOrder(prettyPrinted,
"lab").sha256` of the same order (R's side) — the cross-form equality WX-2a's first trial lacked.
Checklist: [WF-6] no export of `verifier-session.ts` changes behaviour; the old vectors untouched; [WG-1] the
7.5 text line for line; a cross-domain signature never verifies; [3.3] the per-path member rules, `attachedAtMs`
semantics in the doc comment exactly as design 3.3; [3.4] `GRANT_NOT_REGISTERED_BODY` is one constant; the
grantee error builder cannot emit a view; [3.5] every row of the tool table has a parser case; `handoverSha256`
ignores `taskSecret` and nothing else; [WR-5] `responseSha256` over raw bytes; [WD-7] every sentence about body
privacy is produced through `bodyPrivacySentence`; forbidden phrases exported; never throws on hostile JSON;
bounds before parsing; **[3.6] task body v2**: `parseTaskBodyV2` strict at every level and refusing a v1 body;
`parseTaskBody` (v1, not yours) still refusing a v2 body — asserted by a vector, not by editing it; host and
path validated by **`validTarget(host, path)` imported from `./validate.js`**
(`packages/protocol/src/validate.ts:52` — the grammar the order check uses): no edit to `witness.ts` or
`validate.ts`, no duplicated regular expression, no URL parsing or normalisation; after the strict v2 shape
check, the v1 rules for `taskId`, `instruction`, ids, descriptions and `maxCalls` are applied by **calling
`parseTaskBody` on the target-stripped projection** (`taskBodyV1Of`), not by restating them; the type is
`AcceptedApiTarget` (the existing public `ApiTarget` of `types.ts` is untouched and the star export from
`index.ts` stays unambiguous); `targetMatchesOrder` is byte equality; `apiTargetsSha256` independent of the order of `apis`;
`acceptanceTextV2` carries the v2 `task sha256` and the three added lines; `taskBodyV1Of` drops every target.
Assume: nothing from any other task. Tests: WET-1 (all vector groups listed in design 3.5's last paragraph).
Focused: `npx vitest run tests/execution-grant-protocol.test.ts tests/verifier-session-protocol.test.ts`.

### WK1 — Worker execution store, storage checks, collector (WV1)

Context: the durable half of the worker's executor, with no process handling and no protocol import, so that it
can be written now.
Read: requirements WW-8, WW-9, WW-10; design 3.5 ("Expiry is logical"), 7.1 whole, 7.3 (the record), 7.4 (what
recovery reads); `witness/src/session-store.ts` and `store.ts` as the pattern for atomic publication and
fail-closed reads; `packages/runtime/src/fsutil.ts`.
Files: section 3 (WK1). Provide: section 4A (WK1), exactly.
Checklist: [7.1] `checkRunRoot` judges identity, cap and accessibility only — **never contents**; device
comparison with the data directory and with the run root's parent; total size from `statfs`; [7.1 mechanism 4]
`reserve` refuses unless `usedBytes() + callDataReserveBytes ≤ execDirBytesMax`, and holds that reserve until
`releaseSlot`; every write size-checked first; block rounding; [slot] one reservation-or-admitted call;
`releaseSlot` is the only release; [one reservation per seq] reservations are records; the same id and expiry on
repeat; [expiry] `read` and `readBundle` decide by the clock, independent of `collect`; [collector] acts only on
`cleanup: "done"`; others become quarantine records at `recordRetainUntilMs`, stay counted, and nothing of theirs
is deleted; physical deletion within the grace; [fail closed] an unreadable record is never "absent"; no order,
signature or response in any record (type-level and by test).
Assume: nothing. Tests: the store, accounting and retention parts of WET-8 (fake clock; the collector paused and
running; expiry while "down"; record limit; temporary files counted), `checkRunRoot` through its seam and — where
the test host can create one — on a real tmpfs or disk image (skipped, and reported as skipped, where it cannot).
Focused: `npx vitest run tests/worker-service/execution-store.test.ts tests/worker-service/storage-check.test.ts`.

### WS3 — Deployment files (WV1)

Context: examples and the runbook; nothing is enabled by this task.
Read: design 5.5, 7.1 (the capped run root, the override), 7.5, 12; `live/DEPLOY.md`; B4's files.
Files: section 3 (WS3). Provide: the Caddy routes for `POST /v1/verifier-grants`, `GET /v1/verifier-grants/*`
and the Upgrade on `…/session` (no wider match; the raw Upgrade settings B4 used; a response body limit that
admits 512 KiB on the **worker's** route for the two tools); `WITNESS_WORKER_EXECUTOR=0` in the witness example;
the worker examples with every name of section 4A, `WORKER_EXECUTOR=0`, and no secret or real identity; the
worker service units with a size-limited tmpfs for the run root (32 MiB) commented as the required form; the
runbook: enabling order (witness `restricted` → worker pause file absent → executor on), the storage checks'
reasons, `executor-resolve`, withdraw → wait 180 s → pause, the hard switch, rollback.
Checklist: no token value, no host name of a person; the override documented as local-only; the old routes
unchanged. Tests: `tests/witness/grant-deploy-files.test.ts` (routes present and no wider; env names equal
section 4A's list; no secret-shaped value). Focused: that file and `tests/witness/catalogue-example.test.ts`.

### WX4 — Body-privacy experiment (WV1)

Procedure and outcomes: design 15 (WX-4), in WX1's world. **Its own Router worktree and harness file** (section
3): cut from the Router commit WX1 ran on, with a copy of WX1's harness taken at a recorded sha256; it does not
wait for WX2a and never edits WX1's or WX2a's file. Files: the evidence file only, which records the harness
sha256. Provide: the surfaces
searched, the taps, the source citations by file and line, and one of **demonstrated / inconclusive / contrary**
— absence of the marker in files alone is inconclusive. Hand-off: the recorded state goes to WB. No text
anywhere changes before WB.

### 5.3 WV2

### WK2 — Worker service: capability, tools, validation (WV2; after WP1, WK1)

Context: everything the worker service decides before a process is started, and everything it answers.
Read: requirements WW-1…WW-4, WW-6, WW-8, WO-4, WT-4, WD-4; design 3.5, 6, 7.1, 7.2, 7.5, 11.3;
`agents/worker-service/src/` whole (K-5 secret handling at `service.ts`, the forbidden variables at
`config.ts:63-67`, `:89`, the payload limit in `mcp.ts:167`).
Files: section 3 (WK2). Provide: `WorkerExecutor` and `CallRunner` as section 4A; `accept_task` with the optional
`executor` member and the v2 acceptance (only when `WORKER_EXECUTOR=1`, the pause file is absent and `startup()`
enabled the executor); the three tools with the 512 KiB response limit for `execute_call` and `execution_state`
only; `supply_result` v2 and the v2 answer; the `CallPort` that resolves with W's own text only when
`responseSha256` matches; the instructions text by `WORKER_EXECUTOR`; `main.ts` wiring with a runner that
refuses (`executor_off`) until WK3 supplies the real one.
Checklist: [7.2] the order exactly — parse, authenticate (task store, else the record's secret digest), **replay
lookup before every admission check**, then checks 4–10; a refusal creates no record and signs nothing;
**[3.6] the accepted task**: `accept_task` in this mode takes `AcceptTaskInputV2`, parses the body with
`parseTaskBodyV2`, signs `acceptanceTextV2`, and **persists the v2 body with the task** (the task store's `task`
member; `StoredTaskView.executor.task`); **the v2 body is projected to v1 (`taskBodyV1Of`) before the brain is
constructed and before the task is executed** — the brain, its prompts and every existing code path of the task
see a v1 `TaskBody`, and no target reaches the model;
[WT-4] the order is compared with `acceptedTargetOf(task, currentRequest.apiId)` from that persisted body, also
after a restart; `target_mismatch` for another host, another path, `target` ≠ order, an API the brain did not
ask for at this seq, **and for an order and a `target` that agree with each other but not with the accepted
target**; the hand-over's `target` is never the basis; **[recovery contract]** `startup()` builds one
`RecoveryInput` per unfinished record, per quarantine record and per unexpected run-root entry and applies the
table of section 4A to each `RecoveryOutput` — the store is written and the slot released by the executor only;
**[design revision 6]** check 8 is `handoverOrderOf(input)` — `order_not_canonical` when the bytes are not
already canonical, `order_digest` when `.sha256` differs from `grant.finalOrderSha256`; `T_admit` (27,000) is
read from the constants; [WW-3] the forbidden-variable refusal still holds with the executor on; no argument logged; the order and
the grant signature never reach the task store; [3.5] every row of the tool table; [7.5] pause file: no v2
acceptance, no new reservation, a granted reservation honoured, the drain line once; hard switch; [v1] an
acceptance without `executor` is byte for byte today's v1; existing tests unchanged.
Assume: WP1's and WK1's exports; a fake `CallRunner` (yours, in `executor-fakes.ts`, whose header comment
freezes its behaviours for WK3 and WE1). **The fake's contract tests are written as a reusable suite**
(`runnerContract(makeRunner)` exported from `executor-fakes.ts`), in two parts.
*Part 1 — what any conforming runner does* (run against your fake, and by WK3 against the real runner): each
permitted row of section 4A's handling table; an unexpected entry → `unconfirmed` → an `unowned` quarantine,
then **three further restarts each still `unconfirmed` with the entry untouched**; that quarantine resolved
through `resolveByOperator` → entry removed → quarantine durably resolved → executor ready; `resolveByOperator`
for an execution-origin quarantine whose group is still alive → `unconfirmed`; **expiry → quarantine →
resolution → a new reservation succeeds** (an admitted execution left `unconfirmed`, taken past
`recordRetainUntilMs` so the collector rewrites it with `holdsSlot: true`, a restart in between showing the slot
still held and `no_capacity`/`executor_off`, then cleanup confirmed, the quarantine resolved, the slot released,
and `reserve_execution` for another call granted); `run` awaiting `on` before each guarded action; confirmed cleanup (`cleanup` → `done` in a normal execution; `recover` → `cleaned` or operator resolution in recovery) before the slot is released.
*Part 2 — what the executor refuses* (run against a **deliberately invalid fake** only; a real runner is never
required, or able, to produce these): `unexpected_entry → cleaned` and `unowned quarantine → cleaned` from
automatic `recover` → the executor changes nothing, deletes no record, releases nothing and stays off. Tests: WET-7; WET-8's reservation and replay parts (replay after
supply, after task completion, after restart, with the grant expired); WET-6's worker side; WET-10 on doubles;
the WET-1 tool-table rows against the real handlers.
Focused: `npx vitest run tests/worker-service`.

### WS0 — Witness grant store and limit counters (WV2; after WP1)

Context: the two new witness modules that need nothing of B2.
Read: design 5.1 step 11, 5.2, 5.4; `witness/src/session-store.ts`, `store.ts` (`PublishUncertain`, `recordKey`);
the Wave 2 carry-over "Stores fail closed".
Files: section 3 (WS0). Provide: section 4A (WS0).
Checklist: the record holds no signature and no credential [WT-10]; read fails closed exactly as
`SessionStore.read`; `PublishUncertain` on an uncertain directory sync; counters: rate windows, open
registrations released at claim and expiry, the grantee session pool of 1; `published()` returns the constants
enforcement reads. Tests: the storage part of WET-4 (RT-29's cases on this store), counter unit tests.
Focused: `npx vitest run tests/witness/grant-store.test.ts tests/witness/grant-limits.test.ts`.

### WR1 — Requester transport, worker port, attribution (WV2; after WP1)

Context: the requester's side of one call in this mode, in three new files, tested against scripted doubles of
the worker and the witness. It does not touch planning or the hire loop.
Read: requirements WG-1, WG-6, WR-2, WR-6, WR-8, WM-5, WM-6; design 2, 4, 8.1, 8.3, 8.4 (audit), 9, 10;
`agents/requester/src/transport-local.ts`, `transport-witness.ts` (the pattern for latches and resume),
`packages/protocol/src/witness.ts:1416-1440`.
Files: section 3 (WR1). Provide: section 4A (WR1). The class satisfies `ExecutionTransport<TransportCall>`
structurally; do not edit `transport-local.ts` (WR2 widens the unions).
Checklist: [reserve] `worker` required; the witness description read and checked before W is asked; [start] the
order: `K_reg` check → grant built from R's own records only → persisted (fsync) → registration → durable note →
`K_ho` check and reservation unexpired → latch (fsync) → `execute_call`; nothing handed over when a check fails;
identical replays only after a lost answer; **no code path attaches a session or calls `POST /v1/executions`**
(asserted by a test that greps the built module's imports and by counters on the doubles); [collect] poll to
`returnBundleBy`; the bundle's digest and size checked; the no-bundle reason from the authenticated view
(`noBundleReason`), `attach_outcome_unknown` when it cannot be read; [attribution] the three pieces of evidence,
each from saved files, revalidated; the attachment predicate exactly as design 8.3; never attributed when not
verified; **[design revision 6]** the thresholds are read from `WORKER_EXECUTOR_THRESHOLDS` (32,000 at `K_reg`,
29,000 at `K_ho`), never typed; **the network pre-check** in `reserve`: the `GET /v1/witness` and the
`reserve_execution` exchange are each timed on a new connection, and either above `maxPrecheckRoundTripMs` →
`network_out_of_scope` before any quote; **the order sent to W is the canonical bytes**
(`canonicalFinalOrder(order_final.json, "lab").bytes`, base64) and the grant's `finalOrderSha256` is the call
record's digest — the transport refuses (`final_order_digest_mismatch`, as `transport-requester-executor.ts:364`
does) if the two disagree; no other hashing of the order.
Assume: WP1's exports; your own doubles (`worker-executor-doubles.ts`, header comment freezing them for WE1).
Tests: WET-11's predicate table; WET-8's requester side; WET-12's in-process latch cases.
Focused: `npx vitest run tests/requester-remote/worker-executor-transport.test.ts tests/requester-remote/worker-executor-attribution.test.ts`.

### 5.4 WV3

### WS1 — Witness: registration, grantee admission, front, view (WV3; after B2, WS0)

Context: the witness side, built on the committed front. B1's code and the Wave 2 carry-overs are the base.
Read: requirements WG-4…WG-6, WF-1…WF-5, WM-2, WO-1, WT-1…WT-3, WT-10; design 3.3, 3.4, 5.1–5.4 (with "Built on
the committed B1 code"); `witness/src/gateway.ts` (`attachSession`, `#claimSession`, `#endSession`,
`#attachCaller`), `verifier-front.ts`, `session-store.ts`, `tests/witness/front-harness.ts`.
Files: section 3 (WS1). Provide: section 4A (WS1).
Checklist: [G4] authentication from the local registration store only, before any facts read or record read;
the recovery runs in every case; every registration-dependent failure is `GRANT_NOT_REGISTERED_BODY`; after G4
codes only; [5.1] the step order; credentials in memory only, scoped to the purchase, dropped on every terminal
path; a retrieval stores nothing; [G11] the same session record with the three fields; the parser extension
(all three or none), preserved through recovery; `sessionViewOf` unchanged; [G12] B1's order: durable `attached`
then the `101`; [view] the five rows of 3.3 for every winner; [carry-overs] an early byte cancels, a close
during the dial cancels, 256 KiB retained per direction, stores fail closed; [WO-1] no executor or prover
spawned on the grantee path; the payer path's tests unchanged.
Assume: B2 integrated; WS0's exports; stage always "on" behind a config seam (WS2 adds the stages).
Tests: WET-2, WET-3, WET-4, WET-5 (enforcement). Focused: `npx vitest run tests/witness`.

### WS2 — Witness: stage, restriction, pause, published limits (WV3; after WS1)

Read: design 5.4, 5.5, 11.3, 12; B2's stage and pause code (integrated). Files: section 3 (WS2).
Provide: `WITNESS_WORKER_EXECUTOR` (`0|restricted|1`), the allow-list by payer, the pause file's two steps for
registrations and grantee attaches, drain-complete counting grantee work, `describe()` with `verifierGrants` and
`disclosures.workerExecutor`, and **the requester-executor mode's witness description made conditional on
`BODY_PRIVACY_STATE`** (WD-7).
Checklist: restriction after authentication, on trusted facts, for new work only; retrieval and admitted streams
never refused; published numbers are the enforced constants. Tests: WET-6 (witness), WET-5 (published =
enforced), WET-14 (witness strings in the three states). Focused: `npx vitest run tests/witness`.

### WK3 — Worker: the real runner, crash recovery, the file-size option (WV3; after C1, WK2)

Context: the processes. Reuses C1's supervisor and forwarder unchanged, except for one additive option.
Read: requirements WW-2, WW-5, WW-7, WW-9, WS-3; design 6 ("Where W connects"), 7.1 (mechanisms 2 and 3), 7.3,
7.4, 7.5; C1's `gated-exec.ts`, `gated-supervise.mjs`, `forwarder.ts` and their tests; RE design 5.2, 5.3.
Files: section 3 (WK3). Provide: `runner.ts` (`createRunner`, the `CallRunner` of section 4A with its
responsibility table: the runner alone touches the run root and the processes and confirms containment; it never
touches the store), `attach-client.ts`, the `--fsize-kib` / `fileSizeLimitKiB` option, the `executor-resolve
<key>` operator command in `main.ts` (it calls `WorkerExecutor.resolve`, the only route to the runner's
`resolveByOperator`; for an `unowned` quarantine the operator's confirmation is the containment evidence, and
the command prints the entry's name and says so before deleting). **`recover` and `resolveByOperator` are two
separate code paths**: automatic recovery never removes an unexpected entry or an `unowned` quarantine's entry,
at any restart. **Part 1 of WK2's `runnerContract` suite passes against the real runner** (part 2 uses the
invalid fake only), in addition to the tests below.
Checklist: [7.3] each durable write before the action it guards (`cleanup: "pending"` before the run directory;
identity before the gate; `attach_sent` before the request; `attached` and the gate state before the gate); one
attach attempt; one proof attempt; the service copies the bundle out of the run root; cleanup → `done` → slot
release, in that order; [7.4] the startup order; reconciliation whatever the filesystem check answered and
whatever `WORKER_EXECUTOR` is; owned residue cleaned once its groups are confirmed gone; unexpected entries
quarantined; **no proof after a restart**; the time bound never reset; [WW-2] one outbound connection, the
allow-listed origin, no redirect, nothing sent before the `101`; [supervisor] without the new option the
wrapper's command line and C1's tests are unchanged; **[design revision 6]** the forwarder is started before the
supervisor (its port is in the binary's arguments); `T_gate` (23,000) is read from the constants; the order
file written for the binary is the canonical bytes W checked; **the response is read from
`executor/private/secret.json` (`payload_hex`, hex-decoded) before cleanup, and that file is the plaintext
cleanup must remove** — with `executor/private/oracle.json`, `executor/session.json` and the order file; the
"no plaintext left" tests assert those names absent and search the marker both plain and hex-encoded, after
every kill point.
Assume: C1 integrated, with section 4A (C1) of the RE tasks; WK2's `WorkerExecutor` and fakes.
Tests: WET-9 (every kill point; on the capped filesystem; with the switch off), WET-10 (real binary part, where
the lab is available), WET-8's storage cases on a real capped filesystem, the supervisor-option test.
Focused: `npx vitest run tests/worker-service tests/runtime`.

### WR2 — Requester: planning, verification, verdict, audit (WV3; after C2, WR1; order rule with CZ1, CZ3)

Context: the fourth transport kind enters the shared requester files — additively.
Read: requirements WR-1…WR-4, WR-7, WD-1…WD-3, WD-7, WT-7; design 8.2–8.4, 9, 11.1, 11.2; `plan-call.ts`,
`verify.ts`, `verdict.ts`, `audit.ts` as C2 left them; RE tasks section 4A.
Files: section 3 (WR2). Provide: section 4A (WR2), exactly; `readExecution` accepting the new members; the
`worker` argument and the `expiresAtMs` check before signing; disclosure lines by kind; `verify.ts` computing
`attribution` after a verified call; the verdict member; the audit's revalidation; **the requester-executor
mode's pre-signing lines and non-claims made conditional on `BODY_PRIVACY_STATE`** (WD-7; in the inconclusive
state they read "has not been demonstrated"); **the credential-floor check (design 2 and 9, revision 6)**: for
this kind only, after the quote check and before signing, the quote's `private.policy.minCredentialLifetimeMs`
must be a number `≥ WORKER_EXECUTOR_THRESHOLDS.minIssuedCredentialLifetimeMs`, else the call is refused
`credential_floor_too_low` with nothing signed and nothing reserved in the ledger; a test with a quote at
34,999, at 35,000, without the field, and the same quotes in the other kinds (no check there);
**this kind's timeouts and the early lifetime check (design 2, "This kind's purchase and finalize timeouts")**:
(a) `RouterPort.privatePurchase`'s input gains the optional `executeTimeoutMs?: number` in
`agents/requester/src/router.ts`; each of that file's two port factories, when the member is present, sends the
purchase through a second client instance built with the same access and that `executeTimeoutMs` (the client
option exists: `packages/router-client/src/client.ts:110` — **`packages/router-client` is not edited**); absent
member → today's client and today's 180,000; (b) `plan-call.ts` passes `executeTimeoutMs:
WORKER_EXECUTOR_THRESHOLDS.purchaseTimeoutMs` at `:270` for this kind only; (c) `finalizeOrder` gains an
optional fourth parameter `timeoutMs = 60_000`, and both call sites pass `finalizeTimeoutMs` for this kind only;
(d) between the purchase answer and finalize, for this kind only, `min(credentialExpiresAt, sessionBy) - now <
tRegisterMs` → stop: paid, not verified, `credential_lifetime_too_short`, nothing finalized. A timed-out
purchase stays `unknown` under the existing rules (possibly paid, never repeated). Tests: design 13's WET-12
timeout cases, including that the other kinds still use the shared timeouts.
Checklist: no behaviour change for the three existing kinds (golden outputs); mandate, policy, quote check and
ledger order untouched; the transport is entered only after them; a not-verified call is never attributed;
`attribution` absent in the other modes.
Tests: WET-11 (verdict and audit, each saved file removed or altered in turn), WET-12 (money with the mode on;
resume), WET-14 (requester strings, both modes, three states).
Focused: `npx vitest run tests/requester-remote tests/ledger-verdict.test.ts tests/policy.test.ts`.

### WR3 — Requester: the hire flow (WV3; after WR2; order rule with CZ2)

Context: where the mode meets a real hire. **This task is the single owner of the per-hire transport hand-off**
(section 4A, WR3): the factory, the production MCP adapter, and the new and resumed hire paths that use them.
Read: requirements WW-1, WW-4, WR-5, WR-7, WC-2, WC-3, WN-4, WD-3; design 3.5 (acceptance, answer, supply v2),
3.6, 8.4, 9, 12, 14.2 (last sentence); `agents/requester/src/hire.ts` (`HireApi` at `:76-80`, `HireDeps` at
`:83-86`, the accept and seq loop, `:652-662`, `mcpWorkerClient` at `:904-915`), `hire-ens.ts` (`:143-176`,
`:212-254`), `task-verdict.ts`, the two report files; `packages/identity/src/safe-fetch.ts:240-276`.
Files: section 3 (WR3).
Provide: section 4A (WR3), exactly — `hire-transport.ts`, `HireDeps.transportForHire` and `workerExecutor`; the
transport built once per hire after the hire record is written **or loaded**, used by `planCall`, `resumeCall`
and `verify`; **the v2 task body built from the hire's own `HireApi.target` values and sent in
`AcceptTaskInputV2`** (in the other modes the v1 body, stripped of targets, exactly as today); the v2 acceptance
required and checked before any quote (first line, mode, witness origin, binary pin, **`task sha256` and
`targets sha256` equal to R's own**); anything else classified locally as `mode_unavailable`; `workerSeq`;
`supply_result` v2; the v2 answer check; per-call attribution in the task verdict and both reports with the
exact wordings of design 8.4; a `hire` action in a root home of this mode answered `hire_not_allowed` before any
resolution.
Checklist: **[response limit]** the two bundle-returning tools — and only they — go through the `large` client
(`maxBytes` 512 KiB) and are parsed with that limit; every other tool keeps 256 KiB; no change in
`packages/identity`; **both clients connect through the hire's recorded endpoint and its recorded pin** (the
same `recordedPin` of the hire record, never a fresh resolution) and **both are closed** when the hire ends, on
every path; a response over the limit is a failed read, not a truncated one; **[resume]** a hire
resumed in a new process builds the same transport from the recorded snapshot before any call is resumed; a
home in this mode without `transportForHire` refuses (`mode_unavailable`) rather than use `transport`;
**[targets]** the target planned for a call is the one accepted for that API id (one source, `HireApi.target`);
the model-facing texts and reports do not change for the other modes.
Tests: WET-13 (hire part: a worker without the capability, a v1 acceptance, a tool error, another witness, an
unpinned binary, **a wrong `task sha256` or `targets sha256`** → refused before any quote), WET-19, WET-11's
report texts; the adapter (`worker-executor-adapter.test.ts`): a 350 KiB answer accepted from `execution_state`
and from `execute_call`, the same size refused from any other tool, 512 KiB + 1 refused; a resumed hire.
Focused: `npx vitest run tests/requester-remote tests/report.test.ts`.

### WT1 — Toolkit (WV3; after C3, WP1, **WR3**, **WK2**; order rule with CZ1, CZ3)

Read: requirements WC-1…WC-3, WDD-4; design 12; C3's code; section 4A (WR3, WT1); `packages/toolkit/src/mcp.ts`
(`:60-77`), `agents/requester-mcp/src/core.ts` (`:91`, `:916`). Files: section 3 (WT1).
Provide: `--mode worker-executor`; before the public stage only with `--acceptance` and a listed payer; at the
public stage the proposal with the printed lines of design 11.1 and `--acknowledge-worker-executor`; an existing
configuration never rewritten; `mode_unavailable` with the available modes; no code path from this mode's home
to an attach by R or to `POST /v1/executions`; `DELIVERY_SHA256_PINS`; **the wiring of section 4A**: for a home
in this mode the toolkit passes `transportForHire` and `workerExecutor` through `core.ts` and constructs no
`WitnessTransport`; for the other modes nothing changes.
Checklist: the factory's dependencies (witness access, `signText`, payer address) are the ones the toolkit
already builds — no second key read, no new secret; a home in this mode never reaches the hire with only the
old `transport`.
Tests: WET-13 (toolkit), WET-18, and **the toolkit-to-real-hire integration test**
(`worker-executor-toolkit-hire.test.ts`): the toolkit's own `hire_worker` tool, in a home set up in this mode,
driving the real `core.ts`, `hire-ens.ts` and `hire.ts` against a real worker service (WK2's fake runner) and
doubles for witness and Router, until the worker has received `reserve_execution` and `execute_call` through
the production adapter and the call ends verified and attributed; the same after a process restart mid-hire;
and a home in another mode still using its old transport.
Focused: `npx vitest run tests/requester-remote/worker-executor-toolkit.test.ts tests/requester-remote/worker-executor-toolkit-hire.test.ts tests/requester-remote/requester-executor-toolkit.test.ts`.

### 5.5 WV4

### WD1 — Texts (WV4; after D1, WR2, WS2, WK2)

Read: requirements WD; design 11; D1's result; section 4A (WD1 ↔ WB). Files: section 3 (WD1). Provide: the mode
in README, docs and the toolkit README; **every body-privacy sentence of either mode inside a generated region**
(markers and ids of section 4A), filled by `scripts/sync-body-privacy-texts.mjs` for the current state —
"inconclusive" — and nothing about body privacy outside a region; the generator with `--check`; the run-label
rule; the forbidden phrases; **not** the stage lines. **The wording of the demonstrated and contrary states is
not written into any static file by this task**: it exists in the protocol module only.
Checklist: the generator is deterministic and idempotent; it changes nothing outside the markers; `--check` is
part of WET-14; **historical run labels**: an evidence file's label is the one true for the state recorded in
that file at the time of its run (each new evidence file states "body-privacy state at the time of the run");
evidence files are outside the generator and are never rewritten when the state changes.
Tests: WET-14 across every surface — the generator's `--check`; each region equal to its protocol function for
each of the three states (the test runs the generator in a scratch copy per state; the repository's files stay
in the current state); no body-privacy sentence and no forbidden phrase outside a region; a scan of
`evidence/*.md` run citations for WD-5's label consistent with the state each file records.
Focused: `npx vitest run tests/worker-executor-texts.test.ts tests/hire-page`.

### WE1 — Integration on doubles (WV4)

Read: design 10, 13 (with the inherited-tests table); `tests/integration/requester-executor-*` (E1's harness, if
integrated) and `tests/witness/front-harness.ts`. Files: section 3 (WE1).
Provide: a harness composing the real requester code, the real worker service (with WK2's fake runner and with
a fake `delivery`), the real witness gateway and doubles for Router and provider; real-process kills.
Tests: WET-12 (real kills at each boundary of R), WET-13 with **a worker service built from commit `deac26f`**,
WET-15, WET-20 (every row of the inherited table), the end-to-end parts of WET-3 and WET-5, WET-2's "a grantee
cannot read". Counters outside the code under test. Focused: `npx vitest run tests/integration/worker-executor-*`.

### WE2 — Local real binary (WV4)

Read: design 13 (WET-16), 15; E2's files if integrated; the Router checkout's fixture (as WX1 used it).
Files: section 3 (WE2). Provide: the composition real front + real worker service + real runner + real binary +
local Router; the shaping relay on the three hops; the padded fixture response for a 256 KiB bundle, returned
through `execution_state` and through a replayed `execute_call`, **through WR3's production adapter**
(`workerExecutionPortOf` over the two pinned clients — not a test-only client), the real MCP framing, and a
local Caddy with WS3's route; timestamps at the six check points (for WX2b).
Checklist: skipped where the lab is absent, and reported as skipped; W's raw bytes equal R's `response.bin`.
Tests: WET-16.

### WX2b — Timing on the real path (WV4; after WE2)

Procedure: design 15 (WX-2b), with WE2's harness. Files: section 3 (WX2b). Provide: the evidence file; the
constants in `execution-grant.ts` set to the larger of WX2a's and WX2b's thresholds, with the condition string;
a condition that passed in WX2a and fails here withdrawn. **Starting point: WX2a's condition C set (32,000 /
29,000 / 27,000 / 23,000).** A value may only go up; if `tRegisterMs` goes up, `minIssuedCredentialLifetimeMs`
follows (`tRegisterMs` + 3,000), and **if that exceeds the Router's 40,000 floor the mode is not admissible
under condition C** — the result is then a narrowed scope (the condition string changed to the one that still
fits) or a FAIL, never a set that cannot be met. What WX2a could not show and this must: the real 7.5 / 7.6 /
7.7 texts, the integrated supervisor, the real front's capacity accounting, the reservation round trip timed,
the order digest by the design's definition. Tests: the constants' vector; the full suite.

### 5.6 WV5 — WG

The same reviewer on the whole worker-executor diff against the three documents and design 18.3, after WE1, WE2
and WX2b; it also re-checks that no RE test changed and that section 3's order was kept.

### 5.7 WV6 — rollout (each step needs the owner's action named in section 7)

- **WF1 — witness host.** Deploy the build; add WS3's routes; `WITNESS_WORKER_EXECUTOR=restricted` with the
  acceptance payer listed; show on the host: the description, a registration refused for an unlisted payer, a
  grant presented by another key and an expired grant → nothing connected. Evidence file. After F1 of the RE
  tasks (the front is on the host).
- **WF2 — worker host, and WX3.** A worker service **on another host than the requester**, with the run root on
  a size-capped filesystem (the startup report showing the storage checks passed, the override absent); WX-3's
  measurements on that host (design 15); only then `WORKER_EXECUTOR=1`. Evidence file per host.
- **WF3 — the paid run WA-8.** Restricted acceptance, USDC, a requester on a user machine, the worker of WF2;
  at least one call verified and attributed; the audit clean; the two named refusals shown for real; the
  intervals of WX-2b recorded as a third data point; labelled by who operated the worker (WD-5); nothing about
  body privacy unless WB says demonstrated.
- **WB — body-privacy state: the constant and every static text, in one step.** Precondition: WX4's evidence is
  recorded and reviewed. The task **acquires together, before its worktree is cut**, `execution-grant.ts` and
  every file with a generated region (`README.md`, `docs/**`, `packages/toolkit/README.md`); it is never run
  while S, WD1, D1 or WF4 holds one of them, and S is not run while WB holds them. It then (1) sets
  `BODY_PRIVACY_STATE` to WX4's recorded outcome; (2) runs `node scripts/sync-body-privacy-texts.mjs`, which
  rewrites the regions — nothing in those files is typed by hand; (3) runs the generator's `--check`, WET-14 in
  the new state and the full suite. The code-side surfaces (pre-signing lines, non-claims, the witness's and the
  worker's descriptions) follow the constant by construction. **Evidence files are not touched**: a run cited
  before the change keeps the label that was true for the state recorded in it; only runs made after WB may
  carry the new state's sentence, and only under WD-5's operator rule. In the inconclusive state WB is a no-op
  that records "state confirmed inconclusive"; in the contrary state nothing becomes public and the owner is
  asked for a correction or a scope revision (WOA-6). Review probes: a region differing from its protocol
  function; a body-privacy sentence outside a region; an evidence file changed; the constant set without the
  recorded evidence.
- **WF4 — public stage.** Only with WF3 recorded **and** WB = demonstrated: `WITNESS_WORKER_EXECUTOR=1`; the
  toolkit release that proposes the mode; S's stage line.
- **WF5 — independent operator.** A run of WF3's kind with a worker operated by someone other than SubEtha;
  evidence naming the operator. Until then every cited run carries WD-5's label.

### 5.8 Later waves: S2 and S3 (shorter briefs)

- **WZ1 (S2, local).** After **the gate WL** (S1 local acceptance: section 2), CZ2 and E3 — and independent of
  WF3. No change to the grant, the witness, the worker
  or the hand-over (design 14.1). Adds the combination test: three modes × two assets, each ending verified; the
  recipient check, when configured, between signing and purchase and before the registration. If a combination
  fails, the fix belongs to the task that owns the file; WZ1 reports it.
- **WZ2 (S2, paid).** One paid zUSDC call in this mode in restricted acceptance. **Requires WF3 first**, and ZF.
- **WN1 (S3).** `child-runner.ts`: the child home's transport bound to the sub-worker's MCP connection and pinned
  address; `child_mode_unavailable` before anything is paid; WN-4's refusal removed for this mode; W1 never
  receives the child's order, grant or bundle.
- **WN2 (S3).** The nested end to end on doubles (WA-11), asserting W1's received payloads.

## 6. Review gate (every ★)

As RE tasks section 6: the coordinator gives the independent reviewer (Codex CLI, `gpt-6-astra`, read-only) the
task's actual diff and the documents; **conformance** to the cited ids and sections, nothing beyond the task's
files; then the task's failure modes:

| Task | The reviewer probes |
|---|---|
| WX1, WX2a, WX2b, WX4 | A result stated without its observed numbers; a stand-in or skipped operation reported as real; a pass claimed outside the measured condition; isolation or privacy claimed beyond what was shown; a result without its harness file's sha256, or two experiments' edits in one harness file |
| WP1 | A vector the prose forbids but a parser accepts (and the reverse); a signature valid across two text domains or two origins; a grantee error that can carry a view; any change to the session contract; a body-privacy sentence not routed through the state; a v1 body read as v2 or the reverse; a target comparison that normalises; an acceptance v2 whose signature does not cover the targets |
| WK1 | A record or bundle returned after its expiry because the collector had not run; anything of an unresolved execution deleted; usage above the budget during a publication; contents making the filesystem check fail; an unreadable record read as absent |
| WK2 | A replay refused, or a first admission accepted, by the wrong rule order; a refusal that leaves a record or a statement; a target accepted on the strength of the hand-over's own `target`, or any target other than the one persisted at acceptance for the brain's API id; a target given to the model; the order or a signature in the task store or a log; v1 acceptance bytes changed; a store write or a slot release made anywhere but in the executor; a quarantine or an unexpected entry dropped by recovery |
| WS0 | A signature or credential in a record; a counter charged before authentication; an open registration never released |
| WS1 | Any purchase-dependent answer, facts read or record read before the grantee's signature is verified; two bodies for the uniform `404`; a second accept per purchase; credentials outliving a terminal path; the payer path's behaviour changed; a `101` before the durable `attached` |
| WS2 | Restriction applied to retrieval or before authentication; a published limit that differs from the enforced one; pause refusing an admitted stream |
| WK3 | An action before its durable write; a proof after a restart; the slot released before confirmed termination; plaintext left after any kill point; a signal sent on an ambiguous identity; a second outbound connection; C1's behaviour changed without the option |
| WR1 | A hand-over after a failed deadline check; a second grant or purchase; any attach by R; attribution computed from anything but saved files; "no claim consumed" concluded from W's word |
| WR2 | Any change for the three existing kinds; a call attributed without all three pieces of evidence, or while not verified; a body-privacy sentence in either mode not following the state |
| WR3 | A quote before the acceptance check; a silent run in another mode; a sub-hire resolved or paid in this mode; a target sent to a worker in another mode; the planned target differing from the accepted one; the enlarged response limit reaching any other tool; a resumed hire running on the old transport |
| WT1 | A fallback without an explicit other mode; a configuration rewritten; the default proposed before the public stage or without the acknowledgement; a home in this mode that reaches the hire without the factory; an integration test that stops short of the real hire code |
| WD1 | A forbidden phrase; a body-privacy sentence outside a generated region; demonstrated or contrary wording present in a static file; a generator that touches anything outside its markers; a stage line touched |
| WE1, WE2 | Counters inside the code under test; kills that are exceptions, not processes; a skipped test reported as passed; the old worker not really the old build |
| WF tasks, WB | An enabled stage without its preconditions recorded; a token value anywhere; a paid run outside the stated funds; the state constant set without recorded evidence |

**Verdict**: APPROVE, or REQUEST_CHANGES with findings; nothing is integrated without APPROVE; review outputs are
kept under `specs/reviews/worker-executor-<task>-*`.

## 7. Owner actions

| Id | Action | Tasks waiting |
|---|---|---|
| WOA-1 | Approve each change to the witness host for this mode: the grant routes in Caddy, the flag (`restricted`, later `1`), the service restart | WF1, WF4 |
| WOA-2 | Provide or approve **a worker host other than the requester's machine**, with a **size-capped filesystem for the run root** (tmpfs or a dedicated mount of 32 MiB), the `delivery` binary and SRS on it, and approve switching its executor on after WX-3 | WF2 |
| WOA-3 | Fund the acceptance payer with testnet USDC for the paid run (and test zUSDC for WZ2); name the payer to be allow-listed | WF3, WZ2 |
| WOA-4 | Arrange **a worker operated by someone other than SubEtha** (their host, their key, their ENS name) for the operator part of the privacy requirement | WF5 |
| WOA-5 | Merge the pull request; npm publication of the toolkit release that proposes the mode | WF4, release |
| WOA-6 | Decide, if WB records **contrary** or stays **inconclusive**: a correction to be demonstrated, or an explicit scope revision | WF4 |

Never done by an agent without the owner's explicit go-ahead: any change on a host; Caddy or DNS changes;
mounting filesystems on a host; placing or reading a token or key (file names only); moving funds; npm
publication; merges.

## 8. Risks, never-cut list, cut order

| Risk | Effect | Handling |
|---|---|---|
| The margin under condition C is thin: `T_register` 32 s of a 40 s floor leaves R about 7.7 s after the purchase answer | A slow requester machine, or WX2b measuring more, makes the mode inadmissible at the Router's floor | R refuses before signing when the quote's floor is below 35 s; a miss after payment is paid and not verified, once, and the credential never leaves R (design 2); WX2b may narrow the scope |
| The W↔S link is slower than the scope (below about 1 Mbit/s) and nobody can see it before paying | Paid, not verified | Disclosed (design 11.1 line 6, 11.3); R's pre-check covers its own two links' round trips only; the rollout names the scope |
| A larger response or a POST moves more than the measured 0.59 / 1.58 MB | `f` grows beyond `T_gate` | Outside the measured scope; S1's acceptance uses calls like the measured one; anything else needs its own measurement |
| WX-2a passes only for a narrow condition, or WX-2b disagrees | The mode fits only some networks | Thresholds and the supported condition are constants (WP1, WX2b); rollout limited to the measured condition |
| A real call does not fit a 32 MiB run root | Calls fail `failed{storage}` | WX1 and WF2 record sizes; the constant and the published maximum are raised together — never an unbounded root outside local testing |
| WX-4 inconclusive or contrary | No public stage; no body-privacy text in either mode | Restricted acceptance may still run, labelled; WOA-6 |
| Shared files with RE tasks still to come (CZ*, D1, F2, S) | Conflicts, hidden regressions | The order rule of section 3; one writer per file at a time; golden outputs for the existing kinds |
| C1's interface differs from RE tasks section 4A when it lands | WK3 and the supervisor option need rework | WK2's seam (`CallRunner`) keeps WK2 independent; WK3 is cut only after C1 is integrated |
| B2 changes the stage or pause seams WS2 builds on | WS2 rework | WS1 and WS2 are cut after B2; WS0 needs none of it |
| An old worker answers a v2 hire in an unexpected way | A hire neither refused cleanly nor run | WE1 runs the real `deac26f` build; R classifies locally |
| The MCP framing or the reverse proxy rejects a 512 KiB answer | Bundles cannot be returned inline | WE2 tests the maximum through the real chain before any host is touched; a failure is a design change, reported |
| No independently operated worker is available | WA-9's operator part unmet | Every run labelled per WD-5; the mode may still become public with the protocol part alone |
| Estimates | The 110 hours are optimistic | No date; nothing on the never-cut list is traded for time |

**Never cut:** authentication of the grantee before any disclosure or facts read (WF-2); the single claim shared
with the other modes (WF-3, WM-5); no downgrade (WC-2, WC-3); R's independent verification and the two separate
predicates (WM-6, WR-3, WR-4); the R latches and "never re-run" (WR-2); validation before launch and the target
check (WW-4, WT-4); the enforced storage boundary, containment before collection, and cleanup after every crash
(WW-5, WW-7, WW-9, WW-10); the disclosures and the body-privacy rule (WD-1…WD-5, WD-7, WM-7); the gates — WX-1
and WX-2a before design approval, WX-2b and WX-3 before restricted acceptance, WX-4 demonstrated before the
public stage; WA-8 before any paid or available zUSDC path in this mode.

**Cut order (requirements section 8; an ordering of value, not a schedule).** Least valuable first: **S3 nested
hires** (WN1, WN2; WN-4's refusal stays) → **the public stage** (WF4; stay in restricted acceptance) → **the paid
runs**: WF3 deferred — the mode then ships switched off, described as "built and locally tested; not enabled" —
and with it WZ2 and WF5. **S2's implementation and local acceptance (WZ1) are not cut and do not depend on
WF3.** Never the reverse: no paid or available zUSDC path in this mode before WA-8. Scope is reduced before
evidence is weakened.

**Enabling rule.** "Recorded" for an experiment always means: an evidence file with a **PASS**, for a network
condition that is **still the supported one** — a FAIL, an INCONCLUSIVE, or a pass for a condition later
withdrawn (by WX2b or by a constants change) does not count. Restricted acceptance needs: **the gate WL**
(WX1, WX2a and WX2b recorded in that sense; WET-1…WET-16 and WET-18…WET-20 green with WET-16 not skipped; WG
approved); WX3 recorded for the worker's host; WOA-1, WOA-2. The public stage additionally needs WF3 recorded,
WB = demonstrated, and F2 of the RE tasks integrated. zUSDC in this mode: locally accepted by WZ1 after WL;
available only after WZ2.

## 9. What exists before WV1

- The approved requirements and design; reviews under `specs/reviews/worker-executor-*`.
- **WX1 and WX2a: recorded PASS** (2026-12-05; `evidence/worker-executor-wx1.md`,
  `evidence/worker-executor-wx2a.md`; summarised in design 15). C1 is integrated (`539272e`); B2 is integrated
  (`fa555a2`).
- Committed code this increment builds on: A1 (`verifier-session.ts`), A2 (`types.ts`), B4 (deployment files),
  B1 (`witness/src/{gateway,verifier-front,session-store,store}.ts`, commit `28b8280`), B2 (stages, pause file,
  published limits, `fa555a2`), C1 (the supervisor, the forwarder, the requester-executor transport,
  `539272e`). Not yet integrated: C2, C3. So the tasks waiting only on B2 or C1 (WS1, WK3) wait on nothing of
  the RE increment any more.

## 10. Execution record

| Task | Worktree / base commit | Integrated as | Review rounds | Verdict | Notes |
|---|---|---|---|---|---|
| WX1 | Router `8c7b0fa`; harness sha256 `03c5d655…79bee4` | (evidence file, to be integrated) | | | result: **PASS**, 2026-12-05 |
| WX2a | the same worktree, harness file and sha256 | (evidence file, to be integrated) | | | result and condition: **PASS, condition C** (RTT 300 ms, 1 Mbit/s); A and B also pass |
| WP1 | `task/requester-executor` (written in a separate worktree, copied in after approval) | (this commit) | 3 | APPROVE | See "From WP1" below. Full suite on the integrated tree: 1596 passed, 1 skipped |
| WK1 | `task/requester-executor` (written in a separate worktree, copied in after approval) | (this commit) | 3 | APPROVE | See "From WK1" below. Two SHOULD findings of round 3 applied afterwards by an Opus writer and not reviewed again |
| WS3 | `task/requester-executor` (written by an Opus writer in a separate worktree, copied in after approval) | (this commit) | 3 | APPROVE | See "From WS3" below. Documentation review only: no Caddy validation, no Linux/systemd run |
| WX4 | | | | | state: |
| WK2 | `task/requester-executor` (written by an Opus writer in a separate worktree, copied in after approval) | (this commit) | 4 | APPROVE | See "From WK2" below |
| WS0 | `task/requester-executor` (written in a separate worktree, copied in after approval) | (this commit) | 4 | APPROVE | See "From WS0" below. The last fix (data directory resolved with realpath) was made by an Opus writer and confirmed in round 4 |
| WR1 | `task/requester-executor` (written in a separate worktree, copied in after approval) | (this commit) | 3 | APPROVE | See "From WR1" below |
| WS1 | `task/requester-executor` (written in a separate worktree, copied in after approval) | (this commit) | 2 | APPROVE | See "From WS1" below |
| WS2 | `task/requester-executor` (written by an Opus writer in a separate worktree, copied in after approval) | (this commit) | 2 | APPROVE | See "From WS2" below |
| WK3 | `task/requester-executor` (written in a separate worktree, copied in after approval) | (this commit) | 2 | APPROVE | See "From WK3" below. Full suite on the integrated tree: 2336 passed, 1 skipped |
| WR2 | `task/requester-executor` (written in a separate worktree, copied in after approval) | (this commit) | 7 | APPROVE | See "From WR2" below. Order with CZ1 / CZ3: WR2 first (CZ not started). Full suite on the integrated tree: 2799 passed, 1 skipped. Ownership extended by the coordinator to `ledger.ts` (two optional members), `router.ts` (quote binding on the timed path) and eight lines of the C2 resume test |
| WR3 | `task/requester-executor` (written in a separate worktree, copied in after approval) | (this commit) | 3 | APPROVE | See "From WR3" below. Order with CZ2: WR3 first (CZ not started). Full suite on the integrated tree: 3044 passed, 1 skipped. Ownership extended to one line of the C2 resume test |
| WT1 | `task/requester-executor` (written by an Opus writer in a separate worktree, copied in after approval) | (this commit) | 2 | APPROVE | See "From WT1" below. Order with CZ1 / CZ3: WT1 first (CZ not started). Full suite on the integrated tree: 3082 passed, 1 skipped. Ownership extended to `agents/requester-mcp/src/tools.ts` (the description and the per-hire mode), `packages/toolkit/src/serve.ts` (pass-through) and the WS2 rows of `tests/witness/grant-stages.test.ts` |
| WD1 | `task/requester-executor` (written by an Opus writer in a separate worktree, copied in after approval) | (this commit) | 4 | APPROVE | See "From WD1" below. Full suite on the integrated tree: 2962 passed, 1 skipped. Ownership extended to `live/src/guide.ts` (the llms.txt text) and one declaring line in two evidence files; the `WITNESS_NON_CLAIMS` blocker stays open as a follow-up |
| WE1 | `task/requester-executor` (written by an Opus writer in a separate worktree, copied in after approval) | (this commit) | 2 | APPROVE | See "From WE1" below. Full suite on the integrated tree: 3145 passed, 3 skipped (one earlier skip and the two named above). The review's three SHOULDs were applied afterwards and not reviewed again |
| WE2 | | | | | WET-16: passed / skipped (no lab) |
| WX2b | | | | | constants shipped: |
| WG | | | | | |
| WF1 | | | | | |
| WF2 / WX3 | | | | | host: |
| WF3 | | | | | WA-8: |
| WB | | | | | state set: |
| WF4 | | | | | |
| WF5 | | | | | operator: |
| WZ1 | | | | | |
| WZ2 | | | | | |
| WN1 | | | | | |
| WN2 | | | | | |
| WL (gate) | — | — | — | | recorded on: ; supported condition: |

Every experiment row also records: the Router worktree, the harness file and its sha256.

## 11. Decisions settled in this document, and revision 2

**Decisions where the design left room** (each is reviewable and can be overruled):

| # | Decision | Where |
|---|---|---|
| 1 | **Everything new of the protocol lives in `execution-grant.ts`** — including the acceptance and answer v2 builders, the task body v2 and this mode's disclosure and non-claim strings, which the design sketched in `witness.ts` / `types.ts`. Those two files get only the additive widening, in WR2. This is what lets WP1 start now | 4A (WP1), 3 |
| 2 | **An early first wave through seams**, where design 16 said every task starts after A1, B1, B2, B4, C1, C2, C3: WK1 takes its bounds as a constructor argument and imports nothing from WP1; WK2 writes the state machine against the `CallRunner` seam with a fake, and WK3 supplies the real runner after C1; WR1's transport satisfies the transport interface structurally and is never edited again (WR2's union widening makes it assignable). Design 16 now says this document governs ordering | 2, 3, 4A |
| 3 | **Files shared with RE tasks not yet started** (CZ1–CZ3, F2, S): no fixed order between the increments; one serial chain per file, never concurrent; default "the RE task first if it has already started, otherwise the worker-executor task first"; the coordinator records the order used. D1 always before WD1; F2 always before WF4 | 3 |
| 4 | **Making the requester-executor mode's body-privacy texts conditional (WD-7)** is split by surface: pre-signing lines and non-claims WR2; the witness description WS2; README and docs WD1 | 5.4, 5.5 |
| 5 | **The body-privacy state changes in its own task, WB**, after WX4's evidence — the constant and, by a generator over marked regions, every static text; no demonstrated wording exists in a static file before it | 4A (WD1 ↔ WB), 5.7 |
| 6 | **The supervisor's file-size option** is made by WK3 after C1 is integrated, not by C1's owner | 3, 5.4 |
| 7 | **The stage lines stay with the RE task S**; no worker-executor task owns them; documentation files are held whole, one task at a time | 3 |
| 8 | **The sub-hire refusal of S1 (WN-4)** is in the requester's hire flow (WR3), since the root home is the requester's | 5.4 |
| 9 | **The per-hire transport hand-off has one owner, WR3**: an additive `HireDeps.transportForHire` factory built after the hire record exists (new and resumed), a production MCP adapter with the enlarged limit on the two bundle-returning tools only; WT1 only assembles the factory's dependencies and depends on WR3 | 4A (WR3, WT1) |
| 10 | **Recovery is a discriminated contract** (execution record, quarantine record, unexpected entry): the runner alone touches the run root and confirms containment; the executor alone writes the store and releases the slot | 4A (WK2 ↔ WK3) |
| 11 | **Experiments have one writer per harness file and per Router worktree**; WX1 and WX2a are serialized under one writer; every result records its harness sha256 | 1, 3, 5.1 |
| 12 | **S1 local acceptance is a named gate, WL**, recorded by the coordinator; S2's local work depends on it and not on the paid run | 2, 8 |

**Edits after the review of design revision 6** ([record](reviews/worker-executor-design-review6.md)):

| Place | Edit |
|---|---|
| 4A, WP1 | `purchaseTimeoutMs` 30,000 and `finalizeTimeoutMs` 10,000 in `WORKER_EXECUTOR_THRESHOLDS`; the policy bounds labelled |
| Section 3, WR2's files | **One file added to WR2: `agents/requester/src/router.ts`** (the optional `executeTimeoutMs` of `RouterPort.privatePurchase` only), under the order rule with CZ1, which owns that file later. `packages/router-client` stays unedited |
| Brief WR2 | The per-kind purchase and finalize timeouts, where each is passed, the lifetime check between the purchase answer and finalize, the tests |
| Sections 1 and 9 | The stale sentences about B2 and C1 corrected: both are integrated |

**Edits for design revision 6** (after the recorded passes of WX-1 and WX-2a; no task, file ownership, dependency
or estimate changed):

| Place | Edit |
|---|---|
| Status; section 1 ("The experiments … have passed"); section 2, WV0 row; section 9 | WX1 and WX2a recorded PASS; C1 and B2 integrated |
| 4A, WP1 | `WORKER_EXECUTOR_THRESHOLDS` with literal values (32,000 / 29,000 / 27,000 / 23,000), `minIssuedCredentialLifetimeMs` 35,000, `minReservationRemainingMs` 60,000, `maxPrecheckRoundTripMs` 2,000, the condition string; `handoverOrderOf` (the order digest through `canonicalFinalOrder`, no new canonical form) |
| Brief WP1 | The published thresholds and their ordering vector; the final-order digest vectors (cross-form equality with R's `"lab"` digest) |
| Brief WK2 | Check 8 through `handoverOrderOf`; `T_admit` from the constants |
| Brief WK3 | Forwarder before supervisor; `T_gate` from the constants; the response read from `executor/private/secret.json` (`payload_hex`); cleanup and the plaintext tests name the files and search hex-encoded |
| Brief WR1 | Thresholds from the constants; the network pre-check in `reserve`; the canonical order bytes sent to W |
| Brief WR2 | The credential-floor check before signing, this kind only |
| Brief WX2b | Starts from condition C's set; may only raise; the consequence if `tRegisterMs` + 3,000 exceeds 40,000; what WX2a did not show |
| Brief 5.1 | WX1, WX2a done; the single harness file and its sha256 as run |
| Section 8, risks | Three rows updated or added (below) |

**Revision 3 — tasks review 2** (design revision 5 approved there; four findings, all in this document).

| # | Finding | Where it is applied |
|---|---|---|
| 1 MUST | An unowned quarantine needs an explicit operator-authorized cleanup path | 4A (WK2 ↔ WK3): `CallRunner.resolveByOperator`, separate from the automatic `recover`, which answers `unconfirmed` for unexpected entries and `unowned` quarantines at every restart; the handling table split by origin and by path; both paths in the contract suite (WK2), run by WK3 against the real runner |
| 2 MUST | `quarantine → cleaned` did not release the slot | 4A: `QuarantineRecord.holdsSlot`; `slotHolder()` rebuilt from disk; `releaseSlot(key)`; the order resolve → release → readiness; the paragraph "Slot ownership through a quarantine"; the suite case expiry → quarantine → resolution → a new reservation succeeds |
| 3 SHOULD | The new `ApiTarget` clashed with the existing export | The type is `AcceptedApiTarget` everywhere here and in design 3.6 (a naming edit only, noted in design 18.4) |
| 4 SHOULD | WT1 needs WK2 | WT1's dependencies and heading |
| Also | From the review's body | WP1: `validTarget` from `./validate.js`, `parseTaskBody` on the target-stripped projection; WK2: v2 → v1 projection before the brain and execution; the suite's part 2 (executor rejection with a deliberately invalid fake); WR3: both pinned clients keep the recorded pin and are closed |

**Revision 2 — tasks review 1, finding by finding.**

| # | Finding | Where it is applied |
|---|---|---|
| 1 MUST | The accepted task cannot support the target check | **Design revision 5** (design 3.6, 3.5, 7.2 step 9, 11.1, 11.3, 18.4). Here: WP1 defines the task body v2, its parser, digests and vectors (4A, brief, table row); WR3 produces it and checks both digests; WK2 persists it and checks the order against it; review-gate probes |
| 2 MUST | The experiment harness has overlapping writers | Section 1 (rule), section 3 (per-experiment worktree and harness file; WX1 and WX2a serialized under one writer; WX4 its own), briefs 5.1 and WX4, the execution record |
| 3 MUST | The recovery seam excludes quarantine records | 4A: `QuarantineRecord` with a key and an origin; `publishQuarantine` / `readQuarantine` / `resolveQuarantine`; `RecoveryInput` / `RecoveryOutput`; the responsibility table; the executor's handling table. WK2's `runnerContract` suite, run by WK3 against the real runner |
| 4 MUST | The per-hire transport hand-off is unspecified | 4A (WR3): `hire-transport.ts`, `HireTransportFactory`, `WorkerExecutorModeDeps`, `workerExecutionPortOf`, `HireDeps.transportForHire`; the resume rule; WR3 the single owner; WT1 depends on WR3 and adds the toolkit-to-real-hire integration test |
| 5 MUST | A constant-only WB cannot update every surface | 4A (WD1 ↔ WB): generated regions and the generator; WD1 writes regions for the current state only; WB owns the constant and the regeneration, acquiring the documentation files together and serialized with S; evidence labels keep the state of their evidence |
| 6 SHOULD | Smaller interface contracts | 4A: `StoredTaskView`, `StorageFsSeam`, `RunUpdate`, `RunResult`, `createRunner` and the runner's lifecycle, who publishes the bundle and signs, `takeResponse`'s disposal; WR1's class is never formally re-declared (the promise is dropped); `AnswerDigests.suppliedSha256` |
| 7 SHOULD | The client response limit | WR3 owns per-tool selection (two pinned clients) and parser enforcement; 256 KiB elsewhere; WE2 uses the production adapter |
| 8 SHOULD | Local acceptance as a real dependency | The gate WL (section 2); WZ1 depends on WL, CZ2, E3 and not on WF3; "recorded" defined in the enabling rule |
| 9 SHOULD | Critical path; dependencies versus waves | Section 2: 41.5 h along WP1 → WR1 → WR2 → WR3 → WT1 → WE1 → WG (the reviewer's 34 h path plus WT1, now after WR3, and the larger WP1 and WR3); section 1: tasks start by dependency; all files acquired together |
| Also | F2 → WF4; design 16 versus this document; WS-6; the decisions list | Sections 2 and 3 (F2 before WF4); design 16's first paragraph; section 4 (WS-6: WN1, WN2); this section |

### From WP1 (binding for the tasks named; reviews `specs/reviews/worker-executor-wp1-review{1,2,3}.md`)

Where these differ from section 4A, these win, because they describe the committed code
(`packages/protocol/src/execution-grant.ts`; read its header decisions 1–14 before writing a consumer).

- **Readers come first.** Grant views and grant errors are read with `parseGrantJson` (16 KiB, duplicate keys
  refused) before `parseGrantView` / `parseGrantError`; worker answers with `parseWorkerToolJson` (256 KiB,
  `reserve_execution`) or `parseWorkerExecutionJson` (512 KiB, `execute_call` / `execution_state`) before the
  object parsers. The object parsers alone cannot see duplicate keys. (WR1, WR3, WS1)
- **4A additions:** `attributionLine(result)` with `AttributionEvidence = "grant" | "session_record" |
  "statement"` — the only producer of the WD-3 line (`not verified`, `verified; worker attributed`,
  `verified; worker not attributed (missing: …)`); `handoverOrderOf(input)` (the committed
  `canonicalFinalOrder(…, "exact")`; reasons `handover_invalid`, `order_not_canonical`); `acceptanceSha256V2`;
  `grantBody` / `parseGrantBody` (the registration body is the canonical JSON of the grant, byte for byte, with
  `content-type: application/json` exactly); `grantViewBody`, `granteeAttachHeaders`, `grantErrorHeaders`,
  `grantExpiryFresh`, `parseReserveExecutionInput`, `parseExecutionStateInput`, `parseSupplyResultInputV2`, the
  refusal-code sets. `WORKER_EXECUTOR_THRESHOLDS` also carries `rAttMs` and `rDialMs`.
- **Worker tools (WK2):** `reservationId` matches `^[A-Za-z0-9_-]{16,64}$`; `retryAfterMs` is required exactly with
  `no_capacity` (1…360,000) and forbidden otherwise; failure reasons have no colon; the statement reason is
  `<stage>:<reason>`; `acceptanceSha256V2` for the statement; `taskBodyV1Of` for the model's view;
  `acceptedTargetOf` + `targetMatchesOrder` for the target check; then `handoverOrderOf`, comparing its `sha256`
  with the grant's `finalOrderSha256` and writing its `bytes` as the order file. `accept_task` answers the
  unchanged `{accepted, signer, signature}`; a `sponsored:` requester is refused in this mode.
- **Witness (WS0, WS1):** `registeredAtMs` is the clock value used for the expiry check and must not exceed the
  session record's later times (a backward clock makes the view unusable: fail closed, never "no session");
  purchase-dependent failures on the grantee path answer `GRANT_NOT_REGISTERED_BODY` verbatim; an attach carrying
  any Router credential header is refused by `classifyGrantRequest`; the 101 uses the existing nonce header.
- **Requester (WR1, WR2):** R sends W `canonicalFinalOrder(file, "lab").bytes` in base64, never the file's bytes; a
  grantee claim's `grantSha256` / `attachedBy` are not checked against the registration by the parser —
  attribution compares them; R rebuilds `acceptanceTextV2` per acceptable published pin and never trusts a
  returned commitment; the thresholds are literal-typed (tests injecting other numbers widen the type on their
  side).
- **Texts (WD1):** the operator's name in a run label is quoted and escaped; no alias exists for the region id
  `requester-executor-disclosure` (WR2/WD1 resolve the mapping).
- **Not shown by WP1:** no production signature verification lives in the protocol package; the worker's own
  response path and the client's pinned limit (WK2, WR3); downstream use of any of this.

### From WK1 (binding for the tasks named; reviews `specs/reviews/worker-executor-wk1-review{1,2,3}.md`)

- **Order of calls (WK2):** `new ExecutionStore(dir, bounds, now?)` → `lock()` first (mutations before it throw
  `not_locked`); `close()` on orderly shutdown; the data directory is dedicated to the store. `lock()` throwing
  `locked` also means "another process is acquiring right now": retry with backoff and never proceed to
  reconciliation on it. `reserve` / `consume` / `slotHolder` throwing `ExecutionStoreError` (`inconsistent`,
  `unreadable`, `storage`, `publish_uncertain`) means executor off, never "absent".
- **Validation order (WK2):** `peekReservation` for the reservation step, `consume` last; the record is built with
  `cleanup: "pending"` and the exact retention times or `consume` throws `invalid`. Release: publish
  `cleanup: "done"` (or `resolveQuarantine`) first, then `releaseSlot(key)`; a live unconsumed reservation is
  dropped with `releaseSlot(executionKey(taskId, seq))`. `ReserveResult` `storage` and `record_limit` map to the
  wire's `no_capacity`.
- **After collection** the store would grant a seq again: WK2's task-liveness / `seq_not_current` checks are what
  prevent it (an integration test is owed by WK2). `collect()` is one pass (the 60 s timer is WK2's); it never
  touches the run root; `removeTemps()` is separate. `checkRunRoot` is called by WK2 at start and before each
  reservation with the store's `dir` as `execDir`.
- **Admission is more conservative than design 7.1's formula by `LOCK_MAINTENANCE_BYTES`** (one 4 KiB block; the
  lock and its two permanent acquisition entries are counted in `used`): a locked, otherwise empty data directory
  accounts for 12 KiB.
- **Lock acquisition** is serialized by a baton renamed inside the permanent directory `executor.lock.acquire/`.
  One operator case remains (WS3's runbook must carry it): that directory exists and is EMPTY (the very first
  initialization died between its two `mkdir` calls, or lost power before the directory's own fsync) — every
  start answers `locked`; repair with all starters stopped: `mkdir <data dir>/executor.lock.acquire/free`. A lock
  or baton whose owner's pid was reused by a live process also needs a person. Not sound for worker threads
  sharing one data directory.
- **Formats the store enforces:** digests 64 lowercase hex; `taskId` / `paymentId` `[A-Za-z0-9._-]{1,64}`;
  `runToken` `[A-Za-z0-9_-]{8,128}` (it is the run directory's name); at most 8 supervisor identities; unowned
  quarantine keys from `unownedQuarantineKey(entryName)` with `validEntryName`.
- **Not shown by WK1:** Linux tmpfs and APFS (`statfs`), real power loss, more than two live contenders, the
  formats against C1's real supervisor identities, WK2/WK3 integration.

### From WS0 (binding for WS1 and WS2; reviews `specs/reviews/worker-executor-ws0-review{1..4}.md`)

Where these differ from section 4A, these win (`witness/src/grant-store.ts`, `witness/src/grant-limits.ts`).

- **Store.** `new GrantStore(dataDir)` requires the data directory to exist (resolved once with `realpath`; a
  symlink to a real directory is accepted; it throws `GrantDataDirMissing` otherwise and never creates it) — in
  `main.ts` construct it after `ExecutionStore`, which creates the directory; it creates only `grants/` and syncs
  both directories on every construction (`"grant store not durable"` on failure). Durability of the data
  directory's own entry is a deployment matter. `read(paymentId)` for retrieval, comparing the freshly computed
  `grantSha256` with the record's (same → retrieval, other → `grant_exists` with the view); `register()` for
  creation (throws `GrantExists`); `write()` is create-only. Any other throw from `read` / `list` is a store fault
  → `503 mode_off`, never "not registered". `PublishUncertain` is FATAL: admission off and the process stops into
  recovery; its limits charge stays.
- **Limits** (`GrantLimits`, values `GRANT_LIMITS_V1` = design 5.4): `chargeRegistration(payer, grantee,
  { paymentId, expiresAtMs })`, `closeRegistration(payer, grantee, paymentId)` (idempotent; call it when the purchase
  is claimed by ANY path — grantee attach, payer attach, `POST /v1/executions`), `cancelRegistration` only after a
  successful charge whose publication failed before the rename; charge → register → cancel-on-failure is one
  synchronous step under the purchase mutex; `chargeAttach` after the grantee signature is verified;
  `takeGranteeSession` / `releaseGranteeSession` only through B1's idempotent `releaseCapacity` closure. Charges
  happen only after authentication. Time never goes back for the counters: while the clock reads behind its
  high-water mark charges are refused and `restoreRegistration` throws; a restart clears the mark.
- **Startup:** `removeTemps()`, `list()` (unreadable records as B1 treats unreadable session records), then
  `restoreRegistration` for each record that is unclaimed and not lapsed.
- **WS2** publishes `limits.published()` for the per-payer and per-grantee-key members of `verifierGrants`.
- **Not shown by WS0:** real power loss; Linux; enforcement in the gateway (WS1); the in-memory owner credentials.

### From WR1 (binding for WR2, WR3, WK2, WE1; reviews `specs/reviews/worker-executor-wr1-review{1,2,3}.md`)

Where these differ from section 4A, these win (`agents/requester/src/transport-worker-executor.ts`,
`worker-execution-port.ts`, `attribution.ts`; read their headers).

- **Record shape (WR2 widens `readExecution` to it):** `transport: "worker-executor"`; `reservation
  { reservationId, expiresAtMs, seq }` (kept in a durable note `<home>/worker-reservations/<id>.json`, bound to
  the worker address and witness origin, until `start` copies it); `grantRegistration` and `handover` with
  optional `sentAtMs` / `handoverSha256` and `lastState` (`not_sent:<reason>`, `sent`, `registered` / `lapsed` /
  `claimed`, `unknown`, `refused:<code>`, a worker state, `failed:<reason>`); `workerState { state, atMs,
  failure?: { stage }, bundle? }` where `bundle` is R's own hash and length; `statement { signer, signature,
  acceptanceSha256, bundleSha256 }` holding R's OWN values, stored only after the statement was verified against
  them, else `statementRejected` (one of `STATEMENT_REJECTIONS`, plus `statement_unchecked`); `lastView` (a parsed
  grant view). Until WR2 lands, `plan-call`'s `updateExecution` throws for this kind.
- **Nothing the worker controls as free text is stored or returned:** W's failure reason is reduced to its stage
  (`worker_failed:<stage>`). Residual channel, stated in the code: the bundle bytes and the bytes of a signature
  that verifies under W's key are W-chosen and kept.
- **`acceptanceSha256` (WR3 MUST supply it):** the transport's constructor takes `acceptanceSha256?: string |
  (() => string | undefined)` — the sha256 (`acceptanceSha256V2`) of the hire's v2 acceptance text R rebuilt and
  verified. Without it the bundle is collected but the statement is discarded (`statement_unchecked`), a later
  collection of the saved bundle does not retry, and no call of that hire can be attributed. WR3's factory makes it
  effectively required and tests attribution through the real factory.
- **Outcomes:** `reserve` reasons `worker_seq_missing`, `mode_unavailable`, `network_out_of_scope`,
  `witness_unreachable`, `worker_unreachable`, `reservation_expired`, `reservation_not_recorded`,
  `reservation_conflict`, and W's codes; `start` → `refused` with `session_deadline_passed` /
  `credential_lifetime_too_short` / `reservation_expired` / `final_order_digest_mismatch` (recorded durably: a
  wrong `ctx.finalOrder` ends that call) / `grant_refused:<code>` (every known registration error code is
  terminal) / `handover_deadline` / `claimed_before_handover` / `handover_not_admitted` /
  `handover_not_reproducible`; `collect` → `no_bundle` with a view-derived reason (`no_session`,
  `session_interrupted`, `no_bundle`, `claimed_by_other_path`, `attach_outcome_unknown`) or `execution_failed`
  with R's stop reason; once the hand-over latch is set an unreadable view is always `attach_outcome_unknown`.
- **Hand-over replay (stricter than the design):** after a lost answer R asks `execution_state` first and re-sends
  the identical `execute_call` only when W answers `execution_not_found` and the margins and reservation still
  hold. **WK2 must therefore answer `execution_not_found` when no execution exists, do the replay lookup before
  every other check, and echo `handoverSha256` in its state answers.**
- **Attribution:** `computeAttribution(…)` (saved files only; never true without `verified`) and
  `attributionMissing(…)` → `attributionLine`. NOT checked there, owed by WR2's audit: the payer's signature over
  the grant, and that `acceptanceSha256` belongs to an acceptance W signed.
- **Ports:** `GrantWitnessAccess.register` / `view` return RAW bodies; `workerExecutionPortFrom(call, task)` needs
  the RAW tool text, the 512 KiB client for the two bundle-returning tools and a new connection for
  `reserve_execution` (WR3). The witness-description check is structural (no strict parser yet).
- **Not shown by WR1:** a real worker, witness, MCP or TLS; real kills and cross-process races; filesystems without
  hard links (`reservation_not_recorded` before purchase); `planCall` / `verifyCall` with this transport.

### From WS3 (reviews `specs/reviews/worker-executor-ws3-review{1,2,3}.md`)

- **Labels to remove as tasks land:** the runbook section "Worker-executor rollout" and the env/unit comments
  mark what is "specified, not yet implemented" by task (WS1: the three gateway routes and their answers; WS2:
  `WITNESS_WORKER_EXECUTOR`, restriction, the pause file covering this mode, drain counts; WK2: every
  `WORKER_*` executor name, the worker pause file, the drain line, the health value, calling the storage check;
  WK3: crash reconciliation, `executor-resolve`). Each of those tasks' reviews checks the runbook against what it
  built; the coordinator removes the labels afterwards (a documentation pass, as was done after B2).
- **Design amendments recorded here:** the operator command is `executor-resolve <key>` (design 7.1's
  `<task> <seq>` form is superseded; WK3 specifies the user/environment, locking and whether the service must be
  stopped). The enabling order is: pause file in place → executor on → read the startup report → remove the file.
- **Owner decisions the runbook depends on:** the demo host is the witness host and stays excluded from the worker
  steps — co-locating an executor with the witness contradicts requirement WO-1 and needs a requirements revision,
  not a deployment approval; a worker host other than the witness host is needed for the paid run. The worker
  unit's limits (`MemoryMax=768M`, `TasksMax=64`) cannot fit the prover (about 1.07 GiB in WX-1): the executor is
  not switched on until WX-3's measured limits are applied.
- **Not verified:** the grant routes and the new log-filter line through Caddy (WE2, then WF1); 512 KiB tool
  answers through Caddy; the tmpfs line, the generated mount unit and the run-root check on a real Linux host
  (WK3, WX-3); the WX-3 measurement command is not specified yet.

### From WK2 (binding for WK3, WR3, WT1, WE1; reviews `specs/reviews/worker-executor-wk2-review{1..4}.md`)

Where these differ from section 4A or the design, these win (`agents/worker-service/src/executor.ts`, `service.ts`,
`mcp.ts`; `tests/worker-service/executor-fakes.ts`).

- **Design 7.2 amended — authentication first.** Before authentication only a bounded envelope is read (task id,
  64-hex secret, seq). Unknown task, wrong secret, a task not in this mode and a malformed envelope all get the one
  answer `{"error":"unauthorized"}` (it does not parse as a refusal: R reads it as "no answer"). Only an
  authenticated caller gets detailed refusals (`{ok:false, reason[, retryAfterMs]}` with `isError: true`;
  `{"error":"input_invalid"}` for extra members on reserve/state). Three outcomes are kept apart: task absent (the
  retained record's secret may authenticate — replay after the task ended), task present and authenticated, task
  present with a wrong secret (always unauthorized). The service claims no task-existence privacy against a caller
  who can create tasks (`accept_task` answers `task_conflict` on an id collision).
- **Faults latch.** Any observed store fault switches the executor off until a restart (`enabled()` false, no v2
  acceptance → `mode_unavailable`, `executor_off` on reserve/execute). A non-terminal record that is not running in
  this process answers `executor_off` to state queries and replays until its terminal state is published.
- **Recovery.** The complete run-root listing is classified before any recovery; a present file or symlink where an
  owned directory should be, or a name claimed twice, is never offered to the runner (published `unconfirmed`,
  quarantined as unowned, executor off). Containment does not depend on the statement; readiness requires no
  outstanding reason. `taskOf` is a required dependency.
- **WK3:** make part 1 of `runnerContract(makeRunner, { label?, part2? })` pass with a `RunnerHarness` over the real
  runner, implementing `acceptedTask(taskId)` and `handOver(context)` against its own witness double (origin, pin,
  accepted target), `prepareCall`, `liveGroup` / `goneGroup` / `endGroup`, `actions()`; `isDirectory` false for a
  symlink; if `on` rejects, take no further guarded action and return `failed{storage}`; `run` receives
  `deadlineAtMs = admittedAtMs + executionMaxMs`; replace `unavailableRunner()` in `main.ts`; add the
  `executor-resolve <key>` command; only the executor writes the store.
- **Service surface:** `GET /health` (only with an executor; same Host/Origin check as `/mcp`) answers
  `{"executor":"off"|"ready"|"paused"|"drained"}`; `startupWithLockRetry` (six attempts, 7.75 s in total) for a
  `locked` store; the three tools and the extra schema members exist only with an executor; v1 is byte-identical
  without one; supply v2 goes through `supply_result` with `responseSha256`.
- **Config (WS3's env examples follow it):** `WORKER_EXECUTION_DIR` outside `<data>/tasks`; `WORKER_RUN_DIR` apart
  from both; with the switch off but the directories set, the executor is constructed with `on: false` (hard
  switch) so recovery still runs.
- **Not shown by WK2:** a real runner, real processes, a capped filesystem (WK3); timing measured in time (only the
  sequence of lookups is tested); `main.ts` started as a process.

### From WS1 (binding for WS2, WR3, WK3, WE1; reviews `specs/reviews/worker-executor-ws1-review{1,2}.md`)

Where these differ from the design or section 4A, these win (`witness/src/gateway.ts`, `grant-front.ts`).

- **The mode is OFF by default** (`GatewayConfig.workerExecutor?: boolean`, default false; `main.ts` does not
  switch it on): new registrations and grantee attaches answer `503 mode_off` until **WS2** wires
  `WITNESS_WORKER_EXECUTOR`. WS2's seams: the getter `workerExecutorOn` (false also while stopping — publish that
  effective state), step 6 of `#registerOwned`, G6/G8 of `#claimGrantee` (restricted-profile membership is already
  there; add stage membership beside it); pause is already applied and the drain already counts grantee admissions
  and sessions (a registration in flight is not counted); publish `gateway.grantLimitValues` and
  `VERIFIER_SESSION_LIMITS`.
- **A broken grant store never stops the existing service:** the gateway starts, logs `grant_mode_off {reason}`
  (`gateway.grantTrouble`), and only the grant routes refuse (register `503 mode_off`, view `500 internal`, attach
  `503 mode_off`). Runbook follow-up: the start log line to look for.
- **Registration (WR1/WR3):** `POST /v1/verifier-grants` with exactly `content-type: application/json`, a
  `content-length`, the three credential headers and `grantBody(grant)`; `201` creation, `200` identical replay
  (also under pause, after expiry, after a claim; nothing renewed); a grant must not outlive `sessionBy` or
  `credentialExpiresAt` (`409 deadline_too_close`); `409 grant_exists` carries the existing view; after a witness
  restart the replay answers `registered` but re-arms nothing (the grantee then gets
  `503 final_order_unavailable`, final for that grant); unreadable state is `500` / `503`, never `grant_not_found`;
  2 open registrations per payer and per grantee key, freed at a claim or at expiry — a refused attach frees none.
- **Grantee attach (WK3):** no Router credential header (any one → 400); nothing after the request head until the
  101; the request's expiry > now, ≤ now + 120 s and ≤ the grant's; the 101 is `grantSwitchingProtocolsHead(nonce)`;
  authenticated answers are `{"error": code}` only; before authentication every registration-dependent failure is
  the one 404 (or the identical `429` when the budget is exhausted); per grantee key 6 authenticated attaches per
  minute and 1 concurrent session; `mode_off`, `no_capacity`, `rate_limited` are not terminal on the witness side.
- **View:** `claim.path` / `attachedBy` / `grantSha256` come from the SESSION record (all three or none);
  `attachedAtMs` is durable after the Verifier connection and before the 101, absent for failures before the dial.
- **Owner credentials:** memory only, per purchase, dropped at the claim, at terminal refusals, at expiry, on fatal
  and on stop; at most `grantCredentialsMax` (1,024) purchases; shutdown fences admission before clearing them.
- **For WE1:** `startDaemon({ workerExecutor: true, … })`, `daemonControl`, `readGrantRecord`, `grantHarness()` and
  the `h.*` grant helpers in `tests/witness/front-harness.ts`.
- **Not shown by WS1:** Linux; power loss; the new routes through Caddy; timing measured in time; an injected
  `releaseGranteeSession` failure leaves the grantee-key counter occupied (the test shows shared capacity returned
  only). **Known flaky, pre-existing:** `tests/witness/verifier-front.test.ts` "fromVerifier: one large TCP write
  against a peer that does not read" failed once in six runs (kernel socket buffering); to be stabilised.

### From WS2 (binding for WT1, WD1, WE1 and the rollout; reviews `specs/reviews/worker-executor-ws2-review{1,2}.md`)

- **`WITNESS_WORKER_EXECUTOR`:** `0` (also unset or empty), `restricted`, `1`. An invalid value makes the whole
  witness refuse to start (fixed message, as for the sibling variable). **`1` refuses to start while
  `BODY_PRIVACY_STATE` is not "demonstrated"** (WO-2 / WM-7): today only `0` and `restricted` are possible. The
  allow-list (`WITNESS_REQUESTER_EXECUTOR_PAYERS`), the pause file and the restricted profiles are shared by both
  modes. A broken grant store stops nothing: the mode is off and not offered, the other mode runs.
- **Description:** `verifierGrants` (design 5.4's shape) and `disclosures.workerExecutor` at every stage;
  `"worker-executor"` in `modes` at stage `1`, in `modesRestricted` / `restricted.modes` at `restricted`; the mode is
  published by its EFFECTIVE state (not before recovery, not with an unusable grant store, not while stopping, not
  under withdraw or pause). The drain read's JSON is unchanged and its `stage` is the requester-executor stage
  (runbook follow-up: say so).
- **WD-7 applied to the sibling mode:** `disclosures.requesterExecutor` now comes from
  `requesterExecutorWitnessDisclosure(state)` in `witness/src/gateway.ts`; today (inconclusive) its third sentence
  is "Whether SubEtha's Verifier or front can obtain the response body has not been demonstrated." WD1 may move
  the function into the protocol module.
- **DEPLOYMENT ORDER (binding for WT1 and the rollout tasks):** the committed toolkit's `parseModeAdvertisement`
  reads `"worker-executor"` in `modes` or `restricted.modes` as malformed (`modes_malformed` /
  `restricted_malformed`), which makes the requester-executor capability unavailable to it. **WT1 widens the
  reader; the widened toolkit is released and clients updated BEFORE any non-zero worker stage is deployed.** The
  witness keeps truthful advertising. `tests/witness/grant-stages.test.ts` asserts today's incompatibility on
  purpose; WT1 updates those rows.
- **Not shown by WS2:** Linux; Caddy; a real process restart (restarts are a new gateway on the same directories).


### From WK3 (binding for WE1, WE2, WX-3 and the rollout; reviews `specs/reviews/worker-executor-wk3-review{1,2}.md`)

- **The real runner:** `agents/worker-service/src/runner.ts` (forwarder before supervisor, awaited durable updates
  before each guarded action, one attach and one proof, the response decoded before cleanup) and
  `attach-client.ts` (allow-listed origin, TLS verified, no redirects, no body, no Router credential header).
  The absolute deadline is checked again after every durable write, before the attach and before the gate opens.
- **Supervisor option:** `--fsize-kib` / `fileSizeLimitKiB` is the one additive option of design 7.1. Without it
  the argument vector is the one of C1. On a shell whose limit unit is coarser the effective limit can be
  smaller, never larger ("never more than n KiB").
- **Cleanup durability:** a cleanup is confirmed only after the run-root directory was synced, also when the
  paths are already absent; a failed sync leaves the obligation open and is retried by recovery and by the
  operator command.
- **Design amendments accepted in review (recorded in the design, sections 3.4 and 7.1):** the attach nonce is
  not persisted (the `attach_sent` latch and the no-retry rule give the at-most-one-attach property);
  `run_fs_full` is reported only when the runner itself observes ENOSPC or EDQUOT.
- **Operator command:** `<the service's environment> npx tsx agents/worker-service/src/main.ts executor-resolve
  <key>`, with the service stopped (it takes the task-store and execution-store locks without retrying and stops
  if either is held). It runs the start-up reconciliation first, which can remove other owned residue confirmed
  gone, and never an unnamed unowned entry. A start-up prints `worker executor: unresolved <key>…; resolve it
  with executor-resolve` for each outstanding entry. The runbook carries the exit codes.
- **Tests:** real SIGKILL points with both restart settings kill the executor stack in a test daemon, not the
  listening `main.ts` service; the capped-filesystem cases mount a small volume and need a writable host.
- **Outstanding, assigned:** WET-10 with the real binary → alongside **WE2**; TLS interoperability with the real
  witness front and the listening `main.ts` service end to end → **WE1**; Linux and the host's resource evidence
  → **WX-3**, before that host offers the capability.

### Test stabilisation, second round (review `specs/reviews/flaky-tests-review2.md`)

Four intermittent tests, test code only: `tests/witness/grant-admission.test.ts` (a random key whose EIP-55
spelling has no uppercase letter made the "wrong spelling" case valid, about 1 key in 4,000; a fixed example
address now), `tests/witness/verifier-front.test.ts` (the deadline test's clock starts at the relay start),
`tests/live-showcase.test.ts` (waits up to 30 s for a complete port line from the browser),
`tests/lab-env.test.ts` (not reproduced; diagnostics only). The review named three more tests with the same
random-address dependence (`tests/identity/sign.test.ts`, `tests/witness/grant-view.test.ts`,
`tests/witness/verifier-front-stages.test.ts`); they are fixed in a following change.

### Runbook and design amendments after WK3 (reviews `specs/reviews/worker-executor-runbook2-review{1,2,3}.md`)

`live/DEPLOY.md` now describes WS1, WS2, WK2 and WK3 as built (not run on any host), the drain read's scope, the
binding deployment order, the worker's start-up report and `executor-resolve` with its exit codes. The design
carries three amendments dated 2026-12-06 (3.4 nonce not persisted; 7.1 `run_fs_full`; 7.4 the fail-closed
exception for a run-root entry whose name cannot be recorded), listed in 18.7.

- **Open code item (found in review, not changed here):** the `executor-resolve` command's own `unconfirmed`
  message says nothing was changed, which is not always true (see the runbook's exit-1 row). Correct the message
  in a later worker task (WE1 touches the listening service).

### Follow-ups closed on 2026-12-06

- **The `executor-resolve` messages** (the open code item above; review
  `specs/reviews/worker-executor-resolve-message-review1.md`): text only, no exit code or order changed. The
  unconfirmed and unknown outcomes no longer claim that nothing was changed; they say completion could not be
  confirmed, that cleanup or record resolution may already have occurred, and that the next start's report shows
  what is outstanding. The review's one SHOULD (two exact-line assertions) was applied afterwards and not
  reviewed again.
- **Load-sensitive tests seen when four suites ran at once on one machine (not diagnosed):** two cases of
  `tests/live-service.test.ts` (pausing paid runs after repeated unknown payment status), one of
  `tests/live-judge-items.test.ts` (limits said in the refusal), `tests/requester-remote/toolkit-ens.test.ts`
  (quote pacing shared by ENS hires), and `tests/requester-remote/requester-executor-transport.test.ts` ("a
  prover still running at the deadline is stopped then"). Each passed alone. The coordinator now runs at most two
  full suites at a time.

### From WR2 (binding for WR3, WT1, WD1, WE1, CZ1, CR2 and the fix task named below; reviews `specs/reviews/worker-executor-wr2-review{1..7}.md`)

- **Deviation from 4A, accepted:** `types.ts` imports nothing from `execution-grant.ts` (that import produced a
  module-initialization cycle that crashed real processes). The caller passes the mode's lines:
  `verdictNonClaims(kind, payment)` and `modeNonClaims(kind)` in `agents/requester/src/verdict.ts`.
  `callNonClaims("worker-executor")` without lines throws by design.
- **Texts by body-privacy state (WD-7):** the requester-executor and worker-executor disclosures and non-claims
  follow the state; "demonstrated" gives the committed strings byte for byte. A saved verdict of either mode made
  under another state, or a requester-executor verdict saved before this change, fails validation; accepted
  because nothing is deployed. **Still unconditional:** `WITNESS_NON_CLAIMS` (WD1), the llms.txt text (WD1), and
  the local-worker path `verifyTask` in `task-verdict.ts` (WR3; then the override in `hire.ts` goes).
- **The mode of a call is recorded before anything else:** `call.json` gains `planned: { transport:
  "worker-executor", witnessOrigin }` and the ledger's reservation line `planned: "worker-executor"`, for this
  mode only (records and lines of the three existing kinds are unchanged). Read the mode with `callKindOf(call)`
  and `callWitnessOriginOf(call)`, never `call.execution?.transport`. A reservation line that disagrees with the
  record, or a record that disagrees with its own execution request, gives `call_record_inconsistent` in
  verification and a finding in the audit. A fixture of this mode must carry both members.
- **When an ending may be recorded (all kinds):** `recordUnverified` records only for a call with its
  reservation line AND a purchase-outcome line; otherwise `call_not_reserved` or `call_still_being_planned`, and
  nothing is written. So no NEW inbound signature or purchase request follows a recorded ending (a request
  already sent may still settle remotely after an unknown outcome). Every planner path after the reservation ends
  with a purchase-outcome line; a resume adds it for an interrupted call. No lock is involved; the planner holds
  only `plan.lock`, recorders take `verify.lock` through the one helper `tryDecisionLock` (the place CR2 swaps).
- **Verification reads the call under the lock** (also for requester-executor: C2 had the same stale read).
  `execution_not_requested` is not an ending; it records nothing and may be asked again.
- **Money:** the credential floor and the reservation-expiry check sit right after the quote check and cost no
  budget; the early lifetime check gives the terminal purchase outcome `not_finalized`; `privatePurchase` takes
  `executeTimeoutMs`, and on that timed path the port refuses a changed quote, another request id, and a quote it
  did not issue or no longer remembers (`quote_not_issued_by_client`) before anything is sent. A
  worker-executor purchase must use a quote from the same port instance.
- **Attribution:** every verdict of the mode carries `attribution`; never true while not verified; stricter than
  design 8.3 (also the payer's signature on the grant and a v2 acceptance for this witness origin, signed by the
  pinned address); recomputed from the files on every saved verdict and in the audit. The ledger's verdict line
  has `attributed`.
- **For WR3:** store `hire.json` and `hire-input.json` as the audit rebuilds them (see the writer's notes in the
  reviews); pass `workerSeq`; use `recordUnverifiedThenCleanUp` with the hire's transport; the
  interrupted-reservation repair in `hire.ts` appends the reservation line without `planned` (unreachable in S1;
  to be fixed before sub-hires in this mode).
- **OPEN, a separate fix task (protocol and transport files, after this commit):** "bundle valid, statement
  missing" must end verified and not attributed (design 10; verification must not require attribution). Today
  `parseExecutionStateOutput` refuses a ready bundle without a statement, so the call ends not verified. A test
  documents today's outcome and names this item.
- **Open, small:** the audit's v1 hire branch (`suppliedFromTexts`) still throws on a malformed row; design 2/9's
  second-client text is to be amended (the timed path now keeps the quote binding).
- **Not shown by WR2:** a real hire; real process kills; a real two-process race for the recording rule; the
  Router checkout's real client with `executeTimeoutMs`; a body-privacy state change; zUSDC in this mode.

### From the statement fix (closes the open item of "From WR2"; binding for WR3, WE1; reviews `specs/reviews/worker-executor-statement-fix-review{1,2}.md`)

- **Result:** a call whose bundle is accepted ends verified whatever its statement is; without a verified
  statement for this call and this stored bundle it is not attributed, with the reason recorded
  (`statement_missing`, `statement_malformed`, `statement_other_call`, `statement_digest`,
  `statement_acceptance`, `statement_signer`, `statement_signature`, `statement_unchecked`).
- **Readers:** `parseExecutionStateOutput` stays the worker's strict contract. The requester reads answers with
  the new `parseExecutionStateAnswer`, which, only beside an accepted bundle, yields the bundle with a
  `statementDefect` instead of refusing. Every bundle, envelope and raw-body rule is unchanged.
- **Exception, accepted in review:** whole-document rules (512 KiB, a duplicated key, the depth bound, a
  forbidden key) refuse the answer even when the defect lies inside the statement. Verification is independent
  of the statement once a bounded, unambiguous answer has yielded an accepted bundle.
- **Record rule:** `statement` and `statementRejected` are alternatives. The answer whose bundle R stores
  settles both, replacing them together; after the bundle is on disk no answer adds, replaces or removes
  either. An earlier valid statement does not survive a later answer without one.
- **To amend in the design (not yet done):** 3.5 (the requester's reading of an answer), 8.1 (the bundle does not
  wait for the statement; what the record holds), 8.3 (add `statement_malformed`), 10 row 8 (a bundle refused at
  the answer level ends `no_bundle`), and section 4A of this document (the new reader and defect type).
- **Not shown:** a real worker or MCP client; WR3's adapter with these answers.

### From WD1 (binding for WT1, WB, the rollout tasks and every later edit of the documents; reviews `specs/reviews/worker-executor-wd1-review{1..4}.md`)

- **Generated regions:** every body-privacy sentence in `README.md`, `docs/**` and `packages/toolkit/README.md`
  stands between markers and is written by `node scripts/sync-body-privacy-texts.mjs` from the release's
  `BODY_PRIVACY_STATE`; `--check` compares only. The command takes no state argument. When the state changes
  (task WB), run the command; do not edit the sentences by hand.
- **Outside a region** a sentence that names the response, a word of seeing, learning or secrecy, and a party
  on SubEtha's side fails the check unless it is one of 24 exact sentences about another party (the executor in
  witness-executor mode, the worker or provider, the requester's own decryption, coincidental wording), each
  with its reason in the script. An unused entry is reported; a changed sentence is a hit again. The script
  header lists what the guard does not cover.
- **Run records (WD-5), a closed rule:** every `evidence/worker-executor-*.md` declares itself with one line,
  either a run of the mode or an experiment or gate; a run record carries one line naming the body-privacy
  state at the time of the run and the label of that state; every paragraph, list item or table row that cites
  a run record carries that run's label; "SubEtha did not see the response" needs a demonstrated-state run, an
  operator's label and the trust statement in the same paragraph. The exact line texts are in the script and in
  the test header. WX1 and WX2a are declared gates.
- **Status in the documents:** worker-executor is "being built": what exists and what does not, no deployment, no
  toolkit; recovery after a crash is not unattended. No stage line was added for this mode (stage lines are task
  S's).
- **Release blockers:** the llms.txt text is fixed and covered by D1's body-privacy test. **Still open:**
  `WITNESS_NON_CLAIMS` in `packages/protocol/src/types.ts` (D1's test still names it). Decision: a small
  follow-up moves the state constant and the sentence function into a leaf module that both
  `execution-grant.ts` and `types.ts` import (no import of `execution-grant.ts` from `types.ts`), builds the line
  from it, proves each protocol entry point loads first in a fresh process, and removes D1's entry. No saved
  verdict is rejected by that change (the exact non-claims comparison applies only to the two newer modes);
  already verified witness verdicts keep their historical wording.
- **Open, small (D1's file):** D1's scanner leaves one underscore of strong emphasis written with two
  underscores; the generator's copy of the rule is fixed.
- **Not shown by WD1:** the documents rendered on GitHub; the demonstrated and contrary states in the repository
  (generated only in scratch copies).

### The last body-privacy release blocker closed on 2026-12-06 (review `specs/reviews/witness-non-claims-leaf-review1.md`)

- **`WITNESS_NON_CLAIMS` follows the state.** Its second entry is built from the new leaf module
  `packages/protocol/src/body-privacy.ts` (no imports), which holds the state, the three sentences and the
  witness line. In the "demonstrated" state the entry is the earlier string byte for byte; today it ends "whether
  SubEtha's Verifier or front can obtain the response body has not been demonstrated". The first entry is
  unchanged (the report recognises witness verdicts by it). D1's release-blocker list is now empty; its
  mechanism stays.
- **`bodyPrivacySentence` stays in `execution-grant.ts`** (it throws the witness format error, which the leaf
  cannot import without a cycle); `execution-grant.ts` re-exports the constant and the type. The barrel's
  exported names are unchanged.
- **Initialization order is tested permanently:** `tests/protocol-body-privacy-leaf.test.ts` starts one fresh
  process per module of `packages/protocol/src`, each loading that module first. A new module is covered
  automatically.
- **What changes for the deployed witness mode when this is released:** the non-claims shown on `/hire`, the
  non-claims of newly written verdicts, and rendered reports (which print the current list also for older saved
  verdicts). Saved verdicts are not rejected and keep their stored wording. No execution, verification, payment
  or transport behaviour changes.
- **Accepted as it is:** `verdictNonClaims("witness", …)` ignores an explicit state argument (the witness list is
  fixed at module load; a test documents it).
- The review's one SHOULD (resolve the child on close, not exit) was applied by the coordinator at integration.
  Full suite on the integrated tree: 2980 passed, 1 skipped.

### From WR3 (binding for WT1, WE1, WE2, CZ2, CR2; reviews `specs/reviews/worker-executor-wr3-review{1,2,3}.md`)

- **The mode of a hire:** a hire is in this mode exactly when `HireDeps.workerExecutor` is given; fixed at
  creation (`hire-input.json` gains `executor`; `task` is the v2 body as sent). A mismatch is refused, never run
  another way: `{ ok: false, reason: "mode_unavailable" }` with nothing marked ended (a home recorded in this
  mode without the mode's dependencies; a home of another mode, or unreadable, with them; a missing factory,
  512 KiB client or raw tool text; no valid pin; a transport of the wrong kind or origin). When the per-home
  selector `workerExecutorFor` exists, the globally given mode members are removed before its answer applies.
- **Additions to section 4A (all optional):** `HireDeps.workerLarge`, `WorkerClient.callRaw`,
  `WorkerExecutorModeDeps.sleep`, `EnsSeamDeps.workerExecutorFor(home)`; `HireEnd` gains `mode_unavailable`.
- **Acceptance before spending:** R rebuilds the v2 acceptance text per pin and requires the signature to
  recover the pinned address before any quote, signature, purchase, reservation or registration; a thrown
  `accept_task` is `mode_unavailable` and final (an old worker's schema error arrives as a throw; an unreachable
  worker ends the hire the same way). On every later run the saved acceptance is rechecked — text, origin,
  current pins AND its signature — before any new call; already reserved calls still resume.
- **Sub-hires (WN-4):** a hire with the delegated option is refused before anything is written; a `hire` action
  is recorded as refused at its seq and supplied as a refused v2 outcome; the hire continues.
- **An ending is claimed only once it is durable (all four modes):** when the recording of an ending does not
  record (a busy decision lock, a call not yet reserved or still being planned, an inconsistent or broken
  record), nothing is supplied, the seq stays where it is, the hire is not ended, and the run returns
  `call_ending_not_recorded:(reason)`; a later run resumes. An existing decision is taken over only through one
  reader, `#savedDecision`: ledger first; a verified decision, and any decision of the two executor modes with
  deadlines, is asked of `verifyCall`; the supplied digest is the validated verdict's and `response.bin` must
  hash to it; a failure returns `call_decision_not_usable:(reason)`. Before this change a missing or corrupted
  saved verdict, or a recording that did not happen, let the seq end anyway. **Consequence:** a stale decision
  lock left by a killed process now keeps the hire pending (the known lock limitation, visible in the returned
  reason) until the crash-recovery tasks land; the worker closes the task by its own deadlines meanwhile.
- **Attribution in reports:** on the call rows of the task verdict (design 9's placement wording to be
  amended); a row or a report line says attributed only when the saved member says so, its three flags are
  true and the ledger line agrees; a verdict not borne out by the ledger is shown as not verified.
- **The adapter (`hire-transport.ts`):** `execute_call` and `execution_state` go through the 512 KiB client and
  the port's readers; `reserve_execution` through the standard client; a fresh connection per reservation
  exchange; both clients closed on the error paths (shown with server-side socket counters). The 512 KiB limit
  bounds the HTTP body, so the effective tool text is a little smaller; the largest bundle answer (350,370
  bytes) fits. WE2 must show it through real MCP and the proxy.
- **Local-worker path:** a requester-executor task verdict now follows the body-privacy state (WR2's override in
  `hire.ts` is gone).
- **For WT1:** call `workerExecutorHireDeps(deps)` and pass the result per home; the requester must be the
  payer's EIP-55 address; never combine the delegated option with this mode; `child-runner.ts` does not know
  the mode yet (`ExecutionMode`, `readTaskMode`) — WT1 owns that.
- **Open, small:** `reportNonClaims` prints the local list for requester-executor verdicts and is not
  asset-aware (CZ2); for a local or witness verified decision a missing or oversized `response.bin` still falls
  through to a not-verified supply with `response_missing` (pre-existing); the `supplying` state replays its
  persisted payload without re-reading the verdict; design 14.2's refusal path wording.
- **Not shown by WR3:** real process kills; the real WK2 worker service or an old worker against this hire;
  Caddy; `already_decided` with a verified result arriving through a recording site (same reader as the tested
  path); a body-privacy state change; zUSDC; nested hires.

### Design brought in line with the code on 2026-12-06 (reviews `specs/reviews/worker-executor-design-amend2-review{1,2}.md`)

The amendments listed as "to amend" in "From WR2", "From the statement fix" and "From WR3" are made: design 2, 3.5,
8.1, 8.3, 8.4, 9, 10, 12, 14.2, 16, 17 and section 4A of this document, each marked in place and listed in the
design's 18.8. Nothing in them is new behaviour; each statement was checked against the code. Still to be shown,
as the design now says: the largest bundle answer through the reverse proxy (WE2).

### From WT1 (binding for WE1, WE2, CZ1, CR2, WN1 and the rollout; reviews `specs/reviews/worker-executor-wt1-review{1,2}.md`)

- **The widened reader** (`packages/toolkit/src/witness-client.ts`): `modes` may hold up to three distinct entries
  including `worker-executor`; `restricted.modes` may hold `requester-executor` and/or `worker-executor`.
  Duplicates, four entries, a mode both public and restricted, and `witness-executor` as restricted stay
  refused. Every description the previous (unreleased, C3) reader accepted is read to the same value (264
  selected combinations). The released 0.1.2 reader ignores the mode members. **The deployment order stands:
  release the toolkit with this reader and update clients before any non-zero worker stage.**
  `tests/witness/grant-stages.test.ts` now expects the capability to parse at those stages.
- **Selection:** `poc setup --mode worker-executor --acknowledge-worker-executor [--acceptance]`; the design 11.1
  lines are printed first; the acknowledgement is required at every stage. The mode is proposed only at the
  public stage, which means the witness lists it publicly AND this release's body-privacy state is
  "demonstrated"; without the acknowledgement the proposal stops and writes nothing. **An existing
  worker-executor configuration is never replaced by a setup without `--mode`** (it stops and names the options).
  For the two older modes C3's rule is unchanged.
- **No fallback:** a configuration of this mode against a witness that does not offer it is refused before
  anything is resolved, committed or spent; the description is read fresh for every new hire's availability
  check; the delegated option and a local worker are refused in this mode before anything is committed.
- **Per-hire mode (design 12):** the toolkit's `hire_worker` takes an optional `mode`. The configured mode named
  explicitly is accepted; `requester-executor` is accepted for one hire when the witness offers it to this
  configuration now; `witness-executor` and `worker-executor` are never accepted from a tool input (setup
  selects them, with an acknowledgement). A resumed task uses the mode recorded in its home. The tool's
  description names the three modes and where each runs.
- **Wiring:** `workerExecutorFor` (the per-home selector over one `workerExecutorHireDeps` call) is always passed
  to the ENS seam; its `reserve` runs the spend gate, then the toolkit's own mode decision on a fresh
  description, then WR3's transport. A home of this mode gets a refusing home transport from `transportFor`,
  never the witness transport. The mode record of a home is written and read in `agents/requester-mcp/src/core.ts`
  (`readHomeMode`, `writeHomeModeOnce`).
- **Accepted for S1, moved to WN1:** `agents/requester/src/child-runner.ts` does not know the mode; a child
  under a worker-executor root is refused (fail closed).
- **Open, small:** the invalid `--mode` message of the CLI still lists two modes (a C3 test pins it); the
  review's SHOULD — a reconstruction test after the configured mode changed, and a resumed requester-executor
  hire chosen per hire under a worker-executor configuration — goes to WE1.
- **Not shown by WT1:** a real killed process; the real runner and attach; the real Router client; `poc mcp` and
  `poc serve` as processes; the `npm pack` output with the new imports; the public stage for real.

### From WE1 (binding for WE2, WX2b, WG and the rollout; reviews `specs/reviews/worker-executor-we1-review{1,2}.md`)

- **What exists:** `tests/integration/worker-executor-{harness,e2e.test,kill.test,kill-daemon,old-worker.test,
  inherited.test}.ts` — 63 tests (two more are skipped by name: the two inherited tests that assert the exact
  list of advertised modes; their other assertions are restated with the mode on). The harness composes the real
  witness gateway, stores and fronts, and the real worker service, executor, stores and RUNNER (gated supervisor,
  forwarder, grantee attach) over TLS; the doubles are the facts service, the Verifier, the Router, the lab and a
  stand-in for the proving binary. Counters live outside the code under test.
- **Real kills of the requester** (the real ENS hire as its own process, SIGKILL after a liveness check) at
  twelve points from the reservation to the verdict line, plus an unknown attach outcome that survives the kill
  and is decided only once the witness's view is readable. In every case: at most one quote, inbound signature
  and purchase; one grant; registrations all of the same grant digest; at most one grantee attach, one runner
  attach, one Verifier accept, one worker admission, one session and proof; never attributed while not verified.
- **Also shown:** verified and attributed end to end; statement missing → verified, not attributed; a foreign
  bundle, a failed proof, a failed decryption → not verified; a grantee cannot read the views; a second grantee
  attach refused and an unknown purchase answered like an unregistered one; the published per-payer registration
  limit; mode off, restricted without the payer, pause and withdraw → refused before anything is resolved or
  spent; a lapsed grant; gateway restarts before the attach and after a session; the byte cap, destroy-on-end
  and the idle cap; a session descendant that ignores the stop signal (the call fails, no proof starts, no group
  member survives); a worker that fails every call (two paid and charged once each, the third refused by the
  budget); the worker's supply timeout (the call is still verified and attributed from the retained bundle, as
  designed) and a worker restart during the call; the listening `main.ts` worker attaching over TLS to the real
  witness front; WT1's two handed-over cases; the REAL old worker (extracted from an earlier commit at test
  time) ending `mode_unavailable` with nothing spent and then completing a witness-executor hire.
- **Plaintext:** the whole test world is scanned as text and hex; only named fixture files are excluded.
  Retention: immediate cleanup and the stored deadlines are asserted, NOT deletion at those deadlines.
- **Locks:** these tests remove leftover requester locks before a restart and assert nothing about lock
  behaviour; that is the crash-recovery tasks' subject (CR2, CR4).
- **Not shown by WE1:** Linux and systemd; the real proving binary and a real Router (WE2); the reverse proxy; a
  real capped file system; kills of the worker or the witness (their own tasks); the timeout boundaries under
  real kills (in-process in WR2); an old worker answering with a v1 signature (the real old build refuses).
