# Submission text

Text for the ETHGlobal Agentic Markets submission form. Track: **Continuity**.

## Project name

SubEtha Proof of Call

## Tagline

Receipts for paid API calls. — *Your agent says it checked. Did it?*

## Short description (≤ 280 characters)

Your agent hires another agent with a budget and the paid APIs it may use. Afterwards its own record shows which calls were paid, which a zkTLS witness saw, and which quoted values match those responses — not the worker's word.

## Links

- Repository: <https://github.com/subetha-labs/subetha-proof-of-call>
- Live demo (Base Sepolia testnet, no wallet needed): <https://demo.subethalabs.com> — for an AI assistant: <https://demo.subethalabs.com/llms.txt>
- Router changes made during the event: <https://github.com/subetha-labs/subetha-router/pull/232>, <https://github.com/subetha-labs/subetha-router/pull/233>, <https://github.com/subetha-labs/subetha-router/pull/234> (all merged)

## Full description

### The problem

I am the founder of SubEtha. Agents are starting to hire other agents — subagents they spawn, and agent services they pay. Today that means handing over a budget and trusting a report. "I checked the price API" reads the same whether the worker called it or made the number up. Two answers can be word-for-word identical and have completely different evidence behind them.

### What it does

**Your agent becomes a requester with its own books.** Through an MCP server that runs next to your Router, your agent (Claude Code, for example) looks at the paid APIs it can reach and writes a **mandate**: which APIs, a cap per call, a total cap, a number of calls, an expiry. It hires a subagent, which runs as a separate process and decides for itself which allowed API it needs. For every call, the requester checks the Router's quote against the mandate and only then signs the payment with its own key; anything outside the mandate is refused before a signature exists. The call itself runs under the SubEtha Router's zkTLS Verifier.

When the subagent answers, your agent gets **the requester's record**: every paid call from its own ledger, a zkTLS verdict per call, and response hashes and quote matches computed against responses the requester decrypted with its own key — for each value the subagent quotes, whether that exact value is a whole value of a verified response (which does not establish how the answer was produced). Hire the cheating worker under the same mandate: it returns plausible claims, but its record shows no paid calls and no matched quotes.

**Anyone can try it now** at <https://demo.subethalabs.com>: the recorded pair ("Same answer. Different evidence."), a fresh paid call started on the spot, or your own agent connected over MCP as the worker. No wallet, no key, no software: the demo pays with the team's test funds.

What the record does and does not establish is stated once, precisely, in the README and in every verdict (`nonClaims`).

### How it's made (technicality)

- **Payments**: x402 through the SubEtha Router on Base Sepolia. The requester pays the Router; the Router issues one EIP-3009 payment credential for the upstream API. Two independent payments, both visible on chain.
- **zkTLS**: the Router's Verifier (TLSNotary-based, proxy mode) witnesses the worker's TLS session; it sees the request (including the payment header) but not the response body, which is bound to the session. The requester decrypts the response from the proof bundle with its own key. The worker's process, as the TLS client, sees both. These runs use proxy mode, which also trusts the Router-to-provider network path; worker collusion with an attacker on that path is outside the guarantee.
- **Authority**: a policy check before every signature (API, amounts, asset, network, recipient, the exact offer's route binding), a task-bound order id so a proof cannot be moved to another task, a durable budget ledger that counts a call as spent from the moment it is signed, and hard ceilings the requester's model cannot raise.
- **Quote matching**: a claim backs a value only if the quote is a whole JSON value of a verified response; weak quotes back nothing; partial matches are never highlighted.
- **Three surfaces on one core**: role CLIs, an MCP server for the requester, and a public service with an MCP endpoint for the worker — the last with durable budget reservations, payment status decided from the ledger, a pause after ambiguous outcomes, supervised worker processes, and an output guard.
- **In the Router**, a new "credential handover" entry built during the event: any standard x402 client pays the Router and receives a credential it uses at the upstream API itself, live on the public testnet Router.

### Why it matters (practicality, originality)

Paying for access is not evidence that the required call happened, and a tool log is the worker's own account. Proof of Call turns paid API work done by a hired agent into something the hiring agent can audit itself: bounded spending authority up front, and afterwards a record it keeps on its own side. It works with the agents people already use, over MCP, on real x402 payments.

### Usability

One `claude mcp add` line to make your agent the requester; one line to connect your agent as a worker to the public demo; a page that explains the idea in the first ten seconds with a recorded pair; reports where each quoted value links to the verified response value it matches; and a plain-text guide an AI assistant can follow with `curl`.

### How it was built

Spec-driven, with AI tools under my direction: requirements, design and tasks first; every step reviewed by a second model before merge or deployment (the review loop is in `specs/reviews/README.md`); two blind tests in which a context-free agent tried to operate the demo as an outside judge would, and the demo was rebuilt after the first one. Details in `docs/AI-USAGE.md`.

### What existed before and what was built during the event (Continuity track)

Existed before the hackathon, by the same author:

- **SubEtha Router** — cross-rail payments for agents over x402 and MPP, including the zkTLS private purchase and its Verifier. Open source (MIT): `subetha-labs/subetha-router`, up to commit `5b0aef4`.
- **The zkTLS lab binary** — the TLSNotary-based prover, verifier and circuits the Router uses. Its repository is private.
- **SubEtha protocol** — the Coordinator, the settle facilitator and zUSDC on testnets. Its repository is private.

Built during the event:

- **This repository, all of it**: the mandate and its policy check, the task-bound order id, the requester's budget ledger, the split of the single-party purchase into a requester and a worker, the verdict; agent mode with quote matching; the requester MCP server; the MCP worker endpoint; the public live demo service and its hosting; the landing page and the pinned records; the reports, the testnet evidence and the specs.
- **In the Router, the "credential handover" entry** and its enabling on the hosted Router (pull requests #232–#234, merged).

Commit references and dates are in `docs/HACKATHON.md`.
