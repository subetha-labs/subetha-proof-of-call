# Witness (design c): tasks

Status: v1.1, 2026-12-05. Implements [`witness-design.md`](witness-design.md). Lanes are the file-ownership lanes
of design section 13 (A author, I infrastructure, R requester, W worker and ENS, U page and docs). Hours are
estimates of focused work. v1.1 applies the first independent review (estimates recounted, schedule redrawn,
ownership completed).

**Freeze: 2026-12-06 18:00 JST.** After the freeze: no new features, only fixes found by the acceptance runs. The
remaining eight hours before the deadline (2026-12-07 02:00 JST) are the owner's video and submission.

Each task ends with: its tests run for real (`npm run types`, `npm test`), the staged diff checked for secrets, an
independent Codex CLI review of the meaningful ones (marked ★), and a commit on the task branch. A skipped test is
not a passed test.

## Order

| # | Task | Lane | Hours | Depends on | Requirements |
|---|---|---|---:|---|---|
| T1 ★ | **Freeze.** Answer design section 14 (C1, C2, C3 if D2-B, C5, C7 are gates) by reading the Router and running the lab locally; write `packages/protocol/src/witness.ts` (formats, strict parsers, signing-text and canonical-JSON builders with frozen test vectors, and the `ExecutionTransport`, `RouterFactsPort`, `Scheduler`, `CallPort`, `ProofCheck` signatures); revise the design where a gate answered "no". **Ask the owner for D2 now.** | A | 3 | — | all |
| T2a | Gateway HTTP surface: `POST /v1/executions` (steps 1–12 of design 4.2), `GET /v1/executions/{id}`, `GET /v1/witness`, fixed reason codes, used-signature set; against a `RouterFactsPort` double | I | 3 | T1 | X-1..X-3 |
| T2b | Execution store and state machine: owner lock, exclusive creation, latch before spawn, idempotent `POST`, restart recovery with child fencing and publication recovery, tombstones and retention | I | 3 | T1 | X-4, X-5 |
| T2c | Executor runner (process group, recorded pid/start time, tmpfs, no bodies in logs, cleanup on every path); capacity pool and slots *(slots cut-able)*; scheduler (FIFO + shared binding with `LiveService`'s lab step) and admission switch | I | 3.5 | T2b | X-6..X-9 |
| T3a | Router facts adapter, caller-authorized (design 4.3 (a)) | I | 1 | T1 | X-2, X-3 |
| T3b | *Only if C1 (or C3 for D2-B) = no:* Router-repo branch: loopback facts read with ownership checked as in 4.3 (b); public projection gains `bundleSha256` if D2-B; own review | I | 3 | T1 | X-2, Q-4 |
| T4a | `ExecutionTransport`; `LocalHandoffTransport` (plan-call step 8 and `readWorkerOutput` behind it, `WorkResult` kept; all existing tests green); `call_execution` ledger events; durable execution request and resume procedure; add `viem` for lane W | R | 3 | T1 | Q-1..Q-3 |
| T4b | `WitnessTransport` (7.3 text from R's own record, start, collect with digest check, ambiguity → `GET` only) | R | 2 | T4a | Q-3, X-5 |
| T4c | `ProofCheck` in `verdict.ts` and both predicate branches with cross-mode tests; D2-A path; D2-B *(if chosen)* TS crypto, Router-bound digest, differential tests | R | A: 1.5 / B: +8–10 | T4a, D2 | Q-4, Q-5 |
| T4d | Packaging: vendored Router client with MIT notice, `packages/toolkit` (`poc setup`, `poc mcp`, `poc audit`), catalogue client; D2-A binary installer with pinned checksums | R | 3 (+1 D2-A) | T4b | P-1..P-3, Q-8 |
| T5a | ENS resolver port: block-hash pinning or re-check, CCIP-Read off, MCP endpoint required, refusals; `safe-fetch` with address normalization and pinned transport, socket-destination tests | W | 3 | T1, T4a (viem) | N-1..N-5 |
| T5b | Signing: acceptance and answer texts (protocol builders), sign/verify with viem, mutation tests for every line | W | 1.5 | T1 | K-2, K-3, K-6 |
| T5c | Worker service: MCP tools with idempotent semantics, persisted task store, restart rule, `CallPort` in `agent.ts`, brains reused, limits, no-call brain | W | 4.5 | T5b | K-1..K-8 |
| T6 | Hire orchestrator with the seq state machine and resume; `audit.ts` (read-only audit); requester MCP tool changes | R | 4.5 | T4b, T4c, T5a, T5b | Q-6, Q-7, Q-9, G-4 |
| T7 ★ | Integration 1: one real R→S call from the owner's laptop against the gateway on the demo host (admission off for others, SSH tunnel); then one real R→W→S hire with the ENS worker | A | 4 | T2*, T3a(/b), T4b, T5c, T6, D3 | AT-1, AT-7, AT-9 |
| T8 | `/hire` page: sponsored R through the same code, sponsor allowlist, rendering of every record field, disclosures | U | 3 | T7 | H-1..H-4 |
| T9 | README, ARCHITECTURE, HACKATHON disclosure (new public components; private pre-existing binary if D2-A), claims and non-claims of requirements sections 5–6 | U | 1.5 | T8 | sections 5, 6 |
| T10 ★ | Deployment (design 12, D1 branch chosen) and failure tests on the witness: AT-2, AT-3 (named real cases), AT-5 (S process restart), AT-8, AT-12; clean install AT-10 on each supported platform; an outside smoke test | A + I | 5 | T7, T8 | AT-* |
| T11 ★ | Final review round (whole diff), evidence files, review records | A | 2 | T10, T9 | — |
| T12 | Contingency, freeze | — | 3–5 | — | — |

**Totals (D2-A, without T3b and contingency):** A 14 (T1 3, T7 4, T10 5, T11 2), I 10.5 (plus its share of T10,
counted once under A), R 15, W 9, U 4.5 → about **53 person-hours** (review 1 counted about 48 on draft v1; v1.1 added
recovery, audit and test work). With T3b +3; with D2-B +8–10 on lane R. This fits the ~35 elapsed hours only with
three implementation lanes in parallel, and only if D2 is decided during T1.

## Schedule (elapsed hours from start; dependency-correct)

```
 0 ───3─── T1 freeze (A); owner asked for D2
 3 ─┬─ I: T2a 3 ─ T2b 3 ─ T2c 3.5 ─ T3a 1 (─ T3b 3)                    → 13.5 (16.5)  [elapsed]
    ├─ R: T4a 3 ─ T4b 2 ─ T4c 1.5 ─ T6 4.5 ─ T4d 4                       → 18   (D2-B: 26+)
    └─ W: T5b 1.5 ─ T5a 3 ─ T5c 4.5                                     → 12, then fixes / helps T4d
18 ───4─── T7 integration (A; lanes on fixes)                           → 22
22 ───3─── T8 /hire (U)                                                 → 25
25 ───5─── T10 deployment + failure tests (A + I)  ∥  T9 docs (U, 1.5)  → 30
30 ───2─── T11 review                                                   → 32
32 ───3─── T12 contingency                                              → 35 = freeze
```

The critical path is lane R (T4a → T4b → T4c → T6) into T7, T8, T10, T11. Consequences:

- D1 defaults to branch A (demo host) for building; D1-B would add 6–10 infrastructure hours and is effectively
  outside this budget.
- D2-B moves the critical path past the freeze unless T4d moves to lane W after T5c and provider breadth, the second
  worker name and slots are cut at once.
- Cut immediately (before T2): the second worker name, provider breadth beyond two APIs, the public record index,
  physical migration onto the existing Router host.

## Owner decisions that gate tasks

| Decision | Gates | Until decided |
|---|---|---|
| D1 placement | T7 public part, T10 (origin, DNS/Caddy) | Build on branch A; test through an SSH tunnel to a non-public port; no DNS or Caddy change |
| D2 lab binary | T4c, T4d, T10 (AT-10 platforms) | Requested during T1. Build the shared `ProofCheck` and the D2-A path (small); start D2-B crypto only after the decision |
| D3 ENS name | T7 real part, T8 | Doubles and a configuration placeholder; no name in code |
| D4 npm | T4d install line, T9 | Document `<release>` placeholders; the git-tag install works without publication |

## Human-sensitive steps (never done by an agent without the owner's explicit go-ahead)

DNS and Caddy changes (D1), AWS resizing (D1-B), release-asset publication of the binary (D2-A), npm publication
(D4), ENS record setting with the owner's wallet (D3), merges, deployments that enable public admission, model API
spend beyond the bounded test budget, Router-repository merges (T3b).

## Execution record

(Filled in as tasks land: commit, tests, review outcome, ownership transfers.)
