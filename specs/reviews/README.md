# Review records

Every meaningful step of this project was reviewed by a second model before it was merged or put on the public host:
the author worked with Claude Code, and the independent reviewer was the Codex CLI (`gpt-6-astra`, read-only
sandbox). Each round is kept here as the prompt given to the reviewer and the reviewer's output, unedited except that
local absolute paths were replaced by `<repo>`, `<router-repo>` or `<local-path>`. The diffs that were appended to
the prompts are not copied; they are the commits themselves.

All rounds below took place on 2026-12-04 unless a file says otherwise. "must" means the reviewer said the finding
blocks the step; "should" is follow-up.

## The loop, in order

| # | Subject | Files | Verdict | must / should | What happened to the findings |
|---|---|---|---|---|---|
| 1 | Requirements of the Proof of Call flow | `ad-req-review1(-prompt).md` | REVISE | see file | All applied in requirements v1.1 |
| 2 | Design, implementation, tests, demo and evidence of the first version | `impl-review1(-prompt).md` | REVISE | 3 / 5 | All must and should applied |
| 3 | Demo video material (four rounds, run by the video-preparation session) | `video-material-review1.md` to `video-material-review4.md` | see files | see files | See files |
| 4 | Blind outside-judge test 1 | `blind-judge-tests.md` | Could not operate the demo | — | A public live demo was built; inaccurate "open source" statements corrected |
| 5 | Public live demo service, first review | `live-review1(-prompt).md` | REVISE | 3 / 8 | All 11 applied (durable budget reservations, payment status from the ledger, POST-only run creation, and eight hardening items) |
| 6 | Live demo service, after fixes | `live-review2(-prompt).md` | REVISE | 3 / 9 | All 12 applied (corrupt or missing budget file, clock rollback, and nine hardening items) |
| 7 | Live demo service, second round of fixes | `live-review3(-prompt).md` | APPROVE WITH CHANGES | 0 / 3 (+2 nits) | All applied; paid runs were switched on after this round |
| 8 | Agent mode and the public MCP endpoint | `agent-review1(-prompt).md` | REVISE | 8 / 4 | All 12 applied |
| 9 | Blind outside-judge test 2 (against the public demo) | `blind-judge-tests.md` | Operated end to end in under 6 minutes | — | Ten rough edges fixed; one suggestion (publishing proof bundles) not done, listed as a known limit |
| 10 | Agent mode after fixes | `agent-review2(-prompt).md` | REVISE | 2 / 3 (+1 nit) | All applied |
| 11 | Agent mode, second round | `agent-review3(-prompt).md` | REVISE | 1 / 2 | All applied |
| 12 | Agent mode, third round | `agent-review4(-prompt).md` | APPROVE | 0 / 0 | Merged (pull request #1) and deployed |
| 13 | Demo concept consultation (not a code review: how to present the demo) | `demo-concept-consult(-prompt).md`, arriving with pull request #2 | — | — | The package in `specs/demo-concept.md` |
| 14 | New landing page, pinned recorded runs, one report style | `polish-review1(-prompt).md` | REVISE | 2 / 4 | All 6 applied |
| 15 | Landing page after fixes | `polish-review2(-prompt).md` | APPROVE WITH CHANGES | 0 / 2 (+1 nit) | All applied after merge: a task without a verdict reports `quotes: "unavailable"` instead of `none_submitted`; a keyboard-only browser test (real key presses: Tab to the button, Enter, Tab through both panels' links, Space to collapse); `specs/agent-mode.md` documents the zero-claim case and the older `none_matched` records |
| 16 | Requester-side MCP server (your own agent hires a subagent) | `requester-review1(-prompt).md` | REVISE | 5 / 3 | All 8 applied |
| 17 | Requester-side MCP server after fixes | `requester-review2(-prompt).md` | REVISE | 1 / 2 | All 3 applied |
| 18 | Requester-side MCP server, last round | `requester-review3(-prompt).md` | APPROVE | 0 / 0 | Merged (pull request #3) |
| 19 | Witness (design c): requirements, design and tasks, draft v1 (no code) | `witness-spec-review1(-prompt).md` | REVISE | 7 / 13 | All 20 applied in v1.1 of `../witness-*.md` (fail-closed final order, ownership kept by the facts read, seq state machine, executor fencing, discriminated proof check, mapped-address SSRF guard, idempotency before admission, schedule recount) |
| 20 | Witness specs v1.1, re-review | `witness-spec-review2(-prompt).md` | REVISE | 7 / 3 (round 1: 5 must and 9 should resolved, the rest partly) | All 10 applied in v1.2 (containment before spawn, admission as one transaction, re-POST after `execution_not_found`, purchase recovery per write boundary, seq lookup first, worker restart continuation, Router attested digest in both modes, slot binding, schedule). v1.2 not reviewed again; its first check is the T1 review |
| 21 | Witness task T1: answers to C1–C9 (Router, lab, demo host) and the full specs | `witness-spec-review3(-prompt).md` | REVISE | 6 / 4 (C1, C3, C4, C6, C7, C8 ok) | All 10 applied in v1.3 (local hand-off input persisted, final order re-acquired before every session, atomic finalize, recovered proofs through the scheduler, completed formats, D2-B needs a requirements decision, lock takeover after the containment check, D1-B containment, schedule, body-free lab logs). Not re-reviewed; next check is T1 part 2 |
| 22 | Witness task T1 part 2: frozen formats in `packages/protocol/src/witness.ts` and their test vectors | `witness-t1b-review(-prompt).md` | REVISE | 1 / 1 (+1 nit) | All applied (surrogate-safe supplied text, final-order size guard for escaped headers, EIP-55 wording and test); recorded in `../witness-design.md` 14.2 and 16. Not re-reviewed |
| 23 | Witness gateway (T2a–T2c, T3a): HTTP surface, store, executor runner, scheduler, Router facts adapter | `witness-gateway-review.md` | REVISE | 3 / 1 | All applied (scheduler fenced after a cleanup failure, uncertain durability fails closed, tickets tracked apart from records, tombstoned bundles reconciled) |
| 24 | Witness gateway, round-1 fixes and the final T3b facts read | `witness-gateway-review2.md` | REVISE | 2 / 1 | All applied with regression tests (fence re-checked before a dispatched job, fatal state checked after every await, leftover bundles of failed records reconciled); not re-reviewed |
| 25 | Requester transport, staged finalize, ledger events, proof check (T4a–T4c) | `witness-requester-review1(-prompt).md` | REVISE | 3 / 5 | All applied (Router binding before every witness decryption, no witness-to-local downgrade, unrelated deletion restored, terminal refusals kept, verify lock, bounded bodies) |
| 26 | Requester transport after fixes | `witness-requester-review2(-prompt).md` | REVISE | 0 / 3 | All applied (GET before re-POST on recovery, crash-boundary tests, no re-sign on unexpected statuses) |
| 27 | Hire orchestrator and read-only audit (T6) | `witness-requester-t6-review1(-prompt).md` | REVISE | 6 / 2 | All applied (pending seqs resumed before polling, audit derives validity from evidence, full Router predicate, quotes on fresh plaintext, supplied digests recomputed, call number asserted under the lock) |
| 28 | Hire orchestrator and audit after fixes | `witness-requester-t6-review2(-prompt).md` | REVISE | 4 / 2 | All applied (missing supplied text, expired acceptance refused before spending, missing proof check reported, verdict identity checked); not re-reviewed |
| 29 | Worker and ENS lane (T5a–T5c): ENS resolver, guarded fetch, signatures, worker service | `witness-worker-review(-prompt).md` | REVISE | 5 / 2 | All applied (invalid status no longer crashes the requester, exclusive stale-lock takeover, timers for recovered tasks, timeout stops the model loop, unbounded CLI model refused, no-call label kept, unrelated deletion restored) |
| 30 | Worker and ENS lane after fixes | `witness-worker-review2(-prompt).md` | REVISE | 1 / 0 (round 1: all 7 resolved) | Applied (an HTTP 101 upgrade or early close rejects instead of hanging, with a real TLS test); not re-reviewed |
| 31 | Witness deployment preparation: shared scheduler binding, gateway mount, systemd, Caddy, rollout runbook | `witness-deploy-review(-prompt).md` | REVISE | 4 / 1 | All applied (containment with the runtime, failed start opens nothing, strict worker path allowlist, Router restart only after draining purchases, binary size units) |
| 32 | Witness deployment after fixes | `witness-deploy-review2.md` | REVISE | 2 / 0 | Applied (a fence after reservation stops new payments; Router restart only after an applied admission pause); not re-reviewed |
| 33 | Requester toolkit `poc` (T4d) and lane U items | `witness-toolkit-review(-prompt).md` | REVISE | 3 / 4 | All 7 applied (no token echoed in errors, binary hash checked before every run, trusted Router recipient enforced before the key is read, bounded catalogue read, audit answer path, platform check, secret files read from one descriptor) |
| 34 | Requester toolkit, readback | `witness-toolkit-review2(-prompt).md` | APPROVE WITH CHANGES | 0 / 4 | All applied (binary check/use guarantee narrowed in writing, FIFO refused, key not read at startup, audit-path tests) |
| 35 | ENS hire path: lane W plugged into lane R | `witness-ens-hire-review(-prompt).md` | REVISE | 2 / 0 | Both applied (snapshot chosen under the hire lock, ENS configuration checked before the budget lock) |
| 36 | ENS hire path after fixes | `witness-ens-hire-review2(-prompt).md` | APPROVE | 0 / 0 | — |
| 37 | ENS hire wired into `poc mcp` | `witness-ens-seam-review(-prompt).md` | REVISE (no verdict line; must findings) | 2 / 1 | All applied (ENS hires stop on shutdown, `resolve_worker` results pass the secret guard, shared quote pacing) |
| 38 | ENS seam after fixes | `witness-ens-seam-review2(-prompt).md` | REVISE (no verdict line; must finding) | 1 / 1 | Both applied (a stop before or during pacing plans nothing; tests for the stop points); not re-reviewed |
| 39 | Walletless `/hire` page (T8) | `witness-hire-page-review(-prompt).md`, disposition in `witness-hire-page-review-disposition.md` | REVISE | 4 / 3 | All applied (uncertain payments feed the pause, no-call contrast rendered, commitments not shown as spending, snapshot shown, refresh stampede, failure tests) |
| 40 | `/hire` page after fixes | `witness-hire-page-review2(-prompt).md` | REVISE | 2 / 0 | Both applied (Router-confirmed paid calls only, terminal states for recovered hires); not re-reviewed |
| 41 | T7 catalogue fix found in the first real remote hire | `../../evidence/witness-t7-20261204T174746Z-review.md` | REVISE, then APPROVE | 2 findings (medium, low) / then 0 | Both applied, approved on re-review |
| 42 | Submission documentation for the witness, toolkit and ENS work (T9) | `witness-docs-review(-prompt).md` | REVISE | 5 / 3 | All applied (limits stated where claims are made, verdict `nonClaims` described accurately, ENS wording narrowed to the signature's scope, worker key wording, `/hire` marked as being deployed, vendored client excluded from "new", index table, shorter first screen) |
| 43 | Submission documentation after fixes | `witness-docs-review2(-prompt).md` | REVISE | 1 / 2 (round 1: 6 resolved, 2 partly) | All applied (first way in says `/hire` is being deployed and points to the recorded run; toolkit statement called partial; worker key parentheticals removed); not re-reviewed |
| 44 | `/hire` evidence, owner decisions D1–D4 corrected, witness-mode verdict `nonClaims` (code and docs) | `witness-docs3-review(-prompt).md` | REVISE | 1 / 2 | All applied (task verdicts of serve-task / `verify-task` read the witness context from the requester's call records, with a test; the evidence record names which facts come from the host's deployment log; the tasks document's owner decisions corrected); not re-reviewed |
| 45 | `/hire` after the second blind judge test (2026-12-05): recent hires and watch links on refusals, per-address limit 3/h, signed texts with `cast`/viem checks, ENS one-liners through the Universal Resolver, on-chain agent directory from ENSv2 subregistry events, one consolidated "does and does not prove" block | `judge-fixes-review(-prompt).md` | REVISE | 2 / 2 | All applied (the admission gate's own refusals carry the watch link; noscript insertion by replacement callback so `$` sequences reach the page unchanged; directory checks owners newest first; the answer text is rebuilt only from stored transcript texts), with tests |
| 46 | The same after fixes (2026-12-05) | `judge-fixes-review2(-prompt).md` | REVISE | 0 / 2 | Both applied (owner checks rotate across reads so an agent behind expired labels is reached; labels kept in order of latest registration, at most 1,000, oldest dropped), with tests; not re-reviewed (no must) |
| 47 | Pre-freeze fixes of the PR #7 final review (2026-12-05): worker accept caps per hour/day and shorter deployed timeouts, ENS `ens_wrong_chain`, full task-verdict comparison in the audit, ended-hire guard (narrowed: `worker_gone` stays resumable), constant-time slot token, `reservedCalls` rename, MCP restart limit documented, worker store on the shared durable writer | `pr7-fixes-review(-prompt).md` | REVISE | 1 / 1 | Both applied: a failed task-store write is fail-stop (the service refuses every later call, the process exits for systemd to restart, the restart rule recovers), with fault-injection tests for acceptance and supply |
| 48 | The same after the fail-stop change | `pr7-fixes-review2(-prompt).md` | REVISE | 0 / 1 | Applied: store reads and writes in the three timer callbacks and in `finish` are fail-stop too, with a wall-timer read-failure test |
| 49 | The same, round 3 | `pr7-fixes-review3(-prompt).md` | APPROVE | 0 / 0 (1 nit) | Nit not applied (fault injection for the recovery and supply timers in addition to the wall timer) |

Rounds 14 to 18 reviewed work in pull requests #2 and #3, both merged on 2026-12-04. Rounds 19 to 43 took place on
2026-12-04 and 2026-12-05 (JST) on branch `task/witness-c`, the lane branches and `task/witness-integration`. The Router
side of the witness work (the facts read, Router pull request #235: request changes, then approve) and of the zkTLS
source publication (#236: approve with changes, then readback approve with changes) are recorded in the Router
repository (`docs/witness-facts.md`, `docs/zktls-public-import.md`).

In numbers: 14 review rounds on this repository's requirements, design and code (plus four on the video material and
one demo consultation); two ended in APPROVE and two in APPROVE WITH CHANGES; the rounds with counted findings
(all but round 1) raised 28 must and 45 should findings, all applied; and two blind outside-judge tests.

The witness work added rounds 19 to 41: 22 rounds on its specs and code (rounds 19–40) raised 65 must and 51 should
findings, all applied (none declined; where a lane's budget allowed one re-review, the last fixes were not reviewed
again, as each row says); one ended in APPROVE (36) and one in APPROVE WITH CHANGES (34); round 41 (two findings) ended
in APPROVE. The documentation rounds 42–43 raised 6 must and 5 should findings, all applied.

## The Router side

The Router's credential-handover entry and its hosted enabling were built in the Router repository during the same
event. Their requirements, design, task and implementation reviews (five, four, one and four rounds) and the review
of the hosted enabling change are in [`../router-credential-handover/reviews/`](../router-credential-handover/reviews/),
indexed in [`../README.md`](../README.md).

## What the reviewers could and could not do

The reviewer ran in a read-only sandbox. It read code, ran the type check, and in several rounds reproduced a
finding with a small in-memory probe. It could not run the test suite (the test runner needs to write a cache), and
it could not reach the public host. Tests, sabotage checks (breaking a fix to see a test fail) and live runs were
done by the author's side and are reported in the pull requests and in `evidence/`.

One finding was declined rather than applied, on the Router side: a reviewer asked that upstream URLs be kept out of
the journal. The requirements make only the buyer's order value secret, and the design persists the URL on purpose;
the reason is recorded in the Router's task document.
