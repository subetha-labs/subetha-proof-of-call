# Witness (design c): tasks

Status: v1.3, 2026-12-05. Implements [`witness-design.md`](witness-design.md). Lanes are the file-ownership lanes
of design section 13 (A author, I infrastructure, R requester, W worker and ENS, U page and docs). Hours are
estimates of focused work. v1.1 and v1.2 apply the two independent review rounds (estimates recounted, schedule
redrawn dependency-correct, ownership completed, D2-B scope reduction made explicit). v1.3 applies the T1 findings
(design 14.1): T3b required, T2a–T3a scopes adjusted.

**Freeze: 2026-12-06 18:00 JST.** After the freeze: no new features, only fixes found by the acceptance runs. The
remaining eight hours before the deadline (2026-12-07 02:00 JST) are the owner's video and submission.

Each task ends with: its tests run for real (`npm run types`, `npm test`), the staged diff checked for secrets, an
independent Codex CLI review of the meaningful ones (marked ★), and a commit on the task branch. A skipped test is
not a passed test.

## Order

| # | Task | Lane | Hours | Depends on | Requirements |
|---|---|---|---:|---|---|
| T1 ★ | **Freeze.** Answer design section 14 (C1, C2, C3, C5, C7, C9 are gates; C8 informs 6.1) by reading the Router and running the lab locally; write `packages/protocol/src/witness.ts` (formats, strict parsers, signing-text and canonical-JSON builders with frozen test vectors, and the `ExecutionTransport`, `RouterFactsPort`, `Scheduler`, `CallPort`, `ProofCheck` signatures); revise the design where a gate answered "no". **Ask the owner for D2 now.** | A | 3 | — | all |
| T2a | Gateway HTTP surface: `POST /v1/executions` (steps 1–12 of design 4.2; no used-signature set, the purchase latch), `GET /v1/executions/{id}`, `GET /v1/witness`, fixed reason codes; against a `RouterFactsPort` double | I | 3 | T1 | X-1..X-3 |
| T2b | Execution store and state machine: owner lock, per-payment admission transaction with single-file publication, latch before spawn, idempotent `POST`, `execution_not_found`, restart recovery (containment check on the unit's `cgroup.procs`, publication recovery, re-prove after removing a partial bundle), tombstones and retention | I | 3.5 | T1 | X-4, X-5 |
| T2c | Executor runner (containment: executors stay in the service unit's control group, `KillMode=mixed` kept, per-execution process-group supervisor, no transient scopes; runtime directory on tmpfs with `RuntimeDirectoryPreserve=restart`; fresh executor directory; no bodies in logs; cleanup on every path); scheduler with the ticket contract (FIFO + shared binding with `LiveService`'s lab step), slots *(cut-able)* and admission switch. On the demo host: one session and prove in the runtime directory, and one re-prove from saved session output (C5) | I | 3.5 | T2b | X-6..X-9 |
| T3a | Router facts adapter: caller-authorized lookup (design 4.3 (a)), then the loopback facts read (4.3 (b)); `finalOrderB64` handled as a bearer secret | I | 1 | T1 | X-2, X-3 |
| T3b | **Required (C1 = no).** Router-repo branch: record the inbound payer on the private purchase's settle row; loopback facts read with ownership checked as in 4.3 (b), returning `finalOrderB64` from the work directory after checking it against `headerSha256` and the Router's own derivation (design 4.4); no change to the public projection (C3 = yes); own review | I | 3 | T1 | X-2, X-3 |
| T4a0 | Add `viem` (and any other new dependency the lanes need) to `package.json` and the lockfile, first thing after T1 | R | 0.5 | T1 | — |
| T4a | `ExecutionTransport`; `LocalHandoffTransport` (plan-call step 8 and `readWorkerOutput` behind it, `WorkResult` kept, `local-handoff.json` persisted; all existing tests green); changed artifact-write order in `plan-call`; finalize through a staging file and atomic publication, `finalOrderSha256` over the canonical bytes; `call_execution` ledger events; durable execution request and the resume table of design 6.1 | R | 3.5 | T4a0 | Q-1..Q-3 |
| T4b | `WitnessTransport` (7.3 text from R's own record, start, collect with digest check, ambiguity → `GET` only) | R | 2 | T4a | Q-3, X-5 |
| T4c | `ProofCheck` in `verdict.ts` and both predicate branches with cross-mode tests; D2-A path; D2-B *(if chosen)* TS crypto, Router-bound digest, differential tests | R | A: 1.5 / B: +8–10 | T4a, D2 | Q-4, Q-5 |
| T4d | Packaging: vendored Router client with MIT notice, `packages/toolkit` (`poc setup`, `poc mcp`, `poc audit`), catalogue client; D2-A binary installer with pinned checksums | R | 3 (+1 D2-A) | T4b | P-1..P-3, Q-8 |
| T5a | ENS resolver port: block-hash pinning or re-check, CCIP-Read off, MCP endpoint required, refusals; `safe-fetch` with address normalization and pinned transport, socket-destination tests | W | 3 | T1, T4a0 (viem) | N-1..N-5 |
| T5b | Signing: acceptance and answer texts (protocol builders), sign/verify with viem, mutation tests for every line | W | 1.5 | T1, T4a0 (viem) | K-2, K-3, K-6 |
| T5c | Worker service: MCP tools with idempotent semantics, persisted task store, restart rule, `CallPort` in `agent.ts`, brains reused, limits, no-call brain | W | 4.5 | T5b | K-1..K-8 |
| T6 | Hire orchestrator with the seq state machine and resume; `audit.ts` (read-only audit); requester MCP tool changes | R | 4.5 | T4b, T4c, T5a, T5b | Q-6, Q-7, Q-9, G-4 |
| T7 ★ | Integration 1: one real R→S call from the owner's laptop against the gateway on the demo host (admission off for others, SSH tunnel); then one real R→W→S hire with the ENS worker | A | 4 | T2*, T3a, T3b (reviewed, and its build running on the witness Router with the owner's go-ahead), T4b, T5c, T6, D3 | AT-1, AT-7, AT-9 |
| T8 | `/hire` page: sponsored R through the same code, sponsor allowlist, rendering of every record field, disclosures | U | 3 | T7 | H-1..H-4 |
| T9 | README, ARCHITECTURE, HACKATHON disclosure (new public components; private pre-existing binary if D2-A), claims and non-claims of requirements sections 5–6 | U | 1.5 | T8 | sections 5, 6 |
| T10 ★ | Deployment (design 12, D1 branch chosen) and failure tests on the witness: AT-2, AT-3 (named real cases), AT-5 (S process restart), AT-8, AT-12; clean install AT-10 on each supported platform; an outside smoke test | A + I | 5 | T7, T8 | AT-* |
| T11 ★ | Final review round (whole diff), evidence files, review records | A | 2 | T10, T9 | — |
| T12 | Contingency, freeze | — | 3–5 | — | — |

**Person-hours (D2-A, with T3b, without contingency):** A 14 (T1 3, T7 4, T10 5, T11 2), I 14 + 5 (its own share
of T10) = 19, R 16, W 9, U 4.5 → about **63 person-hours** (T1 made T3b required). With D2-B +8–10 on lane R. Person-hours
are not elapsed hours: the elapsed plan below fits about 35 hours only with three implementation lanes in parallel
and only if D2 is decided during T1.

## Schedule (elapsed hours from start; dependency-correct, D2-A)

```
 0.0 ─ T1 freeze (A, 3h); owner asked for D2
 3.0 ─ R: T4a0 0.5
 3.0 ─ I: T3b 3 ─ T2a 3 ─ T2b 3.5 ─ T2c 3.5 ─ T3a 1       ends 17.0 (T3b first: its review and the owner's
         deployment decision run while T2 is built)
 3.5 ─ R: T4a 3.5 ─ T4b 2 ─ T4c 1.5 ─ T6 4.5 ─ T4d 4        ends 19.0   (critical path)
 3.5 ─ W: T5b 1.5 ─ T5a 3 ─ T5c 4.5                         ends 12.5, then fixes
19.0 ─ T7 integration (A, 4h; lanes on fixes)               ends 23.0
23.0 ─ T8 /hire (U, 3h)                                     ends 26.0
26.0 ─ T10 deployment + failure tests (A + I, 5h) ∥ T9 docs (U, 1.5h)   ends 31.0
31.0 ─ T11 review (A, 2h)                                   ends 33.0
33.0 ─ T12 contingency                                       2h left before the 35h freeze
```

T6 needs T5a and T5b (done at 8.0) and T4c (done at 10.5): it starts at 10.5 on lane R. T4d can run on lane W after
T5c (from 12.5) instead of on R; that **ownership transfer of `packages/toolkit/**` and `packages/router-client/**`
to W** is recorded in the execution record before W edits them, and brings lane R's end to 15.0; T7 still waits for
lane I (17.0, including T3b and the owner's go-ahead to run its build on the witness Router), so T7 starts at 17.0
(about 2h more contingency).

Consequences:

- D1 defaults to branch A (demo host) for building; D1-B would add 6–10 infrastructure hours plus a containment
  design (design 12) and is outside this budget.
- **D2-B does not fit as scheduled.** R's crypto work (+8–10h) puts T7 at about 23–25 even with the T4d transfer,
  and the serial T7 → T8 → T10 → T11 tail (14h) then ends at 37–39, past the freeze. If the owner chooses D2-B, the
  scope is reduced at once, before T2: (1) the T4d transfer to W above; (2) T8 `/hire` reduced to the pinned no-call
  contrast plus one live hire view (2h instead of 3); (3) slots, the second worker name and the live catalogue
  endpoint cut. Every real run the requirements make mandatory (section 4: AT-1, AT-2, AT-3 named cases, AT-5 S
  restart, AT-7 wrong key, AT-8 one change, AT-9, AT-10, AT-12) stays real; none is silently replaced by a double.
  Even so the end is about 36–38, past the 35-hour freeze. **So D2-B is not schedulable as the requirements stand:**
  choosing it needs, before T2, an owner decision that revises requirements section 4 (which real runs move after
  the freeze or are dropped) and accepts that the contingency is gone; without that decision the plan is D2-A.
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
spend beyond the bounded test budget, Router-repository merges (T3b), and running the T3b Router branch build on the
demo host's witness Router before that branch is merged (needed by T7; ask when T3b's review passes).

## Execution record

(Filled in as tasks land: commit, tests, review outcome, ownership transfers.)

- **T1, part 1 (answers to C1–C9)**, 2026-12-05: design v1.3 section 14.1 and the changes it forced; tasks v1.3.
  Evidence by reading the Router (commit `6393ef7`), the lab's behaviour and `live/`; one local experiment (C2) with
  fixture inputs. Independent review round 3 (`reviews/witness-spec-review3.md`): REVISE, 6 must and 4 should, all
  applied in v1.3 (none declined); not re-reviewed. Part 2 (`packages/protocol/src/witness.ts` with frozen vectors)
  and the D2 question to the owner remain.
- **T1, part 2 (frozen formats)**, 2026-12-05: `packages/protocol/src/witness.ts` (types, strict parsers, canonical
  JSON, canonical final-order bytes, the three signing texts, digests, bundle and Router binding checks, port
  interfaces) and `tests/witness-protocol.test.ts` (frozen vectors); stricter readings in design 14.2. `npm run types`
  and `npm test` pass. Independent review round 4 (`reviews/witness-t1b-review.md`): REVISE, 1 must, 1 should, 1 nit,
  all applied; not re-reviewed. The D2 question to the owner remains.
