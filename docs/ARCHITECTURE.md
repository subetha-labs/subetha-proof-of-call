# Architecture

Each item is marked **[exists]** (running code before or outside this repository), **[new]** (built during
the hackathon) or **[planned]** (described, not built yet). The marks are updated as work lands.

> **Which flow is which.** This file describes two flows; they differ in who runs the TLS call.
> - **Witness flow** (the main one: the toolkit `poc` and `/hire`): SubEtha's executor runs the call on the witness
>   host; the worker only names an API. See "Witness topology", "Who sees and holds what" and "Sub-workers".
> - **Local flow** (the earlier one: the role CLIs, the local requester MCP server, `/run` and `/mcp`): the worker's
>   own process runs the call, on the same host as the Router. "Agent B" in "Roles", and the hand-off in "Money",
>   describe it.
> - "Authority" and "Evidence" hold for both; "Where the call runs" lists every entry point with its flow.
> - The witness flow has two execution modes: **witness-executor** (above; the only mode the public witness runs) and
>   **requester-executor** (the requester's own machine runs the session and the proof; built, not enabled), described
>   in "Requester-executor mode". A third, **worker-executor** (the hired worker's own host runs them), is being
>   built and is not deployed: "Worker-executor mode".

## Witness topology (the main flow since 2026-12-04) **[new]**

The zkTLS Verifier listens on loopback, so without a relay a verifiable call must run on the Verifier's host (the
requester-executor mode below adds such a relay, the front). The witness design turns
that into the product: SubEtha operates one host that runs a Router, a TLS executor and the loopback Verifier as an
explicitly trusted **witness**. The requester and the worker can be anywhere.

```
 requester R (anywhere)                witness S: witness.subethalabs.com (SubEtha)          worker W (anywhere)
 ┌──────────────────────────┐   HTTPS  ┌───────────────────────────────────────────┐        ┌──────────────────────┐
 │ poc mcp / sponsored R    │────────▶ │ execution gateway  /v1/executions,        │        │ worker service (MCP) │
 │ mandate, policy check    │          │   execution store, scheduler, executor    │        │ accept_task,         │
 │ ledger, funding key      │────────▶ │ SubEtha Router  /v1/private/quotes,       │        │ next_action,         │
 │ verify proof, decrypt    │          │   /purchases, /attest, /record            │        │ supply_result,       │
 │ hire orchestrator, audit │          │   facts read on loopback only (PR #235)   │        │ get_result           │
 │ ENS resolver             │          │ Verifier on 127.0.0.1 ◀── executor ──▶ provider    │ identity key = ENS   │
 └─────┬────────────────────┘          └───────────────────────────────────────────┘        │ address record       │
       │ Sepolia RPC: ENS records at one pinned block                                        └──────────▲───────────┘
       └────────────── MCP over HTTPS, always started by R, to the pinned agent-endpoint[mcp] ───────────┘
```

One hire, in order: R resolves W's name (address, `agent-endpoint[mcp]`, `agent-context`) at one block → W signs its
acceptance with the resolved key (else nothing is paid) → W asks for one permitted API → R reserves a slot, takes a
quote, checks it against the mandate, reserves the amount in its ledger, signs the payment → R signs an execution
request as the purchase's payer → S checks payer, ownership and the final order against the Router's own state, runs
one TLS session under the Verifier and proves it → R collects the bundle, has the Router attest it, verifies the proof
and decrypts the exact attested bytes → R supplies the verified response to W → W returns a signed answer → R checks the
signature, matches quotes and writes the verdict. `audit_task` re-derives every check from the saved evidence offline.

Deployed on the existing demo host (owner decision D1, branch A): the witness Router is a separate instance with its
own keys and journal; the gateway shares one proof scheduler with the live demo (one proof at a time); the worker
service runs as its own low-privilege user behind `/worker/mcp`. `GET /v1/witness` publishes the Router recipient, the
executor's sha256, the catalogue, the limits, the retention and the disclosures.

### Who sees and holds what

| Party | Holds | Sees | Trusted for |
|---|---|---|---|
| Requester R | Funding key, per-order decryption secret, mandate, ledger, hire records | Task, approved request, its own decrypted response, worker answer | — (it is the party the record is for) |
| SubEtha Router | Its outbound payment key and balance, purchase state | Quotes and payment metadata | Issuing one credential per paid quote; attesting the bundle |
| SubEtha executor | One upstream payment credential per call, TLS client state | **The full request and response in plaintext** | Running the session it was asked for, once; removing plaintext afterwards (operational, not cryptographic) |
| SubEtha Verifier | Its view of the session | The full GET request **including its payment header**, the status line and receipt header. <!-- body-privacy:sentence -->Whether SubEtha's Verifier or front can obtain the response body has not been demonstrated.<!-- /body-privacy:sentence --> In this flow the executor sees the response anyway | Witnessing that this session, with this credential, reached the named API and got 200 |
| SubEtha network path (proxy mode) | — | Encrypted traffic to the provider | Not being an attacker colluding against the session |
| Worker W | Its identity key, a per-task secret, a model credential if it uses a model | The task, the permitted API names, the verified responses R chooses to return | Nothing: its answer is untrusted text; only its signatures are checked |
| Provider | TLS server keys | Request, payment credential, response | Its own answer |

R's keys never leave R; W receives none of R's keys, no payment credential and no Verifier address (in this mode and
in requester-executor mode; in worker-executor mode W receives the payment credential of each call it runs). SubEtha runs the witness and the demonstration worker, and on `/hire` also the sponsored requester;
this common operator is disclosed on `/hire` and in the README.

Limits of this topology, in short: the record is a statement to a requester who trusts SubEtha as the witness (and, in
proxy mode, its provider-facing network path), not a portable or trustless proof. SubEtha's executor sees every
request and response in plaintext; the ENS signature says only that the key the name resolved to when hired accepted
the task and signed the answer, not who runs the agent or that the answer is correct; one session per purchase and
plaintext removal are operational promises, not cryptographic guarantees; a paid call can end without a proof and is
not refunded. The full claims and non-claims are in the README section "What this does and
does not prove".

## Requester-executor mode **[new]** (built; not enabled on the public witness)

**Stage, requester-executor mode:** implemented; automated tests passed; acceptance A-1 pending; not enabled on the public witness. No released toolkit has it: `@subetha/proof-of-call@0.1.2` on npm runs witness-executor mode only.

**Stage, zUSDC inbound:** not built.

In this mode the requester R runs the TLS session and the proof **on its own machine** with the published `delivery`
binary; SubEtha's executor is not used. The session's counterpart is still the purchase's Verifier on the witness host,
which listens on loopback only. R reaches it through two new pieces:

- **The Verifier front** (on the witness host, `GET /v1/verifier-sessions/{paymentId}` with an HTTP Upgrade behind the
  host's reverse proxy): it authenticates the request as signed by the purchase's recorded payer, checks the
  deadlines and the published limits, records the claim durably, opens the one connection to the purchase's Verifier
  and then relays bytes in both directions. A purchase's Verifier accepts one session; the front keeps a session record
  (ids, digests, byte counts, times) and no relayed bytes. The witness switches the mode with
  `WITNESS_REQUESTER_EXECUTOR` (`0`, `restricted` with a published payer allow-list, or `1`) and publishes the stage
  in `GET /v1/witness`.
- **The forwarder** (on R's machine): a listener on `127.0.0.1` that carries the `delivery` binary's Verifier
  connection over the upgraded stream. The binary is started by a gated supervisor only after the front has answered
  `101`, and its process group is confirmed gone before the call is decided.

One call, in order (requester-executor design, section 1):

```
R (toolkit)                         witness host S                                   provider P
| keygen, quote, checkQuote, reserve, sign, purchase, finalize        (as in witness-executor mode)
| [forwarder listens 127.0.0.1:<p>; gated supervisor started, binary NOT started]
| [sign the session request; state attach_sent]
|-- GET /v1/verifier-sessions/{pid}  Upgrade ---> reverse proxy --> front: authenticate, claim (recorded)
|                                                 front --TCP--> 127.0.0.1:<verifier port>  (the one accept)
|<------------- 101 Switching Protocols ---------|
| gate opened: delivery executor-session --verifier-addr 127.0.0.1:<p> --tls-mode proxy
|   delivery (on R) <-> forwarder <== TLS ==> proxy <-> front <-> Verifier ---- TLS 1.2 ----> P
| session ends; the stream closes
| delivery executor-prove (local, no network) -> bundle
|-- attest, status, record at the Router   (as in witness-executor mode)
| decrypt (verifies the proof) -> verdict, ledger
```

Who sees what changes only for the executor's cells: no executor runs on S for the call. The Verifier still sees the
request with the payment header SubEtha's Router issued, the status line and the receipt header, and the request with
that header stays on the witness host. <!-- body-privacy:sentence -->Whether SubEtha's Verifier or front can obtain the response body has not been demonstrated.<!-- /body-privacy:sentence -->
Afterwards R supplies the response to the worker; whoever operates the worker or the provider learns it.
The provider still sees SubEtha's address. A dropped session is never repeated: the call is then paid and not
verified, and nothing is refunded. `/hire` stays in witness-executor mode: there SubEtha is the requester and operates
the demonstration workers, so the other mode would hide nothing.

**Two inbound assets** (how R pays the witness Router, independent of the execution mode): **test USDC** (the Router's
recipient is pinned at setup and every payment is checked against it) and **test zUSDC** (the requester side is built:
`poc setup --inbound zusdc`, the zUSDC pin, the payment records; restricted acceptance only; each order has its own
receiving address prepared by the SubEtha Coordinator; there is no pinned recipient, R compares that address with the
witness Router's quote only, bounded by the mandate, and the check through the Coordinator is not built; the payer
address, the recipient, the amount, the token, the transaction and the time stay public on chain). zUSDC is not
offered on the public demonstration host. In one local session on 2026-12-06 three purchases were paid in test zUSDC
on testnets: one Router-only private purchase and two toolkit hires in worker-executor mode
([live-run-20261206.md](live-run-20261206.md)). Before that session every Proof of Call payment recorded in this
repository was in test USDC. Earlier zUSDC payments recorded here were separate Router handover checks on
2026-12-04, outside the Proof of Call flow. The stage line above follows the execution record, where the zUSDC text task CZ2 is not yet
recorded.

Requirements, design and tasks: [specs/requester-executor-requirements.md](../specs/requester-executor-requirements.md),
[specs/requester-executor-design.md](../specs/requester-executor-design.md),
[specs/requester-executor-tasks.md](../specs/requester-executor-tasks.md).

## Worker-executor mode **[new]** (being built; not deployed)

In this mode the hired worker W runs the TLS session and the proof **on its own host** with the published `delivery`
binary; SubEtha's executor is not used and R's machine does not run the call. R buys the call exactly as in the other
modes, then, for that one purchase, registers with the witness an **execution grant** (signed by the purchase's
payer, naming the purchase, the key W's ENS name resolved to at hire, and an expiry) and hands W the final order and
the grant. W attaches to the purchase's Verifier through the Verifier front, authenticated by the registered grant and
its own signature, makes the call, proves it and returns the bundle with a signed statement naming it. R verifies the
Router's attestation, the proof and the decryption with its own key before it treats the call as verified.

What exists (each part reviewed and passing automated tests on doubles and local processes, not on any host): the
protocol module (`packages/protocol/src/execution-grant.ts`); the witness's grant registration, grantee attach,
stages and published limits; the worker service's execution store, tools and runner, with its start-up
reconciliation (an entry it cannot settle waits for an operator command); the requester's
transport, planning, verification, attribution and audit; the hire flow; the toolkit option
(`--mode worker-executor --acknowledge-worker-executor`); the integration tests on doubles. Run for real in
one local session on 2026-12-06: two toolkit hires on testnets, paid in test zUSDC, every party on one Mac, the witness started by a development launcher
([live-run-20261206.md](live-run-20261206.md)). Not done: the local real-binary test (WE2), the body-privacy
experiment WX-4, a run on Linux, any deployment; no worker host exists. The witness switch is
`WITNESS_WORKER_EXECUTOR` (`0`, `restricted`, `1`); `1`, the public stage, refuses to start while the body-privacy
state is not "demonstrated", so today only `0` and `restricted` are possible.

| Data, per call | witness-executor | requester-executor | worker-executor |
|---|---|---|---|
| Request line, `Host`, payment header | R, Router, executor, Verifier, provider | R, Router, Verifier (the front relays), provider | R, **W**, Router, Verifier (the front relays), provider |
| Status line, receipt header | R, executor, Verifier, provider | R, Verifier, provider | **W**, R (from the bundle), Verifier, provider |
| Response in plaintext, during the call | R, executor, provider | R, provider | **W** (and whoever operates it, and its model provider if the model is given it), provider; R only once it decrypts the bundle |
| Response after the call | R; W once R supplies it | the same | W already has it; R by decrypting. SubEtha learns it if it operates W or the provider |
| Bundle | the executor produces it | R produces it | **W produces it; W can withhold it** |
| Who connects to the witness for the session | — (same host) | R | **W** (the witness sees W's network address; R's for the registration) |

For body privacy this mode is in the same state as requester-executor mode:
<!-- body-privacy:sentence -->Whether SubEtha's Verifier or front can obtain the response body has not been demonstrated.<!-- /body-privacy:sentence -->
For each purchase of this mode the witness also records which key's signed request it authenticated under the grant
and connected to the Verifier; the proof itself does not identify the worker. A verified call is **worker attributed**
only when the grant, that session record and the worker's statement all agree; otherwise it is recorded as "verified;
worker not attributed" with the missing evidence. A call the worker fails to make, makes outside the verified session
or does not prove is paid and not verified, costs at most its price and is not refunded; a session is never repeated.

What R shows before signing in this mode includes the line (generated for the release's state):
"<!-- body-privacy:worker-executor-disclosure -->The worker you hired runs the TLS session and the proof on its own host. SubEtha's executor is not used and this machine does not run the call. SubEtha's Verifier sees the request (request line, Host and the payment header), the status line and the receipt header. Whether SubEtha's Verifier or front can obtain the response body has not been demonstrated.<!-- /body-privacy:worker-executor-disclosure -->"
The witness's published description of the mode (`disclosures.workerExecutor`; published by a witness running this
code, not by the public witness today): "<!-- body-privacy:witness-disclosure -->In worker-executor mode the hired worker runs the TLS client and the proof on its own host under a grant the requester registered here. For each purchase this witness records which key's request it authenticated under the grant and connected to the Verifier. The request, including the payment header this witness's Router issued, is visible to the witness. Whether SubEtha's Verifier or front can obtain the response body has not been demonstrated. Whoever operates the worker sees the response.<!-- /body-privacy:witness-disclosure -->"
For comparison, its description of requester-executor mode (`disclosures.requesterExecutor`):
"<!-- body-privacy:requester-executor-disclosure -->In requester-executor mode the requester runs the TLS client and the proof on its own machine, and the executor on the witness host is not used. The witness relays the session between the requester and its Verifier. Whether SubEtha's Verifier or front can obtain the response body has not been demonstrated. The request, including the payment header the witness Router issued, the status line and the receipt header are visible to the witness, and the request remains on the witness host. The requester later supplies response data to its worker; the witness operator learns that data if it operates that worker or the Provider.<!-- /body-privacy:requester-executor-disclosure -->"

Requirements, design and tasks: [specs/worker-executor-requirements.md](../specs/worker-executor-requirements.md),
[specs/worker-executor-design.md](../specs/worker-executor-design.md),
[specs/worker-executor-tasks.md](../specs/worker-executor-tasks.md).

## Roles

| Role | What it does | Holds |
|---|---|---|
| **Agent A** (requester) | Defines the task, the APIs that may be used and the budget. Funds the purchases. Checks the evidence afterwards. Can be your own agent through the requester MCP server (`agents/requester-mcp/`), the role CLI, or the public demo service. | Its own wallet key. Never shares it. |
| **Agent B** (worker) | Does the task. In agent mode a model decides which mandated API it needs. In the local flow the worker's process runs the API call as the TLS client under the Router's Verifier and returns the proof bundle; in the witness flow it only names the API and receives the verified response from A. It does not call the Router API and does not pay. | No key of A. Local flow: one payment header (a bearer) for one call. Witness flow: no payment credential at all; its own identity key, whose address is its ENS name's address record. |
| **SubEtha witness** (witness flow) | Runs the TLS session for A's paid purchase on SubEtha's executor, under the Verifier, once per purchase, and returns the encrypted proof bundle. | One upstream credential per call; sees request and response in plaintext. |
| **SubEtha Router** | Reads the upstream price with an unpaid request, quotes upstream price plus fee, takes A's payment, and issues one payment credential the upstream accepts. In the zkTLS private purchase used here it does not call the upstream API itself; it runs the Verifier. | Its own outbound signing key and balance. |
| **SubEtha Coordinator** | For zUSDC payments: prepares a receiving address per order, binds the order to the buyer's signed authorization, confirms the payment from the mined receipt. Sends no transaction. | The provider's POS key. |
| **Settle facilitator** (x402 sense) | Broadcasts the buyer's signed authorization and pays the gas. | A broadcaster key. |
| **Upstream provider** | A paid API that accepts x402. Sees a normal x402 payment from the Router's address and a request from B's network address. | — |
| **zkTLS Verifier** (run by the Router) | Takes part in, or relays, the TLS session between B and the provider, and records what was publicly revealed: host, path, method, the payment header it issued, status line and receipt header. <!-- body-privacy:sentence -->Whether SubEtha's Verifier or front can obtain the response body has not been demonstrated.<!-- /body-privacy:sentence --> | Its view of the session. |

## Money

```
Agent A ──(1) pays the Router: USDC on Base Sepolia (x402, EIP-3009), signed by A for one specific order──▶ Router
Router  ──(2) signs one upstream payment credential (EIP-3009) from its own balance; does not send it
Agent A ──    builds the final order with that credential and hands it to B (file hand-off)
Agent B ──(3) presents the credential to the provider inside the verified TLS session──▶ Provider settles (2)
```

- (1) and (2) are two independent payments, not a swap and not a bridge. The zkTLS private purchase that does
  this is **[exists]**. Splitting it so that A pays and B executes is **[new]** (this repository).
- A second, separate Router change was made during the event: a "credential handover" entry where a standard
  x402 client pays the Router and receives the upstream credential without any zkTLS verification. It lives in
  the Router repository (merged into `main`, run on Base Sepolia with USDC and zUSDC, and served by the
  public testnet Router at `https://router.subethalabs.com/x402/v1/handover`)
  and is a separate entry: the Proof of Call flow uses the zkTLS purchase, because that is what verifies use. **[new]**
- Three amounts are kept apart in A's ledger and in every verdict: the upstream API price, the Router fee, and
  B's reward for the work. B's reward is recorded as 0: paying B is out of scope. **[new]** (recording) / **[planned]** (paying B)
- No refund is promised anywhere. A payment can succeed without a credential being delivered; the Router
  records which leg completed.

## Authority

- A approves a purchase by signing the inbound payment for one specific order (upstream URL, method,
  price, fee, deadlines). Without A's signature nothing is bought. **[exists]**
- Spending "within a budget, without a click per purchase": a policy signer on A's side that signs only
  orders matching A's mandate: allowed API (host, path, method), per-call cap, total cap, call count and expiry.
  The check runs on the Router's quote before A's ledger reservation and before A signs. **[new]**
- The task is bound into the purchase: the order id is derived from the task id and the call number, and the
  order id is part of the intent the Router binds the payment to. **[new]**
- The Router never holds A's or B's key. B never holds A's key.

## Evidence

| What A wants to know | Where it comes from | Trust |
|---|---|---|
| A's payment happened | Chain (the inbound transaction) | Chain |
| The provider was paid | Chain (the outbound transaction, payer = Router) and the provider's receipt header | Chain; the receipt is the provider's claim |
| The named API was called with the paid credential and answered 200 | The zkTLS check of the session B ran (local flow) or SubEtha's executor ran (witness flow) (host, path, method, issued payment header, status, receipt) | The Router as the witness; with the relay (proxy) mode also the Router-to-provider network path |
| What the API answered | B, or A itself if the response is encrypted to A's key | The zkTLS proof binds the delivered ciphertext to the session |
| Which submitted claim quotes match whole values in verified API responses (not how the answer was produced) | A compares each quoted value with the JSON response it decrypted for a verified call (whole values only) | A's own check |
| Which calls were paid | A's own ledger, not B's account | A's own record |
| Which agent accepted the task and signed the answer (witness flow) | B's signatures checked against the address its ENS name resolved to at the pinned block | ENS at that block; says nothing about who owns the name or ran the session |

- zkTLS private purchase in the Router: **[exists]**, verified on testnets in MPC and proxy modes, with
  limits (response body up to 704 bytes, TLS 1.2, third-party APIs GET only). This project's runs use proxy mode.
- A reading the verdict from the Router itself and decrypting the proven response with its own key, without
  taking any statement from B: **[new]**. Quote matching and the ledger-derived call history: **[new]**.
  A portable receipt signed by the Router: **[planned]**.

## Where the call runs

| Flow | Who chooses the call | Who runs the TLS session, where |
|---|---|---|
| Role CLIs (`requester` / `worker`) | The operator | The worker process, on the same host as the requester and the Router |
| Requester MCP server (your own agent hires a subagent) | The subagent's model | The subagent's worker process, on the requester's host |
| Public demo, `/run` | The visitor picks a scenario | A worker process on the demo host |
| Public demo, `/mcp` (your agent as the worker) | The visitor's model, remotely | A worker process on the demo host, on the agent's behalf |
| Witness flow: toolkit `poc` or `/hire` (requester and worker anywhere) | The worker's model, remotely, by naming a permitted API | SubEtha's executor on the witness host, for the requester's purchase **[new]** |
| Witness flow, requester-executor mode: toolkit `poc` built from this repository (not enabled on the public witness) | The worker's model, remotely, by naming a permitted API | The requester's own machine, through the Verifier front on the witness host **[new]** |
| Witness flow, worker-executor mode (being built; not deployed, in no released toolkit) | The worker's model, remotely, by naming a permitted API | The hired worker's own host, through the Verifier front on the witness host, under the requester's grant **[new]** |

The Verifier listens on loopback, so in the local flow and in witness-executor mode a verifiable call runs on the
Verifier's host. **[exists]** constraint. Witness-executor mode keeps it and runs every call on SubEtha's executor
instead of in a worker process. In requester-executor mode the call runs on the requester's own machine instead: the
Verifier still listens on loopback only, and the authenticated front on its host relays the session to it.

## Sub-workers (variant D) **[new]**

Run for real on 2026-12-04 (UTC); evidence:
[evidence/delegated-d-real-20261204T214337Z.md](../evidence/delegated-d-real-20261204T214337Z.md). Spec:
[specs/delegated-d.md](../specs/delegated-d.md).

```
 commander session (may be closed)      poc serve on the user's machine (R)             workers (by ENS)
 submit task, mandate ─────────────────▶ checks every request against the mandate ──▶ W1 research.subetha-agents.eth
                                         journal tree.jsonl: root ─ child budgets   ◀── W1: {kind:"hire", worker-01...}
                                         resolves W2 at a pinned block, hires it   ──▶ W2 worker-01.subetha-agents.eth
                                         checks [root, child] before every signature, pays, verifies, supplies W2's
                                         signed result to W1
```

- `poc serve` is an always-on requester program on the user's own machine, not an LLM. It checks each worker request
  against the mandate and signs; the commander's session can be closed.
- A worker can ask the requester to hire a sub-worker found by ENS (`worker-01.subetha-agents.eth`, from configured
  names). The requester checks the whole budget tree (the sub-worker and every ancestor: API, per-call cap, remaining
  total, call count, expiry) and appends the reservation durably before every signature.
- Non-custodial, no delegated spending: nothing a worker holds can spend; the requester signs every payment with its
  own key; SubEtha holds no prepaid balance. One child level.
- `/hire` has a nested option. It is a deployment switch (`HIRE_DELEGATED_ENABLED=1`; a service started without it
  does not offer it) and it is on on the public demo. It shows the tree from the requester's delegated task verdict,
  and the hire's totals count the sub-worker's calls the requester verified itself (`hire.summary.tree`).
- Future, not built: worker-generated per-order keys with a sealed envelope (spec section 9). ERC-7710 delegation of
  spending authority. **[planned]**

## Limits

The claims and their limits are stated once, in the README section "What this does and
does not prove". Verdicts carry the local flow's `nonClaims` list, and verdicts of calls made through the witness
append the witness-specific non-claims (executor plaintext, the Verifier's view, trust in SubEtha's witness, no
independence of the worker from it; for a hire, the ENS signature's scope; on `/hire`, the common operator). The
witness disclosures are printed in full on `/hire` and in the README; the toolkit's README carries a shorter, partial trust statement. Everything runs on testnets.
