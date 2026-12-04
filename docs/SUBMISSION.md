# Submission text (draft)

Text for the ETHGlobal Agentic Markets submission form. Track: **Continuity**.

## Project name

SubEtha Proof of Call

## Tagline

Hire an agent, name the paid API it must use, and verify the call afterwards with zkTLS.

## Short description (about 280 characters)

When one agent hires another, it hands over money and hopes. Proof of Call lets the hiring agent set the paid API and the budget up front, keep its own keys, and check with zkTLS that the API was really called — without taking the worker's word.

## Repository

<https://github.com/subetha-labs/subetha-proof-of-call>

Router changes made during the event: <https://github.com/subetha-labs/subetha-router/pull/232> and <https://github.com/subetha-labs/subetha-router/pull/233> (both merged)

Live on testnet: <https://router.subethalabs.com/x402/v1/handover> (a 40-line standard x402 client that buys through it: `examples/handover-client`)

## Full description

### What it does

I am the founder of SubEtha. Agents are starting to hire other agents, and today that means handing over funds and trusting a report. Proof of Call changes what the hiring agent can know.

The requester agent writes a **mandate**: one allowed API (host, path, method), a cap per call, a total cap, a number of calls and an expiry. For every call it asks the SubEtha Router for a quote, checks the quote against the mandate, and only then signs a payment with its own key. A call to any other API is refused before anything is signed.

The Router issues one payment credential for that API and starts a zkTLS Verifier. The requester hands the worker agent only that credential, the Verifier address and the deadlines. The worker calls the API under the Verifier and returns a proof with its report.

The requester does not ask the worker whether it worked. It asks the Router for the verdict and decrypts the proven response with its own key. A worker that skips the API and writes a report anyway is marked unverified, and the requester's ledger shows exactly what was spent and what was proven.

All of this runs today on Base Sepolia with real x402 payments in test USDC. The repository has the records of a call refused before payment and the transaction links for a verified call and an unverified call, against a third-party API and against our own provider.

### How it's made

- **Two role tools in TypeScript**, `requester` and `worker`, that run as separate processes and exchange one hand-off directory. The worker process starts with an empty environment apart from the zkTLS variables: no wallet key, no Router login.
- **A small protocol package** for the mandate, the task, the hand-off, the work result and the verdict, with a task-bound order id so a proof cannot be moved to another task.
- **A policy check before every signature**: API, amounts, asset, network, the recipient and the route binding of the exact offer that gets signed.
- **A budget ledger** on the requester's side that survives restarts and counts a call as spent from the moment it is signed.
- **Payments over x402** through the SubEtha Router: the requester pays the Router, the Router's credential pays the API. Two independent payments, settled by x402 facilitators.
- **zkTLS** through the Router's Verifier (TLSNotary-based, proxy mode), so the Router attests the call without seeing the request or the response; the requester decrypts the response locally.
- **Spec-driven with AI tools**: requirements, design and tasks were written first, each reviewed by a second model before implementation; the specs, prompts and review outputs are in `specs/`, and `docs/AI-USAGE.md` says which tool did what.

### What existed before and what was built during the event (Continuity track)

Existed before the hackathon, by the same author, open source:

- **SubEtha Router** — cross-rail payments for agents over x402 and MPP, including the zkTLS private purchase and its Verifier (`subetha-labs/subetha-router`, up to commit `5b0aef4`).
- **The zkTLS lab binary** — the TLSNotary-based prover, verifier and circuits the Router uses.
- **SubEtha protocol** — the Coordinator, the settle facilitator and zUSDC on testnets.

Built during the event:

- **This repository, all of it**: the mandate and its policy check, the task-bound order id, the requester's budget ledger, the split of a single-party purchase into a requester and a worker with a file hand-off, the verdict, the demo, the testnet evidence and the specs.
- **In the Router, a new "credential handover" entry** (merged into the Router's `main`): any standard x402 client pays the Router in USDC or zUSDC and receives a payment credential it uses at the upstream API itself. Specified, implemented, reviewed, run on Base Sepolia in both assets and deployed to the public testnet Router during the event.

Commit references and dates are in `docs/HACKATHON.md`. What a verified call does and does not claim is stated once, in the README and in every verdict (`nonClaims`).

## ENS (draft; use only if the ENS prize is entered and the items in `docs/ENS.md` "What is left" are done)

A worker agent in Proof of Call is hired by its ENS name. The requester resolves the name's address and its ENSIP-26
agent records (`agent-context`, `agent-endpoint[web]`) before it writes the mandate, and refuses to hire, before any
payment, a name that does not resolve or does not present itself as an agent. The worker signs every result with the
key of the address its name resolves to, so a verified call reads "`<name>` returned proof that the API you named was
called", and a result the name did not sign is not verified. The worker publishes its records under the URL in its own
`agent-endpoint[web]` record; the live page takes any ENS name, resolves it in the browser, and checks which records
the name's key signed. Nothing is configured by address.

- Live demo: `TO FILL: URL of the hosted page with ?name=<the registered name>`
- Name: `TO FILL: the registered worker name and chain`
