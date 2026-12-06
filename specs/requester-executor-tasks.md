# Requester-executor mode and zUSDC inbound: tasks

Status: **Phase 3: tasks. Ready for its independent review** (Phase 1 approved at requirements revision 3, commit
`e2cf17c`; Phase 2 approved at design revision 6, commit `dfd34e7`). **Gate: independent review; no owner
confirmation required for this increment (owner instruction, 2026-12-05).** Implements
[`requester-executor-design.md`](requester-executor-design.md) ("design 5.2" etc.) for
[`requester-executor-requirements.md`](requester-executor-requirements.md) (ids M-, F-, E-, C-, O-, D-, T-, A-, Z-,
OA-). Index and review history: [`requester-executor.md`](requester-executor.md).

## 1. How the work is run

- **One task, one writer, one worktree, one branch.** Each task is implemented in its own git worktree on its own
  branch `task/requester-executor-<task id>`, cut from the tip of the increment's branch `task/requester-executor`
  at the moment the task starts (after every task it depends on has been merged). Tasks of one wave that do not
  depend on each other are cut from the same commit and run in parallel.
- **The writer does not commit, push or merge.** The coordinator commits the writer's work on the task's branch,
  runs the independent review, and merges into `task/requester-executor` **only after APPROVE** (section 6).
  Findings are fixed by the same writer in the same worktree and reviewed again.
- **File ownership is disjoint among tasks that can run at the same time** (section 3). A task edits only the files
  listed for it. A needed change elsewhere is reported to the coordinator, not made.
- Two repositories: this one, and the Router repository (subetha-labs/subetha-router) for the ZR tasks, which
  follow that repository's own rules (section 5, ZR briefs); its pull request is separate and merged by the owner.
  **There, that repository's single-branch workflow overrides the one-branch-per-task rule above**: ZR0–ZR3 are
  done one after another by one writer in the one worktree of branch `task/private-subetha-exact`, each reviewed
  before the next starts.
- **Every task leaves its own branch green**: `npm run types` and the full `npm test` pass on the task's branch
  before it is handed to review, with only that task's changes on top of its base.
- Commands: this repository uses npm (`package-lock.json`): `npm run types` (`tsc --noEmit`) and `npm test`
  (`vitest run`); a focused run is `npx vitest run <files>`. Where a brief says "types, focused, full" it means
  these three, in that order. A skipped test is not a passed test and is reported as skipped.
- Hours are estimates of focused work. The owner removed the schedule constraint: nothing on the "never cut" list
  is dropped for a date.

## 2. Waves and task table

| Wave | Content | Runs |
|---|---|---|
| **W0** (done) | The transport spike B0; the early lane A draft (section 9) | — |
| **W1** | A1, A2: formats, vectors, constants, non-claims | in parallel; nothing else starts before both are merged |
| **W2** | B1 → B2; B4; C1 → (C2 ∥ C3); ZR0 → ZR1 → ZR2 → ZR3 (Router repository) | the four chains in parallel |
| **W3** | CZ1 → CZ2 → CZ3 (CZ3 only if ZR0 says "rely on it"); D1; B3 | the three in parallel |
| **W4** | E1 → E3; E2 | E1 and E2 in parallel; E3 after E1 and CZ2 |
| **W5** | G: final review of the whole diff in both repositories | — |
| **W6** | F1 → F2; ZL → ZF (ZF also after F1); S after each of F1, F2, ZF — rollout, **needs the owner** (section 7) | as the owner's actions allow; F2 and ZF may overlap (disjoint files), S never overlaps itself |

| Id | Lane | Wave | Title | Implements (requirements; design) | Depends on | Tests it adds | Est. h | Gate |
|---|---|---|---|---|---|---|---:|---|
| A1 | A | W1 | Session wire contract: formats, parsers, builders, vectors | F-2, F-9; design 3 (3.1–3.7) | — | RT-1 | 4 | ★ |
| A2 | A | W1 | Non-claims, inbound-asset table, zUSDC constants | D-1, D-7, Z-6, Z-11; design 8.2, 14.3, 14.4, 14.6 | — | `tests/inbound-asset.test.ts`, non-claim string tests | 1 | ★ |
| B1 | B | W2 | Verifier front: admission, claim, stream, session store, failures | F-1…F-7, M-3; design 3.6, 4.2, 4.3 | A1 | RT-2, RT-3, RT-4, RT-6, RT-16, RT-17 (front), RT-18, RT-21, RT-22 (front), RT-24, RT-29 | 7 | ★ |
| B2 | B | W2 | Stages, published limits and restrictions, restricted-profile rule, byte caps and timers | F-6, F-8, O-2, O-5, Z-15 (execution); design 4.3, 7 (matrix, server side), 11, 14.4 | B1 | RT-5, RT-13 (witness), RT-26, RT-28 (server) | 3 | ★ |
| B4 | B | W2 | Deployment files: Caddy route, env and catalogue examples, runbook | O-1, O-2, Z-10, Z-13; design 11, 14.4, 14.8 | A1 | the 0.1.2 catalogue-parser check on the example | 1 | ★ |
| C1 | C | W2 | Gated supervisor, forwarder, requester-executor transport; the type plumbing for the third transport kind | E-2…E-6, E-10, M-4; design 5.1–5.5, 6 | A1, A2 | RT-7, RT-8a, RT-9, RT-17 (R), RT-19, RT-20, RT-22 (R), RT-30 | 8.5 | ★ |
| C2 | C | W2 | Planning, verification, verdict, audit and resume for the third transport; old-transport fix | E-1, E-4, E-7, E-8, E-11, M-5; design 5.5, 5.6, 6, 8.1 | C1, A2 | RT-8 (in-process part), RT-11, RT-23 | 4 | ★ |
| C3 | C | W2 | Toolkit: mode selection, no downgrade, run-time refusal, mode per task | C-1, C-2, C-4, C-5, E-9; design 7 (toolkit side), 5.1 | C1 | RT-10, RT-12 (inheritance), RT-13 (toolkit), RT-25, RT-28 (toolkit, mode part) | 3.5 | ★ |
| ZR0 | ZR | W2 | Read-only finding on the Coordinator's verify endpoint and the authorization's submission rules | Z-16; design 14.9, 12 | — | — (a written finding) | 1.5 | ★ |
| ZR1 | ZR | W2 | Router: private profile sourced by `subetha-exact` | Z-1…Z-4; design 14.1, 14.2 | ZR0 | (ZR2) | 4 | ★ |
| ZR2 | ZR | W2 | Router: tests of the new path | Z-5, T-17; design 14.2 | ZR1 | ZT-1 | 5 | ★ |
| ZR3 | ZR | W2 | Router: local payer tool; documentation; pull request | Z-5; design 14.2, 14.8 | ZR2 | the tool's tests | 3.5 | ★ |
| CZ1 | CZ | W3 | Requester zUSDC: asset choice, pins, lifetime bound, catalogue, setup; the `inboundPayment` record from configuration through call, ledger, verification and verdict | Z-6…Z-10, T-18, D-6; design 14.3, 14.4, 14.6, 6, 7 (profile rows) | C2, C3, A2, ZR1 (quote fixture) | ZT-2, ZT-3, **ZT-4a**, RT-28 (toolkit, profile part) | 5 | ★ |
| CZ2 | CZ | W3 | Texts by asset in reports and MCP answers; `create_mandate`'s refusal | Z-9 (refusal), Z-11, T-20; design 14.4, 14.5 | CZ1 | ZT-5, **ZT-4b** | 3 | ★ |
| CZ3 | CZ | W3 | Recipient check through the Coordinator | Z-16, A-12; design 14.9 | CZ1, CZ2, **ZR0 = rely on it** | ZT-9, ZT-9a, ZT-10 | 2.5 | ★ |
| D1 | D | W3 | Disclosure texts in README, docs, toolkit README; `/hire` label | D-1…D-7, C-3, Z-12; design 8.4, 8.5, 14.6 | A2 | page-string and forbidden-phrase tests | 3.5 | ★ |
| B3 | B | W3 | Caddy v2.11.9 checks | O-5; design 4.1, 11 | B1 | a written result (not a test file) | 1.5 | ★ |
| E1 | E | W4 | Integration on doubles; crash matrix with real kills | A-3, A-9, M-3, E-4…E-6; design 10 | B2, C2, C3 | RT-8 (real kills), RT-12, RT-13, RT-22 (end to end), RT-26 (end to end) | 5.5 | ★ |
| E2 | E | W4 | Local real-binary end to end with a local Router | A-1; design 10.1 | B2, C2, C3 | RT-14 | 4 | ★ |
| E3 | E | W4 | zUSDC on doubles; the four combinations; client/server matrix agreement | A-8, A-6 (a), O-5; design 14.7, 7 | E1, CZ2 (CZ3 if built) | ZT-6, RT-27, RT-28 (agreement) | 3 | ★ |
| G | A | W5 | Final review of the whole diff, both repositories | all | everything above | — | 2 | ★ |
| F1 | F | W6 | Witness host: deploy, proxy check on the host, restricted acceptance, the paid run A-2, rollback shown once | A-2, A-9, O-5; design 11 | G, B3, **OA-1** | RT-15, RT-2 (real cases), RT-26 (once on the host) | 3.5 | ★ |
| F2 | F | W6 | Public availability of the mode; toolkit release | O-5 stage 4, C-1, RD-2 | F1, **OA-1, OA-6** | — | 1 | ★ |
| S | A (coordinator) | W6 | Stage wording: the one owner of the stage lines; run once after each of E2, E3, F1, F2 and ZF (amended 2026-12-06: E2 and E3 added with D1's interim stage), never two at a time | D-5; design 8.4 | D1; the rollout step whose evidence it reflects | the stage-line test (D1's) still green | 0.5 | ★ |
| ZL | F | W6 | Local zUSDC run against the real testnet Coordinator | A-6 (b); design 14.7, 14.8 | G, ZR3, **OA-4, OA-5** | ZT-7 | 2 | ★ |
| ZF | F | W6 | Witness rollout of zUSDC; the paid run A-7 | A-7, Z-13, Z-15; design 14.8 | ZL, F1, **OA-2, OA-3, OA-5** | ZT-8 | 3 | ★ |

Every ★ is an independent review of the task's actual diff (section 6); no task is merged without APPROVE.

**Estimates per wave** (implementation hours; reviews in addition, about 0.75 h per task and round): W1 5; W2 41
(B 11, C 16, ZR 14; the longest chains are ZR, 14, and C, 8.5 + 4 = 12.5); W3 15.5; W4 12.5; W5 2; W6 10. **Total 86
implementation hours plus about 15 of review ≈ 101 person-hours.** With the parallelism above the sequential path is
about W1 4 → W2 14 → W3 10.5 → W4 8.5 → W5 2 ≈ 39 working hours before W6, **an optimistic figure without
contingency or review rounds, not a demonstrated feasibility**; W6 waits for the owner.

## 3. File ownership and merge order

Only the named task edits a file. "new" = created by it. Where a file is needed by more than one task the tasks are
**ordered** (the later one starts after the earlier one is merged), so at most one writer touches a file at a time.

| Task | Files (only this task edits them while it runs) |
|---|---|
| A1 | new `packages/protocol/src/verifier-session.ts`; `packages/protocol/src/witness.ts` (additive only: `session_exists: 409` in `GATEWAY_ERRORS`; exporting the id and hex patterns; **`ExecutionTransportKind` and the widened `ExecutionCallRef.execution.transport`**, section 4A); `packages/protocol/src/index.ts`; new `tests/verifier-session-protocol.test.ts` |
| A2 | `packages/protocol/src/types.ts`; new `tests/inbound-asset.test.ts` |
| B1 | new `witness/src/verifier-front.ts`; new `witness/src/session-store.ts`; `witness/src/gateway.ts`; `witness/src/http.ts`; `witness/src/main.ts`; `live/src/main.ts` (mounting the upgrade handler only); new `tests/witness/front-harness.ts`; new `tests/witness/verifier-front.test.ts`; new `tests/witness/verifier-front-failures.test.ts` |
| B2 (after B1) | `witness/src/gateway.ts`; `witness/src/verifier-front.ts`; `witness/src/main.ts`; `tests/witness/front-harness.ts`; new `tests/witness/verifier-front-limits.test.ts`; new `tests/witness/verifier-front-stages.test.ts` |
| B4 | `live/deploy/witness.Caddyfile`; `live/deploy/proof-of-call-live.witness.env.example`; `live/deploy/poc-router.witness.env.example`; `live/deploy/witness-catalogue.example.json`; `live/DEPLOY.md`; new `tests/witness/catalogue-example.test.ts` |
| C1 | new `packages/runtime/src/gated-supervise.mjs`; new `packages/runtime/src/gated-exec.ts`; new `agents/requester/src/forwarder.ts`; new `agents/requester/src/transport-requester-executor.ts`; `agents/requester/src/transport-local.ts` (the transport-kind union, `ExecutionRecord.session`, and `readExecution` accepting the new transport value); **type plumbing only, no behaviour change, in** `agents/requester/src/plan-call.ts` (the `CallRecord.execution.transport` union at `:53`, nothing else) and `agents/requester/src/verdict.ts` (the `transport` input type at `:110`, nothing else) — with A1's protocol-side widening these two are exactly what the trial type check of section 4A needed; new `tests/runtime/gated-supervise.test.ts`; new `tests/requester-remote/fake-executor.mjs`; new `tests/requester-remote/front-double.ts`; new `tests/requester-remote/requester-executor-transport.test.ts` |
| C2 (after C1) | `agents/requester/src/plan-call.ts`; `agents/requester/src/verify.ts`; `agents/requester/src/verdict.ts`; `agents/requester/src/audit.ts`; `agents/requester/src/hire.ts` (the non-claims call at `:846` only); `agents/requester/src/transport-witness.ts` (`session_exists` terminal only); new `tests/requester-remote/requester-executor-resume.test.ts`; new `tests/requester-remote/witness-session-exists.test.ts` |
| C3 (after C1; parallel with C2) | `packages/toolkit/src/**`; `packages/toolkit/build.mjs`; `packages/toolkit/package.json`; `agents/requester-mcp/src/core.ts` (the root's `mode.json` and the `modeFor` dependency only); `agents/requester/src/child-runner.ts` (the child's `mode.json` only); new `tests/requester-remote/requester-executor-toolkit.test.ts` |
| CZ1 (after C2 and C3) | `agents/requester/src/policy.ts`; `agents/requester/src/router.ts`; `agents/requester/src/plan-call.ts`; `agents/requester/src/ledger.ts`; `agents/requester/src/verify.ts`; `agents/requester/src/verdict.ts`; `agents/requester/src/task-verdict.ts`; `agents/requester/src/audit.ts`; `agents/requester/src/hire.ts` (the non-claims call at `:846` only); `packages/toolkit/src/**`; `tests/policy.test.ts`; new `tests/requester-remote/zusdc-pin.test.ts`; new `tests/requester-remote/zusdc-toolkit.test.ts`; new `tests/requester-remote/zusdc-plumbing.test.ts`; new `tests/requester-remote/fixtures/zusdc-quote.json` |
| CZ2 (after CZ1) | `agents/requester/src/report.ts`; `agents/requester/src/task-report.ts`; `agents/requester-mcp/src/core.ts` (texts, and `create_mandate`'s refusal of an API without the asset); `tests/report.test.ts`; new `tests/requester-remote/zusdc-texts.test.ts` |
| CZ3 (after CZ2) | new `agents/requester/src/recipient-check.ts`; `agents/requester/src/plan-call.ts` (the check between signing and purchase); `agents/requester/src/ledger.ts` (the `not_released` outcome, if the type needs it); `packages/toolkit/src/**` (`pins.ts`, `config.ts`, `setup.ts`, `cli.ts`, `witness-client.ts`, and `mcp.ts` where the dependencies are assembled and the run-time Provider-substitution check lives); new `tests/requester-remote/zusdc-recipient-check.test.ts` |
| D1 | `README.md`; `docs/**`; `packages/toolkit/README.md`; `live/src/hire.ts` (the `mode` entry of `HIRE_DISCLOSURES` and the mode label only); the live page's assets (the mode label only); `specs/README.md`; `tests/hire-page/**` |
| B3 | new `evidence/requester-executor-b3-caddy.md` (only this file) |
| E1 | new `tests/integration/requester-executor-harness.ts`; new `tests/integration/requester-executor-e2e.test.ts`; new `tests/integration/requester-executor-kill.test.ts`; new `tests/integration/requester-executor-kill-daemon.ts` |
| E2 | new `tests/integration/requester-executor-relays.ts`; new `tests/integration/requester-executor-local-real.test.ts` |
| E3 (after E1) | new `tests/integration/zusdc-e2e.test.ts`; new `tests/integration/requester-executor-matrix.test.ts` |
| F1 | new `evidence/requester-executor-f1-a2.md` (only this file) |
| F2 (after F1) | new `evidence/requester-executor-f2-availability.md`; `packages/toolkit/src/pins.ts` and `packages/toolkit/package.json` (the version only) |
| ZL | new `evidence/zusdc-zl-local.md`; new `tests/integration/zusdc-local-real.test.ts` |
| ZF (after ZL and F1) | new `evidence/zusdc-zf-a7.md` (only this file) |
| S (serial; one run at a time, after E2, after E3, after F1, after F2, after ZF) | at F2 only, also the `mode` entry of `HIRE_DISCLOSURES` in `live/src/hire.ts` and the test that pins it (design 8.4, amended); otherwise the stage line — and nothing else — of `README.md`, `packages/toolkit/README.md`, `docs/ARCHITECTURE.md` (after D1 is merged) |
| ZR0 | (Router repository) new `docs/private-subetha-exact-verify-finding.md` |
| ZR1 → ZR2 → ZR3 | (Router repository, branch `task/private-subetha-exact`) the `src/` files of design 14.2's table; `tests/**` for the new path; `tools/private-payer.ts`; `docs/private-subetha-exact-design.md` and the deployment note |

**Shared files, and the order that keeps one writer on each:** `witness/src/gateway.ts`, `verifier-front.ts`,
`main.ts`: B1 → B2. `agents/requester/src/plan-call.ts`: C1 (types only) → C2 → CZ1 → CZ3.
`agents/requester/src/verdict.ts`: C1 (types only) → C2 → CZ1. `agents/requester/src/verify.ts`: C2 → CZ1.
`packages/protocol/src/witness.ts`: A1 only. `agents/requester/src/audit.ts`,
`hire.ts`: C2 → CZ1. `agents/requester/src/ledger.ts`: CZ1 → CZ3. `packages/toolkit/src/**`: C3 → CZ1 → CZ3 → F2
(version). `agents/requester-mcp/src/core.ts`: C3 → CZ2. The stage lines of `README.md`, the toolkit README and
`docs/ARCHITECTURE.md`: D1 → S (one run at a time). `packages/protocol/src/types.ts`: A2 only.
`agents/requester/src/transport-local.ts`: C1 only. Every arrow is a dependency in section 2: the later task is
cut after the earlier one is merged.

**Parallel-safety check.** For every pair of tasks that may run at the same time, the intersection of their owned
files (from the table above) — it must be empty:

| Pair (may overlap in time) | Intersection |
|---|---|
| A1 ∥ A2 | none (`verifier-session.ts`, `witness.ts`, `index.ts`, its test — versus `types.ts`, its test) |
| B1 or B2 ∥ B4 | none (`witness/src/**`, `live/src/main.ts`, `tests/witness/front-*`, `verifier-front*` — versus `live/deploy/**`, `live/DEPLOY.md`, `tests/witness/catalogue-example.test.ts`) |
| B1 or B2 or B4 ∥ C1 or C2 or C3 | none (witness and deployment files — versus `agents/requester/**`, `agents/requester-mcp/src/core.ts`, `packages/runtime/**`, `packages/toolkit/**`, `tests/runtime/**`, `tests/requester-remote/**`) |
| C2 ∥ C3 | none (`plan-call.ts`, `verify.ts`, `verdict.ts`, `audit.ts`, `hire.ts`, `transport-witness.ts`, two tests — versus `packages/toolkit/**`, `core.ts`, `child-runner.ts`, one test) |
| ZR0…ZR3 ∥ anything in this repository | none (another repository; inside it the ZR tasks are strictly sequential) |
| CZ1 or CZ2 or CZ3 ∥ D1 | none (`agents/requester/src/**`, `agents/requester-mcp/src/core.ts`, `packages/toolkit/src/**`, their tests — versus `README.md`, `docs/**`, `packages/toolkit/README.md`, `live/src/hire.ts`, page assets, `specs/README.md`, `tests/hire-page/**`; `agents/requester/src/hire.ts` and `live/src/hire.ts` are different files, and `packages/toolkit/README.md` is outside `packages/toolkit/src/**`) |
| CZ1 or CZ2 or CZ3 or D1 ∥ B3 | none (B3 owns one evidence file) |
| E1 ∥ E2 | none (harness, e2e, kill, kill-daemon — versus relays, local-real) |
| E2 ∥ E3 | none (relays, local-real — versus `zusdc-e2e`, matrix) |
| F1 ∥ ZL | none (one evidence file — versus another evidence file and `zusdc-local-real.test.ts`) |
| F2 ∥ ZL, F2 ∥ ZF | none (`evidence/…-f2-…`, `pins.ts`, toolkit `package.json` — versus `evidence/zusdc-…` files and ZL's test) |
| S ∥ F1, F2, ZL, ZF | none (S owns only the three stage lines; no rollout task edits them); S never runs twice at once |

Not in the table because they are ordered, never parallel: B1 → B2; C1 → C2, C3; CZ1 → CZ2 → CZ3; E1 → E3; F1 →
F2; ZL → ZF; and every wave after the previous one.

**Not edited by any task:** `live/src/supervise.mjs`, `live/src/steps.ts`, `witness/src/{store,executor,
router-facts,scheduler,containment,limits}.ts`, `agents/worker/**`, `agents/worker-service/**`,
`packages/identity/**`, `packages/router-client/**`, `packages/runtime/src/{fsutil,lab,test-pause}.ts`,
`tests/witness/{harness.ts,fake-delivery.mjs}`, `tests/integration/delegated-*`, `agents/requester-mcp/src/server.ts`,
`live/src/{config,server,guide,agent-tasks,runner}.ts`, `demo/**`, root `package.json`, `package-lock.json` (no
new dependency on the raw-Upgrade path; if B3 forces the WebSocket fallback, adding `ws` becomes a new task).

**Merge order into `task/requester-executor`:** A1, A2 → B4 → B1 → C1 → B2 → C2 → C3 → CZ1 → D1 → CZ2 → CZ3 → B3's
result → E1 → E2 → E3 → (G) → F1's evidence → S → F2 → S → ZL's evidence and test → ZF's evidence → S. Within a wave, tasks whose files are disjoint may be
merged in any order once approved; the order given is the one that never needs a rebase of a running task. The
Router tasks merge nowhere here: ZR0's finding and ZR1's quote fixture are handed over as files.

## 4. Coverage

**Design test ids → task.** RT-1 A1 · RT-2, RT-3, RT-4, RT-6, RT-16, RT-18, RT-21, RT-24, RT-29 B1 · RT-5, RT-26
B2 (E1 end to end; F1 once on the host) · RT-7, RT-8a, RT-9, RT-19, RT-20, RT-30 C1 · RT-8 C2 (in-process) and E1
(real kills) · RT-10 C3 · RT-11, RT-23 C2 · RT-12 C3 (inheritance) and E1 · RT-13 B2, C3, E1 · RT-14 E2 · RT-15 F1
· RT-17 B1 (front) and C1 (R) · RT-22 B1, C1 and E1 · RT-25 C3 · RT-27 E3 · RT-28 B2 (server), C3 and CZ1
(toolkit), E3 (agreement of the two) · ZT-1 ZR2 · ZT-2, ZT-3 CZ1 · **ZT-4 is split for ownership**: ZT-4a (setup
and configuration opt-in only when advertised; an old configuration reads as USDC; the catalogue's `inbound`
entries parsed; the 0.1.2 reader still reads the catalogue) CZ1, ZT-4b (`create_mandate` refuses an API whose
profile does not accept the mandate's asset) CZ2 · ZT-5 CZ2 · ZT-6 E3 · ZT-7 ZL · ZT-8 ZF ·
ZT-9, ZT-9a, ZT-10 CZ3. **Every RT and ZT id has a task.** If CZ3 is not built (ZR0 says "do not rely on it"),
ZT-9, ZT-9a, ZT-10 and A-12 lapse with Z-16, by the requirement's own fallback.

**Requirement ids → task.**

| Requirements | Tasks |
|---|---|
| M-1, M-5, M-6 | C2, C3 (unchanged paths), E1 (RT-13) |
| M-2, E-2 | C1 |
| M-3 | B1, B2, E1 |
| M-4, E-4, E-10 | C1, C2, E1 |
| F-1…F-5, F-7, F-9 | A1, B1 |
| F-6, F-8 | B1, B2 |
| E-1, E-7, E-8, E-11 | C2 |
| E-3, E-5, E-6 | C1, C2 (resume), E1 |
| E-9, C-1, C-2, C-4, C-5 | C3 (C-5 also E1, E3) |
| C-3, D-1…D-5, D-7, Z-12 | A2 (strings), C2 (8.1's lines), B2 (8.3's keys), D1; D-5's later stages: S |
| D-6 | CZ1, CZ3, D1 |
| O-1, O-2 | B2, B4, F1 |
| O-3 | B1 |
| O-5 | B2, C3, CZ1, E3, F1, F2, ZF |
| O-6, Z-6, Z-7, Z-8, Z-9, Z-10, T-18 | CZ1 (Z-10 also B4) |
| Z-1…Z-5, T-17 | ZR1, ZR2, ZR3 |
| Z-11, T-20 | A2, CZ2 |
| Z-15 | B2 (execution), ZF (the Router's limits, the recorded exposure) |
| Z-16, A-12 | ZR0, CZ3, ZF |
| T-1…T-16 | as design 9: B1, B2, C1, C2, C3, E1 |
| A-1 | E2 · A-2 F1 · A-4 E1 · A-5 B2, C3 · A-6 ZR2, CZ1, CZ2, E3, ZL · A-7 ZF · A-8 E3 · A-9 B2, E1, F1 · A-10 C3 · A-11 B1 |

**Gaps, stated.** No task adds an automated test for: **O-4** (monitoring: B2 emits the counted events; reading
them is a runbook item of F1); **T-19, Z-13** (where a token is placed: ZF's runbook and acceptance record);
**Z-14** (funding: OA-5); the **Router-side limits of Z-15** (set and recorded in ZF). **A-3** is a property of the
suite that every task review and G check. No other requirement id is without a task.

## 4A. Interfaces between tasks

The one place where cross-task shapes are written. A brief names an export; its shape is here. The owner task
exports exactly this; a consumer assumes exactly this. A needed change is reported to the coordinator and made by
the owner, here first.

**A1** — `packages/protocol/src/verifier-session.ts` (new) and `packages/protocol/src/witness.ts`:

```ts
// witness.ts — the protocol-side transport union, widened by A1 (today "local" | "witness", line 1404)
export type ExecutionTransportKind = "local" | "witness" | "requester-executor";
export interface ExecutionCallRef { /* unchanged members */
  readonly execution?: { readonly transport: ExecutionTransportKind; readonly idempotencyKey: string; readonly witnessOrigin?: string };
}
// witness.ts — added to GATEWAY_ERRORS: session_exists: 409. Exported (were private): the id and hex patterns.

// verifier-session.ts
export const SESSION_UPGRADE_TOKEN: "subetha-verifier-stream/1";
export const HEADER_SESSION_REQUEST: "x-subetha-session-request";
export const HEADER_SESSION_NONCE: "x-subetha-session-nonce";
export const SESSION_ERRORS: Readonly<Record<SessionError, number>>;   // code -> status, design 3.4
export type SessionError = /* the codes of design 3.4 */ string;
export const ATTEMPT_NEUTRAL_SESSION_ERRORS: ReadonlySet<SessionError>;
export const TERMINAL_SESSION_ERRORS: ReadonlySet<SessionError>;
export const CLAIM_CONSUMED_SESSION_ERRORS: ReadonlySet<SessionError>;
export interface VerifierSessionRequest { version: "subetha-verifier-session-request-v1"; paymentId: string; orderId: string;
  intentSha256: string; finalOrderSha256: string; nonce: string; expiresAtMs: number; payerSignature: string }
export type VerifierSessionState = "attaching" | "attached" | "closed" | "failed";
export type SessionEndReason = "peer_closed" | "verifier_closed" | "idle_timeout" | "deadline" | "byte_cap"
  | "verifier_unreachable" | "lapsed_before_dial" | "interrupted" | "internal_error";
export interface VerifierSessionView { version: "subetha-verifier-session-view-v1"; paymentId: string; nonce: string;
  finalOrderSha256: string; state: VerifierSessionState; createdAtMs: number; attachedAtMs?: number; endedAtMs?: number;
  bytes?: { toVerifier: number; fromVerifier: number }; end?: { reason: SessionEndReason };
  witness: { origin: string; routerRecipient: string } }
export function sessionRequestText(fields: { witnessOrigin: string; paymentId: string; orderId: string; intentSha256: string;
  finalOrderSha256: string; nonce: string; expiresAtMs: number }): string;
export function sessionRequestTextOf(request: VerifierSessionRequest, witnessOrigin: string): string;
export function sessionSignatureFresh(expiresAtMs: number, nowMs: number): boolean;
export function encodeSessionRequest(request: VerifierSessionRequest): string;
export function decodeSessionRequest(headerValue: unknown, pathPaymentId: string): Parsed<VerifierSessionRequest>;
export function parseVerifierSessionView(value: unknown): Parsed<VerifierSessionView>;
export function sessionErrorBody(code: SessionError, extra?: { retryAfterMs?: number; view?: VerifierSessionView }): string;
export function parseSessionError(status: number, body: unknown):
  { code: SessionError; retryAfterMs?: number; view?: VerifierSessionView } | undefined;
export function switchingProtocolsHead(nonce: string): string;
export function parseSwitchingProtocols(statusCode: number, headers: Readonly<Record<string, string | string[] | undefined>>,
  rawHeaders: readonly string[], nonce: string): boolean;
export function classifySessionRequest(method: string, path: string, rawHeaders: readonly string[], headLength: number):
  { route: "attach"; paymentId: string } | { route: "view"; paymentId: string } | { route: "refuse"; status: number; code: SessionError | "not_found" };
// and the numeric constants named in A1's brief (all in milliseconds or bytes, design 3.7)
```

**A2** — `packages/protocol/src/types.ts`:

```ts
/** The discriminator. Always under the key `asset` in the new shapes; never an address. */
export type InboundAsset = "usdc" | "zusdc";
export type RecipientCheck = "coordinator_verified" | "not_configured" | "refused" | "unavailable";
/** The per-call payment record: one shape in call.json, the ledger's purchase line and the verdict, always under the
 *  member name `inboundPayment`. Written for zUSDC calls only; absent for USDC calls. */
export interface InboundRecord { readonly asset: InboundAsset; readonly recipient: string; readonly recipientCheck: RecipientCheck }
export function parseInboundRecord(value: unknown): InboundRecord | undefined;
export interface Verdict { /* unchanged members */ readonly inboundPayment?: InboundRecord }
export function callNonClaims(transport: "local" | "witness" | "requester-executor",
  payment?: Pick<InboundRecord, "asset" | "recipientCheck">): readonly string[];
export function taskNonClaims(witness?: { readonly ensWorker: boolean; readonly commonOperator?: boolean;
  readonly mode?: "witness-executor" | "requester-executor"; readonly inboundAsset?: InboundAsset }): readonly string[];
export const REQUESTER_EXECUTOR_NON_CLAIMS: readonly string[];
export const ZUSDC_NON_CLAIMS: readonly string[];
/** Derives the discriminator from the mandate's existing `inbound` ({ network, asset: <token ADDRESS> }, unchanged). */
export function inboundAssetOf(mandateInbound: { readonly network: string; readonly asset: string }):
  { readonly asset: InboundAsset; readonly assetAddress: string; readonly symbol: string; readonly decimals: 6;
    readonly explorerTx: string; readonly explorerAddress: string } | undefined;
export const ZUSDC_PIN: { readonly asset: "zusdc"; readonly network: "eip155:84532";
  readonly assetAddress: "0x32c83780bc6Ac14e8A2938d4Fd192d3721ef3D9f"; readonly rail: "subetha-exact";
  readonly domain: { readonly name: "zERC20 USD Coin"; readonly version: "1" }; readonly maxAmount: 20000n };
export type UsdcPin = { readonly asset: "usdc"; readonly network: string; readonly assetAddress: string; readonly payTo: string };
export type InboundPin = UsdcPin | typeof ZUSDC_PIN;        // discriminated by `asset`; no `payTo` for zUSDC
export const MAX_ZUSDC_AUTHORIZATION_LIFETIME_MS: 150000;
export const MIN_ZUSDC_AUTHORIZATION_REMAINING_MS: 10000;
export function zusdcRemainingLifetimeMs(expiresAtSeconds: unknown, nowMs: number): number | undefined;
```

`callNonClaims(t)` returns today's lists for `local` and `witness`. **Two meanings of "asset", kept apart by
name:** in the existing mandate, quote and offer, `asset` is the token **address** and stays so
(`mandate.inbound.asset`, `packages/protocol/src/types.ts:49`; compared in `agents/requester/src/policy.ts:179`,
`:186`); in every new shape `asset` is the discriminator `"usdc" | "zusdc"` and the address is `assetAddress`.
The discriminator is derived by `inboundAssetOf(mandate.inbound)` and is never written into the mandate. The
per-call record is the member `inboundPayment`, so `inbound.asset` keeps meaning only the mandate's address.

**B1, B2** — `witness/src/gateway.ts`, `verifier-front.ts`, `session-store.ts` (consumed by E1, E3 only):

```ts
// B1
class SessionStore { constructor(dataDir: string); read(paymentId: string): SessionRecord | undefined;
  write(record: SessionRecord): void; list(): { records: SessionRecord[]; unreadable: string[] } }
WitnessGateway.attachSession(input: { paymentId: string; sessionRequestHeader: string | undefined; headers: RequestHeaders;
  ip: string; clientAlive: () => boolean; cancelled: () => boolean }): Promise<
  | { ok: true; nonce: string; verifier: net.Socket; sessionBy: number; releaseCapacity(): void;
      onEnd(reason: SessionEndReason, bytes?: { toVerifier: number; fromVerifier: number }): void }
  | { ok: false; answer: Answer }>;
WitnessGateway.getSession(paymentId: string, headers: RequestHeaders, ip: string): Promise<Answer>;
GatewayDeps.dialVerifier?: (address: string) => Promise<net.Socket>;
export function verifierUpgradeHandler(gateway: WitnessGateway, options: WitnessHttpOptions):
  (req: IncomingMessage, socket: Duplex, head: Buffer) => void;
// B1: GatewayConfig.requesterExecutor: boolean; verifierSessions: number.
// B2 changes it to: requesterExecutor: "off" | "restricted" | "on"; adds requesterExecutorPayers: readonly string[];
//   restrictedProfiles: readonly string[]
```

**C1** — `packages/runtime/src/gated-exec.ts`, `agents/requester/src/{forwarder,transport-requester-executor,
transport-local}.ts` (consumed by C2, C3, E1, E2):

```ts
export interface SupervisorIdentity { pgid: number; token: string; bootId: string; startedAtMs: number }
export function startGated(file: string, args: readonly string[], options: { cwd: string; env: Record<string, string>;
  timeoutMs: number; killGraceMs?: number }): Promise<{ identity: SupervisorIdentity; openGate(): void; stop(): Promise<void>;
  done: Promise<{ code: number; groupConfirmedEmpty: boolean }> }>;
export function confirmGroupGone(identity: SupervisorIdentity, options?: { limitMs?: number;
  list?: () => Promise<{ pid: number; pgid: number; command: string }[]> }): Promise<"empty" | "ambiguous">;
export function startForwarder(options: { connectUpstream: () => Promise<Duplex> | Duplex }):
  Promise<{ port: number; closed: Promise<void>; close(): void }>;
// transport-local.ts: RequesterTransport.kind and ExecutionRecord.transport become ExecutionTransportKind (A1);
//   ExecutionRecord.session?: SessionProgress (design 6; its `state` is one of design 5.5's: "prepared" | "supervised" |
//   "attach_sent" | "attached" | "gate_opened" | "session_done" | "bundle_ready" | `refused:${string}` | `failed:${string}` |
//   "unknown"); readExecution accepts "requester-executor".
export interface RequesterExecutorOptions { home: string; witnessOrigin: string; access: { principalId: string; token: string };
  signText: (text: string) => Promise<string>; delivery: { file: string; srsFile: string; pathEnv?: string };
  preflight: () => Promise<{ ok: true } | { ok: false; reason: string }>;
  request?: typeof import("node:https").request; now?: () => number; sleep?: (ms: number) => Promise<void>;
  supervisor?: typeof startGated; confirmGone?: typeof confirmGroupGone }
export class RequesterExecutorTransport implements RequesterTransport { readonly kind: "requester-executor";
  readonly witnessOrigin: string; constructor(options: RequesterExecutorOptions) /* reserve, start, collect */ }
export function resumeSession(home: string, callNumber: number, transport: RequesterExecutorTransport):
  Promise<"verify" | { ended: string } | "cleanup_unconfirmed">;
// tests/requester-remote/fake-executor.mjs: its header comment is the frozen contract (arguments, output files, pause points).
```

**C3** — `agents/requester-mcp/src/core.ts`, toolkit (consumed by CZ1, CZ2, E1, E3):

```ts
export type ExecutionMode = "witness-executor" | "requester-executor";
// <home>/mode.json: { "version": "subetha-task-mode-v1", "mode": ExecutionMode }
RequesterCoreDeps.modeFor?: () => ExecutionMode;
PocConfig.executionMode?: ExecutionMode; PocConfig.acceptance?: true;
```

**CZ1** — `agents/requester/src/{policy,plan-call,ledger,verdict}.ts`, toolkit (consumed by CZ2, CZ3, E3):

```ts
// InboundPin, UsdcPin and ZUSDC_PIN are A2's (above); CZ1 does not redefine them.
export function checkInboundPin(pin: InboundPin, quote: PrivateQuote, nowMs: number): { ok: true } | { ok: false; reason: string };
PlanCallDeps.recipientCheck?: (input: { credential: string; offer: unknown }) => Promise<RecipientCheck>;  // set by CZ3
CallRecord.inboundPayment?: InboundRecord;                                 // plan-call.ts
// ledger.ts: the call_purchase line gains inboundPayment?: InboundRecord; its outcome admits "not_released"
// verdict.ts: decideVerdict's input gains inboundPayment?: InboundRecord; the verdict carries it under the same name
PocConfig.inboundAsset?: InboundAsset;
// the catalogue entry the toolkit parses (design 14.4): inbound: { asset: InboundAsset; network: string;
//   assetAddress: string; rail: "x402" | "subetha-exact"; profileId: string; restricted?: true;
//   coordinator?: { origin: string; providerId: string } }[]
```

**CZ3** — `agents/requester/src/recipient-check.ts`, toolkit (consumed by E3):

```ts
export function checkRecipient(input: { coordinator: { origin: string; providerId: string }; credential: string; offer: unknown;
  fetch?: typeof fetch; now?: () => number }): Promise<Exclude<RecipientCheck, "not_configured">>;
PocConfig.coordinator?: { origin: string; providerId: string };
```

**ZR0, ZR1** (files handed over, not imports): `docs/private-subetha-exact-verify-finding.md` ending in "rely on it"
or "do not rely on it", with one recorded verify request / answer pair; one recorded private zUSDC quote (JSON, no
secret), saved by CZ1 as `tests/requester-remote/fixtures/zusdc-quote.json`.

**Names checked for a second meaning** (this section read against design 3, 5 and 14), and how each is kept
single:

| Word | Meanings found | Resolution |
|---|---|---|
| `asset` | token address (existing mandate, quote, offer) / the usdc-zusdc discriminator | New shapes: `asset` = discriminator, `assetAddress` = address; existing fields untouched; derived by `inboundAssetOf`; the per-call record is `inboundPayment`, not `inbound` |
| `kind` | the transport kind (`RequesterTransport.kind`) / a request classification / (formerly) the pin's discriminator | `kind` is only the transport kind (`ExecutionTransportKind`); `classifySessionRequest` returns `route`; pins use `asset` |
| mode / transport kind | `ExecutionMode` (`"witness-executor"`, `"requester-executor"`: what the user chooses, `mode.json`) / `ExecutionTransportKind` (`"local"`, `"witness"`, `"requester-executor"`: what a call record stores) / TLS mode | Two different types on purpose; the mapping is fixed: mode `witness-executor` ↔ kind `witness`, mode `requester-executor` ↔ kind `requester-executor`; kind `local` has no mode. TLS mode is always `tlsMode` |
| "release" | the Router's release document / the Coordinator's release of an order / an authorization released to the Router — and, formerly, the front's capacity handle and the supervisor's gate | The last two are `releaseCapacity()` and `openGate()`; the requester's session state is `gate_opened`, its margin `MIN_GATE_MS`, its failure `deadline_before_gate` (design 4.3) |
| "session" record | the witness's record of a Verifier session (`SessionRecord`, served as `VerifierSessionView`) / the requester's own progress of the same session in `execution.json` | Different types and files: `SessionRecord` (B1) and `ExecutionRecord.session: SessionProgress` (C1, the states of design 5.5); never exchanged — R only ever receives the view |
| nonce | the session nonce (= the call's `idempotencyKey`) / the offer's `challengeNonce` (= the quote id, 14.3) | Always named in full: `nonce` only inside the session request and view; `challengeNonce` for the payment |
| `recipientCheck` | the per-call result (a `RecipientCheck` value in `inboundPayment`) / the function that performs it | The function is `checkRecipient` (CZ3); the dependency slot is `PlanCallDeps.recipientCheck`, typed as a function — the only place the name is a callable |

**Trial type check of this plumbing** (2026-12-05, twice, each in a scratch copy of commit `dfd34e7` outside the
repository, removed afterwards; nothing in the worktree was edited; the second run used the final shapes of this
section written out literally, including `ZUSDC_PIN`, `UsdcPin`, `InboundPin` and `inboundPayment`):

| Step applied | `tsc --noEmit` |
|---|---|
| A1: `ExecutionCallRef.execution.transport` widened in `witness.ts` | clean — additive; no consumer switches exhaustively on it |
| A2: `callNonClaims` three-valued with the optional `payment` parameter; `Verdict.inboundPayment?`; `InboundAsset`, `RecipientCheck`, `InboundRecord`, `ZUSDC_PIN` (with `asset: "zusdc"` and `assetAddress`), `UsdcPin`, `InboundPin`, `inboundAssetOf`, the lifetime constants — **written out literally as in this section** | clean — optional additions; a test file narrowing `InboundPin` on `asset` and reading `assetAddress`, `payTo`, `rail`, `domain`, `maxAmount` compiled and ran |
| C1: the union in `transport-local.ts` (`:33`, `:46`) **only** | 3 errors: `plan-call.ts:404`, `:411`, `verify.ts:309` (TS2322) |
| C1: plus `plan-call.ts:53` (`CallRecord.execution.transport`) and `verdict.ts:110` (the `transport` input) | clean |
| CZ1: `CallRecord.inboundPayment?: InboundRecord` | clean |

So with A1's protocol-side widening in place, C1's own widening needs exactly `plan-call.ts:53` and
`verdict.ts:110` besides `transport-local.ts`; `verify.ts:309` then compiles unchanged, and no test file needs a
type fix (`tests/requester-remote/plan-call-resume.test.ts:132` compiles; the three TS2379 errors seen in review
came from widening the requester side without the protocol side). With all five steps applied the focused suites
(`plan-call-resume`, `ledger-verdict`, `witness-protocol`, `flow`) passed, and the full suite had one failure: a
30 s timeout in `tests/hire-page/delegated-hire.test.ts` ("the saved-view cache never holds more entries than its
bound") that passed when run alone — a load-dependent test that none of these edits touches; whether it also
times out on the unmodified commit under the same load was not checked. `readExecution`'s run-time check
(`transport-local.ts:79`) is not a type error and is C1's to widen.

## 5. Implementation briefs

Each brief is handed to its writer verbatim, with the three spec documents. Common rules, part of every brief:

- **Do not:** edit a file outside your list; commit, push, merge or rebase; contact any hosted system (no witness,
  Router, Coordinator, RPC, registry or npm publish); read, print or place any secret (keys, tokens: file names
  only); move funds or sign a payment outside a test double; use anything but testnets in fixtures; weaken or skip
  an existing test.
- **Acceptance commands:** `npm run types`; the focused test files of your task; then the full `npm test`. All
  three must pass; report skipped tests as skipped.
- **Report format:** (1) what changed, by file; (2) each decision you took where the design was open, with the
  section; (3) test numbers: files, tests passed / failed / skipped, for the focused and the full run; (4) anything
  in the requirements or the design that is wrong, contradictory or cannot be built as written — report it, do not
  silently deviate; (5) anything you needed outside your files.

### A1 — Session wire contract (W1)

Context: the front and the requester talk one new wire contract; this task freezes it with byte-exact vectors so
B1 and C1 can be written against it independently. An uncommitted early draft of these files exists (section 9);
start from it and make it equal design revision 6.
Read: requirements F-2, F-9; design 3.1–3.7 in full, 4.2 (for where each code is raised), 13.
Files: `packages/protocol/src/verifier-session.ts` (new), `witness.ts` (additive only), `index.ts`,
`tests/verifier-session-protocol.test.ts` (new).
Provide (exact names): constants `SESSION_TEXT_HEADER`, `SESSION_UPGRADE_TOKEN`, `HEADER_SESSION_REQUEST`,
`HEADER_SESSION_NONCE`, `SESSION_REQUEST_VERSION`, `SESSION_VIEW_VERSION`, `SESSION_PAYMENT_ID`,
`MAX_SESSION_REQUEST_CHARS`, `MAX_SESSION_HEADER_LINES`, `MAX_SESSION_HEADER_BYTES`, `MAX_SESSION_RESPONSE_BYTES`,
`MAX_SESSION_JSON_DEPTH`, `MAX_SESSION_SIGNATURE_AHEAD_MS`, `MAX_RETRY_AFTER_MS`, `MIN_ATTACH_MS`, `MIN_DIAL_MS`,
`MIN_CREDENTIAL_REMAINING_MS`, `MIN_GATE_MS`, `MAX_ATTACH_ATTEMPTS`, `MAX_PROVE_ATTEMPTS`,
`MAX_SESSION_BYTES_EACH_WAY`, `MAX_SESSION_BUFFERED_BYTES`, `SESSION_IDLE_MS`; `SESSION_ERRORS` (code → status),
`ATTEMPT_NEUTRAL_SESSION_ERRORS`, `TERMINAL_SESSION_ERRORS`, `CLAIM_CONSUMED_SESSION_ERRORS`; types
`VerifierSessionRequest`, `VerifierSessionState`, `SessionEndReason`, `VerifierSessionView`; functions
`sessionRequestText`, `sessionRequestTextOf`, `sessionSignatureFresh`, `encodeSessionRequest`,
`decodeSessionRequest(headerValue, pathPaymentId)`, `parseVerifierSessionView`, `sessionErrorBody`,
`parseSessionError(status, body)`, `switchingProtocolsHead(nonce)`, `parseSwitchingProtocols(statusCode, headers,
rawHeaders, nonce)` (four arguments, as section 4A: `rawHeaders` is what lets it refuse a duplicated header),
`classifySessionRequest(method, path, rawHeaders, headLength)` (design 3.6's precedence as a pure function
returning the route kind or the refusal). In `witness.ts`: `session_exists: 409`; the patterns exported;
**`ExecutionTransportKind` and `ExecutionCallRef.execution.transport` widened to it** (today `"local" | "witness"`
at `:1404`) — without this, task C1 cannot pass its type check. **All shapes and signatures are in section 4A and
are binding; do not vary them.** The widening is additive: the trial type check of section 4A found no consumer
that breaks; if your `npm run types` shows one, make the minimal non-behavioural fix in your own files or report
the file — do not edit a file you do not own.
Checklist: [F-9] every rule of 3.2–3.6 has a vector, including 3.5's extra vectors and each adjacent pair of 3.6's
precedence; [F-2] a 7.3 text never verifies as a session text and the reverse; the two decisions of 3.5 against the
draft (an `attached` view has no `bytes`; unknown route 404, malformed request 400); `interrupted` never has
`bytes`; parsers never throw for strings and JSON values; a deterministic EIP-191 vector without a private key in
the repository; every time value in the unit of 3.7.
Assume: nothing from other tasks. Tests: RT-1 in full.
Focused: `npx vitest run tests/verifier-session-protocol.test.ts tests/witness-protocol.test.ts tests/protocol.test.ts`.

### A2 — Non-claims, inbound assets, zUSDC constants (W1)

Context: the texts and asset facts every other task quotes live in one protocol file, so they are written once.
Read: requirements D-1, D-3, D-7, Z-6, Z-11; design 8.2, 14.3 (pin values, the lifetime constants), 14.4
(`inboundAssetOf`), 14.6 and 14.9 (the non-claims).
Files: `packages/protocol/src/types.ts`, `tests/inbound-asset.test.ts` (new).
Provide, **with exactly the shapes of section 4A (A2)** — do not restate or vary them: `InboundAsset`,
`RecipientCheck`, `InboundRecord`, `parseInboundRecord`, the optional `Verdict.inboundPayment`, `UsdcPin`,
`InboundPin`, `callNonClaims` (second
parameter `Pick<InboundRecord, "asset" | "recipientCheck">`), `taskNonClaims`, `REQUESTER_EXECUTOR_NON_CLAIMS`
(design 8.2, verbatim, five lines), `ZUSDC_NON_CLAIMS` (design 14.6's two, and 14.9's variant of the second, chosen
by `recipientCheck === "coordinator_verified"`), `inboundAssetOf`, `ZUSDC_PIN`, the two lifetime constants and
`zusdcRemainingLifetimeMs` (design 14.3's validation and conversion; `undefined` for anything that is not a safe
integer of seconds in range). The discriminant is `asset: "usdc" | "zusdc"` everywhere; there is no `kind`.
The token address is `assetAddress` in every new shape; the mandate's existing `inbound.asset` (an address) is not
renamed. `inboundPayment` is absent for a USDC call, so existing verdicts are byte-identical.
Checklist: [M-5] every existing output is byte-identical for existing inputs (the existing verdict and task-verdict
tests pass unchanged); strings equal the design character for character (a test compares them to literals);
[Z-6] the boundary vectors of 14.3 for the seconds-to-milliseconds check; unknown assets give `undefined`.
Assume: nothing. Focused: `npx vitest run tests/inbound-asset.test.ts tests/ledger-verdict.test.ts tests/protocol.test.ts`.

### B1 — Verifier front (W2)

Context: the witness gateway gains an authenticated relay to the purchase's loopback Verifier; it must never touch
the Verifier before authentication and the durable claim, and must fail safely when its store does.
Read: requirements F-1…F-7, M-3, T-1…T-7, T-15, T-16; design 3.6, 4.2 (all steps), 4.3 (stream, limits, the
storage-failure table, recovery), witness-design 4.2 and 5.3 for the existing admission and recovery it joins.
Files: as section 3 (B1).
Provide: `class SessionStore` (`read`, `write` with temp + fsync + rename + directory fsync throwing the existing
`PublishUncertain`, `list`); on `WitnessGateway`: `attachSession(input: { paymentId; sessionRequestHeader; headers:
RequestHeaders; ip; clientAlive: () => boolean; cancelled: () => boolean }): Promise<{ ok: true; nonce; verifier:
net.Socket; sessionBy: number; releaseCapacity(): void; onEnd(reason: SessionEndReason, bytes?: { toVerifier; fromVerifier
}): void } | { ok: false; answer: Answer }>`, `getSession(paymentId, headers, ip): Promise<Answer>`, step 4 of
`#admit` answering `session_exists`, session recovery in `start()`; `GatewayDeps.dialVerifier?` (test seam);
`verifierUpgradeHandler(gateway, options)` in `verifier-front.ts`; the view read routed in `witnessHandler`;
`server.on("upgrade", …)` in `startWitnessServer` and in `live/src/main.ts`.
Checklist: [F-2] steps 1–10 in the design's order, under the existing per-payment mutex from step 4; [F-3] the dial
target only from the facts; [F-4] claim durable before the dial, then the re-check of 12b; [F-6] the
pre-authentication bounds (16 / 2 / 8), the 15 s budget, cancellation checked after every await and first in 11b
and 12a, capacity (total, address, payer) taken in one synchronous step and released exactly once; [F-5] pipe with
at most 64 KiB held per direction, destroy on end; the failure table of 4.3 row by row, fatal as the execution
store's; never `session_not_found` for an unreadable or uncertain record; [F-7] logs carry ids, states, reasons,
counts only. Mode and restriction handling in this task: a single boolean "mode on" (`requesterExecutor`), B2
adds stages.
Assume: A1's exports. Tests: RT-2, RT-3, RT-4, RT-6, RT-16, RT-17 (front), RT-18, RT-21, RT-22 (front), RT-24,
RT-29 — with a counting TCP server as the Verifier double (accepts and bytes counted outside the gateway), the
existing `FactsDouble`, real gateway process kills for RT-29, and the existing `tests/witness/**` green unchanged.
Focused: `npx vitest run tests/witness`.

### B2 — Stages, published limits, restricted profiles (W2, after B1)

Context: the capability is rolled out in stages and some profiles stay restricted; the server enforces that and
publishes exactly what it enforces.
Read: requirements F-6, F-8, O-2, O-5, Z-15, A-9; design 4.2 step 6, 4.3 (limits table, byte rule of 3.5), 7 (the
stages bullet, the publication contract and its matrix — the server columns), 11, 14.4 (restricted executions).
Files: as section 3 (B2).
Provide: `GatewayConfig.requesterExecutor: "off" | "restricted" | "on"`, `requesterExecutorPayers: readonly
string[]`, `restrictedProfiles: readonly string[]`, `verifierSessions: number`; env `WITNESS_REQUESTER_EXECUTOR`
(`0` / `restricted` / `1`), `WITNESS_REQUESTER_EXECUTOR_PAYERS`, `WITNESS_RESTRICTED_PROFILES`,
`WITNESS_VERIFIER_SESSIONS`; `describe()` with `modes`, `modesRestricted`, the `restricted: { modes, profiles,
payers }` object, `verifierSessions: { … }` (the published limits) and the two disclosure keys of design 8.3.
Checklist: [O-5] membership required for a new session when the mode **or** `facts.profileId` is restricted, and
for a new execution when the profile is restricted — after authentication, on trusted facts, never before the
existing-record check, never on retrieval; [F-8] the published limits equal the enforced ones (one source); the
description is exactly design 7's schema at each stage, also a restricted profile at mode `0`; [O-2] flag off during
a session: it finishes, new attaches refused, views served, claims kept across restart and re-enable; [F-6] idle,
deadline, the over-cap chunk not forwarded, forwarding within 100 ms and full close within 1 s measured.
**Added after B4's review (2026-12-05), binding:** [O-2] needs a **runtime** admission stop, because the env switch
is read at start and a restart interrupts attached sessions. B2 provides an operator trigger that needs no restart
(a signal or a flag file re-read per admission; the writer chooses and documents it, with the list formats of the
two list variables, in the header of `witness/src/main.ts`): after it, new sessions are refused with
`mode_unavailable`, state reads and already-admitted streams (including an attach in progress) continue, and the
number of attached sessions is observable so an operator can verify zero before a restart. RT-26 covers it.
**Fixed after B4's second review:** the trigger is a **pause file** (path from env `WITNESS_SESSION_PAUSE_FILE`,
checked at every admission; it therefore survives restarts and is lifted only by removing the file), so an
intermediate restart cannot re-open admission. While paused, `GET /v1/witness` does not offer the mode (published
as at stage off, so new toolkits do not buy for it). The gateway exposes a **drain-complete** condition on the
loopback listener only: paused AND zero admissions in progress (from the first byte of an accepted upgrade request,
i.e. before a session record or capacity slot exists, through authentication and dial) AND zero active sessions.
**Two steps (after B4's third pass):** the file's content selects the step. `withdraw`: the description stops
offering the mode, but sessions of purchases already made are still admitted. `pause` (also any other or empty
content, fail closed): as `withdraw`, and new sessions are refused. An operator withdraws, waits out the session
deadlines of purchases already made, then pauses. Callers that never read the description are not covered by
`withdraw`; the runbook says so.
**Amended after B2's first review (coordinator):** (a) an admission in progress is counted from the **complete
header block** of an upgrade request (Node's `upgrade` event), not from its first byte: a request whose head is
incomplete at a restart has claimed nothing, the requester sees a failed connection and its view read answers
`404 session_not_found`, so it is attempt-neutral and is not work in flight; (b) the file's content is `withdraw`
exactly, or `withdraw` followed by one line feed (what `printf 'withdraw\n'` writes); no other whitespace is
accepted; (c) a paused attach answers `503 mode_off` (the session protocol has no `mode_unavailable` code); (d) the
drain read is its own loopback listener (`WITNESS_SESSION_STATUS_PORT`, `GET /v1/session-drain`); (e) catalogue
entries marked `restricted: true` must equal `WITNESS_RESTRICTED_PROFILES` at start, otherwise the gateway refuses
to start; (f) both disclosure keys of design 8.3 are published at every stage (`tests/witness/gateway.test.ts`'s
exact-key assertion is updated by B2).
Tests: withdraw then attach succeeds; pause during authentication and during dial (the admitted attach completes; drain-complete is false until
it ends); pause surviving a restart; resume by removing the file.
Assume: A1; B1 merged. Tests: RT-5, RT-13 (witness part: the 0.1.2 description parser still reads it), RT-26,
RT-28 server side with its table **copied from design 7's matrix**. Focused: `npx vitest run tests/witness`.

### B4 — Deployment files (W2)

Context: the host-side files for the new route and for zUSDC are prepared as examples and a runbook; nothing is
deployed by this task.
Read: requirements O-1, O-2, Z-10, Z-13, Z-15; design 11, 14.4 (catalogue `inbound` entries, `coordinator`),
14.8; the existing header comment of `live/deploy/witness.Caddyfile`.
Files: as section 3 (B4).
Checklist: the Caddy matcher of design 11 on the raw target, with its body limit and the log-filter line; the env
example gains the four gateway variables (names and meanings, no values that are secrets); the Router env example
gains the two `subetha-exact` settings **by name only**; the catalogue example gains `inbound` entries for USDC and
(marked `restricted`) zUSDC with `coordinator: { origin, providerId: "<witness provider id>" }` as placeholders;
`live/DEPLOY.md` gains: the staged rollout, the rollback, the published allow-list and its privacy note, the
zUSDC rollout with the limits to set (Z-15) and the sentence on the residual purchase exposure, the owner actions.
Do not: put a real token, provider id or address of a person in any file. Assume: A1 (names only).
Tests: `tests/witness/catalogue-example.test.ts`: the example parses with today's `parseWitnessDescription` /
`providersOfCatalogue` (the 0.1.2 reader keeps working). Focused: `npx vitest run tests/witness/catalogue-example.test.ts`.

### C1 — Gated supervisor, forwarder, transport (W2)

Context: the requester runs the unchanged `delivery` binary itself; this task builds the process supervision, the
loopback endpoint and the transport's own state machine. Nothing here touches planning or the toolkit.
Read: requirements M-2, M-4, E-2…E-6, E-10, T-8, T-10…T-14; design 3.4–3.7 (what R does with each answer), 5.1–5.5,
6 (`execution.json`'s `session` member); `live/src/supervise.mjs` and `witness/src/executor.ts` as the pattern.
Files: as section 3 (C1).
Provide: `gated-supervise.mjs` (`--id <token> <timeoutMs> <graceMs> <file> [args…]`; fd 3 status lines `ready`,
`code`, `group`; fd 4 control: `go`, end-of-file = stop; the fixed core-dump wrapper; environment allow-list;
stdout and stderr discarded); `gated-exec.ts`: `startGated(file, args, options)`, `interface SupervisorIdentity {
pgid; token; bootId; startedAtMs }`, `confirmGroupGone(identity, options?): Promise<"empty" | "ambiguous">`;
`forwarder.ts`: `startForwarder(options): Promise<{ port; closed; close() }>`; `class RequesterExecutorTransport
implements RequesterTransport` (`kind = "requester-executor"`, `reserve`, `start`, `collect`) and
`resumeSession(home, callNumber, transport)` (the third argument is the `RequesterExecutorTransport`, as section
4A); in `transport-local.ts` the kind union, `ExecutionRecord.session`, and
`readExecution` accepting the new transport value (it rejects it today).
**Type plumbing, so this branch passes `npm run types` and `npm test` by itself** (section 4A's trial): A1 has
widened the protocol side (`ExecutionTransportKind`). Use that type for `RequesterTransport.kind` and
`ExecutionRecord.transport`; that alone breaks `plan-call.ts:404`, `:411` and `verify.ts:309`, and is cured by
exactly two more one-line edits, which are yours: `CallRecord.execution.transport` at `plan-call.ts:53` and the
`transport` input of `decideVerdict` at `verdict.ts:110` (it calls A2's three-valued `callNonClaims`). Nothing
else in those two files — no new branch of behaviour, no new string, no change for `local` or `witness`; you do
not edit `verify.ts` or any existing test. If your type check shows any other error, report the file.
All shapes you export are in section 4A (C1) and are binding.
**First step:** write the header comment of `tests/requester-remote/fake-executor.mjs` freezing the fake's
arguments, its output files and the `testPausePoint` names (they are an interface for C2 and E1).
Checklist: [E-2] loopback only, one accept; [E-3] sha256 preflight hook, allow-listed environment, output
discarded, core dumps off; [E-4] `attach_sent` fsynced before sending; attempt-neutral refusal → view read → retry
only on `404 session_not_found`, fresh directory / forwarder / supervisor each time, same nonce, at most 3 across
restarts; [E-5] identity durable before the gate; parent death; the recovery check with `cleanup_unconfirmed` on
ambiguity; a fresh supervisor per prove attempt with the directory rename; [E-6] the retention column of 5.5;
[E-10] success = exit 0 + complete output + group empty; every answer validated as design 3.6; ALPN `http/1.1`
only; the 30 s and 10 s thresholds with the user-facing message.
Assume: A1's exports; A2's `callNonClaims` with the third kind; the front's behaviour as design 3 and 4 state it —
use your own scripted `front-double.ts`, not B1's code. Tests: RT-7, RT-8a, RT-9, RT-17 (R), RT-19, RT-20, RT-22 (R), RT-30.
Focused: `npx vitest run tests/runtime tests/requester-remote/requester-executor-transport.test.ts`.

### C2 — Planning, verification, audit, resume; old-transport fix (W2, after C1)

Context: the existing planning and verification code learns the third transport without changing what the two
existing ones do; and the old witness client must treat "a session exists" as final.
Read: requirements E-1, E-4, E-7, E-8, E-11, M-5, D-1; design 5.5 (resume table), 5.6, 6, 8.1; witness-design 6.1
(the resume table this extends).
Files: as section 3 (C2).
Provide (C1 already widened two types without behaviour — `CallRecord.execution.transport` in `plan-call.ts` and
the `transport` input in `verdict.ts`; it did not edit `verify.ts`; all behaviour in these files is yours): `REQUESTER_EXECUTOR_DISCLOSURES` in `plan-call.ts` (design 8.1,
seven lines, verbatim) chosen by `transport.kind`; `plan-call`'s `call_execution` events and request id for the
new kind; `resumeCall` delegating to C1's `resumeSession`; `verify.ts`'s bundle binding for the new kind (local
digest = the Router's attested digest, `delivered_private`); `decideVerdict` / `recordUnverified` passing the new
kind to `callNonClaims`; the audit rule of design 6; `hire.ts:846` passing the mode; `session_exists` in
`TERMINAL_REFUSALS` of `transport-witness.ts`; `testPausePoint` calls at the frozen names.
Checklist: [M-5] every existing test passes unchanged and existing records verify and audit as before; [E-7]
tampered, re-serialized and foreign bundles are not verified; [E-1] no behavioural difference in policy, ledger
order or repurchase rules; [E-11] after `409 session_exists` nothing is posted again, also on resume and after an
execution-view `404`; [D-1] the seven lines printed before signing in this mode.
Assume: A1, A2; C1 merged (`RequesterExecutorTransport`, `resumeSession`, the fake executor's frozen contract).
Tests: RT-8 (the in-process crash cases, each resume row), RT-11, RT-23.
Focused: `npx vitest run tests/requester-remote tests/flow.test.ts tests/ledger-verdict.test.ts`.

### C3 — Toolkit: mode selection and no downgrade (W2, after C1)

Context: the toolkit chooses the mode at setup, records it per task, and must never fall back to the other mode
without the user's explicit, acknowledged choice — at setup or at run time.
Read: requirements C-1, C-2, C-4, C-5, E-9, O-5, T-5a, A-10; design 7 (everything, including the matrix's toolkit
column for the mode rows), 5.1.
Files: as section 3 (C3).
Provide: `PocConfig.executionMode`, `acceptance`; `poc setup` flags `--mode`, `--acknowledge-executor-plaintext`,
`--acceptance`; the description parser reading `modes`, `modesRestricted`, `restricted`, `verifierSessions`
(malformed → unavailable); `transportFor(home)` reading `<home>/mode.json`; `core.ts`'s `modeFor?: () =>
ExecutionMode` dependency writing `mode.json` with `mandate.json`; the child's copy in `child-runner.ts`; the
preflight passed to C1's transport (binary sha256, capabilities, SRS, the mode rule); the supervisor file shipped
by `build.mjs` / `package.json`.
Checklist: [C-1] setup stops when the mode is unavailable unless both flags select witness-executor; non-interactive
exits non-zero and writes nothing; an existing configuration stays byte-identical on any capability failure;
`--acceptance` only for a payer in `restricted.payers`; a configuration without the field keeps witness-executor;
[C-2] before every paid call of a requester-executor home: `mode_unavailable` before any quote when the mode is
omitted, malformed, withdrawn or unreadable — **no code path from such a home to `POST /v1/executions`**; recovery,
verification and audit still run; [E-9] `mode.json` written once, inherited by children, never rewritten; [C-4]
setup prints the 2 GiB requirement and the slow-link statement.
Assume: A1; C1 merged. The zUSDC profile rows of the matrix are CZ1's. Tests: RT-10, RT-12 (inheritance), RT-13
(the toolkit part), RT-25, RT-28 (toolkit decisions for the mode rows, table copied from design 7).
Focused: `npx vitest run tests/requester-remote/requester-executor-toolkit.test.ts tests/requester-remote/toolkit.test.ts tests/requester-mcp.test.ts`.

### ZR0 — Finding on the Coordinator's verify endpoint (W2, Router repository; first)

Context: the requester-side recipient check (Z-16) may only be built if the Coordinator's `POST
/p/<providerId>/exact/verify` can be relied on and its costs are known; this task answers that from source, by
reading only.
Read: requirements Z-16; design 14.9, 14.10, 12 (the not-verified list); in the Router repository
`docs/private-subetha-exact-design.md` and `src/adapters/inbound/subetha-exact*.ts`; the protocol source the
coordinator names for the Coordinator and the zUSDC token contract (read-only; if it is not available to you, say
so — do not guess).
File: `docs/private-subetha-exact-verify-finding.md` in the Router repository (new), no local absolute paths.
Answer, each with the source line: needs no token? `isValid: true` exactly for an open order of that provider id?
the answer for an unknown and for another tenant's recipient; **side effects** of a verify call on the order, on
rate or per-source counters, on a later settle of the same authorization; **who can submit the signed
authorization** (`transferWithAuthorization` by any holder, or `receiveWithAuthorization` by the payee only);
whether verify stores the authorization; whether settle requires the Router's bind; one request / answer pair from
the fixture Coordinator (`tests/fixtures/subetha-exact-facilitator.ts`) as the shape to freeze.
Conclude with exactly one of: **"rely on it"** (CZ3 is built) or **"do not rely on it"** (Z-16 is dropped; D-6
applies), and the reasons. Do not: call any hosted endpoint; change code. Acceptance: the document; the
coordinator's review of its sources.

### ZR1, ZR2, ZR3 — Router: private purchase paid through `subetha-exact` (W2, Router repository)

Context: the witness Router must accept zUSDC for a private purchase through its existing `subetha-exact` rail;
the detailed design is the Router's own note, summarised in design 14.2.
**That repository's rules (its `AGENTS.md` and `CLAUDE.md`), which bind the writer:** answer in English; one
controller, one dedicated worktree and branch (`task/private-subetha-exact`), one writer — check `git status
--short --branch` and `git worktree list` first and never edit another worktree; the writer does not launch
workers, update the controller's state, commit or push; no push, deployment, paid API, wallet or key access,
faucet, signing or broadcasting; never copy or vendor the official `@zerc20/sdk` or BUSL source; preserve explicit
approval, exact offer / route / amount / network binding, verify-before-settle, at-most-once and durable unknown
outcomes — no blind payment retries; public artifacts in `docs/`, no local absolute paths or raw logs; run the
product tests after implementation (`npm run types`, `npm test`); an independent review precedes any merge, and
the merge is the owner's.
Read: requirements Z-1…Z-5, T-17; design 14.1, 14.2; the Router's `docs/private-subetha-exact-design.md` (all).
- **ZR1** — the `src/` changes of design 14.2's table: the rail accepted on a private dynamic profile (default off,
  private-only, cap 20,000, Coordinator settings required); the adapter built for it; the payer recorded on the
  settle row; `eventId` required before issuance; `createOffer` errors mapped to a quote refusal; release before
  the issuance reservation; the completion report; no recipient in the listing. **Also deliver**, as a file for
  task CZ1: one private zUSDC quote recorded from the fixture Coordinator (no secret in it).
- **ZR2** — the tests listed in design 14.2 (config cases; happy path; replay; wrong recipient, amount, asset;
  expired order; Coordinator down at quote, verify, bind or reconcile; release refused or unknown; missing
  `eventId`; the same payment across the two entries; a non-private quote; the listing). The whole existing suite
  passes unchanged.
- **ZR3** — `tools/private-payer.ts` treats a zUSDC offer on 84532 as a signed x402 inbound; the note and the
  deployment document updated (settings by name, the witness Provider, the limits of Z-15); the pull request text.
Do not: touch the Coordinator; read or place any token; use funds; change behaviour without such a profile.
Acceptance: `npm run types` and the full `npm test` in the Router repository; ZT-1.

### CZ1 — Requester zUSDC: asset, pins, catalogue, setup (W3, after C2 and C3)

Context: the requester may pay in zUSDC; it can no longer pin one recipient, so everything else is pinned and the
remaining trust is disclosed.
Read: requirements Z-6…Z-10, D-6, O-5, T-18; design 14.3, 14.4, 14.6, 7 (the matrix's restricted-profile rows),
3.7 (units).
Files: as section 3 (CZ1). Fixture: ZR1's recorded quote, saved as `tests/requester-remote/fixtures/zusdc-quote.json`.
**Shapes: section 4A (A2 for what you consume, CZ1 for what you export) — binding; this brief does not restate
them.** Provide: `InboundPin` and `checkInboundPin` in `policy.ts` with the refusal codes of design
14.3; `routerFromAccess`'s pin argument taking `InboundPin` and checking it before the key is read;
`PocConfig.inboundAsset`; `poc setup --inbound usdc|zusdc`; mandates built with the chosen asset; the catalogue's
`inbound` entries parsed and the Router profile chosen by asset; the two zUSDC disclosure lines (14.6) added in
`plan-call.ts`.
**The `inboundPayment` record, end to end (you own the whole path; CZ3 later only produces other values of
`recipientCheck`).** Names as section 4A: the mandate's existing `inbound.asset` stays the token address; the
discriminator comes from `inboundAssetOf(mandate.inbound)`; the per-call record is `inboundPayment`.
1. configuration → dependencies: `packages/toolkit/src/config.ts` (`inboundAsset`), `setup.ts` / `cli.ts`
   (`--inbound`), `witness-client.ts` (the catalogue's `inbound` entries), `mcp.ts` (builds the `InboundPin` and the
   mandate's `inbound: { network, asset: <address> }`, and leaves `PlanCallDeps.recipientCheck` unset — not
   configured);
2. call: `plan-call.ts` — `PlanCallDeps.recipientCheck` (declared here, unused until CZ3);
   `CallRecord.inboundPayment` written with `asset: "zusdc"`, the quote's recipient and `recipientCheck:
   "not_configured"` for a zUSDC call; absent for USDC;
3. ledger: `ledger.ts` — the `call_purchase` line gains the optional `inboundPayment` (and the type admits the
   outcome `not_released`, used by CZ3);
4. verification: `verify.ts` — `verifyLocked` and `recordUnverified` read `call.inboundPayment` and pass it to
   `decideVerdict`; `verdict.ts` — `decideVerdict`'s input gains `inboundPayment`, the verdict carries it under the
   same name, and `nonClaims` = `callNonClaims(transport, inboundPayment)` (A2);
5. task verdict and audit: `task-verdict.ts` and `hire.ts:846` pass `inboundAsset` to `taskNonClaims`; `audit.ts`
   checks that `call.json`'s, the ledger's and the verdict's `inboundPayment` agree.
Reports and MCP answers are CZ2's.
Checklist: [Z-6] every row of 14.3, the lifetime bound through A2's `zusdcRemainingLifetimeMs` at the policy check
**and** at the signer; [Z-7] the offer's recipient must equal the quote's, and nothing is compared to a pinned
recipient for zUSDC; USDC's pinned-recipient check unchanged; [Z-9] opt-in only, offered only when advertised, old
configurations read as USDC, a task never changes asset; a vanished zUSDC entry refuses the call
(`inbound_asset_unavailable`), never USDC instead; [O-5] a `restricted` entry needs `--acceptance` and the own
payer in `restricted.payers` (`profile_restricted` before any quote); [Z-10] the 0.1.2 reader's fields untouched.
Assume: A2 (`InboundPin`, `UsdcPin`, `ZUSDC_PIN`, `inboundAssetOf`, the lifetime helpers, `InboundRecord`,
`RecipientCheck`, `Verdict.inboundPayment`, the two-argument `callNonClaims`); C2 and C3 merged.
Tests: ZT-2, ZT-3, ZT-4a (setup and configuration; the catalogue; the old reader — **not** `create_mandate`'s
refusal, which is CZ2's ZT-4b), RT-28 (toolkit decisions for the profile rows), and `zusdc-plumbing.test.ts`: a
zUSDC call's `inboundPayment` is identical in `call.json`, the ledger line and the verdict, the verdict's non-claims are
the zUSDC ones, and a USDC call's three records are byte-identical to today's.
Focused: `npx vitest run tests/policy.test.ts tests/requester-remote/zusdc-pin.test.ts tests/requester-remote/zusdc-toolkit.test.ts tests/requester-remote/zusdc-plumbing.test.ts tests/ledger-verdict.test.ts`.

### CZ2 — Texts by asset (W3, after CZ1)

Context: every place that says "test USDC" for the requester's own records must name the asset actually paid.
Read: requirements Z-11, Z-12, T-20; design 14.5 (the table of places; "stays" rows are not to be changed).
Files: as section 3 (CZ2).
Checklist: amounts, symbols and explorer links in `report.ts`, `task-report.ts` and the MCP answers of `core.ts`
come from A2's `inboundAssetOf(mandate.inbound)`; the per-order recipient is shown for a zUSDC payment;
`create_mandate` refuses an API whose profile does not accept the mandate's asset; a USDC task's report, task
report and answers are **byte-identical** to today's golden outputs; `agents/requester-mcp/src/server.ts`, `live/**`
and `demo/**` are not touched.
Assume: A2; CZ1 merged (`CallRecord.inboundPayment`, the ledger's and the verdict's `inboundPayment`, the catalogue's `inbound`
entries as the toolkit parses them). Tests: ZT-5, ZT-4b (`create_mandate` refuses an API whose profile does not
accept the mandate's asset, and never substitutes USDC).
Focused: `npx vitest run tests/report.test.ts tests/requester-remote/zusdc-texts.test.ts tests/requester-mcp.test.ts`.

### CZ3 — Recipient check through the Coordinator (W3, after CZ2; only if ZR0 concluded "rely on it")

Context: before releasing a signed zUSDC authorization to the Router, the requester asks the Coordinator whether
the recipient is an open order of the pinned Provider; the check has a disclosed cost.
Read: requirements Z-16, A-12, D-6; design 14.9 in full (flow, exposure, strings), 14.10; ZR0's finding.
Files: as section 3 (CZ3).
Provide: `checkRecipient(input: { coordinator: { origin; providerId }; credential; offer; fetch?; now? }):
Promise<"coordinator_verified" | "refused" | "unavailable">` (5 s for the whole exchange, one attempt, no
redirects, 4 KiB, no credential of the requester's, the request shape frozen from ZR0's pair);
`PocConfig.coordinator` (`config.ts`); the pinned origin in `pins.ts`; `witness-client.ts` reading the catalogue
entry's `coordinator`; `setup.ts` / `cli.ts` recording the provider id and refusing another origin; **`mcp.ts`**
assembling `PlanCallDeps.recipientCheck` from the configuration (bound to the pinned origin and provider id) and
making the **run-time Provider-substitution check**: a description whose provider id differs from the recorded one
stops `poc mcp` / `poc serve` until setup is run again; the call in `plan-call.ts` between `call_signed` and the
purchase, setting `CallRecord.inboundPayment.recipientCheck` to the result and, when not released, appending the ledger
outcome `not_released` with its reason. **You do not edit `verify.ts`, `verdict.ts` or the reports**: CZ1 already
carries `inboundPayment.recipientCheck` from `call.json` into the ledger line and the verdict, A2 already holds the
verified-check variant of the non-claim, and CZ2's reports print whatever value is recorded — if any of these does
not show your value, report it instead of patching those files.
Checklist: [Z-16] only HTTP 200 with boolean `isValid === true` releases; everything else is not released, the
Router receives nothing, the reservation stays charged as spent-or-unknown, **"not paid" is never recorded after
the authorization was sent**, no repurchase; before signing the wording is "will be asked"; a changed provider id
stops `poc mcp` until setup; not configured → `not_configured` and D-6's lines.
Assume: A2; CZ1 and CZ2 merged. Tests: ZT-9, ZT-9a, ZT-10.
Focused: `npx vitest run tests/requester-remote/zusdc-recipient-check.test.ts tests/requester-remote/zusdc-pin.test.ts`.

### D1 — Disclosure texts, README, toolkit README, `/hire` label (W3)

Context: what the product says must be exactly what the design's strings and the stage of availability allow.
Read: requirements section 0, 2, D-1…D-7, C-3, Z-12; design 8.3–8.5, 14.6, 14.9 (strings), 7 (the default and the
flags a README must name).
Files: as section 3 (D1).
Checklist: README "What this does and does not prove" split by mode, with the who-sees-what facts of requirements
section 2 and the zUSDC paragraph (D-6, D-7); `docs/ARCHITECTURE.md`: design 1's sequence, the front, the
forwarder, the two inbound assets; the toolkit README: the default mode and `--mode`, `--inbound`, `--acceptance`,
the cost (about 4.2 s and 1.5 GiB on an Apple-silicon Mac; 2 GiB free), the slow-link statement, "paid but not
verified"; `/hire`: the `mode` disclosure (design 8.4, verbatim) and the mode label per hire, the page keeps
"test USDC"; `specs/README.md`: rows for the three documents; the stage line (design 8.4) for the mode and for
zUSDC reads "built and locally tested; not enabled on the public witness" — later stages are changed by S, not here
and not by the rollout tasks.
Do not: describe the next increment as existing; change any other string of `live/src/hire.ts`.
Assume: A2's exports (to quote). Tests: the page's strings equal design 8.4; a forbidden-phrase test over the
README, `docs/**`, the toolkit README and the page assets that **allows quoted negations and non-claims**; a
stage-line test. Focused: `npx vitest run tests/hire-page tests/live-server.test.ts`.

### B3 — Caddy v2.11.9 checks (W3)

Context: the spike used a stand-in proxy; before any rollout it must be shown that the host's Caddy version
carries the stream. Nothing on the host is changed by this task.
Read: requirements O-5, appendix A; design 4.1, 11.
File: `evidence/requester-executor-b3-caddy.md` (new).
Do: with a local Caddy v2.11.9 using the host's `servers` options and B4's site block, and B1's front behind it:
the non-WebSocket Upgrade passes and the first bytes are flushed at once; a stream with idle gaps runs past 10 s
and up to 180 s; a config reload with a stream attached. (The pinned real binary's full session through Caddy
was moved to E2/F1 by the coordinator on 2026-12-05: B3 was run on the demo host against an isolated Caddy with
the test harness's gateway and a Verifier double.) Read-only facts about the host's own Caddy (version, options) are obtained by
the coordinator, not by the writer.
Result: pass, or the failing check and the switch to the WebSocket fallback (which becomes new tasks for B and C).
**Never cut; gates F1.** Acceptance: the written result with the commands and observed outcomes.

### E1 — Integration on doubles; crash matrix (W4)

Context: the pieces of B and C are put together for the first time and killed at every boundary.
Read: requirements A-3, A-9, M-3, M-4, E-4…E-6, C-5; design 10 (RT-8, RT-12, RT-13, RT-22, RT-26), 5.5; the header
of `tests/requester-remote/fake-executor.mjs` (the frozen pause points); `tests/integration/delegated-kill.test.ts`
as the pattern.
Files: as section 3 (E1).
Provide: `startWorld(options?)` = the real `WitnessGateway` with the front on a loopback listener, the `FactsDouble`
and Router double (imported, not edited), a counting Verifier double, the real transport, forwarder and gated
supervisor with the fake executor; counters for payments signed, purchases, Verifier accepts, bytes to the
Verifier and binary starts, **all outside the code under test**.
Checklist: one verified call end to end; RT-8 with real SIGKILLs of the requester process at every frozen point,
asserting the resume table, the retention column and that no process of the dead instance survives; RT-12
(a delegated child call in this mode; a lost child session stays charged); RT-13 (the whole existing suite; the
0.1.2 description reader); RT-22 end to end (replay after publication); RT-26 end to end (flag off during a
session, restart, re-enable).
Do not: patch a defect in B's or C's files — report it. Assume: B2, C2, C3 merged.
Focused: `npx vitest run tests/integration/requester-executor-e2e.test.ts tests/integration/requester-executor-kill.test.ts`.

### E2 — Local real-binary end to end (W4)

Context: the same path with the real `delivery` binary and, if it can be composed, a real local Router from the
Router repository's own fixtures; no funds.
Read: requirements A-1, O-5 (what a partly met A-1 permits); design 10.1 in full; requirements appendix A (the
spike's cases to re-create).
Files: as section 3 (E2).
Checklist: first establish whether the Router's fixture child runs with the facts port and a proxy profile
together and whether this repository's client accepts its quote — report the answer before building further; then
RT-14 with marker strings in payload and header found in no file or log of the front or the gateway; the spike's
relays, drop-at-N-bytes, throttling and FIN-versus-destroy re-created in `requester-executor-relays.ts`. If the
composition needs a change in the Router's fixture, report it — do not change the Router. **If only the fallback
of design 10.1 is possible, the test's name and its report say "partly met (no Router)"**, never "passed" alone.
The test is skipped, and reported as skipped, without the Router checkout (named by `SUBETHA_ROUTER_CHECKOUT`),
the binary and the SRS.
Assume: B2, C2, C3 merged. Focused: `npx vitest run tests/integration/requester-executor-local-real.test.ts`.

### E3 — zUSDC on doubles; combinations; matrix agreement (W4, after E1)

Context: both modes with both assets, and the client's and the server's restriction decisions compared cell by
cell.
Read: requirements A-6 (a), A-8, O-5, C-5; design 14.7 (ZT-6), 10 (RT-27, RT-28), 7 (the matrix).
Files: as section 3 (E3).
Checklist: ZT-6: one zUSDC call in each execution mode with a Router double issuing a per-order address, and a
delegated child under a zUSDC root; RT-27: the four combinations each end verified; RT-28: for every cell of
design 7's matrix (copied as one table) the toolkit's pre-quote decision and the server's answer are both
asserted and agree; with CZ3 built, one zUSDC call recording `coordinator_verified` against a stand-in
Coordinator.
Assume: E1's harness; CZ2 (and CZ3) merged. Focused: `npx vitest run tests/integration/zusdc-e2e.test.ts tests/integration/requester-executor-matrix.test.ts`.

### F1, F2, S, ZL, ZF — Rollout (W6; each step needs the owner's action named in section 7)

Context: these are the only tasks that touch hosted systems and funds; they are run by the coordinator with the
owner's go-ahead per step, never by a parallel writer on its own.
Read: requirements O-5 (stages), A-2, A-6 (b), A-7, A-9, Z-13…Z-15, section 9.3; design 11, 14.8; `live/DEPLOY.md`
as B4 left it.
- **F1** (OA-1): deploy at `0`; add the Caddy matcher; repeat B3's checks on the host's own Caddy; set `restricted`
  with a dedicated acceptance payer; RT-15 (USDC, toolkit set up with `--acceptance`), RT-2's real cases, RT-26
  once (flag off during a session, restart, re-enable); write `evidence/requester-executor-f1-a2.md` (only that
  file). If RT-14 was only partly met, the evidence states that A-2 has now shown the missing part.
- **F2** (OA-1 for the flag, OA-6 for the release): set `1`; the toolkit release that makes requester-executor the
  default (version in `pins.ts` and the toolkit's `package.json`); `evidence/requester-executor-f2-availability.md`.
  Publication and merges are the owner's.
- **S** (the coordinator; the only task that edits the stage lines): after F1 is approved, after F2, and after ZF,
  one run each, never two at once — the stage line of `README.md`, `packages/toolkit/README.md` and
  `docs/ARCHITECTURE.md` is set to the wording of design 8.4 that the newest approved evidence supports, for the
  mode and for zUSDC separately. No rollout task edits those files.
- **ZL** (OA-4, OA-5): a local Router with the rail on against the real testnet Coordinator, the Router's payer
  tool, then this repository's requester (ZT-7, `tests/integration/zusdc-local-real.test.ts`);
  `evidence/zusdc-zl-local.md` with the order released and completed; no token value in any output.
- **ZF** (OA-2, OA-3, OA-5): the zUSDC rollout of design 14.8 on the witness Router (drain first), the limits of
  Z-15 set and recorded, the catalogue entries marked restricted, the residual purchase exposure written down; one
  paid hire in zUSDC in requester-executor mode (ZT-8), with `coordinator_verified` if CZ3 was built;
  `evidence/zusdc-zf-a7.md` (only that file); then the asset's public availability (its stage line is S's).
Acceptance: the evidence files; A-2, A-9, A-6 (b), A-7 recorded.

## 6. Review gate (every ★)

The coordinator commits the writer's work on the task branch and asks the independent reviewer (Codex CLI,
`gpt-6-astra`, read-only), with the actual diff and the three spec documents:

1. **Conformance**: does the diff implement exactly the requirement ids and design sections the task table cites —
   nothing missing, nothing beyond its files?
2. **The task's failure modes**, probed specifically:

| Task | The reviewer probes |
|---|---|
| A1 | A vector that the prose forbids but the parser accepts (and the reverse); precedence pairs; units; throwing on hostile JSON; the two decisions against the early draft |
| A2 | Any changed existing string or output; the seconds / milliseconds boundary |
| B1 | Any path on which a byte, a dial or capacity precedes authentication and the claim; a claim released; capacity leaked on an exit; a cancelled request that still claims; a false `session_not_found`; a secret or payload in a log |
| B2 | A cell of the matrix the server answers differently; published limits that differ from enforced ones; restriction applied to retrieval or before authentication; rollback losing a claim |
| B4 | A secret or a real identity in a file; a route wider than the one path; the old catalogue reader broken |
| C1 | A retry without an authoritative "no claim"; the binary started before identity is durable or after a non-`101`; a signal sent on an ambiguous identity; plaintext kept outside the retention rule; inherited environment or kept output; a listener not on loopback |
| C2 | Any change of behaviour for the two existing transports; a repurchase path; a bundle verified without the digest binding; the old transport retrying after `session_exists` |
| C3 | Any fallback to witness-executor without both flags; a configuration rewritten on failure; a path from a requester-executor home to `POST /v1/executions`; `mode.json` rewritten |
| ZR0 | Conclusions without a source line; anything inferred presented as verified |
| ZR1–ZR3 | Behaviour changed without such a profile; an issuance without the payment identity; a retry of an unknown outcome; a token or address of a person in tests or docs |
| CZ1 | A zUSDC signature possible with any pin row violated; a comparison across units; USDC used when zUSDC was chosen; the recipient compared to a pin (or not compared to the quote) |
| CZ2 | A USDC golden output that changed; a zUSDC amount labelled USDC |
| CZ3 | Release on anything but `isValid === true`; "not paid" recorded after the authorization was sent; "was confirmed" before the check; a credential of the requester's in the request |
| D1 | A forbidden phrase; a string differing from the design; a stage claimed that is not recorded |
| B3 | A check asserted without its observed outcome |
| E1–E3 | Counters inside the code under test; kills that are exceptions, not processes; a skipped test reported as passed; "partly met" reported as met |
| F tasks | An enabled stage without its preconditions recorded; a token value anywhere; a paid run outside the stated funds |

3. **Verdict**: APPROVE, or REQUEST_CHANGES with findings. **A task is merged only after APPROVE.** Findings are
   fixed by the same writer in the same worktree; the fix is reviewed again (the changed part and anything it
   touches, not the whole increment). Review outputs are kept under `specs/reviews/requester-executor-<task>-*`.

G (W5) is the same reviewer on the whole diff of both repositories against all three documents, after E.

## 7. Owner actions (W6 and the human-sensitive steps)

| Id | Action | Tasks waiting |
|---|---|---|
| OA-1 | Approve each change to the demo host for the mode: the Caddy route, the flag (`restricted`, later `1`), the service restart | F1, F2 |
| OA-2 | Register the dedicated witness Provider (`router-witness`) and its settle caller on the Coordinator; place its token file (0600) on the demo host; never the main token | ZF |
| OA-3 | Approve the Router build with ZR1–ZR3 on the witness Router: merge the Router pull request, drain, the profile and settings, restart | ZF |
| OA-4 | Name the Provider token file on the local machine that may be used for the local run (file name only) | ZL |
| OA-5 | Fund the paying keys with test zUSDC on Base Sepolia (test ETH for three transactions; mint → approve → wrap) | ZL, ZF |
| OA-6 | Merge the pull requests in both repositories; npm publication of the toolkit release | F2, release |

Never done by an agent without the owner's explicit go-ahead: any change on the demo host; Caddy or DNS changes;
placing or reading a facilitator token (file names only; values never printed, logged or committed); registering a
Provider; minting, approving, wrapping or moving funds; npm publication; merges in either repository.

## 8. Risks, never-cut list, cut order

**Risks**

| Risk | Effect | Handling |
|---|---|---|
| Caddy v2.11.9 does not carry the raw Upgrade, or cuts it at 10 s | The chosen wire cannot ship | B3 early in W3; the WebSocket fallback (proven in the spike with a stand-in) becomes new B and C tasks |
| The Router's fixture child cannot be composed with the front locally | A-1 only partly met | Design 10.1's stated fallback; public availability then needs A-2 to show the rest |
| ZR0 concludes "do not rely on it" | No recipient check | Z-16 dropped by its own fallback; D-6 applies; CZ3 not built |
| The recipient check exposes the signed authorization | A failed check leaves the payment outcome unknown | Disclosed before signing; 150 s lifetime bound; the Coordinator-signed statement is the next increment |
| Process containment differs between macOS and Linux (`ps`, core-dump limit) | E-5 / E-3 not shown on a platform | RT-8a and RT-30 on both; a platform without them is unsupported for the mode |
| Shared files (`plan-call.ts`, toolkit, `gateway.ts`, `core.ts`) | Merge conflicts, hidden regressions | The order of section 3; one writer at a time per file; golden outputs for USDC |
| The early lane A draft diverges from the approved design | Wrong contract frozen | A1's first duty is the reconciliation of section 9; RT-1's vectors come from the design, not from the draft |
| Slow links | Paid, not verified | Disclosed (C-4, D-1); the 30 s threshold; no link estimation |
| Owner-gated steps (Provider, funds, host) | W6 waits | Everything before W6 needs none of them |
| Estimates | The 101 hours are optimistic | No date is attached; nothing on the never-cut list is traded for time |

**Never cut:** B3; the session-state read (F-1); authentication before the dial (F-2); the single claim and its
exclusion with executions (M-3, F-4); the facts-only target (F-3); atomic capacity, bounded authentication and the
deadline re-checks (F-6, F-4); the loopback-only endpoint (E-2); no downgrade without consent (C-1, C-2); "never
re-run" and the authoritative read before a retry (E-4); containment (E-5); retention (E-6); the binary check and
its launch rules (E-3); the disclosures (D-1…D-7); no regression of the default path (M-5); the stages of O-5; and,
whenever zUSDC ships, Z-2, Z-3, Z-6, Z-7's disclosure, Z-13 and — if Z-16 ships — its exposure disclosure.

**Cut order (an ordering of value, not a schedule).** Already out: `/hire` in the new mode or on zUSDC. If scope
must shrink for any reason, least valuable first: the session-payload cross-check (design 5.6, RE-8) → Linux arm64
as a verified requester platform → CZ3 (Z-16; D-6 then applies) → F2 (stay in restricted acceptance) → F1 (ship
switched off, described as built and locally tested) → and only after all of that, zUSDC inbound, in the order ZF
→ ZL → E3's zUSDC part → CZ2 → CZ1 → ZR.

**Enabling rule, by the stages of O-5.** Restricted acceptance of the mode needs: B3 passed (raw Upgrade or the
fallback); RT-4, RT-8, RT-8a, RT-16, RT-22, RT-24, RT-25, RT-26, RT-28 and RT-29 green; RT-14 passed or explicitly
recorded as partly met; G approved; OA-1. Public availability and the default-making release need A-2 recorded in
addition and, where RT-14 was only partly met, A-2 having shown the part it lacked. For zUSDC: restricted needs
ZT-1, ZT-2 and ZT-3 green and OA-2, OA-3, OA-5; public availability needs A-7.

## 9. W0: what exists before W1

- **B0, the transport spike** (2026-12-05): pass with conditions; facts in requirements appendix A; each condition
  mapped to its design section in design 13. Its scripts are outside the repository; E2 re-creates the harness.
- **The early lane A draft**: `packages/protocol/src/verifier-session.ts`, `tests/verifier-session-protocol.test.ts`
  and small edits in `packages/protocol/src/{witness,types,index}.ts`, uncommitted in the increment's main
  worktree, written before the phases were gated. **It is not accepted work.** The coordinator hands it to A1 (and
  the `types.ts` part to A2) as a starting point. **A1 reconciles it with design revision 6**, which is the
  authority wherever they differ. Known differences to resolve:
  1. the draft's view parser requires `bytes` for state `attached`; the design forbids them (counts only in
     terminal states, and never for `interrupted`) — design 3.5;
  2. unknown route versus malformed request: an unknown route under the prefix is `404 not_found`, a malformed
     request to the known route is `400 session_request_invalid` — design 3.5, 3.6 (the draft's `404` for an
     invalid route stands; the id pattern is the route's);
  3. the stricter rules the draft introduced are **adopted** as the contract with matching front behaviour:
     `retryAfterMs` 1…60,000 on `429` only; terminal timestamps and `end` exactly in terminal states; the state /
     reason combinations; monotonic times; byte counts ≤ 8 MiB counting forwarded bytes only; bounds before
     parsing; the scoped "never throws" — design 3.5;
  4. additions the draft lacks: the rejection precedence and response validation of design 3.6
     (`classifySessionRequest`), the unit table of 3.7, the attempt-neutral / terminal / claim-consumed sets of
     3.4, `claim_lapsed`, the constants `MIN_CREDENTIAL_REMAINING_MS` and `MAX_SESSION_BUFFERED_BYTES`, and the
     extra vectors of 3.5.
  The draft review's two findings that are not protocol-file matters are assigned elsewhere: the retry rule
  (an authoritative "no claim" read before any retry) to **C1**; `session_exists` as a terminal refusal of the old
  transport (`agents/requester/src/transport-witness.ts`) to **C2**.

## 10. Execution record

(One row per task as it completes; a re-review adds a round, not a row.)

| Task | Branch | Commit | Review rounds | Outcome | Notes (decisions, deviations reported) |
|---|---|---|---|---|---|
| B0 | — | — (scripts outside the repository) | — | Pass with conditions, 2026-12-05 | Requirements appendix A; design 13 |
| Phase 1 (requirements) | `task/requester-executor` | `e2cf17c` | 3 | APPROVE at revision 3 | Z-16, A-12, ZD-5 added afterwards with the design |
| Phase 2 (design) | `task/requester-executor` | `dfd34e7` | 3 | APPROVE at revision 6 | Touch-ups with this document: RT-26, RT-28 prose; 3.7 `returnBundleBy` |
| Phase 3 (tasks) | `task/requester-executor` | `d51699b` | 4 | APPROVE | Names-only renames in the design (and the USDC pin's `network` generalised to `string`, a type generalisation, not a rename) |
| A1 | `task/requester-executor` | (this commit) | 1 | APPROVE | See "Wave 1 carry-overs" below |
| A2 | `task/requester-executor` | (this commit) | 1 | APPROVE | See "Wave 1 carry-overs" below |
| B4 | `task/requester-executor` (written in a separate worktree, copied in after approval) | (this commit) | 4 | APPROVE | The runbook depends on B2's pause file (specified, pending). Caddy syntax not run through a real Caddy (B3). Full suite: one known load-dependent timeout in `tests/hire-page/delegated-hire.test.ts`, passes alone |
| B1 | `task/requester-executor` (written in a separate worktree, copied in after approval) | (this commit) | 2 | APPROVE | See "Wave 2 carry-overs" below |
| B2 | `task/requester-executor` (written in a separate worktree, copied in after approval) | (this commit) | 2 | APPROVE | See "Wave 2 carry-overs", B2 part. Full suite on the integrated tree: 1371 passed, 1 skipped, 1 failed (the known load-dependent timeout in `tests/hire-page/delegated-hire.test.ts`; 39 of 39 alone) |
| C1 | `task/requester-executor` (written in a separate worktree, copied in after approval) | (this commit) | 4 | APPROVE | See "From C1" below |
| C2 | `task/requester-executor` (written in a separate worktree, copied in after approval) | (this commit) | 5 | APPROVE | See "From C2" below. Full suite on the integrated tree: 2435 passed, 1 skipped. One of the writer's four focused runs failed 12 tests at 5 s process start-up limits while another worktree was generating load; not reproduced |
| C3 | `task/requester-executor` (written in a separate worktree, copied in after approval) | (this commit) | 3 | APPROVE | See "From C3" below. Full suite on the integrated tree: 1769 passed, 1 skipped, 1 failed under load (`tests/live-mcp.test.ts`, passes alone) |
| ZR0 | (Router) | | | | conclusion: rely on it / do not rely on it |
| ZR1 | (Router) | | | | |
| ZR2 | (Router) | | | | |
| ZR3 | (Router) | | | | pull request: |
| CZ1 | `task/requester-executor` (written in a separate worktree, copied in after approval) | (this commit) | 3 | APPROVE | See "From CZ1" below. The coordinator extended the ownership to one guard in `hire.ts` (`#interrupted`) |
| CZ2 | | | | | |
| CZ3 | | | | | built / dropped (ZR0) |
| D1 | `task/requester-executor` (written by an Opus writer in a separate worktree, copied in after approval) | (this commit) | 6 | APPROVE | See "From D1" below. The coordinator extended the ownership to two Verifier texts of the page and to the spec passages amended |
| B3 | | | | | raw Upgrade / WebSocket fallback |
| E1 | `task/requester-executor` (written by an Opus writer in a separate worktree, copied in after approval) | (this commit) | 2 | APPROVE | See "From E1" below. The writer's full suite: 2474 passed, 1 skipped; the two E1 files on the integrated tree: 39 passed |
| E2 | | | | | RT-14: passed / partly met (no Router) |
| E3 | | | | | |
| G | | | | | |
| F1 | | | | | A-2: |
| S (after F1 / F2 / ZF) | | | | | stage lines now read: |
| F2 | | | | | |
| ZL | | | | | A-6 (b): |
| ZF | | | | | A-7: |

### Wave 1 carry-overs (binding for the tasks named)

From the wave 1 gate review (`specs/reviews/requester-executor-w1-review1.md`) and the writer's report. Where these
differ from section 4A, these win, because they describe the committed code.

- **4A amendment, B1.** `classifySessionRequest(method, path, rawHeaders, headLength, allowedHosts?)` has an optional
  fifth argument. B1 must pass the allowed hosts (or check the host itself BEFORE classifying): omitting it skips
  precedence step 1 of design 3.6.
- **C1: response size.** `sessionResponseHeadValid` checks the serialized header fields only (not the status line or the
  terminating blank line). C1 enforces the complete incoming-head limit of design 3.5 (8 KiB) on the wire and caps body
  accumulation (16 KiB) BEFORE calling `parseSessionJson`; add a wire-boundary test.
- **C1: retries.** No export authorises an immediate retry. "Attempt-neutral" means "read the session view first";
  only an authoritative view read answering `404 session_not_found` permits a retry. `session_exists` is terminal.
  C1 keeps that state itself.
- **CZ1: lifetime.** Use `zusdcAuthorizationLifetimeOk` (the whole validated 10–150 s check), never
  `zusdcRemainingLifetimeMs` alone, at the policy check AND immediately before signing. The offer in
  `tests/inbound-asset.test.ts` is synthetic: CZ1 adds the recorded ZR1 quote and freezes the real nonce encoding.
- **Helpers beyond 4A (accepted by the review as composing the same validators).** `decodeSessionRequestDetailed`,
  `readSessionAnswer` (rejects a `session_exists` view naming another payment id or origin; a different nonce or
  digest there is accepted and remains terminal), `parseSessionJson`, `sessionJsonWithinBounds`,
  `sessionResponseHeadValid`, `sessionViewIsOwn`, `sessionErrorHeaders`, `sessionViewBody`, `sessionPath`, the
  request-header builders, `ZUSDC_VERIFIED_RECIPIENT_NON_CLAIM`, `ZUSDC_VERIFIED_NON_CLAIMS`,
  `zusdcAuthorizationLifetimeOk`. B1 and C1 use these rather than re-implementing the rules.
- **Decisions recorded in the module header of `packages/protocol/src/verifier-session.ts`** (nine) are part of the
  contract: read them before writing B1 or C1.

### Wave 2 carry-overs (binding for the tasks named)

From B1 (reviews `specs/reviews/requester-executor-b1-review{1,2}.md`). Where these differ from the design or 4A,
these win, because they describe the committed code.

- **Design 4.2 amended: the client socket IS read before the 101.** The front watches it from the end of the header
  block to the 101: a close or FIN cancels the admission; **any byte sent before the 101 is answered
  `400 session_request_invalid` and the attach is cancelled**. The requester sends nothing after the request head
  until it has read the 101 (C1).
- **F-5 amended** to 256 KiB retained per direction (requirements F-5, design 4.3). The protocol constant
  `MAX_SESSION_BUFFERED_BYTES` (64 KiB) is only the basis of the 32 KiB high-water marks. **B2** publishes the
  buffering limit from `MAX_SESSION_RETAINED_BYTES` (`witness/src/verifier-front.ts`); `relaySession` returns
  `{ retained() }` for RT-5.
- **Stores fail closed.** `SessionStore.read` and `ExecutionStore.read` (`witness/src/store.ts`, changed by B1 by
  coordinator decision) answer "absent" only on ENOENT with the directory listable; otherwise they throw: attach
  `503 mode_off`, `POST /v1/executions` `503 admission_off` (also for an execution record that does not parse; was
  500), reads `500 internal`. Not a protection against external replacement of the storage directory.
- **4A additions:** `GatewayConfig.requesterExecutor` / `verifierSessions` and `GatewayDeps.sessions` are optional
  (defaults off / 2 / `<data>/sessions`); `AttachSessionInput.receivedAt?` carries the authentication budget's start;
  the exported sentinel `ATTACH_DESTROYED`; `gateway.sessionLoad` gives `{ pending, sessions }`; the stage seam is
  `setRequesterExecutor(on)` and step 6 of `#claimSession`; `main.ts` accepts only `0|1` for
  `WITNESS_REQUESTER_EXECUTOR` until B2. `POST /v1/executions` answers `409 session_exists` with `view` when a
  session record exists. An upgrade request to a non-session path on the witness listener gets `404 not_found`.
- **Left to B2:** the idle timer, a deployment's lower byte cap, `describe()`, RT-5, the pause file.
- **Not shown by B1:** a real TCP handshake that hangs (the hanging dial uses an unconnected socket through the
  seam); a session longer than Node's 30 s request timeout inside the suite; Linux; Caddy (B3). **E1/F1** cover the
  long session and the host.
- **For E1/E3:** `tests/witness/front-harness.ts` exports `FrontHarness`, `VerifierDouble`, `rawRequest`,
  `startDaemon` (a real gateway process with pause points).

From B2 (reviews `specs/reviews/requester-executor-b2-review{1,2}.md`):

- **As built** (see the amended B2 brief): stages by `WITNESS_REQUESTER_EXECUTOR` (`0` / `restricted` / `1`); the
  pause file `WITNESS_SESSION_PAUSE_FILE` (`withdraw`, or `withdraw` plus one line feed; anything else pauses); a
  paused attach answers `503 mode_off`; the drain read is `GET /v1/session-drain` on `127.0.0.1:
  WITNESS_SESSION_STATUS_PORT` and only `drainComplete: true` ends a drain; an admission is counted from the complete
  header block until its authentication has settled; idle 30 s (not configurable), lifetime 180 s, optional lower
  byte cap `WITNESS_SESSION_MAX_BYTES`; both disclosure keys at every stage; `modesRestricted` present exactly when
  `restricted` is; list formats in the header of `witness/src/main.ts`.
- **A start failure, not a malformed description:** catalogue entries marked `restricted: true` must equal
  `WITNESS_RESTRICTED_PROFILES` as sets, or the gateway does not start. **E1/E3:** a harness config with
  `restrictedProfiles` needs a catalogue marking exactly those ids.
- **Runbook follow-up (coordinator, before F1):** `live/DEPLOY.md` and the env example must name
  `WITNESS_SESSION_STATUS_PORT` and the drain read, `WITNESS_SESSION_MAX_BYTES`, the `503 mode_off` answer while
  paused, the start failure above, and the accepted file contents.
- **C3:** the description parser must accept `modes` always present and `modesRestricted` only with `restricted`.
- **For E1:** `tests/witness/front-harness.ts` has `idleMs`, `pauseFile`, `writePause(content)`, `removePause()`;
  observable state: `gateway.sessionDrainStatus()`, `sessionPause`, `requesterExecutorStage`.
- **Not shown by B2:** Linux; Caddy; a session longer than Node's 30 s request timeout.


Runbook after B2 (review `specs/reviews/requester-executor-runbook-b2-review1.md`: no MUST, four wording corrections,
applied and not reviewed again):

- **Closed 2026-12-06 (was: open item before F1, O-4 / F-8):** the gateway published `recordDays: 90` while
  nothing deletes session, execution or grant records. Owner decision: no upper bound; eviction of records is
  not implemented. The description now also carries the minimum and the fact that records are not evicted;
  requirements O-3 and RE-9, the witness design 4.7 and the runbook say that no maximum is promised and name the
  addresses the records hold (review `specs/reviews/witness-retention-statement-review1.md`). Still unanswered:
  whether the host logs' retention is to be stated in a document.
- **Rollout risk recorded in the runbook:** a refused witness configuration (stage value, list entry,
  catalogue/list disagreement, relative pause path, byte cap) makes the whole live service exit with status 2,
  the demo included; an unreadable pause-file path counts as `pause`; an ordinary stop does not wait for sessions.

From C1 (reviews `specs/reviews/requester-executor-c1-review{1..4}.md`):

- **Exports** (`packages/runtime/src/gated-exec.ts`): `startGated(file, args, { cwd, env, timeoutMs, killGraceMs?,
  token?, supervisorFile?, deadlineAtMs? })`, `confirmGroupGone(identity, options?)` → `"empty" | "ambiguous"`,
  `SupervisorIdentity { pgid, token, bootId, startedAtMs }`. The supervisor's argument list has an optional
  `--until <epochMs>`. Boot identity: Linux `boot_id`, macOS `kern.bootsessionuuid`; anything uncertain decides
  nothing. **C3:** the supervisor script is resolved next to the module; a bundle must ship it beside itself or pass
  `supervisorFile`; the delivery file name must not contain `=`.
- **Transport** (`agents/requester/src/transport-requester-executor.ts`): `RequesterExecutorTransport`
  (`reserve`, `start`, `collect`, `resume`), `resumeSession(home, callNumber, transport)`,
  `SESSION_REFUSAL_MESSAGES`, `SESSION_PAUSE_POINTS` (13 names; passed to `testPausePoint` by a cast because
  `test-pause.ts` is not edited), `CLEANUP_MARKER_FILE`, `LOCAL_BUNDLE_FILE`, `SESSION_LOCK_FILE`, `PROVE_LOCK_FILE`.
- **Outcomes C2 must handle:** `start` → `started` / `exists` / `unknown` / `refused` (a terminal code, a failure
  class, or `cleanup_unconfirmed`); `collect` → the bundle, or `execution_failed:<reason>`,
  `no_bundle: local_bundle_missing_or_modified`, `execution_unreachable: session_unknown | session_busy |
  prove_busy | prove_blocked:cleanup_unconfirmed`. `execution_unreachable` is NOT a final not-verified verdict:
  a later attempt can still resolve it — C2 must not record a verdict for it. `session.state` is authoritative;
  today's non-witness branch of plan-call overwrites `lastState` (C2).
- **Quarantine (requirements E-5, amended):** a home with an unconfirmed group blocks purchases, sessions of
  purchases already paid, and proofs; C2/CZ2 texts and D1's D-1 line say so.
- **Locks:** `calls/<n>/session.lock` and `<home>/prove.lock`, taken over only when the owner is certainly gone
  (and, for the prove lock, its recorded run confirmed gone). A lock whose owner's pid was reused by a live
  process stays until a person removes it. The 20-minute prove-lock wait excludes in-process queue time.
- **Not implemented:** `sessionResponseSha256` (cut-able RE-8).
- **Not shown by C1 (E1, E2, F1):** Linux (dash, procps, real boot id); real kills of the requester at the pause
  points; the real `delivery` binary; the real front; an actual system clock change; the cross-process waiter test
  uses a timed delay (scheduling determinism unverified).


From B3 (evidence `evidence/requester-executor-b3-caddy.md`; reviews `specs/reviews/requester-executor-b3-review{1..4}.md`):

- **Result:** PASS, isolated Caddy v2.11.9 transport compatibility; production acceptance pending (F1). The raw
  Upgrade is kept; no WebSocket fallback.
- **Design 4.1/4.2 read with this amendment:** the front's guarantees about the client are guarantees about what
  the front OBSERVES on its Caddy-facing socket. Behind Caddy: bytes sent together with the upgrade request are not
  refused (they are delivered after the 101; the requester sends none); unrouted requests and oversized bodies get
  Caddy's empty 404 / 413 (unknown to the requester, never an authoritative `session_not_found`); the `Upgrade`
  header on 426 is absent; the 101 head is not byte-identical. A client leaving while authentication is pending was
  seen by the front within 0–2 ms through Caddy (nothing claimed, the payer can still attach); a client leaving
  during the dial window has its single session consumed, with or without Caddy.
- **Template:** `stream_close_delay 200s` on the session route; both log-filter lines (the session-request header
  and the response nonce) are installed and verified before the route is enabled.
- **F1 repeats on the real instance:** section A (pre-101 FIN and reset), a configuration-changing reload with a
  stream attached, the real binary's full session, `witness/src/main.ts` address handling behind Caddy, more than
  one stream at a time.

From C3 (reviews `specs/reviews/requester-executor-c3-review{1,2,3}.md`):

- **Mode record:** `<home>/mode.json` = exactly `{ "version": "subetha-task-mode-v1", "mode": … }`, written before
  `mandate.json` for every task the toolkit creates (also witness-executor), copied to children first
  (`TreeCorruptError`: `root_mode_unreadable`, `child_mode_differs`, `child_mode_missing`). Absent = witness-executor
  unless the home shows traces only requester-executor leaves (then refused, `mode_unreadable`); unreadable = neither
  mode. Limit: a record removed before the first call left any trace is not detected. Exports in
  `agents/requester/src/child-runner.ts` (`readTaskMode`, `writeTaskModeOnce`, `ExecutionMode`, …).
- **Setup:** `SetupInput.selection` is required; `--mode`, `--acknowledge-executor-plaintext`, `--acceptance`; a
  mode stop exits 1; the texts are in `packages/toolkit/src/setup.ts`. **Until the public witness publishes the
  mode, a plain `poc setup` of this toolkit stops** unless the two witness-executor flags are given (F2, D1: release
  notes and README).
- **Spending gate (both modes, roots and children):** every transport from `transportForHome` refuses in
  `reserve` with `witness_description_unavailable` unless the description was read (≤ 30 s old), its catalogue is
  usable and its Router recipient equals the configured one; that one sequence ends `failed` unpaid and the task
  goes on. Already-paid calls (`start` / `collect` / `resume`) are not gated. The requester starts and recovers
  without a usable description; new hires are refused meanwhile; read failures back off 2…30 s. New for the old
  mode: a witness-executor paid call depends on a description at most 30 s old.
- **Preflight before every requester-executor purchase:** gate, path check (`=` refused), binary sha256 and
  `capabilities`, SRS pin, fresh description → `modeDecision`. Reserve reasons: `mode_unavailable`,
  `delivery_binary_changed`, `delivery_binary_unusable`, `srs_unusable`, `delivery_path_unsupported`,
  `mode_unreadable`, `witness_description_unavailable`.
- **Bundle:** `build.mjs` ships `dist/gated-supervise.mjs` beside `poc.mjs` (in `files`); F2 checks the packed
  layout.
- **CZ1:** `modeDecision` implements the profile rows, but nothing passes `profileRestricted` at run time yet, and
  a witness-executor home reads no description for the profile before quoting; decide whether `--acceptance` may
  accompany `--mode witness-executor`. **E1/E3:** homes need `mode.json`; the preflight fetches
  `GET /v1/witness`; `transportForHome({ config, access, signText, fetch?, … })`.
- **Not shown by C3:** `main()` exit code and the TTY prompt end to end; `runServe` / `runMcp` as processes; a
  populated `resumeTasks()` through the production seam (the restart tests resume `hireWorker` directly); the
  bundle starting the supervisor in a real session; an `npm pack` layout; Linux.


### From C2 (binding for CZ1, CZ2, D1, E1 and WR2; reviews `specs/reviews/requester-executor-c2-review{1..5}.md`)

- **Pending verification** waits by phase: not started → `min(credentialExpiresAt, sessionBy)`; running →
  `sessionBy + 90 s`; finished → `returnBundleBy`; published → `returnBundleBy + 60 s`; ended → one final
  collection. The state and the deadline are read again after the final collection.
- **One verdict per call:** under `verify.lock` any existing verdict of this call is returned after validation,
  verified or not; nothing is collected or appended again.
- **Saved-verdict validation (`parseSavedVerdict`):** exact key set, version, the call's four identifiers,
  `verified === true` exactly when `unverifiedReason === null`, `amounts` equal to the call's, `router` equal to
  what the saved `status.json` yields, typed `local`, the ledger line's outcome, reason and `routerStatus` equal
  to the file's. A verified verdict also needs this call's `bundle_ready` session record, `bundle.json` hashing
  to `session.bundleSha256`, and the saved Router attest for exactly that digest as `delivered_private`; an
  absent published `bundle.local.json` is accepted, a different one refused. Without a ledger line an unverified
  verdict is completed from the file, a verified one only when the audit's own derivation says verified;
  otherwise `verdict_record_missing_or_modified`. `recordUnverified` returns the broken-record reason, or
  `verdict_ledger_line_missing`.
- **Payment metadata (seam for CZ1):** a verdict's `inboundPayment` must equal the record in `call.json`, and
  `nonClaims` must be exactly `callNonClaims("requester-executor", payment)`. CZ1 adds the `CallRecord` member;
  the validation reads `call.json` as the authority.
- **Cleanup of decided calls:** one additive method in the C1 transport file, `cleanupDecided(call)` →
  `cleaned | nothing | busy | cleanup_unconfirmed` (session lock without waiting; `busy` at once when this
  process is already working on the call; recovery check first; quarantine kept; no prove lock, no network, no
  process). It makes an undecided state terminal (`failed:session_interrupted`, `failed:attest_deadline_passed`,
  or the new `failed:call_decided`). Called after a verdict is written, when an existing verdict is returned,
  through `recordUnverifiedThenCleanUp` at three call sites in `agents/requester/src/hire.ts` (accepted as
  within the task), in `resumeCall` for a decided call, and by `sweepDecidedCalls` before `reserve` in
  `planCall` and at the start of `resumeCall`. The sweep never bypasses E-5: an unconfirmed group quarantines
  the home and the new call is refused without a quote.
- **Deferred cleanup, accepted in review:** output of a decided call can remain while its session lock is held
  elsewhere or this process is working on it, until the next `planCall` or `resumeCall` in that home or the
  next verification or resume of that call; verifying another call does not sweep; a home never used again is
  not cleaned; a call whose own record cannot be loaded needs repair first; a quarantined run stays until a
  person resolves it.
- **For E1 (real kills):** `verify.lock` has no stale-owner detection. A process that dies between the verdict
  file and the ledger line leaves it, and verification answers `verification_in_progress` until the file is
  removed by hand; only then does orphan recovery run. E1 must show this as assisted recovery, not automatic.
- **Local-worker task verdicts** carry this mode's non-claims (`task-verdict.ts`), with a regression test.
- **Old transport:** `session_exists` is terminal before any further request, also after a restart.
- **Not shown by C2:** real process kills; a real Router's late attestation; the Router's actual attest deadline
  governs, not `returnBundleBy + 60 s`.

### Test stabilisation, third round (reviews `specs/reviews/flaky-tests-review{4,5}.md`)

Three intermittent tests diagnosed and fixed in test code only: the C1 test "a live process of a recorded run is
stopped…" (the fake binary exited by itself and could be listed mid-exit without its token; the test now stops
the binary first, so the recovery check really kills a live member), the gateway double's keep-alive timeout
(a starved event loop sent the next request on a closing socket), and a wall-clock bound in
`tests/worker-service/delegated-service.test.ts` (now the injected clock; the wall deadline moved out so a
wrongly granted fresh wait fails the test).

**Open production items found by the diagnosis (fail safe; not changed):**
- `confirmGroupGone` answers `ambiguous` for a process listed in the middle of exiting, which blocks the home
  (`cleanup_unconfirmed`) without need. Review's opinion: a bounded second listing is sound if every identity
  check is kept, no unidentified member is signalled, and cleanup stays refused while ambiguity persists.
- A reserve request on a stale keep-alive socket fails as `witness_unreachable` and the call is refused without
  need. A retry is NOT safe today: the slot endpoint answers `no_capacity` for an outstanding reservation
  instead of returning it. Replay semantics on the witness come first.

### From E1 (binding for E2, E3, G and the rollout; reviews `specs/reviews/requester-executor-e1-review{1,2}.md`)

- **What exists:** `tests/integration/requester-executor-{harness,e2e.test,kill.test,kill-daemon}.ts`. 27 kill
  scenarios (a real SIGKILL of the requester as its own process at all 13 frozen points and in the states no
  pause point reaches) plus one inventory test; 11 end-to-end tests (RT-12, RT-13 end to end, RT-22, RT-26, a
  session longer than 30 s). Every row of design 5.5's resume table is mapped to a test. Counters live outside
  the code under test; one virtual clock is shared over RPC.
- **PRODUCT FINDING, specified behaviour with a serious availability limit:** every real kill during planning
  leaves `plan.lock`, every real kill during verification leaves `verify.lock` (`hire.lock` and `owner.lock` are
  built the same way). After a restart nothing proceeds until a person removes the file, so design 5.5's table is
  not reached automatically after a real crash, and an unattended requester that crashes after paying can stay
  blocked past its deadlines without a verdict. No second purchase, signature or attach was seen at any point.
  The tests show this as ASSISTED recovery on purpose. A separate specified change is being written
  (`specs/requester-crash-recovery.md`); when it lands, these tests flip to automatic recovery. **Do not promise
  unattended operation before then.**
- **PRODUCT FINDING:** there is no requester-side command to resolve a `failed:cleanup_unconfirmed` quarantine;
  removing the marker alone lifts nothing (shown). Same document.
- **Left open by the review (not blocking):** await the child's `close` before the final output inspection;
  apply `attachDiscipline()` in the five cases that omit it; replace the fake executor's 60 s sleeps by a
  file-based hold (the fake executor is outside E1's files).
- **Not shown by E1:** Linux; the real binary and Router (E2); Caddy; `poc serve` / `poc mcp` and the hire
  orchestrator as processes; a gateway kill during a session; the pause or drain file end to end; a real system
  clock change.

### From D1 (binding for E2, E3, F1, F2, ZF, S, WR2 and WD1; reviews `specs/reviews/requester-executor-d1-review{1..6}.md`)

- **Stage lines:** one line per subject, identical in `README.md`, `packages/toolkit/README.md` and
  `docs/ARCHITECTURE.md`. Today: the mode is "implemented; automated tests passed; acceptance A-1 pending; not
  enabled on the public witness" with the sentence that no released toolkit has it; zUSDC is "not built". The
  interim stage is an amendment of 2026-12-06 to requirements O-5 and D-5 and design 8.4. Task S changes the
  lines, once after each of E2, E3, F1, F2 and ZF.
- **The test derives the stage from the records and requires the exact wording** (`recordedStage`,
  `expectedStageLine` in `tests/hire-page/disclosure-texts.test.ts`). The record formats are closed and fail
  closed; a rollout task that does not write them exactly leaves the stage where it was:
  - **This section's table:** a row counts only with exactly six cells and the verdict cell exactly `APPROVE`; a
    result counts only when the notes cell STARTS with one token in backticks whose whole content is an allowed
    value — E2: RT-14 "passed" or "partly met (no Router)"; E3: A-6 (a) "passed"; F1: A-2 "passed"; ZF: A-7
    "passed" (the exact tokens are in the test file's header) — and the cell holds no other result identifier and
    not the word for an unfilled row. One row per task id. **This section must contain no HTML comment and no
    fenced code block**, or every stage line fails.
  - **Evidence files** (`evidence/requester-executor-f1-a2.md`, `evidence/requester-executor-f2-availability.md`,
    `evidence/zusdc-zf-a7.md`): one line of its own, "Recorded outcome: (ID): PASSED", the only mention of that
    ID's outcome in the file; the file holds no HTML comment and no fenced block (commands and logs as indented
    text). IDs: the activation of restricted acceptance and the paid run are separate (for the mode and for
    zUSDC); availability has its own. Restricted acceptance is entered by its activation record; the paid run is a
    prerequisite of availability.
- **Forbidden phrases:** every sentence of the documents, the page assets and the exported `/hire` texts is
  scanned after normalization; a sentence with a forbidden phrase fails unless it is exactly one of ten
  allow-listed sentences on its allowed surface. Editing such a sentence means editing the allow-list. The
  scanner is a regression guard over this repository's texts, not a proof; its header lists what it does not
  cover.
- **Body privacy:** the documents, the page and `HIRE_DISCLOSURES` (`mode`, `verifierSees`) follow
  `bodyPrivacySentence(BODY_PRIVACY_STATE)` — today "has not been demonstrated".
- **RELEASE BLOCKERS — unconditional body-privacy statements that remain (owners named):**
  `WITNESS_NON_CLAIMS` in `packages/protocol/src/types.ts` ("it does not see the response body through the
  protocol"; it reaches `/hire` through `HIRE_NON_CLAIMS`; exempted in the test by one named entry that fails when
  the string is fixed without removing the entry) — **WR2 / WD1**; `REQUESTER_EXECUTOR_NON_CLAIMS[0]` in the same
  file and `REQUESTER_EXECUTOR_DISCLOSURES[3]` in `agents/requester/src/plan-call.ts` — **WR2**; the llms.txt text
  in `live/src/guide.ts` ("but not the response body") — **WD1**. None may be released as it stands.
- **`/hire`:** a new view key `executionMode` (the existing `mode` means nested); at F2 task S replaces the
  toolkit sentence of the `mode` disclosure (design 8.4).
- **Not shown by D1:** the page in a browser.

### From CR1 (the lock module of `specs/requester-crash-recovery.md`; binding for CR2, CR3, CR4; reviews `specs/reviews/requester-crash-recovery-cr1-review{1..4}.md`)

- **What exists:** `packages/runtime/src/owner-lock.ts` with `tests/runtime/owner-lock.test.ts` and
  `owner-lock-daemon.ts` (118 tests; real SIGKILL of separate processes). No existing file was changed; nothing
  uses the module yet. CR2 wires it into the four locks.
- **API for CR2:** `acquire(lockPath)` is a try-lock (a live owner answers busy at once; callers poll);
  `inspect(lockPath)` reports free, busy, blocked or eligible without changing anything; a held lock offers
  `isHeld()` and `release()`. The block, takeover and eligible log texts are exported. `HireBudget#load` must
  ignore names of the form (lock name).init-(32 hex).
- **What takes over, on macOS and Linux alike:** an owner whose process no longer exists (table row T8) and an
  owner written before the last boot (T3). A live owner is busy. **A reused pid stays blocked on both
  platforms:** the start-value death answers (T7 different, T13) are disabled until a real clock-step test is
  recorded for the platform (specification, L-9; the qualification test fails if a platform is enabled while any
  part of L-9 is skipped). Nothing was run on Linux.
- **Specification amended in review** (each passage marked, listed in its section 8): the start value is always
  recorded and compared, the gate applies only to death answers; first-use steps re-read an existing path; what
  the time budget does and does not bound; a timed-out owner lookup answers budget_exhausted at once; the
  zombie wait keeps the existence check to the end of the budget; transient not_a_lock_directory under a
  concurrent rename; the leftover sweep's shape check, bound and boundary.
- **Boundary, accepted in review:** the protocol protects cooperating processes. A symlink put in place of a
  checked initializer directory between the check and the removal can redirect the removal of an empty entry;
  closing it needs handle-relative removal, which the synchronous file API does not offer.
- **Not shown by CR1:** a real clock step; anything on Linux; a real reboot, another machine or pid namespace; a
  real pid reuse; real power loss; unsupported file systems.

### Follow-up closed on 2026-12-06: the containment check lists again (reviews `specs/reviews/confirm-group-relist-review{1,2}.md`)

The first open production item of the third test-stabilisation round. In `confirmGroupGone`, when the only reason
for an ambiguous answer is a group member listed without the token, nothing is signalled and the function lists
again: up to three additional listings with 100 ms waits, stopping earlier when the limit prevents another
attempt; the clock is read again after each wait. A failed listing or a token bearer outside the group still
answers at once. The leader rule of design 5.3 is unchanged and now stated: a group whose leader carries the token
is the run's and is signalled as a whole. Design 5.3 and the crash-recovery specification are amended.
Consequence: the check runs before a proof starts, so a transient member without the token can take up to about
300 ms plus listings of a call's remaining time; no deadline is extended. Full suite on the integrated tree: 2638
passed, 1 skipped. Not shown: Linux; the exact mid-exit listing of macOS (the real-process test shows a member
that leaves between two listings). The second open item (a retry of the reserve request) stays open: it needs
replay semantics on the witness first.

### Test stabilisation, fourth round (review `specs/reviews/flaky-tests-review6.md`)

The load-sensitive live tests named in the worker-executor record (`tests/live-judge-items.test.ts`,
`tests/live-service.test.ts`, `tests/requester-remote/toolkit-ens.test.ts`) were not limited by the processor or
by a timer: nearly all their wall time was synchronous file-system calls, most of it their own sync-to-disk
calls (one verified service run with the test doubles: about 1.6 s of wall time, about 70 ms of processor time,
99 syncs). When several suites ran at once each call waited behind the others' syncs. In these three files only,
the sync call is a no-op (every other file-system call is real; durability has its own test), and one test now
awaits the runs it queued instead of leaving them to its teardown hook. No time limit was raised.

- **Remaining sensitivity:** metadata calls still wait behind other processes' syncs on the same volume.
- **Machine note:** the data volume of the development machine was 95% full when this was measured.
- **Open, small:** in `toolkit-ens.test.ts` the test's sleep advances virtual time towards the 60 s idle limit
  while allowing only a short real wait per poll; a slow in-process worker could end as an idle timeout.

### From CR2 and CR4 (integrated together; binding for CR3, CZ1, E2, G and the rollout; reviews `specs/reviews/requester-crash-recovery-cr2-review{1,2,3}.md`, `requester-crash-recovery-cr4-review1.md`)

- **What changed:** the requester's four locks — the data directory's, the hire's, the planner's and the
  decision lock of a call — are acquired only through the lock module (`packages/runtime/src/owner-lock.ts`). A
  requester killed mid-work recovers on the next start without a person removing a lock: a lock whose owner
  process no longer exists, or that was written before the last boot, is taken over, and the work then goes
  through the unchanged resume table, saved-verdict validation, sweeps and quarantine checks. The "PRODUCT
  FINDING" of "From E1" is closed for these cases.
- **What still blocks, by design:** a live owner (busy, as before); an owner whose pid was reused, a zombie
  owner, an unidentifiable owner; an old-format lock FILE (never touched; removed by hand as before). The
  reason strings callers see are unchanged. Lock directories remain after release, holding a free entry.
- **Reporting:** at start, a lock that will be taken over is reported as eligible (a forecast), a blocked one
  with its block line; the takeover line comes once, later, from the process that took it. For a live owner at
  start the existing "not resumed" line is kept byte for byte although its wording then misstates the cause (a
  later text amendment).
- **Waiting:** verification polls a busy decision lock every 500 ms and never past 10 s (the module's new
  optional per-call budget caps each acquisition); the other sites acquire once.
- **Planner and decision lock:** a failed plan no longer deletes a call directory's decision lock; before
  generating anything the planner inspects an existing decision lock and refuses with the planner's busy reason
  when it is held by a live or unidentifiable owner or is an old-format file. In a hire that refusal ends the
  seq as refused, as a busy planner lock always did.
- **OQ-2 (owner decision still pending; the default is in force):** no refusal was added for planning while an
  earlier call of the home is undecided. After a kill during planning, planning again buys the NEXT call; the
  interrupted reservation stays counted; the mandate bounds it (shown: with the mandate as written, two calls
  are bought and the third is refused by the total cap).
- **CR4 — the real-kill tests now assert automatic recovery:** E1's 26 assisted cases pass with every original
  downstream assertion unchanged (money, attach discipline, accepts, session and prover starts, attest digest,
  retention right after recovery, the plaintext scan, no process of the dead instance) and with no lock path
  removed by a test. New (`tests/integration/requester-crash-recovery.test.ts`): two restarts at once at twelve
  planning points (one takes over, the other is refused, no second purchase); attach and prove attempt counters
  cumulative across takeovers, including attaches that really left (exactly the allowed three on the wire, the
  same nonce) and deadlines byte-equal; re-attach only after the witness answered that no session exists;
  quarantine not bypassed by a takeover; live-owner and old-format negative cases with their killed-owner
  twins.
- **Integration note:** one assertion of WE1's `worker-executor-e2e.test.ts` (no task directory after a refused
  hire) was adapted by the coordinator to ignore the data directory's lock, now a directory. Full suite on the
  integrated tree: 3219 passed, 3 skipped.
- **Open, small:** a library caller that uses `resumeTasks` without printing the lock report sees a blocked lock
  only in the task's status; the comment in `agents/requester/src/child-runner.ts` and the documents that say
  recovery after a crash is not unattended are now too strong and need the qualified wording of the
  specification's CR-1 (the documents are generated regions and prose owned by the texts' tasks); the header
  comment of `owner-lock.ts` still says nothing uses the module.
- **Not shown:** Linux; a real reboot; pid reuse; a zombie owner; the data directory's and the hire's lock under
  a real kill of `poc serve` or `poc mcp` as binaries (the delegated-kill tests kill the test daemon around the
  real service start).

### From CR3 (the quarantine resolver of `specs/requester-quarantine-resolve.md`; binding for CR5, CZ1, the runbook and the rollout; reviews `specs/reviews/requester-quarantine-resolve-cr3-review{1,2,3}.md`, the writer's mutation list `requester-quarantine-resolve-cr3-mutations.md`)

- **The command:** `poc quarantine-resolve (taskId) [--child (childId)] [--data-dir (dir)]`. Stop the requester
  first. It reads NO configuration and makes no network access (asserted): a quarantined home can be resolved
  with any configuration or none, whatever witness its calls belonged to. The second "PRODUCT FINDING" of
  "From E1" is closed.
- **Order:** the data directory's, the hire's and the planner's lock (each tried once); the home's mode; then per
  call the decision lock and the session lock; the prove lock is read, never taken. Reading and classifying
  change nothing. The whole-home preflight asks every distinct complete recorded identity (and the prove-lock
  run) and the process list. Only then: the marker made durable (also when it already exists), the resolution
  record (created once, never replaced), the removals, the state, the held-back calls, and the marker removed
  last with its claim checked at the unlink.
- **Exit codes:** 0 resolved; 1 nothing protected was changed (a group not confirmed gone, a malformed or
  contradictory record, a held-back call that cannot be judged, quarantine evidence in a home of another mode,
  a record of another transport kind that would have to be changed); 2 invalid usage or a missing data
  directory or home; 3 a lock is held; 4 nothing to resolve (it lists what is quarantined); 5 records were
  changed and the command did not finish — run it again. Every message is true in partial outcomes; there is no
  override.
- **What it never does:** make a call runnable again; enable a purchase, attach, session or proof; reset a
  counter or extend a deadline; remove or rewrite a published bundle; forfeit recoverable progress (a call that
  can still prove keeps its output and resumes by the usual rules).
- **Ownership of the marker (all paths):** marker writes and the removal validate a claim at the mutation — the
  planner's lock held by this process, or this transport's own session lock — and the write re-validates right
  before its rename. A direct `reserve()` without the planner's lock still refuses in a quarantined home but no
  longer re-creates a missing marker (two assertions of the C1 transport test changed accordingly).
- **One retention rule added to `cleanupDecided`:** it keeps a published bundle that a valid resolution record
  names. `packages/runtime/src/owner-lock.ts` gained the read-only `holds`.
- **Specification amended in review** (its section 7): a state write also writes its mirror members; a second
  quarantine after a resolution follows the original record when the evidence is unchanged; the mode and
  mixed-home rules (only another transport KIND is foreign; the witness origin is irrelevant); the offline
  requirement CR-17; exit 4 precedes the validation of historical records; the "not confirmed" marker result.
- **For the runbook:** exit 1 names a process group — end it by hand and run again; an old-format lock file or a
  leftover prove-lock takeover guard gives exit 3 until removed by hand; the containment check may stop a group
  it identifies before the command answers.
- **Not shown by CR3:** real kills of the command (task CR5 — the step tests are interruptions in one process);
  Linux; real power loss; the command as the bundled binary; `--child` against a real tree.
- Full suite on the integrated tree: 3276 passed, 3 skipped.

### From CZ1 (requester zUSDC inbound; binding for CZ2, CZ3, E3 and the rollout; reviews `specs/reviews/requester-executor-cz1-review{1,2,3}.md`, the writer's mutation list `requester-executor-cz1-mutations.md`)

- **The pin:** `checkInboundPin` (`agents/requester/src/policy.ts`) holds every row of design 14.3 plus two extra
  rows (decimals, scheme) with the new codes `inbound_decimals_mismatch` and `inbound_scheme_mismatch`. It runs
  inside `checkQuote` before the reservation, in `planCall` right before signing on a fresh clock read, and in the
  `routerFromAccess` signer before the key is read. Lifetime (row 7) is judged before deadline agreement (row 8).
- **Plain data only:** for a zUSDC mandate the planner takes one `plainDataSnapshot` of the quote and uses that
  copy everywhere. The signer snapshots the offer on every branch (also USDC and no pin) and signs the copy; a
  non-plain offer is refused before the key is read.
- **Pin form and asset agree:** a USDC-form pin (legacy triple or discriminated) never signs a zUSDC-token offer,
  and a zUSDC-token offer is signed only under the zUSDC pin with its quote. `routerFromEnv` (local checkout flow)
  holds no pin and relies on `planCall`'s checks; it is not protected for direct signer calls.
- **Recipient:** there is no pinned zUSDC recipient. The offer's `payTo` is compared with the quote's own
  `private.inbound.payTo` and `source.payTo` only. A Router that is wrong or compromised chooses the recipient
  within the caps until CZ3 (the Coordinator check; the finding confirms an order and its amount, not that the
  order is open or unexpired).
- **Amounts:** `total - upstream` and the per-call and aggregate ceilings treat zUSDC and USDC base units as equal.
  That holds for this increment's pair because the Router prices it 1:1, not because both have six decimals. Do
  not carry it to another asset without a conversion rule.
- **Records:** `inboundPayment` is on `call.json`, on every purchase line other than `not_signed`, and on the
  verdict; the audit requires them to agree. A malformed saved member stops verification, `resumeCall` and the
  delegated reservation recovery (`#interrupted`) with `call_record_inconsistent` before any write.
- **USDC identity and its one exception:** USDC calls keep their bytes (golden hashes of the local hand-off
  scenarios, generation procedure in the test) with ONE stated exception: a restricted USDC profile is now
  refused by the client before any quote for a payer that is not listed (stage `capacity`, reason
  `execution_capacity:profile_restricted`). `--acceptance` with `--mode witness-executor` is accepted for either
  asset when the witness publishes restricted profiles and the payer is listed.
- **Toolkit:** `--inbound usdc|zusdc`; one pin per process; a task whose mandate asset differs from the
  configuration's is refused in `reserve` with `inbound_asset_unavailable` before any quote; setup on an existing
  zUSDC configuration without `--inbound` stops and writes nothing; each zUSDC call reads the description once;
  `restricted.profiles` must equal the catalogue's marks or zUSDC is unavailable. A 0.1.2 toolkit ignores
  `inboundAsset` and would create USDC mandates.
- **For CZ2:** `reportNonClaims` is not asset-aware; `create_mandate` sees only APIs with a usable zUSDC entry.
- **For CZ3:** call `deps.recipientCheck` between `call_signed` and the purchase; update `inboundPayment` before
  the purchase lines; cover crashes around that update; a `not_released` line must carry the record; the catalogue
  entry's `coordinator` member is unread today.
- **For E3:** doubles must emit the full quote shape of the fixture; harness signers that drop the second
  `signInbound` argument make a production zUSDC signer refuse; the mandate's `profileId` is the zUSDC entry's.
- **Not shown by CZ1:** zUSDC end to end through the requester-executor and worker-executor transports, a real
  Router or Coordinator, real signatures on chain; byte identity for transports other than the local hand-off;
  the rules of `plainDataSnapshot` mutated one by one. When a child's recovery stops with `#notRecorded`, the
  root hire of the delegated double still ends `done` (behaviour that existed before CZ1).
- Full suite on the integrated tree: 3567 passed, 3 skipped, 1 todo.

### From the live run of 2026-12-06 (not a row of this record; changes no stage)

Record: `docs/live-run-20261206.md`. Two hires in worker-executor mode paid in test zUSDC, plus one Router-only
private purchase in zUSDC, on testnets, with every party on one Mac, the witness started by the development
launcher `live/dev-local/witness.ts` and the Router from the unmerged Router branch `task/private-subetha-exact`.
Each call verified, the worker attributed, `poc audit` with zero disagreements. It records no acceptance result
(A-1, A-6, A-7) and no evidence line of this document's format. Still open after it:

- **E2:** the local real-binary tests of requester-executor mode (RT-14) are not built.
- **E3:** zUSDC on doubles, the combination matrix and the client/server matrix agreement are not built.
- **WE2** (worker-executor tasks): the local real-binary end to end with a local Router and the maximum-size bundle is
  not built.
- **CZ2:** the remainder (texts by asset in reports and MCP answers, `create_mandate`'s refusal). Fixed after the run,
  outside CZ2's review: `get_result`'s `spent.consumed` and the `create_mandate` summary name the mandate's token
  ("test zUSDC" for a zUSDC mandate; USDC texts unchanged). The HTML reports still give zUSDC amounts in the smallest
  unit only, and `list_providers` prices the API in test USDC (the upstream price).
- **CZ3:** the recipient check through the Coordinator is not built; the run's calls record
  `recipientCheck: not_configured`.
- **Linux:** nothing of the run ran on Linux; the witness's containment check was replaced.
- **Public host rollout:** the public demonstration host offers neither worker-executor mode nor zUSDC.

### From CR5 (real kills of `poc quarantine-resolve`; reviews `specs/reviews/requester-quarantine-resolve-cr5-review{1,2,3}.md`, APPROVE on the third)

- **Shown:** the command killed at 31 instants and retried: protected records unchanged, plaintext only where a
  run directory is still allowed (compared as an exact set through the canonical home), no network access by the
  command (guarded entry points of `net`, `tls`, `http`, `https`, `http2`, `dgram`, `dns`, `fetch`, `WebSocket`,
  with a probe), and a following run answering exit 4 with nothing to resolve.
- **Spec amendment (3.8, section 7):** the command prints one sanitized line per owner lock it takes over,
  `took over the (kind) lock[ of call (n)] from process (pid), which is gone`, kinds `data directory`, `hire`,
  `planner`, `decision`; once per lock per run, before the outcome lines, never a path; `session.lock` is silent.
  The pid comes from the lock module's result object. If printing that line fails, the lock is released before
  the error propagates.
- **Not shown:** network access by a child process or a native addon; every `dns` function invoked one by one
  (the remainder is checked by name); Linux; real power loss.

### From the preview front (`live/preview/`; reviews `specs/reviews/live-preview-review{1..5}.md`, APPROVE on the fifth)

- **What it is:** a loopback HTTP server, meant to sit behind a TLS reverse proxy, that lets a visitor start ONE
  fixed real testnet run (worker-executor mode, zUSDC inbound) through the requester service's local socket and see
  a filtered outcome. Nothing a visitor sends reaches the run's parameters. NOT deployed anywhere.
- **Requester service change:** `submit` accepts an optional absolute `notAfterMs`; when present, the daemon refuses
  a stale submission (`submission_stale`, or `bad_not_after` for a malformed value) right before it would create
  the mandate. Absent, behaviour is unchanged (the CLI does not send it). The preview relies on it: the daemon
  deployed next to the preview must carry this change.
- **Shown once locally (before the review fixes):** one real run started from the page's button ended verified in
  23 s (zUSDC inbound and USDC outbound on Base Sepolia, audit without disagreements, worker attributed).
- **Deployment conditions from the reviews:** exactly one preview process per private, persistent state directory;
  explicit `init` once, never again on lost state, never restore an older counter without reconciling; the exact
  public https origin set and development mode off; the proxy overwrites `X-Forwarded-For`; TLS and slow-client
  limits at the proxy; watch `acceptingRuns` and `stoppedBecause` of `/healthz`, not only its status; a clock
  change latches admissions off until a clean restart.
- **Limits of the guarantee:** the defaults bound spending to 60 runs (0.66 test zUSDC) but do not reserve
  availability: several addresses can use the lifetime allowance in a little over a day, and failed runs count.
- **Not shown:** the page in a browser under network failures (the decision logic is tested as pure functions);
  Linux; a run after the review fixes; operation over several days.
