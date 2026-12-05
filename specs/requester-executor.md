# Requester-executor mode: requirements, design, tasks

Status: v1.3 draft, 2026-12-05. **Spec only: nothing here is built, deployed or enabled.** v1.1 applied gate G0's
first review; v1.2 the transport spike B0 (PASS WITH CONDITIONS; 10.2) and the owner's instruction to proceed
without a schedule constraint; v1.3 applies G0's second review (section 16) and adds the implementation briefs
(10.5). Branch `task/requester-executor` from `origin/main` `d3c3b02`. Router facts were read in the Router
checkout at `origin/main` `ec61dc6` (paths marked *Router:*); nothing was run, contacted or changed.
Everything in [`witness-requirements.md`](witness-requirements.md), [`witness-design.md`](witness-design.md) and
[`delegated-d.md`](delegated-d.md) stays in force; this document only adds. Section numbers such as "witness 4.2"
refer to `witness-design.md`; ids such as G-1, X-2 to `witness-requirements.md`.

Owner decision applied (2026-12-05): build the **small form**, **R = payer = executor**. The larger form (the hired
worker is the executor) is section 12 only. Open owner decisions are section 13.

## 0. Summary for the owner

- **What changes for the user.** A toolkit user can choose a second mode in which their own machine, not SubEtha's
  executor, makes the paid API call and produces the proof. Hiring, budgets, workers and the record look the same.
- **What SubEtha stops seeing.** The API's response body during the call. SubEtha's executor is not used at all.
- **What SubEtha still sees.** The request (address, path and the payment header, which SubEtha's own Router issued
  and keeps on its host), the status line and receipt header, who paid and how much, sizes and timing, and the
  network address the user's machine connects from. The provider still sees SubEtha's address, not the user's.
- **Not hidden afterwards.** The requester hands the verified response to the worker it hired. If SubEtha runs that
  worker (as it does for the demonstration names) or the API itself, SubEtha learns the response that way.
- **What it costs.** The proof runs on the user's machine: about 4.2 s and about 1.5 GiB of memory per call on an
  Apple-silicon Mac (measured in spike B0); about 18 s and under 1 GB on the demo host. Plus one connection to
  SubEtha held open for the session (under half a second on a good link; tens of seconds on a very slow one, where
  the call can fail).
- **New failure.** A purchase allows one session. If the connection drops, or the machine stops, after the session
  was requested, the call is **paid but not verified**. It is never repeated and nothing is refunded.
- **Trust.** Still a statement to someone who trusts SubEtha's Verifier and Router; not a trustless proof.
- **The public `/hire` page stays in the old mode.** There SubEtha is the requester, so the new mode hides nothing.
- **No Router change, no new public port, no change to the published binary.** One switch turns the mode off.

## 1. What changes, in one paragraph

In witness design (c) the requester R pays the witness Router, and **SubEtha's executor** on the witness host runs the
TLS session and the proof, so SubEtha sees the request and the response in plaintext. In **requester-executor mode** R
runs `delivery executor-session` and `delivery executor-prove` **on its own machine**. The session's counterpart is
still the purchase's loopback Verifier on the witness host, reached through a new **authenticated Verifier front**
(`GET /v1/verifier-sessions/{paymentId}`, an HTTP/1.1 Upgrade to an opaque byte stream on the existing 443 site) and a
**loopback forwarder** on R's machine. The published `delivery` binary, the Router, the worker protocol and the trust
rules G-1…G-5 do not change. SubEtha's executor is not used. **The execution protocol does not disclose the response
body to SubEtha's Verifier or front. R subsequently supplies response data to W; SubEtha learns that data if it
operates W or P. Request plaintext, including the payment header, remains available on the witness host.**

**Finding that corrects the starting assumption.** R already does more than "pay": in witness mode today R itself
receives the purchase answer (released header, release, Verifier address, deadlines), stores the header
(`agents/requester/src/plan-call.ts:290-292`) and runs `payer-finalize-order` (`plan-call.ts:318-344`). The gateway
never consumes the purchase answer; it takes the final order from the Router's facts read (`witness/src/gateway.ts:396`,
`:701`). So R **already holds** the payment header for its call, and the Verifier address **is already** among the
facts the gateway reads (`witness/src/router-facts.ts:78`, `:110`; *Router:* `src/core/private.ts:1234`). Only two
steps move to R (section 5.2), and **no Router change is required**.

## 2. Roles and data

Roles are those of witness-requirements section 2. Changed cells in **bold**.

| Role | Holds — witness-executor (today) | Holds — requester-executor (new) |
|---|---|---|
| R | Funding key; per-order delivery secret; `ownerKey`; the released header and final order of its call (`calls/<n>/payment_header.json`, `order_final.json`); ledger | The same, **plus the TLS client state, the session secret (`executor/private/secret.json`: plaintext payload and blinder) and the proof witness, for the duration of session and prove** |
| S-Router | Outbound key; purchase state; the final order with the issued header, written to its per-purchase work directory (*Router:* `src/core/private.ts:696-701`) | Unchanged: **request plaintext, header included, stays on the witness host** |
| S-Executor | Released header, TLS client state, proof witness | **Not used. No executor process runs on S for the call** |
| S-Verifier | Its session view | Unchanged |
| S-Front (new, in the gateway process) | — | **Nothing durable but a session record (ids, digests, byte counts, times). Relays the executor↔Verifier stream** |
| W | The response text R supplies after verification (`agents/requester/src/hire.ts:701-704`) | Unchanged (W still only names an API id; G-3, K-7) |
| P | As today | Unchanged |

Who sees what, per call:

| Data | witness-executor | requester-executor |
|---|---|---|
| Request line, `Host`, payment header | R, S-Router (issued it), S-Executor, S-Verifier, P | R, S-Router, S-Verifier (and S-Front, same bytes), P |
| Status line, receipt header | R, S-Executor, S-Verifier, P | R, S-Verifier, P |
| **Response body (plaintext) during the call** | R, **S-Executor**, P | R, P; **not disclosed to S-Verifier or S-Front by the execution protocol** |
| Response text after verification (cut to 2,000 characters) | R, and W once R supplies it | The same. **SubEtha learns it if it operates W** (it operates the demonstration workers) **or P** |
| Response body ciphertext, its length (`body_len` in the Verifier record) | S | S |
| Bundle (ciphertext to R's key + proof) | S-Executor produces it; S-Router at attest | R produces it; S-Router at attest |
| Payer address, amount, payment ids, timing | S | S |
| R's network address | S (Caddy, per-address limits) | S (the same, **plus one long-lived connection per call**) |
| Who the provider sees connecting | SubEtha's address (the Verifier dials in proxy mode) | Unchanged: **SubEtha's address, not R's** |

**What SubEtha still learns in the new mode:** host, path and method; the payment header (its own Router issued it
and holds the final order on the witness host); the payer and the amounts; status line and receipt header; sizes
(request, response ciphertext, body length); timing; R's address at the front; that R ran a session at all; and the
response text itself whenever SubEtha operates the worker R supplies it to, or the provider. The execution protocol
alone does not give it the response body. That the Verifier does not see the body in proxy mode is the lab's
documented property (witness-requirements section 2); it was **not re-derived** here.

## 3. Requirements

"Must" unless marked *(cut-able)*; the cut order is section 10.4.

### 3.1 Mode and trust (M)

| Id | Requirement |
|---|---|
| M-1 | G-1…G-5, K-1…K-8 and the delegated rules DB-1…DB-7 hold unchanged. W receives no payment credential, no Verifier address, no front address and no final order. |
| M-2 | G-5 reading: R opens no listener reachable from another host. The forwarder (E-2) binds `127.0.0.1` on an ephemeral port, accepts one connection, and exists only while one session runs. Every exchange with S is initiated by R. |
| M-3 | A purchase has **at most one** of: a witness execution (X-4) or a verifier session. The first durable latch wins; the other path answers `409` and starts nothing. |
| M-4 | A paid call whose session is lost (dropped connection, crash on either side, deadline) ends **not verified**, is not refunded and is **never re-run against the provider**. Disclosed before signing (section 6). |
| M-5 | With the mode off (capability flag off, or R configured for `witness-executor`) every existing path, record and test is unchanged. Existing hires and evidence stay readable and auditable. |

### 3.2 Verifier front on the witness host (F)

| Id | Requirement |
|---|---|
| F-1 | S offers `GET /v1/verifier-sessions/{paymentId}`: with `Upgrade: subetha-verifier-stream/1` it attaches the caller to the purchase's Verifier; without it, it returns the session view *(the view read is cut-able)*. No other route changes. |
| F-2 | **No byte reaches the Verifier and no Verifier accept is consumed before the caller is fully authenticated** by the X-2 rule set: Router principal + `ownerKey` validated by the Router's own purchase read (unknown and unauthorized alike), and an EIP-191 signature **by the purchase's recorded inbound payer** over the session-request text (section 5.3), which binds witness origin, payment id, order id, intent digest, final-order digest, a nonce and an expiry. The final-order digest must equal the one S derives from its own purchase state (fail closed). |
| F-3 | The dial target is `127.0.0.1:<port>` taken **only** from S's purchase facts (X-3). No request field, header or path part selects a host or port. |
| F-4 | One attach per purchase: a durable `attaching` record is published before the dial (the latch, M-3). A second attach, a replay of the same signed request, or an attach after an execution exists returns the existing record's view with `409` and dials nothing. |
| F-5 | The stream is opaque and bidirectional, with TCP backpressure end to end, no application buffering beyond one socket buffer per direction, no reframing, `TCP_NODELAY` on both legs. When the client leg ends or errors, the front **destroys** the Verifier socket (a FIN alone is not enough, B0); when the Verifier leg ends, it destroys the client leg. |
| F-6 | Limits: per-principal and per-address attach rates; a global and a per-address concurrent-session cap, **acquired atomically after authentication and before the latch, and released on every exit**; forwarding ends at the purchase's `sessionBy`; an idle timeout; a byte cap per direction. The session and credential deadlines are re-checked immediately before the dial. Exceeding any limit closes both legs and ends the session record with a fixed reason. A switch stops new attaches while attached sessions finish. |
| F-7 | Logs and records carry ids, digests, byte counts, times and fixed reason codes only; never a header value, a payload byte, an `ownerKey` or a signature. |
| F-8 | `GET /v1/witness` advertises the capability (`modes`), the front's limits and the new disclosures; an old toolkit keeps parsing it. |

### 3.3 Requester (E)

| Id | Requirement |
|---|---|
| E-1 | A third execution transport, kind `requester-executor`, behind the unchanged `ExecutionTransport` interface (Q-2). `plan-call`, `verify`, the hire orchestrator and the child runner depend only on the interface. |
| E-2 | The forwarder listens on `127.0.0.1:0` only, accepts exactly one connection from a loopback peer, pipes it to the front, and closes its listener at once. It never listens on another interface and never dials anything but the configured witness origin. |
| E-3 | The binary is run without a shell, with a minimal environment (`PATH`, `DELIVERY_SRS_DAT`), in a fresh private directory (0700), only while its sha256 still equals the one `poc setup` recorded (re-checked before every call, before any quote). No stdout or stderr of the session or the prove step is persisted (the files those steps write in the executor directory exist until E-5 removes them). |
| E-4 | **R-side latch.** `attach_sent` is persisted (fsync) before the attach request leaves R. After a crash, a call found at or past that state is not attached again unless S answers the authoritative `404 session_not_found`; a call whose child may have run is never re-run. Mirrors X-4 and delegated DS-2. |
| E-4a | **Process containment on R.** The binary runs only under a supervisor that leads its own process group, whose identity R has durably recorded **before the supervisor is allowed to start the binary** (a gate R opens after the fsync), that kills its whole group when R dies (parent-death) and that ends only when the group is empty. On resume R first confirms that the recorded group is empty (killing it if not). Until that is confirmed R deletes nothing in the executor directory and starts no paid call in that data directory. |
| E-5 | The session secret (response plaintext) exists on R only inside the per-call executor directory. It is retained **only** as complete session output of a durably recorded `session_done`, solely for a bounded local re-prove; in every other state it is removed once containment is confirmed, and always when the bundle is published or the re-prove bound is reached (5.5). The decrypted `response.bin` is kept as today (R's own record). The bearer-containing `payment_header.json` and `order_final.json` in `calls/<n>/` are retained exactly as today (5.6). |
| E-6 | Verification is unchanged in substance (Q-4, Q-5): R attests exactly the bundle bytes it produced, requires the Router's authenticated status to name that sha256 with `delivered_private`, verifies the proof and decrypts with the binary. `proofCheck` stays `{ by: "requester", verifiedBundleBeforeDecrypt: true }`. |
| E-7 | `poc audit` / `audit_task` re-check a call of this mode from R's records alone (section 5.6). |
| E-8 | The mode is fixed **per task home** when the task is created and recorded there; children inherit the root's mode. A configuration change affects new tasks only. |

### 3.4 Compatibility, disclosures, operations (C, O)

| Id | Requirement |
|---|---|
| C-1 | `poc setup` shows the witness's modes and records the chosen default (`executionMode`); a config without the field reads as `witness-executor`. |
| C-2 | The `/hire` sponsored requester stays on `witness-executor` in this increment, and the page says which mode it uses and why switching would hide nothing (section 5.7). |
| C-3 | Disclosures for the new mode are the exact strings of section 6, shown before signing, in every verdict's `nonClaims`, in `GET /v1/witness`, in the README. |
| O-1 | No new public port. Rollout is reversible by one flag (`WITNESS_REQUESTER_EXECUTOR=0`); the Caddy matcher stays so the session view and all execution routes remain reachable during a rollback. With the capability off, R still recovers, verifies and audits existing tasks of this mode; only new attaches are refused. |

## 4. Non-goals

The hired worker as executor (section 12). MPC TLS mode through the front (proxy only, as the gateway today,
`gateway.ts:381`). Any change to the `delivery` binary, its packages (`@subetha/zktls-delivery-*@0.1.0`) or its pins
(`packages/toolkit/src/pins.ts:23-28`). Any Router change in the main lanes. Reconnecting or resuming a dropped
session. A portable or trustless proof. Hiding the request or the payment header from SubEtha. Hiding R's address from
SubEtha. POST bodies; bodies over 704 bytes; TLS 1.3 (unchanged limits, `README.md:235`). Windows and x86-64 (no
pinned binary, P-3). Mainnet. Switching `/hire` to the new mode.

## 5. Design

### 5.1 Sequence of one call

```
R (toolkit)                         witness host S                                   provider P
| keygen, quote, checkQuote, reserve, sign, purchase, finalize        (unchanged, plan-call steps 1-7)
| [execution.json: idempotencyKey = session nonce; forwarder listens 127.0.0.1:<p>]
| [gated supervisor started; its group identity persisted (fsync); binary NOT started]  (E-4a)
| [sign 5.3 text; persist; state attach_sent (fsync)]                 <- R latch (E-4)
|-- GET /v1/verifier-sessions/{pid}  Upgrade ---> Caddy --> front: auth (5.4 steps 1-11)
|                                                 [session record "attaching" (fsync)]  <- S latch (F-4)
|                                                 front --TCP--> 127.0.0.1:<verifier port>  (the one accept)
|<------------- 101 Switching Protocols ---------|
| [deadlines re-checked; state released (fsync)] gate opened: the supervisor starts
|   delivery executor-session --verifier-addr 127.0.0.1:<p> --tls-mode proxy
|   executor <-> forwarder <== TLS 443 ==> Caddy <-> front <-> Verifier ---- TLS 1.2 ----> P
| session exit 0; stream closes; [state session_done]
| delivery executor-prove (local, no network) -> bundle; publish; remove executor dir
|-- POST /v1/private/purchases/{pid}/attest, GET status, GET record   (unchanged, verify.ts)
| payer-decrypt (verifies the proof) -> verdict, ledger
```

### 5.2 Private-purchase steps: who does what

Client steps as in the Router's instructions (payer-keygen → private_quote → sign → private_purchase →
payer-finalize-order → executor-session → executor-prove → private_attest → private_record → payer-decrypt).

| Step | witness-executor today | requester-executor | Evidence (today) |
|---|---|---|---|
| `payer-keygen`, intent | R | R | `plan-call.ts:168-179` |
| `private_quote`, mandate check, ledger reservation | R | R | `plan-call.ts:193-246` |
| Sign inbound, `private_purchase` (header, release, Verifier address returned once) | R | R | `plan-call.ts:260-295` |
| `payer-finalize-order` | R | R | `plan-call.ts:318-344` |
| Final order for the session | S reads the Router's own bytes (facts) | R's own `order_final.json` | `gateway.ts:701`, `executor.ts:122-135` |
| **`executor-session`** | **S** (gateway's executor runner) | **R**, through forwarder and front | `executor.ts:122` |
| **`executor-prove`** | **S** | **R** | `executor.ts:141` |
| Bundle transfer | S → R by `GET /v1/executions/{id}` | none (local file) | `transport-witness.ts:319` |
| `private_attest`, status, `private_record` | R | R | `verify.ts:237-277` |
| `payer-decrypt` with `--intent`, `--release` | R | R | `verify.ts:280-294` |

`POST /v1/execution-slots` and `POST /v1/executions` are not called in the new mode (no proof runs on S, so no
scheduler ticket is needed). The Router bounds concurrent sessions itself (`maxConcurrentSessions` 2, *Router:*
`src/config.ts:331`; it appears to refuse before the inbound settle, *Router:* `src/core/dynamic.ts:654` — read at that
line only, **not traced**).

### 5.3 Formats (new file `packages/protocol/src/verifier-session.ts`, frozen in task A1 with vectors)

Signing text **7.4** (EIP-191, the rules of witness section 7; built by R from its own call record, rebuilt by the
gateway from the request fields and its own origin):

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

The first line differs from 7.3's (`SubEtha witness - execute v1`), so an execution signature cannot attach a session
and a session signature cannot start an execution. `nonce` is the call's `idempotencyKey` from `execution.json`
(chosen once, persisted before anything is sent). `expires` is at most 120 s ahead (`MAX_SESSION_SIGNATURE_AHEAD_MS`).
No used-nonce set: the signature names one purchase and the purchase latch (F-4) makes a replay find the one record
(the argument of witness 4.2 step 9).

**Wire contract (frozen in A1; every rule below has a byte-exact vector, RT-1).**

*Attach request.* `GET /v1/verifier-sessions/{paymentId}` over HTTP/1.1, no query, no body (`content-length` absent
or `0`, no `transfer-encoding`), with exactly one each of:

| Header | Value |
|---|---|
| `connection` | contains the token `upgrade` (case-insensitive) |
| `upgrade` | exactly `subetha-verifier-stream/1` |
| `x-router-principal`, `authorization`, `x-router-owner-key` | as for `POST /v1/executions` (`[\x21-\x7e]{1,512}`; `Bearer <token>`) |
| `x-subetha-session-request` | base64url (RFC 4648 §5, **no padding**) of the UTF-8 bytes of `canonicalJson(request)` — the repository's `canonicalJson` (`packages/protocol/src/witness.ts:428`) — at most **1,024 characters** encoded |

Strictness: the header value must match `[A-Za-z0-9_-]{1,1024}` and re-encode to itself (canonical base64url); the
decoded bytes must be valid UTF-8 and equal `canonicalJson(JSON.parse(bytes))` byte for byte (so no whitespace, no
other key order, no duplicate keys); the object has exactly the eight keys below with the field patterns of 7.3
(`nonce` as `idempotencyKey`); `request.paymentId` must equal the path's `{paymentId}`. Any of the six headers above
(or `host`) occurring twice in the raw header list, any violation above, or any byte after the header block →
`400 session_request_invalid`. An `upgrade` header with another value, or `x-subetha-session-request` without an
upgrade → `426 upgrade_required` with the response header `Upgrade: subetha-verifier-stream/1`.

```ts
interface VerifierSessionRequest {
  version: "subetha-verifier-session-request-v1";
  paymentId: string; orderId: string; intentSha256: string; finalOrderSha256: string;
  nonce: string;            // 32 hex
  expiresAtMs: number;
  payerSignature: string;   // EIP-191 over 7.4
}
type VerifierSessionState = "attaching" | "attached" | "closed" | "failed";
interface VerifierSessionView {
  version: "subetha-verifier-session-view-v1";
  paymentId: string; nonce: string; finalOrderSha256: string; state: VerifierSessionState;
  createdAtMs: number; attachedAtMs?: number; endedAtMs?: number;
  bytes?: { toVerifier: number; fromVerifier: number };
  end?: { reason: "peer_closed" | "verifier_closed" | "idle_timeout" | "deadline" | "byte_cap" | "verifier_unreachable" | "lapsed_before_dial" | "interrupted" | "internal_error" };
  witness: { origin: string; routerRecipient: string };
}
```

`end` is present exactly when `state` is `closed` or `failed`; `bytes` exactly when the stream was attached;
`attachedAtMs` exactly when it was. The view parser is strict in the same way as `parseExecutionView`.

*Success.* The exact header block `HTTP/1.1 101 Switching Protocols`, `Connection: Upgrade`,
`Upgrade: subetha-verifier-stream/1`, `x-subetha-session-nonce: <nonce>`, then the raw stream. R accepts a `101` only
with all three headers and its own nonce; anything else is `unknown`.

*View read.* `GET /v1/verifier-sessions/{paymentId}` with the three credential headers, **no** `upgrade` and **no**
`x-subetha-session-request`. `200` with `content-type: application/json; charset=utf-8`, `cache-control: no-store`
and the `VerifierSessionView` as the body; or an error below.

*Errors.* `content-type: application/json; charset=utf-8`, `cache-control: no-store`, body `{"error":"<code>"}`
with exactly these additions: `retryAfterMs` (integer) on `429` (also as `retry-after` seconds); `view` (a
`VerifierSessionView`) on `session_exists`. R acts only on a known code arriving with its own status (the rule of
`transport-witness.ts:71-76`); anything else is `unknown`.

| Status | Code | Raised at (5.4) | Claim consumed? | R may attach again? |
|---:|---|---|---|---|
| 400 | `session_request_invalid` | 1 | no | no (R's request is wrong) |
| 400 | `signature_expired` | 5 | no | yes, re-signed |
| 401 | `unauthorized` | 1 | no | no |
| 403 | `payer_mismatch` | 9 | no | no |
| 404 | `purchase_not_found` | 3 | no | no |
| 404 | `session_not_found` | view read only | no | yes (authoritative: nothing latched) |
| 409 | `execution_exists` | 4 | by the execution | no |
| 409 | `session_exists` (+ `view`) | 4 | **yes** | **no** |
| 409 | `purchase_not_executable`, `deadline_too_close`, `order_mismatch`, `final_order_mismatch` | 7, 8, 10, 11a | no | no |
| 409 | `claim_lapsed` | 12b | **yes** | **no** |
| 421 | `host_not_allowed` | 1 (as `witness/src/http.ts:73`) | no | no |
| 426 | `upgrade_required` | 1 | no | no |
| 429 | `rate_limited`, `no_capacity` (+ `retryAfterMs`) | 2, 11b | no | **yes** |
| 502 | `verifier_unreachable` | 12c | **yes** | **no** |
| 503 | `mode_off`, `final_order_unavailable` | 6, 3 / 9 / 10 | no | **yes** |
| 500 | `internal` | anywhere | unknown | only after `404 session_not_found` |

New codes: `session_request_invalid`, `session_not_found`, `session_exists` (also added to `GATEWAY_ERRORS` for
`POST /v1/executions` step 4), `claim_lapsed`, `upgrade_required`, `verifier_unreachable`, `mode_off`. The others
keep their statuses from `GATEWAY_ERRORS` (`witness.ts:79-97`).

### 5.4 The front

**Protocol choice: HTTP/1.1 Upgrade to a raw stream, through Caddy, on the existing 443 site.**

| Option | For | Against |
|---|---|---|
| **HTTP/1.1 Upgrade, custom token** (chosen) | No new port, certificate or firewall rule; the admission headers and the per-address limit path already exist; after `101` it is a plain socket on both sides (Node core `http`, no dependency), so backpressure is TCP's own and nothing is reframed | B0 proved it end to end through TLS + a reverse proxy, but with a Node HTTPS proxy standing in: that **Caddy v2.11.9** (the demo host's) passes a non-WebSocket upgrade, flushes at once and does not apply its 10 s read timeouts to the upgraded stream is **still not verified** (task B3) |
| WebSocket (binary frames) | WebSocket passed the Node-proxy fixture in B0; **Caddy remains unverified** for it too, though WebSocket proxying is Caddy's documented, common case | A framing layer and a dependency (`ws` is only a transitive package here); message boundaries the mux does not need; backpressure must be bridged by hand. **The proven fallback if B3 fails** |
| Raw TLS port | Simplest wire | New public port, own certificate handling, firewall change, authentication preamble to invent, outside the Caddy allowlist that today answers 404 to everything else |

Admission, in this order (each failure returns a fixed code, dials nothing, leaves nothing durable before step 12).
Steps 4–12 run under the **same per-`paymentId` mutex** as `POST /v1/executions` (`gateway.ts:821`), inside
`WitnessGateway`.

1. Host allowlist; exact path; no query; header shapes; the request header parses strictly (`400` / `401`). No
   `Upgrade` header → the view read (ownership check, then the view or `404 session_not_found`). Any byte received
   after the request's header block (a non-empty upgrade head) → `400 session_request_invalid`. From here until `101`
   is flushed the client socket is not read.
2. Rate limits per principal and per address (attach: 12 per minute; `429 rate_limited`). This is the only check
   before authentication, and it reserves nothing.
3. Ownership through the facts read with the caller's credentials (`404 purchase_not_found` for unknown and
   unauthorized alike; `router-facts.ts:140-174`).
4. An execution record exists → `409 execution_exists`; a session record exists → `409 session_exists` with its view.
   (Symmetrically, `POST /v1/executions` step 4 answers `409 session_exists` when a session record exists.)
5. Signature not expired, at most 120 s ahead (`400 signature_expired`).
6. Mode on (`WITNESS_REQUESTER_EXECUTOR=1`) and the gateway ready and not fatal (`503 mode_off`).
7. Purchase `awaiting_session`, TLS mode `proxy`; `sessionBy` at least `MIN_ATTACH_MS` (15 s) away.
8. `orderId` and `intentSha256` equal the purchase's.
9. Signer of the 7.4 text the gateway builds = the purchase's recorded payer (`403 payer_mismatch`; no recorded payer
   → `503 final_order_unavailable`, as `gateway.ts:387`).
10. `finalOrderSha256` equals the digest of S's own final order (`gateway.ts:446-455`); unavailable → fail closed.
11. `verifierAddress` from the facts, already restricted to `127.0.0.1:<port>` by the parser (`router-facts.ts:50-62`).
11a. **Deadlines again, now** (authentication awaited the Router): `sessionBy - now` and `credentialExpiresAt - now`
    (both from the facts) at least `MIN_DIAL_MS` (10 s), else `409 deadline_too_close`.
11b. **Capacity, atomically**: in one synchronous step with no await between check and increment, take one unit of
    the global pool (`WITNESS_VERIFIER_SESSIONS`, default 2 = the Router's `maxConcurrentSessions`) and one of the
    caller address's pool (1); none → `429 no_capacity`. The units are owned by this attach and released in one
    `finally` on every exit: refusal after this step, dial failure, client gone, close, timer, error. The
    per-payment mutex does not provide this (it serializes one purchase, not different ones). (Capacity units are
    returned; the purchase's one-time claim of step 12a is **never** released or reset, whatever happens after it.)
12a. Publish the session record `attaching` (temp, fsync, rename, fsync directory) — **the claim**. From here the
    purchase's one attach is spent, whatever follows.
12b. **After the durable publication, immediately before dialing, check again**: the signature has not expired; the
    session and credential margins of 11a still hold; the client socket is still open and writable. Any failure →
    the claim is retained, the record becomes `failed{lapsed_before_dial}`, **zero accepts are consumed**, and the
    answer (if the client is still there) is `409 claim_lapsed`.
12c. Dial the Verifier (2 s connect timeout). Failure → record `failed{verifier_unreachable}`, `502`. Success →
    record `attached`, write `101`, then pipe.

Stream handling: `socket.pipe` in both directions with default high-water marks and no other buffering;
`setNoDelay(true)` on both legs; the `101` answer echoes the Upgrade token and no byte is forwarded before it is
flushed. **End of either leg destroys the other** (B0: half-close is not needed — each side closes by itself at the
end of a session — and after a client drop late in the session a FIN alone left the Verifier hanging until its
timeout, while a destroyed socket ended it in 0.4 s). Forwarding stops at `sessionBy` exactly (reason `deadline`); a
separate teardown grace of 5 s only lets both sockets close and the record be written, and forwards nothing. On close
the record becomes `closed` with the reason and the byte counts. Nothing but the front may touch the Verifier port:
B0 showed that a bare TCP connection to it ends the session (the one accept), which is why the dial comes only after
authentication and the claim.

| Limit | Value | Basis |
|---|---|---|
| Forwarding lifetime | until `sessionBy` (at most 180 s after the purchase); then 5 s teardown, no forwarding | Router session timeout 180 s (*Router:* `src/config.ts:323`); the Verifier itself stops at `sessionBy` (*Router:* `src/core/private.ts:715`) |
| Deadline margins | S: 15 s at step 7, 10 s at step 11a. R: 25 s before sending the attach, 10 s answer timeout, 10 s again before the gate opens (5.5) | 25 s ≥ the 10 s answer wait + the 10 s release margin + 5 s slack, so a credential cannot expire inside R's own wait; the credential's minimum lifetime at issue is 40 s (*Router:* `src/config.ts:326`), leaving 15 s for finalize and attach |
| Idle (no byte either way) | 30 s (not lower) | B0: the longest gap was 25 ms on loopback and 3.8 s in the worst throttled case (300 ms round trip and 1 Mbit/s) |
| Bytes per direction | **8 MiB** each way | B0: about 631 KB to the Verifier and 1.64 MB from it per session; 1.22 MB and 2.38 MB at near-maximum sizes (2,759 bytes sent, 8,052 received; the executor refuses a response over 8,192 bytes). 8 MiB is more than 3× the largest measured direction. The TLS relay caps (16 KiB / 64 KiB, *Router:* `src/private/proxy.ts:11`) are enforced by the Verifier itself |
| Session duration (not a limit) | 0.2 s direct; 0.39–0.41 s through TLS + proxy + Upgrade; 6.9 s at 300 ms round trip; 18.6 s at 1 Mbit/s; 23.1 s with both; about 20 round trips | B0 (loopback with simulated links). Earlier figures: 1.09 s at 50 ms, 3.08 s at 150 ms (*Router:* `docs/zktls-router-proxy-requirements.md:26-29`). **Below about 1 Mbit/s, or at maximum sizes on 1 Mbit/s, the session can outlast the credential's 40 s minimum lifetime**; R's 25 s pre-attach margin does not cover that, and the call then fails paid. Documented (6.1 line 7, section 9); no link estimation is built |
| Header read before upgrade | 10 s | Caddy `read_header` (`live/DEPLOY.md:42`) |
| Signature lifetime | ≤ 120 s | Covers clock skew and one retry; the credential's minimum lifetime is 40 s (*Router:* `src/config.ts:326`) |

Session records live beside execution records (`<data>/sessions/<sha256(paymentId)>.json`), are never evicted while
non-terminal and are kept at least as long as tombstones (90 days, witness 4.7). Restart recovery (after witness 5.3
step 1): every `attaching` or `attached` record becomes `failed{interrupted}`; nothing is re-dialed. The front holds
no scheduler ticket and stores no credential.

**Router side.** No change. The Verifier is spawned per purchase on `127.0.0.1:0` after settle and issuance (*Router:*
`src/core/private.ts:696-730`; `src/private/verifier.ts:449`), accepts exactly one connection and refuses a
non-loopback peer (*Router:* `zktls/runner/src/main.rs:514-520`); the front connects from the same host, as the
gateway's executor does today. The config keeps rejecting a non-loopback listen (*Router:* `src/config.ts:1598`).
Exposing the Verifier was listed as out of scope for v1 ("a tunnel or a public listener, and its authentication",
*Router:* `docs/zktls-router-requirements.md:196`); this front is that tunnel, built outside the Router.

### 5.5 Requester transport (`agents/requester/src/transport-requester-executor.ts`, `forwarder.ts`)

- `reserve` (before the quote; nothing bought): the binary's sha256 equals the recorded one and `capabilities` offers
  proxy mode (`packages/toolkit/src/delivery.ts:142-197`, `:209`); the SRS file passes its pin; the witness advertises
  `requester-executor`. No slot is requested. A failure refuses the call before anything is signed.
- `start` (after finalize), in this order:
  1. Read `execution.json` (written by `plan-call` before `start`, `plan-call.ts:392-406`; `transport:
     "requester-executor"`). Refuse unless `credentialExpiresAt - now` and `sessionBy - now` are both at least
     `MIN_ATTACH_MS_R` (25 s) (`refused: credential_expired` / `session_deadline_passed`; paid, not verified).
  2. **Preparation** (repeated in full before every attach attempt): persist `prepared`; create a fresh per-call
     executor directory `calls/<n>/executor-run-<token>/` (0700, must not exist; `<token>` is this attempt's
     supervisor token, below) with a copy of the final order.
  3. Start a fresh forwarder; its port is kept in memory only.
  4. **Start a fresh supervisor, gated** (below). It reports its identity; R persists `supervised { pgid, token,
     bootId, startedAtMs }` (fsync). The binary has not been started.
  5. Build and sign the 7.4 text (the signer of `transport-witness.ts:212`); persist text, signature, expiry.
  6. Increment the durable `attachAttempts` and persist `attach_sent` (one fsynced write) — **the latch**. Ledger
     `call_execution { outcome: "requested" }`. At most `MAX_ATTACH_ATTEMPTS` (3) per call, **counted across
     restarts**; at the bound the call ends not verified, `attach_attempts_exhausted`.
  7. Send the upgrade request (`https.request`, **ALPN `http/1.1` only**, no redirects, 10 s to the header block).
     - A valid `101` (5.3) → persist `attached`; continue with step 8.
     - **Retryable** — only the answers that provably came before the front consumed the purchase's claim (5.3
       table, last column): `rate_limited`, `no_capacity`, `mode_off`, `final_order_unavailable`,
       `signature_expired`. R persists `refused:<code>`, stops the supervisor, **confirms its group empty**, closes
       the forwarder, removes the executor directory, waits `retryAfterMs` (at most 5 s), and goes back to step 1
       with a fresh directory, forwarder and supervisor, **the same nonce** and a fresh signature — if the bound of
       step 6 and the margins of step 1 allow.
     - **Terminal, claim not consumed** (`session_request_invalid`, `unauthorized`, `payer_mismatch`,
       `purchase_not_found`, `purchase_not_executable`, `deadline_too_close`, `order_mismatch`,
       `final_order_mismatch`, `execution_exists`, `upgrade_required`, `host_not_allowed`): `refused:<code>`; asking
       again cannot change the answer. Paid, not verified.
     - **Terminal, claim consumed** (`session_exists`, `claim_lapsed`, `verifier_unreachable`, and **everything
       after a `101`**): `failed:<code>`. Paid, not verified, never attached again.
     - Anything else (no answer, timeout, an unknown code, `500`) → `unknown`; resolved only by the view read
       (resume table).
     On every outcome but a valid `101` the supervisor is stopped without ever starting the binary.
  8. Re-check now: `credentialExpiresAt - now` and `sessionBy - now` at least `MIN_RELEASE_MS` (10 s). If not, stop
     the supervisor: `failed:deadline_before_release` (the claim is consumed; paid, not verified). Otherwise persist
     `released` (fsync) and **open the gate**: the supervisor starts `executor-session --executor-dir … --order …
     --verifier-addr 127.0.0.1:<port> --host … --port 443 --path … --trust <call.tls.trust> --timeout-secs …
     --tls-mode proxy` (the arguments of `agents/worker/src/work.ts:200-201`; the toolkit's trust is `mozilla`).
  9. **Success requires all three**: the executor exited 0; the session output is complete (`private/secret.json`
     and the order file exist, the rule of `sessionOutputComplete`, `witness/src/executor.ts:137`); the
     supervisor acknowledged its group empty. Then persist `session_done` with the sha256 of `private/secret.json`
     (the commit of the session output). **Closure of the stream alone is not a failure**: both ends close by
     themselves at the end of a good session (5.1, B0), and the forwarder closes with them. A non-zero exit, a
     timeout, incomplete output or a missing acknowledgement → `failed:<class>` (fixed classes as
     `witness/src/executor.ts:45-53`); the executor directory is removed only after the group is confirmed empty.
  `start` returns `started` after step 9 succeeded, `refused` or `unknown` otherwise; it does not prove.
- **Supervisor and containment (E-4a).** New `packages/runtime/src/gated-supervise.mjs`, derived from the pattern of
  `live/src/supervise.mjs` (the witness executor runner's, through `nodeExec`, `live/src/steps.ts:137`): the
  supervisor is the leader of a new process group and exits only when nothing else of the group is left, reporting
  the tool's exit code and then `{"group":"empty"|"killed"}` on a status pipe. Additions for R, where no systemd unit
  kills a dead service's children:
  - **Identity.** R draws a random 128-bit `token` per supervisor and passes it in the supervisor's own argument
    list (`gated-supervise.mjs --id <token> …`); the executor directory's name carries the same token, so the
    binary's argument list (`--executor-dir …/executor-run-<token>/executor`) carries it too. Neither exists in
    `live/src/supervise.mjs` today (it relies on the unit's control group and on the parent signalling only while
    the supervisor is unreaped, `live/src/steps.ts:137-200`); they are new here. The recorded identity is
    `{ pgid, token, bootId, startedAtMs }`, `bootId` read as `witness/src/containment.ts` `currentBootId` does
    where the platform offers one (else the system boot time).
  - **Gate.** The supervisor first writes `{"ready":{"pgid":…,"token":…}}` and starts nothing. It starts the binary
    only when it reads `go` on its control pipe. So identity is durable (step 4) before the executor can do any
    work; a crash of R between spawn, identity persistence and release leaves a supervisor that never ran the
    binary.
  - **Parent death.** End-of-file on the control pipe (R exited or was killed) makes the supervisor stop: before the
    gate it just exits; after it, SIGTERM then SIGKILL to its whole group, itself included, as on a timeout.
  - **Recovery check** (resume step 0, and before any prove attempt or deletion). R lists every process with its
    group and argument list (`ps -A -o pid=,pgid=,command=`) and decides for the recorded identity:
    - a different `bootId` → nothing of that boot survives: **empty**;
    - no process has the recorded `pgid` as its group, and no process's arguments contain the token → **empty**;
    - the group's leader (pid = `pgid`) is alive **and its arguments contain the token** → it is ours: SIGKILL to
      the group, then re-list until empty (bounded, 5 s) → **empty**, or **ambiguous** if it does not empty;
    - every member of the group carries the token in its arguments (the supervisor is gone, the binary remains) →
      ours: SIGKILL to those pids, re-list → **empty**, or **ambiguous**;
    - **anything else** — the group has a member without the token, a token-bearing process sits in another group,
      or the listing fails → **ambiguous**.
    **Ambiguous identity causes `cleanup_unconfirmed`; a group is never signalled solely because its members
    predate R** (an unrelated group can reuse the number and be older than the restarted R).
  - **No confirmation, no cleanup.** On `cleanup_unconfirmed` R ends the call `failed:cleanup_unconfirmed`, signals
    nothing further, deletes nothing under `executor-run-*/`, refuses further paid calls in this data directory and
    reports it, as `onCleanupFailure` does on the witness (`witness/src/executor.ts:38-39`). A directory is never
    read as final or deleted while an orphan could still write to it.
- `collect` / **prove**: if no published bundle exists and the committed session output is complete, R runs
  `executor-prove`. **Each prove attempt uses a fresh gated supervisor** (the session's has exited): R confirms the
  previous recorded group empty, starts the supervisor, **persists its identity and increments `proveAttempts`
  durably (one fsynced write) before opening its gate**, removes a partial `bundle.json` (the lab refuses to
  overwrite), then opens the gate. On exit 0 and the group-empty acknowledgement it publishes
  `calls/<n>/bundle.local.json` (temp, fsync, rename, fsync directory — the rename is the commit), records its
  sha256 and `bundle_ready` in `execution.json`, then removes the executor directory. Returns the bytes. One prove
  at a time per data directory (calls already run one at a time; the data directory has one owner). **Bounded**:
  at most 2 attempts in total, counted across restarts, and only before `returnBundleBy`; then, once the group is
  confirmed empty, the output is removed and the call ends not verified (`prove_failed` /
  `attest_deadline_passed`). Recovery confirms the recorded prove group empty before it accesses or deletes any
  output.
- **Resume** (R restart; the purchase is never repeated; witness 6.1 rows above this point unchanged). **Step 0, for
  every state: containment** — the recorded group, if any, is confirmed empty (E-4a) before anything is read as
  final or deleted. Then:

| `execution.json` session state found | `executor-run/` | Action |
|---|---|---|
| none, `prepared`, `supervised` (never sent) | removed | Start again from step 1 (fresh directory, forwarder, supervisor) if the margins hold; else not verified, `session_deadline_passed` |
| `refused:<retryable code>` (5.5 step 7) | removed | The claim was provably not consumed: start again from step 1 with the same nonce, if `attachAttempts` < 3 and the margins hold; else not verified with that code |
| `attach_sent`, `unknown` | removed | Read the view. `404 session_not_found` (authoritative) → start again from step 1 with the same nonce, under the same bound. Any view, an ambiguous answer, or no view read (it is cut) → not verified, `session_interrupted`; never attached again |
| `refused:<terminal code>`, `failed:*` | removed | Terminal: not verified with that reason; nothing is sent |
| `attached`, `released` | removed | Not verified, `session_interrupted`. The provider may have been paid: never re-run, never re-attached |
| `session_done`, `secret.json` present and its sha256 equal to the recorded one, no published bundle | **retained** | Prove again within the bound, with a fresh gated supervisor, after the recorded prove group (if any) is confirmed empty; a `bundle.local.json.tmp` is removed first |
| `session_done`, output missing or digest differs | removed | Not verified, `session_output_missing` |
| `bundle.local.json` present, no digest recorded (crash after the rename) | removed | Record its sha256 and `bundle_ready`; `verify` |
| `bundle_ready` | removed if still present | `verify` |
| `call_verdict` present | removed if still present | Nothing |

  "Removed" always means: after step 0, and never in the `cleanup_unconfirmed` case. `executor-run/` in this
  document stands for the attempt's `executor-run-<token>/`; directories of earlier attempts are removed by the
  same rule.

- `verify.ts`: the bundle binding for this transport is "sha256 of the published local bundle = the Router's attested
  `bundleSha256`, status and attest result `delivered_private`" (the witness branch's rule at `verify.ts:257-263`,
  with the locally recorded digest in place of the gateway's). Attest, record, decrypt and `decideVerdict` unchanged.
- *(cut-able)* Before `executor-run/` is removed, R records the sha256 of the session's payload; the verdict requires
  it to equal the sha256 of the response `payer-decrypt` returns (`session_response_mismatch` otherwise).

### 5.6 Records, verdict, audit

| Record | Change |
|---|---|
| `call.json` `execution.transport`; `execution.json` `transport` | New value `"requester-executor"` (the types at `plan-call.ts:53`, `transport-local.ts:33`, `:46`) |
| `execution.json` | New optional `session: { state, attachAttempts, supervisor?: { pgid, token, bootId, startedAtMs }, prove?: { attempts, supervisor?: { pgid, token, bootId, startedAtMs } }, attachSentAtMs?, attachedAtMs?, releasedAtMs?, secretSha256?, endedReason?, bundleSha256?, sessionResponseSha256?, lastView? }`; `idempotencyKey` doubles as the 7.4 nonce |
| Ledger | `call_execution` events as for the witness transport (`plan-call.ts:419-429`), outcomes `requested`, `started`, `refused`, `unknown` |
| `verdict.json` | Shape unchanged. `proofCheck` unchanged (`by: "requester"`). `nonClaims` = `NON_CLAIMS` + the five lines of section 6.2 (`callNonClaims` gains the third transport, `packages/protocol/src/types.ts:311`) |
| Task verdict | `taskNonClaims` takes the mode; the ENS and common-operator lines as today |
| Response plaintext | `executor-run/private/secret.json` during session and prove, and across a restart only as committed `session_done` output within the re-prove bound (E-5); `response.bin` kept as today |
| Bearer-containing files | `calls/<n>/payment_header.json` and `calls/<n>/order_final.json` (0600) are written by `plan-call` and **no code removes them today** (`order_final.json` is needed by `payer-decrypt` in `verify.ts:281` and again by the audit, `audit.ts:73`). **This mode does not change that**: removing `executor-run/` removes only its copy of the final order. The header is a spent, short-lived credential by then, but it stays a retained record on R |
| `poc audit` | For this transport: the saved bundle's sha256 equals `session.bundleSha256` and the Router's attested digest (required, not optional as in today's non-witness branch, `audit.ts:121-122`); the session record is consistent with `call.json`; re-decrypt and compare as today. No gateway view is involved |

### 5.7 Mode selection and compatibility

- `GET /v1/witness` gains `modes: ["witness-executor", "requester-executor"]` (the second only while the flag is on),
  `verifierSessions: { path, upgrade, maxLifetimeMs, idleMs, maxBytesEachWay, signatureMaxAheadMs, concurrent }` and
  the disclosure keys of section 6.3. The 0.1.2 toolkit reads named fields only and ignores the rest
  (`packages/toolkit/src/witness-client.ts:27-41`), so it keeps working.
- `PocConfig.executionMode?: "witness-executor" | "requester-executor"` (absent = `witness-executor`);
  `poc setup --mode <m>` shows both modes' disclosures and refuses a mode the witness does not advertise.
- **Capability off** (the witness stops advertising the mode, or the flag is off): `poc mcp` / `poc serve` still
  start. For a home in this mode they create no new task and start no new paid call (`mode_unavailable`, before any
  quote; no silent fallback, because the two modes disclose different things), but **recovery, verification and
  audit of existing tasks run as specified**: containment, cleanup, re-prove, attest, decrypt and `poc audit` need no
  attach. A resume row that needs a new attach ends not verified (`mode_off`).
- **Per task home, written once.** Root: `agents/requester-mcp/src/core.ts` writes `<home>/mode.json`
  (`{ "version": "subetha-task-mode-v1", "mode": … }`, 0600, fsync) where it writes `mandate.json` at task creation
  (`core.ts:510-512`, `:614-617`), from a `modeFor` dependency the toolkit supplies; an existing file is never
  rewritten. Child: `agents/requester/src/child-runner.ts` copies the root's `mode.json` when it creates the child
  home (`child-runner.ts:504-530`, idempotent like the child mandate; a differing existing file is a
  `TreeCorruptError`). `transportFor(home)` (`packages/toolkit/src/mcp.ts:60`) reads it; a home without it is
  `witness-executor`. So a call is always verified through the transport it was started with (`verify.ts:97-101`),
  and old tasks keep resuming after a configuration change.
- Delegated mode: child calls go through `transportFor(<child home>)` with the root's mode; `planCall`, `treeReserve`
  and the budget-tree checks are untouched (DB-2). Children run one at a time (DH-6), so one proof at a time on R.
- **`/hire`**: the sponsored requester runs on the witness host (`live/src/hire.ts:2450`). In the new mode it would
  run the session and the proof on that same host, as SubEtha: SubEtha-as-requester sees the plaintext either way,
  and the proofs would need the shared scheduler. It **stays on `witness-executor`**; the page states the mode per
  hire and adds the sentence of section 6.4. The worker protocol and worker services are unchanged.

## 6. Disclosures (exact strings)

### 6.1 Before signing (`REQUESTER_EXECUTOR_DISCLOSURES`, next to `WITNESS_DISCLOSURES` in `plan-call.ts:28-34`)

Lines 1–2 are `DISCLOSURES[0]` and `[1]` unchanged. Lines 3–7 replace the three witness lines:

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

### 6.2 Non-claims of every verdict in this mode (`REQUESTER_EXECUTOR_NON_CLAIMS`, replacing `WITNESS_NON_CLAIMS`)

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

### 6.3 `GET /v1/witness` `disclosures` (added keys; existing keys unchanged)

- `requesterExecutor`: "In requester-executor mode the requester runs the TLS client and the proof on its own
  machine, and the executor on the witness host is not used. The witness relays the session between the requester
  and its Verifier. The execution protocol does not disclose the response body to the Verifier or the front. The
  request, including the payment header the witness Router issued, the status line and the receipt header are
  visible to the witness, and the request remains on the witness host. The requester later supplies response data
  to its worker; the witness operator learns that data if it operates that worker or the Provider."
- `sessionOnce`: "A purchase's Verifier accepts one session. A dropped or interrupted session is not repeated; the
  call is then not verified and nothing is refunded."

### 6.4 `/hire` (added to `HIRE_DISCLOSURES`) and README

- `mode`: "This page's sponsored requester uses witness-executor mode: SubEtha's executor runs the TLS client. The
  toolkit also offers requester-executor mode, where your own machine runs it and the execution protocol does not
  disclose the response body to SubEtha. On this page that would change nothing: SubEtha is the requester here and
  operates the demonstration workers, which receive the response."
- README "What this does and does not prove": the "Privacy from SubEtha" bullet is split by mode with the texts
  above, including that SubEtha learns the response when it operates the worker or the provider, and that the
  request with its header stays on the witness host in both modes.

### 6.5 Must not be claimed, anywhere

"Private from SubEtha" or "SubEtha sees nothing" without the request caveat. "SubEtha never sees the response" or
"only you and the provider see the response" (the worker receives it; SubEtha may operate the worker or the
provider). "No plaintext on the witness host" (the Router keeps the request with the header there). "Trustless", "portable proof" or
"zero-trust": the Verifier and the Router are SubEtha's, and the proof is a statement to someone who trusts them.
"The payment header never leaves your machine" (SubEtha issued it and sees it). "Anonymous" (payer, address and
timing are known to SubEtha). "End-to-end encrypted from SubEtha" for the request. "Exactly once" beyond the
operational statement. Anything about the larger form (section 12) as if it existed.

## 7. Threats

| # | Threat | Handling |
|---|---|---|
| T1 | A stranger reaches the front | Steps 1–3 and 9: no credential → `401`/`404`; no dial, no record, no accept consumed (F-2). Caddy 404s every other path |
| T2 | A valid principal attaches to another's purchase | Needs that purchase's `ownerKey` (unknown = unauthorized, `404`) **and** a signature by its recorded payer (`403`) |
| T3 | Replay of a captured session request | Names one purchase; the latch returns the existing view (`409`); expires in ≤ 120 s; bound to this witness origin |
| T4 | Two concurrent attaches; attach racing `POST /v1/executions` | One per-payment mutex; the first published record wins; the other gets `409` (M-3) |
| T5 | Slow-loris, idle or half-open connections | Caddy header deadline before the upgrade; idle and lifetime timers after; per-address concurrency 1; firewall per-source connection limit (`live/DEPLOY.md:74-80`) |
| T6 | Oversized or endless streams | Byte cap per direction; lifetime bound; the Verifier's own relay caps |
| T7 | Front used to reach other local ports (SSRF) | The target is `127.0.0.1:<port>` from the Router's journal only (F-3); no request field exists for it |
| T8 | R drops after the provider was paid | The Verifier fails or times out; the Router ends the purchase `unknown`; R records not verified; nothing re-run (M-4); disclosed (6.1 line 7) |
| T9 | A malicious or broken front (R's view) | R treats it as an untrusted pipe. It **can** drop, delay or corrupt the stream (the call then fails, paid), observe what the Verifier observes, and learn R's address. It **cannot** forge a verified call: that needs the Router's attest of R's own bundle, the proof R verifies itself and a decryption under R's key. It adds no power SubEtha's Verifier does not already have |
| T10 | Another local process on R connects to the forwarder first | Loopback only, one accept, ephemeral port, seconds of exposure. Such a process can make the call fail; it cannot complete a session without the final order. Local users of R's machine are inside R's trust boundary (as the local-worker non-claim today) |
| T11 | A swapped `delivery` binary on R | sha256 re-check before every call (E-3); a package binary must equal the pin (`delivery.ts:172-178`) |
| T12 | Plaintext left on R after a crash | Resume step 0 confirms the executor's process group is gone; then `executor-run/` is removed in every state except a committed `session_done` awaiting a bounded re-prove (E-5, 5.5); 0700/0600; no stdout or stderr kept. The bearer-containing `payment_header.json` and `order_final.json` stay, as today (5.6) |
| T12a | An orphaned executor or prover on R (R killed, supervisor killed) | A fresh gated supervisor for the session and for each prove attempt, its identity (group, token, boot) durable before any work; parent-death stop; group-wide kill. Recovery signals a group only when the token proves it is R's; an ambiguous identity is `cleanup_unconfirmed`: nothing signalled, nothing deleted, no further paid call (E-4a) |
| T12b | Authentication or record publication is slow, or many purchases attach at once | Deadlines, signature expiry and client liveness re-checked **after** the durable claim and immediately before the dial (5.4 step 12b: the claim is kept, zero accepts consumed), and again on R before the gate opens; capacity taken atomically after authentication and released on every exit (11b) |
| T12c | R retries an attach after the claim was consumed, or retries without end | Retry only on the refusal codes that provably precede the claim (5.3 table); a fresh supervisor and forwarder each time; a durable bound of 3 attempts across restarts; everything after the claim is terminal |
| T13 | R's secrets sent elsewhere | The upgrade request goes only to the configured witness origin, WebPKI-verified, no redirects; the funding key signs only the 7.4 text R built from its own record |
| T14 | Delegated mode | Sub-worker calls use the same transport under the child task id; `tree_reserved` → `call_reserved` → sign order unchanged; a lost session stays charged at every ancestor (DB-4) |
| T15 | Capacity abuse of the Router's two session places | A session place is only taken by a paid purchase (the attacker pays per attempt); attach rate and concurrency limits per address |

## 8. Tests

Doubles count payments, purchases, **Verifier accepts and bytes delivered to the Verifier** independently of the code
under test. "Real" means the deployed witness on testnet (lane F).

| Id | Test | Covers | Kind |
|---|---|---|---|
| RT-1 | 7.4 text vectors; each line mutated in turn fails; a 7.3 signature is refused as a session request and the reverse. **Byte-exact wire vectors** (5.3): the canonical JSON and its unpadded base64url header value for a fixed request; refused encodings (padding, `+` or `/`, a non-canonical final character, whitespace, another key order, a duplicate key, an extra key, a missing key, 1,025 characters, invalid UTF-8); path and body `paymentId` differing; each credential header, `upgrade`, `connection` and `host` duplicated; a body or bytes after the header block; another `upgrade` token → `426` with its `Upgrade` header; the exact `101` header block (with `Connection: Upgrade`) and R refusing one that lacks a header or carries another nonce; the view-read request and its `200` body for each state; every error envelope of the 5.3 table byte for byte, including `session_exists` with its view and `429` with `retryAfterMs` | F-1, F-2 | double |
| RT-2 | Unauthenticated, wrong token, wrong `ownerKey`, wrong payer signature, expired signature, another purchase's digests, a final-order digest that differs from S's: fixed code, **zero accepts, zero bytes**, no record | F-2, T1–T3 | double + real (wrong signature, wrong `ownerKey`) |
| RT-3 | A request carrying host/port-like headers or query: refused; the dial target always equals the facts' address | F-3, T7 | double |
| RT-4 | Second attach, replayed request, two concurrent attaches, attach after an execution, execution after an attach: one accept in total, `409` for the loser | F-4, M-3, T4 | double |
| RT-5 | Idle, lifetime, byte cap in each direction, client that never reads (backpressure holds memory flat): closed with the fixed reason; record `closed` | F-5, F-6, T5, T6 | double |
| RT-6 | Gateway restart with `attaching` / `attached` records: `failed{interrupted}`, nothing re-dialed; mode flag off: `503 mode_off`, view read still served | F-4, O-1 | double |
| RT-7 | Forwarder: binds loopback only (asserted on the listening address), one accept, refuses a second, closes on either end | E-2, T10 | double |
| RT-8 | R crash at each boundary: after `prepared`; **after the supervisor is spawned and before its identity is persisted; after `supervised` and before the gate opens**; before `attach_sent`; after it with and without S having latched; after `attached`; after `released` with the binary running; after `session_done`; **during prove (prover still running)**; between the bundle rename and its digest record; after `bundle_ready`. For each: the terminal outcome asserted, no second attach except after `404 session_not_found`, the binary started at most once (independent counter), no process of the dead instance alive, the 5.5 retention column holds exactly, spending preserved. Plus: terminal `failed`, `refused` and `unknown` states resumed; re-prove bound reached | E-4, E-4a, E-5, M-4 | double (real process kills of R, as `delegated-kill.test.ts` with `testPausePoint`) |
| RT-8a | Supervisor: no `go` → the binary never starts; control pipe closed before and after the gate → group gone within the grace; a tool that leaves a descendant; supervisor killed from outside with the token-bearing binary alive → recovery kills it; **an unrelated process group planted on the recorded group number, older than the restarted R → not signalled, `cleanup_unconfirmed`**; a member without the token; a listing failure; a different boot id → empty. `cleanup_unconfirmed`: nothing deleted, next paid call refused. **Prove**: each attempt has its own supervisor; crash after the supervisor is spawned and before its identity and the attempt counter are persisted (the prover never started); crash with the prover running (killed on recovery before any output is read or deleted); the attempt bound holds across restarts | E-4a, T12a | double (real processes) |
| RT-19 | Normal end: the stream closes from each side in turn at the end of a good session → `session_done`, not a failure. Exit 0 with incomplete output, and exit 0 without the group acknowledgement → failed | 5.5 step 9 | double |
| RT-20 | Refusal → retry → success: `429` then `503` then `101`: three preparations, each with a fresh directory, forwarder and supervisor token, the same nonce, the earlier groups confirmed empty, one accept in total. The bound: a fourth attempt is not sent, also when R restarts between attempts. A refusal after the claim (`session_exists`, `claim_lapsed`, `verifier_unreachable`) and every terminal code: no second request | 5.5 steps 6–7, T12c | double |
| RT-21 | Delayed publication: the store's fsync is held until the signature, the session margin or the credential margin has lapsed, or until the client has gone → record `failed{lapsed_before_dial}`, the claim kept (a later attach gets `session_exists`), **zero accepts**, `409 claim_lapsed` when the client is still there | 5.4 step 12b, T12b | double |
| RT-16 | Cross-purchase concurrency: more distinct paid purchases than the global and per-address caps attach at once, with a facts double that answers slowly and out of order: accepts never exceed the caps, every refused or ended attach returns its units (pool back to full) | F-6, T12b | double |
| RT-17 | Delayed authentication: the facts read returns after the session or credential margin has passed → `deadline_too_close`, zero accepts, no record. On R: the `101` arrives late → `failed:deadline_before_release`, the binary never started. Forwarding stops at `sessionBy`; nothing is forwarded in the teardown grace | F-6, 5.4, 5.5 | double |
| RT-18 | Bytes sent with or right after the upgrade request, before `101`: refused or left unread; zero bytes reach the Verifier before `101` is flushed | F-2, F-5 | double |
| RT-9 | Dropped stream mid-session: not verified, never re-run, ledger and verdict say so | M-4, T8 | double |
| RT-10 | Changed binary sha256, missing SRS, witness not advertising the mode: refused before any quote | E-3, C-1 | double |
| RT-11 | Verify and audit: modified bundle byte, whitespace-only change, another purchase's bundle → not verified; audit of a good call has no disagreement; a `witness-executor` task still audits clean | E-6, E-7, M-5 | double |
| RT-12 | Delegated: a child call in this mode; tree and node ledgers agree; a lost child session stays charged | T14 | double |
| RT-13 | Mode off: the whole existing suite unchanged; `GET /v1/witness` parsed by the 0.1.2 parser | M-5, F-8 | double |
| RT-14 | Local end to end with the real binary and a **real local Router** (section 8.1): one verified call through quote, purchase, finalize, attach, session, prove, attest, record, decrypt; marker strings in payload and header appear in no file or log of the front or the gateway | all | local real, synthetic evidence (fixture CA, no funds); skipped without the Router checkout, the binary and the SRS; a skip is not a pass |
| RT-15 | One real hire from the owner's Mac through `https://witness.subethalabs.com`: verified call, audit clean, the witness host's execution store shows no execution for it | all | real |

### 8.1 The local real run (RT-14) and what counts as acceptance

RT-14 needs a real Router, not only B0's hand-made inputs. The Router repository already has that, without funds:

- **Router**: its wire-test child `tests/fixtures/private/router-private-process.ts` — the real `startRouter` in
  real adapter mode with a throwaway signing key, fixture facilitators, the Verifier trust set to the lab's fixture
  CA, and TCP destinations redirected to loopback fixtures (its header comment). The Router's own
  `tests/wire/private-x402.test.ts` drives a full private purchase through it with the real binary, **in proxy mode
  too** (`:75`, `:199`, `:1500`), against an x402 provider fixture that only checks signatures; no chain is
  touched. The facts listener is enabled by `ROUTER_PRIVATE_FACTS_PORT` and has its own wire test
  (`tests/wire/witness-facts-listener.test.ts`).
- **E2 composition** (all on loopback): that Router child, started from a Router checkout named by
  `SUBETHA_ROUTER_CHECKOUT` with a proxy-mode private profile and the facts port; the Router's provider and
  facilitator fixtures; this repository's gateway with the front (`WITNESS_REQUESTER_EXECUTOR=1`, facts port = the
  Router's, `http://127.0.0.1` origin as tests already use); the requester with the real `planCall` / `verifyCall`
  and the `requester-executor` transport, a throwaway funding key and `trust: "lab-fixture-ca"` for the call. One
  verified call end to end.
- **Not verified**: that the fixture child, as written, takes the facts-port setting and a proxy profile together,
  and that this repository's Router client and policy accept the fixture's quote (network, asset and recipient
  pins are test values). Establishing that is E2's first step. If it needs a change in the Router's test fixture,
  that is a Router-repository change with its own review and is reported, not worked around.
- **Fallback, stated as such**: if that composition cannot be made without Router changes, E2 is the closest
  achievable local run — the real binary on both ends, a real `verifier-serve` started with the Router's flags, the
  real gateway and front with a facts double carrying that Verifier's address, the real forwarder, supervisor and
  transport, `executor-prove`, `verifier-verify` and `payer-decrypt` — and RT-14 is recorded as **partly met (no
  Router)**.
- **Acceptance**: the local run is synthetic evidence in either form. The real acceptance of this increment is
  **RT-15, the first paid testnet run** (task F1): a real Router, a real provider, a real payment header, WebPKI.

## 9. Operations

- **Caddy** (`live/deploy/witness.Caddyfile`): one more matcher on the raw target, `GET
  ^/v1/verifier-sessions/[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$`, `request_body max_size 1KiB`, `reverse_proxy
  127.0.0.1:8610` with `header_up X-Forwarded-For {remote_host}`; the global log filter also deletes
  `X-Subetha-Session-Request`. The matcher stays during a rollback (it also serves the session view). Removing it
  is an emergency measure only, and gives up the view: R then treats every `attach_sent` call as lost. The host
  runs **Caddy v2.11.9**, with `flush_interval -1` already on its `reverse_proxy` blocks and server `read_header` /
  `read_body` timeouts of 10 s (read from the host, read-only, 2026-12-05). Task B3 settles, on that version: the
  non-WebSocket Upgrade passes and flushes at once; no `stream_timeout` under 180 s applies; the 10 s read timeouts
  do not cut an upgraded stream; a config reload does not cut live streams (`stream_close_delay`), or reloads are
  done only with no session attached.
- **Firewall**: unchanged (443 only). The per-source connection limit already covers the long-lived connection.
- **Gateway**: `WITNESS_REQUESTER_EXECUTOR=0|1` (default 0), `WITNESS_VERIFIER_SESSIONS` (default 2). The live
  service's second listener mounts the `upgrade` handler next to `witnessHandler` (`live/src/main.ts:217-222`).
- **Capacity**: in this mode the host runs no executor and no proof for the call, so it is lighter (no scheduler
  ticket); the Router still keeps the request on the host. R's machine needs the proof's resources: 4.1–4.3 s and
  1.48 GiB peak on an Apple-silicon Mac, then 1.9 s at about 1.25 GiB for verify and decrypt (B0); about 18 s and
  under 1 GB on the demo host (witness 14.1 C5). The executor uses about 190 MiB during the session (about 730 MiB at
  near-maximum sizes). `poc setup --mode requester-executor` states a 2 GiB free-memory requirement. Session time
  grows with R's distance from the witness and falls apart on slow links (table in 5.4): **below about 1 Mbit/s the
  mode is not recommended**, and setup and the README say so.
- **Monitoring**: counts by end reason, attach refusals by code, concurrent sessions, bytes per session; alert on
  `verifier_unreachable` and `interrupted`. No payload, header or address in metrics.
- **Rollback**: flag off (new attaches `503`; attached sessions finish; the view read and every execution route stay
  up; the Caddy matcher stays). Toolkit users in the new mode keep recovering, verifying and auditing their existing
  tasks (5.7); new paid calls in that mode are refused with the reason, and `poc setup --mode witness-executor`
  switches new tasks. No journal is restored; session records are kept.
- **Human-sensitive** (owner's explicit go-ahead each): the Caddy change, enabling the flag on the demo host,
  restarting the live service, npm publication of a toolkit release, merges.

## 10. Tasks

### 10.1 Lanes (one owner per file)

Every path this increment creates or edits, with exactly one owner. "new" = created by that lane. A file not
listed is not edited by anyone; a lane that needs a change elsewhere asks the owner (A arbitrates).

| Lane | Files and globs (only this lane edits them) |
|---|---|
| **A** — protocol, spec | new `packages/protocol/src/verifier-session.ts`; `packages/protocol/src/witness.ts` (one additive line: `session_exists: 409` in `GATEWAY_ERRORS`); `packages/protocol/src/types.ts` (`REQUESTER_EXECUTOR_NON_CLAIMS`, `callNonClaims`, `taskNonClaims`); `packages/protocol/src/index.ts`; new `tests/verifier-session-protocol.test.ts`; `specs/requester-executor.md`; new `specs/reviews/requester-executor-*` |
| **B** — witness | new `witness/src/verifier-front.ts`; new `witness/src/session-store.ts`; `witness/src/gateway.ts`; `witness/src/http.ts`; `witness/src/main.ts`; `live/src/main.ts` (mounting the upgrade handler only); `live/deploy/witness.Caddyfile`; `live/deploy/proof-of-call-live.witness.env.example`; `live/DEPLOY.md`; new `tests/witness/front-harness.ts`; new `tests/witness/verifier-front.test.ts`; new `tests/witness/verifier-front-limits.test.ts`. (`witness/src/store.ts` is **not** edited: session records get their own store) |
| **C** — requester, toolkit | new `agents/requester/src/transport-requester-executor.ts`; new `agents/requester/src/forwarder.ts`; new `packages/runtime/src/gated-supervise.mjs` (the supervisor program); new `packages/runtime/src/gated-exec.ts` (its launcher and the recovery check); `agents/requester/src/transport-local.ts`; `agents/requester/src/plan-call.ts`; `agents/requester/src/verify.ts`; `agents/requester/src/verdict.ts`; `agents/requester/src/audit.ts`; `agents/requester/src/hire.ts` (the non-claims call at `:846` only); `agents/requester/src/child-runner.ts` (the child's `mode.json` only); `agents/requester-mcp/src/core.ts` (the root's `mode.json` and the `modeFor` dependency only); `packages/toolkit/src/**`; `packages/toolkit/build.mjs` and `packages/toolkit/package.json` (shipping the supervisor file next to `dist/poc.mjs`; version); new `tests/runtime/gated-supervise.test.ts`; new `tests/requester-remote/fake-executor.mjs`; new `tests/requester-remote/requester-executor-transport.test.ts`; new `tests/requester-remote/requester-executor-resume.test.ts`; new `tests/requester-remote/requester-executor-toolkit.test.ts` |
| **D** — disclosures, docs, page | `README.md`; `docs/**`; `packages/toolkit/README.md`; `live/src/hire.ts` (the `mode` string in `HIRE_DISCLOSURES` and the mode label only); the live page's assets; `specs/README.md`; `tests/hire-page/**` |
| **E** — integration tests | new `tests/integration/requester-executor-harness.ts` (the integration harness: gateway with the front, facts double, Router double, counters); new `tests/integration/requester-executor-relays.ts` (B0's relays, drop points, throttling); new `tests/integration/requester-executor-e2e.test.ts`; new `tests/integration/requester-executor-kill.test.ts`; new `tests/integration/requester-executor-kill-daemon.ts`; new `tests/integration/requester-executor-local-real.test.ts` |
| **F** — rollout | new `evidence/requester-executor-*.md`; no source file |

Not edited by any lane: `live/src/supervise.mjs`, `live/src/steps.ts`, `witness/src/{store,executor,router-facts,
scheduler,containment,limits}.ts`, `agents/requester/src/transport-witness.ts`, `agents/worker/**`,
`agents/worker-service/**`, `packages/identity/**`, `packages/router-client/**`, `packages/runtime/src/{fsutil,lab,
test-pause}.ts`, `tests/witness/{harness.ts,fake-delivery.mjs}`, `tests/integration/delegated-*`, `package.json`,
`package-lock.json` (no new dependency on the raw-Upgrade path; the WebSocket fallback would add `ws` and is then
C's change after A's agreement). `agents/requester/src/hire.ts` and `live/src/hire.ts` are different files.

C writes the strings of 6.1 into `plan-call.ts`; A writes 6.2 into `types.ts`; B writes 6.3 into `gateway.ts`; D
writes 6.4. The texts are fixed here, so the lanes do not wait for each other.

### 10.2 Order

| # | Task | Lane | Hours | Depends on | Acceptance |
|---|---|---|---:|---|---|
| G0 ★ | Independent review of this spec; apply findings; re-review of v1.1 | A | 2.5 | — | No open MUST |
| B0 | **Done (2026-12-05): PASS WITH CONDITIONS**, result below. Transport spike with the pinned binary: session, proof, verification and decryption through every candidate path; half-close, drops, byte volumes both ways, laptop proof cost | B | done | — | Result below; its conditions are in 5.4, 5.5 and section 9 |
| A1 | 7.4 text, the whole wire contract of 5.3 (request encoding, view, error envelopes, status table), strict parsers and builders, byte-exact vectors | A | 3.5 | G0 | RT-1; `npm run types`, `npm test` |
| A2 | Non-claims constants and the third transport in `callNonClaims` / `taskNonClaims` | A | 0.5 | G0 | Existing verdict tests unchanged |
| B1 | Front: admission steps 1–12c under the shared mutex, the post-publication re-check (12b), atomic capacity with release on every exit, session store, dial, pipe, **destroy on end**, restart recovery; step 4 of `POST /v1/executions` | B | 5 | A1 | RT-2, RT-3, RT-4, RT-6, RT-16, RT-17, RT-18, RT-21 |
| B2 | Timers, the 8 MiB caps, `describe()` additions, env flag, upgrade mount, Caddyfile, runbook | B | 2 | B1 | RT-5, RT-13 (witness part) |
| B3 ★ | **Caddy checks on v2.11.9** (a local Caddy of that version with the host's `servers` options and the site block of section 9, then confirmed on the host in F1): the non-WebSocket Upgrade passes and is flushed at once; a stream with idle gaps runs past 10 s and up to 180 s (read timeouts, `stream_timeout`); a config reload with a stream attached (`stream_close_delay`); the pinned binary's full session through it. If any fails: switch to the WebSocket fallback (already proven in B0) and re-run | B | 1.5 | B1 | Written result; **never cut**; gates F1 |
| C1 | Gated supervisor (`gated-supervise.mjs`), its launcher and recovery check (`gated-exec.ts`); forwarder; transport (`reserve`, `start`, `collect`), R latch, bounded retry with fresh preparation, a supervisor per prove attempt, retention rules | C | 7.5 | A1 | RT-7, RT-8a, RT-9, RT-10, RT-19, RT-20 |
| C2 | Three-way transport in `plan-call`, `verify`, `verdict`, `audit`, `hire`; resume table; bounded re-prove | C | 3.5 | C1, A2 | RT-8, RT-11 |
| C3 | Toolkit: `executionMode`, `poc setup --mode`, `mode.json` for root (`core.ts`) and child (`child-runner.ts`), capability-off behaviour, preflight | C | 2.5 | C1 | RT-10, RT-12 (mode inheritance), RT-13 (toolkit part) |
| D1 | README, ARCHITECTURE, toolkit README, `/hire` strings and mode label | D | 2.5 | A2 | Texts equal section 6; hire-page tests |
| E1 | Doubles end to end (fake delivery through the real front, forwarder and supervisor), counters, crash matrix with real kills, delegated case | E | 5.5 | B1, C2 | RT-8, RT-12, RT-13 |
| E2 | Local real run (RT-14) **with a real local Router** as section 8.1 composes it (first step: establish that the Router's fixture child runs with the facts port and a proxy profile); plus B0's relays, drop points and throttled links re-created under `tests/` (its scripts are outside the repository) | E | 4 | B2, C3 | RT-14 passed, not skipped — or recorded as partly met by 8.1's stated fallback; B0's drop cases reproduced |
| G1 ★ | Review per lane (B, C; D with the final) | A | 2 | B2, C3 | No open MUST |
| F1 ★ | Demo host: deploy disabled → Caddy matcher → B3's checks on the host's own Caddy → flag on for one requester → RT-15 and RT-2 real cases → evidence. The first run with a real Router, provider and payment header | F | 3 | E2, G1, B3, owner go-ahead | RT-15 recorded |
| G2 ★ | Final review of the whole diff; execution record | A | 2 | F1, D1 | No open MUST |

**B0 result: PASS WITH CONDITIONS** (2026-12-05).

- *Setup.* One Mac (macOS arm64), loopback only. The pinned npm binary (sha256 `fb330265…c92e`, verified). Proxy
  mode with the Router's Verifier flags (`--tls-mode proxy`, relay limits 16384 / 65536, `--intent`, `--release`).
  Provider: the binary's `fixture-serve` with `--trust lab-fixture-ca`. Hand-made intent and release, a dummy header.
  **No Router, no real provider, no payment.** Scripts and outputs are in a scratch directory (`b0-spike`: relays,
  harness, summaries, eight run logs), not in the repository.
- *Paths.* Each completed end to end (session, prove, `verifier-verify`, `payer-decrypt`, body hash equal), 26 of 26
  repeats: direct; raw TCP relay; HTTP/1.1 Upgrade with a custom token and a 200 ms asynchronous authentication
  before the Verifier is dialled; TLS + reverse proxy + Upgrade; TLS + reverse proxy + WebSocket (binary frames).
- *Session time.* 0.20 s direct; 0.39–0.41 s through TLS + proxy + Upgrade; 6.9 s at 300 ± 50 ms round trip; 18.6 s
  at 1 Mbit/s; 23.1 s with both. About 20 round trips. Longest idle gap 25 ms on loopback, 3.8 s worst case.
- *Bytes per session.* About 631 KB to the Verifier, 1.64 MB from it; 1.22 MB / 2.38 MB at near-maximum sizes.
- *Proof.* 4.1–4.3 s, 1.48 GiB peak; verify and decrypt 1.9 s at about 1.25 GiB. Executor and Verifier about
  190 MiB each during the session (about 730 / 560 MiB at near-maximum sizes).
- *Half-close.* Not needed; passed with FIN propagated, swallowed, and with a full close at every hop.
- *Adverse.* Drop at 2 KB or 200 KB: both ends exit 1 within 250 ms, no `record.json` or `failure.json`,
  `verifier.lock` remains. Drop at 625 KB (the provider had answered): with FIN only the Verifier hung until
  `--timeout-secs`; with the front destroying its socket it exited in 0.4 s. A second attach after a drop: 409 at the
  front, connection refused at the Verifier port. A second client while attached: 409, the session succeeds. Silent
  TCP clients and a wrong token (401): zero Verifier connections, the real session then succeeds. A bare TCP touch
  of the Verifier port, bypassing the front, kills the session.
- *Conditions, all taken into the design.* Dial only after authentication and the one-time claim, and never release
  the claim (5.4 steps 11b, 12); no byte before `101`, and the front echoes the Upgrade token (5.4 step 1, stream
  handling; 5.5 step 7); destroy the Verifier socket on client end or error (F-5); no buffering; 8 MiB per
  direction; idle timeout at least 30 s; session timeout unchanged; the client offers ALPN `http/1.1` only (5.5
  step 7); slow links documented (5.4 table, 6.1 line 7, section 9).
- *Decision.* Raw HTTP/1.1 Upgrade stays the choice; WebSocket is the proven fallback.
- *Not tested.* Real Caddy (a Node HTTPS proxy stood in) → task B3. A Router, a real provider, a real payment
  header → task F1.

### 10.3 Estimate

| Lane | Hours |
|---|---:|
| A (A1 3.5, A2 0.5) | 4 |
| B (B1 5, B2 2, B3 1.5; B0 done) | 8.5 |
| C (C1 7.5, C2 3.5, C3 2.5) | 13.5 |
| D | 2.5 |
| E (E1 5.5, E2 4) | 9.5 |
| F | 3 |
| Gates (G0 2.5 incl. the re-review of v1.2, G1 2, G2 2) | 6.5 |
| **Total remaining** | **47.5 person-hours** |

Elapsed, with B, C and D in parallel after A1: A 4 → B ∥ C ∥ D about 13.5 (C is the critical path) → E 9.5 (E1 can
start when B1 and C2 land, about 2.5 h earlier) → G1 2 → F 3 → G2 2: **about 31–35 elapsed hours. This is an
optimistic target with no contingency, not a demonstrated feasibility**: it assumes B3 passes, three writers
without file conflicts, and every review passing with small fixes. The owner has said to proceed without a schedule
constraint (2026-12-05): no task or test is dropped to meet a date. Every ★ gate is an independent Codex CLI review
(`gpt-6-astra`, read-only) of the written artifact or the actual diff; a skipped test is not a passed test.

### 10.4 Cut order (an ordering of value, not a schedule)

If scope must shrink for any reason, items go in this order, least valuable first. Already out: `/hire` in the new
mode. Then: the session view read (F-1; R then treats `attach_sent` after a crash as lost) → the session-payload
cross-check (5.5) → Linux arm64 as a verified platform (macOS arm64 only) → **F1**: ship the toolkit and the front
with the flag off, tested locally (RT-14), and describe the mode as built and locally tested, not enabled.
Enabling rule, independent of any date: unless B3 passes (on raw Upgrade or on the fallback) and RT-4, RT-8, RT-8a
and RT-16 are green, nothing of this increment is enabled or advertised.

**Never cut:** the Caddy checks B3 (B0 did not use Caddy; no rollout before them); authentication before the dial (F-2); the single latch and
its exclusion with executions (M-3); the facts-only dial target (F-3); atomic capacity and the deadline re-checks
(F-6); the loopback-only forwarder (E-2); "never re-run" on R (E-4); process containment (E-4a); the binary sha256
re-check (E-3); the exact disclosures (section 6); no regression of the default path (M-5).

### 10.5 Implementation briefs (handed to the writers verbatim)

Common to every lane: work in the worktree of branch `task/requester-executor`; edit only your lane's files (10.1);
read sections 3, 5 and 6 of this file for the rules your code must meet; nothing hosted is contacted, nothing is
deployed, no real key is used; no value of a header, key, token, signature or payload is logged or put in an
error. A needed change outside your files goes to lane A as a question, not into the file.

**Lane A — protocol and formats** (tasks A1, A2)
- Owns: `packages/protocol/src/verifier-session.ts` (new), one line in `witness.ts`, `types.ts`, `index.ts`,
  `tests/verifier-session-protocol.test.ts` (new).
- Provide, in `verifier-session.ts`, importing helpers from `witness.ts` (`canonicalJson`, `sha256Hex`,
  `isWitnessOrigin`, the id and hex patterns, `Parsed`):
  - constants `SESSION_TEXT_HEADER = "SubEtha witness - verifier session v1"`, `SESSION_UPGRADE_TOKEN =
    "subetha-verifier-stream/1"`, `HEADER_SESSION_REQUEST = "x-subetha-session-request"`, `HEADER_SESSION_NONCE =
    "x-subetha-session-nonce"`, `SESSION_REQUEST_VERSION`, `SESSION_VIEW_VERSION`, `MAX_SESSION_REQUEST_CHARS =
    1024`, `MAX_SESSION_SIGNATURE_AHEAD_MS = 120_000`, `MIN_ATTACH_MS = 15_000`, `MIN_DIAL_MS = 10_000`,
    `MIN_ATTACH_MS_R = 25_000`, `MIN_RELEASE_MS = 10_000`, `MAX_ATTACH_ATTEMPTS = 3`, `MAX_PROVE_ATTEMPTS = 2`,
    `MAX_SESSION_BYTES_EACH_WAY = 8 * 1024 * 1024`, `SESSION_IDLE_MS = 30_000`;
  - `SESSION_ERRORS` (code → status, exactly the 5.3 table) and `type SessionError`; `RETRYABLE_SESSION_ERRORS`,
    `CLAIM_CONSUMED_SESSION_ERRORS` (readonly sets);
  - types `VerifierSessionRequest`, `VerifierSessionState`, `VerifierSessionView`, `SessionEndReason`;
  - `sessionRequestText(fields: { witnessOrigin; paymentId; orderId; intentSha256; finalOrderSha256; nonce;
    expiresAtMs }): string`; `sessionRequestTextOf(request: VerifierSessionRequest, witnessOrigin: string): string`;
    `sessionSignatureFresh(expiresAtMs: number, nowMs: number): boolean`;
  - `encodeSessionRequest(request: VerifierSessionRequest): string`; `decodeSessionRequest(headerValue: unknown,
    pathPaymentId: string): Parsed<VerifierSessionRequest>`; `parseVerifierSessionView(value: unknown):
    Parsed<VerifierSessionView>`; `sessionErrorBody(code: SessionError, extra?: { retryAfterMs?: number; view?:
    VerifierSessionView }): string` (the exact bytes); `switchingProtocolsHead(nonce: string): string` (the exact
    `101` block) and `parseSwitchingProtocols(statusCode: number, headers: Record<string, string | string[] |
    undefined>, nonce: string): boolean`.
- In `types.ts`: `REQUESTER_EXECUTOR_NON_CLAIMS` (the five lines of 6.2, verbatim), `REQUESTER_EXECUTOR_CALL_NON_CLAIMS`,
  `callNonClaims(transport: "local" | "witness" | "requester-executor")`, and `taskNonClaims(witness?: { ensWorker;
  commonOperator?; mode?: "witness-executor" | "requester-executor" })`; existing outputs unchanged for existing
  inputs.
- Tests: RT-1 in full (every vector byte-exact, frozen as literals).
- May assume: nothing from other lanes. Others assume exactly the exports above.
- Acceptance: `npm run types && npx vitest run tests/verifier-session-protocol.test.ts tests/witness-protocol.test.ts
  tests/protocol.test.ts tests/ledger-verdict.test.ts`.

**Lane B — witness front** (tasks B1, B2, B3)
- Owns: `witness/src/verifier-front.ts`, `witness/src/session-store.ts` (both new), `witness/src/{gateway,http,
  main}.ts`, `live/src/main.ts` (mount only), `live/deploy/witness.Caddyfile`, the witness env example,
  `live/DEPLOY.md`, `tests/witness/{front-harness.ts,verifier-front.test.ts,verifier-front-limits.test.ts}` (new).
- Provide:
  - `class SessionStore { constructor(dataDir: string); read(paymentId: string): SessionRecord | undefined;
    write(record: SessionRecord): void /* temp, fsync, rename, fsync dir; throws PublishUncertain as the execution
    store does */; list(): { records: SessionRecord[]; unreadable: string[] } }`;
  - on `WitnessGateway`: `attachSession(input: { paymentId: string; sessionRequestHeader: string | undefined;
    headers: RequestHeaders; ip: string; clientAlive: () => boolean }): Promise<{ ok: true; nonce: string;
    verifier: net.Socket; onEnd: (reason: SessionEndReason, bytes: { toVerifier: number; fromVerifier: number })
    => void } | { ok: false; answer: Answer }>` (steps 2–12c of 5.4 under the existing `#withLock`),
    `getSession(paymentId: string, headers: RequestHeaders, ip: string): Promise<Answer>`, step 4 of `#admit`
    answering `session_exists`, restart recovery of session records in `start()`, and the `describe()` additions of
    5.7 and 6.3; new `GatewayConfig` fields `requesterExecutor: boolean`, `verifierSessions: number`, and a
    `dialVerifier?: (address: string) => Promise<net.Socket>` seam in `GatewayDeps` for tests;
  - `verifierUpgradeHandler(gateway: WitnessGateway, options: WitnessHttpOptions): (req: IncomingMessage, socket:
    Duplex, head: Buffer) => void` in `verifier-front.ts` (step 1 of 5.4, the `101` from lane A's builder, the pipe,
    destroy-on-end, idle / deadline / byte-cap timers, capacity release in one `finally`); `witnessHandler` routes
    the view read; `live/src/main.ts` and `startWitnessServer` attach it with `server.on("upgrade", …)`;
  - env: `WITNESS_REQUESTER_EXECUTOR`, `WITNESS_VERIFIER_SESSIONS` in `witnessFromEnv`.
- Tests: RT-2, RT-3, RT-4, RT-5, RT-6, RT-16, RT-17 (witness part), RT-18, RT-21, RT-13 (witness part), with a
  counting TCP server as the Verifier double (accepts and bytes counted outside the code under test) and the
  existing `FactsDouble`; the existing `tests/witness/**` stay green unchanged. B3: the written Caddy result.
- May assume: lane A's exports only. Lanes C and E assume the HTTP behaviour of 5.3 and 5.4, nothing else.
- Acceptance: `npm run types && npx vitest run tests/witness`.

**Lane C — requester and toolkit** (tasks C1, C2, C3)
- Owns: the lane C files of 10.1.
- Provide:
  - `packages/runtime/src/gated-supervise.mjs`: `node gated-supervise.mjs --id <token> <timeoutMs> <graceMs> <file>
    [args…]`; fd 3 = status lines (`{"ready":{"pgid","token"}}`, `{"code":N}`, `{"group":"empty"|"killed"}`),
    fd 4 = control (`go\n` opens the gate; end-of-file stops everything);
  - `packages/runtime/src/gated-exec.ts`: `startGated(file: string, args: readonly string[], options: { cwd: string;
    env: Record<string, string>; timeoutMs: number; killGraceMs?: number }): Promise<{ identity: SupervisorIdentity;
    release(): void; stop(): Promise<void>; done: Promise<{ code: number; groupConfirmedEmpty: boolean }> }>`;
    `interface SupervisorIdentity { pgid: number; token: string; bootId: string; startedAtMs: number }`;
    `confirmGroupGone(identity: SupervisorIdentity, options?: { limitMs?: number; list?: () => Promise<ProcessRow[]>
    }): Promise<"empty" | "ambiguous">` (the recovery check of 5.5; `list` is the test seam);
  - `agents/requester/src/forwarder.ts`: `startForwarder(options: { connectUpstream: () => Promise<Duplex> | Duplex
    }): Promise<{ port: number; closed: Promise<void>; close(): void }>` (binds `127.0.0.1` only, one accept);
  - `agents/requester/src/transport-requester-executor.ts`: `class RequesterExecutorTransport implements
    RequesterTransport { readonly kind = "requester-executor"; readonly witnessOrigin: string;
    constructor(options: RequesterExecutorOptions) }` with `RequesterExecutorOptions = { home; witnessOrigin;
    access: { principalId; token }; signText: (text: string) => Promise<string>; delivery: { file: string;
    srsFile: string; pathEnv?: string }; preflight: () => Promise<{ ok: true } | { ok: false; reason: string }>;
    request?: typeof https.request; now?; sleep?; supervisor?: typeof startGated; confirmGone?: typeof
    confirmGroupGone }`, plus `resumeSession(home: string, callNumber: number, …)` used by `resumeCall`;
  - `RequesterTransport.kind` and the `ExecutionRecord` / `CallRecord` transport unions gain
    `"requester-executor"`; `ExecutionRecord.session` as 5.6; `REQUESTER_EXECUTOR_DISCLOSURES` in `plan-call.ts`
    (the seven lines of 6.1, verbatim); the three-way branches in `plan-call.ts`, `verify.ts` (binding rule of
    5.5), `verdict.ts`, `audit.ts`, `hire.ts:846`; `testPausePoint` calls at the RT-8 boundaries;
  - `mode.json`: `core.ts` gets `modeFor?: () => ExecutionMode` in its deps and writes the file with
    `mandate.json`; `child-runner.ts` copies the root's; toolkit: `PocConfig.executionMode`, `poc setup --mode`,
    `transportFor(home)` reading `mode.json`, capability-off behaviour (5.7), the supervisor file shipped by
    `build.mjs` / `package.json`.
- Tests: RT-7, RT-8 (the double part), RT-8a, RT-9, RT-10, RT-11, RT-17 (R part), RT-19, RT-20, RT-13 (toolkit
  part), with `tests/requester-remote/fake-executor.mjs` (connects to `--verifier-addr`, exchanges a fixed script,
  writes `private/secret.json`) and a scripted front double; all existing requester and toolkit tests green.
- May assume: lane A's exports; the front's HTTP behaviour as 5.3 / 5.4 (not lane B's code).
- Acceptance: `npm run types && npx vitest run tests/runtime tests/requester-remote tests/requester-mcp.test.ts
  tests/flow.test.ts tests/integration/delegated-e2e.test.ts`.

**Lane D — disclosures, docs, page** (task D1)
- Owns: `README.md`, `docs/**`, `packages/toolkit/README.md`, `live/src/hire.ts` (the `mode` entry of
  `HIRE_DISCLOSURES` and the mode label), page assets, `specs/README.md`, `tests/hire-page/**`.
- Provide: the README's "What this does and does not prove" split by mode with the texts of section 6 verbatim
  where a string is given (6.4 `mode`), and the points of 6.5 respected everywhere; `docs/ARCHITECTURE.md`: the
  sequence of 5.1, the who-sees-what table of section 2, the front and the forwarder; the toolkit README: `poc
  setup --mode`, the cost (about 4.2 s and 1.5 GiB on an Apple-silicon Mac; 2 GiB free required), the slow-link
  warning, "paid but not verified" on a dropped session, both modes' disclosures; `specs/README.md`: one row for
  this spec; `/hire`: the mode label per hire (`witness-executor`) and the `mode` disclosure.
- Wording until F1 is recorded: "built and locally tested; not enabled on the public witness". No sentence may
  describe section 12 as existing.
- Tests: a test that the strings on the page and in `HIRE_DISCLOSURES` equal 6.4; a grep test that none of the
  forbidden phrases of 6.5 appears in `README.md`, `docs/**`, `packages/toolkit/README.md` or the page assets.
- May assume: lane A's `REQUESTER_EXECUTOR_NON_CLAIMS` export (to quote, not to change).
- Acceptance: `npm run types && npx vitest run tests/hire-page tests/live-server.test.ts`.

**Lane E — integration tests** (tasks E1, E2)
- Owns: the six `tests/integration/requester-executor-*` files of 10.1 (all new).
- Provide:
  - `requester-executor-harness.ts`: `startWorld(options?): Promise<World>` = the real `WitnessGateway` with the
    front on a loopback listener, the `FactsDouble` and Router double (`tests/witness/harness.ts`, `tests/fakes.ts`,
    imported, not edited), a counting Verifier double, the real `RequesterExecutorTransport`, forwarder and gated
    supervisor with lane C's fake executor; counters for payments signed, purchases, **Verifier accepts, bytes to
    the Verifier and binary starts**, all kept outside the code under test;
  - `requester-executor-relays.ts`: B0's relays (raw TCP, Upgrade, TLS + proxy), drop-at-N-bytes, delay and
    throttle, FIN-only versus destroy;
  - `requester-executor-e2e.test.ts`: one verified call; RT-9; RT-12 (a delegated child call in this mode); RT-13;
    B0's adverse cases against the real front;
  - `requester-executor-kill.test.ts` + `requester-executor-kill-daemon.ts`: RT-8 with real SIGKILLs of the
    requester process at each named pause point (the pattern of `delegated-kill.test.ts` / `kill-daemon.ts`),
    asserting the 5.5 resume table, the retention column and that no process of the dead instance survives;
  - `requester-executor-local-real.test.ts`: RT-14 as section 8.1 (skipped, and reported as skipped, without
    `SUBETHA_ROUTER_CHECKOUT`, the binary and the SRS).
- May assume: lanes A, B and C merged (E1 needs B1 and C2; E2 needs B2 and C3). E reports defects to the owning
  lane and does not patch their files.
- Acceptance: `npm run types && npm test` (the whole suite), and, with the Router checkout, binary and SRS present,
  `npx vitest run tests/integration/requester-executor-local-real.test.ts` not skipped.

## 11. Optional lane Z: zUSDC inbound for the private purchase

Independent of lanes A–F; needs its own owner decisions; **not scheduled here**. Source: the Router-side design note
`docs/private-subetha-exact-design.md` (Router checkout, untracked there; design only).

- **Router** (about 150–200 changed lines in `src/` over 8 files, plus 300–450 lines of tests; note section 2): accept
  `sourceRail: "subetha-exact"` on a private profile (zUSDC on Base Sepolia), require the settled `eventId`, record
  the payer for this rail too (so the facts read and the front's payer check work unchanged), `release` before
  issuance and `complete` after a known terminal. No new protocol and **no Coordinator protocol or code change;
  a tenant (Provider) and settle-caller registration on the Coordinator IS required** (Operations below).
- **Requester** (this repository): the recipient is **per order**, so R can no longer pin one Router recipient
  (today `packages/toolkit/src/mcp.ts:57`). R pins network, asset, the EIP-712 domain (`zERC20 USD Coin` / `1`),
  rail, nonce = `quoteId` and `validBefore ≤ expiresAt`, and **trusts the Router's quote for the recipient within the
  mandate cap**. A wrong address loses at most that one payment **per call**; over a task the exposure is cumulative,
  up to the mandate's total (every call's recipient is quoted afresh), not one payment. Limits: at most 20,000 base units (0.02 zUSDC) per
  payment; about 120 s from quote to purchase. `GET /v1/witness` then publishes rail and asset instead of one
  recipient.
- **Operations**: a facilitator token on the witness Router host. That needs a **dedicated, separately revocable
  Provider / tenant** for the witness (for example `router-witness`) and its settle-caller registration, done on the
  Coordinator side. Owner rule: **the main facilitator token must not be on the demo host.** Rollout: drain, add the
  profile and the environment lines, restart, one unpaid quote, one paid run (note section 6).
- **Composition**: orthogonal. Lane Z changes how the inbound leg is paid (plan-call steps 3–6 and the policy check);
  requester-executor changes who runs steps session and prove. The front's payer check uses the recorded EIP-3009
  `from` on either rail. The 120 s offer window is before the purchase and does not overlap the session window.
- **Owner decisions it needs**: Z-1 accept "trust the Router's quote for the recipient within the cap", or ask the
  Coordinator team for a buyer-side check first; Z-2 who registers the witness Provider and settle caller, and
  whether an invite code is available; Z-3 whether the two demo APIs' prices plus fee fit 0.02 zUSDC and 120 s;
  Z-4 whether and when to do this at all (RE-10).

## 12. Next increment (not in this spec): the hired worker as executor

The worker W would run `executor-session` / `executor-prove` and attach to the front itself. R may be offline after
delegation; SubEtha's front and Verifier must remain online. W could keep the response from R until it chooses.
It would add: a holder-scoped attach (R's signed request names W's address; W signs the attach), W-side key or
envelope handling (delegated-d section 9), a bundle return path from W to R, and W-side crash rules.
It relaxes: **G-1** (W receives the final order, which contains the payment header, a bearer until it expires, and
learns a front address); **K-7** (the worker service then holds a payment credential, for one call); **G-3 in
spirit** (W still cannot choose the target, but it now controls whether and when the paid call runs and sees the
plaintext before R does). R could no longer detect W keeping or sharing the plaintext. None of this exists; no claim
may refer to it.

## 12a. Owner decisions and review carry-overs (2026-12-05)

- **Default mode (RE-3).** The owner wants the new form to be the normal one and the old one kept, not removed:
  `requester-executor` is the toolkit's default wherever the witness advertises it; `witness-executor` remains
  selectable and remains the mode of the public `/hire` page (RE-4) and of existing tasks. Lane C implements the default
  in `poc setup` and the per-task `mode.json`; lane D words the README and the toolkit README accordingly. Where this
  section and an earlier section disagree about the default, this section wins.
- **Schedule.** The owner removed the schedule constraint: do the lanes in the order of 10.2 and do not cut the "never
  cut" items.
- **G0 round 3 (APPROVE, implementation may start) carried these into the lanes:**
  - Lane C: specify how a prover supervisor's fresh token reaches the binary's argument list when the retained
    executor directory still carries the session's token, before implementing recovery; test supervisor death
    during prove.
  - Lane A: the id and hex patterns in `packages/protocol/src/witness.ts` are private; lane A may export them from
    that file (a one-line change per pattern) rather than duplicate them.
  - Lane B: `attachSession`'s result must carry the forwarding deadline (`sessionBy`) and an explicit capacity-release
    handle; `onEnd` releases capacity exactly once, including a failure while writing `101`.
  - Lanes C and E: freeze the fake executor's session/prove arguments, its output fixtures and the `testPausePoint`
    names (in lane C's `tests/requester-remote/fake-executor.mjs` header comment) before lane E writes the crash harness.
  - Lane D: the forbidden-phrase test must allow quoted negations and non-claims. Lane E: its acceptance wording keeps
    8.1's explicit "partly met" fallback.

## 13. Open owner decisions

| Id | Question | Recommended default |
|---|---|---|
| RE-1 | Front transport: HTTP/1.1 Upgrade on the existing 443 site, or a separate TLS port? | Upgrade on 443 (proven in B0 without Caddy); WebSocket, also proven, only if the Caddy checks B3 fail; no new port |
| RE-2 | Is a loopback-only, one-accept, ephemeral forwarder on R compatible with G-5 ("R needs no inbound listener")? | Yes; G-5 is read as "no listener reachable from another host" (M-2) and the README says so |
| RE-3 | Default mode of the toolkit once this ships? | **Decided by the owner (2026-12-05): `requester-executor` is the default; `witness-executor` stays available** (`poc setup --mode witness-executor`, and automatically when the witness does not advertise the new mode). The release that makes it the default is published only after the real run RT-15 is recorded |
| RE-4 | Does `/hire` switch to the new mode? | No; it stays `witness-executor` and says why (5.7, 6.4) |
| RE-5 | Keep `witness-executor` available after this ships? | Yes (machines without about 2 GiB free, slow links, `/hire`, existing tasks) |
| RE-6 | May the demo host be changed (Caddy matcher, flag on, service restart) for F1, and when? | After E2 and G1 pass; flag on for the owner's requester first |
| RE-7 | Toolkit release: version and npm publication? | `0.2.0`; publish only after RT-15; the binary packages stay `0.1.0` |
| RE-8 | Session-payload cross-check (5.5): required, or cut-able? | Cut-able; record the digest even if the verdict does not require it |
| RE-9 | Retention of session records on S? | As tombstones: at least 90 days, never while non-terminal |
| RE-10 | Lane Z: when? | After lanes A–F, as its own increment, with Z-1…Z-3 answered first |
| RE-11 | Slow links: document only, or refuse the mode below a measured link speed? | Document only (setup, README, disclosure line 7); no link estimation |

## 14. Not verified

- That Caddy v2.11.9 passes a non-WebSocket `Upgrade`, flushes at once, applies no read or stream timeout under
  180 s to the upgraded connection and keeps live streams across a reload (B3; B0 used a Node proxy instead).
- The whole path with a real Router, a real provider and a real payment header (F1). B0 used a fixture provider and
  hand-made inputs on one machine.
- Proof cost on Linux arm64 as a requester platform, and on Macs with 8 GB of memory (B0: one Apple-silicon Mac).
- That `ps -A -o pid=,pgid=,lstart=` behaves alike on macOS and Linux for the resume scan (C1 tests both, or the
  platform without a passing RT-8a is unsupported for this mode).
- That the Router refuses a purchase for lack of session capacity before settling (5.2; one line read).
- That the Verifier cannot see the response body in proxy mode (taken from the existing requirements, not re-derived).
- The session timings (5.4): the Router document's table, TLSNotary alone on a simulated link; not re-measured.
- Everything in section 11 beyond what the Router-side note states; that note marks its own inferences.

## 15. Execution record

(Filled in as tasks land: commit, tests, review outcome, ownership transfers.)

- **G0**, 2026-12-05: review of v1, REQUEST_CHANGES, applied in v1.1 (section 16). Round 2 on v1.2: REQUEST_CHANGES,
  applied in v1.3 (section 16). A third round on v1.3 is outstanding.
- **B0**, 2026-12-05: transport spike, PASS WITH CONDITIONS (10.2). Run by a separate agent on one Mac, loopback
  only, nothing hosted contacted, no payment. Its conditions were applied in v1.2: destroy on end (F-5, 5.4), 8 MiB
  caps, ALPN `http/1.1` only, slow-link wording (5.4, 6.1 line 7, 9), Caddy checks split out as B3. Its scripts are
  outside the repository; E2 re-creates the harness under `tests/`.
- **Owner**, 2026-12-05: proceed without a schedule constraint. The freeze-date reasoning was removed from 10.3 and
  10.4; the cut order is kept as an ordering of value and the estimates are kept.

## 16. Review record

Gate G0 (Codex CLI, `gpt-6-astra`, read-only) on v1: **REQUEST_CHANGES**, 5 must, 3 should, 1 nit. It confirmed
the core claims (R already receives the header and finalizes; the facts carry the Verifier address; the binary
enforces loopback and one accept; in proxy mode the Verifier dials P) and judged the signature binding, the Router
ownership check, the facts-only target and the shared purchase latch sound in principle. All applied in v1.1, none
declined. (Rows below name v1.1's sections; "placeholder" in the fifth row was filled by B0 in v1.2.)

| Finding | Where applied |
|---|---|
| must: privacy claims too wide (W receives the response; the Router keeps the request with the header) | 0, 1, 2 (tables), 6.1 lines 4–6, 6.2, 6.3, 6.4, 6.5, 9 |
| must: process containment on R | E-4a, 5.1, 5.5 (gated supervisor, parent death, group scan, no cleanup without confirmation), T12a, RT-8, RT-8a |
| must: contradictory recovery and retention | E-5, 5.5 (step 0, retention column, bounded re-prove, `failed` / `refused` / `unknown` / partial publication / prepared rows), 5.6 (bearer files), T12 |
| must: limits not transactional, deadlines incoherent | F-6, 5.4 (steps 1, 2, 11a, 11b, forwarding end, margin row), 5.5 steps 1, 7, 8, T12b, RT-16, RT-17, RT-18 |
| must: implementation not gated on the spike; estimate | 10.2 (B0 redefined, C1 and A1 depend on it, laptop proof in B0, placeholder), 10.3, 10.4 |
| should: mode persistence, capability-off recovery, matcher vs view | E-8, O-1, 5.7, 9, 10.1 (lane C owns the `core.ts` and `child-runner.ts` edits) |
| should: lane Z wording | 11 (registration required; cumulative exposure) |
| should: next increment wording | 12 |
| nit: E-3 | E-3 |

Gate G0, round 2 (same reviewer) on v1.2: **REQUEST_CHANGES**, 5 must, 1 should, 1 nit. Closed from round 1:
privacy, capacity (partly), the spike gate. It confirmed from the code that the facts read carries the Verifier
address, payer, status and deadlines, that the Router checks principal and `ownerKey`, and found no
unauthenticated or foreign-owner path to the single accept. All applied in v1.3, none declined; v1.3 is not yet
re-reviewed.

| Finding (round 2) | Where applied (v1.3) |
|---|---|
| must: prover containment; restart-time identity heuristic | 5.5 (identity = group + token in the argument lists + boot id; recovery check; a fresh gated supervisor per prove attempt with identity and counter durable before the gate), 5.6 (`session` fields), T12a, RT-8a |
| must: conflicting success and retry rules | 5.5 steps 2–9 (fresh preparation per attempt, durable bound of 3 across restarts, retryable / terminal / claim-consumed classes, success = exit 0 + complete output + group empty; normal closure is not a failure), resume table, T12c, RT-19, RT-20 |
| must: deadline check before durable publication | 5.4 steps 12a–12c (`claim_lapsed`, claim kept, zero accepts), T12b, RT-21 |
| must: incomplete wire contract | 5.3 (encoding, strictness, duplicate headers, path/body equality, view read, error envelopes, `426`, the `101` block, the full status table), RT-1 vectors, A1 |
| must: unnamed paths, ownership | 10.1 (every path, one owner; `gated-exec.ts`, the harness files, `session-store.ts`, the not-edited list) |
| should: WebSocket wording; E2 and the local Router | 5.4 option table; 8.1, RT-14, E2 (4 h) |
| nit: stale wording | 15, 16 |
| requested: implementation briefs | 10.5 |
