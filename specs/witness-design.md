# Witness (design c): design

Status: v1.2, 2026-12-05. Implements [`witness-requirements.md`](witness-requirements.md) (ids in brackets refer to
it). Tasks and lanes: [`witness-tasks.md`](witness-tasks.md). v1.1 and v1.2 apply the two independent review rounds
(section 16). Nothing here is built yet. Points that must be confirmed against the Router, the lab or the host before
the interfaces freeze are collected in section 14 and are task T1; C1, C2, C3, C5, C7 and C9 **gate the freeze**.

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
            └──────────────────────────────── HTTPS (MCP, R-initiated, pinned address) ───────────┘
```

| Component | Where | New / reused | Notes |
|---|---|---|---|
| Witness gateway | S | New, `witness/src/` | Execution admission, payer binding, durable execution store, executor runner, bundle retrieval |
| Router + Verifier | S | Pre-existing, unchanged unless T1 finds a missing read (section 14) | Same private-purchase API R uses today |
| Executor runner | S | New wrapper around the lab binary's `executor-session` / `executor-prove`, mechanics taken from `agents/worker/src/work.ts` (which stays unchanged for the local flow) | |
| Requester core | R | Reused: `plan-call`, `policy`, `ledger`, `verify`, `verdict`, `task-verdict` | `plan-call` step 8 and `verify`'s bundle source go through the transport; `verdict` gains the discriminated proof check (section 6) |
| Witness transport | R | New | HTTP client of the gateway |
| Hire orchestrator | R | New | Drives a remote worker over MCP; replaces the file-based `serve-task` loop for remote workers |
| ENS resolver + signing + safe fetch | R (and the sponsored R on S) | Ported selectively from `origin/ens-identity` `packages/identity` | Pinned block, MCP endpoint required, acceptance and answer signatures |
| Worker service | W (initially a separate low-privilege process on the demo host) | New, reuses `agents/worker/src/{agent,brains}.ts` | `callApi` becomes "ask R" |
| `/hire` page | S (live service) | New | The sponsored requester is an R using the same toolkit code against the witness |

## 2. Sequence of one hire

```
R                                       S (gateway / Router / executor / Verifier)       W
|-- resolve name at block B (ENS) ---------------------------------------------------->  (Sepolia)
|-- accept_task(hire, task, secret) --------------------------------------------------------->|
|<------------------------------------------------- acceptance + sig(identity key) ------------|
| [verify sig == resolved address; persist hire record]                                        |
|-- next_action ------------------------------------------------------------------------------>|
|<---------------------------------------------------------------- {seq, apiId} ---------------|
| [persist seq (received); precheck: apiId in task and mandate]                                |
|-- POST /v1/execution-slots -->|  slot (single use, ttl)                                      |
| [persist seq -> callNumber (planning)]                                                       |
|-- POST /v1/private/quotes --->|  quote + ownerKey                                            |
| [checkQuote; reserve in ledger; sign EIP-3009 with funding key]                              |
|-- POST /v1/private/purchases ->| release + upstream credential (S's outbound key)            |
| [finalize order locally (D2-A binary / D2-B TS); persist execution request]                  |
|-- POST /v1/executions ------->|  latch; executor ↔ loopback Verifier ↔ provider; prove       |
|-- GET /v1/executions/{pid} -->|  ... bundle_ready + bundle                                   |
|-- POST .../attest ----------->|  Router verifies bundle                                      |
|-- GET /v1/purchases/{pid}, .../record                                                        |
| [verify; decrypt the exact attested bytes; verdict; ledger]                                  |
|-- supply_result(seq, exact text | refusal) ------------------------------------------------->|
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
| Execution request | R funding key (the purchase's inbound payer) | Section 7.3 text (EIP-191), built locally by R from its own records only | The payer asks S to run its purchase's session |
| Final answer | W identity key | Section 7.2 text | The resolved key signed this answer for this hire and these supplied results |

R's funding key signs only texts R builds from its own records (7.3) and payment authorizations; never any text
received from W or S.

## 3. Shared formats (`packages/protocol/src/witness.ts`)

Frozen in task T1 with test vectors for every digest and signing text; strict parsers (exact keys, bounded sizes, no
control characters) as for every existing format. The interface signatures of section 6.1, 4.3, 4.5 and 9
(`ExecutionTransport`, `RouterFactsPort`, `Scheduler`, `CallPort`) also live in this file, so no lane edits
another lane's file to obtain them.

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
  bundle?: { sha256: string; bytes: number; b64: string; evicted?: true };   // b64 only when bundle_ready and not evicted, <= 256 KiB
  witness: { origin: string; routerRecipient: string; executorVersion: string };
}

// R <-> W (MCP tool payloads)
interface HireBinding {            // exactly the 7.1 lines except "task sha256", which is derived
  protocol: "subetha-hire-v1"; ensChainId: 11155111; ensName: string; ensBlock: string; endpoint: string;
  requester: string; taskId: string; mandateSha256: string; nonce: string; expiresAtMs: number;
}
interface TaskBody {               // the object whose canonical JSON is hashed as "task sha256"; contains no digest
  taskId: string;
  instruction: string;             // <= 2000 chars
  apis: { id: string; description: string }[];   // no host, path or amount
  maxCalls: number;
}
interface AcceptTaskInput { hire: HireBinding; task: TaskBody; taskSecret: string }   // taskSecret: 32 random bytes hex
type AcceptTaskOutput = { accepted: true; signer: string; signature: string } | { accepted: false; reason: string };
type NextAction = { kind: "call"; seq: number; apiId: string } | { kind: "waiting"; retryAfterMs: number } | { kind: "done" };
interface SupplyResultInput {
  taskId: string; taskSecret: string; seq: number;
  outcome: "verified" | "not_verified" | "refused" | "failed";
  callNumber?: number;
  text?: string;                   // the exact sanitized text W receives (response, or refusal explanation)
  textSha256?: string;             // sha256 of `text` exactly as sent
  reason?: string;
}
interface WorkerResult { taskId: string; answer: string; claims: { text: string; callNumber: number; quote: string }[]; signer: string; signature: string }

// R's own records (private, R's data directory)
type SeqState =
  | { state: "received" }                                    // persisted before any network call for this seq
  | { state: "refused"; reason: string }                     // nothing reserved
  | { state: "planning"; callNumber: number }                // persisted BEFORE planCall can reserve or sign
  | { state: "call_ended"; callNumber: number; verified: boolean }
  | { state: "supplying"; payload: SupplyResultInput }       // persisted whole BEFORE sending
  | { state: "supplied"; callNumber?: number; outcome: string; textSha256?: string };
interface SeqRecord { seq: number; apiId: string /* immutable */; history: (SeqState & { at: string })[] }
interface HireRecord {
  version: "subetha-hire-v1";
  taskId: string;
  worker: { kind: "ens"; ensName: string; chainId: 11155111; address: string; blockNumber: string; blockHash: string;
            agentContext: string; endpoints: { mcp: string; web?: string }; pinnedAddress: string } | { kind: "local"; workerKind: string };
  acceptance?: { text: string; signature: string; valid: boolean };
  seqs: SeqRecord[];
  supplied: { seq: number; outcome: string; callNumber?: number; text?: string; textSha256?: string }[];
  result?: { answerSha256: string; claimsSha256: string; signature: string; valid: boolean; reason?: string };
}
```

Per-call verdict change (`verdict.ts`, lane R) [Q-4]:

```ts
type ProofCheck =
  | { by: "requester"; verifiedBundleBeforeDecrypt: true }                       // D2-A: binary verified the proof
  | { by: "router"; paymentId: string; attestedBundleSha256: string };           // D2-B: Router status for this purchase
```

`decideVerdict` accepts exactly these two forms; for `router` it also requires `paymentId` = the call's payment id and
`attestedBundleSha256` = sha256 of the bytes decrypted. The verdict file stores `proofCheck`; `audit_task` re-checks
it. The task verdict (`subetha-task-verdict-v2`) gains an optional `worker` section (`{ ensName, address, block,
acceptanceValid, answerSignatureValid, reason? }`), which changes neither `summary.quotes` nor any per-call verdict
[G-4].

## 4. Execution gateway

### 4.1 Endpoints

| Method and path | Auth | Purpose |
|---|---|---|
| `POST /v1/execution-slots` | Router principal | Reserve executor capacity for one call before buying (section 4.5). Returns `429` with `retryAfterMs` when the pool is empty. *(cut-able)* |
| `POST /v1/executions` | Router principal + `ownerKey` + payer signature (new executions) | Start (or return) the one execution of a purchase |
| `GET /v1/executions/{paymentId}` | Router principal + `ownerKey` | State and, when ready, the bundle. Read-only; no payer signature needed (the bundle is ciphertext addressed to R, readable only by the purchase's owner capability holder) |
| `GET /v1/witness` | none | Public description: witness origin, Router recipient address, executor version, the versioned catalogue of enabled zkTLS profiles, limits, retention, the plaintext and permanent-failure disclosures [Q-8] |

All under the witness origin (D1). The Router's own routes are not touched. Bodies at most 64 KiB; JSON only; no
redirects issued.

### 4.2 `POST /v1/executions`, in this order

Each failure returns a fixed reason code and starts nothing. Steps 1–3 run without a lock. **Steps 4–12 are one
admission transaction per `paymentId`**: they run under an in-process mutex keyed by `paymentId` (the store has a
single owner process, 4.7), and the only durable effect is the atomic publication of the record in step 12. A failure
or a crash before step 12 leaves nothing behind: the capacity unit taken in step 11 is returned, no signature is
marked used, and the caller may retry with the same or a freshly signed request. A concurrent caller for the same
purchase waits on the mutex and then sees either the published record (step 4) or nothing.

1. Body parses strictly; principal headers present (`400` / `401`).
2. Rate limits per principal and per IP (`429`).
3. **Ownership**: read the purchase through `RouterFactsPort` with the caller's principal, token and `ownerKey`
   (section 4.3). Unknown and unauthorized both → `404 purchase_not_found`.
4. **Existing execution**: if a record for `paymentId` exists → return its view: `200` when `idempotencyKey` and
   `finalOrderSha256` equal the stored ones, otherwise `409 execution_exists` with the same view. This happens
   before any new-admission check, so retries work while admission is off, the queue is full or the original
   signature has expired [X-4].
5. Payer signature not expired (`expiresAtMs` in the future, at most 5 min ahead) (`400 signature_expired`).
6. Global admission switch on (`503`).
7. Purchase state is `awaiting_session`; `sessionBy` at least `MIN_SESSION_MS` (30 s) away (`409
   purchase_not_executable` / `deadline_too_close`).
8. `orderId` and `intentSha256` equal the purchase's (`409 order_mismatch`).
9. Recover the EIP-191 signer of the section 7.3 text built **by the gateway** from the request fields and its own
   origin; it must equal the purchase's inbound payer address (`403 payer_mismatch`). No separate used-signature
   set: a signature names one purchase, and the purchase latch (one record per purchase) makes any replay of it
   return the same record at step 4.
10. Final order: the gateway reconstructs it (section 4.4); its sha256 must equal `finalOrderSha256` (`409
    final_order_mismatch`). Reconstruction impossible → `503 final_order_unavailable` (fail closed).
11. **Capacity**: consume the slot (if `slotId`; its `principal`, `profileId` and `requestId` must equal the caller's
    principal and `PurchaseFacts.profileId` / `requestId`, else `409 slot_mismatch`) or take a free unit from the
    scheduler's reservation contract (4.5); none → `429 no_capacity`.
12. Publish the execution record in state `admitted`: write `executions/<sha256(paymentId)>.json.tmp`, fsync,
    rename to `executions/<sha256(paymentId)>.json`, fsync the directory (one file, so there is no
    directory-without-record window); the reservation ticket is recorded in it. Then hand the ticket's job to the
    scheduler, which cannot refuse a ticketed job.

`GET /v1/executions/{paymentId}` answers, after step 3's ownership check: the view, or `404 execution_not_found`
when the caller owns the purchase and no record is published. R treats that answer as authoritative (6.1).

The Verifier address, TLS mode, target and deadlines used by the executor are taken from `PurchaseFacts`, never from
the request; the request has no field for them and the strict parser refuses unknown keys [X-3]. The principal is
admission and rate limit only: the public judge principal is shared, so the binding to a paying requester is step 3
(owner capability) **and** step 9 (payer signature) together [X-2].

### 4.3 Router adapter (`witness/src/router-facts.ts`)

```ts
interface PurchaseFacts {
  paymentId: string; status: string;            // "awaiting_session", "attesting", ...
  orderId: string; intentSha256: string;
  intentB64: string;                             // the intent bytes (include the delivery public key)
  issuedHeader: { name: string; value: string }; // the exact payment header the Router released; never logged
  target: { host: string; port: 443; path: string; method: "GET" };
  tlsMode: "proxy" | "mpc";
  verifierAddress: string;                       // loopback address served for this purchase
  payer: string;                                 // inbound EIP-3009 `from`
  profileId: string; requestId: string;          // of the quote, for slot binding (4.5)
  attestedBundleSha256?: string;                 // after attest (C3)
  deadlines: { credentialExpiresAt: number; sessionBy: number };
}
interface RouterFactsPort { purchase(paymentId: string, caller: { principalId: string; token: string; ownerKey: string }): Promise<PurchaseFacts | "not_found"> }
```

**Ownership is never weakened by the adapter.** Two allowed implementations:

- (a) The Router's existing caller-authorized `GET /v1/purchases/{id}` (caller's principal, token, `ownerKey`) if its
  projection carries every field above (C1).
- (b) A caller-authorized lookup first — exactly (a), whose success is the ownership check — and only then a
  **loopback-only facts read** on the witness Router (`GET /internal/v1/private/purchases/{id}/facts`, bound to
  127.0.0.1, operator principal) for the fields (a) lacks. Alternatively the internal route itself takes the caller's
  principal, token and `ownerKey` and applies the Router's own purchase-read authorization. In both forms an unknown
  and an unauthorized purchase give the same answer. Built in the Router repository on its own branch with its own
  review (T3b); the public Router API does not change.

### 4.4 The final order (fail closed)

Today R runs `payer-finalize-order --intent --payment-header-file` and hands the result to the worker. In the
witness flow the gateway runs **the same derivation on S** from `PurchaseFacts.intentB64` and
`PurchaseFacts.issuedHeader`, so every executable field — target host, port, path, method, order id, delivery public
key and every other intent-derived field, the exact payment header — comes from S's own purchase state. It compares
the sha256 of the derived bytes with R's `finalOrderSha256` and executes **the derived bytes**, never bytes from the
request (the request carries none). If the derivation is not byte-deterministic or S cannot read the issued header
(C2), the gateway refuses (`final_order_unavailable`); there is no field-comparison fallback. C2 is a freeze gate:
if it fails, T1 records the finding and the design is revised before T2 starts.

### 4.5 Capacity and scheduler

- Capacity is owned by the **scheduler**, through a reservation contract: `reserve(kind)` returns a ticket or
  `full`; a ticketed job is always accepted by `enqueue`; `release(ticket)` returns it. The witness may hold at most
  `WITNESS_CAPACITY` tickets (initially 2: one running proof, one waiting); the live demo's own lab steps reserve
  from the same scheduler, so the two never over-commit the host. A ticket is held by an outstanding slot or by a
  non-terminal execution record.
- Slots: bound to principal, `profileId` and `requestId`; single use; TTL = quote validity + 60 s; at most one
  outstanding slot per principal; unconsumed slots release their ticket at expiry. At step 11 the slot's binding is
  compared with `PurchaseFacts.profileId` / `requestId` and the caller's principal, and the slot's ticket moves into
  the record published at step 12 (same process, under the per-payment mutex).
- On startup (section 5.3) every non-terminal record re-takes its ticket before any new admission.
- The scheduler owns **only executor and prover jobs**. Orchestration (a requester's hire loop, including the
  sponsored `/hire` requester) never runs inside the scheduler and never holds a unit while it waits for an
  execution, so it cannot deadlock on its own execution.
- D1-A (demo host): the gateway runs inside the live service process (second listener with its own Host allowlist);
  its jobs and the live demo's own paid runs both go through one `Scheduler` that serializes lab work on the host.
  The live service's existing queue keeps its run orchestration; only the lab-executing step acquires the shared
  scheduler.
- D1-B (resized Router host): the gateway runs standalone with the same `Scheduler` implemented by a small FIFO.

```ts
interface Scheduler {
  reserve(kind: "witness" | "live"): { ticket: string } | "full";
  enqueue(ticket: string, job: () => Promise<void>): void;    // never refuses a ticketed job
  release(ticket: string): void;
  stopAdmission(): void; drain(): Promise<void>;
}
```

### 4.6 Executor runner (`witness/src/executor.ts`)

Mechanics of `workOnCall` (session then prove), without the worker's reporting: a private per-execution directory
under a bounded tmpfs if configured (`WITNESS_TMP_DIR`), the executor started without a shell, core dumps off.

**Containment established before execution** (no unprotected spawn window): the gateway process runs as a service
unit with `KillMode=control-group` (systemd), so when the gateway process dies, the service manager terminates every
remaining process of the unit — every executor and every descendant, whether or not its pid was recorded — before
the unit is started again; recovery (5.3) therefore only ever runs in a fresh unit with no child of the previous
instance alive. In addition each execution's lab process runs in its own transient scope with a deterministic name
derived from `paymentId` (`systemd-run --scope --unit=witness-exec-<hash>`), a name known and written to the record
**before** spawning, so a single execution can be stopped and confirmed empty (`systemctl is-active` = inactive)
without touching others. If the host is not under systemd (to be checked in T2c), the gateway runs under the live
service's supervisor with the same rule: the supervisor kills the whole process group tree of a dead gateway and
confirms it empty before restarting it. Further runner details: core dumps off (`LimitCORE=0` in the service unit; `RLIMIT_CORE` 0 for the child), lab logs written
without bodies, session timeout from `sessionBy`. After `executor-prove`: the bundle is written to the store (temp,
fsync, rename, fsync dir) together with its sha256, then the record moves to `bundle_ready`; then the per-execution
directory (including `private/secret.json`, which holds `payload_hex`) is removed. Removal also happens on every
failure path [X-8].

### 4.7 Execution store, ownership and retention

- Layout: `<data>/executions/<sha256(paymentId)>.json` (record, published atomically), and
  `<data>/bundles/<sha256(paymentId)>.json` + `.sha256` (ciphertext bundle and its digest).
- **Single owner**: the gateway takes `<data>/owner.lock` by exclusive creation (the requester MCP server's rule: no
  automatic takeover; a stale lock is reported with the pid it names and removed by the operator while nothing runs).
- Retention: a terminal record's bundle may be evicted after 7 days or when bundles exceed 500 MB (oldest terminal
  first); the record stays as a **tombstone** (state, digests, `bundle.evicted`) for at least 90 days, so the replay
  latch outlives the bundle. Non-terminal records are never evicted. Stated in `GET /v1/witness`.
- Rollback keeps the authenticated `GET` reachable (section 12); only admission is removed.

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
                                                    │ bundle + digest saved (fsync)
                                                    ▼
                                              bundle_ready   (terminal; retrievable until eviction)
```

### 5.2 Idempotency

- Key: `paymentId`. At most one record per purchase. A `POST` on an existing record returns it whatever its state
  (step 4 of 4.2: `200` when key and digest match, `409 execution_exists` with the same view otherwise). No second
  session in either case.
- Concurrent `POST`s for one purchase: serialized by the per-payment mutex (4.2); the second sees the first's
  published record at step 4, or, if the first failed before publication, runs its own admission.
- R persists the execution request (7.3 text, signature, expiry, idempotency key, slot) before sending. On an
  ambiguous outcome it `GET`s; on an authoritative `404 execution_not_found` (the request never arrived, or failed
  before publication) it `POST`s the same request again, re-signed with a new expiry if the old one passed, same
  idempotency key. If the original delivery arrives concurrently, the mutex and step 4 make both answers the same
  record. A purchase is never repeated.

### 5.3 Restart recovery (deterministic)

On start, after taking `owner.lock` and before admitting anything:

1. **Confirm containment** (4.6): no process of the previous gateway instance is alive (fresh service unit), and every
   `witness-exec-*` scope named by a non-terminal record is inactive; any active one is stopped and confirmed
   inactive. If that cannot be confirmed, stay in admission-off mode and report; no recovery action and no cleanup.
2. Remove `*.json.tmp` files of unpublished records (the admission never reached step 12: nothing was started, no
   ticket is held, and R's retry after `404 execution_not_found` admits it again).
3. Per record:

| Found state | Action |
|---|---|
| `admitted` | Re-take a capacity unit; re-queue if `sessionBy` is still ≥ `MIN_SESSION_MS` away, else `expired` |
| `started` | `failed{interrupted}` — the session may have used the credential; never re-run against the provider [X-4] |
| `session_done` / `proving` with a complete `bundle.json` whose sha256 equals `bundle.sha256` | `bundle_ready` (publication recovery; no re-prove) |
| `session_done` / `proving`, no complete bundle, saved session output complete (process restart; tmpfs intact) | Re-run `executor-prove` only (no network), if C5 confirms prove is restartable; else `failed{interrupted}` |
| `session_done` / `proving`, session output missing (host reboot cleared tmpfs) | `failed{interrupted}` |
| `bundle_ready`, `failed`, `expired` | Keep |

4. Remove every per-execution temporary directory not belonging to a re-queued or re-proving record.

A paid execution can therefore end `failed` without a bundle; R records the call as not verified and nothing is
refunded (disclosed before signing).

## 6. Requester changes

### 6.1 Execution transport (replaces the local hand-off)

```ts
interface ExecutionTransport {
  /** Before the quote. Local transport: always ok. */
  reserve(input: { profileId: string; requestId: string }): Promise<{ ok: true; slotId?: string } | { ok: false; reason: string; retryAfterMs?: number }>;
  /** After finalize. Starts (or re-finds) the one execution of this purchase. Never throws on ambiguity: returns "unknown". */
  start(call: CallRecord, ctx: { ownerKey: string; finalOrder: Buffer; idempotencyKey: string; slotId?: string }):
    Promise<{ outcome: "started" | "exists" | "unknown" } | { outcome: "refused"; reason: string }>;
  /** Waits (bounded by returnBundleBy) and returns the bundle bytes (and, local transport only, the worker's result). */
  collect(call: CallRecord, ctx: { ownerKey: string }):
    Promise<{ bundle: Buffer; bundleSha256: string; result?: WorkResult } | { earlyReason: "no_bundle" | "execution_failed" | "execution_unreachable"; detail?: string; result?: WorkResult }>;
}
```

- `LocalHandoffTransport`: today's behaviour — `start` writes the hand-off package (`plan-call` step 8 moved here
  verbatim); `collect` is `readWorkerOutput`, returning the worker's `WorkResult` so the existing deliverable and
  reference checks of `decideVerdict` keep working. All existing tests keep passing through it.
- `WitnessTransport`: HTTP client of section 4. `start` builds the 7.3 text from R's own call record and signs it with
  the funding key via the same signer module as `signInbound` (key read at signing time only). `collect` polls `GET`
  with backoff until `bundle_ready`, `failed`, `expired` or `returnBundleBy`, and checks that sha256 of the returned
  bytes equals `view.bundle.sha256`. There is no worker `WorkResult` in the witness flow; `decideVerdict` already
  accepts an absent result (C4, answered by the review), so nothing is synthesized.
- `plan-call`: steps 1–7 unchanged. Before step 3 it calls `transport.reserve`; step 8 becomes `transport.start`.
- **Durable execution request** (`calls/<n>/execution.json`, 0600): `{ transport, witnessOrigin, idempotencyKey,
  slotId?, text, signature, expiresAtMs, lastView?, lastState, updatedAt }`, written (fsync) **before** the request
  is sent and updated after each answer. New ledger event `call_execution { callNumber, outcome, idempotencyKey }`
  with outcome `requested` (before sending) and `started` / `exists` / `unknown` / `refused` (after).
- **Write order in `plan-call` (changed)**: on an `awaiting_session` purchase answer, R first writes the payment
  header file, `release.json` and `call.json` with the deadlines (each fsynced), and only then appends
  `call_purchase awaiting_session`. Finalize follows, then `execution.json`.
- **Resume procedure** (on R start, per call; the purchase is never repeated in any state):

| Ledger and files found | State | Action |
|---|---|---|
| `call_reserved`, no `call_signed` | reservation only | Nothing was signed: append `call_purchase not_signed (interrupted)`; the reservation stays counted (existing rule); the call ends not verified |
| `call_signed`, no `call_purchase` | signed, outcome unknown | Read `GET /v1/purchases/{paymentId}` with the stored `ownerKey`. If the Router offers an idempotent re-read of the hand-over material for that purchase (C8), store it and continue as "confirmed"; otherwise append `call_purchase uncertain` with the status seen; the call ends not verified, payment uncertain |
| `call_purchase awaiting_session`, artifacts present, no final order | confirmed, not finalized | Re-run finalize locally from the saved intent and header (deterministic, no network) |
| final order present, no `execution.json` | finalized | If `sessionBy` is still ahead: build, persist and `POST` the execution request; else the call ends not verified (`session_deadline_passed`) |
| `execution.json` present | requested | `GET`; on `404 execution_not_found` `POST` the same request (re-signed if expired); then `verify` |
| `call_verdict` present | decided | Nothing |

  Because of the write order, "awaiting_session without artifacts" cannot occur; if it is found anyway (a damaged
  directory), the call ends `uncertain`, not verified, and is reported.
- `verify`: `readWorkerOutput` is replaced by `transport.collect`; the rest (attest the exact collected bytes,
  status, record, decrypt, `decideVerdict`) is unchanged except the proof check (6.3).
- **Locks**: `plan.lock` and `verify.lock` keep today's rule (exclusive creation, never taken over automatically, a
  stale lock is reported and removed by hand). The data directory is owned by one process (`owner.lock`, as the
  requester MCP server already does), so a stale `plan.lock` after a crash can only be the dead owner's; the server
  reports it at start with the call it guards, and the operator removes it while no server runs.
- `CallRecord` gains `execution?: { transport: "local" | "witness"; idempotencyKey: string; witnessOrigin?: string }`.

### 6.2 Hire orchestrator (`agents/requester/src/hire.ts`)

For an ENS worker it replaces `serve-task`'s file loop; local workers keep `serve-task`. The data directory has a
single owner process (`owner.lock`).

1. Resolve (section 8), build `HireBinding` and `TaskBody`, generate nonce and `taskSecret`, write the hire record.
2. `accept_task`; verify the acceptance (7.1). Invalid → end `worker_not_authenticated`, nothing paid [K-3].
3. Loop until done, mandate expiry, request limit (`maxCalls + 4`), idle timeout or a transport failure of W:
   `next_action` → on `call`, the **seq state machine**, checked in this order:
   1. **Known seq first**: if the seq is already recorded — same `apiId` → continue from its last persisted state
      (resume rules below; a normal retry of the current request lands here); different `apiId` → `refused:
      seq_conflict` without touching the recorded seq. Neither consumes the request counter.
   2. **Unseen seq**: it must be last recorded seq + 1, else `refused: seq_out_of_order` (consumes the counter, is not
      recorded as a seq, and is answered without a `supply_result` for that number).
   3. New seq (consumes the counter): persist `received` with the immutable `apiId` (fsync). Map `apiId` to the
      mandate's `AllowedApi`; unknown → persist `refused: api_not_allowed`.
   4. Persist `planning { callNumber = ledger calls + 1 }` (fsync) **before** `planCall`; `planCall` assigns the same
      number under its plan lock (asserted; a difference ends the hire `internal_mismatch` before signing).
   5. `planCall` → `verifyCall` → persist `call_ended`.
   6. Build the exact `SupplyResultInput` and persist it whole as `supplying { payload }` (fsync) **before** sending;
      `supply_result`; on acknowledgement persist `supplied`. A resend always sends the persisted payload byte for
      byte, never a reconstruction.
   - **Resume** of a seq after a crash: `received` → continue from step 3's mapping; `refused` → build, persist and
     send its supply payload; `planning` with no ledger line for that call number → nothing was reserved or signed,
     so plan it now; `planning` with a ledger line → resume that call only (6.1 resume table, then verify), never a
     new purchase for an existing seq; `call_ended` → step 6; `supplying` → resend the persisted payload;
     `supplied` → nothing.
4. `get_result`; recompute `answerSha256`, `claimsSha256` and `suppliedSha256` from R's own hire record; verify the
   signature.
5. `decideTaskVerdict` (unchanged) + the `worker` section; report.

W disappearing at any point ends the hire `worker_gone`; every paid call stays in R's records and is verified from
them [AT-9]. Calls run strictly one at a time, as today.

**Supplied text**: for a verified call, the decrypted response cut to 2,000 characters with control characters
removed (the existing `responseTextOf` rule); for anything else a fixed line with the reason code. `textSha256` is
the sha256 of exactly that text, and the hire record keeps the text itself, so the 7.2 digest is recomputable.

### 6.3 Verification modes (D2) and proof check

- **D2-A (binary on R)**: before decrypting, R compares the sha256 of the bytes it holds with the gateway's digest
  and with the Router's attested `bundleSha256` from the authenticated projection (C3, both modes); then unchanged
  `payer-keygen`, `payer-finalize-order`, `payer-decrypt` with `--intent` and `--release` on exactly those bytes;
  `proofCheck = { by: "requester", verifiedBundleBeforeDecrypt: true }`.
- **D2-B (TS crypto, Router proof verification)**: `agents/requester/src/crypto/` implements Grumpkin key generation,
  the order structure of `payer-keygen`, finalize, and decrypt (Grumpkin ECDH → SHA-256 KDF → AES-128-CBC), checked
  by differential tests against the binary on recorded vectors (run by the author where the binary exists). Before
  decrypting, R requires the Router's **authenticated** status projection (`GET /v1/purchases/{id}` with R's
  principal and `ownerKey`, reachable from a remote R) to be terminal-verified for this purchase and to name the
  attested `bundleSha256`, equal to the sha256 of the bytes R attested and now decrypts; otherwise `not verified:
  router_bundle_unbound`. `proofCheck = { by: "router", paymentId, attestedBundleSha256 }`. R's outer checks (target,
  intent digest, order id, release consistency where computable in TS) are kept.
- Both modes: R attests and decrypts the same bytes, identified by sha256, which must equal the gateway's
  `view.bundle.sha256` **and** the Router's attested `bundleSha256` read from the authenticated public projection;
  the D2-A binary additionally verifies the proof. A whitespace-only change to the bundle is therefore rejected in
  both modes by the digest binding, against the digest fixed at attest time [Q-5]. If the public projection lacks
  the attested digest (C3), a Router change must add it to that authenticated public read for **both** modes (a
  loopback-only read does not help a remote R).

### 6.4 Requester MCP tools (`agents/requester-mcp/`)

| Tool | Change |
|---|---|
| `list_providers` | Reads the versioned catalogue from `GET /v1/witness` (or the static catalogue file, if the endpoint is cut); local ceilings applied; the local flow keeps its operator file |
| `resolve_worker` | New: section 8, returns the snapshot (name, chain, address, block number and hash, endpoints, context) |
| `create_mandate` | Unchanged (mandate digest added to its result) |
| `hire_worker` | Renamed from `hire_subagent` (old name kept as an alias for one release); takes `worker: { kind: "local", ... } | { kind: "ens", name }` |
| `task_status`, `get_result` | Add hire record fields: worker identity checks, seq states, execution states |
| `audit_task` | New, read-only (6.5) |
| `work_order` | Removed (the outside-agent case is now built) |

### 6.5 Read-only evidence audit (`agents/requester/src/audit.ts`)

Bypasses `verifyCall`'s cached verified verdicts and `verifyTask`'s saved verdicts. Per call: sha256 of the saved
bundle equals the call's recorded digest, the gateway's digest and (from the saved Router status) the attested
digest; the saved Router record and release are those of this purchase; decrypt again into a temporary directory
(binary or TS per the call's `proofCheck`; D2-A re-verifies the proof) and compare the plaintext digest with the saved
`response.bin` digest; the stored `proofCheck` satisfies the verdict predicate. Then the hire: acceptance and answer
signatures re-verified, supplied digests recomputed from the stored texts, quote matching recomputed from the
re-derived responses. Appends nothing to the ledger, writes only the report file, and reports every disagreement.

## 7. Signing payloads

All are EIP-191 `personal_sign` over UTF-8 text, one `key: value` per line, `\n` line ends, no trailing newline, all
hex lowercase, addresses EIP-55. The verifier always rebuilds the text from its own values; a `signer` field sent
by the other side is never trusted. **Canonical JSON** (for digests): object keys sorted by UTF-16 code units, no
whitespace, strings escaped as `JSON.stringify` escapes them, integers only (no floats), arrays in given order. T1
freezes test vectors for every text and digest.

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
task sha256: <sha256 of canonical JSON of TaskBody>
nonce: <32 hex, fresh per hire>
expires: <ms since epoch>
```

Every line except `task sha256` is a field of `HireBinding`; `task sha256` is computed from `TaskBody`, which contains
no digest, so the definition is not circular. W signs only if `endpoint` is its own configured endpoint, `ens name`
is one of its configured names (an acceptance cannot be relayed to another name), `task` equals `TaskBody.taskId`,
and expiry ≤ 15 minutes ahead.

### 7.2 Final answer (W → R)

```
SubEtha Proof of Call - task answer v1
acceptance sha256: <sha256 of the 7.1 text>
task: <taskId>
answer sha256: <sha256 of the answer UTF-8 bytes>
claims sha256: <sha256 of canonical JSON of the claims array>
supplied sha256: <sha256 of canonical JSON of [[seq, outcome, callNumber|null, textSha256|null], ...] in seq order>
```

`textSha256` is the digest of the exact text supplied to W (6.2), not of the raw response. R computes `supplied
sha256` from its own hire record. A mismatch is reported (`answer_signature_invalid` or `supplied_results_differ`)
in the `worker` section only.

### 7.3 Execution request (R → S)

```
SubEtha witness - execute v1
witness: <witness origin>
payment: <paymentId>
order: <orderId>
intent sha256: <hex>
final order sha256: <hex>
idempotency: <hex>
expires: <ms since epoch>
```

Signed with the funding key that signed the purchase's inbound authorization, over a text R builds from its own call
record only. EIP-191 text cannot be confused with the EIP-712 typed data of an EIP-3009 authorization. The `witness`
line stops replay against another witness; `payment`, `order` and `expires` stop replay across purchases and time;
the gateway's used-signature set stops reuse.

## 8. ENS resolver (`packages/identity/src/ens.ts`, ported)

- Client: viem public client on Sepolia; RPC from configuration (`ENS_RPC_URL`), Universal Resolver from viem's chain
  definition unless overridden. **CCIP-Read disabled**: a name needing offchain data is refused
  (`ens_offchain_unsupported`) [N-2].
- Pinned reads: read the latest block once → number and hash. Read `getEnsAddress` and `getEnsText` for
  `agent-context`, `agent-endpoint[mcp]`, `agent-endpoint[web]` at that block — by block hash (EIP-1898) where the
  RPC supports it, otherwise by number followed by a re-read of that number's hash; a changed hash (reorganization)
  restarts the whole resolution once, then `ens_unstable`. The snapshot records number and hash (C7).
- Refusals (fixed codes, nothing written to the mandate): `ens_name_invalid` (ENSIP-15 normalization fails),
  `ens_unreachable`, `ens_unstable`, `ens_name_not_found` (no or zero address), `ens_no_agent_context`,
  `ens_no_mcp_endpoint`, `ens_endpoint_not_https`, `ens_offchain_unsupported`. `agent-endpoint[web]` is optional (the
  prototype required it).
- URL rule [N-4]: `https:`, port empty or 443, no userinfo, ≤ 300 chars.
- **Server-side fetch guard** (`packages/identity/src/safe-fetch.ts`; mandatory for the sponsored R on S, default on
  for a user's R):
  - Resolve the hostname once (all addresses, both families). Normalize each address first: IPv4-mapped
    (`::ffff:a.b.c.d`), IPv4-compatible (`::a.b.c.d`) and NAT64 well-known-prefix (`64:ff9b::/96`) IPv6 addresses are
    classified as the embedded IPv4 address; an IP-literal hostname goes through the same normalization.
  - Refuse if any address is: IPv4 0/8, 10/8, 100.64/10, 127/8, 169.254/16, 172.16/12, 192.0.0/24, 192.168/16,
    198.18/15, 224/4, 240/4, 255.255.255.255; IPv6 ::, ::1, fc00::/7, fe80::/10, ff00::/8, and the cloud metadata
    addresses.
  - Pick one checked address and record it in the hire record (`pinnedAddress`). **Every** MCP request of the hire
    (initialization and all later tool calls) uses an HTTP agent whose `lookup` returns only that address (no
    re-resolution, so no rebinding); TLS SNI and `Host` are the hostname and the certificate is validated for it.
  - No redirects (`redirect: "error"`), response ≤ 256 KiB, 15 s timeout per request.
  - Tests assert the actual socket destination address, not just the classifier (AT-11).
- Sponsor policy on `/hire` [N-5]: names on the live service's sponsor allowlist (configuration) are executed with
  team funds; any other valid name is resolved and shown, then `not_sponsored`.

## 9. Worker service (`agents/worker-service/`)

- MCP server, Streamable HTTP, task state in its own data directory (single owner lock); Host/Origin checks as in
  `live/src/mcp.ts`.
- Configuration: identity key file (0600), its configured ENS names and endpoint, model credential via the SDK's
  environment (never read or printed by this code), brain kind, limits. No Router address, token, payment credential
  or funding key exists in its environment [K-7].
- Per task, persisted (fsync) before answering: the accept input and the signed acceptance, `sha256(taskSecret)`, the
  seq counter and each published `{seq, apiId}`, each supplied result, and the signed final result.
- Tool semantics [K-5]: `accept_task` with an already-stored task id → the stored acceptance if the input is
  identical, else `task_conflict`; `next_action` re-returns the current unsupplied request until it is supplied;
  `supply_result` for a supplied seq → `ok` if identical, else `supply_conflict`; for an unknown or future seq →
  `seq_unknown`; `get_result` → `waiting` until done, then the persisted signed result, unchanged, every time.
- After a restart the brain is not resumed mid-thought (there is no durable brain continuation). Rule: a task with
  an unsupplied published request keeps re-publishing it through `next_action`; when R supplies it, W persists the
  supplied result (so R's resend is acknowledged as identical), then immediately persists and signs the fixed
  restart answer ("The worker restarted and could not finish the task.", no claims) over the full supplied
  transcript, and `next_action` returns `done`. A task whose brain was running with nothing pending gets the same
  fixed answer at once. So R always reaches a signed result, and every result it supplied is in the signed
  transcript.
- The brain runs `runAgent`'s loop with a `CallPort` instead of files: `callApi(apiId)` → publish `{seq, apiId}` for
  `next_action` → await `supply_result(seq)` (bounded wait) → return the supplied text (or the refusal) to the brain.
- Limits: tasks open ≤ 4, per task turns ≤ `maxCalls + 3`, wall time ≤ the acceptance expiry + mandate expiry, tokens
  bounded by the brain configuration.
- The no-call worker [K-8] is the same service with brain `memory-only` and its own key and name (or, if cut, a local
  worker kind).

`agents/worker/src/agent.ts` gets the `CallPort` abstraction (`callApi(apiId) → CallOutcome`); its file-based port is
the existing code path, so the local worker is unchanged.

## 10. `/hire` page (live service)

- New route and page in the live service (`live/src/hire.ts`, mounted in `live/src/server.ts`). The sponsored
  requester is an R running the toolkit code (hire orchestrator, witness transport, safe fetch) with the team key
  against the witness origin — over its public URL, the same path a user's R takes. Its orchestration runs outside
  the shared scheduler (4.5).
- Inputs: an ENS name (pre-filled with the sponsored worker's name), two permitted APIs from the catalogue, fixed
  ceilings. Admission through the existing budget and rate limits; one hire at a time.
- Shows, from R's records only: resolution snapshot, acceptance check, each request and policy decision, each
  execution state, the two payment legs with transaction links, the per-call verdicts with their `proofCheck`, the
  signed answer and its check, quote matches, ledger spending, and the non-claims of requirements section 6
  including the plaintext disclosure and the common-operator disclosure [H-3].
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

### D1-A: existing demo host (default while D1 is open)

1. Gateway deployed in the live service with admission off (`WITNESS_ENABLED=0`); live demo unchanged.
2. Dedicated witness principal(s) on the demo host's Router; witness data directory; shared scheduler.
3. Remote-R tests from the owner's laptop through an SSH tunnel to the gateway port: AT-1, AT-2, AT-3 (named real
   cases), AT-5 (S process restart), AT-9.
4. DNS `witness.subethalabs.com` → demo host, Caddy site block (or, alternatively, a narrowly scoped
   `router.subethalabs.com/witness/v1/*` reverse proxy from the Router host's Caddy to the demo host; the response
   then comes from a separate Router instance, stated in `GET /v1/witness` and in the README).
5. Enable for the owner's R, then `/hire` sponsored traffic.
6. Rollback: admission off (new `POST`s refused at step 6 of 4.2), slots refused; started executions drain; the
   hostname or path stays routed for authenticated `GET` and idempotent `POST` retrieval until the retention period
   ends; store and journals kept; no old payment journal is restored.

### D1-B: resized Router host

Linux/arm64 image with the lab binary, native libraries and SRS; Router binary hash and proxy capability configured;
private profiles and private work directory; process-inspection utilities; host resized to about 4 vCPU / 8 GiB
(AWS cost); the executor in the Router container or in a sidecar sharing its network namespace (an ordinary bridge
sidecar cannot reach the container's 127.0.0.1); one proof at a time; regression of every existing Router route
before enabling. Estimated 6–10 infrastructure hours on top of the application work; highest blast radius.

The application code is identical on both branches; only the `Scheduler` binding, origin and configuration differ.

## 13. File ownership lanes

One owner per file. Interfaces and formats live in `packages/protocol/src/witness.ts` (lane A) and are frozen in T1;
each lane writes its own implementations and stubs against them. A lane that needs a change to a frozen interface
asks the author.

| Lane | Owns (only this lane edits) | Reads / imports |
|---|---|---|
| **A — Author** | `packages/protocol/src/witness.ts`, `packages/protocol/src/index.ts`, `packages/protocol/src/types.ts` (non-claims text, verdict types), `specs/witness-*.md`, integration tests `tests/integration/witness-*.test.ts` | everything |
| **I — Infrastructure** | `witness/src/**` (gateway, store, scheduler, executor runner, router-facts), `live/src/main.ts`, `live/src/service.ts` (scheduler adapter only), `live/DEPLOY.md`, deployment files, `tests/witness/**`; Router-repo branch for T3b | protocol, `packages/runtime` |
| **R — Requester** | `agents/requester/src/{plan-call,verify,verdict,ledger,task-verdict,router,transport-local,transport-witness,hire,audit}.ts`, `agents/requester/src/crypto/**` (D2-B), `agents/requester-mcp/**`, `packages/router-client/**`, `packages/toolkit/**`, `package.json`, `package-lock.json`, `tests/requester-remote/**` | protocol, identity |
| **W — Worker and ENS** | `packages/identity/**` (ens, sign, safe-fetch), `agents/worker-service/**`, `agents/worker/src/{agent,brains}.ts`, `tests/identity/**`, `tests/worker-service/**` | protocol |
| **U — Page and docs** (after the schema freeze) | `live/src/server.ts`, `live/src/hire.ts`, live page assets, `README.md`, `docs/**`, `specs/README.md`, `specs/reviews/README.md`, `tests/hire-page/**` | everything |

A lane that needs a dependency added asks lane R (owner of `package.json` and the lockfile); W's `viem` dependency is
added by R in T4a. Ownership transfers, if any, are recorded in the tasks document's execution record before the
receiving lane edits the file. `agents/worker/src/work.ts` stays unchanged (the executor runner copies its mechanics).

## 14. To confirm in T1

| # | Question | If the answer is no | Gates the freeze |
|---|---|---|---|
| C1 | Does the caller-authorized `GET /v1/purchases/{id}` projection expose payer address, verifier address, intent bytes, issued header, deadlines? | 4.3 (b): caller-authorized lookup first, then a loopback-only facts read on the witness Router (T3b) | yes |
| C2 | Is `payer-finalize-order` byte-deterministic from intent + issued header, and can S read the issued header? | Fail closed; revise the design (e.g. the facts read returns the exact final order the Router can build) before T2 | yes |
| C3 | Does the authenticated public projection expose the attested `bundleSha256` after verification? (both modes) | Router change adding it to that public authenticated read (T3b); Q-5 cannot be met until then | yes |
| C4 | Does `decideVerdict` require a worker work result for a verified call? | Answered by review 1: no; nothing to do | — |
| C5 | Can `executor-session` / `executor-prove` run in a tmpfs work directory, and can prove be re-run from saved session output? | No re-prove: `session_done` / `proving` → `failed{interrupted}` on restart | yes |
| C6 | Does the demo host's Router accept per-requester principals for outside users, or only the shared judge principal? | Shared principal for admission only; binding rests on owner key + payer signature (already the design) | no |
| C7 | viem ENS reads by block hash (or number + hash re-check) with CCIP-Read off on Sepolia's Universal Resolver | Read the resolver contracts directly at the block | yes |
| C8 | After a lost purchase answer, does the Router return the same hand-over material on an idempotent re-read (same `requestId`, same credential, or an authenticated read)? | The "signed, outcome unknown" state ends `uncertain`, not verified (6.1); no repurchase | no |
| C9 | Is the demo host's live service under systemd (or a supervisor that kills a dead process's whole tree)? | Put the gateway under a systemd unit with `KillMode=control-group` as part of T2c / T10 | yes (for 4.6) |

## 15. Cut line

Follows requirements section 8. In design terms: the second worker name goes first (the no-call worker becomes a
local kind); then the slots endpoint (admission at execution + the added disclosure); then the live catalogue
endpoint (replaced by the static versioned catalogue file served by the gateway, so Q-8 still holds). Sections 4.2,
4.4, 5.2, 5.3, 6.2 (seq state machine) and 7 are never cut.

## 16. Review record

Round 1 (Codex CLI, `gpt-6-astra`, read-only) on draft v1: **REVISE**, 7 must and 13 should; all applied, none
declined.

| Finding | Where applied |
|---|---|
| must: circular task digest | 3 (`HireBinding` / `TaskBody` split), 7.1, test vectors in T1 |
| must: weaker final-order fallback | 4.4 fail closed, `PurchaseFacts.issuedHeader` and `intentB64` required, C2 gates the freeze |
| must: internal facts read could drop the `ownerKey` check | 4.3 (a)/(b): caller-authorized lookup first, indistinguishable 404 |
| must: seq recovery after a crash | 3 `SeqRecord`, 6.2 seq state machine and resume table |
| must: crashed gateway leaves executor children; bundle publication recovery | 4.6 process groups recorded, 4.7 single owner, 5.3 fencing, publication recovery, incomplete creation |
| must: D2-B incompatible with the verdict predicate | 3 `ProofCheck`, 6.3, predicate in `verdict.ts` (lane R) |
| must: IPv4-mapped addresses, guard on every MCP exchange | 8 normalization, pinned address for all requests, socket-destination tests |
| should: idempotent POST blocked by admission checks | 4.2 order (existing record at step 4), 5.2 |
| should: slot binding and capacity atomicity | 4.5 capacity pool, single-use bound slots, recovery re-takes units |
| should: `/hire` deadlock in a serial queue | 4.5 scheduler owns only lab jobs; 10 |
| should: transport drops `WorkResult`; persistence and locks | 6.1 `collect` returns the local result; durable execution request; resume; lock rule; C4 answered |
| should: worker tool idempotency; hash of supplied text | 9 tool semantics and persistence; 6.2 and 7.2 exact supplied text |
| should: audit bypassing caches | 6.5 |
| should: "any byte" vs representation | 6.3 exact-byte digest binding in both modes |
| should: reorganization across pinned reads | 8 block hash or re-check and retry |
| should: retention and rollback boundaries | 4.7 tombstones, 5.3 host reboot, 12 rollback keeps `GET` |
| should: G-1 wording, ledger claims, exactly-once | requirements G-1, sections 5 and 6 |
| should: ownership gaps and schedule | 13 (ledger, task-verdict, types, lockfile), tasks schedule redrawn |
| should: estimates, catalogue contradiction, C3 reachability | tasks totals, D2 asked during T1, 15, 6.3 |
| should: test matrix | requirements section 4 (AT-3 named cases, AT-5 boundaries, AT-5b, AT-6 positive D2-B, AT-7 mutations, AT-11) |

Round 2 (same reviewer) on v1.1: **REVISE**. Of round 1: musts 1, 2, 3, 6, 7 and nine shoulds resolved; musts 4, 5 and
six shoulds partly. Seven musts and three shoulds remained or were new; all applied in v1.2, none declined. The
instructions for this step allowed one re-review, so v1.2 was not reviewed again; its first check is the T1 review.

| Finding (round 2) | Where applied (v1.2) |
|---|---|
| must: spawn window before the pid is recorded; descendants of an exited leader | 4.6 containment before execution (`KillMode=control-group`, deterministic per-execution scope written before spawn), 5.3 step 1, C9, AT-5 |
| must: admission not one transaction (signature consumed early; loser sees a directory without a record) | 4.2 per-payment mutex over steps 4–12, used-signature set removed (purchase latch), single-file atomic publication, ticket returned on failure |
| must: persisted-but-unsent execution request | 4.2 `404 execution_not_found` as authoritative, 5.2 and 6.1 re-`POST` of the same request, re-signed if expired |
| must: purchase recovery assumed artifacts | 6.1 changed write order in `plan-call` and the resume table per state, C8, AT-5 |
| must: duplicate seq hit the ordering check | 6.2 known seq first, counter rules |
| must: worker continuation after a restart; R's supply payload not persisted | 3 `supplying` state, 6.2 step 6, 9 restart rule |
| must: D2-A had no Router digest source | 6.3 both modes compare with the attested digest, C3 for both modes, T3b |
| should: slot binding not checkable; scheduler `full` after reservation | 4.3 `profileId` / `requestId` in facts, 4.2 step 11, 4.5 ticket contract |
| should: schedule dependency and D2-B budget | tasks: T4a0 adds `viem` first, elapsed vs person-hours, explicit D2-B scope reduction and transfer |
| should: tests for the remaining windows | requirements AT-5, AT-5b, AT-7 |
