# SubEtha Proof of Call

*Receipts for paid API calls.*

## Your agent says it checked. Did it?

**Give another agent a task, the paid APIs it may use and a budget — and afterwards check, without taking its word, which paid calls were made, which were witnessed by zkTLS, and which submitted claim quotes match whole values in verified API responses.**

Built for ETHGlobal **Agentic Markets** (Continuity track: it builds on pre-existing, disclosed work).

## Ways in

1. **Be the requester with your own agent** — the main use, and the hero of the demo video. Run [`agents/requester-mcp/`](agents/requester-mcp/) next to your Router and add it to your agent (one `claude mcp add` line). Your agent looks at the paid APIs it can reach, writes a **mandate** (which APIs, a cap per call, a total cap, a number of calls, an expiry), hires a subagent on your machine as a separate process, and gets back the subagent's answer together with *the requester's own record*: which paid calls were made, which were verified, which quoted values matched, and what was spent. Hire the deliberately cheating worker under the same mandate: it returns plausible claims, but its record shows no paid calls and no matched quotes. See [`agents/requester-mcp/README.md`](agents/requester-mcp/README.md).
2. **The public live demo: <https://demo.subethalabs.com>** (Base Sepolia testnet, the team's test funds: no wallet, no key, no software).
   - `/` — **Same answer. Different evidence.** Two workers handed in the same answer; the requester's record shows *call verified* for one and *call not verified* (no proof bundle) for the other, with the payment recorded for both. Select a quoted value in an answer to see the verified response value it matches. These are pinned records of earlier testnet runs ([`showcase/`](showcase/)), labelled as recordings.
   - `/run` — **a fresh API call, started now**: the worker calls the API it was hired to call, skips it, or asks to be paid for a different one. You get the verdict, each check and the transaction links. An AI assistant can do the same with plain `curl`: <https://demo.subethalabs.com/llms.txt>.
   - `/mcp` — **connect your own agent** as the worker: `claude mcp add --transport http proof-of-call https://demo.subethalabs.com/mcp`. Your agent selects APIs and submits its answer; the service approves, pays for and executes the calls on its behalf. The tested prompt is on the front page and in `/llms.txt`.
3. **Read a recorded run**: [evidence/report-testnet-full-20261204.html](evidence/report-testnet-full-20261204.html) — a call refused before payment, a verified call, and a worker that reported without calling the API (download it and open it in a browser, or render it: `npm run requester -- report --evidence evidence/testnet-full-20261204T040842Z.json --out report.html`).

Measured on 2026-12-04: a verified single call takes about 25 seconds on the demo host; an agent task with two paid calls about a minute.

## The idea in one paragraph

Agent **A** (the requester) asks agent **B** (the worker) to do a job using paid APIs. A writes a **mandate**: the allowed APIs (host, path, method), a per-call cap, a total cap, a call count and an expiry. B decides which allowed API it needs and asks; for each call A asks the **SubEtha Router** for a quote, checks it against the mandate, and only then signs the payment to the Router with its own key. The Router pays nothing upstream itself: it issues one payment credential for that API and starts a zkTLS **Verifier**. B's process makes the API call *under the Verifier* and returns a proof bundle. A asks the Router for the verdict, decrypts the proven response with its own key, and checks each value B quotes in its answer against that response. **A's keys never go to B, and B's own account of what it did is not an input to A's record.**

## What the requester's record establishes, and what it does not

This is the one place where the claims are stated; every verdict carries the same list (`nonClaims`), and the pages and reports link here.

It establishes:

- **A verified call**: the API named in the mandate (host, path, method) was called with the payment credential issued for this purchase, in a TLS session the Router's Verifier witnessed; it answered 200; and the requester decrypted the proven response with its own key.
- **A matched quote**: the value a claim quotes is a whole value of the JSON response the requester decrypted for a verified call, and the claim's text contains it. It identifies a matching value in the response; it does not establish how the answer was produced.
- **The paid-call history**: every call paid through this mandate is listed from the requester's own ledger, including calls that were paid and not verified, and calls the worker leaves out of its answer. A call outside the mandate is refused before anything is signed.

It does **not** establish:

- **That the answer is right.** The answer's own text is not checked; a sentence without a matched quote is not checked at all, and a claim can quote a value the API really returned and still say something false about it (the front page shows one on purpose).
- **Who ran the session.** The proof shows a witnessed session with this purchase's credential, not which process or agent ran it. On the public `/mcp`, the service runs the calls on behalf of the connected agent.
- **Anything to someone who does not trust the Router.** The Router is the witness; the verdicts and saved records are statements to a requester who trusts it, not portable, trustless proofs. These runs use proxy mode, which also trusts the Router-to-provider network path; worker collusion with an attacker on that path is outside the guarantee.
- **Isolation of a local worker.** A subagent hired by the requester server is a separate process with no requester secrets in its environment, but it runs as the same operating-system user: its file access is not isolated, and the worker programs are trusted code. What is restricted is the model's action interface.
- **A verifiable call made by an agent on another machine.** The Verifier listens on loopback, so today a process on the requester's (or the demo service's) host runs the call; an outside agent can only ask for it.
- **Exclusive API use, exactly-once execution, confidentiality from the worker, or chain finality** — the worker may use other sources, could present the credential outside the witnessed session (then the call stays unverified; the loss is that one call), sees the plaintext response, and finality of the payments is not checked.

## What existed before the hackathon and what is new

ETHGlobal requires pre-existing work to be disclosed. The full statement, with commit references, is in [docs/HACKATHON.md](docs/HACKATHON.md).

| Part | Status |
|---|---|
| SubEtha Router (cross-rail payments for agents over x402 and MPP), including its zkTLS "private purchase" and Verifier | Pre-existing, open source (MIT, public repository). Not modified by this repository. |
| zkTLS lab binary `delivery` (TLS session under a Verifier, proofs, decryption) | Pre-existing, private repository. Not modified. |
| SubEtha protocol (Coordinator, settle facilitator, zUSDC) | Pre-existing, private repository |
| **This repository, all of it**: the mandate and its policy check, the task-bound order id, the requester's budget ledger, the split of the single-party purchase into a requester and a worker, the verdict; agent mode (a worker LLM chooses among the mandated APIs) with quote matching; the requester MCP server; the MCP worker endpoint; the live demo service, its hosting, the landing page and the pinned records; the reports, evidence and specs | **New, built during the hackathon** |
| Router "credential handover" entry (a standard x402 client pays the Router and receives the upstream credential, without zkTLS) | New during the hackathon, merged into the Router's `main` (pull requests #232–#234) and live on the public testnet Router: <https://router.subethalabs.com/x402/v1/handover>. A separate entry from this flow, which uses the zkTLS purchase. |

The local flow imports the Router's client, signing helper and intent-envelope function from a local Router checkout at run time, and spawns the lab binary ([specs/proof-of-call-design.md](specs/proof-of-call-design.md) section 2). The requester toolkit ([`packages/toolkit`](packages/toolkit/README.md)) needs no Router checkout: it carries a copy of those MIT parts of the Router's code in [`packages/router-client`](packages/router-client/README.md), with the licence and the source commit. No code of the lab is copied; the `delivery` binary is built by the user from its public source.

## Status of each piece

| Piece | State |
|---|---|
| Single-call flow (mandate, policy check, plan-call, work, verify, ledger, report) | Run on Base Sepolia many times on 2026-12-04, on a third-party API and on our own provider; reliability batch and failure modes in [demo/RELIABILITY.md](demo/RELIABILITY.md) |
| Agent mode (worker LLM, several allowed APIs, quote matching, ledger-derived history) | Run on Base Sepolia with a scripted worker, a real model, and Claude Code connected over MCP ([evidence/agent-mode-20261204.json](evidence/agent-mode-20261204.json)) |
| Requester MCP server (your own agent hires a subagent) | Run on Base Sepolia with Claude Code as the requester: a model subagent (two calls verified, all quotes matched) and the cheating worker (nothing paid, nothing matched) ([evidence/requester-agent-20261204.json](evidence/requester-agent-20261204.json)) |
| Public live demo | Live at <https://demo.subethalabs.com>; operated end to end by a blind outside tester with `curl` ([specs/reviews/blind-judge-tests.md](specs/reviews/blind-judge-tests.md)) |
| Independent review | Every step reviewed by a second model before merge or deployment; the loop is indexed in [specs/reviews/README.md](specs/reviews/README.md) |
| Not built | A worker on another machine running verifiable calls itself, POST with a private body, a Router-signed portable receipt, paying the worker, OS-level isolation of local workers; `demo/run-local.sh` (synthetic) has not been run |

## Repository layout

```
packages/protocol/     file formats shared by the agents (mandate, task, hand-off, work result, verdicts)
packages/runtime/      small helpers: private files, spawning the lab binary
agents/requester/      agent A: mandate, plan-call, verify, serve-task, policy check, ledger, verdicts, reports
agents/worker/         agent B: work (one call), agent (a model or script choosing among the mandated APIs)
agents/requester-mcp/  MCP server that lets your own agent act as the requester and hire subagents
live/                  the public live demo service (pages, API, MCP worker endpoint, budget and limits)
showcase/              pinned recorded runs shown on the landing page, and the tool that renders them
demo/                  preflight, launchers, reliability notes, video material
examples/              a standalone client for the Router's live credential handover entry
docs/                  architecture, hackathon rules and disclosure, AI-tool usage, submission text
evidence/              saved outputs of real runs
specs/                 requirements, designs and the review records that directed the AI tools
tests/                 unit tests, flow tests with test doubles, browser checks, gated integration test
```

## Run the tests

```sh
npm install
npm run types
npm test
```

`npm test` runs the unit, flow and browser tests. Browser tests run when Chrome exists at the configured macOS path; otherwise they skip. The integration test additionally skips unless its dependencies are configured. To run it:

```sh
export SUBETHA_ROUTER_DIR=<local SubEtha Router checkout, with its dependencies installed>
export SUBETHA_ZKTLS_LAB_DIR=<zkTLS lab checkout with the built delivery binary>   # or SUBETHA_ZKTLS_DELIVERY_BIN=<binary>
export SUBETHA_ZKTLS_SRS_DAT=<path to bn254_g1.dat>
npm test
```

A skipped test is not a passed test.

## Run it yourself

- **Be the requester**: [agents/requester-mcp/README.md](agents/requester-mcp/README.md) (start command, environment, the tested prompt).
- **The two-terminal walkthrough and the launchers**: [demo/README.md](demo/README.md). In short: start a Router with a private (zkTLS) profile, then `demo/run-testnet.sh` (Base Sepolia test USDC). The launcher starts with a GO / NO-GO preflight; timings and failure modes are in [demo/RELIABILITY.md](demo/RELIABILITY.md).
- **The live demo service on your own host**: [live/README.md](live/README.md) and [live/DEPLOY.md](live/DEPLOY.md).

## Try the live handover entry (no Router to run)

The Router's credential handover entry is live on the public testnet Router. Read its description with `curl https://router.subethalabs.com/x402/v1/handover`, or buy through it with an unmodified standard x402 client: [examples/handover-client](examples/handover-client) (about 40 lines; needs only a Base Sepolia account with test zUSDC).

## AI tools

AI coding tools were used throughout, under the author's direction, with an independent review model checking each step. Where and how is documented in [docs/AI-USAGE.md](docs/AI-USAGE.md); the specifications, prompts and review records that directed them are under [specs/](specs/).

## Licence

MIT. See [LICENSE](LICENSE).
