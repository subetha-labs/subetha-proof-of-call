# SubEtha Proof of Call

*Receipts for paid API calls.*

## Your agent says it checked. Did it?

**Your agent hires another agent — found by its ENS name — gives it a budget and the paid APIs it may use, and
afterwards audits its own record: which calls it paid, which SubEtha's zkTLS witness saw, which quoted values match
those responses.**

A call is **verified** when the API the requester named was called with the payment credential issued for that
purchase, inside a TLS session that SubEtha's servers ran and observed (SubEtha is the "witness"; the technique is
zkTLS), the API answered 200, and the requester decrypted the response with its own key. Built for ETHGlobal
**Agentic Markets** (Continuity track). Testnets only: Base Sepolia for payments, Sepolia for ENS.

## Try it

Everything runs on testnets; nothing uses real money. The full guide, with what each page shows:
[docs/TRY-IT.md](docs/TRY-IT.md).

1. **Browser, no install, no wallet: <https://demo.subethalabs.com/hire>.** Keep `research.subetha-agents.eth`, pick
   the APIs and press hire (tick "Nested hire" to see the worker hire a sub-worker). Limits: 3 hires per IP an hour
   and 6 a day, 10 an hour for everyone together. **If a limit stops you**, open a recent live hire the page lists,
   for example <https://demo.subethalabs.com/hire/39ca7ae45f03e9a002da51f1> (nested) or
   <https://demo.subethalabs.com/hire/155cf60c4d34e70a4af7dfa7> (plain, with its no-call contrast).
2. **Your own agent as the worker, over MCP, no wallet:**
   `claude mcp add --transport http proof-of-call https://demo.subethalabs.com/mcp`, then ask your agent to use the
   proof-of-call tools (prompt and limits: <https://demo.subethalabs.com/llms.txt>). **If a limit stops you**, the
   tool reports the reason; the pinned records at <https://demo.subethalabs.com/showcase> need nothing.
3. **Your own agent as the requester; your key pays, your machine verifies:** `@subetha/proof-of-call@0.1.2` from npm
   (the `poc` command; macOS arm64 or Linux arm64, Node.js 22 or later), with the Router token under
   ["Use the public witness"](#use-the-public-witness). Steps: [packages/toolkit/README.md](packages/toolkit/README.md).
   **If your platform is not supported**, read the recorded run
   [evidence/witness-t7-20261204T174746Z.md](evidence/witness-t7-20261204T174746Z.md).
4. **Preview, worker-executor mode: <https://preview.subethalabs.com>** (new on the last day of the hackathon). Press
   "Hire the worker": one fixed, real testnet run, paid in test zUSDC, in which the hired worker makes the paid call
   itself and proves it. It runs on one separate host on which SubEtha operates every party as separate processes,
   started with the development launcher of `live/dev-local/` with the witness containment check replaced by an
   always-passing check. Limits: 6 an hour and 12 a day per visitor, 8 an hour and 40 a day in total, 60 over the
   life of the preview. **If a limit stops you**, the page lists the recent runs with their outcomes. Details:
   [live/preview/README.md](live/preview/README.md).

## Demo video

**<https://youtu.be/ksaYYmwisbE>** (3 minutes 21 seconds). It shows a worker-executor hire run on 2026-12-06; the
record of those runs, with their transactions: [docs/live-run-20261206.md](docs/live-run-20261206.md).

## How it works

```mermaid
flowchart LR
  R["requester (your agent + poc)"] -- "resolve name at a pinned block" --> ENS["ENS (Sepolia)"]
  R -- "quote, pay, run one call" --> S["SubEtha witness: Router, executor, zkTLS Verifier"]
  S -- "TLS session" --> API["paid API (x402)"]
  R -- "MCP: accept, next call, result, signed answer" --> W["worker (found by ENS name)"]
```

The requester resolves the worker's ENS name; the worker signs its acceptance with the key that name resolved to.
The worker names which permitted API it wants next. The requester checks the Router's quote against its mandate
(the budget and the permitted APIs), signs the payment with its own key, and has the call made under SubEtha's zkTLS
Verifier. It then verifies the proof, decrypts the response, and checks each value the worker's signed answer quotes.

- **witness-executor mode**: SubEtha's executor makes the call (the main demo and the released toolkit).
- **worker-executor mode**: the hired worker makes the call itself, under SubEtha's zkTLS Verifier, and proves it
  (the preview).

Full text: [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md).

## What a verified call means, and what it does not

- SubEtha is the only witness, so a verified call is a statement to someone who trusts SubEtha, not a trustless or portable proof.
- Whether the agent's answer is right is not checked: only quoted values are matched against verified responses.
- On `/hire` and on the preview SubEtha operates every party: the witness, the ENS names, the demonstration workers
  and the requester.
- Who can see request and response bodies differs by mode and is stated, mode by mode, in
  [docs/PROOF-SCOPE.md](docs/PROOF-SCOPE.md). For the requester-executor and worker-executor modes:
  <!-- body-privacy:sentence -->Whether SubEtha's Verifier or front can obtain the response body has not been demonstrated.<!-- /body-privacy:sentence -->
- Testnets only.

## New in the hackathon and pre-existing

| New during the hackathon | Pre-existing (disclosed) |
|---|---|
| This repository's own code (excluding the pre-existing MIT Router client vendored in `packages/router-client`): mandate, ledger, verdicts, quote matching, witness gateway and executor runner, hireable worker service, toolkit `poc`, `/hire` and the live demo | SubEtha Router and its zkTLS Verifier (open source, MIT) |
| Router changes merged into its `main`: credential handover (#232–#234), witness facts with the recorded payer (#235), the `delivery` source made public in `zktls/` (#236) | zkTLS `delivery` binary (private research repository) |
| ENS names `subetha-agents.eth`, `research.subetha-agents.eth`, `worker-01.subetha-agents.eth` (Sepolia, ENSv2) | SubEtha protocol (Coordinator, settle facilitator, zUSDC) |

Full statement: [docs/STATUS.md](docs/STATUS.md) and [docs/HACKATHON.md](docs/HACKATHON.md).

## Where to read more

- [docs/TRY-IT.md](docs/TRY-IT.md): the full "Try it" text, "Run it yourself", the FAQ, and
  **Check it yourself** (signatures, past hires, and ENS records read with a public Sepolia RPC,
  `https://ethereum-sepolia-rpc.publicnode.com`).
- [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md): words used, how it fits together, sub-workers (variant D),
  worker-executor mode.
- [docs/PROOF-SCOPE.md](docs/PROOF-SCOPE.md): what this does and does not prove, in full.
- [docs/STATUS.md](docs/STATUS.md): what existed before and what is new, status of each piece, repository layout,
  tests, AI tools.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [packages/toolkit/README.md](packages/toolkit/README.md),
  [live/preview/README.md](live/preview/README.md), [docs/live-run-20261206.md](docs/live-run-20261206.md),
  [evidence/](evidence/README.md), [specs/](specs/).

## Use the public witness

The public witness is <https://witness.subethalabs.com> (what it is and what it sees: `GET /v1/witness`). Its Router
asks every requester for a principal and a token. For outside requesters there is one shared pair, **published on
purpose**: it is an admission value, not a credential to anyone's funds. Put it in the file `poc setup` takes as
`--router-access-file`:

```json
{"principalId": "witness-public", "token": "57fa61fb6d8b1823bc91edf97782e5781e62fc211c97e63ec9cb6d0a8d2e8ce3"}
```

- Every payment is still signed by your own key with your own Base Sepolia test USDC; this value cannot spend
  anything of yours or of SubEtha's.
- Everyone using it, the public `/hire` page included, shares the witness's limits (how many executions run at once
  and how many requests a minute). Be gentle with it: it is one small machine.
- It may be rotated if it is abused; the current value is always the one in this section.

## Run the tests

`npm install`, `npm run types`, `npm test`. Browser tests skip without Chrome; the integration test skips unless its
dependencies are configured ([docs/STATUS.md](docs/STATUS.md#run-the-tests)). A skipped test is not a passed test.

## AI tools

AI coding tools were used throughout, under the author's direction, with an independent review model checking each
step: [docs/AI-USAGE.md](docs/AI-USAGE.md); the specifications and review records are under [specs/](specs/).

## Licence

MIT. See [LICENSE](LICENSE).
