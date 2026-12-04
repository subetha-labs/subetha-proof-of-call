# AI tool usage

ETHGlobal asks every submission to say where and how AI tools were used. This file is the record; it is
updated as work lands.

## Tools

- **Claude Code** (Anthropic) — writing requirements, design, task breakdowns, code and tests under the
  author's direction.
- **OpenAI Codex CLI** (model `gpt-6-astra`) — independent, read-only review of each requirements, design, task and
  implementation step. Its findings were applied before the next step.

## How they were used

The work is spec-driven: a requirements document, then a design, then a task breakdown, each reviewed
before implementation, then implementation task by task with tests and a further review. The author set
the goal, made the product decisions (recorded as numbered decisions in the requirements), and approved
each phase.

Per the event rule on spec-driven development, the specification files, the prompts given to the tools
and the review outputs are kept in [`../specs/`](../specs/).

## Which parts

| Part | AI involvement |
|---|---|
| Router credential-handover entry (in the Router repository) | Requirements, design, tasks, code and tests written with Claude Code; reviewed with Codex |
| Handover client example (`examples/handover-client`) | Written with Claude Code; run once against the public testnet Router |
| Proof of Call flow (this repository): requirements, design, protocol formats, policy check, ledger, verdict, the two role tools, tests, demo scripts | Written with Claude Code from the specifications in [`../specs/`](../specs/). The requirements were reviewed independently with the Codex CLI (`gpt-6-astra`); the prompt and the output are in [`../specs/reviews/`](../specs/reviews/). The design, code, tests, demo and evidence were then reviewed independently with the same tool (`reviews/impl-review1.md`, verdict REVISE); its must-fix and should-fix findings were applied with Claude Code, each with tests. Those fixes have not yet had a second independent review. |
| Documentation in this repository | Drafted with Claude Code, checked by the author |
| Demo video narration | Recorded by the author (no synthetic voice) |
