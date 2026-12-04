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

Rounds 14 to 18 reviewed work in pull requests #2 and #3, both merged on 2026-12-04. Rounds 19 to 22 took place on
2026-12-05 on branch `task/witness-c`.

In numbers: 14 review rounds on this repository's requirements, design and code (plus four on the video material and
one demo consultation); two ended in APPROVE and two in APPROVE WITH CHANGES; the rounds with counted findings
(all but round 1) raised 28 must and 45 should findings, all applied; and two blind outside-judge tests.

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
