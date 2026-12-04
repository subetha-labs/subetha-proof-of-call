# Witness (design c): tasks

Status: draft v1, 2026-12-05. Implements [`witness-design.md`](witness-design.md). Lanes are the file-ownership lanes
of design section 13 (A author, I infrastructure, R requester, W worker and ENS, U page and docs). Hours are
estimates of focused work; the elapsed target is about 35 hours with lanes I, R and W in parallel after T1.

**Freeze: 2026-12-06 18:00 JST.** After the freeze: no new features, only fixes found by the acceptance runs. The
remaining eight hours before the deadline (2026-12-07 02:00 JST) are the owner's video and submission.

Each task ends with: its tests run for real (`npm run types`, `npm test`), the staged diff checked for secrets, an
independent Codex CLI review of the meaningful ones (marked ★), and a commit on the task branch. A skipped test is
not a passed test.

## Order

| # | Task | Lane | Hours | Depends on | Requirements |
|---|---|---|---:|---|---|
| T1 ★ | **Freeze.** Answer design section 14 (C1–C7) by reading the Router and running the lab locally; write `packages/protocol/src/witness.ts` (types + strict parsers + signing-text builders of design 7, with unit tests); freeze `ExecutionTransport`, `RouterFactsPort`, `Scheduler`, `CallPort` signatures as stubs in their owners' files; update the design where C1–C7 answered "no" | A | 2.5 | — | all |
| T2a | Gateway HTTP surface: `POST /v1/executions`, `GET /v1/executions/{id}`, `GET /v1/witness`, admission checks 1–10 of design 4.2 against a `RouterFactsPort` double; fixed reason codes | I | 3 | T1 | X-1..X-3 |
| T2b | Execution store and state machine: exclusive creation, latch before spawn, idempotent `POST`, restart recovery table, retention | I | 2.5 | T1 | X-4, X-5 |
| T2c | Executor runner: session + prove from `work.ts` mechanics, tmpfs work dir, no bodies in logs, cleanup on every path; scheduler (FIFO + `LiveService` adapter) and admission switch; slots *(cut-able)* | I | 3 | T2b | X-6..X-9 |
| T3a | Router facts adapter over loopback `GET /v1/purchases/{id}` | I | 1 | T1 | X-2, X-3 |
| T3b | *Only if C1/C3 = no:* loopback-only facts read on the witness Router (Router repository, own branch, own review) | I | 2–3 | T1 | X-2, Q-4 |
| T4a | `ExecutionTransport`; `LocalHandoffTransport` (move plan-call step 8 and `readWorkerOutput` behind it; all existing tests green); `call_execution` ledger events | R | 2.5 | T1 | Q-1, Q-2 |
| T4b | `WitnessTransport` (payer signature 7.3, start, collect with backoff, ambiguity → `GET` only) | R | 2 | T4a | Q-3, X-5 |
| T4c | Verification modes: D2-A unchanged path + `verification` section; D2-B *(if chosen)* TS crypto + Router-bound bundle digest + differential tests | R | A: 1 / B: 8–10 | T4a, D2 | Q-4, Q-5 |
| T4d | Packaging: vendored Router client with MIT notice, `packages/toolkit` (`poc setup`, `poc mcp`, `poc audit`), binary installer with pinned checksums (D2-A), catalogue from `GET /v1/witness` | R | 3 (+1 for D2-A installer) | T4b | P-1..P-3, Q-8 |
| T5a | ENS resolver port: pinned block, CCIP-Read off, MCP endpoint required, refusals; `safe-fetch` guard | W | 2.5 | T1 | N-1..N-5 |
| T5b | Signing: acceptance and answer texts (from protocol builders), sign/verify with viem, tests for every bound field | W | 1.5 | T1 | K-2, K-3, K-6 |
| T5c | Worker service: MCP tools, task store, `CallPort` in `agent.ts`, brains reused, limits, no-call brain | W | 4 | T5b | K-1..K-8 |
| T6 | Hire orchestrator + requester MCP tool changes (`resolve_worker`, `hire_worker`, `audit_task`, status/result fields) | R | 3 | T4b, T5a, T5b | Q-6, Q-7, Q-9, G-4 |
| T7 ★ | Integration 1: one real R→S call from the owner's laptop against the gateway on the demo host (admission off for others); then one real R→W→S hire with the ENS worker | A | 4 | T2*, T3a, T4b, T5c, T6, D1, D3 | AT-1, AT-7, AT-9 |
| T8 | `/hire` page: sponsored R through the same code, sponsor allowlist, rendering of every record field, disclosures | U | 3 | T6 (schema), T7 for real data | H-1..H-4 |
| T9 | README, ARCHITECTURE, HACKATHON disclosure (new public components; private pre-existing binary if D2-A), claims and non-claims of requirements sections 5–6 | U | 1.5 | T7 | section 5, 6 |
| T10 ★ | Deployment and failure tests on the witness (design 12 for the chosen D1 branch): AT-2, AT-3, AT-5 (S restart), AT-8, AT-12; clean install AT-10 on each supported platform; an outside smoke test | A + I | 5 | T7, T8 | AT-* |
| T11 ★ | Final review round (whole diff), evidence files, review records | A | 2 | T10 | — |
| T12 | Contingency, freeze | — | 3–5 | — | — |

Person-hours: about 47 with D2-A (about 56 with D2-B); elapsed about 35 with three implementation lanes in parallel
from T2 to T6.

## Parallel schedule (elapsed hours from start)

```
 0 ──2.5── T1 (A) ─────────────────────────────────────────────────────────────────────────────
           │ I: T2a ─ T2b ─ T2c ─ T3a (─ T3b)                     ≈ 10–12h
           │ R: T4a ─ T4b ─ T4c ─ T4d ─ T6                         ≈ 12–14h (D2-A) / 20h+ (D2-B)
           │ W: T5a ─ T5b ─ T5c                                    ≈  8h, then helps U or fixes
 ~15 ───── T7 integration (A, lanes on fixes)                      4h
 ~19 ───── T8 /hire (U) ∥ T9 docs (U) ∥ T10 deployment+failures (A+I)   5h
 ~25 ───── T11 review, T12 contingency                             ≤ 10h
 ~35 ───── freeze (2026-12-06 18:00 JST)
```

With D2-B the R lane is the critical path: start T4c directly after T4a and move T4d to lane W after T5c.

## Owner decisions that gate tasks

| Decision | Gates | Until decided |
|---|---|---|
| D1 placement | T7, T10 (deployment steps, origin) | Build both bindings of `Scheduler`; test against the demo host's gateway on a non-public port via SSH tunnel |
| D2 lab binary | T4c, T4d, T10 (AT-10 platforms) | Build T4c D2-A path (small); start D2-B crypto only after the decision |
| D3 ENS name | T7 real part, T8 | Doubles and a configuration placeholder; no name in code |
| D4 npm | T4d install line, T9 | Document `<release>` placeholders; git-tag install works without publication |

## Human-sensitive steps (never done by an agent without the owner's explicit go-ahead)

DNS and Caddy changes (D1), AWS resizing (D1-B), release-asset publication of the binary (D2-A), npm publication
(D4), ENS record setting with the owner's wallet (D3), merges, deployments that enable public admission, model API
spend beyond the bounded test budget.

## Execution record

(Filled in as tasks land: commit, tests, review outcome.)
