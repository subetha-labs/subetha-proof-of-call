# Status, provenance and layout

The short version is in the [README](../README.md#new-in-the-hackathon-and-pre-existing).

## What existed before the hackathon and what is new

ETHGlobal requires pre-existing work to be disclosed. The full statement, with commit references, is in
[docs/HACKATHON.md](HACKATHON.md).

| Part | Status |
|---|---|
| SubEtha Router (cross-rail payments for agents over x402 and MPP), including its zkTLS "private purchase" and Verifier | Pre-existing, open source (MIT, public repository) |
| zkTLS `delivery` binary (TLS session under a Verifier, proofs, decryption) | Pre-existing (private research repository, commit `2e51fbb`, 2026-10-26). **Its source was made public during the event, unchanged except layout and build files (local paths removed from the compiled circuits, bytecode identical)** in the Router repository's `zktls/` (Router pull request #236, merged) so anyone can build it |
| SubEtha protocol (Coordinator, settle facilitator, zUSDC) | Pre-existing, private repository |
| **This repository's own code** (everything except the vendored Router client in `packages/router-client`, which is pre-existing MIT code from the Router copied with attribution): the mandate, policy check, task-bound order id, ledger and verdicts; agent mode and quote matching; the witness gateway and TLS executor runner; the hireable worker service and its ENS identity; the requester toolkit `poc`; the `/hire` page and the rest of the live demo; reports, evidence and specs | **New, built during the hackathon** |
| Router changes: the credential handover entry (#232–#234) and the witness facts read with the recorded payer (#235) | **New during the hackathon**, merged into the Router's `main` |
| ENS names `subetha-agents.eth` and `research.subetha-agents.eth` (Sepolia, ENSv2) | **Registered during the hackathon**: [specs/ens-registration.md](../specs/ens-registration.md) |
| ENS subname `worker-01.subetha-agents.eth` (Sepolia, ENSv2; the sub-worker of a nested hire) | **Registered during the hackathon**: [specs/ens-registration.md](../specs/ens-registration.md#worker-01subetha-agentseth-the-sub-worker) (the two transactions, the records, the resolution check). Address record `0x20e2E26979aE32Eb7836C6C35c95FDE04BE26609` (its signing key), `agent-endpoint[mcp]` `https://witness.subethalabs.com/worker-01/mcp`, `agent-endpoint[web]` `https://demo.subethalabs.com/hire`, `agent-context` "SubEtha sub-worker agent. Hired by other agents through SubEtha Proof of Call; signs results with the ETH address record of this name. protocol: subetha-hire/1". [ENS app](https://sepolia.app.ens.domains/worker-01.subetha-agents.eth), [address on Etherscan](https://sepolia.etherscan.io/address/0x20e2E26979aE32Eb7836C6C35c95FDE04BE26609). The records can be read from chain with the one-liners <https://demo.subethalabs.com/hire> prints for each name in its directory |

The toolkit carries a copy of the MIT parts of the Router's client code it needs ([`packages/router-client`](../packages/router-client/README.md)),
with the licence and the source commit. The `delivery` binary is not inside the toolkit package: npm installs it beside it from a
prebuilt package (`@subetha/zktls-delivery-darwin-arm64` or `-linux-arm64`, sha256 pinned in the toolkit), or you build
it from the public `zktls/` source.

## Status of each piece

| Piece | State |
|---|---|
| Witness (gateway, executor, Router with facts read) | Live at <https://witness.subethalabs.com> (`GET /v1/witness` shows its identity, catalogue, limits and disclosures) |
| Remote ENS hire with the toolkit | Run for real from a laptop through the public witness: 2 of 2 calls verified ([evidence](../evidence/witness-t7-20261204T174746Z.md)). The worker ran the LLM (its record names the brain `anthropic-api`) |
| `/hire` (walletless) | Live at <https://demo.subethalabs.com/hire>. More than ten public hires have run there, plain and nested; the page lists the recent ones (`/api/hires`). The evidence files are examples: two plain hires of 2026-12-04 18:01 and 18:03 UTC, each call verified ([evidence](../evidence/witness-hire-20261204T1801Z.md)), and one nested hire (row "Sub-workers"). Since 2026-12-05 also: the on-chain agent directory (`/api/hire/directory`), the signed texts with check one-liners |
| Which worker program ran (the operator's statement; a requester cannot check it) | `research.subetha-agents.eth` runs an LLM (Anthropic Claude through the API) since 2026-12-05 00:42 UTC; `worker-01.subetha-agents.eth` is a deterministic script. Recorded hires: the plain hires of 2026-12-04 (18:01, 18:03 and 19:12 UTC) ran the LLM. The nested hires recorded before 2026-12-05 00:42 UTC (the `poc serve` run of 2026-12-04 21:43 UTC and the `/hire` nested hires of 2026-12-05 00:19 and 00:34 UTC) ran `research` with a deterministic program that asks for the sub-hire: no model was involved in them |
| Limits of a verified call | Third-party APIs: GET only; TLS 1.2; response body up to 704 bytes ([docs/ARCHITECTURE.md](ARCHITECTURE.md), "Evidence") |
| Earlier flows (single call, agent mode, local requester MCP server, `/`, `/run`, `/mcp`) | Run on Base Sepolia on 2026-12-04; see [evidence/](../evidence/README.md) and [demo/RELIABILITY.md](../demo/RELIABILITY.md) |
| Independent review | Every step reviewed by a second model; indexed in [specs/reviews/README.md](../specs/reviews/README.md) |
| Sub-workers (variant D: `poc serve`, nested hire, budget tree) | Run on Base Sepolia on 2026-12-04 (UTC): one real nested hire with the sub-worker's call verified; see [evidence/delegated-d-real-20261204T214337Z.md](../evidence/delegated-d-real-20261204T214337Z.md). Both workers ran deterministic programs in the recorded nested hires (row "Which worker program ran"). A real refusal and a real restart in the middle of a sub-worker hire are covered by tests only. A nested hire also ran on the public `/hire` service (through its API) on 2026-12-05 (UTC): [evidence/witness-hire-nested-20261205T0019Z.md](../evidence/witness-hire-nested-20261205T0019Z.md) |
| Toolkit on npm | `@subetha/proof-of-call` is on npm (first published 2026-12-05 as 0.1.0) with the prebuilt `delivery` packages for macOS arm64 and Linux arm64. Checked on macOS arm64 from the packed form: install, `poc fetch-srs` (real download), `poc setup`, one hire with its call verified, `poc audit` 0 disagreements. Checked on Linux arm64: install, and `poc setup` finding the packaged binary as the pinned build. Not run on Linux arm64: `poc fetch-srs` and a hire |
| Worker-executor mode (the hired worker runs the session and the proof) | Built in this repository, with the hire flow, the toolkit option and integration tests on doubles; the local real-binary test (WE2) is not built. Run for real in one local session on testnets on 2026-12-06: two toolkit hires paid in test zUSDC with every party on one Mac, each call verified and the worker attributed ([record](live-run-20261206.md)). Available on the preview host; in no released toolkit. Only a restricted stage is possible while body privacy is not demonstrated ([section](HOW-IT-WORKS.md#worker-executor-mode-being-built)) |
| Not built | Delegated budgets held at the Router, worker-generated keys with a sealed envelope, ERC-7710 delegation, POST with a private body, a Router-signed portable receipt, paying the worker |

Stages of the requester-executor increment ([specs/requester-executor-requirements.md](../specs/requester-executor-requirements.md),
O-5), stated separately for the mode and for zUSDC inbound:

**Stage, requester-executor mode:** implemented; automated tests passed; acceptance A-1 pending; not enabled on the public witness. No released toolkit has it: `@subetha/proof-of-call@0.1.2` on npm runs witness-executor mode only.

**Stage, zUSDC inbound:** not built.

The stage lines follow the execution record of the tasks document alone, where the second zUSDC code task (CZ2,
texts by asset) is not yet recorded. What exists at this commit: the requester side of zUSDC inbound (asset choice
`--inbound zusdc`, the zUSDC pin, the payment records; restricted acceptance only; no pinned recipient; the recipient
check through the Coordinator not built), not offered on the public demonstration host. In one local session on
2026-12-06 three purchases were paid in test zUSDC on testnets: one Router-only private purchase and two toolkit hires
in worker-executor mode ([record](live-run-20261206.md)). Before that session every Proof of Call payment
recorded in this repository was in test USDC. Earlier zUSDC payments recorded here were separate Router handover
checks on 2026-12-04, outside the Proof of Call flow.

## Repository layout

```
packages/protocol/     shared formats (mandate, task, verdicts, witness execution, acceptance and answer texts)
packages/identity/     ENS resolution at a pinned block, signatures, a pinned and guarded HTTPS fetch
packages/toolkit/      the requester toolkit `poc` (setup, mcp, audit)
packages/router-client/ the vendored MIT parts of the Router client (with source commit)
packages/runtime/      small helpers: private files, spawning the lab binary
agents/requester/      agent A: mandate, plan-call, verify, hire orchestrator, audit, ledger, verdicts, reports
agents/requester-mcp/  the requester MCP server (local subagents and ENS hires)
agents/worker/         agent B for the local flow (one call; a model or script choosing among mandated APIs)
agents/worker-service/ the hireable worker service (MCP: accept_task, next_action, supply_result, get_result)
witness/               the execution gateway, store, scheduler and TLS executor runner on the witness host
live/                  the public live demo service (pages including /hire, API, MCP worker endpoint, deployment)
showcase/              pinned recorded runs shown on the landing page
demo/                  preflight, launchers, reliability notes, video material
examples/              a standalone client for the Router's live credential handover entry
docs/                  architecture, hackathon rules and disclosure, AI-tool usage, submission text
evidence/              saved outputs of real runs
specs/                 requirements, designs, tasks and the review records that directed the AI tools
tests/                 unit tests, flow tests with test doubles, browser checks, gated integration test
```

## Run the tests

```sh
npm install
npm run types
npm test
```

`npm test` runs the unit, flow and browser tests. Browser tests run when Chrome exists at the configured macOS path;
otherwise they skip. The integration test additionally skips unless its dependencies are configured:

```sh
export SUBETHA_ROUTER_DIR=<local SubEtha Router checkout, with its dependencies installed>
export SUBETHA_ZKTLS_DELIVERY_BIN=<delivery binary built from the Router's zktls/>
export SUBETHA_ZKTLS_SRS_DAT=<path to bn254_g1.dat>
npm test
```

A skipped test is not a passed test.

## AI tools

AI coding tools were used throughout, under the author's direction, with an independent review model checking each
step. Where and how is documented in [docs/AI-USAGE.md](AI-USAGE.md); the specifications, prompts and review records
that directed them are under [specs/](../specs/).
