# Architecture

Each item is marked **[exists]** (running code before or outside this repository), **[new]** (built during
the hackathon) or **[planned]** (described, not built yet). The marks are updated as work lands.

## Roles

| Role | What it does | Holds |
|---|---|---|
| **Agent A** (requester) | Defines the task, the APIs that may be used and the budget. Funds the purchases. Checks the evidence afterwards. Can be your own agent through the requester MCP server (`agents/requester-mcp/`), the role CLI, or the public demo service. | Its own wallet key. Never shares it. |
| **Agent B** (worker) | Does the task. In agent mode a model decides which mandated API it needs. The worker's process runs the API call as the TLS client under the Router's Verifier, produces the proof bundle, and returns it with the answer. It does not call the Router API and does not pay. | No key of A. It receives one payment header (a bearer) for one call, and sees the API request and response (it has to, to do the work). |
| **SubEtha Router** | Reads the upstream price with an unpaid request, quotes upstream price plus fee, takes A's payment, and issues one payment credential the upstream accepts. In the zkTLS private purchase used here it does not call the upstream API itself; it runs the Verifier. | Its own outbound signing key and balance. |
| **SubEtha Coordinator** | For zUSDC payments: prepares a receiving address per order, binds the order to the buyer's signed authorization, confirms the payment from the mined receipt. Sends no transaction. | The provider's POS key. |
| **Settle facilitator** (x402 sense) | Broadcasts the buyer's signed authorization and pays the gas. | A broadcaster key. |
| **Upstream provider** | A paid API that accepts x402. Sees a normal x402 payment from the Router's address and, in proxy mode, a connection from the Router's network address. | — |
| **zkTLS Verifier** (run by the Router) | Witnesses the TLS session between B and the provider (in proxy mode it connects to the provider and relays the traffic). It sees the full GET request, including the payment header the Router issued, and the TLS metadata, and records host, path, method, status line and receipt header. It does not see the response body, which is bound to the session. A decrypts the response from the proof bundle with its own key. | The request and TLS metadata; not the response body. |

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
| The named API was called with the paid credential and answered 200 | The Router's zkTLS check of the session B ran (host, path, method, issued payment header, status, receipt) | The Router as the witness; with the relay (proxy) mode also the Router-to-provider network path |
| What the API answered | B, or A itself if the response is encrypted to A's key | The zkTLS proof binds the delivered ciphertext to the session |
| Which submitted claim quotes match whole values in verified API responses (not how the answer was produced) | A compares each quoted value with the JSON response it decrypted for a verified call (whole values only) | A's own check |
| Which calls were paid | A's own ledger, not B's account | A's own record |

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

The Verifier listens on loopback, so a verifiable call always runs on the host of the Router; an agent on another
machine can only ask for one. **[exists]** constraint; exposing the Verifier is **[planned]**, not built.

## Limits

The claims and their limits are stated once, in the README section "What the requester's record establishes, and
what it does not", and in every verdict (`nonClaims`). Everything runs on testnets.
