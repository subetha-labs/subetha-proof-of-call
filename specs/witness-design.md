# Witness (design c): design

Status: draft v1, 2026-12-04. Implements [`witness-requirements.md`](witness-requirements.md) (ids in brackets refer to
it). Tasks and lanes: [`witness-tasks.md`](witness-tasks.md). Nothing here is built yet. Points that must be confirmed
against the Router or the lab before the interfaces freeze are collected in section 14 and are task T1.

## 1. Components

```
 machine R (anywhere)                 witness host S (SubEtha)                        machine W (anywhere)
 ┌──────────────────────────┐         ┌─────────────────────────────────────────┐     ┌──────────────────────┐
 │ requester toolkit        │  HTTPS  │ witness gateway  (new, this repo)        │     │ worker service (new) │
 │  MCP server (stdio)      │────────▶│   /v1/execution-slots, /v1/executions    │     │  MCP: accept_task,   │
 │  plan-call, policy,      │         │   execution store, scheduler, executor   │     │  next_action,        │
 │  ledger, verify,         │         │        │ loopback HTTP     │ spawns lab  │     │  supply_result,      │
 │  task-verdict (kept)     │  HTTPS  │        ▼                   ▼             │     │  get_result          │
 │  witness transport (new) │────────▶│ SubEtha Router (pre-existing, MIT)       │     │ identity key         │
 │  hire orchestrator (new) │         │   /v1/private/quotes, /purchases,        │     │ model loop (reused)  │
 │  ENS resolver (new)      │         │   /attest, /record, /v1/purchases/{id}   │     └──────────▲───────────┘
 │  funding key, ledger     │         │   Verifier on 127.0.0.1 ◀── executor     │                │
 └──────────┬───────────────┘         └─────────────────────────────────────────┘                │
            │ Sepolia RPC (ENS, pinned block)                                                     │
            └──────────────────────────────── HTTPS (MCP, R-initiated) ───────────────────────────┘
```

| Component | Where | New / reused | Notes |
|---|---|---|---|
| Witness gateway | S | New, `witness/src/` | Execution admission, payer binding, durable execution store, executor runner, bundle retrieval |
| Router + Verifier | S | Pre-existing, unchanged unless T1 finds a missing read (section 14) | Same private-purchase API R uses today |
| Executor runner | S | New wrapper around the lab binary's `executor-session` / `executor-prove`, mechanics taken from `agents/worker/src/work.ts` (which stays unchanged for the local flow) | |
| Requester core | R | Reused: `plan-call`, `policy`, `ledger`, `verify`, `verdict`, `task-verdict` | `plan-call` step 8 and `verify`'s bundle source go through the transport (section 6) |
| Witness transport | R | New | HTTP client of the gateway |
| Hire orchestrator | R | New | Drives a remote worker over MCP; replaces the file-based `serve-task` loop for remote workers |
| ENS resolver + signing | R (and the sponsored R on S) | Ported selectively from `origin/ens-identity` `packages/identity` | Pinned block, MCP endpoint required, acceptance and answer signatures |
| Worker service | W (initially a separate low-privilege process on the demo host) | New, reuses `agents/worker/src/{agent,brains}.ts` | `callApi` becomes "ask R" |
| `/hire` page | S (live service) | New | The sponsored requester is an R using the same toolkit code against the witness |

## 2. Sequence of one hire

```
R                                       S (gateway / Router / executor / Verifier)       W
|-- resolve name at block B (ENS) ---------------------------------------------------->  (Sepolia)
|-- accept_task(nonce, task, mandateSha256, secret) ------------------------------------------>|
|<------------------------------------------------- acceptance + sig(identity key) ------------|
| [verify sig == resolved address; persist hire record]                                        |
|-- next_action ------------------------------------------------------------------------------>|
|<---------------------------------------------------------------- {seq, apiId} ---------------|
| [persist seq; precheck: apiId in task and mandate]                                           |
|-- POST /v1/execution-slots -->|  slot (ttl)                                                  |
|-- POST /v1/private/quotes --->|  quote + ownerKey                                            |
| [checkQuote; reserve in ledger; sign EIP-3009 with funding key]                              |
|-- POST /v1/private/purchases ->| release + upstream credential (S's outbound key)            |
| [finalize order locally (D2-A) or compute digest only (D2-B)]                                |
|-- POST /v1/executions ------->|  latch; executor ↔ loopback Verifier ↔ provider; prove       |
|-- GET /v1/executions/{pid} -->|  ... bundle_ready + bundle                                   |
|-- POST .../attest ----------->|  Router verifies bundle                                      |
|-- GET /v1/purchases/{pid}, .../record                                                        |
| [verify; decrypt locally; verdict; ledger]                                                   |
|-- supply_result(seq, response | refusal) -------------------------------------------------->|
|   ... repeat next_action until "done" ...                                                    |
|-- get_result -------------------------------------------------------------------------------->|
|<---------------------------------------------- answer, claims, sig(identity key) ------------|
| [recompute digests; check sig; quote matching; task verdict; report]                         |
```

Who signs what:

| Signature | Key | Over | Meaning |
|---|---|---|---|
| Acceptance | W identity key (ENS address record) | Section 7.1 text | The resolved key accepted this task under this mandate digest; no payment, no TLS claim |
| Inbound payment | R funding key | EIP-3009 authorization of the quote (unchanged) | R pays S-Router for this quote |
| Upstream credential | S-Router outbound key | EIP-3009 authorization to the provider (unchanged) | S pays the provider; second, independent leg |
| Execution request | R funding key (the purchase's inbound payer) | Section 7.3 text (EIP-191) | The payer asks S to run its purchase's session |
| Final answer | W identity key | Section 7.2 text | The resolved key signed this answer for this hire and these supplied results |

## 3. Shared formats (`packages/protocol/src/witness.ts`)

Frozen in task T1; strict parsers (exact keys, bounded sizes, no control characters) as for every existing format.

```ts
// R -> S
interface ExecutionSlotRequest { version: "subetha-exec-slot-v1"; profileId: string; requestId: string }
interface ExecutionSlot        { slotId: string; expiresAtMs: number }

interface ExecutionRequest {
  version: "subetha-exec-request-v1";
  paymentId: string;
  orderId: string;                 // 64 hex, task-bound form
  intentSha256: string;            // of the intent bytes R sent with the quote
  finalOrderSha256: string;        // of the final order bytes (section 4.4)
  finalOrderB64?: string;          // only on the fallback path of 4.4
  idempotencyKey: string;          // 32 hex, chosen once per call by R and persisted before sending
  slotId?: string;
  expiresAtMs: number;             // of the payer signature, <= now + 5 min
  payerSignature: string;          // EIP-191 over section 7.3
}
// headers: x-router-principal, authorization: Bearer <token>, x-router-owner-key: <ownerKey>

// S -> R
type ExecutionState = "admitted" | "started" | "session_done" | "proving" | "bundle_ready" | "failed" | "expired";
interface ExecutionView {
  version: "subetha-exec-view-v1";
  paymentId: string;
  state: ExecutionState;
  idempotencyKey: string;
  finalOrderSha256: string;
  createdAtMs: number; startedAtMs?: number; endedAtMs?: number;
  failure?: { stage: "admission" | "session" | "prove" | "interrupted" | "deadline"; reason: string };
  bundle?: { sha256: string; bytes: number; b64: string };   // only when bundle_ready, <= 256 KiB
  witness: { origin: string; routerRecipient: string; executorVersion: string };
}

// R <-> W (MCP tool payloads)
interface AcceptTaskInput {
  protocol: "subetha-hire-v1";
  hire: HireBinding;                // section 7.1 fields
  instruction: string;              // <= 2000 chars
  apis: { id: string; description: string }[];   // no host, path or amount
  maxCalls: number;
  taskSecret: string;               // 32 random bytes hex, R-chosen
}
type AcceptTaskOutput = { accepted: true; signer: string; signature: string } | { accepted: false; reason: string };
type NextAction = { kind: "call"; seq: number; apiId: string } | { kind: "waiting"; retryAfterMs: number } | { kind: "done" };
interface SupplyResultInput {
  taskId: string; taskSecret: string; seq: number;
  outcome: "verified" | "not_verified" | "refused" | "failed";
  callNumber?: number; responseText?: string; responseSha256?: string; reason?: string;
}
interface WorkerResult { taskId: string; answer: string; claims: { text: string; callNumber: number; quote: string }[]; signer: string; signature: string }

// R's own records (private, R's data directory)
interface HireRecord {
  version: "subetha-hire-v1";
  taskId: string;
  worker: { kind: "ens"; ensName: string; chainId: 11155111; address: string; blockNumber: string; blockHash: string;
            agentContext: string; endpoints: { mcp: string; web?: string } } | { kind: "local"; workerKind: string };
  acceptance?: { text: string; signature: string; valid: boolean };
  supplied: { seq: number; apiId: string; outcome: string; callNumber?: number; responseSha256?: string }[];
  result?: { answerSha256: string; claimsSha256: string; signature: string; valid: boolean; reason?: string };
}
```

The task verdict (`subetha-task-verdict-v2`) gains two optional, separate sections — it is not re-versioned for
consumers that ignore them: `worker` (`{ ensName, address, block, acceptanceValid, answerSignatureValid, reason? }`)
and `verification` (`{ proofVerification: "requester" | "router", decryption: "requester" }`). Neither changes
`summary.quotes` nor any per-call verdict [G-4].

## 4. Execution gateway

### 4.1 Endpoints

| Method and path | Auth | Purpose |
|---|---|---|
| `POST /v1/execution-slots` | Router principal | Reserve executor capacity for one call before buying (TTL ≈ the quote's validity + session window). Returns `429` with `retryAfterMs` when full. *(cut-able)* |
| `POST /v1/executions` | Router principal + `ownerKey` + payer signature | Start (or return) the one execution of a purchase |
| `GET /v1/executions/{paymentId}` | Router principal + `ownerKey` | State and, when ready, the bundle. Read-only; no payer signature needed (the bundle is ciphertext addressed to R, and only the purchase's owner capability holder may read it) |
| `GET /v1/witness` | none | Public description: witness origin, Router recipient address, executor version, enabled profiles catalogue (versioned), limits, retention, the plaintext disclosure text [Q-8] |

All under the witness origin (D1). The Router's own routes are not touched. Bodies at most 512 KiB; JSON only;
`redirect` never issued.

### 4.2 Admission checks of `POST /v1/executions`, in this order

Each failure returns a fixed reason code and starts nothing. Steps 1–3 are cheap and run before any Router read.

1. Body parses strictly; `expiresAtMs` is in the future and at most 5 minutes ahead; principal header and token are
   present (`400` / `401`).
2. Rate limits: per principal and per IP (`429`).
3. Global admission switch on, queue not full, slot valid if given (`503` / `429`).
4. Read the purchase from the Router over loopback (`GET /v1/purchases/{paymentId}` with the caller's principal,
   token and `ownerKey`, i.e. the caller's own access; `PurchaseFacts` in 4.3). Not found or unauthorized →
   `404 purchase_not_found` (one code for both, so ownership is not probed).
5. If an execution record for `paymentId` exists → return it (`200`, section 5.2). Nothing else is checked again
   except that the caller passed step 4; a different `finalOrderSha256` is reported as `409 execution_exists`
   with the existing view.
6. Purchase state is `awaiting_session`, its `sessionBy` is at least `MIN_SESSION_MS` (30 s) away (`409
   purchase_not_executable` / `deadline_too_close`).
7. `orderId` and `intentSha256` equal the purchase's (`409 order_mismatch`).
8. Recover the EIP-191 signer of the section 7.3 text built **by the gateway** from the request fields and its own
   origin; it must equal the purchase's inbound payer address (`403 payer_mismatch`). The signature digest is
   stored; reuse of the same signature for another request is refused.
9. Final order (4.4): derived bytes' sha256 equals `finalOrderSha256`, or on the fallback path the uploaded order
   passes the field comparison (`409 final_order_mismatch`).
10. Durably create the execution record in state `admitted` (fsync file + directory), then queue it.

The Verifier address, TLS mode, target and deadlines used by the executor are taken from `PurchaseFacts`, never from
the request [X-3]. The principal is admission and rate-limit only: the public judge principal is shared, so the
binding to a paying requester is steps 4 (owner capability) **and** 8 (payer signature) together [X-2].

### 4.3 Router adapter (`witness/src/router-facts.ts`)

```ts
interface PurchaseFacts {
  paymentId: string; status: string;            // "awaiting_session", "attesting", ...
  orderId: string; intentSha256: string;
  intentB64?: string;                            // to derive the final order (4.4)
  target: { host: string; port: 443; path: string; method: "GET" };
  tlsMode: "proxy" | "mpc";
  verifierAddress: string;                       // loopback address served for this purchase
  payer: string;                                 // inbound EIP-3009 `from`
  issuedHeaderSha256?: string;                   // digest of the released payment header
  deadlines: { credentialExpiresAt: number; sessionBy: number };
}
interface RouterFactsPort { purchase(paymentId: string, access: Access): Promise<PurchaseFacts | undefined> }
```

The Router records `verifierAddress` at hand-over and the attested `bundleSha256` (seen in the Router's
`src/core/private.ts`). Whether the projection of `GET /v1/purchases/{id}` exposes `payer`, `verifierAddress`,
`intentB64` and the header digest is **not yet confirmed** (T1). If any is missing, the minimal fix is a
**loopback-only read** added to the witness Router instance (`GET /internal/v1/private/purchases/{id}/facts`, bound
to 127.0.0.1, operator principal), built in the Router repository on its own branch with its own review — the
public Router API does not change. Budgeted in T3b.

### 4.4 The final order

Today R runs `payer-finalize-order --intent --payment-header-file` and hands the result to the worker; the worker
checks target, method, order-id form and header presence (`finalOrderMismatch`).

- **Primary path**: the gateway runs the same `payer-finalize-order` on S from the purchase's intent bytes and the
  header the Router released for this purchase, and compares sha256 with R's `finalOrderSha256`. R computes its digest
  from its own finalized order (D2-A) or from its TS finalize (D2-B). Requires: the derivation is deterministic
  (byte-identical), and the gateway can read the released header from S's state. Both checked in T1.
- **Fallback path** (if not deterministic or the header is not readable): R uploads `finalOrderB64`; the gateway
  checks every field against `PurchaseFacts` (order id, target host/port/path, method, header name, sha256 of the
  header value equal to `issuedHeaderSha256`) and that there are no extra fields, then runs exactly those bytes.
  Without `issuedHeaderSha256` the header value cannot be checked; a wrong header then fails at the Verifier (the
  call is unverified, nothing extra is paid), and this weaker check is recorded in the design notes.

### 4.5 Scheduler

One proof at a time on the host initially, shared with the live demo's existing queue [X-7]:

- D1-A (demo host): the gateway is mounted in the live service process (a second listener, its own Host allowlist)
  and enqueues executions as a new job kind in `LiveService`'s single queue, so pacing, stop and the demo's limits
  apply to both. Queue bound 4 executions; per principal 1 running + 1 queued.
- D1-B (resized Router host): the gateway runs standalone with the same `Scheduler` interface implemented by a
  small FIFO in `witness/src/scheduler.ts`.

```ts
interface Scheduler { enqueue(id: string, job: () => Promise<void>): "queued" | "full"; stopAdmission(): void; drain(): Promise<void> }
```

### 4.6 Executor runner (`witness/src/executor.ts`)

Mechanics of `workOnCall` (session then prove), without the worker's reporting: private per-execution directory
under a bounded tmpfs if configured (`WITNESS_TMP_DIR`), executor process started without a shell, core dumps off
(`ulimit -c 0` equivalent via spawn options / systemd `LimitCORE=0`), lab logs written without bodies, session
timeout from `sessionBy`. After `executor-prove`, the bundle is copied into the execution store and the per-execution
directory (including `private/secret.json`, which holds `payload_hex`) is removed on every path [X-8].

### 4.7 Execution store and retention

`<data>/executions/<sha256(paymentId)>/execution.json` (state, written temp + fsync + rename + fsync dir),
`bundle.json` (ciphertext). Retained 7 days or 500 MB, whichever first, oldest first; retention is stated in
`GET /v1/witness`. No plaintext in the store.

## 5. Execution state machine

### 5.1 States

```
            admission ok (durable)
  (none) ─────────────────────────▶ admitted ──(deadline passed while queued)──▶ expired
                                       │
                         latch: write "started" (fsync) BEFORE spawning executor-session
                                       ▼
                                    started ──(session exit ≠ 0 / timeout)──▶ failed{session}
                                       │ session exit 0, output saved
                                       ▼
                                 session_done ──▶ proving ──(prove fails)──▶ failed{prove}
                                                    │ bundle saved (fsync)
                                                    ▼
                                              bundle_ready   (terminal; retrievable until retention)
```

### 5.2 Idempotency

- Key: `paymentId`. At most one record per purchase. `POST` on an existing record returns it whatever its state
  (`200` if `idempotencyKey` and `finalOrderSha256` match, `409 execution_exists` with the view otherwise).
- Concurrent `POST`s for one purchase: the record is created with exclusive file creation; the loser reads and returns
  the winner's record.
- R persists `idempotencyKey` before sending, and on any ambiguous outcome only `GET`s.

### 5.3 Restart recovery (deterministic)

On start, before admitting anything, the gateway scans the store:

| Found state | Action |
|---|---|
| `admitted` | Re-queue if `sessionBy` is still ≥ `MIN_SESSION_MS` away, else `expired` |
| `started` | `failed{interrupted}` — the session may have used the credential; never re-run against the provider [X-4] |
| `session_done` / `proving` | If the saved session output is complete, re-run `executor-prove` only (no network); else `failed{interrupted}` |
| `bundle_ready`, `failed`, `expired` | Keep |

Then every per-execution temporary directory not belonging to a re-queued or re-proving record is removed.

## 6. Requester changes

### 6.1 Execution transport (replaces the local hand-off)

```ts
interface ExecutionTransport {
  /** Before the quote. Local transport: always ok. */
  reserve(input: { profileId: string; requestId: string }): Promise<{ ok: true; slotId?: string } | { ok: false; reason: string; retryAfterMs?: number }>;
  /** After finalize. Starts (or re-finds) the one execution of this purchase. Never throws on ambiguity: returns "unknown". */
  start(call: CallRecord, ctx: { ownerKey: string; finalOrder: Buffer; idempotencyKey: string; slotId?: string }):
    Promise<{ outcome: "started" | "exists" | "unknown" } | { outcome: "refused"; reason: string }>;
  /** Waits (bounded by returnBundleBy) and returns the bundle bytes or why there are none. */
  collect(call: CallRecord, ctx: { ownerKey: string }): Promise<{ bundle: Buffer } | { earlyReason: "no_bundle" | "execution_failed" | "execution_unreachable"; detail?: string }>;
}
```

- `LocalHandoffTransport`: today's behaviour — `start` writes the hand-off package (`plan-call` step 8 moved here
  verbatim); `collect` is `readWorkerOutput`. All existing tests keep passing through it.
- `WitnessTransport`: HTTP client of section 4. `start` signs section 7.3 with the funding key via the same signer
  module as `signInbound` (key read at signing time only). `collect` polls `GET` with backoff until `bundle_ready`,
  `failed`, `expired` or `returnBundleBy`.
- `plan-call`: steps 1–7 unchanged. Before step 3 it calls `transport.reserve`; step 8 becomes
  `transport.start`. New ledger event `call_execution { callNumber, outcome, idempotencyKey }` written **before** the
  request is sent (`requested`) and after (`started` / `exists` / `unknown` / `refused`).
- `verify`: `readWorkerOutput` is replaced by `transport.collect`; the rest (attest, status, record, decrypt,
  `decideVerdict`) is unchanged, plus 6.3 for D2-B. In the witness flow there is no worker `result.json`; the
  verdict's per-call "work result" input is absent and `decideVerdict` must accept that (T1 checks the current rule;
  if it requires a work result, the witness flow passes a synthetic `{ bundleFile }` marker only — never text).
- `Expectation`, ledger and `CallRecord` are unchanged; `CallRecord` gains `execution?: { transport: "local" |
  "witness"; idempotencyKey: string; witnessOrigin?: string }`.

### 6.2 Hire orchestrator (`agents/requester/src/hire.ts`)

For an ENS worker it replaces `serve-task`'s file loop; local workers keep `serve-task`.

1. Resolve (section 8), build `HireBinding`, generate nonce and `taskSecret`, write the hire record.
2. `accept_task`; verify the acceptance (section 7.1). Invalid → end `worker_not_authenticated`, nothing paid [K-3].
3. Loop until done, mandate expiry, request limit (`maxCalls + 4`), idle timeout or a transport failure of W:
   `next_action` → on `call`: append `{seq, apiId}` to the hire record (fsync) → if seq already recorded, re-supply the
   recorded outcome → map `apiId` to the mandate's `AllowedApi` (unknown → `refused: api_not_allowed`) →
   `planCall(target)` with the witness transport → `verifyCall` → `supply_result`.
4. `get_result`; recompute `answerSha256`, `claimsSha256`, `suppliedSha256` from R's own record; verify signature.
5. `decideTaskVerdict` (unchanged) + the `worker` section; report.

W disappearing at any point ends the hire `worker_gone` with every paid call already verified or verifiable from
R's records [AT-9]. Ordering is strictly one call at a time, as today.

### 6.3 Verification modes (D2)

- **D2-A (binary on R)**: unchanged `payer-keygen`, `payer-finalize-order`, `payer-decrypt` with `--intent` and
  `--release`; `verification.proofVerification = "requester"`.
- **D2-B (TS crypto, Router proof verification)**: `agents/requester/src/crypto/` implements Grumpkin key generation,
  the order structure of `payer-keygen`, finalize, and decrypt (Grumpkin ECDH → SHA-256 KDF → AES-128-CBC), checked by
  differential tests against the binary on recorded vectors (run by the author where the binary exists). Before
  decrypting, R requires the Router's status projection to be terminal-verified for this purchase **and** to name the
  attested `bundleSha256` equal to sha256 of the bundle R holds; otherwise `not verified: router_bundle_unbound`. If
  the projection does not expose the digest, that is a Router-side read to add (section 14). The verdict records
  `proofVerification: "router"` and never sets `verifiedBundleBeforeDecrypt`. R's outer checks (target, intent digest,
  order id, release consistency where computable in TS) are kept.

### 6.4 Requester MCP tools (`agents/requester-mcp/`)

| Tool | Change |
|---|---|
| `list_providers` | Reads `GET /v1/witness` catalogue (versioned) instead of an operator file; local ceilings applied; falls back to the local file only for the local flow |
| `resolve_worker` | New: section 8, returns the snapshot (name, chain, address, block, endpoints, context) |
| `create_mandate` | Unchanged (mandate digest added to its result) |
| `hire_worker` | Renamed from `hire_subagent` (old name kept as an alias for one release); takes `worker: { kind: "local", ... } | { kind: "ens", name }` |
| `task_status`, `get_result` | Add hire record fields: worker identity checks, execution states |
| `audit_task` | New: re-derive all verdicts from saved evidence (`verifyTask` + signature re-checks), export the HTML report |
| `work_order` | Removed (the outside-agent case is now built) |

## 7. Signing payloads

All are EIP-191 `personal_sign` over UTF-8 text, one `key: value` per line, `\n` line ends, no trailing newline, all
hex lowercase, addresses EIP-55. The verifier always rebuilds the text from its own values; a `signer` field sent
by the other side is never trusted.

### 7.1 Acceptance (W → R)

```
SubEtha Proof of Call - task acceptance v1
ens chain: 11155111
ens name: <normalized name>
ens block: <decimal block number>
endpoint: <agent-endpoint[mcp] as resolved>
requester: <requester id: R's payer address, or "sponsored:<live origin>">
task: <taskId>
mandate sha256: <sha256 of R's mandate.json bytes>
task sha256: <sha256 of canonical JSON of AcceptTaskInput without taskSecret>
nonce: <32 hex, fresh per hire>
expires: <ms since epoch>
```

`hire` fields R sends equal these lines. W signs only if `endpoint` is its own configured endpoint and `ens name` is
one of its configured names (so an acceptance cannot be relayed to another name). Expiry ≤ 15 minutes.

### 7.2 Final answer (W → R)

```
SubEtha Proof of Call - task answer v1
acceptance sha256: <sha256 of the 7.1 text>
task: <taskId>
answer sha256: <sha256 of the answer UTF-8 bytes>
claims sha256: <sha256 of canonical JSON of the claims array>
supplied sha256: <sha256 of canonical JSON of [[seq, outcome, callNumber|null, responseSha256|null], ...] in seq order>
```

R computes `supplied sha256` from its own hire record. A mismatch is reported (`answer_signature_invalid` or
`supplied_results_differ`) in the `worker` section only.

### 7.3 Execution request (R → S)

```
SubEtha witness - execute v1
witness: <witness origin, e.g. https://witness.example>
payment: <paymentId>
order: <orderId>
intent sha256: <hex>
final order sha256: <hex>
idempotency: <hex>
expires: <ms since epoch>
```

Signed with the funding key that signed the purchase's inbound authorization. EIP-191 text cannot be confused with
the EIP-712 typed data of an EIP-3009 authorization. The `witness` line stops replay against another witness.

Canonical JSON: keys sorted, no whitespace, strings as JSON escapes them, numbers as integers only.

## 8. ENS resolver (`packages/identity/src/ens.ts`, ported)

- Client: viem public client on Sepolia; RPC from configuration (`ENS_RPC_URL`), Universal Resolver from viem's chain
  definition unless overridden. **CCIP-Read disabled** (`ccipRead: false`): a name needing offchain data is refused
  (`ens_offchain_unsupported`) [N-2].
- Pinned reads: `getBlock({ blockTag: "latest" })` once → number and hash; then `getEnsAddress` and `getEnsText` for
  `agent-context`, `agent-endpoint[mcp]`, `agent-endpoint[web]` all with `blockNumber` = that number. The snapshot
  records number and hash.
- Refusals (fixed codes, nothing written to the mandate): `ens_name_invalid` (ENSIP-15 normalization fails),
  `ens_unreachable`, `ens_name_not_found` (no or zero address), `ens_no_agent_context`, `ens_no_mcp_endpoint`,
  `ens_endpoint_not_https`, `ens_offchain_unsupported`. `agent-endpoint[web]` is optional (the prototype required it).
- URL rule [N-4]: `https:`, port empty or 443, no userinfo, ≤ 300 chars, hostname not an IP literal in a private
  range.
- **Server-side fetch guard** (`packages/identity/src/safe-fetch.ts`, used by the sponsored R on S and optional on a
  user's R): resolve the hostname once (`dns.lookup` all addresses); refuse if any address is loopback, private
  (10/8, 172.16/12, 192.168/16), link-local (169.254/16, fe80::/10), CGNAT (100.64/10), ULA (fc00::/7), unspecified,
  multicast, or the metadata address; connect with an agent whose `lookup` returns only the checked address (no
  re-resolution → no rebinding); SNI and Host = hostname; `redirect: "error"`; response ≤ 256 KiB; 15 s timeout.
- Sponsor policy on `/hire` [N-5]: names on the live service's sponsor allowlist (configuration) are executed with
  team funds; any other valid name is resolved and shown, then `not_sponsored`.

## 9. Worker service (`agents/worker-service/`)

- MCP server, Streamable HTTP, stateless transport with task state in its own data directory; Host/Origin checks as
  in `live/src/mcp.ts`.
- Configuration: identity key file (0600), its configured ENS names and endpoint, model credential via the SDK's
  environment (never read or printed by this code), brain kind, limits. No Router address, token, payment credential
  or funding key exists in its environment [K-7].
- Per task: stores the acceptance, `sha256(taskSecret)`, a seq counter, the brain's pending request, supplied results.
  The brain runs `runAgent`'s loop with a `CallPort` instead of files:
  `callApi(apiId)` → publish `{seq, apiId}` for `next_action` → await `supply_result(seq)` (bounded wait) → return the
  response text (or the refusal) to the brain.
- Limits: tasks open ≤ 4, per task turns ≤ `maxCalls + 3`, wall time ≤ mandate expiry, tokens bounded by the brain
  configuration. `get_result` before done → `{ kind: "waiting" }` semantics.
- The no-call worker [K-8] is the same service with brain `memory-only` and its own key and name (or, if cut, a local
  worker kind).

`agents/worker/src/agent.ts` gets a `CallPort` abstraction (`callApi(apiId) → CallOutcome`); its file-based port is
the existing code path, so the local worker is unchanged.

## 10. `/hire` page (live service)

- New route and page in the live service (`live/src/hire.ts`, `live/src/server.ts` mount). The sponsored requester is
  an R running the toolkit code (`hire.ts` orchestrator, witness transport) with the team key against the witness
  origin — over its public URL, the same path a user's R takes.
- Inputs: an ENS name (pre-filled with the sponsored worker's name), two permitted APIs from the catalogue, fixed
  ceilings. Admission through the existing budget and rate limits; one hire at a time.
- Shows, from R's records only: resolution snapshot, acceptance check, each request and policy decision, each
  execution state, the two payment legs with transaction links, the per-call verdicts, the signed answer and its
  check, quote matches, ledger spending, and the non-claims of requirements section 6 including the plaintext
  disclosure and the common-operator disclosure [H-3].
- The labelled no-call contrast: a pinned recorded run or a live hire of the no-call worker.

## 11. Packaging

- Package (D4): `@subetha/proof-of-call`, bin `poc`; `poc setup`, `poc mcp`, `poc audit <taskId>`. Install line and
  `claude mcp add subetha-requester -- npx -y <package spec> mcp` documented with `<release>` placeholders until D4.
- Router client code (P-2): the needed parts of the Router's client, x402 signing helper and `envelopeBytesOf`
  vendored under `packages/router-client/` with the MIT notice and the source commit; the README's "does not copy
  code from the Router" sentence is updated in the same change.
- Lab binary (D2-A): `poc setup` downloads the release asset for the platform from this repository's GitHub release,
  checks a sha256 pinned in the package, installs it into the data directory with the SRS file, and shows the
  binary-use terms. Unsupported platform → setup stops and says so [P-3]. Publication is the owner's action.
- D2-B: no binary; `poc setup` checks Node ≥ 22 only.

## 12. Deployment (D1)

### D1-A: existing demo host

1. Gateway deployed in the live service with admission off (`WITNESS_ENABLED=0`); live demo unchanged.
2. Dedicated witness principal(s) on the demo host's Router; witness data directory; shared scheduler.
3. Remote-R tests from the owner's laptop: AT-1, AT-2, AT-3 (two cases), AT-5 (S restart), AT-9.
4. DNS `witness.subethalabs.com` → demo host, Caddy site block (or, alternatively, a narrowly scoped
   `router.subethalabs.com/witness/v1/*` reverse proxy from the Router host's Caddy to the demo host; the response
   then comes from a separate Router instance, stated in `GET /v1/witness` and in the README).
5. Enable for the owner's R, then `/hire` sponsored traffic.
6. Rollback: admission off, remove the hostname or path; started executions drain; store and journals kept.

### D1-B: resized Router host

Linux/arm64 image with the lab binary, native libraries and SRS; Router binary hash and proxy capability configured;
private profiles and private work directory; process-inspection utilities; host resized to about 4 vCPU / 8 GiB
(AWS cost); the executor in the Router container or in a sidecar sharing its network namespace (an ordinary bridge
sidecar cannot reach the container's 127.0.0.1); one proof at a time; regression of every existing Router route
before enabling. Estimated 6–10 infrastructure hours on top of the application work; highest blast radius.

The application code is identical on both branches; only `Scheduler` binding, origin and configuration differ.

## 13. File ownership lanes

One owner per file. Interfaces in `packages/protocol/src/witness.ts` and the `ExecutionTransport`, `RouterFactsPort`,
`Scheduler`, `CallPort` signatures are frozen in T1 by the author; a lane that needs a change asks the author.

| Lane | Owns (only this lane edits) | Reads / imports |
|---|---|---|
| **A — Author** | `packages/protocol/src/witness.ts`, `packages/protocol/src/index.ts` (export line only), `specs/witness-*.md`, integration tests `tests/integration/witness-*.test.ts` | everything |
| **I — Infrastructure** | `witness/src/**` (gateway, store, scheduler, executor runner, router-facts), `live/src/main.ts`, `live/src/service.ts` (scheduler adapter only), `live/DEPLOY.md`, deployment files, `tests/witness/**` | protocol, `packages/runtime` |
| **R — Requester** | `agents/requester/src/{plan-call,verify,router,transport-local,transport-witness,hire,verdict}.ts`, `agents/requester/src/crypto/**` (D2-B), `agents/requester-mcp/**`, `packages/router-client/**`, `packages/toolkit/**` (bin, setup), `package.json`, `tests/requester-remote/**` | protocol, identity |
| **W — Worker and ENS** | `packages/identity/**` (ens, sign, safe-fetch), `agents/worker-service/**`, `agents/worker/src/{agent,brains}.ts`, `tests/identity/**`, `tests/worker-service/**` | protocol |
| **U — Page and docs** (after the schema freeze) | `live/src/server.ts`, `live/src/hire.ts`, live page assets, `README.md`, `docs/**`, `specs/README.md`, `specs/reviews/README.md`, `tests/hire-page/**` | everything |

Shared files with a single owner: `package.json` (R), `live/src/server.ts` (U), `live/src/service.ts` (I),
`packages/protocol/src/index.ts` (A). `plan-call.ts`, `verify.ts` and `verdict.ts` are R's alone; no other lane
redesigns them. `agents/worker/src/work.ts` stays unchanged (the executor runner copies its mechanics).

## 14. To confirm in T1 (before the freeze)

| # | Question | If the answer is no |
|---|---|---|
| C1 | Does `GET /v1/purchases/{id}` expose payer address, verifier address, intent bytes or digest, deadlines? | Loopback-only facts read on the witness Router (Router repo branch + review), T3b |
| C2 | Is `payer-finalize-order` byte-deterministic, and can S read the released header? | Fallback path of 4.4 |
| C3 | Does the projection expose the attested `bundleSha256` after verification? (needed for D2-B) | Same Router read as C1, extended |
| C4 | Does `decideVerdict` require a worker work result for a verified call? | Synthetic marker, section 6.1 |
| C5 | Can `executor-session` / `executor-prove` run with a tmpfs work directory and resume prove from saved session output? | No re-prove; `session_done` → `failed{interrupted}` on restart |
| C6 | Does the demo host's Router accept per-requester principals for outside users, or only the shared judge principal? | Shared principal for admission only; binding rests on owner key + payer signature (already the design) |
| C7 | viem `getEnsAddress`/`getEnsText` with `blockNumber` and CCIP-Read off on Sepolia's Universal Resolver | Read the resolver contract directly at the block |

## 15. Cut line

Follows requirements section 8. In design terms: drop `POST /v1/execution-slots` last of the optional items (fall
back to admission at execution + disclosure); drop the second worker name (no-call worker becomes local); drop the
catalogue endpoint (ship a pinned catalogue file in the package); never drop sections 4.2, 5.2, 5.3, 7.1–7.3.
