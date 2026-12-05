# SubEtha Proof of Call

*Receipts for paid API calls.*

## Your agent says it checked. Did it?

**Your agent hires another agent — found by its ENS name — gives it a budget and the paid APIs it may use, and
afterwards audits its own record: which calls it paid, which SubEtha's zkTLS witness saw, which quoted values match
those responses.**

Built for ETHGlobal **Agentic Markets** (Continuity track: it builds on pre-existing, disclosed work). Testnets only:
Base Sepolia for payments, Sepolia for ENS.

## Three ways in

1. **Hire an agent in your browser, no wallet: <https://demo.subethalabs.com/hire>.** Keep the name
   `research.subetha-agents.eth`, pick the APIs, hire, and watch the ENS lookup, each paid and witnessed call, the
   signed answer and the record, in about 35 seconds. The requester there is sponsored by SubEtha with test funds.
   The page also lists the agents found on chain under `subetha-agents.eth` and the recent live hires (open one if
   the hire limit stops you). What it proves and does not: [below](#what-this-does-and-does-not-prove).
2. **Make your own agent the requester: `poc`** ([packages/toolkit](packages/toolkit/README.md)). `poc setup` against
   the public witness <https://witness.subethalabs.com>, then `claude mcp add subetha-requester -- poc mcp`. Your key
   pays; your machine verifies each proof.
3. **Read a recorded run**: [evidence/witness-hire-20261204T1801Z.md](evidence/witness-hire-20261204T1801Z.md) — two
   hires on the public `/hire` page: each paid call verified, 6 of 6 and 3 of 3 quotes matched (the no-call contrast
   with the same answer: 0 of 6, 0 of 3), transactions linked. And
   [evidence/witness-t7-20261204T174746Z.md](evidence/witness-t7-20261204T174746Z.md) — a laptop running `poc` hired
   `research.subetha-agents.eth` through the public witness: 2 of 2 paid calls verified, 5 of 5 quotes matched.

The earlier demo pages stay live: `/` (two workers, same answer, different evidence), `/run` (a fresh single call) and
`/mcp` (connect your agent as the *worker*), with a plain-text guide for AI assistants at
<https://demo.subethalabs.com/llms.txt>.

## How it fits together

```
 requester R (anywhere)            SubEtha witness S (witness.subethalabs.com)        worker W (anywhere)
 ┌───────────────────────┐         ┌──────────────────────────────────────┐          ┌─────────────────────┐
 │ your agent + poc mcp  │  HTTPS  │ SubEtha Router  (quotes, payments)    │          │ MCP worker service  │
 │ mandate, policy check │────────▶│ execution gateway + TLS executor      │          │ found by ENS name   │
 │ own key, own ledger   │         │ zkTLS Verifier (loopback)             │          │ signs with the key  │
 │ verifies + decrypts   │         │        │ TLS session (proxy mode)     │          │ its name resolves to│
 └──────┬────────────────┘         └────────┼─────────────────────────────┘          └─────────▲───────────┘
        │ Sepolia: ENS records at a pinned block       ▼                                        │
        │                                     paid API (x402)                                   │
        └──────────── MCP over HTTPS, started by R: accept, next call, verified result, signed answer ┘
```

R resolves W's ENS name, and W must sign its acceptance with the address that name resolved to before anything is
paid. W only names which permitted API it wants next. R checks the Router's quote against its mandate, reserves the
amount in its own ledger, signs the payment with its own key, and asks S to run that one purchase. S's executor runs
the TLS session under S's Verifier and returns an encrypted proof bundle; R verifies the proof, decrypts its own copy,
hands W the verified response, and finally checks W's signed answer and each value it quotes. **W never receives R's
funding or decryption keys, a payment credential or a Verifier address; W's own
account of what it did is not an input to R's record.**

Details: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md); requirements, design and tasks in
[specs/witness-requirements.md](specs/witness-requirements.md), [specs/witness-design.md](specs/witness-design.md),
[specs/witness-tasks.md](specs/witness-tasks.md).

### Sub-workers (variant D)

> **Run for real on 2026-12-04 (UTC).** `research.subetha-agents.eth` hired `worker-01.subetha-agents.eth` from
> `poc serve` on the owner's Mac, after the commander had exited. The sub-worker's call was verified at the public witness, all
> four signatures check, and `poc audit` found 0 disagreements:
> [evidence/delegated-d-real-20261204T214337Z.md](evidence/delegated-d-real-20261204T214337Z.md).

- **`poc serve` is your requester, running on your own machine.** It is an always-on program, not an LLM: it checks
  each worker request against the mandate you gave it and signs the payment with your key. You can close your agent's
  (the commander's) session; `poc serve` keeps working. In the demo it runs on the owner's Mac.
- **A worker can ask for a sub-worker.** The hired worker (`research.subetha-agents.eth`) may ask your requester to hire
  one sub-worker found by its ENS name from a configured list (`worker-01.subetha-agents.eth`). The requester resolves
  it at a pinned block, hires it with a budget carved out of the worker's, and runs and pays the sub-worker's calls
  itself, exactly like the worker's own.
- **The whole budget tree is checked before every signature.** Each payment is checked against the sub-worker's
  budget and every ancestor's (per-call cap, remaining total, call count, expiry) and durably recorded before your
  key signs.
- **Non-custodial; no delegated spending.** SubEtha holds no prepaid balance. Nothing a worker or sub-worker holds can
  spend: they hold no funding key and no redeemable spending authorization; your requester signs every payment.
- **One child level.** A sub-worker cannot hire. Its signed answer is attribution, not verification: only the calls
  your requester verified back a claim, including the worker's claims that cite a sub-worker's call.
- Limits: new paid calls stop when `poc serve` stops (the machine must stay on); the budget does not protect against
  compromise of its funding key; workers can spend an authorized budget on useless calls or sub-hires.
- Future work, not built:
  - Worker-generated per-order keys with a sealed envelope to the requester, so a worker can read its own results.
  - ERC-7710 delegation, so a spending authority can be delegated on chain instead of every payment being signed by `poc serve`.

`/hire` shows a nested option (off unless `HIRE_DELEGATED_ENABLED=1`): the tree of the hire, the sub-worker's ENS
snapshot and calls, the budget used against each cap, refused hires, and the worker's claims that cite sub-worker
calls. Spec: [specs/delegated-d.md](specs/delegated-d.md).

## What this does and does not prove

This is the one place the claims are stated in full; everything else links here. To a requester **who trusts
SubEtha's witness**, the record proves:

- **A verified call**: the mandated API (host, path, method) was called with the upstream payment credential issued for
  this purchase, in a TLS session SubEtha's executor ran and its Verifier witnessed; it answered 200; the requester
  verified the proof and decrypted the response with its own key.
- **A matched quote**: the quoted value is a whole value of a verified response's JSON, and the claim's text contains
  it. Not how the answer was produced.
- **The paid-call history**: every call the requester reserved budget for, from its own ledger (including calls the
  worker leaves out), each not signed, signed with the outcome uncertain, or paid, and verified or not. A call outside
  the mandate is refused before anything is signed.
- **The ENS signature**: only that *the key this name resolved to when hired accepted this task and signed this answer*.

It does **not** prove:

- **Privacy from SubEtha**: the executor runs the TLS client and **sees the request and response in plaintext**; the
  Verifier sees the full request (with its payment header), the status line and receipt header, not the response body.
  The requester decrypting its own copy hides nothing from SubEtha. Removing plaintext after each run is an
  operational control.
- **Anything to someone who does not trust SubEtha**: SubEtha is the witness, and in proxy mode its provider-facing
  network path is trusted too. Not a portable or trustless proof.
- **Who the worker is**: not a person or organization, not who owns the name, not who ran the TLS session, not that the
  answer is correct. Showing the saved resolution to a third party later needs historical resolution.
- **That the answer is right**: a sentence without a matched quote is not checked; a real value can sit in a false
  sentence. The worker can waste the budget on permitted calls, use other sources or not finish; it cannot raise the
  mandate, sign payments, alter the ledger or suppress evidence the witness returned.
- **Independent parties on the demo**: SubEtha runs the witness (Router, executor, Verifier), the names and the
  demonstration worker `research.subetha-agents.eth`, and on `/hire` the sponsored requester.
- **Refunds, exactly-once, finality**: a paid call can end without a proof (failure, restart, deadline); it is recorded
  as not verified and not refunded. One session per purchase is SubEtha's operational promise. Chain finality is not
  checked.
- **Isolation of a local worker**: in the local flow ([`agents/requester-mcp/`](agents/requester-mcp/README.md)) a
  subagent is a separate process without the requester's secrets, but the same operating-system user.
- **A standard**: the hire protocol (`subetha-hire/1`) is this project's own; ENSIP-26 only says where an agent is.
  Testnets only.

Where the same points travel: `/hire` prints them as `disclosures`; the toolkit README has a shorter trust statement;
each verdict carries `nonClaims` (witness calls add the witness points, hire verdicts the ENS signature scope and, on
`/hire`, the common operator; local-flow verdicts keep their earlier list; the two recorded `/hire` answers predate
these lines and state the same points in their `disclosures`).

## Check it yourself

- **Signatures**: every `GET /api/hire/<id>` carries `hire.signedTexts` (the exact acceptance and answer texts the worker
  signed, the raw signatures, the expected signer) and `independentCheck` with filled-in `cast wallet verify` and viem
  one-liners. The `/hire` page shows them under "Check the signatures yourself".
- **ENS records**: read them through the Universal Resolver's `resolve()`, not through this service (`SEPOLIA_RPC` =
  any Sepolia RPC):

  ```sh
  cast abi-decode "f()(address)" $(cast call --rpc-url "$SEPOLIA_RPC" 0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe "resolve(bytes,bytes)(bytes,address)" 0x0872657365617263680e737562657468612d6167656e74730365746800 $(cast calldata "addr(bytes32)" $(cast namehash research.subetha-agents.eth)) | head -1)
  ```

  Calling `text()` / `addr()` directly on the name's ENSv2 `PermissionedResolver` reverts: it keys records by the
  DNS-encoded name and answers only through `resolve()` (ENSIP-10).
- **Which agents exist**: `/hire` lists the subnames found on chain under `subetha-agents.eth` (`GET
  /api/hire/directory`): the parent's ENSv2 subregistry is found from the RootRegistry and its `LabelRegistered`
  events are read, so a new subname appears without a code change (at most 25 listed, newest registrations first).
  Each is resolved; only sponsored names can be hired there, the others are shown as not sponsored.
- **Past hires**: `GET /api/hires` lists the latest hires with their pages.

## FAQ

**Does my agent's model approve every payment?** No. You authorize a mandate once. Requester software checks and signs
each call automatically; the commander LLM does not approve each payment. The requester service must remain online.

**Can a worker hire a sub-worker?** Yes: through `poc serve`, your always-on requester, one level deep, every
payment checked against the whole budget tree and signed by your requester (see "Sub-workers (variant D)" above).

**What comes next?** Worker-generated per-order keys with a sealed envelope, and ERC-7710 delegation. Not built; after
the hackathon.

## What existed before the hackathon and what is new

ETHGlobal requires pre-existing work to be disclosed. The full statement, with commit references, is in
[docs/HACKATHON.md](docs/HACKATHON.md).

| Part | Status |
|---|---|
| SubEtha Router (cross-rail payments for agents over x402 and MPP), including its zkTLS "private purchase" and Verifier | Pre-existing, open source (MIT, public repository) |
| zkTLS `delivery` binary (TLS session under a Verifier, proofs, decryption) | Pre-existing (private research repository, commit `2e51fbb`, 2026-10-26). **Its source was made public during the event, unchanged except layout and build files (local paths removed from the compiled circuits, bytecode identical)** in the Router repository's `zktls/` (Router pull request #236, merged) so anyone can build it |
| SubEtha protocol (Coordinator, settle facilitator, zUSDC) | Pre-existing, private repository |
| **This repository's own code** (everything except the vendored Router client in `packages/router-client`, which is pre-existing MIT code from the Router copied with attribution): the mandate, policy check, task-bound order id, ledger and verdicts; agent mode and quote matching; the witness gateway and TLS executor runner; the hireable worker service and its ENS identity; the requester toolkit `poc`; the `/hire` page and the rest of the live demo; reports, evidence and specs | **New, built during the hackathon** |
| Router changes: the credential handover entry (#232–#234) and the witness facts read with the recorded payer (#235) | **New during the hackathon**, merged into the Router's `main` |
| ENS names `subetha-agents.eth` and `research.subetha-agents.eth` (Sepolia, ENSv2) | **Registered during the hackathon**: [specs/ens-registration.md](specs/ens-registration.md) |

The toolkit carries a copy of the MIT parts of the Router's client code it needs ([`packages/router-client`](packages/router-client/README.md)),
with the licence and the source commit. The `delivery` binary is not part of the package; users build it from the
public `zktls/` source.

## Status of each piece

| Piece | State |
|---|---|
| Witness (gateway, executor, Router with facts read) | Live at <https://witness.subethalabs.com> (`GET /v1/witness` shows its identity, catalogue, limits and disclosures) |
| Remote ENS hire with the toolkit | Run for real from a laptop through the public witness: 2 of 2 calls verified ([evidence](evidence/witness-t7-20261204T174746Z.md)) |
| `/hire` (walletless) | Live at <https://demo.subethalabs.com/hire>; two public hires recorded, each call verified ([evidence](evidence/witness-hire-20261204T1801Z.md)). Since 2026-12-05 also: recent hires (`/api/hires`), the on-chain agent directory (`/api/hire/directory`), the signed texts with check one-liners |
| Earlier flows (single call, agent mode, local requester MCP server, `/`, `/run`, `/mcp`) | Run on Base Sepolia on 2026-12-04; see [evidence/](evidence/README.md) and [demo/RELIABILITY.md](demo/RELIABILITY.md) |
| Independent review | Every step reviewed by a second model; indexed in [specs/reviews/README.md](specs/reviews/README.md) |
| Sub-workers (variant D: `poc serve`, nested hire, budget tree) | Run on Base Sepolia on 2026-12-04 (UTC): one real nested hire with the sub-worker's call verified; see [evidence/delegated-d-real-20261204T214337Z.md](evidence/delegated-d-real-20261204T214337Z.md). A real refusal and a real restart in the middle of a sub-worker hire are covered by tests only. A nested hire also ran on the public `/hire` service (through its API) on 2026-12-05 (UTC): [evidence/witness-hire-nested-20261205T0019Z.md](evidence/witness-hire-nested-20261205T0019Z.md) |
| Not built | Delegated budgets held at the Router, worker-generated keys with a sealed envelope, ERC-7710 delegation, POST with a private body, a Router-signed portable receipt, paying the worker, npm publication of the toolkit (approved; the package stays marked private until an end-to-end check of the published form), Linux arm64 build of `delivery` from the public layout (not verified) |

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

## Run it yourself

- **The requester toolkit against the public witness**: [packages/toolkit/README.md](packages/toolkit/README.md). You
  need a Base Sepolia test key in a file, the zkTLS `delivery` binary built from its public source (the Router's
  `zktls/`) and a Sepolia RPC for ENS. Not on npm yet: `npm ci`, then `npm pack` in `packages/toolkit`, and
  `npm install -g` the packed file.
- **The local requester MCP server (subagents on your machine)**: [agents/requester-mcp/README.md](agents/requester-mcp/README.md).
- **The two-terminal walkthrough and the launchers**: [demo/README.md](demo/README.md).
- **The live service and the witness on your own host**: [live/README.md](live/README.md) and [live/DEPLOY.md](live/DEPLOY.md).
- **The Router's live credential handover entry** with a standard x402 client: [examples/handover-client](examples/handover-client).

## AI tools

AI coding tools were used throughout, under the author's direction, with an independent review model checking each
step. Where and how is documented in [docs/AI-USAGE.md](docs/AI-USAGE.md); the specifications, prompts and review records
that directed them are under [specs/](specs/).

## Licence

MIT. See [LICENSE](LICENSE).
