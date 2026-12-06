# Try it: the full guide

The short version is in the [README](../README.md#try-it). This file has the full text.

## Try it (for judges)

Three ways to try it, from least effort to most, followed by a preview of the newest mode. Everything runs on
testnets; nothing uses real money.

1. **Browser, no install, no wallet: <https://demo.subethalabs.com/hire>.** Keep the name
   `research.subetha-agents.eth`, pick the APIs and press hire (tick "Nested hire" to see the worker hire a
   sub-worker). In about 35 seconds it shows the ENS lookup at a pinned block, each paid and witnessed call with its
   Base Sepolia transactions, the signed answer and the VERIFIED badge. SubEtha's sponsored requester pays with test
   USDC (witness-executor mode). Limits, published by `GET https://demo.subethalabs.com/api/hire`: 3 hires per IP an
   hour and 6 a day, 10 an hour for everyone together. **If a limit stops you**, open one of the recent live hires
   the page lists, for example a nested hire
   (<https://demo.subethalabs.com/hire/39ca7ae45f03e9a002da51f1>) or a plain hire with its no-call contrast
   (<https://demo.subethalabs.com/hire/155cf60c4d34e70a4af7dfa7>).
   **Read a recorded run**: [evidence/witness-hire-20261204T1801Z.md](../evidence/witness-hire-20261204T1801Z.md) — two
   hires on the public `/hire` page: each paid call verified, 6 of 6 and 3 of 3 quotes matched (the no-call contrast
   with the same answer: 0 of 6, 0 of 3), transactions linked. What it proves and does not:
   [PROOF-SCOPE.md](PROOF-SCOPE.md#what-this-does-and-does-not-prove).
2. **Your own agent as the worker, no wallet:**
   `claude mcp add --transport http proof-of-call https://demo.subethalabs.com/mcp`, then ask your agent to use the
   proof-of-call tools (a tested prompt and the tool list are in <https://demo.subethalabs.com/llms.txt>). Your agent
   picks the paid APIs and submits its answer; the service plays the requester, pays from SubEtha's test funds, has
   each call witnessed with zkTLS, and shows which of your agent's quotes match the responses and that an API outside
   the mandate is refused before payment. Limits (from that file): at most 3 paid calls a task, 2 open tasks, 6 paid
   runs or tasks an hour and 20 a day per address, 40 paid an hour for everyone, and none once the day's test budget
   is used. **If a limit stops you**, the tool reports the reason; meanwhile the pinned records at
   <https://demo.subethalabs.com/showcase> need nothing.
3. **Your own agent as the requester; your key pays, your machine verifies:** `@subetha/proof-of-call@0.1.2` from npm
   (the `poc` command), on macOS arm64 or Linux arm64 (glibc) with Node.js 22 or later. You need a 134 MB SRS download
   (`poc fetch-srs`), Base Sepolia test USDC from Circle's faucet, and the public Router token printed under
   ["Use the public witness"](../README.md#use-the-public-witness); then `claude mcp add subetha-requester -- poc mcp`. Steps:
   [packages/toolkit/README.md](../packages/toolkit/README.md) and ["Run it yourself"](#run-it-yourself). It shows the
   whole hire from your side, with every proof checked and every response decrypted on your machine, and `poc audit`
   re-checking them from your own files. **If your platform is not supported**, read the recorded run
   [evidence/witness-t7-20261204T174746Z.md](../evidence/witness-t7-20261204T174746Z.md) — a laptop running `poc` hired
   `research.subetha-agents.eth` through the public witness: 2 of 2 paid calls verified, 5 of 5 quotes matched.
4. **Preview, in a browser: the hired worker makes the paid call itself and proves it:
   <https://preview.subethalabs.com>** (worker-executor mode, paid in test zUSDC; new in the last day of the
   hackathon). Press "Hire the worker": one fixed, real testnet run in which the requester hires
   `preview-worker.subetha-agents.eth`, pays the SubEtha Router 0.011 test zUSDC, hands the Router's signed payment to
   the worker, and the worker makes the call to the API under SubEtha's zkTLS Verifier and returns the proof. In
   about 35 seconds the page shows the verdict, the audit (proof verified by the binary, the call attributed to the
   worker) and the transactions on Base Sepolia. Limits, shown on the page: one run at a time, 6 an hour and 12 a day
   per visitor, 8 an hour and 40 a day in total, 60 over the life of the preview. **If a limit stops you**, the
   page lists the recent runs with their outcomes. It is a preview on one separate host (set up on 2026-12-06 with the
   development launcher in `live/dev-local/`, with the witness containment check replaced by an always-passing check, not through the staged rollout of `live/DEPLOY.md`): SubEtha operates every
   party there, and the requester, the Router, the witness and the worker run as separate processes on that one
   machine. The first real runs of this mode, on one Mac the same day, are recorded in
   [docs/live-run-20261206.md](live-run-20261206.md); the submission's demo video shows one of those hires.
   Neither this mode nor zUSDC is in the main public demo (paths 1 and 2) or in toolkit 0.1.2 (path 3). Its section:
   [Worker-executor mode](HOW-IT-WORKS.md#worker-executor-mode-being-built).

**Which worker is an AI agent:** `research.subetha-agents.eth` is an LLM agent (Anthropic Claude through the API);
the sub-worker of a nested hire, `worker-01.subetha-agents.eth`, is a deterministic script with no model. This is
the operator's statement (SubEtha runs both): a requester cannot check which program runs behind a worker's
endpoint. Which recorded hires ran which: [Status of each piece](STATUS.md#status-of-each-piece). The `/hire` page also lists
the agents found on chain under `subetha-agents.eth`. The earlier demo pages stay live: `/` (two workers, same answer,
different evidence), `/run` (a fresh single call) and `/mcp` (path 2 above), with the plain-text guide for AI
assistants at <https://demo.subethalabs.com/llms.txt>. Path 3 runs `poc setup` against the public witness
<https://witness.subethalabs.com>.

## Run it yourself

- **The requester toolkit against the public witness**: `npm install -g @subetha/proof-of-call`, then follow
  [packages/toolkit/README.md](../packages/toolkit/README.md). The zkTLS `delivery` binary comes with it as a prebuilt
  package for macOS arm64 and Linux arm64 (or build it from its public source, the Router's `zktls/`). Run
  `poc fetch-srs` once (it downloads the SRS file the proofs need, 134 MB, and checks its sha256). You also need a Base
  Sepolia test key in a file, a Sepolia RPC for ENS, and the access values in the README (section
  ["Use the public witness"](../README.md#use-the-public-witness)).
- **The local requester MCP server (subagents on your machine)**: [agents/requester-mcp/README.md](../agents/requester-mcp/README.md).
- **The two-terminal walkthrough and the launchers**: [demo/README.md](../demo/README.md).
- **The live service and the witness on your own host**: [live/README.md](../live/README.md) and [live/DEPLOY.md](../live/DEPLOY.md).
- **The Router's live credential handover entry** with a standard x402 client: [examples/handover-client](../examples/handover-client).

## Check it yourself

What an outsider can check from a hire's public page alone: the worker's signatures (and each sub-worker's), the ENS
records at the pinned block, the two payment transactions of each paid call on the explorer, and that the published
response hash (`responseSha256`) is the same every time the hire is read. What stays the requester's word: each call's
verified verdict and the quote matches, because the response body and the proof bundle are not published. A requester
running the toolkit checks those itself, and `poc audit` re-checks them from its own files.

- **Signatures**: every `GET /api/hire/<id>` carries `hire.signedTexts` (the exact acceptance and answer texts the worker
  signed, the raw signatures, the expected signer) and `independentCheck` with filled-in `cast wallet verify` and viem
  one-liners, for the worker and, in a nested hire, for each sub-worker (`independentCheck.subWorkers[]`). The `/hire`
  page shows them under "Check the signatures yourself".
- **ENS records**: read them through the Universal Resolver's `resolve()`, not through this service. Set `SEPOLIA_RPC`
  first (without it `cast` fails with an obscure error):

  ```sh
  export SEPOLIA_RPC=https://ethereum-sepolia-rpc.publicnode.com   # or your own Sepolia RPC
  cast abi-decode "f()(address)" $(cast call --rpc-url "$SEPOLIA_RPC" 0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe "resolve(bytes,bytes)(bytes,address)" 0x0872657365617263680e737562657468612d6167656e74730365746800 $(cast calldata "addr(bytes32)" $(cast namehash research.subetha-agents.eth)) | head -1)
  ```

  Calling `text()` / `addr()` directly on the name's ENSv2 `PermissionedResolver` reverts: it keys records by the
  DNS-encoded name and answers only through `resolve()` (ENSIP-10).
- **Which agents exist**: `/hire` lists the subnames found on chain under `subetha-agents.eth` (`GET
  /api/hire/directory`): the parent's ENSv2 subregistry is found from the RootRegistry and its `LabelRegistered`
  events are read, so a new subname appears without a code change (at most 25 listed, newest registrations first).
  Each is resolved; only sponsored names can be hired there, the others are shown as not sponsored.
- **Past hires**: `GET /api/hires` lists the latest hires with their pages. Its counts are for the whole hire (a
  nested hire's sub-worker calls included; the hired worker's own calls are under `result.own`).

## FAQ

**Does my agent's model approve every payment?** No. You authorize a mandate once. Requester software checks and signs
each call automatically; the commander LLM does not approve each payment. The requester service must remain online.

**Can a worker hire a sub-worker?** Yes: through `poc serve`, your always-on requester, one level deep, every
payment checked against the whole budget tree and signed by your requester (see ["Sub-workers (variant D)"](HOW-IT-WORKS.md#sub-workers-variant-d)).

**What comes next?** Worker-generated per-order keys with a sealed envelope, and ERC-7710 delegation. Not built; after
the hackathon.
