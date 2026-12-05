# Requester-executor mode and zUSDC inbound: index

This file was the combined draft (requirements, design and tasks in one document). On 2026-12-05 it was split into
three phase documents so the increment runs phase by phase. The combined text, with its full review record, is in
git: commit `64f670b` (`git show 64f670b:specs/requester-executor.md`). Nothing described here is built, deployed or
enabled.

## The three documents

| Phase | Document | Status |
|---|---|---|
| 1. Requirements | [`requester-executor-requirements.md`](requester-executor-requirements.md) | Draft, open for its independent review |
| 2. Design | [`requester-executor-design.md`](requester-executor-design.md) | Draft; its review opens when phase 1 has passed |
| 3. Tasks | [`requester-executor-tasks.md`](requester-executor-tasks.md) | Draft; its review opens when phase 2 has passed |
| 4. Execution | (the tasks document's execution record) | Not started |
| Next increment, phase 3 | [`worker-executor-tasks.md`](worker-executor-tasks.md) — tasks of worker-executor mode, run alongside this increment's tasks (task ids prefixed `W`; shared files ordered after their owners here) | Draft, open for its independent review |
| Next increment, phase 2 | [`worker-executor-design.md`](worker-executor-design.md) — design of worker-executor mode (S1 in full; S2, S3 in outline; experiments WX-1…WX-4) | Draft, open for its independent review; approval needs recorded passes of WX-1 and WX-2 |
| Next increment, phase 1 | [`worker-executor-requirements.md`](worker-executor-requirements.md) — the hired worker runs the session and the proof (worker-executor mode), built on this increment | Draft requirements, open for their independent review |

Gate of every phase and of every implementation section: an independent review (Codex CLI, `gpt-6-astra`,
read-only). **No owner confirmation between phases for this increment** (owner instruction, 2026-12-05). The phases
stay ordered: a later document is not reviewed, and nothing is built from it, before the earlier one has passed.

## What the increment is

1. **Requester-executor mode**: the requester runs the paid TLS call and the proof on its own machine, with
   SubEtha's Verifier as counterpart through an authenticated relay on the witness host, so the execution protocol
   no longer discloses the response body to SubEtha. The default mode once shipped; the existing mode is kept.
2. **zUSDC inbound** (in scope since 2026-12-05): the same private purchase paid in test zUSDC on Base Sepolia
   through the Router's `subetha-exact` rail; opt-in; spans this repository and the Router repository.

## Where the combined draft's sections went

| Combined draft (`64f670b`) | Now |
|---|---|
| 0 summary, 1 what changes, 2 roles and data | Requirements 0–2 |
| 3 requirements M, F, E, C, O | Requirements 3.1–3.5, restated as what must hold; mechanism moved to the design |
| 4 non-goals | Requirements 6 |
| 5.1–5.7 design | Design 1–7 |
| 6 disclosure strings | Requirements 3.7 (what must and must not be said, D-1…D-7); design 8 and 14.6 (the strings) |
| 7 threats | Requirements 4 (T-1…T-20, "must not be possible"); design 9 (mechanisms) |
| 8 tests, 8.1 local real run | Requirements 5 (acceptance A-1…A-7); design 10 and 14.7 (test design) |
| 9 operations | Requirements 3.5 (O-1…O-6); design 11 and 14.8 |
| 10 tasks, briefs | Tasks 1–7 |
| 11 optional lane Z | **In scope**: requirements 3.6 (Z-1…Z-14); design 14; tasks lanes ZR and C-Z |
| 12 next increment | Requirements 11 |
| 12a, 13 owner decisions | Requirements 9 (decided; defaults taken; owner actions) |
| 14 not verified | Requirements 7; design 12 |
| 15 execution record, B0 | Tasks 6; requirements appendix A (the spike's facts) |
| 16 review record | Below |

Requirement ids that changed in the split: E-4a → **E-5** (containment); E-5 → **E-6** (retention); E-6 → **E-7**;
E-7 → **E-8**; E-8 → **E-9**; new **E-10** (what a successful session is), **E-11** (the old client treats "a
session exists" as final), **M-6**, **F-9**; C-1…C-3 → **C-1…C-5**; O-1 → **O-1…O-6**; threats T1…T15 → **T-1…T-20**;
decisions RE-3, RE-5, RE-6, RE-10 → decided (RD-2), or owner actions (OA-1), or in scope (RD-5). Test ids RT-1…RT-21
are unchanged; RT-22 and RT-23 and ZT-1…ZT-8 are new.

## Review record so far

All by the independent reviewer (Codex CLI, `gpt-6-astra`, read-only). Details and finding-by-finding tables are in
the combined draft's section 16 at `64f670b`.

| Review | On | Outcome | Applied |
|---|---|---|---|
| G0 round 1 | combined draft v1 | REQUEST_CHANGES: 5 must, 3 should, 1 nit (privacy claims too wide; process containment; contradictory recovery; limits and deadlines; implementation not gated on the spike). Core claims confirmed from the code | All, in v1.1 |
| Transport spike B0 | — | Pass with conditions (requirements appendix A) | In v1.2 |
| G0 round 2 | combined draft v1.2 | REQUEST_CHANGES: 5 must, 1 should, 1 nit (prover containment and identity; success and retry rules; deadline check before publication; incomplete wire contract; unnamed paths) | All, in v1.3 |
| G0 round 3 | combined draft v1.3 | APPROVE, with carry-overs for the lanes (prover token propagation; pattern exports; `attachSession` result; the fake executor's frozen contract; the forbidden-phrase test) | Carried into design 13 and the tasks' briefs |
| Review of the early lane A draft (uncommitted protocol file and tests) | the draft code | Design defects found: "retryable" did not prove the claim unconsumed; `session_exists` not terminal in the old transport; restrictions absent from the spec; bounds before parsing and missing vectors | Decided in design 3.4, 3.5, 5.2, 5.6; the code itself is left as it is until task A1 |
| Phase reviews P1–P3 of the three split documents | — | Outstanding | — |

The early lane A draft (`packages/protocol/src/verifier-session.ts`, `tests/verifier-session-protocol.test.ts` and
small edits in `packages/protocol/src/{witness,types,index}.ts`, uncommitted) came from an execution step that
started before the phases were gated. It is not accepted work and is reconciled with the reviewed design in task A1.
