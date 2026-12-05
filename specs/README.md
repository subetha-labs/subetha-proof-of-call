# specs/

The specification, prompt and review artifacts used to direct AI tools, as the event rules require for spec-driven development.

| File | What |
|---|---|
| `proof-of-call-requirements.ja.md` | Requirements v1.1 for the Proof of Call flow, as written (Japanese original) |
| `proof-of-call-requirements.md` | The same requirements in English (condensed, faithful) |
| `proof-of-call-design.md` | Design of the two role tools, the file formats, the policy check, the ledger and the verdict |
| `reviews/ad-req-review1-prompt.md` | Prompt given to the independent reviewer (Codex CLI, `gpt-6-astra`) for the requirements |
| `reviews/ad-req-review1.md` | The reviewer's output (verdict REVISE; all findings applied in v1.1) |
| `reviews/impl-review1-prompt.md` | Prompt given to the independent reviewer (Codex CLI, `gpt-6-astra`) for the design, implementation, tests, demo and evidence |
| `reviews/impl-review1.md` | The reviewer's output (verdict REVISE: 3 must-fix, 5 should-fix, 2 notes). All must-fix and should-fix findings and the receipt-check note were applied in the commits that follow it |
| `reviews/*` (other files) | The later rounds (live demo service, agent mode, landing page, requester server, video material) and the blind-judge summary; see `reviews/README.md` |
| `agent-mode.md` | Requirements and design of agent mode: a worker model chooses among the mandated APIs; per-call verdicts, the ledger-derived paid-call history, quote matching, and the public MCP worker endpoint |
| `requester-agent.md` | Requirements and design of the requester MCP server (your own agent sets the mandate and hires a subagent), with the table of who runs the TLS session in each flow and what is and is not isolated |
| `demo-concept.md` | How the demo is presented: the problem with the dry version, the chosen package ("Same answer. Different evidence."), exact first-screen copy, what may and may not be claimed, the video beat sheet, and the risk that a mark is read as "the answer is true". Built and live on the landing page |
| `witness-requirements.md` | Requirements of design (c): SubEtha operates Router, TLS executor and loopback Verifier as an explicitly trusted witness; the requester toolkit, the walletless `/hire` page and an ENS-discovered worker; acceptance tests, claims and non-claims, open owner decisions D1–D4 |
| `witness-design.md` | Its design: execution gateway endpoints and binding, execution state machine and recovery, requester transport, hire orchestrator and seq state machine, signing payloads, ENS resolver and fetch guard, worker service, file ownership lanes |
| `witness-tasks.md` | Its ordered tasks with hours, lanes, the dependency-correct schedule and the cut line |
| `reviews/witness-spec-review1..2(-prompt).md` | The two independent review rounds of those three documents |
| `requester-executor-requirements.md` | Requirements of requester-executor mode (the requester's own machine runs the TLS session and the proof, through an authenticated Verifier front on the witness host) and of zUSDC inbound for the private purchase: roles and data, stages of availability, disclosures, acceptance criteria |
| `requester-executor-design.md` | Its design: the session wire contract, the Verifier front, the requester transport and gated supervisor, records and verdicts, mode selection, the exact disclosure strings, tests, operations, and zUSDC inbound |
| `requester-executor-tasks.md` | Its tasks, file ownership, review gate and execution record (which tasks are built and reviewed; what is not deployed). `requester-executor.md` is the index of the three |
| `worker-executor-requirements.md` | Requirements of worker-executor mode (the hired worker runs the TLS session and the proof on its own host, under an execution grant the requester registers with the witness): roles and data, the body-privacy property and its three states, disclosures, acceptance criteria, gates |
| `worker-executor-design.md` | Its design: the sequence of one call, deadlines, the wire contract of the grant, the witness's registration and grantee path, the worker's executor, verification and attribution, the disclosure strings by body-privacy state, tests and experiments |
| `worker-executor-tasks.md` | Its tasks, file ownership, review gate and execution record (which parts are built and reviewed; nothing of the mode is deployed) |
| `requester-crash-recovery.md` | Requester locks that survive a real kill: owner records and takeover of a confirmed-dead owner's lock (specified; the lock module exists, not yet used by the requester) |
| `reviews/README.md` | **Index of the review loop**: every review round in order, with verdicts and what happened to the findings, and the two blind outside-judge tests |
| `reviews/demo-concept-consult-prompt.md` | Prompt of the product consultation with Codex CLI (`gpt-6-astra`) on the demo concept (not a code review) |
| `reviews/demo-concept-consult.md` | Its output: six independent concepts, a critique of the shortlist, a recommended package and beat sheet. `demo-concept.md` records what was taken and what was cut |

Local absolute paths in the review artifacts were replaced by `<router>`, `<zktls-lab>`, `<local-path>` or `<repo>` (this repository's root); nothing else was edited. The project was called "SubEtha Delegate" when those reviews were written, and the reviewed files were then named `agent-delegation-*`.

## Router credential handover (`router-credential-handover/`)

The Router's credential-handover entry was specified and built in the Router repository during the event (branch `task/credential-handover`, merged into `main` as pull request #232; enabled on the hosted Router by #233). Its specification and review artifacts are copied here so that the whole spec-driven record is in the submission repository. The source of truth stays in the Router repository under `docs/credential-handover-*.md`.

| File | What |
|---|---|
| `router-credential-handover/credential-handover-requirements.md` | Requirements v2.4 (Japanese, as written) |
| `router-credential-handover/credential-handover-design.md` | Design v3.1 (Japanese, as written) |
| `router-credential-handover/reviews/ch-req-review1..5(-prompt).md` | Five rounds of independent requirements review (Codex CLI, `gpt-6-astra`): prompts and outputs |
| `router-credential-handover/reviews/ch-design-review1..4(-prompt).md` | Four rounds of design review: prompts and outputs |
| `router-credential-handover/reviews/ch-tasks-review1(-prompt).md` | Task breakdown review |
| `router-credential-handover/credential-handover-tasks.md` | Task breakdown v1.1 with the execution record (commits per task, test results, review outcomes) |
| `router-credential-handover/credential-handover-acceptance.md` | How to try the entry locally, the buyer's response table, the recipient rule, and the record of the testnet USDC purchase |
| `router-credential-handover/reviews/ch-impl-review1(-prompt).md` | Implementation review 1 (config, store, vault, adapters, rail) |
| `router-credential-handover/reviews/ch-impl-review2(-prompt).md` | Implementation review 2 (core, HTTP, composition, wire tests): REVISE with three findings; two applied, one declined with the reason recorded in the tasks document |
| `router-credential-handover/reviews/ch-impl-review3(-prompt).md` | Narrow re-review of the fixes for review 2: REVISE with two should-fix findings on the promotion cap counter; both applied (not re-reviewed) |
| `router-credential-handover/reviews/ch-impl-review4(-prompt).md` | Narrow re-review of the fix for review 3: APPROVE, no findings |
| `router-credential-handover/handover-hosted-enable.md` | Requirements and design for enabling the entry on the hosted Router (zUSDC, stop switch, ingress rule, deployment steps, rollback rule), with its review record (Japanese, as written) |
| `router-credential-handover/reviews/hhe-review1(-prompt).md` | Review of the hosted enabling change: REVISE with one must-fix and one should-fix, both addressed |
| `router-credential-handover/reviews/impl-brief.md` | The brief given to the implementation agents |

Local absolute paths in these copies were replaced by `<router-repo>` or `<local-path>`; nothing else was edited.
