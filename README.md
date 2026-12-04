# SubEtha Proof of Call

*Receipts for paid API calls.*

## Your agent says it checked. Did it?

**Hand a task to another agent together with the paid API it must use and a budget — and check afterwards, without taking its word, that the specified API was called in a session the Router witnessed.**

Built for ETHGlobal **Agentic Markets** (Continuity track: it builds on pre-existing, disclosed work).

Live demo: <https://demo.subethalabs.com>. Base Sepolia testnet, the team's test funds: no wallet, no key, no software. Three ways in:

1. **See the recorded pair — same answer, different evidence** (the front page, `/`). Two workers handed in the same answer; the requester's record shows *call verified* for one and *call not verified* (no proof bundle) for the other, with the payment recorded for both. Then select a quoted value in an answer and see which API response it came from. These are pinned records of testnet runs ([`showcase/`](showcase/)); nothing needs to run to read them.
2. **Run a fresh API call** (`/run`). One paid call, started now: the worker calls the API it was hired to call, skips it, or asks to be paid for a different one. You get the verdict, each check and the transaction links. An AI assistant can do the same with plain `curl`: <https://demo.subethalabs.com/llms.txt>.
3. **Connect your own agent** (`/mcp`). Your agent selects APIs and submits its answer over MCP; the service approves, pays for and executes the calls on its behalf, from the test budget. One line for Claude Code: `claude mcp add --transport http proof-of-call https://demo.subethalabs.com/mcp`. The tested prompt is on the front page and in `/llms.txt`.

Call verification trusts the Router as witness. Whether an answer is right is not checked: a sentence can quote a real, matched value and still be false, and the demo shows one on purpose. What runs at `/run` and `/mcp` is live; the front page and everything under `showcase/` and `evidence/` are records of earlier runs.

**See a recorded run:** [evidence/report-testnet-full-20261204.html](evidence/report-testnet-full-20261204.html) is the requester's report of one testnet run — a call refused before payment, a verified call, and a worker that reported without calling the API. Download it and open it in a browser (one static file), or render it yourself: `npm run requester -- report --evidence evidence/testnet-full-20261204T040842Z.json --out report.html`.

## The idea in one paragraph

Agent **A** (the requester) asks agent **B** (the worker) to do a job using a specific paid API. A writes a **mandate**: the allowed API (host, path, method), a per-call cap, a total cap, a call count and an expiry. For each call, A asks the **SubEtha Router** for a quote, checks it against the mandate, and only then signs the payment to the Router with its own key. The Router pays nothing upstream itself: it issues one payment credential for the API and starts a zkTLS **Verifier**. A hands B that credential and the Verifier address. B makes the API call *under the Verifier* and returns a proof bundle with its report. A then asks the Router for the verdict and decrypts the proven response with its own key. **A's keys never go to B, and nothing B says is an input to A's verdict.**

### What "verified" means, and what it does not

A verified call means: the specified API (host, path, method) was called with the payment credential issued for this purchase, in a TLS session the Router's Verifier witnessed, it answered 200, and the requester decrypted the proven response with its own key. It is a statement about **the call**, not about the worker.

It does **not** claim:

- **Report quality** — that the worker's report is good, correct, or even derived from the proven response (the verdict only says whether the report *points at* that response).
- **Executor identity** — who ran the executor. The proof shows a session happened, not that B was the one who ran it.
- **Exclusive API use** — that the worker used no other API or data source.
- **Exactly-once execution** — that the upstream ran once, or that the credential was not also used outside the witnessed session.
- **Confidentiality from B** — the worker reads the API's plaintext response and holds the payment header for the call.
- **Finality** — chain finality of either payment leg is not checked.
- **Trustless third-party evidence** — the verdict convinces the requester, who trusts the Router. It proves nothing to someone who does not; the saved verdicts in `evidence/` are records, not portable proofs.

The full list is printed with every verdict (`nonClaims`).

## What existed before the hackathon and what is new

ETHGlobal requires pre-existing work to be disclosed. The full statement is in [docs/HACKATHON.md](docs/HACKATHON.md).

| Part | Status |
|---|---|
| SubEtha Router (cross-rail payments for agents over x402 and MPP), including its zkTLS "private purchase" and Verifier | Pre-existing, open source (MIT, public repository). **Not modified by this repository.** |
| zkTLS lab binary `delivery` (TLS session under a Verifier, proofs, decryption) | Pre-existing, private repository. Not modified. |
| SubEtha protocol (Coordinator, settle facilitator, zUSDC) | Pre-existing, private repository |
| **This repository**: the mandate and its policy check, the task-bound order id, the requester's budget ledger, the split of the single-party purchase into a requester process and a worker process with a file hand-off, the verdict, and the demo | **New, built during the hackathon** |
| Router "credential handover" entry (a standard x402 client pays the Router and receives the upstream credential, without zkTLS) | New during the hackathon, merged into the Router's `main` (pull requests #232 and #233): implemented, independently reviewed, run on Base Sepolia with USDC and zUSDC ([evidence/testnet-20261204-handover.json](evidence/testnet-20261204-handover.json)), and live on the public testnet Router: <https://router.subethalabs.com/x402/v1/handover>. A separate entry from this flow, which uses the zkTLS purchase to verify use. |

This repository does not copy code from the Router or the lab. It imports the Router's client, signing helper and intent-envelope function from a local Router checkout at run time, and spawns the lab binary ([specs/proof-of-call-design.md](specs/proof-of-call-design.md) section 2).

## Status of each piece (honest)

| Piece | State |
|---|---|
| Protocol formats and validators, order id derivation | Implemented, unit-tested |
| Policy check (mandate vs. the Router's quote, including the recipient and route binding of the offer that gets signed), ledger, verdict | Implemented, unit-tested |
| Fixes from the independent implementation review (`specs/reviews/impl-review1.md`) | Applied with tests, then **re-run on Base Sepolia on 2026-12-04** through the launcher: refused call, one allowed call verified with the new checks, idempotent re-verification ([evidence/testnet-rerun-20261204T033448Z.json](evidence/testnet-rerun-20261204T033448Z.json)). The full launcher sequence, including the cheating-worker call, ran afterwards ([evidence/testnet-full-20261204T040842Z.json](evidence/testnet-full-20261204T040842Z.json)) |
| Requester `plan-call` / `verify`, worker `work` | Implemented; tested end to end **with test doubles** for the Router and the lab binary |
| Real lab binary accepts the task-bound order id; Router modules load and build the intent | Checked by `demo/preflight.ts` and the environment-gated integration test (no Router process, no funds) |
| Full flow against a running Router (quote → purchase → Verifier session → attest → decrypt) | **Run on Base Sepolia on 2026-12-04**, two separate processes, by hand with the commands in `demo/README.md`: a call outside the mandate refused before payment; an allowed call verified (`delivered_private`, proxy TLS mode, about 13 s from quote to verdict); a worker that skipped the API left unverified. Transactions and verdicts: [evidence/testnet-20261204-proof-of-call.json](evidence/testnet-20261204-proof-of-call.json). The one-command launcher `demo/run-testnet.sh` wraps the same commands and was run end to end on 2026-12-04, including its cheating-worker branch (refused call, verified call, unverified call: [evidence/testnet-full-20261204T040842Z.json](evidence/testnet-full-20261204T040842Z.json)). The launcher was also run with the lab binary given explicitly through `SUBETHA_ZKTLS_DELIVERY_BIN` ([evidence/testnet-explicit-bin-20261204T051026Z.json](evidence/testnet-explicit-bin-20261204T051026Z.json)). `demo/run-local.sh` (synthetic) has not been run: it needs a Router started from the Router repository's own wire-test fixtures, and this repository does not package that setup |
| Own provider (`provider-x402-base.subethalabs.com`, `GET /v1/eth/snapshot`, 0.01 USDC) | **Verified through this flow on Base Sepolia on 2026-12-04** with the launcher: refused call, then one allowed call verified (`delivered_private`, status 200, the requester's own decryption) ([evidence/testnet-own-provider-20261204T051146Z.json](evidence/testnet-own-provider-20261204T051146Z.json)) |
| Worker on another machine, POST with a private body, a Router-signed portable receipt, paying the worker | Not built (out of scope for this slice) |

## Repository layout

```
packages/protocol/   file formats shared by both agents (mandate, task, hand-off package, work result, verdict)
packages/runtime/    small helpers: private files, spawning the lab binary
agents/requester/    agent A: mandate, plan-call, verify, policy check, ledger, verdict
agents/worker/       agent B: work
demo/                preflight, demo launchers, two-terminal walkthrough, video script
examples/            a standalone client for the Router's live credential handover entry
docs/                architecture, hackathon rules and disclosure, AI-tool usage
evidence/            saved outputs of real runs
specs/               requirements, design and review artifacts used to direct AI tools
tests/               unit tests, flow tests with test doubles, gated integration test
```

## Run the tests

```sh
npm install
npm run types
npm test
```

`npm test` runs the unit and flow tests and skips 1: the integration test, which needs the pre-existing dependencies. To run it:

```sh
export SUBETHA_ROUTER_DIR=<local SubEtha Router checkout, with its dependencies installed>
export SUBETHA_ZKTLS_LAB_DIR=<zkTLS lab checkout with the built delivery binary>   # or SUBETHA_ZKTLS_DELIVERY_BIN=<binary>
export SUBETHA_ZKTLS_SRS_DAT=<path to bn254_g1.dat>
npm test
```

A skipped test is not a passed test.

## Run the demo

See [demo/README.md](demo/README.md) for the two-terminal walkthrough and the environment variables. In short: start a Router with a private (zkTLS) profile, then `demo/run-local.sh` (synthetic: fixture CA, no funds) or `demo/run-testnet.sh` (Base Sepolia test USDC, public PKI). The testnet launcher starts with a GO / NO-GO preflight; measured timings, failure modes and the checklist for a recording are in [demo/RELIABILITY.md](demo/RELIABILITY.md).

## Try the live handover entry (no Router to run)

The Router's credential handover entry is live on the public testnet Router. Read its description with `curl https://router.subethalabs.com/x402/v1/handover`, or buy through it with an unmodified standard x402 client: [examples/handover-client](examples/handover-client) (about 40 lines; needs only a Base Sepolia account with test zUSDC).

## AI tools

AI coding tools were used. Where and how is documented in [docs/AI-USAGE.md](docs/AI-USAGE.md); the specifications, prompts and review records that directed them are under [specs/](specs/).

## Licence

MIT. See [LICENSE](LICENSE).
