# AI tool usage

ETHGlobal asks every submission to say where and how AI tools were used. This file is the record.

## Tools

- **Claude Code** (Anthropic; models Claude Fable 5.2 and Claude Opus 5.5) — requirements, designs, task breakdowns,
  code, tests, documentation, deployment steps and testnet runs, under the author's direction. A coordinating
  session split the work into parallel subagents (for example one building the live demo service while another
  reviewed hosting options), each with a written brief, and checked their results before anything was merged.
- **OpenAI Codex CLI** (model `gpt-6-astra`, read-only sandbox) — independent review of each requirements, design,
  task and implementation step, and one product consultation on how to present the demo. Its findings were applied
  before the next step, or declined with a recorded reason.
- **A context-free agent as a blind outside judge** — twice, an agent given only the public repository URL (no
  conversation, no local files, no keys) tried to operate the live demo as a judge's assistant would. The first test
  found that no outsider could run the central flow; the public live demo was built in response. The second operated
  it end to end with `curl` and listed rough edges, which were fixed. Summary: [`../specs/reviews/blind-judge-tests.md`](../specs/reviews/blind-judge-tests.md).

## How they were used

The work is spec-driven: a requirements document, then a design, then a task breakdown, each reviewed before
implementation, then implementation with tests ("sabotage" checks — breaking a fix to see its test fail — were used
for review fixes) and a further review. Testnet runs were made after writing down the payment scope.

Per the event rule on spec-driven development, the specification files, the prompts given to the tools and the review
outputs are in [`../specs/`](../specs/). The review loop — 14 rounds on this repository's requirements, design and
code, in order, with verdicts and what happened to the findings — is indexed in
[`../specs/reviews/README.md`](../specs/reviews/README.md); the Router-side reviews are in
[`../specs/router-credential-handover/reviews/`](../specs/router-credential-handover/reviews/).

## The witness work (2026-12-04 to 12-05)

The witness design (the requester and the worker anywhere, every call run on SubEtha's witness, the worker found by
ENS) was built the same way, at larger scale:

- **Specs first, reviewed three times.** Requirements, design and tasks (`specs/witness-*.md`) went through three
  Codex review rounds before code (7, 7 and 6 must findings, all applied), plus one on the frozen shared formats.
- **Parallel lanes with fixed file ownership.** A coordinating Claude Code session froze the shared formats and port
  interfaces (`packages/protocol/src/witness.ts`, task T1), then ran subagents in parallel lanes, each owning its own
  files (design section 13): infrastructure (gateway, store, executor runner, deployment), requester (transport,
  verdict, hire orchestrator, audit, toolkit), worker and ENS (resolver, signatures, guarded fetch, worker service),
  and page and docs (`/hire`). Lanes worked on separate branches and were integrated by the coordinating session.
- **A Codex review per lane.** Each lane's diff was reviewed by the Codex CLI (`gpt-6-astra`, read-only) before
  integration; findings were applied by the same lane and usually re-reviewed once. The records, with counts and what
  happened to each finding, are indexed in [`../specs/reviews/README.md`](../specs/reviews/README.md) (rounds 19 onward).
- **Real runs by the author's side.** The first real remote hire (laptop → public witness → ENS worker; two paid calls
  verified) found a catalogue-shape bug that the doubles had not; it was fixed, reviewed and recorded
  (`evidence/witness-t7-20261204T174746Z.md`).
- **Owner decisions D1–D4** (requirements section 9) were taken by the author, not the tools: D1 — the witness runs on
  the existing demo host as `witness.subethalabs.com`; D2 — the requester verifies proofs itself with a `delivery`
  binary built from source, made possible by publishing the pre-existing source in the Router's `zktls/` (Router pull
  request #236) instead of distributing a prebuilt binary; D3 — the ENSv2 Sepolia names `subetha-agents.eth` and
  `research.subetha-agents.eth`; D4 — the toolkit is not published to npm for now (built from this repository).
  The human-sensitive steps listed in the tasks document (merges, DNS and proxy changes, running the Router's witness
  facts read on the witness host, ENS record setting, enabling public admission) were done only on the author's
  go-ahead.

## Decisions the author made

The tools proposed; the author decided. Among the decisions on record:

- The scope: the Router returns a payment credential instead of calling the upstream itself; the hackathon slice is
  x402 only; the project name "Proof of Call" (the earlier name was easy to misread in a crypto context).
- Build a public live demo after the first blind test showed outsiders could not run anything; host it on a dedicated
  small instance; keep the zkTLS lab private and state that in the disclosure.
- The agent-mode demo experience (a model chooses among allowed APIs, and the answer is checked against proven
  responses), opening the MCP endpoint publicly, and the presentation ("Same answer. Different evidence.").
- Making the requester side the hero: your own agent sets the mandate and hires a subagent.
- Every merge into `main` in both repositories, and every change to the public hosts' size and cost.

## Which parts

| Part | AI involvement |
|---|---|
| Router credential-handover entry and its hosted enabling (Router repository) | Requirements, design, tasks, code and tests written with Claude Code; reviewed with Codex over several rounds |
| Proof of Call flow: requirements, design, protocol formats, policy check, ledger, verdict, role tools | Written with Claude Code from the specifications in `specs/`; reviewed with Codex |
| Agent mode, quote matching, MCP worker endpoint, requester MCP server | Written with Claude Code; reviewed with Codex until approval (four and three rounds) |
| Live demo service, hosting, landing page, reports, pinned records | Written and deployed with Claude Code; reviewed with Codex; operated by the blind outside-judge agent |
| Witness: gateway, executor runner, worker service, ENS identity, requester transport and hire orchestrator, toolkit `poc`, `/hire` page, Router facts read (Router repository) | Written with Claude Code subagents in parallel lanes from `specs/witness-*.md`; each lane reviewed with Codex (one or two rounds); deployment and real runs by the author's side |
| ENS registration on Sepolia | Contracts read and transactions prepared with Claude Code under the author's authorization for testnet operations (test funds only); record in `specs/ens-registration.md` |
| Handover client example (`examples/handover-client`) | Written with Claude Code; run against the public testnet Router |
| Documentation in this repository | Drafted with Claude Code, checked by the author |
| Demo video | Script drafted with Claude Code; final video planned for recording and narration by the author, without synthetic voice |
