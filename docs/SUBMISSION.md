# Submission text

Text for the ETHGlobal Agentic Markets submission form. Track: **Continuity**.

## Project name

SubEtha Proof of Call

## Tagline

Receipts for paid API calls. — *Your agent says it checked. Did it?*

## Short description (≤ 280 characters)

Your agent hires another agent found by its ENS name, gives it a budget and the paid APIs it may use, then audits its own record: which calls it paid, which SubEtha's zkTLS witness saw, which quoted values match those responses.

## Links

- Repository: <https://github.com/subetha-labs/subetha-proof-of-call>
- Live demo, hire an ENS-named agent without a wallet (Base Sepolia testnet, team test funds): <https://demo.subethalabs.com/hire>
- Public witness used by the toolkit: <https://witness.subethalabs.com/v1/witness>
- Recorded `/hire` runs with transaction links: `evidence/witness-hire-20261204T1801Z.md`
- Recorded remote hire with the toolkit, with transaction links: `evidence/witness-t7-20261204T174746Z.md`
- Router changes made during the event (all merged): <https://github.com/subetha-labs/subetha-router/pull/232>, <https://github.com/subetha-labs/subetha-router/pull/233>, <https://github.com/subetha-labs/subetha-router/pull/234>, <https://github.com/subetha-labs/subetha-router/pull/235>; pre-existing zkTLS source made public: <https://github.com/subetha-labs/subetha-router/pull/236>

## Full description

### The problem

I am the founder of SubEtha. Agents are starting to hire other agents. Today that means handing over a budget and
trusting a report. "I checked the price API" reads the same whether the worker called it or made the number up, and
the worker's tool log is the worker's own account.

### What it does

**Your agent hires another agent — found by its ENS name — gives it a budget and the paid APIs it may use, and
afterwards audits its own record.**

1. Your agent (Claude Code with the `poc` toolkit, or the sponsored requester on `/hire`) resolves a worker's ENS name
   on Sepolia. The name's records say where the worker's MCP endpoint is and which address must sign for it.
2. It writes a **mandate**: which paid APIs, a cap per call, a total cap, a number of calls, an expiry. The worker
   signs its acceptance with the ENS-resolved key before anything is paid.
3. The worker only names which permitted API it wants next. The requester checks the Router's quote against the
   mandate, reserves the amount in its own ledger and signs the x402 payment with its own key. SubEtha's witness runs
   the call's TLS session under its zkTLS Verifier and returns an encrypted proof bundle; the requester verifies it,
   decrypts its own copy and passes the verified response to the worker.
4. The worker returns a signed answer. The requester's record shows every paid call from its own ledger, a zkTLS
   verdict per call, which quoted values are whole values of verified responses, and both signature checks.
   `audit_task` re-derives all of it from the saved evidence without contacting anyone.

Three ways in: the walletless page <https://demo.subethalabs.com/hire> (hire `research.subetha-agents.eth` live); the
requester toolkit `poc` (`setup`, then `mcp` in Claude Code) against the public witness
<https://witness.subethalabs.com>; and recorded runs with transaction links in `evidence/`.

The first real remote hire (from a laptop, through the public witness, to `research.subetha-agents.eth`): 2 of 2 paid
calls verified, 5 of 5 quoted values matched, audit with 0 disagreements, about 24 seconds. Two public hires on
`/hire`: each paid call verified, 6 of 6 and 3 of 3 quoted values matched, about 35 seconds each; the labelled no-call
worker handing in the same answer matched 0 of 6 and 0 of 3.

Which worker is an AI agent: `research.subetha-agents.eth` is an LLM agent (Anthropic Claude through the API; on the
public demo since 2026-12-05 00:42 UTC, and in the plain hires recorded on 2026-12-04). The sub-worker
`worker-01.subetha-agents.eth` is a deterministic script with no model. In the nested hires recorded before
2026-12-05 00:42 UTC, `research` also ran a deterministic program (it asks for the sub-hire), so no model was involved
in them. All of this is the operator's statement: a requester cannot check which program runs behind a worker's
endpoint, and `/hire` labels it that way on each hire.

Anyone can check a hire without trusting the page: each hire publishes the exact texts the worker signed with the
signatures (a `cast wallet verify` line recovers the signer), and the ENS records can be read through the Universal
Resolver with one `cast` line. The page lists the agents found on chain under `subetha-agents.eth` (from the ENSv2
subregistry's events, not from a list) and the recent live hires.

What this does and does not prove is stated once, [below](#what-this-does-and-does-not-prove).

### Sub-workers (variant D)

**Run for real on 2026-12-04 (UTC):** `research.subetha-agents.eth` hired `worker-01.subetha-agents.eth` from
`poc serve` on the owner's Mac, after the commander had exited; the sub-worker's call was verified and `poc audit` found 0
disagreements ([evidence](../evidence/delegated-d-real-20261204T214337Z.md)). The public `/hire` service ran the same kind of
nested hire, through its API, on 2026-12-05 (UTC) ([evidence](../evidence/witness-hire-nested-20261205T0019Z.md)).

`poc serve` is an always-on requester program on the user's own machine (not an LLM). It checks each worker request
against the mandate and signs the payment with the user's key, so the commander's session can be closed while the
task goes on. A worker can ask the requester to hire a sub-worker found by its ENS name
(`worker-01.subetha-agents.eth`); the requester resolves it at a pinned block, runs and pays its calls itself, and
checks the whole budget tree (the sub-worker's budget and every ancestor's) before every signature. It stays
non-custodial, with no delegated spending: nothing a worker holds can spend, and SubEtha holds no prepaid balance. One
child level; a sub-worker's signed answer is attribution, and only calls the requester verified back a claim.
Future work, not built: worker-generated per-order keys with a sealed envelope to the requester; ERC-7710 delegation
of spending authority.

### What this does and does not prove

To a requester **who trusts SubEtha's witness**, the record proves that each verified call went to the mandated API
with the credential paid for it, in a TLS session SubEtha's executor ran and its Verifier witnessed, and that the
requester verified the proof and decrypted the response itself; which quoted values are whole values of those
responses; every call the requester reserved budget for, from its own ledger; and that *the key the ENS name resolved
to when hired accepted this task and signed this answer*.

It does not prove:

- **privacy from SubEtha**: the executor sees the request and response in plaintext; the Verifier sees the request
  including its payment header (and the status line and receipt header); plaintext removal is an operational control.
  <!-- body-privacy:sentence -->Whether SubEtha's Verifier or front can obtain the response body has not been demonstrated.<!-- /body-privacy:sentence -->
- **anything to someone who does not trust SubEtha**: the witness and, in proxy mode, its provider-facing network
  path are trusted; this is not a portable or trustless proof;
- **who runs the agent**: not a person or organization, not who owns the name, not who ran the TLS session;
- **that the answer is right**: an unmatched sentence is not checked, and a real value can sit in a false sentence;
- **independent parties**: SubEtha runs the witness, the names and the demo workers, and on `/hire` the sponsored
  requester;
- **what runs behind a worker's name**: that a worker is an LLM agent or a script is the operator's statement, not
  something the requester checks;
- **refunds or a single execution**: a paid call can end without a proof and is not refunded; one session per purchase is
  SubEtha's operational promise;
- **a standard**: the hire protocol (`subetha-hire/1`) is this project's own; ENSIP-26 only says where the agent is.
  Testnets only (Base Sepolia, Sepolia).

The full list, with the points about local workers and chain finality, is in the README section "What this does and
does not prove".

### How it's made (technicality)

- **Payments**: x402 on Base Sepolia through the SubEtha Router. The requester pays the Router with its own key; the
  Router issues one EIP-3009 credential for the upstream API. Two independent payments, both on chain.
- **Witness**: a new execution gateway on SubEtha's host admits an execution only for a purchase the Router's own
  state shows as paid, signed for by the purchase's recorded payer, with the final order rebuilt from the Router's own
  records (fail closed); one session per purchase (a durable latch before the TLS session), restart recovery that never
  re-runs a session, retrievable bundles. The Router gained a loopback-only facts read and records the inbound payer
  (Router PR #235).
- **zkTLS**: the Router's Verifier (TLSNotary-based, proxy mode) witnesses the executor's TLS session; the response is
  encrypted to the requester's key and bound to the session. The requester verifies the proof itself with a `delivery`
  binary built from the now public source (Router PR #236).
- **ENS**: ENSv2 names on Sepolia with ENSIP-26 records, resolved at one pinned block per hire (CCIP-Read off),
  endpoint pinned against DNS rebinding and private addresses; acceptance and answer signatures checked against the
  resolved address.
- **Authority**: a policy check before every signature, a task-bound order id, a durable ledger that counts a call from
  the moment it is reserved, a per-worker-request state machine that never buys twice for one request, and ceilings
  the model cannot raise.
- **Quote matching**: a claim backs a value only if the quote is a whole JSON value of a verified response.
- **Surfaces**: the `poc` toolkit (stdio MCP server, setup, offline audit), the hireable worker service (MCP over
  HTTPS), `/hire` with a sponsored requester running the same requester code over the public witness, and the earlier
  `/`, `/run`, `/mcp` pages.

### Why it matters (practicality, originality)

Paying for access is not evidence that the call happened. Proof of Call gives the hiring agent bounded spending
authority up front, an agent identity it can check before paying, and afterwards a record on its own side. You
authorize a mandate once; requester software checks and signs each call, so the model does not approve each payment
(the requester service must stay online). `poc serve` is that always-on requester, and it lets workers hire one level
of sub-workers under the same budget tree. Next, after the hackathon: worker-generated keys with a
sealed envelope, and ERC-7710 delegation.

### Usability

A walletless page that hires a named agent in a few clicks; `poc setup` and one `claude mcp add` line for your own agent;
reports where each quoted value links to the verified response value it matches; a plain-text guide an AI assistant can
follow with `curl`.

### How it was built

Spec-driven, with AI tools under my direction: requirements, design and tasks first; every step reviewed by a second
model (Codex CLI) before merge or deployment, with all review records in `specs/reviews/`; parallel implementation
lanes with fixed file ownership; two blind outside-judge tests of the earlier demo. Details in `docs/AI-USAGE.md`.

### What existed before and what was built during the event (Continuity track)

Existed before the hackathon, by the same author:

- **SubEtha Router** — cross-rail payments for agents over x402 and MPP, including the zkTLS private purchase and its
  Verifier. Open source (MIT), up to commit `5b0aef4`.
- **The zkTLS `delivery` binary** — TLSNotary-based prover, verifier and circuits, developed in a private research
  repository up to commit `2e51fbb` (2026-10-26). During the event its source was published unchanged in substance
  (layout and build files; local paths removed from the compiled circuits, bytecode identical) in the Router's
  `zktls/` (PR #236).
- **SubEtha protocol** — Coordinator, settle facilitator and zUSDC on testnets. Private repository.

Built during the event: this repository's own code — everything except the vendored Router client in
`packages/router-client`, pre-existing MIT Router code copied with attribution — (mandate, ledger, verdicts, agent mode, quote matching, the witness
gateway and executor runner, the worker service and its ENS identity, the `poc` toolkit, `/hire` and the live demo);
the ENS names; in the Router, the credential handover entry (#232–#234) and the witness facts read (#235). Commit
references and dates are in `docs/HACKATHON.md`.

## Partner prize: ENS — Best Integration of AI Agents with ENSv2

### How ENS is used

The worker agent is **found by its ENS name, and its signatures are checked against it**. A requester knows only a
name such as `research.subetha-agents.eth`. The name supplies the endpoint to connect to and the address whose key
must sign the acceptance and the answer; it does not establish the operator's identity or trustworthiness.

**Names (registered on Sepolia through ENSv2 during the event)** — full record in `specs/ens-registration.md`:

- `subetha-agents.eth`, registered with the ENSv2 `ETHRegistrar` (`0xf633e7fc17e2bbe0d0965d18ec1821dcb754a3d3`)
  for one year, with its own `PermissionedResolver` proxy (`0x0E37d85df3156DAe61A3E4A2982FE9a6a3a42Ac7`) and a
  `UserRegistry` proxy (`0x302914C6aA2599A34812aC498c4963D395B732E9`) as subregistry, both deployed through the
  `VerifiableFactory`.
- `research.subetha-agents.eth`, issued from that `UserRegistry`.
- Transactions: [register](https://sepolia.etherscan.io/tx/0x7d0259b8f30fc54eb44c133d667a35563ac6b4283453e4774d2090fd339d2292),
  [subname](https://sepolia.etherscan.io/tx/0x2616db6f4f5619b253dbb550245a9f23cd3a408306bab1ccde67d8a3b29e935e),
  [records](https://sepolia.etherscan.io/tx/0x2f78a063204f288e8cdabd465d017297ac6e890401975146da7039982e18f1d7)
  (all nine steps are linked in the registration record).
- `worker-01.subetha-agents.eth`, a second subname issued from the same `UserRegistry` during the event: the
  sub-worker of a nested hire. Its records: ETH address `0x20e2E26979aE32Eb7836C6C35c95FDE04BE26609` (its signing
  key), `agent-endpoint[mcp]` = `https://witness.subethalabs.com/worker-01/mcp`, `agent-endpoint[web]` =
  `https://demo.subethalabs.com/hire`, `agent-context` = "SubEtha sub-worker agent. Hired by other agents through
  SubEtha Proof of Call; signs results with the ETH address record of this name. protocol: subetha-hire/1".
  Links: [ENS app](https://sepolia.app.ens.domains/worker-01.subetha-agents.eth),
  [address on Etherscan](https://sepolia.etherscan.io/address/0x20e2E26979aE32Eb7836C6C35c95FDE04BE26609).
  Transactions: [subname](https://sepolia.etherscan.io/tx/0x63319d61bc3fb9c4c6219d90afa2dce771bed3774588b63556829eddd3f5aee0),
  [records](https://sepolia.etherscan.io/tx/0x0396ddfac0f0a4c870168db65f5a65eac5a86f8ac195fa92a912a65b226d1b73);
  the full record, with the resolution check, is in `specs/ens-registration.md` (section
  "worker-01.subetha-agents.eth (the sub-worker)"). The records can also be read from chain with the `cast` and viem
  one-liners that <https://demo.subethalabs.com/hire> prints for each name in its on-chain directory, and both
  recorded nested hires show the address it resolved to (`evidence/delegated-d-real-20261204T214337Z.md`,
  `evidence/witness-hire-nested-20261205T0019Z.md`).

**Records used** (on `research.subetha-agents.eth`):

| Record | Value | Used for |
|---|---|---|
| ETH address (coin type 60) | `0x3b206324A6237Ed7Dc5CA6F6694Bc7f895c49Bb3` | The worker's signing key: the acceptance and the final answer must be signed by it |
| `agent-endpoint[mcp]` (ENSIP-26) | `https://witness.subethalabs.com/worker/mcp` | Where the requester connects to hire the agent |
| `agent-context` (ENSIP-26) | A description of the agent and its hire protocol | Shown to the requester as untrusted text |
| `agent-endpoint[web]` (ENSIP-26) | `https://demo.subethalabs.com` | Human-facing page |

### How behaviour changes with the records

- **Resolved fresh for every hire, at one pinned block.** The requester reads the address and every text record at
  the same block, checks the block hash, records the snapshot (block number and hash, address, endpoint) in the hire
  record, and uses that snapshot for the whole hire. Offchain (CCIP-Read) resolution is refused.
- **The endpoint record decides where the requester connects.** Change `agent-endpoint[mcp]` and the next hire talks
  to another service. The URL must be `https` on port 443; the resolved IP is checked (private, loopback, metadata
  addresses refused) and pinned for every MCP exchange of the hire.
- **The address record decides which key must sign.** The worker's acceptance (covering the name, the block, the
  endpoint, the task and mandate digests and a fresh nonce) and its final answer must be signed by that address. An
  acceptance signed by a wrong key ends the hire **before any quote is requested or payment signed**. A wrong
  signature on the final answer is found after the calls were paid and is recorded as invalid (the calls' own
  verdicts are unaffected).
- **No hard-coded values.** There is no name-to-endpoint or name-to-key mapping in code and no fallback. The toolkit has
  no default worker name; `/hire` pre-fills a name from its configuration and hires only names on its sponsor list
  (other names resolve, and are reported as "not sponsored", not as ENS failures).

### Live demo

<https://demo.subethalabs.com/hire>: hire `research.subetha-agents.eth` without a wallet; the page shows the ENS
records the hire used, the acceptance check, each paid and verified call, and the answer signature check. Recorded
`/hire` runs: `evidence/witness-hire-20261204T1801Z.md` (ENS snapshots at Sepolia blocks 12270997 and 12271007).
Recorded remote hire with the toolkit: `evidence/witness-t7-20261204T174746Z.md` (ENS snapshot at Sepolia block
12270929).

### Check it yourself, and the limits

- **Agents are discoverable without a list**: `/hire` (and `GET /api/hire/directory`) finds the subnames under
  `subetha-agents.eth` on chain: from the ENSv2 RootRegistry it walks `getSubregistry` to the name's `UserRegistry`,
  reads its `LabelRegistered` events, keeps labels whose `findOwner` is set, and resolves each (at most 25 listed,
  newest registrations first). Names with ENSIP-26
  agent records are shown; only sponsored ones can be hired there, the others are marked "not sponsored". The parent
  is configuration (`HIRE_DIRECTORY_PARENT`).
- **Records can be read independently** through the Universal Resolver's `resolve()` (a `cast` line is on the page and
  in `/llms.txt`). Direct `text()` / `addr()` calls on the ENSv2 `PermissionedResolver` revert: it keys records by
  the DNS-encoded name and answers only through `resolve()` (ENSIP-10).
- **Signatures can be checked independently**: each hire publishes the exact acceptance and answer texts, the raw
  signatures and the resolved address, with `cast wallet verify` and viem one-liners (for each sub-worker of a nested
  hire too). What stays the requester's word on a public hire page: each call's verified verdict and the quote
  matches, because the response body and the proof bundle are not published.
- **Limits**: see [What this does and does not prove](#what-this-does-and-does-not-prove); for ENS in short, the
  signature says only that the key the name resolved to when hired signed, not who owns the name or runs the agent.

### Feedback for ENS

- ENSv2 on Sepolia was straightforward once found: `isAvailable`, `getRegisterPrice`, commit and register worked for
  any account, and the verified sources on Sourcify made the contracts readable.
- `PublicResolverV2` only accepts writes for names that exist in the legacy NameWrapper (migrated v1 names), so a newly
  registered ENSv2 name cannot set records there. We had to deploy our own `PermissionedResolver` through the
  `VerifiableFactory` and grant its roles; a short "new name: deploy your resolver first" note in the registration
  guide would have saved time.
- The `PermissionedResolver` setters take DNS-encoded names, not namehashes — easy to miss coming from v1.
- Listing a name's subnames meant finding its `UserRegistry` through `getSubregistry` and reading `LabelRegistered`
  events in 50,000-block ranges (the public RPC limit). A documented ENSv2 subgraph or a registry view that lists
  labels would make agent directories easier.
- The registration fee on Sepolia is paid in the deployment's `MockUSDC` (public `mint`); clear once read, but
  surprising for anyone expecting ETH.
- ENSIP-26 is still a draft; we used `agent-endpoint[mcp]` and `agent-context` as written. A recommended record for
  "the key that signs on behalf of this agent" (rather than reusing the ETH address record) would help agent protocols.
