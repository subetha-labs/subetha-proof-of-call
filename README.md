# SubEtha Delegate

**Hand a task to another agent with a budget and a list of APIs it may use — and check afterwards which API it actually called.**

Built for ETHGlobal **Agentic Markets** (2026-12-03 → 2026-12-06).

> **Status: scaffold.** This repository currently holds the structure, the architecture and the hackathon
> disclosure. The components listed under "Built during the hackathon" are being added commit by commit;
> nothing here is claimed to run until the "How to run the demo" section says so.

## The idea in one paragraph

Agent **A** (the requester) asks agent **B** (the worker) to do a job. A names the paid APIs B may use and
the most it may spend. B buys access through the **SubEtha Router**: it pays the Router with a standard
x402 client, the Router checks the upstream price and hands back a payment credential the upstream
provider accepts, and B calls the provider directly. A never gives B its private key. Afterwards A can
check, against evidence the Router witnessed (zkTLS), that the request really went to the named API.

What this does **not** claim: that the work product is good, that B used no other API, or that a payment
credential handed to B was used exactly once.

## Architecture

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the roles (agent A, agent B, Router, SubEtha
Coordinator, settle facilitator, upstream provider, zkTLS Verifier) and the money, authority and evidence
flows, each marked "exists today" or "to be built".

## What existed before the hackathon and what is new

ETHGlobal requires pre-existing work to be disclosed. The full statement, with commit ranges, is in
[docs/HACKATHON.md](docs/HACKATHON.md). In short:

| Part | Status |
|---|---|
| SubEtha Router (cross-rail payments for agents, x402 and MPP) | Pre-existing, open source |
| zkTLS private purchase in the Router and the zkTLS lab binary | Pre-existing |
| SubEtha protocol (Coordinator, settle facilitator, zUSDC on testnets) | Pre-existing |
| Router "credential handover" entry: a standard x402 client pays the Router and receives an upstream payment credential instead of the response | **New, built during the hackathon** (in the Router repository) |
| Agent-to-agent delegation: task, allowed APIs, budget, evidence check | **New, built during the hackathon** (this repository) |

## Repository layout

```
agents/     agent A (requester) and agent B (worker)            — to be added
demo/       scripts that run the end-to-end demo on testnets     — to be added
docs/       architecture, hackathon rules and disclosure, AI-tool usage
evidence/   transaction links and saved outputs of real runs     — to be added
specs/      requirements, design, task and review artifacts used to direct AI tools
```

## How to run the demo

Not available yet. This section will give exact commands, the testnets used, and links to the resulting
transactions.

## AI tools

AI coding tools were used. Where and how is documented in [docs/AI-USAGE.md](docs/AI-USAGE.md); the
specifications, prompts and review records that directed them are kept under [specs/](specs/).

## Licence

MIT. See [LICENSE](LICENSE).
