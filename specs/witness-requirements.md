# Witness (design c): requirements

Status: draft v1, 2026-12-04. Written from the design consultation of 2026-12-04 (design (c)). No code exists yet.
Companion documents: [`witness-design.md`](witness-design.md) (how) and [`witness-tasks.md`](witness-tasks.md) (order,
hours, lanes). Open owner decisions are marked **Owner decision pending** and are listed in section 9.

## 1. What changes, in one paragraph

Until now every verifiable call ran in a worker process on the Router's host, because the zkTLS Verifier listens on
loopback. Design (c) makes that constraint the product: **SubEtha operates one host that runs a Router, a TLS
executor and the loopback Verifier, as an explicitly trusted witness.** A requester anywhere pays that Router with its
own key, under its own mandate, and keeps its own record. A worker anywhere (a local subagent, or an outside agent
service found by its ENS name) only chooses which permitted calls to make; the requester has every call executed by
SubEtha's executor and returns the verified response to the worker. The submission becomes the **requester toolkit**
(a package with an MCP server) plus a **walletless live page** (`/hire`).

Product sentence (used on the page, in the README and in the video):

> Your agent hires a named worker, approves each paid API call under your budget, and keeps its own record of what
> SubEtha witnessed and which quoted values match the returned responses.

## 2. Roles

| Id | Role | Holds | Sees |
|---|---|---|---|
| R | Requester (the toolkit on the user's machine, or the sponsored requester behind `/hire`) | Funding key; per-order delivery-decryption secret; Router access credentials and each purchase's `ownerKey`; mandate and ledger; hire records | Task, approved request, decrypted response, worker answer |
| S-Router | SubEtha's Router on the witness host | Router outbound payment key and balance; purchase state; Verifier records | Quote and payment metadata; the fields the TLS session discloses |
| S-Executor | SubEtha's TLS executor on the witness host | The released upstream payment credential (for one call); TLS client state; proof witness; temporary delivery-encryption material | **The full plaintext request and response** |
| S-Verifier | The Router's Verifier, loopback only | Its session view | The full GET request including its payment header; status line and receipt header; **not** the undisclosed response body |
| W | Worker (local subagent or outside service) | Its identity key (outside service); a per-task capability; a model credential if it uses a model | The task, the permitted API descriptions, the response data R chooses to return |
| P | Provider | Its TLS server keys | Request, upstream payment credential, response |

"Neutral" means organizationally separate from requester and worker. It does not mean cryptographically independent.
Where SubEtha also hosts the demonstration worker or the sponsored requester, that common operator is disclosed.

## 3. Requirements

Each requirement has an id, used by the design, the tasks and the tests. "Must" items are required for the
submission; items marked *(cut-able)* follow the cut order in section 8.

### 3.1 Trust and authority (G)

| Id | Requirement |
|---|---|
| G-1 | R's funding key, its delivery-decryption secrets, its Router credentials and its `ownerKey`s never leave R. W receives none of them, nor any payment credential, nor any Verifier address. S receives only what the existing private-purchase API already receives, plus the execution request of X-2. |
| G-2 | Every payment is signed by R's policy signer for one specific quote, after the unchanged mandate check (`checkQuote`) and after a durable ledger reservation. The human authorizes the mandate once; there is no bearer allowance and no delegated spending key on W. |
| G-3 | W can only name an API id from the task. It cannot supply amounts, URLs, paths, headers, shell arguments, Verifier addresses or deadlines. An id outside the task, or outside the mandate, is refused before any quote is signed. |
| G-4 | Worker attribution (ENS signature), call verification (witness + local decryption) and quote matching are three separate results. None changes the outcome of another. In particular a failed worker signature does not make a witnessed call "not verified", and a verified call does not make a worker "authenticated". |
| G-5 | R needs no inbound listener. Every exchange with S and with W is initiated by R. |

### 3.2 Execution gateway on the witness host (X)

| Id | Requirement |
|---|---|
| X-1 | S offers `POST /v1/executions` and `GET /v1/executions/{paymentId}`, and (cut-able, see design 4.3) `POST /v1/execution-slots`. Every existing Router route keeps its path and meaning. |
| X-2 | An execution is started only for a purchase that S's own purchase state shows as paid and awaiting its session, and only when all of these hold: the caller's Router principal is valid; the purchase's `ownerKey` is presented; a signature by the **inbound payer address recorded for that purchase** covers the payment id, order id, intent digest, final-order digest, idempotency key, witness origin and an expiry; the final order S will run is byte-identical to the one derived from S's own purchase state (or, if S cannot derive it, every field of the uploaded order equals S's state, see design 4.4). Possession of `ownerKey` alone never establishes that the holder is the payer. |
| X-3 | The Verifier address, the TLS mode, the target host, port, path and method, and the deadlines come from S's purchase state only. No request field selects a port, a host or a Verifier. |
| X-4 | **One execution per purchase.** A durable "execution started" latch is written before the TLS session starts. A repeated or concurrent `POST` for the same purchase returns the existing execution's state and never starts a second session. After a restart, an execution whose session may have started is never re-run against the provider. |
| X-5 | R can retrieve the execution state and, when ready, the bounded ciphertext bundle after a disconnect, a timeout or a restart of either side, with `GET /v1/executions/{paymentId}`. Bundles are kept for a stated retention period (design 4.7). W is not on this path and cannot withhold the bundle. |
| X-6 | Compute capacity is reserved before R buys a short-lived credential (slot, X-1). If slots are cut, the admission check runs at `POST /v1/executions` and the risk of paying for a call that cannot be executed in time is disclosed before signing. |
| X-7 | Bounded queues; at most one proof at a time on the witness host (initially); per-principal and per-IP limits; session deadlines; a global switch that stops new admissions while letting started executions finish. |
| X-8 | Plaintext handling on S: per-execution private temporary directories (bounded tmpfs where available), no request or response body in logs, core dumps disabled for the executor, temporary plaintext removed on success, failure and restart. Ciphertext bundles and audit metadata are retained; executor plaintext is not. This is an operational control, not a cryptographic or secure-erasure guarantee, and is described as such. |
| X-9 | GET only, and the existing response-size and TLS limits of the zkTLS purchase are kept. |

### 3.3 Requester (Q)

| Id | Requirement |
|---|---|
| Q-1 | The policy check, the task-bound order id, the ledger reservation before signing and the "no automatic repurchase" rule of `plan-call` are kept unchanged. |
| Q-2 | The local hand-off to a worker process is replaced by an **execution transport** interface with two implementations: the existing local hand-off (kept for tests and the local flow) and the witness transport (HTTP to S). `plan-call` and `verify` depend only on the interface. |
| Q-3 | R persists, per call, every step and identifier needed to resume: reservation, signature, purchase outcome, the execution request it sent, and the execution's last known state. A lost purchase response is recorded as `purchase_response_lost` (payment uncertain) and is never bought again automatically. A lost execution response is resolved by `GET /v1/executions/{paymentId}`, never by a new purchase. |
| Q-4 | R verifies before it decrypts. With the prebuilt binary (D2 branch A) R checks intent and release consistency, the expected target, and the proof, as today (`verifiedBundleBeforeDecrypt`). With Router-side proof verification (D2 branch B) R requires S-Router's attest result to name the **exact sha256 of the bundle R holds** before it decrypts, records the verdict mode `proofVerification: router`, and never sets `verifiedBundleBeforeDecrypt`. CBC padding success is never treated as authentication. |
| Q-5 | A modified bundle (any byte) is rejected: no decryption result, verdict `not verified`. |
| Q-6 | R returns to W only the decrypted response of a verified call (bounded, control characters removed, labelled as untrusted data), or a refusal or failure code. |
| Q-7 | The requester MCP tools are `list_providers`, `resolve_worker`, `create_mandate`, `hire_worker`, `task_status`, `get_result`, `audit_task`. `hire_worker` takes either a local worker kind (as today) or an ENS name. The existing ceilings (durable aggregate cap, one data-directory owner) are kept. |
| Q-8 | `list_providers` reads a public, versioned catalogue of the witness's **enabled zkTLS-compatible profiles** (not the Router's whole cross-rail catalogue), and applies local ceilings. |
| Q-9 | `audit_task` re-derives every verdict from saved evidence (ledger, call records, bundles, Router records, hire record, worker signatures) and exports the report. |

### 3.4 Worker protocol (K)

| Id | Requirement |
|---|---|
| K-1 | A hireable worker service offers MCP tools `accept_task`, `next_action`, `supply_result`, `get_result` over Streamable HTTP, all initiated by R. |
| K-2 | `accept_task` carries a fresh challenge (nonce) and returns an acceptance signed by the worker's identity key over: protocol version, ENS chain id, ENS name, resolution block, endpoint URL, requester id, nonce, task id, mandate digest, task digest and expiry (design 7.1). |
| K-3 | R verifies the acceptance signature against the address resolved from ENS **before any quote is requested or payment signed**. A wrong signer, a wrong field, an expired acceptance or a missing signature ends the hire with nothing paid. |
| K-4 | `next_action` returns at most one call request `{taskId, seq, apiId}`, a "waiting" state, or "done". Sequence numbers are strictly increasing; R records each seq durably before acting, and a repeated seq returns R's recorded outcome without a second payment. Requests per task are bounded (`maxCalls + 4`, as today); turns and wall time are bounded. |
| K-5 | A per-task secret chosen by R accompanies every call after `accept_task`; the worker service rejects calls without it. |
| K-6 | `get_result` returns the answer, the claims and a signature by the same identity key over the hire binding, the answer digest, the claims digest and the digest of the results R supplied (design 7.2). R recomputes every digest from its own records. |
| K-7 | The worker service holds no Router credential, no payment credential and no funding key. It needs only its identity key and, if it uses a model, a model credential with bounded tokens and tasks. |
| K-8 | A no-call test worker (answers from memory, never asks for a call) exists for the contrast, clearly labelled, with its own identity key *(cut-able as a separate ENS name; then it is a local worker kind)*. |

### 3.5 ENS (N)

| Id | Requirement |
|---|---|
| N-1 | The worker is discovered by an ENS name on **Sepolia** through ENSIP-26 records: `agent-endpoint[mcp]` (required, the hireable endpoint), `agent-context` (required), `agent-endpoint[web]` (optional). The address record is the worker's signing address. ENSIP-26 is a draft; the hiring protocol is this repository's and is documented separately. |
| N-2 | The resolver reads the address record and every text record **at one pinned block** and records the block number and hash. Offchain (CCIP-Read) resolution is not followed; such a name is refused with a fixed reason. |
| N-3 | A hire resolves afresh, records the snapshot in the hire record, and uses that snapshot for the whole hire. A later hire sees changed records. There is no fallback mapping from a name to a configured endpoint or key. |
| N-4 | Endpoint URLs are accepted only as `https` on port 443, without credentials, at most 300 characters. Server-side fetches (the sponsored requester) refuse private, loopback, link-local, CGNAT, unique-local and metadata addresses, follow no redirects, connect to the address that was checked (no DNS rebinding), and bound size and time. |
| N-5 | A name may resolve correctly and still be ineligible for sponsored execution on `/hire`. That is reported as sponsor policy (`not_sponsored`), never as an ENS failure. |
| N-6 | The ENS name is configuration, not code (**Owner decision pending: D3**). |

### 3.6 Walletless page and packaging (H, P)

| Id | Requirement |
|---|---|
| H-1 | `/hire` on the live site: "Sponsored requester; team test funds." The visitor enters or picks a worker ENS name, sees the resolved endpoint, address and block, picks up to two permitted APIs under a fixed small ceiling, hires, and watches: acceptance check, each policy approval, each fresh execution, the signed answer, the two payment legs, the quote matches, and spending from the requester's ledger. |
| H-2 | The page shows a labelled no-call worker result for contrast. |
| H-3 | The page says that on `/hire` the sponsored requester is also operated by SubEtha, and that the demonstration worker is operated by SubEtha too, if it is. |
| H-4 | The existing `/`, `/run`, `/mcp` and `/llms.txt` keep their meaning. `/mcp` stays "your agent is the worker, the service is the requester"; it is not the hireable worker service. |
| P-1 | One toolkit package with a `poc` executable: `poc setup` (prerequisite check, explicit Base Sepolia funding key, local data directory, the trusted witness identity and testnet asset shown, approved binary dependency installed if D2 branch A) and `poc mcp` (the requester MCP server over stdio). No key on the MCP command line. Distribution channel: **Owner decision pending: D4**. |
| P-2 | No Router source checkout is required. The Router client, signing helper and intent-envelope code needed by R are packaged (MIT, with attribution) or come from a published client dependency. |
| P-3 | Supported platforms are stated; unsupported platforms are named as unsupported, not attempted. |

### 3.7 Operations (O)

| Id | Requirement |
|---|---|
| O-1 | Reversible rollout: gateway deployed disabled; dedicated witness access and budget state; one shared execution scheduler with the existing live demo; enable one requester, then sponsored traffic; roll back by stopping admission and removing the route, draining started work and keeping journals and retrievable evidence. No old payment journal is restored on rollback. |
| O-2 | Witness placement: **Owner decision pending: D1**. |
| O-3 | Testnet only (Base Sepolia for payments, Sepolia for ENS). Mainnet is a separate owner decision and out of scope. |

## 4. Acceptance tests

Each test names the requirements it covers. "Real" means run against the deployed witness on testnet; "double" means
the flow test with test doubles for Router, lab and ENS. Every test below must exist as a double; the ones marked
real must also be run for real before the freeze.

| Id | Test | Covers | Kind |
|---|---|---|---|
| AT-1 | W requests an API outside the task or mandate: refused, nothing signed, ledger shows `call_refused`. | G-3, Q-1 | double + real |
| AT-2 | Duplicate call request (same seq) and duplicate execution request (same purchase, same and different idempotency key, concurrent): no second payment, no second session. | K-4, X-4 | double + real (execution) |
| AT-3 | Wrong payer signature, wrong `ownerKey`, another purchase's order digest, an uploaded final order that differs in one field, a caller-supplied Verifier port: each rejected with a fixed reason, no session. | X-2, X-3 | double + real (two cases) |
| AT-4 | Purchase response lost: recorded `purchase_response_lost`, no automatic repurchase; execution response lost: state recovered with `GET`, no second session. | Q-3, X-5 | double |
| AT-5 | Crash of R after signing and before the purchase answer; crash of S during the session; crash of S during proving: spending preserved; recovery deterministic (session-interrupted is final; proving restarts from saved session output or ends failed, per design 5.3); no plaintext left on S. | Q-3, X-4, X-8 | double (S restart also real once) |
| AT-6 | Modified bundle (one byte changed) and a bundle of another purchase: rejected before decryption, `not verified`. | Q-4, Q-5 | double |
| AT-7 | Wrong ENS signing key (acceptance signed by a key other than the resolved address): hire ends before any quote. | K-3 | double + real |
| AT-8 | Changing the ENS `agent-endpoint[mcp]` or the address record changes the next hire (another service is contacted, or the old key is refused); the running hire keeps its snapshot. | N-3 | double + real (one change) |
| AT-9 | W disappears after a paid call: the call, its payment legs, its bundle and its verdict remain in R's record; the hire ends `worker_gone`. | X-5, G-4 | double + real |
| AT-10 | Fresh install of the toolkit on each supported platform (D2 branch A: macOS arm64, Linux arm64; branch B: any platform with Node 22) and one paid verified call from it against the witness. | P-1..P-3 | real |
| AT-11 | ENS resolution: offchain name refused; address and texts read at one block; private-address endpoint refused server-side; redirect refused. | N-2, N-4 | double |
| AT-12 | `/hire` end to end without a wallet: a model worker found by name, one verified call, signed answer checked, and the labelled no-call contrast. | H-1..H-3 | real |

## 5. Claims

The record of a hire establishes, to a requester who trusts SubEtha's witness:

- **A verified call**: the API named in the mandate (host, path, method) was called with the upstream payment
  credential issued for this purchase, in a TLS session SubEtha's executor ran and SubEtha's Verifier witnessed; it
  answered 200; R decrypted the proven response with its own key. With D2 branch B, the proof was checked by SubEtha's
  Router, not by R, and the record says so (`proofVerification: router`).
- **A matched quote**: a quoted value is a whole value of the JSON response R decrypted for a verified call, and the
  claim's text contains it (unchanged rule).
- **The paid-call history**: every call paid under the mandate, from R's own ledger, including calls paid and not
  verified and calls the worker leaves out.
- **Worker attribution**: *the key this name resolved to when hired accepted this task and signed this answer.*

## 6. Non-claims (stated plainly, on the page, in the README and in every result)

- **SubEtha's executor sees the request and the response in plaintext.** It runs the TLS client. R keeps its funding
  and delivery-decryption keys and decrypts its own copy, but that does not hide anything from SubEtha.
- **The Verifier sees the full GET request, including its payment header**, and the status line and receipt header.
  It does not see the undisclosed response body through the protocol.
- **Call verification trusts SubEtha** as the witness and, in proxy mode, SubEtha's provider-facing network path. The
  record is a statement to a requester who trusts SubEtha, not a portable or trustless proof.
- Encrypting the request to SubEtha would protect transit or storage only; the executor must decrypt it to send it.
- "Never logs plaintext" is an operational control, not a guarantee.
- **The ENS signature says only** that the key this name resolved to when hired accepted this task and signed this
  answer. It does not establish the signer's human or organizational identity, who owns the name, who ran the
  TLS session, or that the answer is correct. The saved resolution is the requester's record; proving historical
  attribution to a third party needs historical resolution.
- The answer's correctness is not checked; a sentence without a matched quote is not checked; a real value can be
  quoted inside a false sentence.
- The worker can request useless permitted calls and use up the authorized budget, fabricate prose, quote real values
  misleadingly, use other sources, or refuse to finish. It cannot raise the mandate, sign payments, alter R's ledger
  or suppress evidence S already returned to R.
- On `/hire`, the sponsored requester and the demonstration worker are operated by SubEtha; what the page shows is the
  protocol and the record, not independence of those parties.
- A local worker program still runs as the requester's OS user; its file access is not isolated (unchanged).
- Payments' chain finality is not checked (unchanged).

## 7. Out of scope

Exposing the Verifier off-host; POST bodies; a Router-signed portable receipt; paying the worker; worker fees and ENS
payment preferences; reputation; fleet enumeration and per-task names; mainnet; moving the prover onto the existing
small Router host without resizing (D1 branch B is the explicit alternative).

## 8. Cut order (if late)

Cut in this order: worker fleet (second named worker) → second worker machine → provider breadth (keep two APIs) →
public record index → physical migration onto the existing Router host → execution slots (X-6 falls back to admission
at execution plus disclosure). **Never cut**: order ownership and the payer binding of X-2, replay handling (X-4,
K-4), the plaintext disclosure (section 6), one external ENS worker, one fresh verified call, a refusal case,
requester-owned payment and ledger, a working walletless page, the video buffer.

## 9. Owner decisions pending

| Id | Decision | Branch A | Branch B | Recommendation (consultation) |
|---|---|---|---|---|
| D1 | Witness placement | Existing demo host, as `witness.subethalabs.com` (DNS) or as a `router.subethalabs.com/witness/v1/...` proxy path (Caddy) to the demo host; the witness Router is a separate instance with its own recipient, keys and journal, and is disclosed as such | Resize the hosted Router host (about 4 vCPU / 8 GiB, AWS cost) and run the lab binary, executor and gateway there; Linux/arm64 image with native libraries and SRS | A, with the proxy path if the Router hostname is required |
| D2 | Requester-side lab binary | Publish the unchanged prebuilt `delivery` binary for macOS arm64 and Linux arm64 as release assets with checksums, binary-use terms and third-party notices; R verifies the proof itself | Open TypeScript local crypto (keygen, finalize, decrypt) with Router-side proof verification; verdict mode `proofVerification: router`; no binary on R | A if publication is approved now; otherwise B (not hosted key custody) |
| D3 | ENS name | A dedicated Sepolia name for the worker (and optionally a second for the no-call worker) | — | One real Sepolia name first; record-setting needs the owner's wallet authorization (test funds) |
| D4 | npm publication | Publish `@subetha/proof-of-call` (versioned) → `npx @subetha/proof-of-call@<release> setup` | No publication; install from a git tag of this public repository (`npx github:subetha-labs/subetha-proof-of-call#<tag> setup`) or clone and `npm ci` | A, conditional on publication permission |

Every decision above changes configuration, packaging or deployment only; the protocol, the formats and the code
paths of sections 3–6 are the same on both branches, except Q-4 (verdict mode) for D2.
