# Architecture

Each item is marked **[exists]** (running code before or outside this repository), **[new]** (built during
the hackathon) or **[planned]** (described, not built yet). The marks are updated as work lands.

## Roles

| Role | What it does | Holds |
|---|---|---|
| **Agent A** (requester) | Defines the task, the APIs that may be used and the budget. Funds the purchases. Checks the evidence afterwards. | Its own wallet key. Never shares it. |
| **Agent B** (worker) | Does the task. Buys API access through the Router and calls the upstream API itself. Returns the result and the evidence. | No key of A. Sees the API request and response (it has to, to do the work). |
| **SubEtha Router** | Acts as a standard x402 provider towards the buyer. Reads the upstream price with an unpaid request, quotes upstream price plus fee, takes the payment, and returns a payment credential the upstream accepts. Does not call the upstream API. | Its own outbound signing key and balance. |
| **SubEtha Coordinator** | For zUSDC payments: prepares a receiving address per order, binds the order to the buyer's signed authorization, confirms the payment from the mined receipt. Sends no transaction. | The provider's POS key. |
| **Settle facilitator** (x402 sense) | Broadcasts the buyer's signed authorization and pays the gas. | A broadcaster key. |
| **Upstream provider** | A paid API that accepts x402. Sees a normal x402 payment from the Router's address and a request from B's network address. | — |
| **zkTLS Verifier** (run by the Router) | Takes part in, or relays, the TLS session between B and the provider without being able to read it, and records what was publicly revealed: host, path, method, the payment header it issued, status line and receipt header. | No TLS plaintext. |

## Money

```
Agent A ──(1) pays the Router: USDC or zUSDC on Base Sepolia, standard x402──▶ Router
Router  ──(2) signs an upstream payment credential (EIP-3009) from its own balance; does not send it
Agent B ──(3) presents the credential to the provider with its API request──▶ Provider settles (2)
```

- (1) and (2) are two independent payments, not a swap and not a bridge. **[exists]** for the Router paying
  the provider itself; **[new]** for returning the credential instead ("credential handover").
- Three amounts are kept apart: the upstream API price, the Router fee, and B's reward for the work. B's
  reward is outside the Router. **[planned]**
- No refund is promised anywhere. A payment can succeed without a credential being delivered; the Router
  records which leg completed.

## Authority

- A approves a purchase by signing the inbound payment for one specific order (upstream URL, method,
  price, fee, deadlines). Without A's signature nothing is bought. **[exists]** (binding) / **[new]** (the
  standard-client entry)
- Delegation "within a budget, without a click per purchase": a policy signer on A's side that signs only
  orders matching A's allow-list of APIs, per-purchase cap and total cap. **[planned]**
- The Router never holds A's or B's key. B never holds A's key.

## Evidence

| What A wants to know | Where it comes from | Trust |
|---|---|---|
| A's payment happened | Chain (the inbound transaction) | Chain |
| The provider was paid | Chain (the outbound transaction, payer = Router) and the provider's receipt header | Chain; the receipt is the provider's claim |
| The named API was called with the paid credential and answered 200 | The Router's zkTLS check of the session B ran (host, path, method, issued payment header, status, receipt) | The Router as the witness; with the relay (proxy) mode also the Router-to-provider network path |
| What the API answered | B, or A itself if the response is encrypted to A's key | The zkTLS proof binds the delivered ciphertext to the session |

- zkTLS private purchase in the Router: **[exists]**, verified on testnets in MPC and proxy modes, with
  limits (response body up to 704 bytes, TLS 1.2, third-party APIs GET only).
- A reading the result independently of B, and a portable receipt signed by the Router: **[planned]**.

## Limits stated up front

- The handed-over credential fixes recipient, amount and expiry. It does not fix the URL: B can use it at
  another resource of the same provider with the same price. zkTLS shows afterwards where it was used.
- The proof covers one request and its response. It says nothing about the quality of B's work or about
  other APIs B may have called.
- Everything runs on testnets.
