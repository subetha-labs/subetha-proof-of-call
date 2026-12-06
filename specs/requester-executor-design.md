# Requester-executor mode and zUSDC inbound: design

Status: **Phase 2: design. Ready for its independent review** (Phase 1 was approved at requirements revision 3,
commit `e2cf17c`). **Gate: independent review; no owner confirmation required for this increment (owner instruction,
2026-12-05).** Revision 4 adds: restricted membership as an additional admission condition and the allow-list's
privacy (4.2 step 6, 7, 14.4, RT-28); the buyer-side recipient check through the Coordinator (14.9, 14.10; Z-16);
the Router-side summary (14.2); the traceability table (15). Revision 5 applies the phase 2 review
(REQUEST_CHANGES): membership by mode **or** by restricted profile (4.2 step 6, 7, 14.4, RT-28); the authorization
exposure of the recipient check stated exactly, with the corrected trust assumption and wording (14.9, ZT-9a); a
requester-enforced 150 s authorization lifetime (14.3, ZT-3); storage-failure semantics of the session store (4.3,
RT-29); the binary's environment and output (5.3, RT-30); rejection precedence, response validation, cancellation
and the two decisions on the early draft (3.5, 3.6, 4.2 step 2); slow-link wording and the named 30 s threshold
(4.3, 5.2 step 1, 8.1). **Approved at revision 6** (commit `dfd34e7`); since then, with the phase 3 reviews: RT-26
and RT-28's prose aligned with section 7, the `returnBundleBy` formula in 3.7, and — names only, no behaviour — the
pin's discriminator `kind` renamed `asset`, the token address `assetAddress`, and the per-call record member
`inbound` renamed `inboundPayment` (14.3, 6, 14.4, 14.9); the requester's session state `released` renamed
`gate_opened`, `MIN_RELEASE_MS` renamed `MIN_GATE_MS`, and the front's capacity handle `release` renamed
`releaseCapacity`, so that "release" keeps one family of meanings (4.3). Revision 6 applies round 2: units — the zUSDC lifetime bound in the Router's seconds
against R's milliseconds, and one table of every time value (3.7, 14.3); the publication contract for restricted
membership with the client/server stage matrix (7, RT-28); step 1 deferring to 3.6 (4.2); recovery that inspects
what survived, and byte counts at recovery (4.3, 3.5). Implements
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
| [deadlines re-checked; state gate_opened (fsync)] gate opened: the supervisor starts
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
| State and reason | **Adopt.** `closed` ⇔ one of the five closed reasons, with `attachedAtMs` and `bytes` both present. `failed` ⇔ one of the four failed reasons; `verifier_unreachable` and `lapsed_before_dial` have neither `attachedAtMs` nor `bytes`; `internal_error` has both or neither (the stream had been attached, or not); **`interrupted`** (written only by restart recovery) has `attachedAtMs` exactly when the stream had been attached and **never `bytes`** (the counts died with the process, 4.3). `attaching`: none of them. `attached`: `attachedAtMs` only (live byte counts are not exposed) |
| Monotonic times | **Adopt.** `createdAtMs ≤ attachedAtMs ≤ endedAtMs`. The front clamps each new time to at least the previous one, as the gateway does (`gateway.ts:619`, `:629`) |
| Byte counts | **Adopt, with the rule that makes it true.** A count is the number of bytes **forwarded** to the other leg. A chunk that would take a direction past the cap is not forwarded at all; the session ends `byte_cap`. So each count is an integer 0…8,388,608 (`MAX_SESSION_BYTES_EACH_WAY`), never more. A deployment may lower its cap, never raise it |
| Payment id | **Reconciled with the route.** On this route the id pattern is the Caddy matcher's: `[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}` (no leading dot; `live/deploy/witness.Caddyfile` uses the same for executions). A path whose id does not match is **not this route: `404 not_found`** (as Caddy answers it before the gateway is reached); R's transport refuses such a call before the attach (`payment_id_unroutable`). The Router issues UUIDs, so nothing real is excluded |
| `attached` and byte counts | **Decided: a view in state `attached` carries no `bytes`**; counts appear only in terminal states. The early draft's parser, which requires `bytes` for `attached`, is changed in task A1 |
| Unknown route versus malformed request | **Decided: an unknown route under the prefix is `404 not_found`; a malformed request to the known route is `400 session_request_invalid`.** The early draft's `404` for an invalid route stands; this table's earlier `400` for an unroutable id is withdrawn (row above) |
| Bounds before parsing | **Adopt.** The front refuses a request with more than 64 header lines or more than 8 KiB of header bytes before any parsing (`400`). R reads at most 8 KiB and 64 lines of a response head, and at most 16 KiB of a JSON body (`MAX_SESSION_RESPONSE_BYTES`); more is `unknown`. JSON nesting deeper than 8 is refused |
| "Never throws" | **Scoped.** Parsers and decoders never throw for any string, and for any value produced by `JSON.parse`. Behaviour for other objects (getters, proxies) is not part of the contract. Keys `__proto__`, `constructor` and `prototype` are refused and never assigned |

### 3.6 Rejection precedence and response validation

The front evaluates a request in this fixed order and answers with the first failure (vectors for each adjacent
pair, RT-1):

1. `host` not allowed → `421 host_not_allowed`.
2. Path is not exactly `/v1/verifier-sessions/<id matching the pattern>`, or the method is not `GET` → `404
   not_found` (not this route).
3. More than 64 header lines or 8 KiB of header bytes → `400 session_request_invalid`.
4. A query string; any of the six request headers of 3.2 or `host` duplicated; a body (`content-length` > 0 or
   `transfer-encoding`) → `400`.
5. Upgrade handling: an `upgrade` value other than the token, or `x-subetha-session-request` without an upgrade →
   `426 upgrade_required`. No `upgrade` and no `x-subetha-session-request` → this is the **view read**.
6. Credential headers missing or malformed → `401 unauthorized` (attach and view read alike).
7. Attach only: a non-empty upgrade head (bytes after the header block) → `400`; then the session-request header's
   decoding and strictness (3.2), including the path / body `paymentId` equality → `400`.
8. Then admission (4.2 from step 2). A view read continues with the rate limit, the ownership check (`404
   purchase_not_found`), then the view or `404 session_not_found`.

R validates every answer before acting on it: the response head within 3.5's bounds; **any of `upgrade`,
`connection`, `x-subetha-session-nonce`, `content-type`, `content-length`, `retry-after` occurring twice → the
answer is `unknown`**; a `101` only as 3.3; a JSON body only with the stated content type, within 16 KiB, parsing
as an error envelope of 3.4 with its own status, or (for `200`) as a view that passes 3.5's combinations **and**
names R's own payment id, nonce, final-order digest and witness origin; anything else is `unknown`.

### 3.7 Time values and their units

Every time value this design uses, with its unit as the code that produces it has it. A value is never compared
across units without the conversion written here; every one is validated as a safe integer before use.

| Value | Unit | Produced by | Checked by |
|---|---|---|---|
| `expires` in the 3.1 text; `VerifierSessionRequest.expiresAtMs` | ms since epoch | R (as 7.3's, `executionRequestText`, `packages/protocol/src/witness.ts:841-857`) | the front (4.2 steps 5, 12b), against its own clock in ms |
| `sessionBy`, `credentialExpiresAt` | ms since epoch | the Router (`sessionBy = now() + sessionTimeoutMs`; `credentialExpiresAt = issued.expiresAtMs`; *Router:* `src/core/private.ts:683`, `:753`); carried in the purchase answer and in the facts (`deadlines`) | R (5.2 steps 1, 8) and the front (4.2 steps 7, 11a, 12b; forwarding end) |
| `returnBundleBy` | ms since epoch | R: `sessionBy + attestWindow`, where `attestWindow = attestTimeoutMs - 60,000` when the quote's `private.policy.attestTimeoutMs` is a number greater than 60,000 (the existing `ATTEST_MARGIN_MS`), else `0` (`agents/requester/src/plan-call.ts:91`, `:288-289`) | R (5.4's prove bound) |
| The quote's `approval.deadlineMs`; the mandate's `expiresAtMs` | ms since epoch | the Router; the mandate | R (`expiryRefusal`, `agents/requester/src/policy.ts:120-126`) |
| The inbound offer's `extra.expiresAt`; the signed `validBefore` (and `validAfter`) | **Unix seconds** | the Router's rail adapter (*Router:* `src/adapters/inbound/subetha-exact.ts:427`); the signer copies it (`packages/router-client/src/x402-payer.ts:51`) | R, converted `* 1000` (14.3); the Router and the token contract, in seconds |
| `retryAfterMs` | ms (a duration, 1…60,000) | the front | R (3.5); the `retry-after` header is the same duration in whole seconds, rounded up |
| The view's `createdAtMs`, `attachedAtMs`, `endedAtMs` | ms since epoch | the front (its clock, clamped monotonic, 3.5) | R's view parser (3.5) |
| `MAX_SESSION_SIGNATURE_AHEAD_MS`, `MIN_ATTACH_MS`, `MIN_DIAL_MS`, `MIN_CREDENTIAL_REMAINING_MS`, `MIN_GATE_MS`, `SESSION_IDLE_MS`, the 15 s authentication budget, the 5 s teardown, `MAX_ZUSDC_AUTHORIZATION_LIFETIME_MS`, `MIN_ZUSDC_AUTHORIZATION_REMAINING_MS`, the recipient check's 5 s | ms (durations) | constants | their users |
| The binary's `--timeout-secs` | whole seconds (a duration) | R, `floor((sessionBy - nowMs) / 1000)`, at least 1 (as `agents/worker/src/work.ts:199`, `witness/src/executor.ts:123`) | the binary |
| The Router's offer window (`ROUTER_SUBETHA_EXACT_OFFER_SECONDS`, default 120) | seconds (a duration) | Router configuration | not relied on by R (14.3 enforces its own bound) |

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

1. **Request validation, exactly as 3.6's fixed precedence (steps 1–7 there); 3.6 decides every case, this step
   adds nothing to it.** In particular: a request is the view read only when it has neither an `upgrade` header nor
   `x-subetha-session-request`; a session-request header without an upgrade is `426`, not a view read. From the end
   of the header block until `101` is flushed the client socket is not read.
2. **Pre-authentication bounds** [F-6], all published in `GET /v1/witness`, none of which touches session capacity
   or the Verifier: attach rate 12 per minute per address and 60 per minute per principal (view reads share the
   gateway's GET limit); at most 16 attach requests **pending authentication** at once in total, 2 per address and
   8 per principal, counted from here and returned when the request reaches step 12a or is answered; an
   **authentication budget of 15 s** from the end of the header block to step 11b (the facts read has its own 10 s
   timeout, `router-facts.ts:133`), after which the request is answered `503 final_order_unavailable` and its
   pending unit returned. There is no queue: over any bound → `429 rate_limited` at once. The work one
   authentication may cause is fixed: one facts read, one signature recovery, one digest comparison.
   **Cancellation**: every attach carries a cancellation flag, set when its budget fires, when the client socket
   closes, or when the gateway turns fatal. It is checked after every awaited step and, synchronously, as the first
   thing in 11b and in 12a: a cancelled attach takes no capacity, publishes no claim and dials nothing, however
   late its facts read completes; the late result is discarded (RT-24's delayed-completion case).
3. Ownership through the facts read with the caller's credentials (`404 purchase_not_found` for unknown and
   unauthorized alike; `router-facts.ts:140-174`). An "owned but not executable" answer of the facts read does not
   stop here: step 4 is still evaluated first (as `gateway.ts:350-353`, `:374`).
4. An execution record exists → `409 execution_exists`; a session record exists → `409 session_exists` with its
   view. (`POST /v1/executions` step 4 answers `409 session_exists` when a session record exists.)
5. Signature not expired, at most 120 s ahead.
6. Mode `on` or `restricted` (`WITNESS_REQUESTER_EXECUTOR`, section 7), gateway ready and not fatal (`503
   mode_off`). **Restricted membership is an additional admission condition, never a substitute for
   authentication**: membership is required **when either** the mode is `restricted` **or** the purchase's trusted
   `facts.profileId` is in `WITNESS_RESTRICTED_PROFILES` (a restricted profile — for example zUSDC still in
   acceptance while the mode itself is generally available). Then, after step 9 has established the payer from the
   purchase's own facts and the signature, that payer must also be on the allow-list
   (`WITNESS_REQUESTER_EXECUTOR_PAYERS`, EIP-55 addresses); otherwise `503 mode_off`, the same answer as when the
   mode is off. One list serves both conditions and both execution paths (14.4). It is checked against trusted purchase facts
   only, after steps 3 and 9, so an unknown and an unauthorized purchase stay indistinguishable (`404`) and being on
   the list grants nothing without ownership and the recorded payer's signature. It applies to **new** sessions
   only: step 4 (the existing record) comes before it, and the view read never consults the list, so a payer
   removed from the list still retrieves the state of its sessions [O-5, X-4, X-5].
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

one write in flight per direction, no other buffering; the stream high-water marks are 32 KiB and the front retains **at most
256 KiB per direction** (read buffer plus pending writes; measured 128 KiB; a direction found over the bound ends the session `internal_error`), and a destination that does not drain pauses its source [F-5, amended after B1's review];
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
| Deadline margins | S: 15 s at step 7, 10 s at 11a and 12b. R: `MIN_CREDENTIAL_REMAINING_MS` = **30 s** of credential (and session) lifetime before sending the attach; 10 s answer timeout; `MIN_GATE_MS` = 10 s again before the gate opens | Rationale for 30 s: the 10 s answer wait + the 10 s gate margin + 10 s for the session itself on an ordinary link (0.4–7 s measured). The credential's minimum lifetime at issue is 40 s (*Router:* `src/config.ts:326`), which leaves 10 s for finalize and preparation. **These margins do not make a slow session safe**: the gate margin (10 s) is shorter than the 18.6–23.1 s measured at 1 Mbit/s, and the 180 s session deadline does not extend the credential's validity — a provider may refuse a credential that expired while the session was still running |
| Idle (no byte either way) | 30 s (not lower) | Spike: longest gap 25 ms on loopback, 3.8 s worst case |
| Bytes per direction | 8 MiB (3.5) | Spike: 631 KB / 1.64 MB typical, 1.22 MB / 2.38 MB near maximum; more than 3× the largest. The TLS relay caps (16 KiB / 64 KiB, *Router:* `src/private/proxy.ts:11`) are the Verifier's own |
| Session duration (not a limit) | 0.2 s direct; 0.4 s through TLS + proxy; 6.9 s at 300 ms round trip; 18.6 s at 1 Mbit/s; 23.1 s with both | Spike. **Failure is possible even around 1 Mbit/s**, not only below it: a 19–23 s session plus preparation, authentication (up to the 15 s budget) and the answer wait can exceed what is left of a credential issued with the 40 s minimum, and at near-maximum sizes sooner. The call then fails paid, not verified. Documented [C-4, D-1]; no link estimation is built |
| Header read before upgrade | 10 s | Caddy `read_header` (`live/DEPLOY.md:42`): a slow unauthenticated client is cut off at the proxy and never reaches step 2 |
| Pending authentication; authentication budget | 16 total, 2 per address, 8 per principal; 15 s | Step 2. A valid principal spread over many addresses is held by the per-principal and total bounds, and by the payer and total session pools after authentication |
| Buffering | 256 KiB retained per direction (`MAX_SESSION_RETAINED_BYTES`; measured 128 KiB) | [F-5] |
| Signature lifetime | ≤ 120 s | Clock skew and one retry |

Session records: `<data>/sessions/<sha256(paymentId)>.json`, a store of their own (`witness/src/session-store.ts`;
`witness/src/store.ts` is not edited). Never evicted while non-terminal; kept at least as long as tombstones (90
days, witness 4.7) [O-3]. (Amended 2026-12-06 (coordinator decision): a minimum only; no maximum is promised and
session records are not evicted today, as the description's `retention.recordMinDays` and `recordsEvicted: false`
state, witness 4.7.) Restart recovery (after witness 5.3 step 1): every `attaching` or `attached` record
becomes `failed{interrupted}`; nothing is re-dialed. The front holds no scheduler ticket and stores no credential.
Logs: record key prefix, state, reason, byte counts, durations [F-7].

**Storage failures of the session store.** The store writes as the execution store does (temp file, fsync, rename,
fsync of the directory) and reuses its rule: a failure of the directory fsync after the rename is
`PublishUncertain` (`witness/src/store.ts:98-113`) — the record may or may not survive and is already visible — and
**uncertain durability is fatal for the process** (`gateway.ts:426-433`, `:635-642`: admission off, the scheduler
fenced, the service exits so the unit restarts into recovery). Per point:

| Failure point | Published? | What the front does | After restart |
|---|---|---|---|
| 12a, before the rename (temp write, its fsync, or the rename itself fails and the final file does not exist) | No | Temp removed; capacity returned; `500 internal`; no dial; not fatal | No record: the view read answers `404 session_not_found`, truthfully |
| 12a, after the rename, directory fsync fails (`PublishUncertain`) | Unknown | **Fatal.** No dial; the client socket is destroyed without a `101`; capacity returned | The record, if it survived, is `attaching` → `failed{interrupted}`; if it did not, `404`. Either way nothing was dialed |
| After the dial, writing `attached` fails | The claim is durable. If the failure came before the rename, the old state (`attaching`) is what exists; if after it (`PublishUncertain`), **either** state may survive | **Fatal.** Both sockets destroyed at once (the accept is consumed); no `101`; capacity returned | Recovery reads what survived: `attaching` or `attached` → `failed{interrupted}` |
| Writing a terminal state (`closed` / `failed`) fails | The previous state is durable; after a rename with a failed directory fsync **the new, terminal state may survive instead** | **Fatal.** Both sockets are already destroyed; capacity returned | Recovery reads what survived: a terminal record is kept exactly as it is (it is complete and true); `attached` → `failed{interrupted}` |

**Recovery inspects what survived; it never assumes.** After a restart each session record is read and handled by
its actual state: `closed` or `failed` → kept; `attaching` or `attached` → `failed{interrupted}`; unreadable →
kept as a file, counted as unreadable, and the purchase stays claimed (the view read answers `500`, new work is
refused). **"No record" means "no claim" only for the initial publication (step 12a), which happens before any
dial**: there an absent record after a restart is truthful, because nothing was connected. Every later write
replaces an existing record by rename, so the purchase's record never becomes absent after a dial.
**Byte counts at recovery**: live counts are not persisted while a session is attached, so a record that recovery
turns from `attached` into `failed{interrupted}` keeps its `attachedAtMs`, gets `endedAtMs` = the recovery time
(not earlier than `attachedAtMs`) and **carries no `bytes`** — unknown, never invented (3.5's combination for
`interrupted`). From `attaching`: neither `attachedAtMs` nor `bytes`.

In every row the sockets are destroyed and the capacity units returned **even when recording fails** (they are in
the attach's `finally`, independent of the store). **An unreadable or uncertain record is never turned into an
authoritative `session_not_found`**: while the gateway is fatal, or when a record file exists but does not parse
(`list()`'s `unreadable`), the view read answers `500 internal` (to R: `unknown`), and a `POST /v1/executions` or an
attach for that purchase is refused (`503`), never admitted. A concurrent execution or attach waiting on the same
purchase's mutex when the store turns fatal is refused the same way and starts nothing.

The gateway method (interface frozen for the lanes): `attachSession(...)` resolves to either an answer, or
`{ nonce, verifier: net.Socket, sessionBy: number, releaseCapacity(): void, onEnd(reason, bytes): void }` —
`sessionBy` is the forwarding deadline; `releaseCapacity` returns the capacity units and is idempotent; `onEnd`
writes the terminal record and calls `releaseCapacity` exactly once, also when writing `101` fails.

**The word "release".** In this design it is kept for three existing things only: the Router's release document
(`release.json`, `--release`), the Coordinator's release of an order (14.2), and a signed authorization being
released to the Router (`not_released`, 14.9). The front's capacity handle is `releaseCapacity`; opening the
supervisor's gate is `openGate`, the requester's session state for it is `gate_opened`, and its margin is
`MIN_GATE_MS`.

## 5. Requester transport [E-1…E-11]

Files: `agents/requester/src/transport-requester-executor.ts`, `agents/requester/src/forwarder.ts`,
`packages/runtime/src/gated-supervise.mjs`, `packages/runtime/src/gated-exec.ts`.

### 5.1 `reserve` (before the quote; nothing bought)

The binary's sha256 equals the recorded one and `capabilities` offers proxy mode
(`packages/toolkit/src/delivery.ts:142-197`, `:209`); the SRS file passes its pin; the witness advertises
`requester-executor` by the rule of section 7 (else `mode_unavailable`: never the other mode). No slot is requested. A failure refuses the call before anything is signed [E-3].

### 5.2 `start` (after finalize)

1. Read `execution.json` (written by `plan-call` before `start`, `plan-call.ts:392-406`). Refuse unless
   `credentialExpiresAt - now` and `sessionBy - now` are both at least `MIN_CREDENTIAL_REMAINING_MS` (30 s; 4.3),
   and the payment id is routable (3.5) (`refused: credential_lifetime_too_short` / `session_deadline_passed`;
   paid, not verified). **What the user sees**: "The payment credential had less than 30 seconds left when the
   session could start, so the session was not started. This call was paid and is not verified; nothing is
   refunded." — in the call's result, the ledger reason and the report.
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
8. Re-check: `credentialExpiresAt - now` and `sessionBy - now` at least `MIN_GATE_MS` (10 s). If not, stop the
   supervisor: `failed:deadline_before_gate` (claim consumed; paid, not verified). Otherwise persist `gate_opened`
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
  only on `go` on its control pipe. A crash of R between spawn, identity persistence and the gate's opening leaves a
  supervisor that never ran the binary.
- **Parent death.** End-of-file on the control pipe: before the gate the supervisor exits; after it, SIGTERM then
  SIGKILL to its whole group, itself included.
- **Environment and output** [E-3]. The supervisor and the binary get an explicit allow-list and nothing of R's
  environment, as the witness runner does (`witness/src/executor.ts:104-106`): exactly `PATH` (the configured value,
  default `/usr/bin:/bin`) and `DELIVERY_SRS_DAT`. No `HOME`, no proxy variable, no key or token variable. The
  binary's stdin is closed and **its stdout and stderr are discarded** (`/dev/null`), for the session and for every
  prove attempt; this transport does not use `packages/runtime/src/lab.ts`'s runner for these two steps, because
  that one writes the full output to a log file. Only the exit code, the duration and a fixed failure class remain
  (RT-30). The files the binary itself writes stay in the run directory under 5.4 / 5.5's rules.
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
  - a member without the token (and no token-bearing leader): up to three additional listings, with 100 ms waits,
    stopping earlier when the deadline prevents another attempt; nothing is signalled meanwhile; each listing is
    judged by these same rules; still listed at the end → **ambiguous** (amended 2026-12-06 (coordinator decision));
  - a token-bearing process in another group, or the listing fails → **ambiguous** at once.
  No member without the token is signalled unless the group's leader carries the token: then the whole group is
  the run's (the supervisor leads it) and is signalled by the leader rule above (amended 2026-12-06 (coordinator
  decision)).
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
| `attached`, `gate_opened` | removed | Not verified, `session_interrupted`. The provider may have been paid: never re-run |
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
| `execution.json` | New optional `session: { state, attachAttempts, supervisor?: { pgid, token, bootId, startedAtMs }, runDirToken?, prove?: { attempts, supervisor? }, attachSentAtMs?, attachedAtMs?, gateOpenedAtMs?, secretSha256?, endedReason?, bundleSha256?, sessionResponseSha256?, lastView? }`; `idempotencyKey` doubles as the 3.1 nonce |
| Ledger | `call_execution` events as for the witness transport (`plan-call.ts:419-429`): `requested`, `started`, `refused`, `unknown` |
| `call.json`, ledger, `verdict.json` for a zUSDC call (section 14) | One optional member, absent for USDC so existing records are byte-identical: `inboundPayment: { asset: "zusdc", recipient: <address>, recipientCheck: "coordinator_verified" \| "not_configured" \| "refused" \| "unavailable" }` (14.9) |
| `verdict.json` | Otherwise shape unchanged. `proofCheck` unchanged (`{ by: "requester", verifiedBundleBeforeDecrypt: true }`). `nonClaims` = `NON_CLAIMS` + the five lines of 8.2 (`callNonClaims` gains the third transport, `packages/protocol/src/types.ts:311`) |
| Task verdict | `taskNonClaims` takes the mode; the ENS and common-operator lines as today |
| Response plaintext | `executor-run-<token>/executor/private/secret.json` during session and prove, and across a restart only as committed `session_done` output within 5.4's bound; `response.bin` kept as today |
| Bearer-containing files | `calls/<n>/payment_header.json` and `calls/<n>/order_final.json` (0600) are written by `plan-call` and **no code removes them today** (`order_final.json` is needed by `payer-decrypt`, `verify.ts:281`, and by the audit, `audit.ts:73`). This mode does not change that: removing the run directory removes only its copy of the final order |
| `poc audit` | For this transport: the saved bundle's sha256 equals `session.bundleSha256` and the Router's attested digest (required, not optional as in today's non-witness branch, `audit.ts:121-122`); the session record is consistent with `call.json`; re-decrypt and compare as today. No gateway view is involved |

## 7. Mode selection and compatibility [C-1…C-5, E-9, F-8]

- **Stages** [O-5]. `WITNESS_REQUESTER_EXECUTOR` = `0` (default), `restricted` or `1`. `GET /v1/witness` gains
  `modes: ["witness-executor", …]` with `"requester-executor"` in it **only at `1`**; `modesRestricted:
  ["requester-executor"]` at `restricted`; and the **publication contract for restricted membership** below;
  `verifierSessions: { path,
  upgrade, maxLifetimeMs, idleMs, maxBytesEachWay, maxBufferedBytes, signatureMaxAheadMs, concurrent: { total,
  perAddress, perPayer }, pending: { total, perAddress, perPrincipal }, authenticationBudgetMs, attachesPerMinute: {
  perAddress, perPrincipal } }` (the published limits of F-6) and the disclosure keys of 8.3. The 0.1.2 toolkit
  reads named fields only (`packages/toolkit/src/witness-client.ts:27-41`), so it keeps working.
- **Publication contract for restricted membership** [O-5, C-1]. One allow-list, published **whenever either
  restriction applies** — the mode is `restricted`, **or** at least one profile is restricted, whatever the mode's
  stage (also at `0`, where a restricted profile is used through `witness-executor`):

  ```
  "restricted": {                       // present exactly when modes or profiles below is non-empty
    "modes":    ["requester-executor"], // [] unless WITNESS_REQUESTER_EXECUTOR = restricted
    "profiles": ["<Router profile id>", …],   // = WITNESS_RESTRICTED_PROFILES
    "payers":   ["<EIP-55 address>", …]       // = WITNESS_REQUESTER_EXECUTOR_PAYERS; the one list for both
  }
  ```

  `modesRestricted` is `restricted.modes` under its own name for readability and must equal it; a catalogue
  entry's `restricted: true` (14.4) must agree with its `profileId` being in `restricted.profiles`. A description
  where these disagree, or where a restriction is named without `restricted.payers`, is malformed → the toolkit
  treats the capability as unavailable (C-1). The list is published because the addresses are public on chain
  anyway and a toolkit must be able to refuse before anything is bought. What each side checks:

  | Mode stage | Profile | Server, new session | Server, new execution | Toolkit, before quoting |
  |---|---|---|---|---|
  | `0` | ordinary | `503 mode_off` | admitted as today | requester-executor home: `mode_unavailable`; witness-executor home: proceeds |
  | `0` | restricted | `503 mode_off` | payer on the list, else `503 admission_off` | requester-executor home: `mode_unavailable`; witness-executor home: `acceptance` and own payer in `restricted.payers`, else `profile_restricted` |
  | `restricted` | ordinary | payer on the list, else `503 mode_off` | admitted as today | requester-executor home: `acceptance` and own payer listed, else `mode_unavailable`; witness-executor home: proceeds |
  | `restricted` | restricted | payer on the list, else `503 mode_off` | payer on the list, else `503 admission_off` | both homes: `acceptance` and own payer listed, else `mode_unavailable` / `profile_restricted` |
  | `1` | ordinary | admitted | admitted as today | proceeds |
  | `1` | restricted | payer on the list, else `503 mode_off` | payer on the list, else `503 admission_off` | both homes: `acceptance` and own payer listed, else `profile_restricted` |

  The toolkit's refusal and the server's agree in every cell (RT-28); the toolkit's is only a courtesy that saves
  the user a payment — the server's is the enforcement. In the text below, `restrictedPayers` means
  `restricted.payers`.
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
  - **Privacy of the published list.** Publishing `restrictedPayers` reveals who takes part in acceptance and links
    those addresses to their on-chain history before any purchase. So: acceptance uses **dedicated test payer
    addresses** created for it (never a participant's ordinary address); each participant is told, before being
    listed, that the address is published in `GET /v1/witness`; and the publication grants nothing by itself —
    F-2 / X-2 still require ownership of the purchase and the recorded payer's signature. The runbook says so.
  - A capability failure never rewrites a configuration: setup that stops leaves the existing file byte-identical.
    A configuration without the field keeps `witness-executor` (its user set it up under that mode's disclosures).
- **Run time: never the other mode** [C-2]. `poc mcp` / `poc serve` still start whatever the witness says. Before
  every paid call of a home in `requester-executor` (in `reserve`, before any quote) the transport requires the
  mode in `modes`, or in `modesRestricted` with `acceptance: true` and its own payer in `restrictedPayers`; **and,
  independently of the mode's stage, when the catalogue entry it is about to quote is marked `restricted` (14.4),
  `acceptance: true` and its own payer in `restrictedPayers`** (else `profile_restricted`, before any quote); if it is omitted, malformed, withdrawn or the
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
   attach was sent, the call ends not verified although the Provider may have been paid. On a slow connection
   (around 1 Mbit/s or below) the session can take longer than the payment credential lasts, with the same result.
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
  toolkit also has a requester-executor mode, where your own machine runs it; that mode is not yet in a released
  toolkit or enabled on the public witness. {BODY} On this page that would change nothing: SubEtha is the requester
  here and operates the demonstration workers, which receive the response." *(Amended 2026-12-06 (coordinator
  decision), task D1. `{BODY}` is `bodyPrivacySentence(BODY_PRIVACY_STATE)` of the protocol module (worker-executor
  design 11, WD-7), today "Whether SubEtha's Verifier or front can obtain the response body has not been
  demonstrated."; it replaces the earlier unconditional clause "and the execution protocol does not disclose the
  response body to SubEtha". The toolkit sentence replaces "The toolkit also offers requester-executor mode", which
  no release supported. At F2 (the release that makes the mode the default and available), **task S** replaces the
  toolkit sentence with "The toolkit also offers requester-executor mode, where your own machine runs it." — for
  that one run S also owns the `mode` entry of `HIRE_DISCLOSURES` in `live/src/hire.ts` and the test that pins it,
  `tests/hire-page/disclosure-texts.test.ts`, and nothing else in those files. The same amendment makes
  `HIRE_DISCLOSURES.verifierSees` and the Verifier paragraph of `live/public/hire.html` end with `{BODY}` instead of
  "It does not see the response body through the protocol.")*
- README "What this does and does not prove": the "Privacy from SubEtha" bullet is split by mode with the texts
  above, including that SubEtha learns the response when it operates the worker or the provider, and that the
  request with its header stays on the witness host in both modes.
- Stage wording [D-5], one of, for the mode and separately for zUSDC, in the README, the toolkit README and
  `docs/ARCHITECTURE.md`: "not built" / "implemented; automated tests passed; acceptance A-1 pending; not enabled on
  the public witness" (amended 2026-12-06 (coordinator decision): the interim stage 1a of requirements O-5, until
  task E2 records A-1; for zUSDC "… acceptance A-6 (a) pending; …", until task E3 records A-6 (a)) / "built and locally tested; not enabled on the public witness" (plus "local
  acceptance incomplete: no Router in the local run" while RT-14 is only partly met) / "in restricted acceptance on
  the public witness; not generally available" / "available on the public witness". The line is changed only by
  task S, which runs once after each of E2, E3, F1, F2 and ZF and sets the line to the stage those records show
  (amended 2026-12-06 (coordinator decision); the record formats are in the header of
  `tests/hire-page/disclosure-texts.test.ts`).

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
| T-11 | 5.1 (sha256 before every call); 5.3 (how it is launched) | RT-10, RT-30 |
| T-12 | 5.3, 5.4, 5.5, section 6 | RT-8, RT-8a |
| T-13 | 5.2 step 7 (one origin, WebPKI, no redirects); the signer signs only the 3.1 text | RT-1, RT-13 |
| T-14 | 3.4, 5.2 step 7 (view read before any retry; bound of 3); 5.6 for the old transport | RT-20, RT-22, RT-23 |
| T-15 | 4.2 steps 11a, 12b; 5.2 step 8 | RT-17, RT-21 |
| T-16 | 4.3 (logs and records of the front); 5.3 "Environment and output" (the binary's output discarded) | RT-14 (markers), RT-2, RT-30 |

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
| RT-8 | R killed at each boundary: after `prepared`; after the supervisor is spawned and before its identity is persisted; after `supervised`; before `attach_sent`; after it with and without S having claimed; after `attached`; after `gate_opened` with the binary running; after `session_done`; during prove with the prover running; between the prove identity write and the directory rename; between the bundle rename and its digest record; after `bundle_ready`. Each: terminal outcome asserted, no second attach except after `404 session_not_found`, the binary started at most once, no process of the dead instance alive, 5.5's retention column exact, spending preserved. Terminal `failed`, `refused`, `unknown` resumed; prove bound reached | E-4, E-5, E-6, M-4 | double, real process kills (as `delegated-kill.test.ts`, `testPausePoint`) |
| RT-8a | Supervisor: no `go` → the binary never starts; control pipe closed before and after the gate; a tool leaving a descendant; supervisor killed with the token-bearing binary alive → recovery kills it; an unrelated group planted on the recorded number, older than the restarted R → not signalled, `cleanup_unconfirmed`; a member without the token; a listing failure; another boot id → empty. `cleanup_unconfirmed`: nothing deleted, next paid call refused. Prove: its own supervisor per attempt; **supervisor death during prove**; crash before identity and counter are persisted (prover never started); the bound across restarts | E-5, T-12 | double (real processes) |
| RT-9 | Dropped stream mid-session: not verified, never re-run, ledger and verdict say so | M-4, T-8 | double |
| RT-10 | Changed binary sha256, missing SRS, witness not advertising the mode, an unroutable payment id: refused before any quote (or, for the id, before the attach) | E-3, C-1 | double |
| RT-11 | Verify and audit: a modified bundle byte, a whitespace-only change, another purchase's bundle → not verified; audit of a good call clean; a `witness-executor` task still audits clean | E-7, E-8, T-9, M-5 | double |
| RT-12 | Delegated: a child call in this mode; mode inherited; tree and node ledgers agree; a lost child session stays charged | C-5, E-9 | double |
| RT-13 | Mode off: the whole existing suite unchanged; `GET /v1/witness` parsed by the 0.1.2 parser; the upgrade request goes only to the configured origin | M-5, F-8, T-13, A-4 | double |
| RT-14 | Local end to end with the real binary and a real local Router (10.1); marker strings in payload and header appear in no file or log of the front or the gateway | A-1 | local real, synthetic evidence; skipped without the Router checkout, the binary and the SRS — a skip is not a pass |
| RT-15 | The first paid testnet run, as A-2: in USDC, in restricted acceptance access (the payer on the allow-list, the toolkit set up with `--acceptance`) | A-2 | real |
| RT-16 | Cross-purchase concurrency: more paid purchases than the caps attach at once, the facts double answering slowly and out of order: accepts never exceed the caps; every exit returns its units | F-6, T-5 | double |
| RT-17 | Delayed authentication → `deadline_too_close`, zero accepts, no record. On R: a late `101` → `failed:deadline_before_gate`, binary never started. Forwarding stops at `sessionBy`; nothing forwarded in the teardown grace | F-4, F-6, T-15 | double |
| RT-18 | Bytes sent with or right after the upgrade request: refused or left unread; zero bytes reach the Verifier before `101` is flushed | F-2, F-5 | double |
| RT-19 | Normal end: the stream closes from each side in turn → `session_done`. Exit 0 with incomplete output, or without the group acknowledgement → failed | E-10 | double |
| RT-20 | Refusal → view `404` → retry → success (`429`, then `503`, then `101`): three preparations, each a fresh directory, forwarder and token, the same nonce, earlier groups gone, one accept. A fourth attempt is not sent, also across a restart. Every terminal code and every claim-consumed code: no second request | E-4, T-14 | double |
| RT-21 | Delayed publication: the store's fsync is held until the signature or a margin has lapsed, or the client has gone → `failed{lapsed_before_dial}`, the claim kept, **zero accepts**, `409 claim_lapsed` | F-4, T-15 | double |
| RT-22 | **Replay after publication.** After a successful claim (the `101` lost on the way, or R killed), R's next request is refused `rate_limited` at step 2, and in a second case `final_order_unavailable` at step 3: R reads the view, finds the record, sends no further attach, ends not verified. The same with the view read returning `404` only when no record exists (control case) | E-4, T-14 | double |
| RT-23 | Old transport: `POST /v1/executions` answered `409 session_exists` → recorded as a terminal refusal; on resume and in `collect` nothing is posted again, also after an execution-view `404` | E-11 | double |

| RT-24 | **Bounded authentication.** Slow unauthenticated clients (headers trickled; headers complete then silence; many at once) and a valid principal attaching from many addresses with a slow facts double: pending never exceeds 16 / 2 / 8; the 15 s budget ends a stuck authentication and returns its unit; excess is refused at once; **zero Verifier accepts** and no session capacity taken by any of them; a real attach still succeeds meanwhile. The published limits in `GET /v1/witness` equal the enforced ones | F-6, T-5, A-11 | double |
| RT-25 | **No downgrade.** Setup against a description with `modes` omitted, malformed (a string; unknown values only), withdrawn (present at the first setup, absent at the second), and restricted-only: stops; non-interactive exits non-zero; the existing configuration file is byte-identical; only the two explicit flags select `witness-executor`; `--acceptance` is required for a restricted mode. Run time: a `requester-executor` home against each of those descriptions and an unreachable one → `mode_unavailable` before any quote, no `POST /v1/executions` sent (counted on the double), `mode.json` unchanged | C-1, C-2, T-5a, A-10 | double |
| RT-26 | **Rollback during a session.** The flag goes `1` → `0` while a session is attached: it finishes and is recorded; a new attach gets `503 mode_off`; the view read answers; the claim survives a gateway restart and a re-enable: a later attach or `POST /v1/executions` for that purchase gets `409`, zero further accepts. Stage changes `0` → `restricted` → `1` → `0`: at each stage the description is exactly section 7's schema for it (`modes`, `modesRestricted` and the `restricted: { modes, profiles, payers }` object present exactly when a restriction applies), and the answers are those of section 7's matrix (asserted in full by RT-28, not restated here); setup refuses `--acceptance` for an address not in `restricted.payers` | O-2, O-5, M-3, A-9 | double; once on the witness host in F1 |
| RT-27 | **Combinations.** One verified call in each of: witness-executor × USDC (existing), witness-executor × zUSDC, requester-executor × USDC, requester-executor × zUSDC | A-8 | double (ZT-6 supplies the zUSDC pair) |

| RT-28 | **Restricted membership.** Every cell of section 7's stage matrix — {mode `0`, `restricted`, `1`} × {ordinary profile, restricted profile} × {session, execution} × {listed, unlisted payer} × {requester-executor home, witness-executor home}: **the server's answer and the toolkit's pre-quote decision are both asserted and must agree** (a cell the toolkit lets through is admitted by the server; a cell the server refuses is refused by the toolkit before any quote); the description publishes `restricted` exactly when a restriction applies, including a restricted profile at mode `0`; a description whose `restricted` parts disagree is treated as unavailable. **The test generates its assertions from section 7's matrix (one table in the test, copied from it), not from prose**: a session needs membership when the mode **or** the profile is restricted; an execution needs membership **only when the profile is restricted** — an ordinary-profile witness execution is admitted as today while the requester mode is restricted. Named cells that must be present: mode `1` × restricted profile on both paths (unlisted refused, zero accepts, nothing started); mode `restricted` × ordinary profile × execution × unlisted (admitted). Also: an unlisted caller without ownership still gets `404` (the list reveals nothing); a payer **removed from the list** still gets its session view and its execution view and bundle, and a new attach or restricted execution is refused; the published `restricted.payers` equals the enforced list | O-5, F-2, T-1, T-2 | double |

| RT-29 | **Session-store failures** (4.3's table), with injected write failures (`fsHooks`) and with **real kills of the gateway process** at each point: before the rename; between the rename and the directory fsync; after the dial and before `attached`; during a terminal write. Each: the stated answer; sockets destroyed and capacity back to full even when the write failed; the stated state after restart; accepts counted (zero for the first two points, one for the others); the view read never answers `404` while the gateway is fatal or the record is unreadable (a corrupted record file planted); **a simultaneous `POST /v1/executions` and attach** for the same purchase with the failure injected into whichever publishes first: neither a second claim nor a start | F-4, M-3, O-2 | double, real process kills |
| RT-30 | **Environment and output of the binary.** R's environment holds marker secrets (a fake funding key variable, a token, `HOME`, a proxy variable); the fake executor dumps the environment it sees and writes markers to stdout and stderr in session and in prove: its environment is exactly the allow-list of 5.3; the output markers appear in no file under the data directory and in no log; the core-dump limit is 0 | E-3, T-16 | double (real processes) |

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
- For Z-16 (14.9), everything about the Coordinator's `POST /p/<providerId>/exact/verify` beyond what the Router's
  own call shows (`src/adapters/inbound/subetha-exact.ts:514-526` in the Router repository: no token, body
  `{ x402Version: 2, paymentPayload, paymentRequirements }`, answer read as `isValid === true`): that it answers
  `isValid: true` only for an open order of that provider id; that an unknown or another tenant's recipient gets
  the fixed `invalid_payment`; that `payTo` is a point-of-sale burn address derived from a per-order salt and the
  Provider's public key; **whether the call has side effects on the order** (binding, rate counters, per-source
  limits) or on a later settle of the same authorization; and **who can submit the signed authorization on chain**
  (`transferWithAuthorization` by any holder, or `receiveWithAuthorization` by the payee only), whether the verify
  path stores it, and whether settle requires the Router's bind — 14.9 assumes the worst case until then. These are from the protocol survey, not
  verified in this repository or in the Router's; task ZR0 establishes them before Z-16 is relied on.

## 13. Carried from reviews into this design

From the independent review of the early protocol draft (design defects, not code defects), all applied above:

| Finding | Where |
|---|---|
| (a) "Retryable" did not prove the claim unconsumed; a replay after publication can be refused early | 3.4 (the column says "this attempt"; only `session_not_found` says "no claim exists"), 5.2 step 7 (view read before any retry), 5.5, RT-22 |
| (b) `session_exists` not terminal in the old transport | 5.6, RT-23; `transport-witness.ts` in the requester lane's ownership (tasks) |
| (c) restrictions absent from the first spec | 3.5, each decided; the id pattern reconciled with the route matcher |
| (d) bounds before parsing; "never throws" scoped; more vectors | 3.5 |

The transport spike's conditions (requirements appendix A) and where each is met:

| Condition | Where |
|---|---|
| Dial the Verifier only after authentication and the one-time claim; never release the claim | 4.2 steps 1–12c, 11b's note |
| No bytes before the `101`; the front echoes the Upgrade token | 4.2 step 1; 3.3; 5.2 step 7 |
| On client end or error destroy the Verifier socket, not just FIN | 4.3 |
| No buffering beyond a bound; 8 MiB per direction; idle ≥ 30 s; session timeout unchanged | 4.3 table |
| The client offers ALPN `http/1.1` only | 5.2 step 7 |
| Below about 1 Mbit/s the credential lifetime is at risk: documented, no link estimation | 4.3 table; 8.1 line 7; 11 |
| The real Caddy still to be checked | 4.1; 11; task B3 |

From the phase 1 reviews (requirements revisions 2 and 3) and where the design meets them: no silent downgrade and
the run-time `mode_unavailable` rule — section 7, RT-25; bounded authentication with numbers — 4.2 step 2, 4.3,
RT-24; the four stages, the "restricted" mark and the published allow-list — sections 7 and 11, RT-26, RT-28;
rollback semantics — section 11, RT-26; restricted membership as an additional condition after authentication,
for new work only — 4.2 step 6, 14.4, RT-28; the allow-list's privacy — section 7.

From gate G0 round 3 (approved the combined draft; carry-overs):

- The prover's fresh token reaches the binary's argument list by the directory rename of 5.4 step 4; supervisor
  death during prove is tested (RT-8a).
- The id and hex patterns in `packages/protocol/src/witness.ts` are private today; the protocol lane may export
  them from that file (one line per pattern) rather than duplicate them.
- `attachSession`'s result carries `sessionBy` and an explicit `releaseCapacity` handle; `onEnd` calls it exactly once,
  including a failure while writing `101` (4.3).
- The fake executor's session and prove arguments, its output fixtures and the `testPausePoint` names are frozen
  in the header comment of `tests/requester-remote/fake-executor.mjs` before the crash harness is written.
- The forbidden-phrase test allows quoted negations and non-claims (8.5). The integration lane's acceptance keeps
  10.1's "partly met" fallback.

## 14. zUSDC inbound for the private purchase [Z-1…Z-16, D-6, D-7, T-17…T-20, A-6, A-7, A-12]

The same private purchase and the same two execution modes; only the inbound leg changes. Router part: the design
note `docs/private-subetha-exact-design.md` in the Router repository (subetha-labs/subetha-router, branch
`task/private-subetha-exact`, `ec61dc6`) is the detailed design; 14.2 summarises it so this document can be reviewed
alone, and what this section relies on was checked in that code (14.1).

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

Summarised from the note's sections 2–4 (paths in the Router repository).

| Change | Where (the note's table) | Requirement |
|---|---|---|
| Accept `sourceRail: "subetha-exact"` on a dynamic profile; table check without a recipient; private-only; allowed in `private.profiles`; total cap `maxUpstreamAmount` + maximum fee ≤ 20,000; the Coordinator settings required when such a profile exists | `src/config.ts` | Z-1 |
| Build the adapter when a private profile uses it; map the profile to the single `subetha-exact` rail; keep the decorative `source.payTo` out of the operator set | `src/main.ts` | Z-1 |
| Refuse non-private use (`private_only_profile`); record `payer` for this rail on the settle row | `src/core/dynamic.ts` | Z-1, Z-3 |
| Rail type; catch `InboundOfferError` from `createOffer` in the private quote (→ `source_offer_unavailable`); require `eventId` for this rail (→ `private_inbound_identity_missing`); `release` before the issuance reservation; the `complete` report | `src/core/private.ts` | Z-2, Z-4 |
| Do not list a recipient for this rail | `src/http/projection.ts` | Z-1 |
| The local payer tool treats a zUSDC offer on 84532 as a signed x402 inbound, not a burn-sale | `tools/private-payer.ts` | Z-5 |

**Config surface.** A dynamic profile with `sourceRail: "subetha-exact"`, listed in `private.profiles` (its
`source.payTo` stays a required but unused field, as for the `subetha` rail today). Host settings:
`ROUTER_SUBETHA_EXACT_FACILITATOR_URL` (`https://facilitator-testnet.subethalabs.com/p/<provider id>`) and
`ROUTER_SUBETHA_EXACT_TOKEN_FILE` (0600); optionally `ROUTER_SUBETHA_EXACT_SETTLE_FACILITATOR_URL` with its
`…_SETTLE_TOKEN_FILE` (required together when the settle target is SubEtha's own);
`ROUTER_SUBETHA_EXACT_OFFER_SECONDS` widens the offer window. Default off: nothing changes without such a profile.

**Quote subject** for such a profile: `source.rail: "subetha-exact"`; `network: eip155:84532`; `asset` the zUSDC
address; `amount` = upstream price + the profile fee (fixed per quote); `payTo` = **the order's own address**;
`offer.extra.expiresAt` = min(order expiry, now + the offer window (120 s by default)), **in Unix seconds** (3.7);
`offer.extra.name` / `version` = `zERC20 USD Coin` / `1`;
`challengeNonce` = the order id = the `quoteId`; `fundsMoveOnCredential: false`; `private.inbound.payTo` repeats the
address. Hard cap: total ≤ 20,000 base units.

**Security argument (one payment → one order → one issuance)** [Z-2, T-17]: the signature covers the order's own
address, the value and nonce = order id, and preflight rejects any other; the token consumes `(from, nonce)` once on
chain and the Coordinator binds one authorization per order; the Router's reservation refuses a second issuance for
the same `txRef|eventId` or the same intent, across restarts and across its other entry; the offer's route binding
hashes profile, method, URL and intent. Unknown settlement outcomes stay durable `unknown`; nothing is refunded.

**Tests** [Z-5] (fixture Coordinator, `tests/fixtures/subetha-exact-facilitator.ts`): config — accepted only in
`private.profiles`; wrong asset or network refused; total above 20,000 refused; settings missing refused. Core — the
happy path with `eventId`, payer and release; replay of a credential on a second quote (`nonce_mismatch`); wrong
recipient, amount, asset (`credential_mismatch` / `offer_mismatch`); expired order (`offer_expired`,
`approval_expired`); Coordinator down at quote (`source_offer_unavailable`), at verify, at bind or reconcile
(`unknown`, never `not_sent`); release refused or unknown → `paid_undelivered`, no issuance, `failed` reported;
missing `eventId`; the same `txRef|eventId` across the private and the other entry (`private_issuance_duplicate`);
a non-private quote on the profile; the listing carries no recipient. Then the Router's types check and full suite.

No startup sweep for `delivered_private` completions in this version (the note's open question 4): the inspect tool
shows them; accepted.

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
type InboundAsset = "usdc" | "zusdc";                       // the discriminator, everywhere (pins, records, non-claims)
type InboundPin =
  | { asset: "usdc";  network: string; assetAddress: string; payTo: string }                    // as today
  | { asset: "zusdc"; network: "eip155:84532"; assetAddress: "0x32c83780bc6Ac14e8A2938d4Fd192d3721ef3D9f";
      rail: "subetha-exact"; domain: { name: "zERC20 USD Coin"; version: "1" }; maxAmount: 20000n };
```

**Names** (renamed for consistency after the phase 3 review; no behaviour changes). The discriminator is always
called `asset` and is `"usdc"` or `"zusdc"`; a token's contract address is always called `assetAddress` in the
new shapes (pins, the catalogue's `inbound` entries, `inboundAssetOf`'s result). The **existing** mandate field
`mandate.inbound.asset` (`packages/protocol/src/types.ts:49`) and the quote's and the offer's `asset` hold the
**address** today and are not renamed or changed: the discriminator is *derived* from the mandate by
`inboundAssetOf(mandate.inbound)` (network + address → `"usdc"` / `"zusdc"`, anything else refused) and is never
stored in the mandate. To keep `inbound.asset` unambiguous, the per-call record of section 6 is the member
**`inboundPayment`** (not `inbound`) in `call.json`, the ledger line and the verdict.

Checks for the `zusdc` pin, all before the key is read, each a fixed refusal code:

| Check | Refusal |
|---|---|
| quote `source.rail` = the pin's `rail`; the quote's and the offer's `network` and `asset` (an address there) = the pin's `network` and `assetAddress` | `inbound_asset_mismatch` (existing) / `inbound_rail_mismatch` |
| offer `extra.name` / `extra.version` = the pinned domain (not merely "present") | `inbound_domain_mismatch` |
| offer `extra.challengeNonce` = the quote id in the rail's nonce form (the Coordinator's order id; the exact encoding is frozen with a vector from a recorded Router quote) | `inbound_nonce_mismatch` |
| offer `extra.expiresAt` (Unix seconds) `* 1000` ≤ the quote's `approval.deadlineMs` (milliseconds, `agents/requester/src/policy.ts:123-124`), and the signer sets `validBefore` = `extra.expiresAt` unchanged, in seconds | `inbound_validity_mismatch` |
| **requester-enforced remaining lifetime, with the units stated** (3.7): `extra.expiresAt` is in **Unix seconds** (the Router emits `min(order expiry, nowSec + offer seconds)`, *Router:* `src/adapters/inbound/subetha-exact.ts:427`, and the signing helper signs that value unchanged as `validBefore`, `packages/router-client/src/x402-payer.ts:51`), R's clock is in milliseconds. First the value is validated: a JavaScript number that is a safe integer, > 0, and ≤ 4,102,444,800 (the year 2100 in seconds, which also rejects a value given in milliseconds). Then `MIN_ZUSDC_AUTHORIZATION_REMAINING_MS` (10,000) ≤ `extra.expiresAt * 1000 - nowMs` ≤ `MAX_ZUSDC_AUTHORIZATION_LIFETIME_MS` (150,000). Checked at the policy check **and again immediately before the signer**, with vectors in the Router's real format at both: remaining 150.000 s accepted, 150.001 s refused (a clock 1 ms earlier), 10.000 s accepted, 9.999 s refused, a value in milliseconds, a float, a string, 0, a negative, `2^53`. The Router's offer window is normally 120 s but its `ROUTER_SUBETHA_EXACT_OFFER_SECONDS` can widen it (14.2), so the bound is R's own, not the Router's; an offer valid for longer is refused, never signed with a shortened `validBefore` (the Router checks the signed validity against its offer) | `inbound_validity_too_long` |
| total ≤ the mandate's per-call cap (existing) and ≤ 20,000 | `per_call_cap_exceeded` / `rail_cap_exceeded` |
| offer recipient = the quote's inbound recipient (existing rule) — **and nothing else**: there is no pinned recipient to compare with | `inbound_recipient_mismatch` |
| `fundsMoveOnCredential` is false | `inbound_funds_move_on_credential` |

Every statement in this document that an unreleased or lost zUSDC authorization is exposed "for a bounded time"
means this 150 s bound that R enforces, not the Router's 120 s default.
The existing "deadlines re-read immediately before signing" (`plan-call.ts:252`) covers the quote window [Z-8]: a
lapsed quote ends `not_signed`, the reservation stays charged (existing rule). The recipient of each zUSDC payment
is written to the call record and the ledger line (it is public on chain), so the audit and the report show where
each payment went.

### 14.4 Mandate, configuration, catalogue [Z-9, Z-10]

- `Mandate.inbound` stays `{ network, asset }` (`packages/protocol/src/types.ts:49`): the asset address **is** the
  choice. A new `inboundAssetOf(mandate.inbound)` in the protocol package maps it to the discriminator `asset: "usdc" |
  "zusdc"` with `assetAddress`, symbol, decimals and explorer base, and refuses any other asset; every text and check derives from it. No mandate format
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
  - **Execution is restricted, and enforced on both paths, by profile as well as by mode.** The front requires
    membership for a session whenever the mode is restricted **or** the purchase's `facts.profileId` is a
    restricted profile (4.2 step 6), so a generally available mode does not open a restricted profile.
    For executions the gateway gains the same rule, in the same place of its order: `POST /v1/executions` for a
    purchase whose `profileId` (from the facts) is in `WITNESS_RESTRICTED_PROFILES` is admitted only when the payer
    established by witness 4.2 step 9 is on the allow-list; otherwise `503 admission_off`. It is an **additional**
    condition after X-2's checks, evaluated on trusted facts; unknown and unauthorized stay `404`; it applies to
    **new** executions only — witness 4.2 step 4 (the existing record, X-4) comes first and `GET
    /v1/executions/{id}` never consults the list, so retrieval and recovery (X-5) are unchanged for a payer later
    removed from it.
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
| ZT-3 | Window: a quote lapsing between the policy check and the signer → `not_signed`, reservation kept. Lifetime bound: an offer expiring 151 s ahead (a widened Router window) → `inbound_validity_too_long`, the signer double never called; 150 s accepted; the bound re-checked at the signer with a clock that moved | Z-8, Z-6 | double |
| ZT-4 | Setup and configuration: opt-in only when advertised; old configuration = USDC; `create_mandate` refuses an API without the asset; the 0.1.2 catalogue parser reads the new catalogue | Z-9, Z-10 | double |
| ZT-5 | Texts: ledger, verdict, report, task report and MCP answers of a zUSDC task say "test zUSDC" with six decimals and name the per-order recipient; a USDC task is byte-identical to today's golden output | Z-11, T-20 | double |
| ZT-6 | One zUSDC call end to end in each execution mode on doubles (the Router double issuing a per-order address); delegated: a child call under a zUSDC root | Z-6…Z-11, C-5 | double |
| ZT-7 | Local real, A-6 (b): a local Router with the rail on, against the real testnet Coordinator, with the Router's payer tool and then with this repository's requester | A-6 | local real; **waits for OA-4, OA-5** |
| ZT-8 | A-7 on the witness; with Z-16 configured, the call records `coordinator_verified` | A-7, A-12 | real; **waits for OA-2, OA-3, OA-5** |
| ZT-9 | Recipient check (14.9) against a stand-in Coordinator: `isValid: false`; the fixed `invalid_payment`; another provider id's order; HTTP 500; a timeout; a body that is not JSON, has no boolean `isValid`, or exceeds the bound; a redirect → each refused **before release** (the Router double receives no purchase; counted outside the code), ledger `signed` then `not_released`, reservation kept, no repurchase on resume; `isValid: true` → released once; the request goes only to the pinned origin and provider id and carries no credential of R's; not configured → `not_configured` and D-6's lines shown | Z-16, A-12, T-18 | double |
| ZT-9a | A stand-in Coordinator that **keeps the authorization and settles it** (the chain double records a transfer to the signed `payTo`) while answering an error, a timeout, or `isValid: false`: R releases nothing to the Router, records `not_released` with "payment outcome unknown", keeps the reservation as spent, never records "not paid", never repurchases; the report shows the payment as possibly made | Z-16, T-18 | double |
| ZT-10 | Crash between signing and the check, and between the check and the purchase: resume records the call uncertain and never repurchases (the existing "signed, no outcome" rule) | Z-16, E-4 | double |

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

### 14.9 Buyer-side recipient check through the Coordinator [Z-16, A-12, ZD-5]

Owner direction (2026-12-05): the payer should not learn the Provider's withdrawal address, so a Coordinator-side
statement is the preferred way to let the payer check the per-order recipient. No protocol change is needed.

**What is known.** Verified in the Router repository: the Router itself calls the Coordinator's `POST
<facilitator URL>/exact/verify` without a token, with `{ x402Version: 2, paymentPayload, paymentRequirements }`, and
reads the answer as `isValid === true` (`src/adapters/inbound/subetha-exact.ts:514-526`); the facilitator URL has
the form `https://facilitator-testnet.subethalabs.com/p/<provider id>`. **From the protocol survey, not verified in
this repository:** `payTo` of a `subetha-exact` order is a point-of-sale burn address derived from a per-order salt
and the Provider's zERC20 public key; the offer's requirements carry only `extra.{name, version}` (no order id,
salt or signature); the endpoint takes a **signed** payment authorization and answers `isValid: true` only when
`payTo` is an open order of **that** provider id, and the fixed `invalid_payment` for an unknown or another
tenant's `payTo`. **Not known:** whether the call has side effects (section 12). Task ZR0 settles these first; if
the endpoint cannot be relied on, **Z-16 is dropped and D-6 applies** — nothing else in section 14 depends on it.

**Pins** (public values). The Coordinator origin is a reviewed constant of the toolkit
(`packages/toolkit/src/pins.ts`: `https://facilitator-testnet.subethalabs.com`). The witness Router's Provider id is
published in `GET /v1/witness` with the zUSDC inbound entry (`coordinator: { origin, providerId }`); setup refuses
an origin other than the pinned constant, shows the provider id and records it. **The user has nothing independent
to compare the provider id with at setup**; the pin protects against *later* substitution, as the Router-recipient
pin does for USDC. A changed provider id stops `poc mcp` until setup is run again. `PocConfig.coordinator?: {
origin, providerId }`; absent → the check is `not_configured`.

**Flow** (in `plan-call`, zUSDC only, between today's steps "sign" and "purchase"):

1. `call_reserved` (unchanged) → the pin checks of 14.3 → sign → `call_signed` (unchanged).
2. Build the request from the signed credential and the quote's offer, in the shape the Router sends (frozen from
   ZR0's recorded exchange). `POST https://<pinned origin>/p/<pinned providerId>/exact/verify`: no credential of
   R's, no redirects, WebPKI, **5 s** for the whole exchange, one attempt, response body at most 4 KiB.
3. Release rule: **only** HTTP 200 with a JSON object whose `isValid` is the boolean `true` → proceed to
   `privatePurchase` and record `inboundPayment.recipientCheck: "coordinator_verified"`. `isValid: false` or `invalid_payment` →
   `"refused"`. Anything else (timeout, other status, unreadable, oversized) → `"unavailable"`. In both cases the
   authorization is **not** sent to the Router.
4. Not released: ledger `call_purchase { outcome: "not_released", reason: "recipient_check_refused" |
   "recipient_check_unavailable" }`; the call ends not verified, and the call is never bought again automatically.
   **The reservation stays charged, as spent-or-unknown** (the existing rule: from the ledger reservation on, the
   amount counts as spent on every path). The record says "signed, sent to the Coordinator, not released to the
   Router; payment outcome unknown".
5. A crash between steps 1 and 3, or between 3 and the purchase answer, resumes by the existing "signed, no
   outcome" row: status read, recorded uncertain, never repurchased (ZT-10).

**The exposure this check creates — stated exactly.** The check needs a *signed* authorization. An EIP-3009
`transferWithAuthorization` signature can be submitted on chain by **anyone who holds it**; the funds can then go
only to the signed `payTo`, for the signed value, before `validBefore`. So from the moment R sends the
authorization to the Coordinator, the Coordinator — or anyone who obtains it from there or on the way — could
settle it **without the Router's purchase or bind**: R would have paid the order's address and received no call.
Consequences taken into the design:

- A refusal, an error or a timeout of the check **cannot establish non-payment**, and the expiry of `validBefore`
  does not undo a settlement that happened before it. R never records "not paid" after step 2; only "outcome
  unknown" (step 4), within the mandate and the 150 s lifetime bound of 14.3 for when a settlement can still occur.
- What is **not known** and is ZR0's to determine, from the protocol source and the zUSDC token contract: which
  submission rule the deployed authorization follows (`transferWithAuthorization`, submittable by any holder, or
  `receiveWithAuthorization`, submittable only by the payee); whether the Coordinator's verify path stores the
  authorization; whether its settle requires the Router's bind. Until ZR0 answers, the design assumes the worst
  case above.
- **Why dropping Z-16 is an adequate fallback**: without Z-16 the requester never sends the authorization to the
  Coordinator at all — it goes only to the Router, as for USDC — so the exposure above does not exist; what remains
  is Z-7's trust in the Router's quote, disclosed by D-6.
- **Can the check come before signing?** Not with today's endpoint. Per the survey it is signature-first: it takes
  a signed authorization and nothing else. A check with something unusable (a zero-value, a dummy or an
  already-expired authorization) would work only if the endpoint accepted such input and still answered about the
  recipient, which **must not be assumed** and is not designed. **Conclusion: with today's endpoint the check costs
  this exposure of the authorization to the Coordinator; the Coordinator-signed order statement of 14.10 removes
  it** (verified offline, before signing, nothing shown early).

**What the check changes, and the trust it rests on** [Z-7, D-6]. "Trust the Router's quote for the recipient"
becomes: **the requester relies on the Coordinator's truthful statement, and on the Provider identity selected at
setup** (which it could not compare with anything independent). It is a statement, not a cryptographic proof.
Failures are masked (one fixed refusal), so R cannot tell why. The Coordinator learns R's network address, and the
authorization before the Router does. The payer never learns the Provider's withdrawal address. It adds one round
trip inside the quote window.

**Strings.** Before signing (the check has not happened yet), the first zUSDC disclosure line of 14.6 ends: "…
Before this payment is released to the Router, SubEtha's Coordinator will be asked whether the receiving address is
an open order of the witness Router's Provider registration; this requester cannot verify the answer
cryptographically, and it relies on the Provider registration recorded at setup." and one line is added: "To ask,
this requester sends the signed payment to the Coordinator first. Whoever holds a signed payment could submit it;
if the check fails or times out, this requester cannot tell whether the payment was made, and counts it as spent."
After a verified check, the verdict's second zUSDC non-claim reads: "that the receiving address was proven to be
the Provider's: SubEtha's Coordinator stated that it is an open order of the witness Router's Provider
registration recorded at setup, and the requester could not verify that cryptographically". Without the check
(`not_configured`), 14.6 as written. "Was confirmed" is used only in records written after a verified check.

### 14.10 Stronger recipient checks: next, not in this increment

| Option | What it gives | Cost | Owner's preference |
|---|---|---|---|
| **A Coordinator-signed order statement** | The quote carries the Coordinator's signature over (provider id, order id, recipient, amount, expiry); R verifies it offline against a pinned Coordinator key, **before signing**; no extra round trip, and **no authorization leaves R before the purchase, so the exposure of 14.9 disappears** | A Coordinator signing key and its publication; about 150–250 lines on the Coordinator; the Router passes the statement through | **Preferred** |
| Disclosing the per-order salt | R recomputes the recipient from the salt and the Provider's zERC20 public key | Reveals to the payer the linkage between the order and the Provider's public key | Not preferred, for that reason |

Both are recorded so the choice is not re-derived; neither is designed here.

## 15. Traceability: requirement → design → test

Every requirement id of the requirements document. "—" in the test column is a stated gap (below the table).

| Requirement | Design | Tests |
|---|---|---|
| M-1 trust rules unchanged | 2, 5 (W receives nothing new), 7 | RT-12, RT-13 |
| M-2 G-5 reading | 5.2 step 3 | RT-7 |
| M-3 one claim per purchase | 4.2 mutex, steps 4, 12a | RT-4, RT-26 |
| M-4 lost session: not verified, never re-run | 5.2 steps 6–9, 5.5 | RT-8, RT-9 |
| M-5 default path unchanged | 6, 7 | RT-11, RT-13 |
| M-6 binary, worker protocol unchanged | 2, 5.1 | RT-10, RT-13 |
| F-1 attach and state read | 3.2, 3.6, 4.2 step 1 | RT-1, RT-6, RT-29 (never a false `404`) |
| F-2 authentication before any Verifier byte | 3.1, 4.2 steps 1–10 | RT-1, RT-2, RT-18 |
| F-3 facts-only loopback target | 4.2 step 11 | RT-3 |
| F-4 one durable claim, re-check before connecting | 4.2 steps 4, 12a–12c; 4.3 (storage failures) | RT-4, RT-21, RT-29 |
| F-5 opaque stream, bounded buffering, timing, full close | 4.3 | RT-5, RT-18 |
| F-6 published, finite limits | 4.2 steps 2, 11b; 4.3 table; 7 (`verifierSessions`) | RT-5, RT-16, RT-24 |
| F-7 payload-free logs and records | 4.3; 5.3 | RT-2, RT-14 (markers) |
| F-8 capability advertised, old toolkit reads it | 7 | RT-13, RT-25 |
| F-9 enumerated contract with vectors | 3 (3.4, 3.5) | RT-1 |
| E-1 only "who runs it" changes | 2, 5.6, 6 | RT-11, RT-12, RT-27 |
| E-2 loopback endpoint | 5.2 step 3 | RT-7 |
| E-3 binary checks and launch | 5.1 (sha256), 5.3 (environment allow-list, output discarded, argument vector, core dumps) | RT-8a, RT-10, RT-30 |
| E-4 latch, authoritative "no claim" before a retry, bound | 3.4, 5.2 steps 6–7, 5.5 | RT-8, RT-20, RT-22 |
| E-5 containment | 5.3, 5.4 | RT-8, RT-8a |
| E-6 plaintext retention | 5.3, 5.4, 5.5, 6 | RT-8 |
| E-7 verification unchanged | 5.6 | RT-11 |
| E-8 audit | 6 | RT-11 |
| E-9 mode per task | 7 (`mode.json`) | RT-12, RT-25 |
| E-10 what success is | 5.2 step 9 | RT-19 |
| E-11 old client: "session exists" is final | 5.6 | RT-23 |
| C-1 default; no downgrade; the acceptance exception | 7 | RT-25, RT-26 |
| C-2 run time: never the other mode | 5.1, 7 | RT-25 |
| C-3 `/hire` stays | 7, 8.4 | hire-page string test (lane D) |
| C-4 machine requirement and slow-link statement at setup | 7, 11 | RT-25 (setup output asserted) |
| C-5 delegated hires | 7 | RT-12, ZT-6 |
| O-1 no new port; no executor or proof on the host | 4.1, 11 | RT-15 (the host shows no execution) |
| O-2 rollback by one switch | 7, 11 | RT-6, RT-26 |
| O-3 session record retention | 4.3 | RT-6 (non-terminal never evicted) |
| O-4 monitoring | 11 | — |
| O-5 stages of availability | 7, 11, 14.4 | RT-26, RT-28 |
| O-6 testnets only | 14.3 (network pinned), 11 | ZT-2 (another network refused) |
| D-1 what must be said, new mode | 8.1, 8.2, 8.3 | string-equality tests (lanes A, C) |
| D-2 unchanged statements | 8.1 lines 1–2, 8.2 | existing tests |
| D-3 forbidden phrases | 8.5, 14.6 | forbidden-phrase test (lane D) |
| D-4 `/hire` statement | 8.4 | hire-page string test |
| D-5 stage wording | 8.4 | forbidden-phrase / stage-line test (lane D) |
| D-6 zUSDC recipient disclosure | 14.6, 14.9 | ZT-5, ZT-9 (the lines shown) |
| D-7 what may and may not be claimed with zUSDC | 14.6, 8.5 | forbidden-phrase test |
| T-1…T-16 | section 9 (one row each) | as section 9 |
| T-17 one payment, one order | 14.2 | ZT-1 |
| T-18 pins before signing | 14.3, 14.9 | ZT-2, ZT-3, ZT-9 |
| T-19 no token value anywhere public | 14.8 | — |
| T-20 asset named correctly | 14.5 | ZT-5 |
| A-1 local end to end | 10.1 | RT-14 |
| A-2 first paid run (USDC) | 11 (stages) | RT-15 |
| A-3 a failing test per threat; outside counters; real kills | 9, 10 | the suite's structure (reviewed, not a test) |
| A-4 mode off: suite unchanged; old toolkit | 7 | RT-13 |
| A-5 costs stated; limits in force | 7, 11 | RT-24 (published = enforced), RT-25 |
| A-6 zUSDC local | 14.7 | ZT-1…ZT-7 |
| A-7 zUSDC paid run | 14.8 | ZT-8 |
| A-8 combinations | 14.7 | RT-27, ZT-6 |
| A-9 rollback | 11 | RT-26 |
| A-10 no downgrade | 7 | RT-25 |
| A-11 limits | 4.2 step 2 | RT-24 |
| A-12 recipient check | 14.9 | ZT-9, ZT-8 |
| Z-1…Z-5 Router | 14.1, 14.2 | ZT-1 |
| Z-6 what R pins | 14.3 | ZT-2 |
| Z-7 recipient not pinned | 14.3, 14.6, 14.9 | ZT-2, ZT-5 |
| Z-8 window | 14.3 | ZT-3 |
| Z-9 asset per mandate, opt-in | 14.4 | ZT-4 |
| Z-10 catalogue advertises inbound assets | 14.4 | ZT-4 |
| Z-11 texts name the asset | 14.5 | ZT-5 |
| Z-12 `/hire` and live demo stay on USDC | 14.5 | hire-page test (unchanged strings) |
| Z-13 dedicated Provider; main token never on the host | 14.8 | — |
| Z-14 test funds | 14.8 | — |
| Z-15 restricted stage: execution restricted, purchase bounded | 14.4, 14.8 | RT-28 (execution); — (the Router's limits) |
| Z-16 recipient check through the Coordinator | 14.9 (flow, exposure, trust), 14.3 (150 s bound) | ZT-9, ZT-9a, ZT-10, ZT-3, ZT-8 |

**Gaps, stated.** O-4 (monitoring), T-19 and Z-13 (where a token is placed), Z-14 (funding) and the Router-side
limits of Z-15 are operational: they are checked by the rollout's runbook and recorded in the acceptance record,
not by an automated test in either repository. A-3 is a property of the test suite that the reviews check. Every
other id has at least one test.
