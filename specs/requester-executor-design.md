# Requester-executor mode and zUSDC inbound: design

Status: **Phase 2: design. Draft; opens for its review when Phase 1 has passed its review. Gate: independent review;
no owner confirmation required for this increment (owner instruction, 2026-12-05).** Implements
[`requester-executor-requirements.md`](requester-executor-requirements.md) (ids in brackets refer to it: M-, F-, E-,
C-, O-, D-, T-, A-, Z-). Sections 1–13 are the requester-executor mode; section 14 is zUSDC inbound. Revision 2
follows the requirements' revision 2 (phase 1 review): no downgrade (section 7, RT-25), bounded authentication (4.2
step 2, RT-24), stages of availability (sections 7, 11; RT-26), combinations (RT-27), fuller zUSDC disclosures
(14.6), bounded buffering (4.3), core dumps off (5.3). Revision 3 follows the requirements' revision 3: the
acceptance exception and the published allow-list (section 7), restricted executions and the unrestricted zUSDC
purchase with its bounds (14.4, 14.8), the view read not cut-able, the 100 ms / 1 s forwarding bounds (4.3). Tasks: [`requester-executor-tasks.md`](requester-executor-tasks.md) (Phase 3 draft). Index and
review history: [`requester-executor.md`](requester-executor.md). 2026-12-05. Nothing here is built or enabled; an
uncommitted draft of the protocol file exists from a step that started early and is reconciled with this design in
the execution phase (section 13).

"witness 4.2" etc. refer to [`witness-design.md`](witness-design.md). Router facts were read in the Router checkout
at `origin/main` `ec61dc6` (paths marked *Router:*); this repository at `d3c3b02`. Names of the two modes:
`witness-executor` (today) and `requester-executor` (new).

## 1. Sequence of one call

```
R (toolkit)                         witness host S                                   provider P
| keygen, quote, checkQuote, reserve, sign, purchase, finalize        (unchanged, plan-call steps 1-7)
| [execution.json: idempotencyKey = session nonce; forwarder listens 127.0.0.1:<p>]
| [gated supervisor started; its identity persisted (fsync); binary NOT started]        (E-5)
| [sign the 3.1 text; persist; state attach_sent (fsync)]             <- R latch (E-4)
|-- GET /v1/verifier-sessions/{pid}  Upgrade ---> Caddy --> front: auth (4.2 steps 1-11b)
|                                                 [session record "attaching" (fsync)]  <- the claim (F-4)
|                                                 [re-check: signature, deadlines, client alive]
|                                                 front --TCP--> 127.0.0.1:<verifier port>  (the one accept)
|<------------- 101 Switching Protocols ---------|
| [deadlines re-checked; state released (fsync)] gate opened: the supervisor starts
|   delivery executor-session --verifier-addr 127.0.0.1:<p> --tls-mode proxy
|   executor <-> forwarder <== TLS 443 ==> Caddy <-> front <-> Verifier ---- TLS 1.2 ----> P
| session exit 0, output complete, group empty; stream closes; [state session_done]
| fresh gated supervisor: delivery executor-prove (local, no network) -> bundle; publish; remove run dir
|-- POST /v1/private/purchases/{pid}/attest, GET status, GET record   (unchanged, verify.ts)
| payer-decrypt (verifies the proof) -> verdict, ledger
```

## 2. Private-purchase steps: who does what

| Step | witness-executor today | requester-executor | Evidence (today) |
|---|---|---|---|
| `payer-keygen`, intent | R | R | `agents/requester/src/plan-call.ts:168-179` |
| `private_quote`, mandate check, ledger reservation | R | R | `plan-call.ts:193-246` |
| Sign inbound, `private_purchase` (header, release, Verifier address returned once) | R | R | `plan-call.ts:260-295` |
| `payer-finalize-order` | R | R | `plan-call.ts:318-344` |
| Final order for the session | S reads the Router's own bytes (facts) | R's own `order_final.json` | `witness/src/gateway.ts:701`, `witness/src/executor.ts:122-135` |
| **`executor-session`** | **S** (gateway's executor runner) | **R**, through forwarder and front | `executor.ts:122` |
| **`executor-prove`** | **S** | **R** | `executor.ts:141` |
| Bundle transfer | S → R by `GET /v1/executions/{id}` | none (local file) | `agents/requester/src/transport-witness.ts:319` |
| `private_attest`, status, `private_record` | R | R | `agents/requester/src/verify.ts:237-277` |
| `payer-decrypt` with `--intent`, `--release` | R | R | `verify.ts:280-294` |

`POST /v1/execution-slots` and `POST /v1/executions` are not called in the new mode (no proof runs on S, so no
scheduler ticket). The Router bounds concurrent sessions itself (`maxConcurrentSessions` 2, *Router:*
`src/config.ts:331`; it appears to refuse before the inbound settle, *Router:* `src/core/dynamic.ts:654` — one line
read, **not traced**). **No Router change**: the Verifier is spawned per purchase on `127.0.0.1:0` after settle and
issuance (*Router:* `src/core/private.ts:696-730`, `src/private/verifier.ts:449`), accepts exactly one connection and
refuses a non-loopback peer (*Router:* `zktls/runner/src/main.rs:514-520`); its address is in the facts the gateway
already reads (`witness/src/router-facts.ts:78`, `:110`; *Router:* `src/core/private.ts:1234`). The front connects
from the same host, as the gateway's executor does today. The Router's own requirements listed "exposing the
Verifier … a tunnel or a public listener, and its authentication" as out of scope for v1 (*Router:*
`docs/zktls-router-requirements.md:196`); this front is that tunnel, built outside the Router.

## 3. Formats and wire contract (`packages/protocol/src/verifier-session.ts`) [F-2, F-9]

Every rule here has a byte-exact vector (RT-1). A front and a reader that follow this section always agree; where
the early protocol draft was stricter than the first spec, each restriction is decided in 3.5.

### 3.1 Signing text 7.4

EIP-191, the rules of witness section 7; built by R from its own call record, rebuilt by the gateway from the
request fields and its own origin:

```
SubEtha witness - verifier session v1
witness: <witness origin>
payment: <paymentId>
order: <orderId>
intent sha256: <hex>
final order sha256: <hex>
nonce: <32 hex>
expires: <ms since epoch>
```

The first line differs from 7.3's (`SubEtha witness - execute v1`), so an execution signature cannot attach a
session and the reverse. `nonce` is the call's `idempotencyKey` from `execution.json` (chosen once, persisted before
anything is sent). `expires` is at most 120 s ahead (`MAX_SESSION_SIGNATURE_AHEAD_MS`). No used-nonce set: the
signature names one purchase and the purchase's claim makes a replay find the one record (witness 4.2 step 9).

### 3.2 Requests

*Attach.* `GET /v1/verifier-sessions/{paymentId}` over HTTP/1.1, no query, no body (`content-length` absent or
`0`, no `transfer-encoding`), with exactly one each of:

| Header | Value |
|---|---|
| `connection` | contains the token `upgrade` (case-insensitive) |
| `upgrade` | exactly `subetha-verifier-stream/1` |
| `x-router-principal`, `authorization`, `x-router-owner-key` | as for `POST /v1/executions` (`[\x21-\x7e]{1,512}`; `Bearer <token>`) |
| `x-subetha-session-request` | base64url (RFC 4648 §5, **no padding**) of the UTF-8 bytes of `canonicalJson(request)` (`packages/protocol/src/witness.ts:428`), at most **1,024 characters** |

```ts
interface VerifierSessionRequest {
  version: "subetha-verifier-session-request-v1";
  paymentId: string; orderId: string; intentSha256: string; finalOrderSha256: string;
  nonce: string;            // 32 lowercase hex
  expiresAtMs: number;      // safe integer > 0
  payerSignature: string;   // EIP-191 over 3.1; 65 bytes lowercase hex, v 27/28, low s (as 7.3)
}
```

Strictness: the header value matches `[A-Za-z0-9_-]{1,1024}` and re-encodes to itself; the decoded bytes are valid
UTF-8 and equal `canonicalJson(JSON.parse(bytes))` byte for byte (no whitespace, no other key order, no duplicate
key); exactly the eight keys; field patterns as 7.3; `request.paymentId` equals the path's. Any of the six headers
above or `host` occurring twice in the raw header list, any violation above, or any byte after the header block →
`400 session_request_invalid`. Another `upgrade` value, or `x-subetha-session-request` without an upgrade →
`426 upgrade_required` with the response header `Upgrade: subetha-verifier-stream/1`.

*View read.* The same path with the three credential headers, **no** `upgrade` and **no**
`x-subetha-session-request`. `200` with the view as the body, or an error of 3.4.

### 3.3 Answers

*Success.* The exact header block `HTTP/1.1 101 Switching Protocols`, `Connection: Upgrade`,
`Upgrade: subetha-verifier-stream/1`, `x-subetha-session-nonce: <nonce>`, then the raw stream. R accepts a `101`
only with all three headers and its own nonce; anything else is `unknown`.

```ts
type VerifierSessionState = "attaching" | "attached" | "closed" | "failed";
type SessionEndReason = "peer_closed" | "verifier_closed" | "idle_timeout" | "deadline" | "byte_cap"   // closed
                      | "verifier_unreachable" | "lapsed_before_dial" | "interrupted" | "internal_error"; // failed
interface VerifierSessionView {
  version: "subetha-verifier-session-view-v1";
  paymentId: string; nonce: string; finalOrderSha256: string; state: VerifierSessionState;
  createdAtMs: number; attachedAtMs?: number; endedAtMs?: number;
  bytes?: { toVerifier: number; fromVerifier: number };
  end?: { reason: SessionEndReason };
  witness: { origin: string; routerRecipient: string };
}
```

JSON answers carry `content-type: application/json; charset=utf-8` and `cache-control: no-store`. An error body is
`{"error":"<code>"}` with exactly these additions: `retryAfterMs` on `429`; `view` on `session_exists`.

### 3.4 Status and error codes

"This attempt" says whether **this request** consumed the purchase's claim. It does **not** say whether a claim
exists: a replay after a successful publication can be refused at step 2 or 3, before the existing record is looked
at. Only the view read answers that (5.2 step 7).

| Status | Code | Raised at (4.2) | This attempt consumed the claim? | What R does |
|---:|---|---|---|---|
| 400 | `session_request_invalid` | 1 | no | terminal (R's request is wrong) |
| 400 | `signature_expired` | 5 | no | attempt-neutral: view read, then perhaps retry, re-signed |
| 401 | `unauthorized` | 1 | no | terminal |
| 403 | `payer_mismatch` | 9 | no | terminal |
| 404 | `purchase_not_found` | 3 | no | terminal |
| 404 | `session_not_found` | view read only | — | **authoritative: no claim exists** |
| 409 | `execution_exists` | 4 | no (an execution holds it) | terminal |
| 409 | `session_exists` (+ `view`) | 4 | no (a session holds it) | terminal; the view says how it ended |
| 409 | `purchase_not_executable`, `deadline_too_close`, `order_mismatch`, `final_order_mismatch` | 7, 8, 10, 11a | no | terminal |
| 409 | `claim_lapsed` | 12b | **yes** | terminal |
| 421 | `host_not_allowed` | 1 (as `witness/src/http.ts:73`) | no | terminal |
| 426 | `upgrade_required` | 1 | no | terminal |
| 429 | `rate_limited`, `no_capacity` (+ `retryAfterMs`) | 2, 11b | no | attempt-neutral: view read, then perhaps retry |
| 502 | `verifier_unreachable` | 12c | **yes** | terminal |
| 503 | `mode_off`, `final_order_unavailable` | 6, 3 / 9 / 10 | no | attempt-neutral: view read, then perhaps retry |
| 500 | `internal` | anywhere | unknown | `unknown`: view read only |

New codes: `session_request_invalid`, `session_not_found`, `session_exists` (also added to `GATEWAY_ERRORS`, for
`POST /v1/executions` step 4), `claim_lapsed`, `upgrade_required`, `verifier_unreachable`, `mode_off`. The others
keep their statuses from `GATEWAY_ERRORS` (`witness.ts:79-97`). R acts only on a known code arriving with its own
status (the rule of `transport-witness.ts:71-76`); anything else is `unknown`.

### 3.5 Decisions on the stricter rules of the early protocol draft

Each is now part of the contract, for the front and for the reader alike.

| Point | Decision |
|---|---|
| `retryAfterMs` | **Adopt.** An integer 1…60,000, present on every `429` and on nothing else. The front always sends it (and `retry-after` in seconds); a `429` without a valid one is `unknown` to R. R waits `min(retryAfterMs, 5,000)` |
| Terminal timestamps | **Adopt.** `endedAtMs` and `end` are present exactly when `state` is `closed` or `failed` |
| State and reason | **Adopt.** `closed` ⇔ one of the five closed reasons, with `attachedAtMs` and `bytes` both present. `failed` ⇔ one of the four failed reasons; `verifier_unreachable` and `lapsed_before_dial` have neither `attachedAtMs` nor `bytes`; `interrupted` and `internal_error` have both or neither (the stream had been attached, or not). `attaching`: none of them. `attached`: `attachedAtMs` only (live byte counts are not exposed) |
| Monotonic times | **Adopt.** `createdAtMs ≤ attachedAtMs ≤ endedAtMs`. The front clamps each new time to at least the previous one, as the gateway does (`gateway.ts:619`, `:629`) |
| Byte counts | **Adopt, with the rule that makes it true.** A count is the number of bytes **forwarded** to the other leg. A chunk that would take a direction past the cap is not forwarded at all; the session ends `byte_cap`. So each count is an integer 0…8,388,608 (`MAX_SESSION_BYTES_EACH_WAY`), never more. A deployment may lower its cap, never raise it |
| Payment id | **Reconciled with the route.** On this route the id pattern is the Caddy matcher's: `[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}` (no leading dot; `live/deploy/witness.Caddyfile` uses the same for executions). The front refuses any other with `400`; R's transport refuses such a call before the quote (`payment_id_unroutable`). The Router issues UUIDs, so nothing real is excluded |
| Bounds before parsing | **Adopt.** The front refuses a request with more than 64 header lines or more than 8 KiB of header bytes before any parsing (`400`). R reads at most 8 KiB and 64 lines of a response head, and at most 16 KiB of a JSON body (`MAX_SESSION_RESPONSE_BYTES`); more is `unknown`. JSON nesting deeper than 8 is refused |
| "Never throws" | **Scoped.** Parsers and decoders never throw for any string, and for any value produced by `JSON.parse`. Behaviour for other objects (getters, proxies) is not part of the contract. Keys `__proto__`, `constructor` and `prototype` are refused and never assigned |

Vectors to freeze in addition to RT-1's list: a deterministic EIP-191 vector (a fixed 3.1 text, its signature and
the recovered address; no private key in the repository); a nesting of depth 9; the three prototype keys; integers
at `2^53 - 1`, `2^53`, `-0`, a negative, a float; each state / reason / timestamp / byte combination allowed and one
of each kind refused; `retryAfterMs` at 0, 1, 60,000, 60,001 and on a non-429; a leading-dot payment id.

## 4. The front [F-1…F-8]

### 4.1 Protocol choice

**HTTP/1.1 Upgrade to a raw stream, through Caddy, on the existing 443 site.** [O-1, RE-1]

| Option | For | Against |
|---|---|---|
| **HTTP/1.1 Upgrade, custom token** (chosen) | No new port, certificate or firewall rule; the admission headers and the per-address limit path already exist; after `101` it is a plain socket on both sides (Node core `http`, no dependency), so backpressure is TCP's own and nothing is reframed | The spike proved it end to end through TLS + a reverse proxy, but with a Node HTTPS proxy standing in: that **Caddy v2.11.9** (the demo host's) passes a non-WebSocket upgrade, flushes at once and does not apply its 10 s read timeouts to the upgraded stream is **not verified** (task B3) |
| WebSocket (binary frames) | Passed the Node-proxy fixture in the spike; Caddy remains unverified for it too, though WebSocket proxying is Caddy's documented, common case. **The fallback if B3 fails** | A framing layer and a dependency (`ws` is only a transitive package here); message boundaries the mux does not need; backpressure bridged by hand |
| Raw TLS port | Simplest wire | New public port, own certificate handling, firewall change, an authentication preamble to invent, outside the Caddy allowlist that today answers 404 to everything else |

### 4.2 Admission

Each failure returns a fixed code and connects nothing. Nothing is durable before step 12a. Steps 4–12c run under
the **same per-`paymentId` mutex** as `POST /v1/executions` (`gateway.ts:821`), inside `WitnessGateway`.

1. Bounds of 3.5; host allowlist; exact path; no query; header shapes; the request header parses strictly. No
   `Upgrade` header → the view read (ownership check, then the view or `404 session_not_found`). Any byte after the
   header block (a non-empty upgrade head) → `400`. From here until `101` is flushed the client socket is not read.
2. **Pre-authentication bounds** [F-6], all published in `GET /v1/witness`, none of which touches session capacity
   or the Verifier: attach rate 12 per minute per address and 60 per minute per principal (view reads share the
   gateway's GET limit); at most 16 attach requests **pending authentication** at once in total, 2 per address and
   8 per principal, counted from here and returned when the request reaches step 12a or is answered; an
   **authentication budget of 15 s** from the end of the header block to step 11b (the facts read has its own 10 s
   timeout, `router-facts.ts:133`), after which the request is answered `503 final_order_unavailable` and its
   pending unit returned. There is no queue: over any bound → `429 rate_limited` at once. The work one
   authentication may cause is fixed: one facts read, one signature recovery, one digest comparison.
3. Ownership through the facts read with the caller's credentials (`404 purchase_not_found` for unknown and
   unauthorized alike; `router-facts.ts:140-174`). An "owned but not executable" answer of the facts read does not
   stop here: step 4 is still evaluated first (as `gateway.ts:350-353`, `:374`).
4. An execution record exists → `409 execution_exists`; a session record exists → `409 session_exists` with its
   view. (`POST /v1/executions` step 4 answers `409 session_exists` when a session record exists.)
5. Signature not expired, at most 120 s ahead.
6. Mode `on` or `restricted` (`WITNESS_REQUESTER_EXECUTOR`, section 7), gateway ready and not fatal (`503
   mode_off`). In `restricted`, step 9 additionally requires the recovered payer to be on the allow-list
   (`WITNESS_REQUESTER_EXECUTOR_PAYERS`, EIP-55 addresses); any other payer gets the same `503 mode_off` as when the
   mode is off [O-5].
7. Purchase `awaiting_session`, TLS mode `proxy`; `sessionBy` at least `MIN_ATTACH_MS` (15 s) away.
8. `orderId` and `intentSha256` equal the purchase's.
9. Signer of the 3.1 text the gateway builds = the purchase's recorded payer (`403`; no recorded payer →
   `503 final_order_unavailable`, as `gateway.ts:387`).
10. `finalOrderSha256` equals the digest of S's own final order (`gateway.ts:446-455`); unavailable → fail closed.
11. `verifierAddress` from the facts, restricted to `127.0.0.1:<port>` by the parser (`router-facts.ts:50-62`). [F-3]
11a. Deadlines again (authentication awaited the Router): `sessionBy - now` and `credentialExpiresAt - now` at least
    `MIN_DIAL_MS` (10 s), else `409 deadline_too_close`.
11b. **Capacity, atomically**: one synchronous step, no await between check and increment, takes one unit of the
    global pool (`WITNESS_VERIFIER_SESSIONS`, default 2 = the Router's `maxConcurrentSessions`), one of the
    caller address's pool (1) and one of the payer's pool (1); none → `429 no_capacity`. The units belong to this attach and are returned exactly
    once on every exit (refusal after this step, dial failure, a failure while writing `101`, client gone, close,
    timer, error). Capacity is returned; **the claim of 12a never is**.
12a. Publish the session record `attaching` (temp, fsync, rename, fsync directory) — **the claim**.
12b. **After the durable publication, immediately before dialing**: the signature has not expired; the margins of
    11a still hold; the client socket is open and writable. Any failure → the claim is kept, the record becomes
    `failed{lapsed_before_dial}`, **zero accepts are consumed**, answer `409 claim_lapsed` if the client is there.
12c. Dial the Verifier (2 s connect timeout). Failure → `failed{verifier_unreachable}`, `502`. Success → record
    `attached`, write `101`, then pipe.

### 4.3 Stream, limits, records

`socket.pipe` both ways, no other buffering; the stream high-water marks are set so that the front holds **at most
64 KiB per direction** (read side plus write side), and a destination that does not drain pauses its source [F-5];
`setNoDelay(true)` on both legs, so bytes received on one leg are written to the other within 100 ms when the
receiver is not applying backpressure, and a leg's end reaches the other as a full close within 1 s (both measured
in RT-5). **End
or error of either leg destroys the other** (the spike: half-close is not needed, and after a late client drop a FIN
alone left the Verifier waiting for its timeout while a destroyed socket ended it in 0.4 s). Forwarding stops at
`sessionBy` exactly (`deadline`); a separate teardown grace of 5 s only lets both sockets close and the record be
written, and forwards nothing. Nothing but the front may touch the Verifier port: a bare connection to it ends the
session (its one accept).

| Limit | Value | Basis |
|---|---|---|
| Forwarding lifetime | until `sessionBy` (at most 180 s after the purchase); then 5 s teardown | Router session timeout 180 s (*Router:* `src/config.ts:323`); the Verifier stops at `sessionBy` (*Router:* `src/core/private.ts:715`) |
| Deadline margins | S: 15 s at step 7, 10 s at 11a and 12b. R: 25 s before sending the attach, 10 s answer timeout, 10 s again before the gate opens | 25 s ≥ 10 s wait + 10 s release margin + 5 s slack; the credential's minimum lifetime at issue is 40 s (*Router:* `src/config.ts:326`), leaving 15 s for finalize and attach |
| Idle (no byte either way) | 30 s (not lower) | Spike: longest gap 25 ms on loopback, 3.8 s worst case |
| Bytes per direction | 8 MiB (3.5) | Spike: 631 KB / 1.64 MB typical, 1.22 MB / 2.38 MB near maximum; more than 3× the largest. The TLS relay caps (16 KiB / 64 KiB, *Router:* `src/private/proxy.ts:11`) are the Verifier's own |
| Session duration (not a limit) | 0.2 s direct; 0.4 s through TLS + proxy; 6.9 s at 300 ms round trip; 18.6 s at 1 Mbit/s; 23.1 s with both | Spike. **Below about 1 Mbit/s the session can outlast the credential's 40 s minimum lifetime**; R's 25 s margin does not cover that. Documented [C-4, D-1]; no link estimation |
| Header read before upgrade | 10 s | Caddy `read_header` (`live/DEPLOY.md:42`): a slow unauthenticated client is cut off at the proxy and never reaches step 2 |
| Pending authentication; authentication budget | 16 total, 2 per address, 8 per principal; 15 s | Step 2. A valid principal spread over many addresses is held by the per-principal and total bounds, and by the payer and total session pools after authentication |
| Buffering | 64 KiB per direction | [F-5] |
| Signature lifetime | ≤ 120 s | Clock skew and one retry |

Session records: `<data>/sessions/<sha256(paymentId)>.json`, a store of their own (`witness/src/session-store.ts`;
`witness/src/store.ts` is not edited). Never evicted while non-terminal; kept at least as long as tombstones (90
days, witness 4.7) [O-3]. Restart recovery (after witness 5.3 step 1): every `attaching` or `attached` record
becomes `failed{interrupted}`; nothing is re-dialed. The front holds no scheduler ticket and stores no credential.
Logs: record key prefix, state, reason, byte counts, durations [F-7].

The gateway method (interface frozen for the lanes): `attachSession(...)` resolves to either an answer, or
`{ nonce, verifier: net.Socket, sessionBy: number, release(): void, onEnd(reason, bytes): void }` — `sessionBy` is
the forwarding deadline; `release` returns the capacity units and is idempotent; `onEnd` writes the terminal record
and calls `release` exactly once, also when writing `101` fails.

## 5. Requester transport [E-1…E-11]

Files: `agents/requester/src/transport-requester-executor.ts`, `agents/requester/src/forwarder.ts`,
`packages/runtime/src/gated-supervise.mjs`, `packages/runtime/src/gated-exec.ts`.

### 5.1 `reserve` (before the quote; nothing bought)

The binary's sha256 equals the recorded one and `capabilities` offers proxy mode
(`packages/toolkit/src/delivery.ts:142-197`, `:209`); the SRS file passes its pin; the witness advertises
`requester-executor` by the rule of section 7 (else `mode_unavailable`: never the other mode). No slot is requested. A failure refuses the call before anything is signed [E-3].

### 5.2 `start` (after finalize)

1. Read `execution.json` (written by `plan-call` before `start`, `plan-call.ts:392-406`). Refuse unless
   `credentialExpiresAt - now` and `sessionBy - now` are both at least `MIN_ATTACH_MS_R` (25 s), and the payment id
   is routable (3.5) (`refused: credential_expired` / `session_deadline_passed`; paid, not verified).
2. **Preparation** (repeated in full before every attach attempt): persist `prepared`; create a fresh run directory
   `calls/<n>/executor-run-<token>/` (0700, must not exist; `<token>` is this attempt's supervisor token) with a
   copy of the final order.
3. Start a fresh forwarder; its port is kept in memory only [E-2].
4. **Start a fresh supervisor, gated** (5.3); persist `supervised { pgid, token, bootId, startedAtMs }` (fsync). The
   binary has not been started.
5. Build and sign the 3.1 text (the signer of `transport-witness.ts:212`); persist text, signature, expiry.
6. Increment the durable `attachAttempts` and persist `attach_sent` in one fsynced write — **the latch** [E-4].
   Ledger `call_execution { outcome: "requested" }`. At most `MAX_ATTACH_ATTEMPTS` (3) per call, counted across
   restarts; at the bound the call ends not verified, `attach_attempts_exhausted`.
7. Send the upgrade request (`https.request`, **ALPN `http/1.1` only**, no redirects, 10 s to the header block,
   response bounded as 3.5).
   - A valid `101` (3.3) → persist `attached`; step 8.
   - **Attempt-neutral refusal** (`rate_limited`, `no_capacity`, `mode_off`, `final_order_unavailable`,
     `signature_expired`): it shows only that **this attempt** consumed nothing — an earlier attempt of R's may
     already hold the claim (its `101` lost, or a crash) and this request was refused before the record was looked
     at. So R persists `refused:<code>`, stops the supervisor, confirms its group gone, closes the forwarder,
     removes the run directory, and **reads the session view**:
     - `404 session_not_found` (authoritative: no claim exists) → wait as 3.5, then start again from step 1 with a
       fresh directory, forwarder and supervisor, **the same nonce**, a fresh signature — if the bound of step 6
       and the margins of step 1 allow;
     - a view → a claim exists: terminal, `failed:session_exists` with the view's end reason; never attached again;
     - no usable answer → `unknown`; resolved the same way on resume. (The view read is not cut-able [F-1].)
   - **Terminal, this attempt consumed nothing** (`session_request_invalid`, `unauthorized`, `payer_mismatch`,
     `purchase_not_found`, `purchase_not_executable`, `deadline_too_close`, `order_mismatch`,
     `final_order_mismatch`, `execution_exists`, `session_exists`, `upgrade_required`, `host_not_allowed`):
     `refused:<code>`. Paid, not verified.
   - **Terminal, claim consumed** (`claim_lapsed`, `verifier_unreachable`, and everything after a `101`):
     `failed:<code>`. Paid, not verified, never attached again.
   - Anything else → `unknown`; resolved only by the view read.
   On every outcome but a valid `101` the supervisor is stopped without ever starting the binary.
8. Re-check: `credentialExpiresAt - now` and `sessionBy - now` at least `MIN_RELEASE_MS` (10 s). If not, stop the
   supervisor: `failed:deadline_before_release` (claim consumed; paid, not verified). Otherwise persist `released`
   (fsync) and **open the gate**: the supervisor starts `executor-session --executor-dir … --order … --verifier-addr
   127.0.0.1:<port> --host … --port 443 --path … --trust <call.tls.trust> --timeout-secs … --tls-mode proxy` (the
   arguments of `agents/worker/src/work.ts:200-201`; the toolkit's trust is `mozilla`).
9. **Success requires all three** [E-10]: exit 0; complete output (`private/secret.json` and the order file, the
   rule of `sessionOutputComplete`, `witness/src/executor.ts:137`); the supervisor's group-empty acknowledgement.
   Then persist `session_done` with the sha256 of `private/secret.json` (the commit of the session output).
   **Closure of the stream alone is not a failure.** A non-zero exit, a timeout, incomplete output or a missing
   acknowledgement → `failed:<class>` (fixed classes as `executor.ts:45-53`).

`start` returns `started` after step 9, `refused` or `unknown` otherwise; it does not prove.

### 5.3 Supervisor and containment [E-5]

`gated-supervise.mjs` follows the pattern of `live/src/supervise.mjs` (used by the witness runner through
`nodeExec`, `live/src/steps.ts:137`): the supervisor leads a new process group, reports the tool's exit code and
then `{"group":"empty"|"killed"}` on a status pipe, and exits only when nothing else of the group is left. New here,
because on R no systemd unit kills a dead service's children:

- **Identity.** R draws a random 128-bit `token` per supervisor and passes it in the supervisor's argument list
  (`--id <token>`); the run directory's name carries the same token, so the binary's argument list
  (`--executor-dir …/executor-run-<token>/executor`) carries it too. The recorded identity is `{ pgid, token,
  bootId, startedAtMs }`; `bootId` as `witness/src/containment.ts` `currentBootId` where the platform has one, else
  the system boot time.
- **Gate.** The supervisor first writes `{"ready":{"pgid":…,"token":…}}` and starts nothing; it starts the binary
  only on `go` on its control pipe. A crash of R between spawn, identity persistence and release leaves a
  supervisor that never ran the binary.
- **Parent death.** End-of-file on the control pipe: before the gate the supervisor exits; after it, SIGTERM then
  SIGKILL to its whole group, itself included.
- **Core dumps off** [E-3, E-6]. Node cannot set a resource limit itself, so the supervisor starts the binary as
  `/bin/sh -c 'ulimit -c 0 && exec "$@"' sh <file> <args…>`: the script is this fixed literal, the binary and its
  arguments are positional parameters and are never interpolated into it, and `exec` replaces the shell so the
  group holds the binary, not a shell. A test asserts the limit from inside a child (RT-8a). **Not verified** on
  macOS and Linux yet; a platform where it cannot be shown is unsupported for this mode. Deletion of the run
  directory is unlinking, not secure erasure; memory and swap are outside the rule.
- **Recovery check** (resume step 0, and before any prove attempt, read or deletion). From `ps -A -o
  pid=,pgid=,command=`, for the recorded identity:
  - a different `bootId` → **empty**;
  - no process in group `pgid` and no process whose arguments contain the token → **empty**;
  - the leader (pid = `pgid`) alive with the token in its arguments → SIGKILL to the group, re-list until empty
    (5 s) → **empty**, else **ambiguous**;
  - every member of the group carries the token → SIGKILL to those pids, re-list → **empty**, else **ambiguous**;
  - anything else (a member without the token; a token-bearing process in another group; the listing fails) →
    **ambiguous**.
  **Ambiguous identity causes `cleanup_unconfirmed`; a group is never signalled solely because its members predate
  R.**
- **No confirmation, no cleanup.** On `cleanup_unconfirmed`: the call ends `failed:cleanup_unconfirmed`; nothing
  further is signalled; nothing under `executor-run-*/` is read as final or deleted; no further paid call starts in
  this data directory; it is reported (as `onCleanupFailure` on the witness, `executor.ts:38-39`).

### 5.4 Prove (`collect`) [E-6]

If no published bundle exists and the committed session output is complete, R runs `executor-prove`. **Each attempt
uses a fresh gated supervisor** (the session's has exited), in this order:

1. Confirm the previously recorded group (session or earlier prove) empty.
2. Start the supervisor, gated, with a fresh token and the arguments `executor-prove --executor-dir
   …/executor-run-<proveToken>/executor --order …/executor-run-<proveToken>/order_final.json`.
3. Persist, in one fsynced write, the incremented `prove.attempts` and the supervisor's identity.
4. **Token propagation.** The retained directory still carries the previous token, so R renames it to
   `executor-run-<proveToken>/` (rename, fsync of the parent) and records `runDirToken` (fsync). The gate is still
   closed, so nothing has run under the old name. Recovery looks for the directory under the recorded
   `runDirToken` and under the recorded prove token, and accepts exactly one of them.
5. Remove a partial `bundle.json` (the lab refuses to overwrite); open the gate.
6. Exit 0 and the group-empty acknowledgement → publish `calls/<n>/bundle.local.json` (temp, fsync, rename, fsync
   directory — the rename is the commit), record its sha256 and `bundle_ready`, remove the run directory.

Bounded: at most `MAX_PROVE_ATTEMPTS` (2) in total, across restarts, and only before `returnBundleBy`; then, once
the group is confirmed empty, the output is removed and the call ends not verified (`prove_failed` /
`attest_deadline_passed`). One prove at a time per data directory.

### 5.5 Resume (R restart; the purchase is never repeated)

Witness 6.1's rows up to "finalized" are unchanged. **Step 0, every state: the recovery check of 5.3** for every
recorded identity. Then, by `execution.json` session state ("removed" = after step 0, never on `cleanup_unconfirmed`;
`executor-run/` stands for the attempt's `executor-run-<token>/`, and earlier attempts' directories follow the same
rule):

| State found | `executor-run/` | Action |
|---|---|---|
| none, `prepared`, `supervised` (never sent) | removed | Start again from step 1 if the margins hold; else not verified, `session_deadline_passed` |
| `attach_sent`, `unknown`, `refused:<attempt-neutral code>` | removed | Read the view. `404 session_not_found` → start again from step 1 with the same nonce, under the bound of step 6. Any view, or an ambiguous answer → not verified, `session_interrupted`; never attached again |
| `refused:<terminal code>`, `failed:*` | removed | Terminal: not verified with that reason; nothing is sent |
| `attached`, `released` | removed | Not verified, `session_interrupted`. The provider may have been paid: never re-run |
| `session_done`, `secret.json` present with the recorded sha256, no published bundle | **retained** | Prove again within 5.4's bound; a `bundle.local.json.tmp` is removed first |
| `session_done`, output missing or digest differs | removed | Not verified, `session_output_missing` |
| `bundle.local.json` present, no digest recorded | removed | Record its sha256 and `bundle_ready`; `verify` |
| `bundle_ready` | removed if present | `verify` |
| `call_verdict` present | removed if present | Nothing |

### 5.6 Verification and the old transport

- `verify.ts`: the bundle binding for this transport is "sha256 of the published local bundle = the Router's
  attested `bundleSha256`, status and attest result `delivered_private`" (the witness branch's rule,
  `verify.ts:257-263`, with the locally recorded digest in place of the gateway's). Attest, record, decrypt and
  `decideVerdict` are unchanged [E-7].
- *(cut-able, RE-8)* Before the run directory is removed, R records the sha256 of the session's payload; the verdict
  requires it to equal the sha256 of the response `payer-decrypt` returns (`session_response_mismatch` otherwise).
- **`agents/requester/src/transport-witness.ts`** [E-11]: `session_exists` (409) is not in `TERMINAL_REFUSALS`
  (`transport-witness.ts:83`) today, so the old transport would treat it as transient and could `POST` again after
  an execution-view `404`. The server's claim prevents a second execution, but the client must not retry an
  irrevocable refusal. Change: add `session_exists` to `TERMINAL_REFUSALS`; a resume regression test (RT-23). The
  requester lane owns this file.

## 6. Records, verdict, audit [E-6, E-7, E-8]

| Record | Change |
|---|---|
| `call.json` `execution.transport`; `execution.json` `transport` | New value `"requester-executor"` (`plan-call.ts:53`, `transport-local.ts:33`, `:46`) |
| `execution.json` | New optional `session: { state, attachAttempts, supervisor?: { pgid, token, bootId, startedAtMs }, runDirToken?, prove?: { attempts, supervisor? }, attachSentAtMs?, attachedAtMs?, releasedAtMs?, secretSha256?, endedReason?, bundleSha256?, sessionResponseSha256?, lastView? }`; `idempotencyKey` doubles as the 3.1 nonce |
| Ledger | `call_execution` events as for the witness transport (`plan-call.ts:419-429`): `requested`, `started`, `refused`, `unknown` |
| `verdict.json` | Shape unchanged. `proofCheck` unchanged (`{ by: "requester", verifiedBundleBeforeDecrypt: true }`). `nonClaims` = `NON_CLAIMS` + the five lines of 8.2 (`callNonClaims` gains the third transport, `packages/protocol/src/types.ts:311`) |
| Task verdict | `taskNonClaims` takes the mode; the ENS and common-operator lines as today |
| Response plaintext | `executor-run-<token>/executor/private/secret.json` during session and prove, and across a restart only as committed `session_done` output within 5.4's bound; `response.bin` kept as today |
| Bearer-containing files | `calls/<n>/payment_header.json` and `calls/<n>/order_final.json` (0600) are written by `plan-call` and **no code removes them today** (`order_final.json` is needed by `payer-decrypt`, `verify.ts:281`, and by the audit, `audit.ts:73`). This mode does not change that: removing the run directory removes only its copy of the final order |
| `poc audit` | For this transport: the saved bundle's sha256 equals `session.bundleSha256` and the Router's attested digest (required, not optional as in today's non-witness branch, `audit.ts:121-122`); the session record is consistent with `call.json`; re-decrypt and compare as today. No gateway view is involved |

## 7. Mode selection and compatibility [C-1…C-5, E-9, F-8]

- **Stages** [O-5]. `WITNESS_REQUESTER_EXECUTOR` = `0` (default), `restricted` or `1`. `GET /v1/witness` gains
  `modes: ["witness-executor", …]` with `"requester-executor"` in it **only at `1`**; `modesRestricted:
  ["requester-executor"]` and `restrictedPayers: [<EIP-55 address>, …]` at `restricted` (the allow-list is
  published: the addresses are public on chain anyway, and a toolkit must be able to refuse before anything is
  bought); `verifierSessions: { path,
  upgrade, maxLifetimeMs, idleMs, maxBytesEachWay, maxBufferedBytes, signatureMaxAheadMs, concurrent: { total,
  perAddress, perPayer }, pending: { total, perAddress, perPrincipal }, authenticationBudgetMs, attachesPerMinute: {
  perAddress, perPrincipal } }` (the published limits of F-6) and the disclosure keys of 8.3. The 0.1.2 toolkit
  reads named fields only (`packages/toolkit/src/witness-client.ts:27-41`), so it keeps working.
- **Setup: no downgrade without consent** [C-1, RD-2, RE-12]. `PocConfig.executionMode?: "witness-executor" |
  "requester-executor"`, and `acceptance?: true`.
  - The witness lists `requester-executor` in `modes` and the machine passes the preflight → setup selects it,
    showing both modes' disclosures and the cost [C-4].
  - Otherwise — `modes` absent, not an array of known strings, without the mode, the description unreadable, or the
    mode only in `modesRestricted` — **setup stops** with the reason. It continues only with `--mode
    witness-executor --acknowledge-executor-plaintext` (interactive: the same choice typed after the text "SubEtha's
    executor will see the request and the response in plaintext" is shown). Non-interactive setup without both
    flags exits non-zero and writes no configuration.
  - **The one exception** [C-1]: `--mode requester-executor --acceptance` selects a mode that is only in
    `modesRestricted`, **and only when the configuration's own payer address is in `restrictedPayers`**; for any
    other address setup refuses the flag ("this address is not on the witness's acceptance list") before writing
    anything. It records `acceptance: true` and is never a default. The same check runs before every paid call
    (below), so a payer removed from the list buys nothing. The front enforces the list whatever a client selects
    (4.2 step 6).
  - A capability failure never rewrites a configuration: setup that stops leaves the existing file byte-identical.
    A configuration without the field keeps `witness-executor` (its user set it up under that mode's disclosures).
- **Run time: never the other mode** [C-2]. `poc mcp` / `poc serve` still start whatever the witness says. Before
  every paid call of a home in `requester-executor` (in `reserve`, before any quote) the transport requires the
  mode in `modes`, or in `modesRestricted` with `acceptance: true` and its own payer in `restrictedPayers`; if it is omitted, malformed, withdrawn or the
  description cannot be read → the call is refused `mode_unavailable`, nothing is quoted or signed, the task's
  `mode.json` and the configuration are untouched, and nothing is executed through `POST /v1/executions`. Recovery,
  verification and audit of existing calls run as specified; a resume row that needs a new attach ends not verified
  (`mode_off`). A `witness-executor` home never attaches a session.
- **Per task home, written once** [E-9]. Root: `agents/requester-mcp/src/core.ts` writes `<home>/mode.json`
  (`{ "version": "subetha-task-mode-v1", "mode": … }`, 0600, fsync) where it writes `mandate.json`
  (`core.ts:510-512`, `:614-617`), from a `modeFor` dependency the toolkit supplies; an existing file is never
  rewritten. Child: `agents/requester/src/child-runner.ts` copies the root's when it creates the child home
  (`child-runner.ts:504-530`; a differing existing file is a `TreeCorruptError`). `transportFor(home)`
  (`packages/toolkit/src/mcp.ts:60`) reads it; a home without it is `witness-executor`. So a call is always verified
  through the transport it was started with (`verify.ts:97-101`).
- Delegated mode [C-5]: child calls go through `transportFor(<child home>)`; `planCall`, `treeReserve` and the
  budget-tree checks are untouched (DB-2). Children run one at a time (DH-6), so one proof at a time on R.
- **`/hire`** [C-3]: the sponsored requester runs on the witness host (`live/src/hire.ts:2450`). In the new mode it
  would run session and proof on that host as SubEtha, which sees the plaintext either way, and the proofs would
  need the shared scheduler. It stays on `witness-executor`; the page states the mode per hire and 8.4's sentence.

## 8. Disclosures: exact strings [D-1…D-5]

### 8.1 Before signing (`REQUESTER_EXECUTOR_DISCLOSURES`, next to `WITNESS_DISCLOSURES`, `plan-call.ts:28-34`)

Lines 1–2 are `DISCLOSURES[0]` and `[1]` unchanged. Lines 3–7:

3. "Proxy TLS mode: SubEtha's Verifier connects to the Provider and relays the encrypted traffic between this
   requester's own TLS client and the Provider; the claim trusts SubEtha and its network path to the Provider. The
   Provider sees SubEtha's address, not yours."
4. "This requester runs the TLS session and the proof on this machine. SubEtha's executor is not used, and the
   execution protocol does not disclose the response body to SubEtha's Verifier or front. The Verifier sees the
   request (request line, Host and the payment header), the status line and the receipt header."
5. "The worker receives nothing during the session. Afterwards this requester supplies it the response of a verified
   call; whoever operates that worker, or the Provider, learns that data. SubEtha learns it if it operates either."
6. "This requester holds the released payment header for this one call. SubEtha's Router issued it and keeps the
   request, including that header, on the witness host; the worker never receives it."
7. "The session cannot be repeated: if the connection to SubEtha's Verifier drops, or this machine stops, after the
   attach was sent, the call ends not verified although the Provider may have been paid. On a very slow connection
   (below about 1 Mbit/s) the session can take longer than the payment credential lasts, with the same result.
   Nothing is refunded."

### 8.2 Non-claims of every verdict in this mode (`REQUESTER_EXECUTOR_NON_CLAIMS`, in place of `WITNESS_NON_CLAIMS`)

- "that the request stayed private from SubEtha: SubEtha's Verifier sees the full request, including its payment
  header, and the status line and receipt header, and the request with that header remains on the witness host; the
  execution protocol does not disclose the response body to the Verifier or the front"
- "that the response stayed private from SubEtha after the call: this requester supplies response data to the
  worker, and SubEtha learns it if it operates that worker or the Provider"
- "that SubEtha learned nothing else about the call: it knows the payer, the amounts, the API, the sizes, the timing
  and the network address this requester connected from"
- `WITNESS_NON_CLAIMS[2]` unchanged (trust in SubEtha as the witness; not a portable or trustless proof)
- "that the worker is run independently of SubEtha, which runs the witness (gateway, Verifier front, Router and
  Verifier)"

### 8.3 `GET /v1/witness` `disclosures` (added keys; existing keys unchanged)

- `requesterExecutor`: "In requester-executor mode the requester runs the TLS client and the proof on its own
  machine, and the executor on the witness host is not used. The witness relays the session between the requester
  and its Verifier. The execution protocol does not disclose the response body to the Verifier or the front. The
  request, including the payment header the witness Router issued, the status line and the receipt header are
  visible to the witness, and the request remains on the witness host. The requester later supplies response data
  to its worker; the witness operator learns that data if it operates that worker or the Provider."
- `sessionOnce`: "A purchase's Verifier accepts one session. A dropped or interrupted session is not repeated; the
  call is then not verified and nothing is refunded."

### 8.4 `/hire` (added to `HIRE_DISCLOSURES`) and README

- `mode`: "This page's sponsored requester uses witness-executor mode: SubEtha's executor runs the TLS client. The
  toolkit also offers requester-executor mode, where your own machine runs it and the execution protocol does not
  disclose the response body to SubEtha. On this page that would change nothing: SubEtha is the requester here and
  operates the demonstration workers, which receive the response."
- README "What this does and does not prove": the "Privacy from SubEtha" bullet is split by mode with the texts
  above, including that SubEtha learns the response when it operates the worker or the provider, and that the
  request with its header stays on the witness host in both modes.
- Stage wording [D-5], one of, for the mode and separately for zUSDC, in the README, the toolkit README and
  `docs/ARCHITECTURE.md`: "not built" / "built and locally tested; not enabled on the public witness" (plus "local
  acceptance incomplete: no Router in the local run" while RT-14 is only partly met) / "in restricted acceptance on
  the public witness; not generally available" / "available on the public witness". The line is changed only by
  the task that records the corresponding evidence.

### 8.5 Forbidden phrases [D-3]

The list of D-3. The test that enforces it (lane D) matches the phrases outside quotation marks and outside the
non-claim lists: a quoted negation or a non-claim naming the phrase is allowed.

## 9. Threats and where they are handled

| Requirement | Mechanism (this document) | Tests |
|---|---|---|
| T-1, T-2, T-3 | 4.2 steps 1–10; 3.1 (origin, payment, expiry in the text); the claim | RT-1, RT-2 |
| T-4 | 4.2 mutex, steps 4 and 12a; `POST /v1/executions` step 4 | RT-4 |
| T-5, T-6 | 4.2 steps 2, 11b; 4.3 timers and caps; Caddy header deadline; the firewall's per-source limit (`live/DEPLOY.md:74-80`) | RT-5, RT-16, RT-24 |
| T-5a | Section 7 (setup stops; run-time refusal; no code path from a `requester-executor` home to `POST /v1/executions`) | RT-25 |
| T-7 | 4.2 step 11; no request field for a target | RT-3 |
| T-8 | 5.2 steps 6–9, 5.5; M-4 | RT-8, RT-9 |
| T-9 | 5.6; verification unchanged | RT-11 |
| T-10 | 5.2 step 3 | RT-7 |
| T-11 | 5.1 | RT-10 |
| T-12 | 5.3, 5.4, 5.5, section 6 | RT-8, RT-8a |
| T-13 | 5.2 step 7 (one origin, WebPKI, no redirects); the signer signs only the 3.1 text | RT-1, RT-13 |
| T-14 | 3.4, 5.2 step 7 (view read before any retry; bound of 3); 5.6 for the old transport | RT-20, RT-22, RT-23 |
| T-15 | 4.2 steps 11a, 12b; 5.2 step 8 | RT-17, RT-21 |
| T-16 | 4.3 logs; 5.3 no stdout or stderr kept | RT-14 (markers), RT-2 |

Capacity abuse of the Router's two session places: a place is taken only by a paid purchase (the attacker pays per
attempt), and attach rate and concurrency are limited per address.

## 10. Test design [A-1…A-5]

Doubles count payments, purchases, **Verifier accepts, bytes delivered to the Verifier and binary starts**
independently of the code under test. "Real" = the deployed witness on testnet.

| Id | Test | Covers | Kind |
|---|---|---|---|
| RT-1 | 3.1 text vectors; each line mutated fails; a 7.3 signature refused as a session request and the reverse. Byte-exact wire vectors: the canonical JSON and its header value; refused encodings (padding, `+` or `/`, a non-canonical final character, whitespace, another key order, a duplicate, extra or missing key, 1,025 characters, invalid UTF-8); path and body `paymentId` differing; each credential header, `upgrade`, `connection`, `host` duplicated; a body or bytes after the header block; another `upgrade` token → `426`; the exact `101` block and R refusing one lacking a header or with another nonce; the view-read request and its `200` body for each state; every error envelope of 3.4; and 3.5's additional vectors | F-2, F-9 | double |
| RT-2 | Unauthenticated, wrong token, wrong `ownerKey`, wrong payer signature, expired signature, another purchase's digests, a differing final-order digest: fixed code, **zero accepts, zero bytes**, no record | F-2, T-1…T-3 | double + real (wrong signature, wrong `ownerKey`) |
| RT-3 | Host/port-like headers or a query: refused; the dial target always equals the facts' address | F-3, T-7 | double |
| RT-4 | Second attach, replayed request, two concurrent attaches, attach after an execution, execution after an attach: one accept in total, `409` for the loser | F-4, M-3, T-4 | double |
| RT-5 | Idle, deadline, byte cap each way (the over-cap chunk is not forwarded; the count never exceeds the cap), a client that never reads (memory flat): closed with the fixed reason | F-5, F-6, T-5, T-6 | double |
| RT-6 | Gateway restart with `attaching` / `attached` records → `failed{interrupted}`, nothing re-dialed; flag off → `503 mode_off`, view read still served | F-4, O-2 | double |
| RT-7 | Forwarder: loopback only (asserted on the listening address), one accept, a second refused, closes on either end | E-2, T-10 | double |
| RT-8 | R killed at each boundary: after `prepared`; after the supervisor is spawned and before its identity is persisted; after `supervised`; before `attach_sent`; after it with and without S having claimed; after `attached`; after `released` with the binary running; after `session_done`; during prove with the prover running; between the prove identity write and the directory rename; between the bundle rename and its digest record; after `bundle_ready`. Each: terminal outcome asserted, no second attach except after `404 session_not_found`, the binary started at most once, no process of the dead instance alive, 5.5's retention column exact, spending preserved. Terminal `failed`, `refused`, `unknown` resumed; prove bound reached | E-4, E-5, E-6, M-4 | double, real process kills (as `delegated-kill.test.ts`, `testPausePoint`) |
| RT-8a | Supervisor: no `go` → the binary never starts; control pipe closed before and after the gate; a tool leaving a descendant; supervisor killed with the token-bearing binary alive → recovery kills it; an unrelated group planted on the recorded number, older than the restarted R → not signalled, `cleanup_unconfirmed`; a member without the token; a listing failure; another boot id → empty. `cleanup_unconfirmed`: nothing deleted, next paid call refused. Prove: its own supervisor per attempt; **supervisor death during prove**; crash before identity and counter are persisted (prover never started); the bound across restarts | E-5, T-12 | double (real processes) |
| RT-9 | Dropped stream mid-session: not verified, never re-run, ledger and verdict say so | M-4, T-8 | double |
| RT-10 | Changed binary sha256, missing SRS, witness not advertising the mode, an unroutable payment id: refused before any quote (or, for the id, before the attach) | E-3, C-1 | double |
| RT-11 | Verify and audit: a modified bundle byte, a whitespace-only change, another purchase's bundle → not verified; audit of a good call clean; a `witness-executor` task still audits clean | E-7, E-8, T-9, M-5 | double |
| RT-12 | Delegated: a child call in this mode; mode inherited; tree and node ledgers agree; a lost child session stays charged | C-5, E-9 | double |
| RT-13 | Mode off: the whole existing suite unchanged; `GET /v1/witness` parsed by the 0.1.2 parser; the upgrade request goes only to the configured origin | M-5, F-8, T-13, A-4 | double |
| RT-14 | Local end to end with the real binary and a real local Router (10.1); marker strings in payload and header appear in no file or log of the front or the gateway | A-1 | local real, synthetic evidence; skipped without the Router checkout, the binary and the SRS — a skip is not a pass |
| RT-15 | The first paid testnet run, as A-2: in USDC, in restricted acceptance access (the payer on the allow-list, the toolkit set up with `--acceptance`) | A-2 | real |
| RT-16 | Cross-purchase concurrency: more paid purchases than the caps attach at once, the facts double answering slowly and out of order: accepts never exceed the caps; every exit returns its units | F-6, T-5 | double |
| RT-17 | Delayed authentication → `deadline_too_close`, zero accepts, no record. On R: a late `101` → `failed:deadline_before_release`, binary never started. Forwarding stops at `sessionBy`; nothing forwarded in the teardown grace | F-4, F-6, T-15 | double |
| RT-18 | Bytes sent with or right after the upgrade request: refused or left unread; zero bytes reach the Verifier before `101` is flushed | F-2, F-5 | double |
| RT-19 | Normal end: the stream closes from each side in turn → `session_done`. Exit 0 with incomplete output, or without the group acknowledgement → failed | E-10 | double |
| RT-20 | Refusal → view `404` → retry → success (`429`, then `503`, then `101`): three preparations, each a fresh directory, forwarder and token, the same nonce, earlier groups gone, one accept. A fourth attempt is not sent, also across a restart. Every terminal code and every claim-consumed code: no second request | E-4, T-14 | double |
| RT-21 | Delayed publication: the store's fsync is held until the signature or a margin has lapsed, or the client has gone → `failed{lapsed_before_dial}`, the claim kept, **zero accepts**, `409 claim_lapsed` | F-4, T-15 | double |
| RT-22 | **Replay after publication.** After a successful claim (the `101` lost on the way, or R killed), R's next request is refused `rate_limited` at step 2, and in a second case `final_order_unavailable` at step 3: R reads the view, finds the record, sends no further attach, ends not verified. The same with the view read returning `404` only when no record exists (control case) | E-4, T-14 | double |
| RT-23 | Old transport: `POST /v1/executions` answered `409 session_exists` → recorded as a terminal refusal; on resume and in `collect` nothing is posted again, also after an execution-view `404` | E-11 | double |

| RT-24 | **Bounded authentication.** Slow unauthenticated clients (headers trickled; headers complete then silence; many at once) and a valid principal attaching from many addresses with a slow facts double: pending never exceeds 16 / 2 / 8; the 15 s budget ends a stuck authentication and returns its unit; excess is refused at once; **zero Verifier accepts** and no session capacity taken by any of them; a real attach still succeeds meanwhile. The published limits in `GET /v1/witness` equal the enforced ones | F-6, T-5, A-11 | double |
| RT-25 | **No downgrade.** Setup against a description with `modes` omitted, malformed (a string; unknown values only), withdrawn (present at the first setup, absent at the second), and restricted-only: stops; non-interactive exits non-zero; the existing configuration file is byte-identical; only the two explicit flags select `witness-executor`; `--acceptance` is required for a restricted mode. Run time: a `requester-executor` home against each of those descriptions and an unreachable one → `mode_unavailable` before any quote, no `POST /v1/executions` sent (counted on the double), `mode.json` unchanged | C-1, C-2, T-5a, A-10 | double |
| RT-26 | **Rollback during a session.** The flag goes `1` → `0` while a session is attached: it finishes and is recorded; a new attach gets `503 mode_off`; the view read answers; the claim survives a gateway restart and a re-enable: a later attach or `POST /v1/executions` for that purchase gets `409`, zero further accepts. `restricted`: a payer off the allow-list gets `503 mode_off`, one on it attaches; the description shows `modesRestricted` and `restrictedPayers` only; setup refuses `--acceptance` for an unlisted address; an execution of a purchase on a restricted profile by an unlisted payer gets `503 admission_off` and starts nothing | O-2, O-5, M-3, A-9 | double; once on the witness host in F1 |
| RT-27 | **Combinations.** One verified call in each of: witness-executor × USDC (existing), witness-executor × zUSDC, requester-executor × USDC, requester-executor × zUSDC | A-8 | double (ZT-6 supplies the zUSDC pair) |

### 10.1 The local real run (RT-14)

- **Router**: the Router repository's wire-test child `tests/fixtures/private/router-private-process.ts` — the real
  `startRouter` in real adapter mode with a throwaway signing key, fixture facilitators, the Verifier trust set to
  the lab's fixture CA and TCP destinations redirected to loopback fixtures. The Router's own
  `tests/wire/private-x402.test.ts` drives a full private purchase through it with the real binary, in proxy mode
  too (`:75`, `:199`, `:1500`), against a provider fixture that only checks signatures; no chain is touched. The
  facts listener is enabled by `ROUTER_PRIVATE_FACTS_PORT` (`tests/wire/witness-facts-listener.test.ts`).
- **Composition** (loopback only): that child from a checkout named by `SUBETHA_ROUTER_CHECKOUT`, with a proxy-mode
  private profile and the facts port; its provider and facilitator fixtures; this repository's gateway with the
  front; the requester with the real `planCall` / `verifyCall`, the new transport, a throwaway funding key and
  `trust: "lab-fixture-ca"`.
- **Not verified**: that the fixture child takes the facts port and a proxy profile together, and that this
  repository's Router client and policy accept the fixture's quote. That is the task's first step; a needed change
  in the Router's fixture is a Router-repository change with its own review, reported, not worked around.
- **Fallback, stated as such** [A-1]: the real binary on both ends, a real `verifier-serve` with the Router's flags,
  the real gateway and front with a facts double carrying that Verifier's address, the real forwarder, supervisor
  and transport, `executor-prove`, `verifier-verify`, `payer-decrypt` — recorded as **partly met (no Router)**.

## 11. Operations [O-1…O-6]

- **Caddy** (`live/deploy/witness.Caddyfile`): one more matcher on the raw target, `GET
  ^/v1/verifier-sessions/[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$`, `request_body max_size 1KiB`, `reverse_proxy
  127.0.0.1:8610` with `header_up X-Forwarded-For {remote_host}`; the global log filter also deletes
  `X-Subetha-Session-Request`. The matcher stays during a rollback (it serves the view); removing it is an emergency
  measure that gives up the view. The host runs Caddy v2.11.9 with `flush_interval -1` on its `reverse_proxy`
  blocks and server `read_header` / `read_body` timeouts of 10 s (read from the host, read-only, 2026-12-05). To
  establish on that version (task B3): the non-WebSocket Upgrade passes and flushes at once; no `stream_timeout`
  under 180 s applies; the read timeouts do not cut an upgraded stream; a reload does not cut live streams
  (`stream_close_delay`), or reloads happen only with no session attached.
- **Firewall**: unchanged (443 only); the per-source connection limit covers the long-lived connection.
- **Gateway**: `WITNESS_REQUESTER_EXECUTOR=0|restricted|1` (default 0), `WITNESS_REQUESTER_EXECUTOR_PAYERS` (the
  allow-list for `restricted`; public addresses, published as `restrictedPayers`), `WITNESS_RESTRICTED_PROFILES`
  (Router profile ids whose executions are admitted only for those payers, 14.4), `WITNESS_VERIFIER_SESSIONS`
  (default 2). **Stages** [O-5]:
  deployed at `0` → after B3 on the host's own Caddy, RT-14 and the owner's go-ahead: `restricted` with the
  acceptance payer(s) → RT-15 (A-2) → `1` (general availability; then the default-making toolkit release). The live
  service's second listener mounts the `upgrade` handler next to `witnessHandler` (`live/src/main.ts:217-222`).
- **Capacity**: the host runs no executor and no proof for the call (no scheduler ticket); the Router still keeps
  the request on the host. R's machine: 4.1–4.3 s and 1.48 GiB peak for the proof on an Apple-silicon Mac, then
  1.9 s at about 1.25 GiB for verify and decrypt; about 18 s and under 1 GB on the demo host (witness 14.1 C5). The
  executor uses about 190 MiB during the session (about 730 MiB near maximum sizes). Setup states 2 GiB and the
  slow-link warning [C-4].
- **Monitoring** [O-4]: counts by end reason, refusals by code, concurrent sessions, bytes per session; alert on
  `verifier_unreachable` and `interrupted`.
- **Rollback** [O-2]: flag off → new attaches `503`; attached sessions finish; the view read and every execution
  route stay up. Toolkit users keep recovering, verifying and auditing (section 7). No journal is restored.
- **Human-sensitive** (the owner's explicit go-ahead each): the Caddy change, the flag on the demo host, restarting
  the live service, npm publication, merges.

## 12. Not verified

- Caddy v2.11.9 carrying the stream (section 11; task B3).
- The whole path with a real Router, provider and payment header (RT-15).
- Proof cost on Linux arm64 and on machines with 8 GB.
- That `ps -A -o pid=,pgid=,command=` behaves alike on macOS and Linux for the recovery check (a platform without
  a passing RT-8a is unsupported for this mode).
- That the Router refuses for lack of session capacity before settling (section 2).
- That the Verifier cannot see the response body in proxy mode (from the existing requirements).
- 10.1's composition.
- The core-dump wrapper of 5.3 on macOS and Linux.

## 13. Carried from reviews into this design

From the independent review of the early protocol draft (design defects, not code defects), all applied above:

| Finding | Where |
|---|---|
| (a) "Retryable" did not prove the claim unconsumed; a replay after publication can be refused early | 3.4 (the column says "this attempt"; only `session_not_found` says "no claim exists"), 5.2 step 7 (view read before any retry), 5.5, RT-22 |
| (b) `session_exists` not terminal in the old transport | 5.6, RT-23; `transport-witness.ts` in the requester lane's ownership (tasks) |
| (c) restrictions absent from the first spec | 3.5, each decided; the id pattern reconciled with the route matcher |
| (d) bounds before parsing; "never throws" scoped; more vectors | 3.5 |

From gate G0 round 3 (approved the combined draft; carry-overs):

- The prover's fresh token reaches the binary's argument list by the directory rename of 5.4 step 4; supervisor
  death during prove is tested (RT-8a).
- The id and hex patterns in `packages/protocol/src/witness.ts` are private today; the protocol lane may export
  them from that file (one line per pattern) rather than duplicate them.
- `attachSession`'s result carries `sessionBy` and an explicit `release` handle; `onEnd` releases exactly once,
  including a failure while writing `101` (4.3).
- The fake executor's session and prove arguments, its output fixtures and the `testPausePoint` names are frozen
  in the header comment of `tests/requester-remote/fake-executor.mjs` before the crash harness is written.
- The forbidden-phrase test allows quoted negations and non-claims (8.5). The integration lane's acceptance keeps
  10.1's "partly met" fallback.

## 14. zUSDC inbound for the private purchase [Z-1…Z-14, D-6, D-7, T-17…T-20, A-6, A-7]

The same private purchase and the same two execution modes; only the inbound leg changes. Router part: the design
note `docs/private-subetha-exact-design.md` in the Router worktree
(`the Router repository (subetha-labs/subetha-router) at `, branch `task/private-subetha-exact`,
`ec61dc6`) is the detailed design and is not repeated; what this section relies on was checked in that code.

### 14.1 Checked in the Router code (`ec61dc6`)

| Claim of the note | Found |
|---|---|
| zUSDC on 84532 is the one asset the table opens to the rail; domain `zERC20 USD Coin` / `1`, 6 decimals | `src/shared/networks.ts:97` |
| Rail cap 20,000 base units | `src/shared/subetha-exact.ts:12` (`SUBETHA_EXACT_MAX_AMOUNT`) |
| The adapter returns `eventId` = the authorization nonce on a settled payment | `src/adapters/inbound/subetha-exact-classify.ts:297` |
| On a quote-entry offer the nonce must equal the order id; recipient, amount and validity are checked | `src/adapters/inbound/subetha-exact.ts:484-487`; `challengeNonce: view.orderId`, offer expiry = min(order expiry, now + offer seconds) at `:425-427` |
| The private leg requires `eventId` only for `x402` and `subetha` today | `src/core/private.ts:644` |
| The payer is recorded only for `x402` on an EVM network today | `src/core/dynamic.ts:842` |
| `createOffer` in the private quote has no catch today | `src/core/private.ts:499` (the call; the surrounding handling was not traced further) |
| Issuance is reserved on `rail|network|txRef|eventId` | `src/core/private.ts:645` |
| A `router-local` Provider exists (self-service registration with an invite code; its wallet needed test ETH and mint → approve → wrap) | `docs/subetha-exact-inbound-acceptance.md:44-52`. Where its token file is on this machine was **not looked up** |

Not checked: the note's line references in `src/config.ts`, `src/main.ts` and `src/http/projection.ts`, the
handover entry's release / complete calls, and its estimate (150–200 changed lines in `src/`, 300–450 of tests).

### 14.2 Router repository [Z-1…Z-5]

As the note's sections 2–4: accept the rail on a dynamic profile listed in `private.profiles` (private-only, total
≤ 20,000, Coordinator settings required when such a profile exists); build the adapter for it; refuse non-private
use; record the payer for this rail in the settle row; require `eventId` for this rail before issuance; catch
`createOffer`'s errors in the private quote and map them to a quote refusal; `release` before the issuance
reservation, `complete` after a known terminal; do not list a recipient for this rail in the projection;
`tools/private-payer.ts` treats a zUSDC offer on 84532 as a signed x402 inbound. Tests as the note's section 4
(Z-5's list). No startup sweep for `delivered_private` completions in this version (the note's open question 4):
the inspect tool shows them; accepted.

The witness's facts read then carries `payer` for such a purchase with no change to the facts code
(*Router:* `src/core/private.ts:1219-1220` reads `intent.source.payer`), so section 4.2 step 9 here and the gateway's
existing step 9 work for zUSDC purchases unchanged [Z-3].

### 14.3 This repository: what the requester pins [Z-6, Z-7, Z-8, T-18]

Today the toolkit pins one triple before the key is read: `{ payTo: <Router recipient trusted at setup>, network,
asset }` (`packages/toolkit/src/mcp.ts:57`, `agents/requester/src/router.ts:140-144`), and `checkQuote` requires the
quote's and the offer's asset and network to equal the mandate's and the offer's recipient to equal the quote's
(`agents/requester/src/policy.ts:179-189`). The EIP-712 domain is read from the offer's `extra.name` / `version`
(`packages/router-client/src/x402-payer.ts:45-62`), nonce from `extra.challengeNonce`, `validBefore` from
`extra.expiresAt`.

New: the pin becomes a discriminated value chosen by the mandate's inbound asset.

```ts
type InboundPin =
  | { kind: "usdc";  network: "eip155:84532"; asset: string; payTo: string }                    // as today
  | { kind: "zusdc"; network: "eip155:84532"; asset: "0x32c83780bc6Ac14e8A2938d4Fd192d3721ef3D9f";
      rail: "subetha-exact"; domain: { name: "zERC20 USD Coin"; version: "1" }; maxAmount: 20000n };
```

Checks for `zusdc`, all before the key is read, each a fixed refusal code:

| Check | Refusal |
|---|---|
| quote `source.rail` = `subetha-exact`; quote and offer network and asset = the pin's | `inbound_asset_mismatch` (existing) / `inbound_rail_mismatch` |
| offer `extra.name` / `extra.version` = the pinned domain (not merely "present") | `inbound_domain_mismatch` |
| offer `extra.challengeNonce` = the quote id in the rail's nonce form (the Coordinator's order id; the exact encoding is frozen with a vector from a recorded Router quote) | `inbound_nonce_mismatch` |
| offer `extra.expiresAt` ≤ the quote's expiry, and the signer sets `validBefore` = it | `inbound_validity_mismatch` |
| total ≤ the mandate's per-call cap (existing) and ≤ 20,000 | `per_call_cap_exceeded` / `rail_cap_exceeded` |
| offer recipient = the quote's inbound recipient (existing rule) — **and nothing else**: there is no pinned recipient to compare with | `inbound_recipient_mismatch` |
| `fundsMoveOnCredential` is false | `inbound_funds_move_on_credential` |

The existing "deadlines re-read immediately before signing" (`plan-call.ts:252`) covers the 120 s window [Z-8]: a
lapsed quote ends `not_signed`, the reservation stays charged (existing rule). The recipient of each zUSDC payment
is written to the call record and the ledger line (it is public on chain), so the audit and the report show where
each payment went.

### 14.4 Mandate, configuration, catalogue [Z-9, Z-10]

- `Mandate.inbound` stays `{ network, asset }` (`packages/protocol/src/types.ts:49`): the asset address **is** the
  choice. A new `inboundAssetOf(mandate)` in the protocol package maps it to `"usdc" | "zusdc"` with symbol,
  decimals and explorer base, and refuses any other asset; every text and check derives from it. No mandate format
  change, so existing mandates and records are unaffected.
- `PocConfig.inboundAsset?: "usdc" | "zusdc"` (absent = `usdc`); `poc setup --inbound zusdc` is accepted only when
  the witness advertises zUSDC for at least one catalogue profile, shows D-6 and D-7, and records it. `poc mcp`
  builds mandates with that asset and the matching pin; `create_mandate` refuses an API whose profile does not
  accept the asset (no silent fallback to USDC).
- Catalogue (`GET /v1/witness`, `catalogue.profiles[]`): each profile gains an optional `inbound: [{ asset: "usdc" |
  "zusdc", network, assetAddress, rail: "x402" | "subetha-exact", profileId }]`. Absent = one entry, USDC with the
  profile's existing `profileId` (so the 0.1.2 toolkit, which reads `profileId`, keeps paying USDC). A zUSDC entry
  names the **second Router profile** of the same API (the Router keys the source rail by profile). The gateway
  serves the catalogue file as it is (`witness/src/gateway.ts:587`); `routerRecipient` in the description stays the
  USDC recipient and is described as such. The provider parser on R (`RequesterCore.providersOf`,
  `packages/toolkit/src/witness-client.ts:88-95`) learns the field.
- The mandate's `profileId` / an API's `profileId` is the entry's profile for the chosen asset, so `plan-call`
  quotes the right Router profile with no change of its own.
- Stages [O-5, Z-15]: a zUSDC `inbound` entry carries `restricted: true` during restricted acceptance; setup then
  offers it only with `--inbound zusdc --acceptance` and only to a payer in `restrictedPayers`.
  - **Execution is restricted, and enforced on both paths.** The front's allow-list (4.2 step 6) covers sessions.
    For executions the gateway gains the same rule: `POST /v1/executions` for a purchase whose `profileId` (from
    the facts) is in `WITNESS_RESTRICTED_PROFILES` is admitted only when the recovered payer is on the allow-list;
    otherwise `503 admission_off`, after the existing-record check (so an earlier record is still returned).
  - **The purchase is not restricted.** Checked in the Router at `ec61dc6`: principals are one static map of id →
    token (`src/config.ts:1652-1672`) and no per-profile principal or payer restriction exists (none in
    `src/config.ts`, `src/core/dynamic.ts`, `src/core/private.ts`, `src/http/app.ts`; the private quote takes any
    authenticated principal, `src/http/app.ts:528`). So anyone holding the published witness principal who guesses
    the unlisted profile id can buy in zUSDC — and then cannot execute: paid, not verified, nothing refunded.
  - **Bound, with what exists**: the rail adapter's per-source limits (`maxUnresolvedPerSource`,
    `requestsPerMinutePerSource`) and settle budget (`src/adapters/inbound/subetha-exact.ts:341-362`), the 0.02
    zUSDC cap, and the private `maxConcurrentSessions`. They are set for the witness's zUSDC profiles in the
    rollout (14.8) and their values written in the acceptance record. A per-profile principal restriction would be
    a new Router feature; it is not part of this increment.
- No downgrade applies to the asset too: a zUSDC mandate is never quoted on a USDC profile, and a zUSDC entry that
  disappears from the catalogue refuses the call before any quote (`inbound_asset_unavailable`).

### 14.5 Texts and hard-coded places [Z-11, Z-12, T-20]

Checked at `d3c3b02`. "Change" = derive from `inboundAssetOf`; "stays" = truthfully USDC because that surface keeps
paying USDC.

| Place | Today | Action |
|---|---|---|
| `packages/toolkit/src/pins.ts:55-56` `INBOUND` | one asset: USDC, symbol, 6 decimals | Change: `INBOUND_ASSETS` with both |
| `packages/toolkit/src/setup.ts:91` | prints the one testnet asset | Change |
| `packages/toolkit/src/mcp.ts:55-57`, `:71` | pin with `payTo`; mandate inbound = USDC | Change (14.3, 14.4) |
| `agents/requester/src/router.ts:140-144` `expectInbound` | `{ payTo, network, asset }` | Change to `InboundPin` |
| `agents/requester/src/policy.ts:179-189` | asset, network, offer = quote recipient | Change: the zUSDC checks of 14.3 |
| `packages/router-client/src/x402-payer.ts:45-62` | domain taken from the offer | Stays (vendored); the pin compares before signing |
| `agents/requester-mcp/src/server.ts:76` | USDC network and asset literals (the local server's default) | Stays: the local flow keeps USDC |
| `agents/requester-mcp/src/core.ts:422`, `:461`, `:1030`, `:1044` | "test USDC", `units6`, explorer links | Change |
| `agents/requester/src/report.ts:15-17`, `:162`, `:184`, `:260` | "test USDC", six decimals, basescan links | Change (same explorer; the symbol and the recipient line) |
| `agents/requester/src/task-report.ts:18-19`, `:274` | the same | Change |
| `witness/src/gateway.ts:58`, `:584`, `:779` | one `routerRecipient` | Stays, described as the USDC recipient (14.4) |
| `live/src/{config,hire,server,guide,agent-tasks}.ts`, `live/public/*` | "test USDC" | Stays: `/hire` and the live demo pay USDC [Z-12] |
| `demo/**` (scripts, video cards, narration) | "test USDC" | Stays for the recorded material; a new recording that shows zUSDC uses D-7's wording |

`live/src/runner.ts` has no asset literal (not among the files a search for the asset, the network, "test USDC" or
the explorer finds).

### 14.6 Disclosure strings [D-6, D-7]

- Before signing a zUSDC call, two more disclosure lines (both execution modes):
  - "This call is paid in test zUSDC. The receiving address differs per order and this requester cannot check it
    against a pinned value; it trusts the witness Router's quote for the recipient, bounded by your mandate. At most
    0.02 zUSDC per payment."
  - "A malicious or compromised Router could direct these payments to an address of its choosing: this requester
    cannot establish that an address was prepared by the Coordinator. What it pins (network, token, amount cap,
    nonce, validity) bounds the spending but does not authenticate the destination. The loss can add up to your
    mandate's total, within your existing ceilings. With USDC the recipient is pinned. Neither asset guarantees
    delivery."
- `poc setup --inbound zusdc` prints both lines and: "Each order has its own receiving address, prepared by the
  SubEtha v2 Coordinator, so the Router's receipts do not collect at one public address. Your paying address, the
  receiving address, the amount, the token, the transaction and the time remain public on chain; the Coordinator
  sees the payment authorization and the order; the Router knows the destination and the price."
- Verdict non-claims added for a zUSDC call: "that the payment was anonymous or untraceable: the payer address, the
  recipient address, the amount, the token, the transaction and the time are public on chain, the Coordinator sees
  the authorization and the order, and the Router knows the destination and the price" and "that the receiving
  address was prepared by the Coordinator: the requester took it from the witness Router's quote and could not
  check it".
- Forbidden phrases (8.5) gain: "anonymous", "untraceable", and "private payment" without the qualification.

### 14.7 Tests

| Id | Test | Covers | Kind |
|---|---|---|---|
| ZT-1 | Router: Z-5's list against the fixture Coordinator (`tests/fixtures/subetha-exact-facilitator.ts`), config cases (private-only, wrong asset or network, total above the cap, settings missing), the whole Router suite | Z-1…Z-5, T-17 | Router repository, no secret |
| ZT-2 | Pin: each row of 14.3 mutated in a recorded zUSDC quote → its refusal, nothing signed (the signer double is never called); a USDC quote presented under a zUSDC mandate and the reverse; USDC's pinned-recipient check unchanged | Z-6, Z-7, T-18 | double |
| ZT-3 | Window: a quote lapsing between the policy check and the signer → `not_signed`, reservation kept | Z-8 | double |
| ZT-4 | Setup and configuration: opt-in only when advertised; old configuration = USDC; `create_mandate` refuses an API without the asset; the 0.1.2 catalogue parser reads the new catalogue | Z-9, Z-10 | double |
| ZT-5 | Texts: ledger, verdict, report, task report and MCP answers of a zUSDC task say "test zUSDC" with six decimals and name the per-order recipient; a USDC task is byte-identical to today's golden output | Z-11, T-20 | double |
| ZT-6 | One zUSDC call end to end in each execution mode on doubles (the Router double issuing a per-order address); delegated: a child call under a zUSDC root | Z-6…Z-11, C-5 | double |
| ZT-7 | Local real, A-6 (b): a local Router with the rail on, against the real testnet Coordinator, with the Router's payer tool and then with this repository's requester | A-6 | local real; **waits for OA-4, OA-5** |
| ZT-8 | A-7 on the witness | A-7 | real; **waits for OA-2, OA-3, OA-5** |

### 14.8 Operations and prerequisites [Z-13, Z-14]

- Witness Router settings: `ROUTER_SUBETHA_EXACT_FACILITATOR_URL` (`https://facilitator-testnet.subethalabs.com/p/
  <provider id>`) and `ROUTER_SUBETHA_EXACT_TOKEN_FILE` (a 0600 file); the optional settle-facilitator pair as the
  note's section 3; one zUSDC private profile per demo API; the witness catalogue file gains the `inbound` entries.
  **Limits set for those profiles before the restricted stage** [Z-15]: the rail's per-source request rate and
  unresolved-order limit and its settle budget (the adapter's `limits`, *Router:*
  `src/adapters/inbound/subetha-exact.ts:341-362`), the profile total within 20,000 base units, and the private
  `maxConcurrentSessions`; the values chosen go into the acceptance record. The runbook states the residual
  exposure of 14.4 in words: during restricted acceptance a third party can buy on the unlisted zUSDC profile and
  cannot execute.
- The Provider: a new registration for the witness (`router-witness`) and its settle-caller registration, done by
  the owner on the Coordinator side [OA-2]. The hosted Router's and any other token never go to the demo host.
- Rollout on the witness Router (the note's section 6, each host step with the owner's go-ahead [OA-3]): build at
  the merged commit next to the current checkout; drain (pause paid work and admission, remove the purchase route,
  wait past every purchase's deadlines); add the profile and the settings; restart on the same journal; check the
  listing and one unpaid quote; then ZT-8; re-open.
- Local run prerequisites [OA-4, OA-5], by name only, values never printed or logged: a Provider token file for a
  Provider registered for local use; a throwaway payer key file with test zUSDC (test ETH for mint, approve and
  wrap); the Router checkout at the Z branch. Nothing of this is needed for ZT-1…ZT-6.
- Monitoring: the Router's own inspect tool for orders released and completed; no token in any output.
