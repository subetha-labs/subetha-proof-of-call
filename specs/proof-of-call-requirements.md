# Hiring an agent with a specified API and zkTLS after-the-fact verification (Proof of Call) — requirements v1.1 (English)

This is a faithful, condensed English version of `proof-of-call-requirements.ja.md` (the original the AI tools worked from). Where the two differ, the Japanese original is the source. Markers: **[fact]** verified in code or docs of the pre-existing repositories; **[default]** a default decision the owner can overturn; **[proposal]** this document's proposal; **[unverified]** not checked.

The independent review (Codex CLI, `gpt-6-astra`, `reviews/ad-req-review1.md`) returned REVISE with 4 must-fix and 3 should-fix findings; v1.1 applies all of them. No second review was run.

## 0. Purpose and scope

A requester agent **A** asks a worker agent **B** to do a task *using a specific paid API*. Afterwards A can check, **without relying on B's word**, that B really called that API. The API fee is paid from A's funds only within what A allowed. A's keys are never given to B. Testnet only.

| In the hackathon slice | Out |
|---|---|
| A fixes the API (host, path, method) and caps, and signs each Router payment itself | B on another machine (needs the Verifier exposed) |
| B runs the TLS session together with the Router's Verifier and produces the proof bundle | Private-body POST |
| A reads the verification result from the Router directly and decrypts the proven response with its own key | Router-signed portable receipts; A running its own Verifier |
| Public GET APIs with a response body ≤ 704 bytes, `Content-Length` framing, TLS 1.2, upstream paid over x402 (EVM, Base Sepolia USDC) | Paying B a reward; a Router-side total budget; hosted private purchases |
| A, B and the Router on the same host as separate processes | Combining the new "credential handover" Router entry with zkTLS |

## 1. Relation to earlier decisions

- The Router's zkTLS "private purchase" already works as: the Router does not call the upstream; it issues one upstream payment credential and the buyer side runs the request under a Verifier. **[fact]** This slice splits the roles of that existing path between A and B.
- The new credential-handover Router entry does not verify that the credential was used. **[fact]** Proving "the API was called" needs the private purchase's Verifier and attest. This slice therefore does not depend on the handover entry.

## 2. Facts this builds on (pre-existing work)

- Private purchase flow: intent → quote → inbound payment → Router issues one outbound credential and starts a Verifier → executor runs the TLS session → bundle → attest → `delivered_private` → record → decrypt.
- TLS modes: proxy (default; the executor connects only to the Verifier, which connects to the Provider and relays ciphertext) and MPC (per-profile; the executor connects to the Provider directly and runs a two-party computation with the Verifier). Proxy mode additionally assumes the Router↔Provider network path is trusted.
- The executor does not need the decryption key: only `payer-keygen` creates the Grumpkin secret; `executor-prove` encrypts the response to the order's `payer_pk`; only `payer-decrypt` uses the secret, after verifying the bundle. The executor **does** see the plaintext response and carries the payment header (a bearer).
- A GET has no private input.
- The Verifier is loopback-only, both in the Router configuration and in the lab binary.
- The lab does not claim "offline delegated execution"; it calls the executor "Payer-owned".
- Private purchases are not enabled on the hosted Router.
- Third-party Providers: public GET only; the paid response must be `HTTP/1.1 200 OK`, one `Content-Length`, body 1..=704 bytes, one of two TLS 1.2 suites, and a receipt header whose payer is the Router's outbound key. The response size is unknown until paid.
- Evidence is unsigned and readable only by the owner (principal + `ownerKey`). There is no third-party view.
- The intent carries host, port 443, path, method, `payer_pk`, `order_id` and the amount limits; the Router checks them against the upstream terms at quote time; the inbound offer's `routeBinding` contains `intentSha256`; the inbound signature's nonce is bound to the quote.
- One issuance per intent and per inbound payment; after issuance a failure is a durable `unknown`; no refund, no re-signing.
- There is no per-payer allowlist or budget in the Router, and no unattended-approval mechanism in the published payer.

## 3. Roles and flow

### 3.1 Roles and keys [default]

| Party | Holds | Does |
|---|---|---|
| **A** (requester) | funding wallet key; Grumpkin key; `ownerKey`; the mandate and the task ledger | builds the intent; quotes; checks the mandate; signs the inbound payment; purchases; builds the final order; hands the work to B; attests; reads status and record from the Router; decrypts |
| **B** (worker) | none of A's keys. Receives the final order (which contains the payment header) and the Verifier address | `executor-session` → `executor-prove` → returns the bundle and its deliverable |
| **Router** | inbound recipient; outbound key; Verifier | unchanged private purchase |
| **Provider** | — | unchanged |

Only A calls the Router API. B has neither the principal token nor the `ownerKey`; it touches only the Verifier's loopback address. B reads the full request (including the payment header) and the plaintext response (unavoidable for the executor); the Router's Verifier sees the request (including the payment header) and the TLS metadata but not the response body. A reads the response by decrypting the bundle with its own key.

### 3.2 One API call

1. A: `payer-keygen` (GET, `order_id` derived from the task) → intent.
2. A: private quote. The Router reads the upstream price without paying.
3. A: mandate check (host, path, method, amounts, expiry, counts) → sign the inbound payment.
4. A: private purchase. The Router settles the inbound payment, issues one credential, starts the Verifier and returns its address, the payment header, the release document and deadlines.
5. A: `payer-finalize-order` → work order for B (final order, Verifier address, deadlines).
6. B: `executor-session` (proxy mode: only to the Verifier; MPC mode: directly to the Provider).
7. B: `executor-prove` → bundle. B returns the bundle and its deliverable.
8. A: attest (bundle) → `delivered_private` or `unknown`.
9. A: reads status and record from the Router with its own `ownerKey`.
10. A: `payer-decrypt` with its own key → the proven response; compares with the deliverable.

## 4. Default decisions and requirements

### 4.1 Defaults (the owner can overturn any of them)

- **D-d1** A trusts the SubEtha-operated Router as the witness and reads the verdict from the Router directly. A trusts: the Router (Verifier run and journal), public PKI, the lab circuits and binary, and in proxy mode the Router↔Provider path. **A does not trust B.**
- **D-d2** A holds the Grumpkin key, so A also receives the proven response.
- **D-d3** Bounded spending authority is "conditional automatic signing on A's side": A's process holds a mandate (allowed host/path/method, per-call cap, total cap, call count, expiry, task id) and signs the inbound payment only for quotes that fit. No allowance, key or session key is given to B; no mandate is stored in the Router. *Stopped before spending:* a host/path/method outside the mandate (A builds the intent, so B cannot choose), the per-call cap, the total cap, count and expiry (A's ledger). *Known only afterwards:* whether the API was really called (attest); whether B used the payment header outside the verified session (the Router does not claim this; the loss is bounded to one call).
- **D-d4** The demo runs A, B and the Router on one host as separate processes.
- **D-d5** B's reward is out of scope; the three amounts are recorded separately.
- **D-d6** The hired call's purchase uses the existing zkTLS-verified private purchase, not the handover entry.
- **D-d7** TLS mode is proxy (the Router default). Since B is the prover, the proxy assumption means "B does not collude with an attacker on the Router's path".

### 4.2 Functional requirements [proposal]

- **FR-D1 Task ledger.** A keeps, per task, a durable ledger: task id, B's identity, the mandate, and for each call `order_id`, `intentSha256`, `quoteId`, `paymentId`, state and the three amounts.
- **FR-D2 `order_id` derivation.** The lab reads `order_id` as a canonical field element and rejects out-of-range integers. Therefore `order_id = 32 hex zeros ‖ first 16 bytes (32 hex) of sha256("subetha-proof-of-call-v1" ‖ task id ‖ call number ‖ A's random)`, lowercase hex, 64 characters, inputs length-prefixed. It is always in range and unique per task and call (128 bits). Only A has the preimage. `order_id` is in the intent, so it is bound into `intentSha256`.
- **FR-D3 Mandate check before signing.** A compares the quote's approval subject (both legs' amounts, assets and recipients; host, path, method; `payer_pk`; `intentSha256`; deadlines; disclosures) with its own intent and mandate and does not sign if anything differs. The total cap is consumed at signing time and is not returned even when the outcome is `unknown`.
- **FR-D4 Work order.** A builds the final order itself from the purchase response (`payer-finalize-order`). A gives B: the task, the final order (with the payment header), the Verifier address, the target host/443/path, the TLS mode and trust, and three deadlines (payment-header expiry, `sessionBy`, the time by which the bundle must be back). **A's funding key, `ownerKey`, Router principal token and Grumpkin secret are not given.** B must send the paid request before the header expires, **complete** the session by `sessionBy`, and return the bundle early enough for A to attest before `attestBy`. The payment header is a bearer: B does not log it and deletes it after the session.
- **FR-D5 B's execution.** B runs `executor-session` and `executor-prove` in its own executor directory and returns the bundle (no plaintext) and the deliverable. B does not call the Router API. "B holds no keys" means *none of A's keys*; B creates and holds its own session secrets.
- **FR-D6 A's verdict** (never B's "it worked"). A calls attest itself and marks a call *verified* only if **all** of the following hold. (a) Router response and status: state `delivered_private`; `private.intentSha256` equals the sha256 of A's intent bytes; `private.verifier.target` host/443/path equal A's intent; `private.verifier.requestLine` is `GET <path> HTTP/1.1`; status 200 and a receipt header; `proof.delivery`; the TLS mode (proxy has `private.tls.mode = "proxy"`; MPC has no `private.tls` field). `payer_pk` is not in the status, so it is not checked here. (b) Locally: `payer-decrypt` over the record fetched from the Router and the bundle from B, with A's key directory, A's final order and the expected host/443/path, **always with `--intent` and `--release`**. Success shows the bundle is bound to A's `payer_pk` and order, and yields the response.
- **FR-D7 Matching the deliverable.** A records the decrypted response and its sha256 and can check that B's deliverable refers to it (at least: the response sha256 attached to the deliverable matches). A match shows only that the deliverable *points at* that response.
- **FR-D8 Tools.** Two role tools (requester, worker) split from the steps of the Router's `tools/private-payer.ts`. The existing tool, the Router core, HTTP and MCP are unchanged. A's funding key is read from the environment only and never written to evidence. The Grumpkin secret is written by the lab's `payer-keygen` into A's key directory (`secret.json`, 0600).
- **FR-D9 Disclosures.** Before signing, A's tool prints: no refund; `unknown` is possible; the proxy-mode assumption; B reads the plaintext; B holds the payment header (it could be used outside the verified session).

### 4.3 Safety requirements [proposal]

- **SR-D1** No existing Router binding is changed; the Router code is not modified.
- **SR-D2** A's funding key and Grumpkin secret do not leave A's process, the child processes A starts, and A's private storage (a 0700 directory). The only secret A gives B is one payment header. **Same-host limit:** in the demo A and B run as the same OS user, so the OS does not stop a malicious B from reading A's files. The slice guarantees that *A does not hand them over*; it does **not** guarantee isolation from a malicious process of the same user on the same host.
- **SR-D3** A trusts the Router's responses and treats everything from B (bundle, deliverable) as untrusted data.

## 5. Binding the task to the evidence

| Link | Mechanism | Pre-existing? |
|---|---|---|
| task → order | `order_id` derived from the task (FR-D2); A's ledger | new (A side) |
| order → API request | intent host/path/method and `order_id` → `intentSha256` | pre-existing |
| order → A's payment | `routeBinding` contains `intentSha256`; the signature nonce is bound to the quote | pre-existing |
| payment → outbound credential | one issuance per intent and per inbound payment; the release holds `intent_sha256`, the header sha256 and the inbound tx | pre-existing |
| credential → TLS session | the Verifier record's `intent_binding` and the public prefix (with the payment header line) | pre-existing |
| session → response | delivery proof (commitment to the response body) and the ciphertext to `payer_pk`; A's `payer-decrypt` | pre-existing |
| response → deliverable | sha256 of A's decrypted response vs. the deliverable (FR-D7) | new (A side) |

Reuse is prevented by (a) the Router's uniqueness and (b) A's ledger: an `order_id` belongs to one call of one task and can become *verified* once. (b) is A's responsibility.

## 6. Failures, retries and the budget

Three amounts are recorded separately: the **upstream API price**, the **Router fee** (what A pays the Router above the upstream price) and **B's reward** (0 in this slice).

| What happened | Router state | A's total cap | Retry |
|---|---|---|---|
| Quote does not fit / A does not sign | nothing moves | not consumed | a new quote is fine |
| After A signed, the Router stopped before inbound verify/settle | `awaiting_payment` / `rejected` | **consumed** (the signature stays valid until it expires) | not for this call; a new call = new `order_id`, new signature |
| Inbound settled, stopped **before** the issuance reservation | `paid_undelivered` (not issued) | consumed (no refund) | same |
| Stopped **after** the issuance reservation, before handover | `unknown` | consumed | same |
| After handover the session did not complete by `sessionBy` | `unknown` (`private_session_timeout`) | consumed | same. **The cause is not necessarily B**; A records "unverified" without blaming B |
| Record exists but A missed `attestBy` | `unknown` (`private_attest_timeout`) | consumed | same |
| Router restarted after handover | `unknown` (`interrupted_after_release`) | consumed | same |
| Attest fails / foreign bundle | `unknown` (`private_attest_invalid`) or an unchanged refusal | consumed | same |
| Response over 704 bytes or chunked | `unknown` (both legs may have settled) | consumed | drop that API |
| `delivered_private` but A's decryption fails | `delivered_private` | consumed | record "unverified" |

Concurrency: the total cap and count are **reserved in the ledger before signing** (reserve → sign; a reservation is never returned). Expiry: A signs nothing new after the mandate expires. Cancellation: a signed call cannot be cancelled. **No automatic retries.**

## 7. Non-claims

- The quality or correctness of B's deliverable, or of the API's response.
- That B used **no other** API.
- **Who** ran the executor.
- That the deliverable's text was derived from the proven response.
- That B does not collude with an attacker on the Router↔Provider path (proxy mode).
- Isolation of A's keys from a malicious process of the same user on the same host.
- That the upstream executed exactly once (B can use the payment header outside the verified session).
- That B showed the response to no one.
- Chain finality.
- Proof to a third party who does not trust the Router.

## 8. Acceptance conditions and the minimal demo

- **AC-D1** (local, synthetic) With the real lab binary, fixture CA, synthetic facilitator and a Provider fixture, A and B run as separate processes through steps 1–10. Nothing A hands to B contains A's funding key, `ownerKey`, principal token or Grumpkin secret (canary).
- **AC-D2** A call outside the mandate (other host, other path, over the cap, expired, over the count, over the total) is not signed, and the Router sees zero inbound verify/settle.
- **AC-D3** B returns no bundle, another call's bundle or a tampered bundle → A's verdict is "unverified". The same if B returns only a deliverable.
- **AC-D4** The same evidence cannot serve two tasks or two calls.
- **AC-D5** A's verdict is decided by both the Router's verification (FR-D6 a) **and** A's local `payer-decrypt` (FR-D6 b); it takes no statement from B as input.
- **AC-D6** Budget: each row of the failure table consumes the total cap and is recorded as the table says; the three amounts are separate.
- **AC-D7** The Router's existing tests and goldens pass unchanged (its code is not modified).
- **AC-D8** (testnet) Real Router composition × the proxy-capable lab binary × real PKI: at least one `delivered_private` with A's decryption succeeding. Inbound settlement, outbound settlement, private delivery, A's receipt and finality are recorded as separate gates.

Minimal demo [proposal]: "Get the ETH reference price from the specified API and report it in one line." A sets the API and caps. Shown: (1) B executes correctly → A reads `delivered_private` and the decrypted response matches the report; (2) B returns only a report without calling the API → A does not accept it; (3) a call to another API is refused by the mandate before any payment.

## 9. Open and unverified

- **[unverified]** The current response size and framing of SubEtha's own Provider A, and whether it works in proxy mode (past success was MPC).
- **[unverified]** Whether the proxy-capable lab binary and SRS are still usable locally.
- **[unverified]** Which facilitator and balances the private inbound leg uses today.
- **[unverified]** Whether the lab owner accepts a claim that a hired agent ran the executor. This slice changes no lab binary; the claim is on the Router side only.
- Next increments: remote B, Router-signed receipts, combining with handover, POST, B's reward, hosted enablement.
