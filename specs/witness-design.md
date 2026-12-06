# Witness (design c): design

Status: v1.3, 2026-12-05. Implements [`witness-requirements.md`](witness-requirements.md) (ids in brackets refer to
it). Tasks and lanes: [`witness-tasks.md`](witness-tasks.md). v1.1 and v1.2 apply the two independent review rounds
(section 16). Nothing here is built yet. Points that had to be confirmed against the Router, the lab or the host before
the interfaces freeze are collected in section 14 and were task T1; v1.3 records the answers (section 14.1, "T1
findings") and the design changes they forced (4.3, 4.4, 4.6, 5.3, 6.1, 6.3, 7.3, 8, 12).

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
| Router + Verifier | S | Pre-existing; T1 found missing facts (C1), so the witness Router gains a loopback-only facts read and records the inbound payer (T3b, section 4.3) | Same public private-purchase API R uses today, unchanged |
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
  bundle?:                                                                     // only when state = bundle_ready
    | { kept: true; sha256: string; bytes: number; b64: string }               // <= 256 KiB
    | { kept: false; sha256: string; bytes: number; evictedAtMs: number };     // tombstone after retention (4.7)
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
10. Final order: the gateway takes it from S's own purchase state (section 4.4); its sha256 must equal
    `finalOrderSha256` (`409 final_order_mismatch`). Not available (no facts read, a missing fact such as the payer,
    or the Router's checks in 4.4 fail) → `503 final_order_unavailable` (fail closed). A purchase whose facts carry no
    recorded payer (bought before the T3b Router change) is refused at step 9 with the same code, never matched
    against anything else.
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
  paymentId: string; status: string;            // public status: "awaiting_session", "attesting", "delivered_private", ...
  orderId: string; intentSha256: string; headerSha256: string;
  finalOrderB64?: string;                        // the exact final-order bytes the Router started its Verifier with
                                                 // (compact form, 4.4); contains the bearer header; never logged;
                                                 // only while status = awaiting_session
  target: { host: string; port: 443; path: string; method: "GET" };
  tlsMode: "proxy" | "mpc";
  verifierAddress: string;                       // loopback address served for this purchase (journal, handed-over row)
  payer?: string;                                // inbound EIP-3009 `from`; absent for purchases made before T3b
  profileId: string; requestId: string;          // of the quote, for slot binding (4.5)
  attest?: { bundleSha256: string; result: "delivered_private" | "unknown" };   // public projection (C3)
  deadlines: { credentialExpiresAt: number; sessionBy: number };
}
interface RouterFactsPort { purchase(paymentId: string, caller: { principalId: string; token: string; ownerKey: string }): Promise<PurchaseFacts | "not_found"> }
```

**Ownership is never weakened by the adapter.** T1 answered C1 "no" (14.1), so the implementation is (b); (a) alone
is not enough:

- (a) The Router's existing caller-authorized `GET /v1/purchases/{id}` (caller's principal, token, `ownerKey`). Its
  projection carries `status`, `private.intentSha256`, `private.headerSha256`, `private.deadlines`,
  `private.attest` and (proxy mode only) `private.tls`, but not the order id, intent bytes, issued header, target,
  Verifier address, payer, profile id or request id.
- (b) **Used.** The caller-authorized lookup (a) first — its success is the ownership check — and only then a
  **loopback-only facts read** on the witness Router (`GET /internal/v1/private/purchases/{id}/facts`, bound to
  127.0.0.1, operator principal) for the fields (a) lacks. Alternatively the internal route itself takes the caller's
  principal, token and `ownerKey` and applies the Router's own purchase-read authorization. In both forms an unknown
  and an unauthorized purchase give the same answer. Built in the Router repository on its own branch with its own
  review (T3b); the public Router API does not change. T3b has two parts:
  1. **Record the inbound payer.** The Router does not journal the EIP-3009 `from` of a private purchase today (only
     the settle transaction and the authorization nonce). T3b adds it to the purchase's settle row, taken from the
     authorization the Router verified and settled (the x402 standard entry already records a `payer` the same way
     for its bound credential). Purchases made before the change have no payer and are refused (4.2 step 9).
  2. **The facts read**: every field of `PurchaseFacts` from the journal, plus `finalOrderB64` read from the
     Router's own per-purchase work directory (4.4), only while the purchase is `awaiting_session`.

### 4.4 The final order (fail closed)

Today R runs `payer-finalize-order --intent --payment-header-file` and hands the result to the worker. T1 (C2)
found: the lab's output is byte-deterministic but **pretty-printed**, while the Router builds the same order as
**compact** JSON in the same key order, writes those bytes to its per-purchase work directory and starts its
Verifier with them; the compact re-serialization of the lab's output equals the Router's bytes exactly, and the
lab's own order digest (the one the Verifier record names) is taken over the same compact form. The Router does not
journal the header value (only its sha256); the value exists on S only in that work-directory file (and, briefly,
in memory for the purchase answer).

**Canonical final-order bytes** (frozen in T1, with a test vector): the compact JSON of the final order, keys in the
lab's struct order (`order_id`, `payer_pk{x,y}`, `curve`, `target{host,port,path}`, `request{framing, method,
content_type, body_len, body_commitment_hex, executor_header, max_executor_value_len, payment_header{name,value}}`),
integers as integers, no whitespace. `finalOrderSha256` is the sha256 of these bytes.

- **R** (D2-A) computes them as `JSON.stringify(JSON.parse(<lab output>))` — key order preserved — and asserts that
  the result parses back to the same object; D2-B builds them directly in TS. R keeps using the lab's own output file
  for `payer-decrypt`, unchanged.
- **S** never derives the order from request bytes and never from fields alone: the T3b facts read returns the
  bytes the Router started its Verifier with, after the Router itself checked that the header value in them hashes to
  the journalled `headerSha256` and that the bytes equal its own derivation from the journalled intent and that
  header. The gateway then compares the sha256 with R's `finalOrderSha256`, parses the bytes and checks `order_id` and
  `target` against `PurchaseFacts`, and executes **exactly those bytes** (they are also what the Verifier holds).
- No facts read, the file gone (Router restarted, attest finished, purchase no longer `awaiting_session`), or either
  Router check failing → `final_order_unavailable`; there is no field-comparison fallback. The bytes are a bearer
  secret: never logged, never written to the execution record, written only into the per-execution directory (0600)
  and removed with it (4.6).
- **Session start** (every queued execution, fresh or recovered): the record keeps only `finalOrderSha256`. When
  the scheduler runs the job, the gateway re-reads the facts (the loopback read; ownership was settled at admission),
  requires status `awaiting_session`, `sessionBy` ≥ `MIN_SESSION_MS` away and the same sha256, writes the bytes into
  the per-execution directory, then writes `started` (fsync), then spawns. Any of these failing → terminal
  `failed{admission: final_order_unavailable}` (or `expired`), no session. The bytes held at admission (step 10) are
  dropped after the comparison.
- These canonical bytes are **not** the "canonical JSON" of section 7 (sorted keys): the final order keeps the lab's
  struct order, because that is what the Router, the Verifier record and the lab hash.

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

**Containment established before execution** (no unprotected spawn window; revised by T1, C9): on D1-A the gateway
runs inside the live service, which is already a systemd unit (`proof-of-call-live`, `KillMode=mixed`,
`Restart=on-failure`). Every executor the gateway starts stays **inside that unit's control group**. When the main
process dies, systemd kills every remaining process of the control group (with `mixed`, SIGTERM goes to the main
process only and SIGKILL to everything left once it has gone, or at `TimeoutStopSec`) and does not start the unit again
until the group is empty; whether or not a child's pid was recorded does not matter. `mixed` is kept (not
`control-group`): an ordinary stop then lets the gateway drain started executions, as the live service already does
for its own runs. Recovery (5.3) therefore only ever runs in a fresh unit with no child of the previous instance
alive, and it checks that before anything else (5.3 step 1).

v1.2's per-execution transient scopes (`systemd-run --scope`) are **removed**: a transient scope is a separate unit,
so it would move the executor out of the gateway's control group and out of the kill above, and the service user
(no new privileges, read-only control groups) cannot create one. Instead, as the live service's tools already do,
each execution's lab process is started by a small supervisor that leads its own process group and ends only when
that group is empty; stopping one execution is SIGKILL to that group and a confirmation that it is empty. That handle
is needed only while the gateway that started it is alive; after a gateway death the unit-level kill covers it.
Unit settings added in T2c/T10 (and in `live/DEPLOY.md`): `LimitCORE=0`; the witness data directory in
`ReadWritePaths=`; the per-execution directories under `RuntimeDirectory=proof-of-call-witness` (tmpfs under `/run`,
mode 0700) with `RuntimeDirectoryPreserve=restart`, so the directory survives an automatic restart (re-prove, 5.3)
and is cleared on an explicit stop and on reboot; `PrivateTmp=yes` alone would be disk, not tmpfs.

Runner details (lab behaviour confirmed in T1, C5): each execution gets a fresh directory; `executor-session` is given
`--executor-dir <exec>/executor`, which must not exist yet (the lab refuses to reuse a private directory), the final
order file, the Verifier address, host, port and path (which the lab checks against the order), `--trust mozilla`,
the TLS mode and `--timeout-secs` from `sessionBy`; no shell, minimal environment, `RLIMIT_CORE` 0. **No raw lab
output is persisted**: the runner does not use `packages/runtime/src/lab.ts`'s log files (they keep full stdout and
stderr); it keeps the exit code, the duration and a fixed failure class chosen by an allowlist of known error
prefixes, and discards everything else; a test runs a fixture session whose payload and header carry marker strings
and asserts the markers appear in no file outside the per-execution directory and in no log. The session leaves `private/secret.json` (0600; the plaintext payload) and public session metadata;
`executor-prove` reads only that and the order file, needs no network (it needs the SRS file, read-only, outside the
directory) and writes `bundle.json` without a temp file or rename, refusing to overwrite. So the gateway treats
`bundle.json` as complete only when prove exited 0, then writes it to the store (temp, fsync, rename, fsync dir)
together with its sha256, then moves the record to `bundle_ready`, then removes the per-execution directory
(including `private/secret.json` and the final-order file). Removal also happens on every failure path [X-8].

### 4.7 Execution store, ownership and retention

- Layout: `<data>/executions/<sha256(paymentId)>.json` (record, published atomically), and
  `<data>/bundles/<sha256(paymentId)>.json` + `.sha256` (ciphertext bundle and its digest).
- **Single owner**: the gateway takes `<data>/owner.lock` by exclusive creation; the lock names the pid and the boot
  id. Under systemd (the only supported placement, 4.6) a crash followed by `Restart=on-failure` must recover without
  an operator, so the gateway may take over an existing lock **only** when 5.3 step 1's containment check passes
  (its control group holds only itself, so the named process is gone) and the named pid is not alive or the boot id
  differs; the takeover is logged. Otherwise (the check fails, or the named pid is alive) it stays in admission-off
  mode and reports; an operator then stops the unit (which clears the runtime directory, so retained plaintext goes
  with it) and removes the lock. The restart test of T10 (AT-5, S process restart) covers the automatic path.
- Retention: a terminal record's bundle may be evicted after 7 days or when bundles exceed 500 MB (oldest terminal
  first); the record stays as a **tombstone** (state, digests, `bundle: { kept: false, ... }`) for at least 90 days, so the replay
  latch outlives the bundle. Non-terminal records are never evicted. Stated in `GET /v1/witness`.
  (Amended 2026-12-06 (coordinator decision): the 90 days are a minimum, not a maximum. No maximum is promised in
  this increment, and the witness evicts no record today: execution records (tombstones included), the Verifier
  front's session records and the worker-executor grant records are all kept. Grant records hold the payer's and the
  grantee's addresses. The description's `retention` object is exactly `{ bundleDays: 7, bundleMaxBytes: 524288000,
  recordDays: 90, recordMinDays: 90, recordsEvicted: false, nonTerminalRecordsEvicted: false }` at every stage of
  every mode: `bundleDays` and `bundleMaxBytes` are enforced bounds; `recordDays` is kept unchanged for older readers
  and means the same minimum as `recordMinDays`; `recordsEvicted: false` says no record is deleted. Members are only
  added, so the 0.1.2 reader, which does not read `retention`, is unaffected.)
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

On start, before admitting anything (step 1 comes first; `owner.lock` is taken right after it, by the rule of 4.7):

1. **Confirm containment** (4.6): no process of the previous gateway instance is alive. The gateway reads its own
   control group (`/proc/self/cgroup`) and that group's `cgroup.procs` (readable with read-only control groups): it
   must list only the current service process. Any other pid, or a group that cannot be read, → stay in
   admission-off mode and report; no recovery action and no cleanup.
2. Remove `*.json.tmp` files of unpublished records (the admission never reached step 12: nothing was started, no
   ticket is held, and R's retry after `404 execution_not_found` admits it again).
3. Per record:

| Found state | Action |
|---|---|
| `admitted` | Re-take a capacity unit; re-queue if `sessionBy` is still ≥ `MIN_SESSION_MS` away, else `expired`. The final order is not in the record (bearer); it is re-acquired before the session as for every queued execution (4.4, "Session start") |
| `started` | `failed{interrupted}` — the session may have used the credential; never re-run against the provider [X-4] |
| `session_done` / `proving` with a complete `bundle.json` whose sha256 equals `bundle.sha256` | `bundle_ready` (publication recovery; no re-prove) |
| `session_done` / `proving`, no complete bundle, saved session output complete (process restart; runtime directory kept) | Re-take a capacity unit (like `admitted`, before any new admission) and enqueue the re-prove through the shared scheduler; when it runs: remove any partial `bundle.json` in the executor directory (the lab refuses to overwrite), then run `executor-prove` only (no network; C5: prove reads only the saved session secret and the order file kept in the execution's directory). The new bundle differs from any lost one (fresh ephemeral key and IV); allowed because no bundle was published. Then as 4.6. No proof ever runs outside the scheduler |
| `session_done` / `proving`, session output missing (host reboot or an explicit stop cleared the runtime directory) | `failed{interrupted}` |
| `bundle_ready`, `failed`, `expired` | Keep |

4. Remove every per-execution temporary directory not belonging to a re-queued or re-proving record.

Tickets: every non-terminal record holds exactly one ticket (re-taken above); the transition into any terminal state
(`bundle_ready`, `failed`, `expired`) releases it, on every path, in the same step that publishes the state.

A paid execution can therefore end `failed` without a bundle; R records the call as not verified and nothing is
refunded (disclosed before signing).

## 6. Requester changes

### 6.1 Execution transport (replaces the local hand-off)

```ts
interface ExecutionTransport {
  /** Before the quote. Local transport: always ok. */
  reserve(input: { profileId: string; requestId: string }): Promise<{ ok: true; slotId?: string } | { ok: false; reason: string; retryAfterMs?: number }>;
  /** After finalize. Starts (or re-finds) the one execution of this purchase. Never throws on ambiguity: returns "unknown". */
  start(call: CallRecord, ctx: { ownerKey: string; finalOrder: Buffer; idempotencyKey: string; slotId?: string;
                                local?: LocalHandoffInput }):   // local transport only; never sent over HTTP
    Promise<{ outcome: "started" | "exists" | "unknown" } | { outcome: "refused"; reason: string }>;
  /** Waits (bounded by returnBundleBy) and returns the bundle bytes (and, local transport only, the worker's result). */
  collect(call: CallRecord, ctx: { ownerKey: string }):
    Promise<{ bundle: Buffer; bundleSha256: string; result?: WorkResult } | { earlyReason: "no_bundle" | "execution_failed" | "execution_unreachable"; detail?: string; result?: WorkResult }>;
}
/** What today's hand-off package needs beyond CallRecord. Persisted by plan-call as calls/<n>/local-handoff.json (0600). */
interface LocalHandoffInput { verifierAddress: string; deadlines: { credentialExpiresAt: number; sessionBy: number; returnBundleBy: number } }
```

- `LocalHandoffTransport`: today's behaviour — `start` writes the hand-off package (`plan-call` step 8 moved here
  verbatim) from `ctx.local`; `collect` is `readWorkerOutput`, returning the worker's `WorkResult` so the existing
  deliverable and reference checks of `decideVerdict` keep working. All existing tests keep passing through it. The
  Verifier address comes only in the purchase answer (C8), so `plan-call` writes `local-handoff.json` (fsync) with the
  other hand-over artifacts before `call_purchase awaiting_session` (write order below); a resume reads it from there.
  The witness transport ignores it.
- `WitnessTransport`: HTTP client of section 4. `start` builds the 7.3 text from R's own call record and signs it with
  the funding key via the same signer module as `signInbound` (key read at signing time only). `collect` polls `GET`
  with backoff until `bundle_ready`, `failed`, `expired` or `returnBundleBy`, and checks that sha256 of the returned
  bytes equals `view.bundle.sha256`. There is no worker `WorkResult` in the witness flow; `decideVerdict` already
  accepts an absent result (C4, answered by the review), so nothing is synthesized.
- `plan-call`: steps 1–7 unchanged, except that with the witness transport the quote's `requestId` carries 128 random
  bits instead of 32: the witness principal is shared (C6) and the Router keys quotes by principal and request id
  (a reused id gets `request_id_conflict` or the earlier quote). Before step 3 it calls `transport.reserve`; step 8
  becomes `transport.start`, and step 7 also stores `finalOrderSha256` over the canonical bytes of 4.4.
- **Durable execution request** (`calls/<n>/execution.json`, 0600): `{ transport, witnessOrigin, idempotencyKey,
  slotId?, text, signature, expiresAtMs, lastView?, lastState, updatedAt }`, written (fsync) **before** the request
  is sent and updated after each answer. New ledger event `call_execution { callNumber, outcome, idempotencyKey }`
  with outcome `requested` (before sending) and `started` / `exists` / `unknown` / `refused` (after).
- **Write order in `plan-call` (changed)**: on an `awaiting_session` purchase answer, R first writes the payment
  header file, `release.json`, `local-handoff.json` and `call.json` with the deadlines (each fsynced), and only then
  appends `call_purchase awaiting_session`. Finalize follows, then `execution.json`.
- **Finalize is published atomically**: `payer-finalize-order` writes to a staging path (`order_final.staging.json`,
  removed first if present, since the lab refuses to overwrite); R checks the lab exited 0, parses the file, checks
  `order_id` and target against the call, computes the canonical bytes and `finalOrderSha256` (4.4), then renames the
  staging file to `order_final.json` (fsync file and directory) and writes `finalOrderSha256` into `call.json`. Only
  `order_final.json` counts as "final order present"; a staging file found on resume is removed and finalize re-run.
- **Resume procedure** (on R start, per call; the purchase is never repeated in any state):

| Ledger and files found | State | Action |
|---|---|---|
| `call_reserved`, no `call_signed` | reservation only | Nothing was signed: append `call_purchase not_signed (interrupted)`; the reservation stays counted (existing rule); the call ends not verified |
| `call_signed`, no `call_purchase` | signed, outcome unknown | Read `GET /v1/purchases/{paymentId}` with the stored `ownerKey` and append `call_purchase uncertain` with the status seen; the call ends not verified, payment uncertain. The Router offers no re-read of the hand-over material (C8: the header and Verifier address are returned once, in the first purchase answer; a repeated purchase returns only the status), so the call cannot continue, and it is never bought again |
| `call_purchase awaiting_session`, artifacts present, no `order_final.json` | confirmed, not finalized | Remove any staging file; re-run finalize locally from the saved intent and header (deterministic, no network) and publish it as above |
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
- `CallRecord` gains `finalOrderSha256?: string` (set when finalize is published) and `execution?: { transport:
  "local" | "witness"; idempotencyKey: string; witnessOrigin?: string }`.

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
  both modes by the digest binding, against the digest fixed at attest time [Q-5]. T1 (C3) confirmed the projection
  already carries it: `private.attest = { bundleSha256, result, reason? }` in `GET /v1/purchases/{id}` (principal
  and `ownerKey`), and in the attest answer. Because the Router also records `attest` with `result: "unknown"` when
  verification fails, R requires all of: projection `status = "delivered_private"`, `private.attest.result =
  "delivered_private"`, and `private.attest.bundleSha256` = sha256 of the bytes it attested and decrypts; anything
  else → `not verified: router_bundle_unbound`. No Router change is needed for this.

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
reuse for the same purchase only finds the one execution record (4.2 steps 4 and 9; there is no separate
used-signature set). `final order sha256` is over the canonical bytes of 4.4.

## 8. ENS resolver (`packages/identity/src/ens.ts`, ported)

- Client: viem public client on Sepolia (`createPublicClient({ ..., ccipRead: false })`); RPC from configuration
  (`ENS_RPC_URL`), Universal Resolver from viem's chain definition unless overridden. **CCIP-Read disabled**: a name
  needing offchain data is refused (`ens_offchain_unsupported`) [N-2]. With `ccipRead: false`, viem does not follow
  an `OffchainLookup` revert and the read throws (it is not one of the resolver errors viem maps to `null`), so the
  resolver classifies a thrown error whose revert data starts with the `OffchainLookup` selector `0x556f1830` as
  `ens_offchain_unsupported`, viem's `null` (no resolver, resolver error) as `ens_name_not_found`, and any other
  error as `ens_unreachable`.
- Pinned reads (T1, C7): viem's ENS actions (`getEnsAddress`, `getEnsText`) accept a `blockNumber` but not a block
  hash. So: read the latest block once → number and hash; read the address and the texts `agent-context`,
  `agent-endpoint[mcp]`, `agent-endpoint[web]` with that `blockNumber`; then re-read the hash of that block number;
  a changed hash (reorganization) restarts the whole resolution once, then `ens_unstable`. The snapshot records
  number and hash. (Hash pinning through a raw `call` with `blockHash` to the Universal Resolver is possible but
  not needed.) First step of T5a: one real read against Sepolia with CCIP-Read off for the D3 name (or, before D3,
  any onchain Sepolia name); if the Universal Resolver does not answer an onchain name without an offchain lookup,
  T5a reads the registry's resolver and then `addr` / `text` from that resolver directly at the pinned block number
  (the design's fallback), with the same refusals.
- Refusals (fixed codes, nothing written to the mandate): `ens_name_invalid` (ENSIP-15 normalization fails),
  `ens_unreachable`, `ens_unstable`, `ens_name_not_found` (no or zero address), `ens_no_agent_context`,
  `ens_no_mcp_endpoint`, `ens_endpoint_not_https`, `ens_offchain_unsupported`, `ens_wrong_chain` (the RPC's
  `eth_chainId` is not Sepolia 11155111: a mis-set `ENS_RPC_URL` never yields a snapshot recorded as Sepolia; added
  after the PR #7 final review). `agent-endpoint[web]` is optional (the prototype required it).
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

`agents/worker/src/agent.ts` gets the `CallPort` abstraction; its file-based port is the existing code path, so the
local worker is unchanged. Frozen contract (in `witness.ts`; `CallOutcome` is today's type, unchanged):

```ts
type CallOutcome =
  | { ok: true; callNumber: number; apiId: string; responseText: string }   // responseText = the exact supplied text
  | { ok: false; reason: string; callNumber?: number };                      // refusal or failure code
interface CallPort {
  /** One call per invocation, strictly one at a time; resolves when R supplies the result for that seq, or with
   *  { ok: false, reason: "supply_timeout" } after the bounded wait. Never throws. */
  callApi(apiId: string): Promise<CallOutcome>;
}
```

The worker service maps a `SupplyResultInput` to it: `verified` → `ok: true` with `text`; `not_verified`, `refused`,
`failed` → `ok: false` with `reason` (and `callNumber` when present).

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

Recovery (5.3) relies on the gateway running in a systemd unit of its own control group (4.6). D1-A has that. D1-B
must provide the same: the gateway (and the executors it starts) in a dedicated systemd unit on the host, or in a
container whose own init gives the same guarantee (the whole group killed before a restart, and a group the gateway
can read that holds only itself). Until that is designed, D1-B is unsupported for the witness, not just a
configuration change.

### D1-A: existing demo host (default while D1 is open)

1. Gateway deployed in the live service with admission off (`WITNESS_ENABLED=0`); live demo unchanged; unit
   settings of 4.6 (`LimitCORE=0`, data directory in `ReadWritePaths=`, `RuntimeDirectory=` with
   `RuntimeDirectoryPreserve=restart`); `KillMode=mixed` kept.
2. The witness Router runs the T3b build (facts read on loopback, payer recorded). Running a Router branch build on
   the demo host before that branch is merged is the owner's call (tasks, human-sensitive steps). One shared,
   published witness principal (C6: principals are a static operator-set map, so outside users cannot get their
   own); witness data directory; shared scheduler.
2a. **Router routes on the witness origin.** The demo host's Router listens on loopback only today, so a remote R
   cannot reach it. The witness origin therefore also routes, to the witness Router, exactly the routes R uses:
   `POST /v1/private/quotes`, `POST /v1/private/purchases`, `POST /v1/private/purchases/{id}/attest`,
   `GET /v1/private/purchases/{id}/record`, `GET /v1/purchases/{id}` (and `GET /v1/routes` if the catalogue reads
   it); never `/internal/...`. Until DNS and Caddy are decided (D1), the owner's R reaches them through the same SSH
   tunnel as the gateway.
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

The application code is identical on both branches; the `Scheduler` binding, origin and configuration differ, and
D1-B additionally needs the containment boundary described at the top of this section.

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

## 14. Confirmed in T1

| # | Question | If the answer is no (as planned in v1.2) | Gates the freeze | T1 answer (14.1) |
|---|---|---|---|---|
| C1 | Does the caller-authorized `GET /v1/purchases/{id}` projection expose payer address, verifier address, intent bytes, issued header, deadlines? | 4.3 (b): caller-authorized lookup first, then a loopback-only facts read on the witness Router (T3b) | yes | **No** (deadlines and digests only) → resolved: 4.3 (b), T3b required, plus payer recording |
| C2 | Is `payer-finalize-order` byte-deterministic from intent + issued header, and can S read the issued header? | Fail closed; revise the design (e.g. the facts read returns the exact final order the Router can build) before T2 | yes | **Partly**: deterministic, but pretty bytes ≠ the Router's compact bytes; S has the header only in the Router's work directory → resolved: canonical compact bytes, final order from the T3b facts read (4.4) |
| C3 | Does the authenticated public projection expose the attested `bundleSha256` after verification? (both modes) | Router change adding it to that public authenticated read (T3b); Q-5 cannot be met until then | yes | **Yes** → resolved: no Router change; R also checks `attest.result` and status (6.3) |
| C4 | Does `decideVerdict` require a worker work result for a verified call? | Answered by review 1: no; nothing to do | — | No (review 1) |
| C5 | Can `executor-session` / `executor-prove` run in a tmpfs work directory, and can prove be re-run from saved session output? | No re-prove: `session_done` / `proving` → `failed{interrupted}` on restart | yes | **Yes** (from the lab's behaviour; the run on the Linux host is a T2c test) → resolved: re-prove kept with partial-bundle removal (5.3) |
| C6 | Does the demo host's Router accept per-requester principals for outside users, or only the shared judge principal? | Shared principal for admission only; binding rests on owner key + payer signature (already the design) | no | **No** → as planned; plus 128-bit request ids (6.1) and the Router routes on the witness origin (12) |
| C7 | viem ENS reads by block hash (or number + hash re-check) with CCIP-Read off on Sepolia's Universal Resolver | Read the resolver contracts directly at the block | yes | **Partly**: by number + hash re-check, not by hash; `ccipRead: false` exists → resolved: 8; one live read is T5a's first step, fallback specified |
| C8 | After a lost purchase answer, does the Router return the same hand-over material on an idempotent re-read (same `requestId`, same credential, or an authenticated read)? | The "signed, outcome unknown" state ends `uncertain`, not verified (6.1); no repurchase | no | **No** → as planned (6.1) |
| C9 | Is the demo host's live service under systemd (or a supervisor that kills a dead process's whole tree)? | Put the gateway under a systemd unit with `KillMode=control-group` as part of T2c / T10 | yes (for 4.6) | **Yes** (`KillMode=mixed`) → resolved: unit cgroup kill kept, per-execution transient scopes removed (4.6, 5.3) |

### 14.1 T1 findings

Read-only investigation on 2026-12-05. Router: the public `subetha-router` repository at commit `6393ef7` (paths
below are in that repository). Lab: the zkTLS lab's `delivery` binary, the build at lab commit `2e51fbb` (the one the
demo host's Linux build was made from), described by behaviour only (the lab is private). This repository: the
`live/` service and `live/DEPLOY.md`; demo-host deployment notes kept outside the repository (no secrets). Nothing
was deployed, logged into or changed; the only thing run was the C2 experiment with fixture inputs.

**C1 — No.** `GET /v1/purchases/{id}` (`src/http/app.ts:400-413`) returns `projectionBody`
(`src/http/projection.ts:297-349`), whose private part is `privateProjectionOf` (`src/core/orchestrator.ts:209-262`):
`intentSha256`, `headerSha256`, `outbound`, the Verifier record summary, `proof`, `deadlines` (`credentialExpiresAt`,
`sessionBy`, `attestBy`), `artifacts`, `attest`, and `tls` (proxy mode only). It has no order id, no intent bytes, no
issued header, no target, no Verifier address, no profile or request id, and no payer. The journal has most of them
(`IntentPrivate`, `src/core/intent.ts:202-244`: `intentB64`, `orderId`, `target`, `handover.verifierAddress`;
`intentB64` is marked as never projected), but **not the inbound payer**: the settle row keeps only the transaction
and the authorization nonce (`src/core/store.ts:621-626`); only the x402 standard entry's bound credential records a
`payer` (`src/core/store.ts:636-640`). Read authorization is principal match plus `ownerKey` hash
(`src/core/orchestrator.ts:1699-1713`). *Consequence:* 4.3 (b) is the implementation and T3b is required; T3b also
journals the payer; purchases without it are refused (4.2 steps 9 and 10).

**C2 — Partly.** The Router itself builds the final order: `finalOrderOf` / `finalOrderBytesOf`
(`src/private/intent.ts:297-319`, compact `JSON.stringify` in the lab's struct order), writes the bytes 0600 to its
per-purchase work directory and starts its Verifier with them (`src/core/private.ts:666-690`). The header value is not
journalled — the release row and the release document carry only its sha256 (`src/core/private.ts:656`,
`src/private/release.ts:31-41`); it exists on S in that work-directory file, which the Router reads back at attest
(`src/core/private.ts:1147-1159`) and removes on stop and after attest, and in memory for the one purchase answer.
Lab behaviour: `payer-finalize-order` writes the order **pretty-printed** and refuses to overwrite; the lab's own
order digest (the one the Verifier record names) is over the **compact** serialization. Experiment (fixture intent
built with the Router's own `envelopeBytesOf`, fixture header, two runs of the binary): both runs byte-identical
(sha256 `d0db1125…`, 721 bytes, pretty); the Router's `finalOrderBytesOf` on the same input differs (`9b482a9a…`, 592
bytes, compact); `JSON.stringify(JSON.parse(<lab output>))` equals the Router's bytes exactly. *Consequence:* 4.4
rewritten — canonical compact bytes define `finalOrderSha256` (test vector frozen in T1); S takes the bytes the Router
started its Verifier with through the T3b facts read, with the Router checking them against `headerSha256` and its
own derivation; fail closed otherwise. The bytes the gateway executes are then exactly the Verifier's.

**C3 — Yes.** `PrivateProjection.attest = { bundleSha256, result, reason? }` (`src/core/orchestrator.ts:217`,
filled at `:225-262`), served to the owner by `GET /v1/purchases/{id}` and in the attest answer
(`src/http/app.ts:581-605`). A failed verification is also recorded with its `bundleSha256` and `result: "unknown"`
(`src/core/private.ts:1058`); a repeated attest of the same digest is idempotent (`src/core/private.ts:978`); the
public status for a verified purchase is `delivered_private` (`src/core/intent.ts:62`). *Consequence:* no Router
change for Q-5; R requires status, `attest.result` and digest together (6.3).

**C4** — unchanged: answered by review 1 (no).

**C5 — Yes, from the lab's behaviour.** `executor-session` works in the directory it is given, creates its private
subdirectory itself and refuses an existing one, checks host, port and path against the order, and leaves
`private/secret.json` (0600, the plaintext payload and blinder) plus public session metadata; it uses ordinary file
operations only. `executor-prove` reads only the order and `private/secret.json`, uses no network (the SRS file comes
from `DELIVERY_SRS_DAT`), draws a fresh ephemeral key and IV each run, and writes `bundle.json` in place (no temp
file) without overwriting. So a re-prove from saved session output works if any partial `bundle.json` is removed
first, and yields a different bundle. Not run here: proving needs the SRS file, which is not on this machine and was
not downloaded; T2c runs session and prove in the runtime directory on the demo host and once re-runs prove. The
demo host's Linux build measured about 18 s per proof and under 1 GB peak (deployment notes). *Consequence:* 4.6
runner details and the 5.3 re-prove row.

**C6 — No.** Principals are a static map from the Router's `ROUTER_PRINCIPAL_TOKENS` setting
(`src/config.ts:1647-1667`, `:2080`), checked by `authenticate` (`src/http/auth.ts:40-63`); there is no
self-service. The demo host's Router listens on loopback only (deployment notes), so outside users reach it only
through a route on the witness origin. Quotes are idempotent per principal and request id
(`src/core/private.ts:435`, `src/core/dynamic.ts:575-579`). *Consequence:* as planned — the published shared witness
principal is admission and rate limit only; ownership is `ownerKey` plus the payer signature. Added: 128-bit request
ids for the witness transport (6.1) and the Router routes on the witness origin (12, step 2a).

**C7 — Partly.** In viem 2.58.8 (the version of the ENS prototype), `GetEnsAddressParameters` picks only
`blockNumber` and `blockTag` from the contract-read parameters (`getEnsAddress.d.ts:18`); a raw `call` does accept
`blockHash` with `requireCanonical`. `ccipRead: false` is a client option, and `call` follows an `OffchainLookup`
revert only when it is not `false`. `getEnsAddress` maps only the resolver's null errors (`ResolverNotFound`,
`ResolverError`, …) to `null` and rethrows anything else. *Consequence:* section 8 — number plus hash re-check, the
error classification, and a first live read in T5a with the direct-resolver fallback already specified. Not run here
(no network read was needed to settle the design).

**C8 — No.** The hand-over (header, Verifier address, release, deadlines) is kept in memory and taken once
(`src/core/private.ts:718`, `:1328-1332`; `src/core/orchestrator.ts:1755-1757`); the purchase endpoint returns it
only with that first `awaiting_session` answer (`src/http/app.ts:567-569`); a repeated purchase of the same quote
returns only the current status (`src/core/dynamic.ts:578-579`); the authenticated reads give digests and deadlines
only (C1), and `GET .../record` returns the release (which holds the header's sha256, not the header) only after the
session. *Consequence:* as planned — "signed, outcome unknown" ends `uncertain`, never repurchased (6.1).

**C9 — Yes.** The demo host runs `proof-of-call-live` (and the Router) as systemd units; the live unit uses
`KillMode=mixed`, `Restart=on-failure` (`live/DEPLOY.md` "A systemd unit"; deployment notes), and its tools already
run under a supervisor that leads a process group and ends only when it is empty (`live/DEPLOY.md`, "Known gaps").
*Consequence:* the unit-level control-group kill already gives containment; v1.2's per-execution transient scopes
are removed because a scope would move the executor out of that control group (4.6); recovery checks the unit's
`cgroup.procs` (5.3 step 1); tmpfs comes from `RuntimeDirectory=` with `RuntimeDirectoryPreserve=restart` (4.6).

**Freeze readiness.** Every gate (C1, C2, C3, C5, C7, C9) has an answer and a design consequence, and review round 3's
findings are applied (section 16). What remains for the freeze is T1 part 2: write `packages/protocol/src/witness.ts`
with the completed types and executable test vectors (signing texts, canonical JSON, canonical final-order bytes).
Open items that do not block the freeze: the T3b Router branch and its deployment to the witness Router (owner's
call before merge), the live ENS read (T5a), the Linux runtime-directory and re-prove run (T2c), and D1–D4.

### 14.2 T1 part 2 notes

`packages/protocol/src/witness.ts` freezes the formats of sections 3, 4.3–4.5, 6.1, 7 and 9, with test vectors in
`tests/witness-protocol.test.ts`. Where the design left a point open, the stricter reading was implemented:

- **Strings in signing texts** are visible ASCII without spaces (every value is checked by its own pattern, then the
  line builder refuses anything else), so no value can add or break a line. Addresses are strict EIP-55 (the string
  must equal its own EIP-55 representation); the package carries its own Keccak-256 for the check. Signatures are 65-byte
  lowercase hex with `v` 27/28 and low `s`.
- **ENS name**: only the ASCII subset that ENSIP-15 leaves unchanged (lowercase `a-z0-9-` labels, no `--` in
  positions 3–4, `.eth`); a non-ASCII name is refused as `ens_name_invalid`, not normalized by the protocol package.
  `ensBlock` is a decimal string without leading zeros.
- **Origins**: the witness origin is a serialized origin (`new URL(x).origin === x`): `https://`, or `http://` on a
  loopback host only (the SSH tunnel of T7, tests). The sponsored requester id is `sponsored:<https origin>`.
- **Identifiers**: `paymentId` uses the existing id pattern (`[A-Za-z0-9._-]{1,64}`; the Router issues UUIDs);
  `idempotencyKey` and `nonce` 32 lowercase hex; `taskSecret` 64; `slotId` `[A-Za-z0-9_-]{16,64}`; the witness
  transport's quote request id is `dlg-<taskId>-<n>-<32 hex>` (128 random bits, 6.1) and slot requests require it.
  `maxCalls` ≤ 16 and seq ≤ 20 (`maxCalls + 4`).
- **Final order (4.4)**: only the GET framing `phase5-get-public-v1` with its fixed empty fields (X-9; the Router also
  knows a POST framing); payment header name `PAYMENT-SIGNATURE` or `Authorization`, value printable ASCII without
  leading or trailing space, at most 16 KiB (input bytes up to twice that plus 8 KiB, so a fully escaped header still
  round-trips). S's form (`exact`) accepts only bytes equal to the canonical bytes. R's
  form (`lab`) applies the design's `JSON.stringify(JSON.parse(output))` and, in addition, requires the lab output with
  insignificant whitespace removed to equal the canonical bytes, which refuses duplicate keys, another key order and
  other number or string representations that `JSON.parse` would silently accept. A BOM is refused.
- **Canonical JSON (7)** also refuses `-0`, lone surrogates, sparse arrays and non-plain objects.
- **Supply payloads**: `text` and `textSha256` come together and the digest must match; `verified` needs
  `callNumber` and `text` and has no `reason`; `not_verified` needs `callNumber` and `reason`; `refused` and `failed`
  need `reason`. The 7.2 supplied list must be in strictly increasing seq order (no sorting, no duplicates).
- **Supplied text (6.2)**: `suppliedTextOf` is `responseTextOf`'s rule made surrogate-safe (the 2,000-unit cut never
  splits a surrogate pair; lone surrogates become spaces), because the strict text check refuses lone surrogates and
  `responseTextOf` can leave one at the cut. The witness flow (T6) uses `suppliedTextOf`; the local flow's
  `responseTextOf` is unchanged.
- **Execution view**: `failure` exactly when `failed` or `expired`; `expired` always and only with stage `deadline`;
  `bundle` exactly when `bundle_ready`; a kept bundle's base64 must be canonical standard base64, decode to `bytes`
  bytes and hash to `sha256`. R's collect check also binds the view to the payment id, idempotency key, final-order
  digest and witness origin it sent.
- **Execution request parse failures** all answer the fixed `bad_request` (4.2 step 1); the detail is for tests only.
- **Layering**: `packages/protocol` does not import from `agents/`, so `ExecutionTransport` is generic over
  `ExecutionCallRef`, the fields of lane R's `CallRecord` a transport reads (`CallRecord` satisfies it), and
  `CallOutcome` is declared structurally identical to `agents/worker/src/agent.ts`'s (unchanged).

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

Round 3 (same reviewer, task T1) on the T1 findings and the full specs: **REVISE**, 6 must and 4 should; C1, C3, C4,
C6, C7 and C8 judged `ok`; the ownership-plus-payer construction and the Router-derived final-order binding judged
sound. All applied in v1.3, none declined; not re-reviewed (the next check is the review of T1 part 2, the protocol
file with frozen vectors).

| Finding (round 3) | Where applied (v1.3) |
|---|---|
| must: local transport loses the Verifier address | 6.1 `LocalHandoffInput`, `local-handoff.json` in the write order, `ctx.local` |
| must: `admitted` recovery has no final-order source | 4.4 "Session start" (re-acquire and re-check before every session, terminal failure otherwise), 5.3 `admitted` row |
| must: finalize recovery trusts file existence | 6.1 staging file and atomic publication, resume row; requirements AT-5 |
| must: recovered proving bypasses the scheduler | 5.3 re-prove row takes a ticket and runs through the scheduler; ticket release on every terminal transition |
| must: frozen formats incomplete | 3 `ExecutionView.bundle` kept / evicted union; 9 `CallPort` and `CallOutcome` contract; 6.1 `CallRecord.finalOrderSha256`; 4.4 final-order bytes distinguished from section 7's canonical JSON |
| must: D2-B removes mandatory real tests | tasks: mandatory real runs kept; D2-B needs an owner decision revising requirements section 4 |
| should: `owner.lock` vs automatic restart | 4.7 takeover only after the containment check and a dead pid / new boot; operator path otherwise |
| should: D1-B containment | 12 preface: D1-B needs an equivalent boundary, unsupported until designed |
| should: schedule with the T4d transfer | tasks: T7 starts at 17.0 (lane I), T3b dependency explicit |
| should: body-free lab logs | 4.6 no raw lab output persisted, allowlisted failure class, marker test |

Round 4 (same reviewer, T1 part 2) on `packages/protocol/src/witness.ts` and its vectors: **REVISE**, 1 must, 1
should, 1 nit; all applied (14.2), none declined; not re-reviewed.

| Finding (round 4) | Where applied |
|---|---|
| must: `responseTextOf` can split a surrogate pair at the cut, which the strict supply parser refuses | `suppliedTextOf` (surrogate-safe), boundary regression test, 14.2 |
| should: a permitted 16 KiB header of `"` or `\` escapes past the final-order size guard | `MAX_FINAL_ORDER_BYTES` = 2 × 16 KiB + 8 KiB; round-trip tests with maximal escaped headers |
| nit: "all-lowercase address refused" inaccurate | wording in code and 14.2; known-answer test for an all-lowercase EIP-55 address |
