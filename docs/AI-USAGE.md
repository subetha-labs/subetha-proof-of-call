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
| Handover client example (`examples/handover-client`) | Written with Claude Code; run against the public testnet Router |
| Documentation in this repository | Drafted with Claude Code, checked by the author |
| Demo video | Script drafted with Claude Code; final video planned for recording and narration by the author, without synthetic voice |
