# Worker-executor mode: design

Status: **Phase 2: design. Revision 6 — changes forced by the recorded passes of WX-1 and WX-2a, listed in
section 18.5; awaiting its review.** Revision 5 approved (tasks review round 2,
[record](reviews/worker-executor-tasks-review2.md)). The design-approval condition "recorded passes of WX-1 and
WX-2a" is met by the evidence recorded in section 15; WX-2b remains required before restricted acceptance.
Revision 4 was approved at commit `5014229`; revision 5 is
the correction found by the tasks review ([tasks review 1](reviews/worker-executor-tasks-review1.md), finding 1)
— the accepted task binds each API's target — confined to the places listed in section 18.4. Earlier rounds: [review 1](reviews/worker-executor-design-review1.md),
[review 2](reviews/worker-executor-design-review2.md), [review 3](reviews/worker-executor-design-review3.md); what changed is listed in section 18. Implements
[`worker-executor-requirements.md`](worker-executor-requirements.md) revision 3 as edited by the coordinator (ids in
brackets: WU-, WM-, WG-, WF-, WW-, WR-, WN-, WC-, WO-, WD-, WT-, WS-, WA-, WX-, WDD-). **Gate: independent review.
Approval of this design additionally requires recorded passes of the experiments WX-1 and WX-2a (section 15) for
the intended deployment scope; drafting proceeds alongside them.** 2026-12-05. Nothing here is built or enabled.

It builds on [`requester-executor-design.md`](requester-executor-design.md) ("RE design"; "RE 4.2" etc.) and on the
**committed** wire contract `packages/protocol/src/verifier-session.ts` (commit `deac26f`), which it does not change.
"witness 7.1" etc. refer to [`witness-design.md`](witness-design.md). Code references are to `deac26f`; Router
references (*Router:*) to the Router repository at `ec61dc6`. Sections 1–13 and 15–18 design **S1** (one worker, one
call at a time, USDC, restricted testnet acceptance); section 14 states what S2 (zUSDC) and S3 (nested hires)
change.

Names: the mode is `worker-executor`; the signed object is the **execution grant**; R = requester, W = worker,
S = the witness (gateway, front, Router, Verifier), P = provider.

## 1. Sequence of one call, with every message

```
R (toolkit)                          W (worker service)                 S (witness)                      P
 hire: accept_task (v2 acceptance: mode + capability, signed by W)  -- before any quote [WW-1]
 W's brain asks for an API  ->  next_action {seq, apiId}
 1 |-- reserve_execution {task, seq} ----->| reservation (atomic, expiring)                  [WW-8]
 2 | keygen, quote, checkQuote, ledger reserve, sign, purchase, finalize   (unchanged plan-call steps 1-7)
   |                                        |            <-- purchase answer: header, release, Verifier addr, deadlines
 3 | [grant built, signed with the funding key, persisted (fsync)]                           [WG-1, WG-6]
 4 |-- POST /v1/verifier-grants  (principal, token, ownerKey; the grant) ------------------>| registration [WG-4]
   |<-------------------------------- 201 grant view (status registered) -------------------|  (no claim, no dial)
 5 | [hand-over persisted (fsync)]  <- R latch [WR-2]
   |-- execute_call {task, seq, reservation, grant, final order} -->| validate [WW-4]; admitted; order -> run dir
   |<-------------------------- {state: admitted} -------------------|
 6 |                                        | gated supervisor; forwarder; sign grantee session request
   |                                        |-- GET /v1/verifier-grants/{pid}/session  Upgrade ---->| admission (5.3)
   |                                        |                         [session record "attaching" = the claim]
   |                                        |                         front --TCP--> 127.0.0.1:<verifier port>
   |                                        |<------------- 101 ------|
   |                                        | gate opened: delivery executor-session ... --tls-mode proxy
   |                                        |   executor <-> forwarder <== TLS ==> front <-> Verifier --TLS 1.2--> P
 7 |                                        | executor-prove -> bundle; execution statement signed [WW-6]
 8 |-- execution_state {task, seq} ------->| {state: bundle_ready, bundleB64, statement}
 9 |-- GET /v1/verifier-grants/{pid} ------------------------------------------------------>| grant view: who attached
10 | attest (R's ownerKey) -> status -> record -> payer-decrypt (verifies the proof)   (unchanged verify.ts path)
11 | verdict: call verified? worker attributed? [WM-6]; ledger
12 |-- supply_result {seq, outcome, callNumber, responseSha256} -->| brain continues with W's own copy of the response
```

Who holds what, step by step:

| After step | R holds | W holds | S holds |
|---|---|---|---|
| 1 | — | a reservation (task, seq) | — |
| 2 | the header, the final order, the release, the delivery secret, `ownerKey` | the reservation | the purchase; the Verifier waiting |
| 4 | + the signed grant | the reservation | + the registration (fields, digest; R's credentials in memory only) |
| 5 | the same | **the final order (with the header) and the grant**, in its run directory | the same |
| 6 | the same | + TLS client state, the response plaintext | + the session record (the claim), naming W's key |
| 7 | the same | + the bundle; the session plaintext is removed after the proof | the same |
| 8–10 | + the bundle, the response (decrypted) | the bundle until collected or its retention bound; the order removed | + the attestation |
| 12 | the record | the response text in memory until the brain has used it; nothing of the call on disk but the record | records |

## 2. Deadlines

All times in milliseconds since epoch unless said otherwise (RE 3.7). The credential's minimum lifetime at issue
is 40 s (*Router:* `src/config.ts:329`); the session window is 180 s (*Router:* `src/config.ts:326`); the attest
window 600 s.

**Each check requires enough time to reach the next check and still pass it** [WR-6]. The path from R's first
check to P's receipt of the request is cut at the check points themselves, so the intervals are contiguous and
every piece of work — each durable write included — lies in exactly one of them:

| Check point | Where | Interval that starts here (measured in WX-2a, then WX-2b) |
|---|---|---|
| `K_reg` | R, before sending the registration | `a`: the registration round trip, S's registration work (5.1), R's durable note of the answer → `K_ho` |
| `K_ho` | R, before the hand-over latch | `b`: the latch write, `execute_call` in transit, W's parsing, authentication and checks 1–6 of 7.2 → `K_admit` |
| `K_admit` | W, check 7 of 7.2 | `c`: checks 8–10 (order digest, **pin hash**), the execution record's publication, the run directory and order file, supervisor and forwarder start, the identity write, the 7.6 signature, the `attach_sent` write, the attach request in transit, S's G1–G7 (signature recovery, the facts read) → `K_att` |
| `K_att` | S, G8 (the inherited `MIN_ATTACH_MS` check) | `d`: G9–G11: capacity and **the claim record's durable publication** → `K_dial` |
| `K_dial` | S, G12's re-check before the dial (inherited `MIN_DIAL_MS`) | `e`: the dial, **S's durable `attached` publication** (B1 writes it before the `101`), the `101` written and in transit, **W's durable `attached` state write** → `K_gate` |
| `K_gate` | W, before opening the gate | `f`: **W's durable gate-state write**, the gate, the binary's start, TLS through the Verifier to P, the request → P receives it |

`M(x)` = 1.5 × the worst value of interval `x` observed under the measured network condition. The thresholds are
defined **from the end backwards; each includes the next check's own requirement**, and is rounded up to a full
second:

```
T_gate     = max(MIN_GATE_MS   = 10,000,  M(f))                 required at K_gate   (W)
R_dial     = max(MIN_DIAL_MS   = 10,000,  M(e) + T_gate)        needed at K_dial     (S enforces only the inherited 10,000)
R_att      = max(MIN_ATTACH_MS = 15,000,  M(d) + R_dial)        needed at K_att      (S enforces only the inherited 15,000)
T_admit    = M(c) + R_att                                        required at K_admit  (W)
T_handover = M(b) + T_admit                                      required at K_ho     (R)
T_register = M(a) + T_handover                                   required at K_reg    (R)
```

So `T_register ≥ T_handover ≥ T_admit ≥ 15,000` always, whatever was measured: a call that passes an upstream
check cannot be refused downstream merely because the downstream floor is higher. S's two constants are B1's and
are not changed; where `R_dial` or `R_att` exceeds them, the difference is carried by W's and R's checks, which
are upstream of S. After P has received the request the credential's lifetime no longer matters; what remains
is bounded by `sessionBy` and `WORKER_EXECUTION_MAX_MS`. A threshold is valid only for the network condition it
was measured under (stated with it); a deployment outside that condition is not covered.

| Check | By | Threshold | Published value (revision 6: WX-2a, condition C) | On failure |
|---|---|---|---|---|
| Witness availability | R, in `reserve`, before the quote | the witness's description offers the mode to this payer (section 9) | — | call refused, nothing quoted |
| Network pre-check | R, in `reserve`, before the quote | the round trips R itself just made — `GET /v1/witness` and `reserve_execution`, each on a new connection — each at most `MAX_PRECHECK_ROUND_TRIP_MS` | 2,000 | call refused `execution_capacity:network_out_of_scope`; nothing quoted, nothing paid |
| **Credential floor** | R, on the quote, **before signing** | the quote's `private.policy.minCredentialLifetimeMs` (the lifetime the Router guarantees at issue) `≥ MIN_ISSUED_CREDENTIAL_LIFETIME_MS` = `T_register` + 3,000 | 35,000 | call refused `credential_floor_too_low`; **nothing signed, nothing paid** |
| Reservation still usable | R, **before signing the purchase** | `reservation.expiresAtMs - now ≥ MIN_RESERVATION_REMAINING_MS` ≥ this kind's purchase timeout + its finalize timeout + `M(a) + M(b)` (arithmetic below) | 60,000 | call refused `execution_capacity:reservation_expiring`; nothing signed or paid |
| Before registering | R | `K_reg`: `min(credentialExpiresAt, sessionBy) - now ≥ T_register` | **32,000** | nothing registered or handed over; paid, not verified (`credential_lifetime_too_short`) |
| Grant expiry | R sets | `min(now + 60,000, sessionBy, credentialExpiresAt)` | — | — |
| At registration | S | grant not expired; `sessionBy` and `credentialExpiresAt` at least `MIN_ATTACH_MS` (15,000, inherited) away | — | `409 deadline_too_close`; nothing registered |
| **Before handing over** | R, after the registration answer, immediately before the latch | `K_ho`: `min(credentialExpiresAt, sessionBy, grant expiry) - now ≥ T_handover`; and the reservation not expired | **29,000** | **nothing handed over** (the credential never leaves R); paid, not verified (`handover_deadline`) |
| Before admitting the hand-over | W | `K_admit`: grant expiry, `credentialExpiresAt` and `sessionBy` at least `T_admit` away | **27,000** | refused `deadline_too_close`; nothing launched |
| At the grantee attach | S | `K_att`, `K_dial`: RE 4.2 steps 7, 11a, 12b as B1 implements them, unchanged (15,000; then `MIN_DIAL_MS` 10,000 before the dial, on the facts already read and the current clock) | — | RE's codes |
| Before opening the gate | W | `K_gate`: grant expiry, `credentialExpiresAt` and `sessionBy` at least `T_gate` away | **23,000** | `failed{attach: deadline_before_gate}` |
| Session | Verifier | until `sessionBy`; its completion against `sessionBy` is recorded per call | — | — |
| Bundle collection | R | until `returnBundleBy` (RE 3.7's formula) | — | not verified, `no_bundle` |
| Reservation | W | lifetime `WORKER_RESERVATION_MS` (120,000, fixed in S1) | — | unconsumed: freed |
| Execution | W | `WORKER_EXECUTION_MAX_MS` (240,000, fixed in S1), counted once from admission and never reset | — | terminated, `failed{timeout}` |

**The published threshold set (revision 6).** WX-2a passed (section 15) and showed that the provisional values of
revisions 2–5 were too low under its condition C at every check. S1 publishes **one set — condition C's — for
every deployment**; there are no per-condition sets:

| Constant (`WORKER_EXECUTOR_THRESHOLDS`) | Value | Enforced by |
|---|---:|---|
| `tGateMs` (`T_gate`) | 23,000 | W, at `K_gate` |
| `R_dial` (needed at `K_dial`) | 24,000 | nobody directly — S enforces the inherited `MIN_DIAL_MS` 10,000; the difference is carried by `T_admit` upstream |
| `R_att` (needed at `K_att`) | 25,000 | nobody directly — S enforces the inherited `MIN_ATTACH_MS` 15,000; carried by `T_admit` |
| `tAdmitMs` (`T_admit`) | 27,000 | W, at `K_admit` |
| `tHandoverMs` (`T_handover`) | 29,000 | R, at `K_ho` |
| `tRegisterMs` (`T_register`) | 32,000 | R, at `K_reg` |
| `minIssuedCredentialLifetimeMs` | 35,000 — **an unmeasured policy bound** | R, on the quote, before signing |
| `purchaseTimeoutMs` | 30,000 — policy (coordinator decision), this kind only | R, on the purchase request |
| `finalizeTimeoutMs` | 10,000 — policy (coordinator decision), this kind only | R, on `payer-finalize-order` |
| `minReservationRemainingMs` | 60,000 — **an unmeasured policy bound**, justified by the arithmetic below | R, before signing |
| `maxPrecheckRoundTripMs` | 2,000 — **an unmeasured policy bound** | R, in `reserve` |

**Measured versus chosen.** The six values `T_gate` … `T_register` are derived from WX-2a's measurements — from
the **largest value observed in ten runs** per condition, times 1.5; ten runs give an observed maximum, **not a
worst-case guarantee**. The values marked "policy" are choices, not measurements: 35,000 (`T_register` plus an
allowance of 3,000 for R's own work), 2,000 (a coarse limit for the pre-check), 60,000, and the two timeouts.
The reservation round trip was not timed in WX-2a.

**This kind's purchase and finalize timeouts, and the reservation arithmetic** (corrected after the review of
revision 6: the shared code waits up to 180,000 ms for a purchase — `DEFAULT_EXECUTE_TIMEOUT_MS`,
`packages/router-client/src/client.ts:98`, `:219`, not overridden in `agents/requester/src/router.ts` — and up to
60,000 ms for finalize, `agents/requester/src/plan-call.ts:322`; with those, no reservation of 120 s could be
kept alive). **For this transport kind only, R enforces a purchase timeout of 30,000 ms and a finalize timeout of
10,000 ms. The shared defaults and the other modes are not changed.** **Why, and what it costs.** The
shorter timeouts exist for one reason: to keep the path from signing to the hand-over inside the worker's
120,000 ms reservation (the arithmetic below). They are not justified by the credential: how long a purchase
takes says nothing about the credential's age — the Router may issue it late in a slow purchase — and with a
long-lived credential (WX-1's was 599 s) a purchase answering after 31 s or 60 s could still have been
registered, handed over and executed. **That call is given up**: R stops waiting at 30,000 ms and records
`unknown` — possibly paid, never repeated — although more patience might have completed it. This is a real cost
of the mode, accepted so that a worker's slot is never held for an open-ended purchase; it is stated in the
money table below.

- *Where the purchase timeout is passed.* The Router client already has the option: `createPrivateRouterClient({
  …, executeTimeoutMs })` (`client.ts:110`); **`packages/router-client` is not edited**. What lacks is a way to
  choose it per call: `RouterPort.privatePurchase` (`agents/requester/src/router.ts:49`; line references in this
  bullet amended 2026-12-06 to the code at that date) gains one optional
  input member, `executeTimeoutMs?: number`. Each of the file's two port factories (the vendored-client one,
  its timed path at `:194-213`, and the Router-checkout one, its timed path at `:284-304`) keeps its client as it is and, when the member is
  present, sends the purchase through a second client instance constructed with the same access and that
  `executeTimeoutMs` (created on first use). Absent member → today's client, today's 180,000. `plan-call.ts`
  (`:520`) passes `executeTimeoutMs: purchaseTimeoutMs` when the transport's kind is `worker-executor`, and
  nothing otherwise.
  **Amended 2026-12-06 (coordinator decision, accepted in review):** the timed path keeps the quote binding. The
  client that issued a quote checks a purchase against it; the second client issued nothing and would check
  nothing. So the port itself remembers a snapshot of every quote it hands out (the client's own
  `privateBindingOf`, with the request id; the last 1,024 quotes) and, **before anything is sent** on the timed
  path, refuses a changed quote (`quote_binding_changed`), another request id (`request_id_changed`), and a quote
  it did not issue or no longer remembers (`quote_not_issued_by_client`) — each as `resource_mismatch`, the
  client's own outcome and reasons (`agents/requester/src/router.ts`, `quoteBindings`). A worker-executor
  purchase therefore must use a quote from the same port instance. The untimed path is the client's own,
  unchanged.
- *Where the finalize timeout is passed.* `finalizeOrder(lab, callDir, call)` (`plan-call.ts:318`, the literal
  `60_000` at `:322`) gains an optional fourth parameter `timeoutMs = 60_000`; the two call sites (`:299`, and
  the resume path at `:538`) pass `finalizeTimeoutMs` for this kind only.
- *Check right after the purchase answer, before finalize* (this kind only): if `min(credentialExpiresAt,
  sessionBy) - now < T_register`, R stops there — no finalize, no grant, no registration — and records the call
  paid, not verified, `credential_lifetime_too_short`. This saves work and W's slot, not the payment.
  **Amended 2026-12-06 (coordinator decision, accepted in review):** the stop is written to the ledger as the
  purchase outcome `not_finalized` (reason `credential_lifetime_too_short`), after `awaiting_session`; it is
  terminal for the call — a resume ends the call with that reason and never finalizes.
- *Money.* A purchase that times out is `unknown` (`transport_uncertain`) under the existing rules: **possibly
  paid, never repeated**, resolved later by the existing status read; the credential, if one was issued, was
  never delivered to R and is not presented to the provider. A finalize that times out is after payment: paid,
  not verified, the credential never leaves R.
- *Arithmetic.* From the pre-signing check to the moment W consumes the reservation (its admission of the
  hand-over), the longest path R can take without having stopped is: purchase 30,000 + finalize 10,000 + registration and hand-over `M(a) + M(b)` = 2,154 + 1,844 = 3,998 →
  a subtotal of **43,998 ms**. `minReservationRemainingMs` = 60,000 leaves a margin of **16,002 ms**, and
  **these are charged against that margin, because no timeout covers them**: the inbound signing step before
  the purchase is sent; and, after finalize, the canonical digest, the grant text, **the grant's signature and
  the durable writes** (the grant record, the note of the registration answer, the hand-over latch) — work that
  runs outside the `lab.run` finalize timeout. WX-2a did not time that work separately: its `D_fin` (the purchase
  answer to `K_reg`: finalize **plus** digest, grant, signature and the grant's publication) was at most 295 ms
  in condition C, so the part outside the timeout was below that there; on a slower machine or disk it is
  **unmeasured, and is inside the margin by assumption**, as is a registration or hand-over slower than
  1.5 × the observed maximum. And 60,000 must itself remain of a reservation that lives 120,000: the quote (its
  own timeout is 30,000) and the checks between `reserve` and signing have 60,000. So the arithmetic holds with
  these timeouts, and only with them.
- *The boundary case* (a test, WET-12): the purchase answers after 29.9 s, finalize takes 9.9 s. (i) With a
  long-lived credential (the fixture's 600 s): `K_reg` passes, registration and hand-over follow, and the
  hand-over reaches W with at least 60,000 − 39,800 − 3,998 ≈ 16 s of the reservation left — the call proceeds.
  (ii) **A purchase answer that arrives with about 10 s of credential left** — arranged explicitly, since a
  floor-lifetime credential does not by itself establish that (the Router may issue it at any moment of the
  29.9 s): the Router double's answer carries `deadlines.credentialExpiresAt = (the injected clock at the moment
  the answer is delivered) + 10,000` and a `sessionBy` far away, and the test's injected clock is what R's
  check reads. R's check right after the answer finds 10,000 < `T_register` and stops before finalize; paid,
  not verified. (In the real-binary variant the same is arranged with the provider fixture's offer lifetime:
  an offer of 42 s and a Router held for 25 s **after** issuance (well inside the 30 s purchase timeout once issuance overhead is added, and leaving less than `T_register` of a 42 s credential) by a pause point in its double — not by a slow
  purchase alone.) (iii) The purchase answers after 30.1 s — also with a 600 s credential: `unknown`, nothing
  finalized, never repeated; this is the given-up call of "Why, and what it costs".
| `condition` | `"C: RTT <= 300 ms and >= 1 Mbit/s per direction on R-S, R-W and W-S; WX-2a harness, 2026-12-05"` | — |

On a faster link the same set applies: the checks compare the time **remaining**, and on conditions A and B the
path used 0.4–4 s of the 40, so a 32,000 threshold at `K_reg` is met with room (measured there: `T_register`
would be 18,000). One set costs nothing on good links and is the only one that is safe on the slowest supported
one. WX-2b re-measures on the implemented path and may only raise these values (section 15).

**The supported network scope, and who can know it.** The thresholds hold for: **round-trip time at most 300 ms
and at least 1 Mbit/s in each direction on each of the three links**, no loss, and a call like the measured one
(a GET with a small response: one session moves about 0.59 MB from W to S and about 1.58 MB from S to W before
and around the request — at 1 Mbit/s the larger direction alone takes 12.7 s, which is why `f` is 15 s and
`T_gate` 23 s). A larger response, a POST, a lossy or slower link are **outside the scope**: nothing in the
design makes such a call fit, and it can end paid and not verified.

- *What R can check before paying:* only its own two links, and only their round-trip time — the network
  pre-check above. It does not measure bandwidth, and it knows nothing of the W↔S link, which carries the
  session and decides `f`. **The pre-check is a coarse refusal heuristic, not a certification of the scope**:
  passing it (two round trips under 2 s) does not establish 300 ms and 1 Mbit/s on any link; it only refuses
  the plainly hopeless case before money moves.
- *What W can check:* nothing useful before the call. W's acceptance and its published bounds **do not commit to
  a network quality** and say so (11.3); the worker's description names the scope the mode was measured for.
- *What the time checks do:* they refuse a call that is already late at a check point. They cannot see that the
  part still ahead (`f`, after `K_gate`) will be slower than measured: on a W↔S link below the scope the request
  reaches P after the credential expired, the session fails, and the call is paid and not verified. This is
  disclosed (11.1 line 6).

**The 40 s minimum credential lifetime: workable, with the check before payment.** The Router guarantees that an
issued credential has at least `private.policy.minCredentialLifetimeMs` left (40,000 today for x402; *Router:*
`src/core/private.ts:447`, `:777`) and publishes that number in the quote; the lifetime actually issued follows
the provider's offer (WX-1: a 600 s offer gave 599 s; WX-2a: a 42 s offer gave 40.8–41.9 s). **R cannot see the
provider's offered lifetime before paying** — the quote's `private.outbound` carries no lifetime (*Router:*
`src/core/private.ts:436-444`) — so the only thing R can require before it signs is the Router's floor. With
`T_register` = 32,000, **the time R has for finalize, the grant and its durable write is `credentialExpiresAt −
now − 32,000`, counted from the actual expiry and the actual clock** — not "40 s minus 32 s". The floor is
guaranteed **at issue**; by the time the purchase answer reaches R some of it is already gone (the Router's own
steps after issuance, the answer in transit). In WX-2a, with a 42 s offer, the answer arrived with 40.8–41.9 s
left, which gave about 7.7 s against the effective expiry the harness used, and R's work took at most 0.3 s; a
slower purchase answer leaves less, and nothing guarantees 40 s at R. The mode therefore **requires a floor of at
least 35,000 ms** (`T_register` + 3,000 for that work) **and refuses before signing when the quote shows less** —
today's 40,000 passes with 5 s to spare; a Router configured with a lower floor, or a rail with one (the MPP
rail's is 12,000), is refused before any payment. No longer lifetime than the Router's floor is demanded: it
could not be checked before paying. (Showing the offer's lifetime in the quote would let R refuse more cases
before payment; that is a Router change and outside this increment.)

**What each miss costs** — exact about money. "Paid" = R's inbound payment to the Router for this call (its
total: price and fee) was settled at purchase and is not refunded; the provider is paid only if the credential
is presented to it in time.

| Miss | When | The credential | Money | Recorded |
|---|---|---|---|---|
| Witness unavailable, network pre-check, no reservation | before the quote | does not exist | **nothing paid** | call refused |
| Credential floor too low; reservation expiring | on the quote, before signing | does not exist | **nothing paid** | call refused |
| The Router issues less than its floor | at purchase | not released | as today in every mode: the Router answers `unknown` (`private_credential_lifetime`); possibly paid, by the Router's rules | unchanged handling |
| The purchase does not answer within this kind's 30,000 ms — **including a purchase that would have answered later with a credential still long enough to use** | at purchase | never delivered to R | **`unknown`: possibly paid** (existing rules; resolved by the later status read); never repeated; provider not paid | `unknown:transport_uncertain` |
| Too little lifetime left when the purchase answer arrives (checked before finalize) | after payment | **never leaves R**; nothing finalized or registered | paid; provider not paid | not verified, `credential_lifetime_too_short` |
| Finalize does not finish within this kind's 10,000 ms | after payment | never leaves R | paid; provider not paid | not verified (the existing finalize failure) |
| `K_reg` missed (R was slow after the purchase answer) | after payment | **never leaves R**; not registered | paid; provider not paid | not verified, `credential_lifetime_too_short` |
| Registration refused by S (`deadline_too_close`, stage, pause) | after payment | never leaves R | paid; provider not paid | not verified, `grant_refused:<code>` |
| `K_ho` missed (registration was slow) | after payment | never leaves R; the grant lapses | paid; provider not paid | not verified, `handover_deadline` |
| `K_admit` refused by W | after payment | **has left R** (W received the order and launched nothing) | paid; provider not paid unless W misuses the header | not verified, `handover_refused:deadline_too_close` |
| S's checks at `K_att` / `K_dial` | after payment | at W; no dial | paid; provider not paid unless W misuses | not verified (reason from the grant view) |
| `K_gate` missed at W | after payment | at W; **the purchase's one claim and the Verifier's accept are consumed** | paid; provider not paid unless W misuses | not verified, `session_interrupted` |
| The link is slower than the scope after `K_gate` | after payment | presented late or not at all | paid; the provider is paid only if it accepted the request before expiry | not verified |

In none of these does R fall back to running the session itself or to the witness's executor (WC-2), and in none
is the call repeated: a miss after payment costs that call's total, once. The inherited front constraints are
never lowered by a measurement.

## 3. Wire contract additions (`packages/protocol/src/execution-grant.ts`, new)

### 3.1 Version strategy [WF-6]

The committed session contract is **not changed**: its strict parsers reject unknown keys, and requester-executor
clients keep receiving exactly what they were built against. Everything of this mode lives under a **new path
family, new versions, a new upgrade token and new signing-text headers**:

| Thing | requester-executor (unchanged) | worker-executor (new) |
|---|---|---|
| Paths | `/v1/verifier-sessions/{paymentId}` | `POST /v1/verifier-grants` (registration), `GET /v1/verifier-grants/{paymentId}` (retrieval, R), `GET /v1/verifier-grants/{paymentId}/session` (the grantee's attach) |
| Upgrade token | `subetha-verifier-stream/1` | `subetha-verifier-grant-stream/1` |
| Request header | `x-subetha-session-request` | `x-subetha-grant-session-request` |
| Versions | `subetha-verifier-session-request-v1`, `…-view-v1` | `subetha-execution-grant-v1`, `subetha-grant-view-v1`, `subetha-grantee-session-request-v1` |
| Signing-text first lines | `SubEtha witness - verifier session v1` | `SubEtha witness - execution grant v1`, `SubEtha witness - grantee session v1` |

A purchase attached by a grantee still has **one** session record (the claim is shared, 5.3). On the old path its
view is the unchanged v1 view (no new key); the attaching key and the grant appear only in the grant view. Reused
from `verifier-session.ts` without change: `SESSION_PAYMENT_ID`, the bounds (`MAX_SESSION_HEADER_LINES`, `…_BYTES`,
`MAX_SESSION_RESPONSE_BYTES`, `MAX_SESSION_JSON_DEPTH`), `SESSION_ERRORS` and its three sets, the `101` head rules
(`switchingProtocolsHead` with the new token as a parameter of a new sibling function), `sessionJsonWithinBounds`,
`SessionEndReason`, the byte and idle limits.

### 3.2 The execution grant [WG-1…WG-3]

Text **7.5**, EIP-191, the rules of witness section 7, built by R from its own call record and the hire's pinned
snapshot; rebuilt by S from the registration body and its own origin:

```
SubEtha witness - execution grant v1
witness: <witness origin>
payment: <paymentId>
order: <orderId>
intent sha256: <hex>
final order sha256: <hex>
grantee: <EIP-55 address>
nonce: <32 hex>
expires: <ms since epoch>
```

Signed with the funding key that signed the purchase's inbound authorization. `grantee` is the address in the hire
record's ENS snapshot (`HireRecord.worker.address`, witness 3). `nonce` is the call's `idempotencyKey`
(`execution.json`). `grant sha256` := sha256 of the UTF-8 text. `intent sha256` is the request digest of the
purchase (the intent contains the target and the order skeleton); `final order sha256` binds the exact order,
header included.

**`finalOrderSha256` is the digest of the order's canonical bytes — the definition the committed code already
uses, and the same function** (made explicit in revision 6; WX-2a's first trial compared plain file digests and
was refused, because the Router's `finalOrderB64` and the file `payer-finalize-order` writes are the same JSON
value in different byte forms). Exactly: `finalOrderSha256 := canonicalFinalOrder(input, mode).sha256`
(`packages/protocol/src/witness.ts:1242`), i.e. `finalOrderSha256(canonicalBytes)` (`:1207`) over the canonical
bytes that function returns — never a sha256 of a file or of a base64 payload as received.

| Who | Input | Mode | Committed precedent |
|---|---|---|---|
| R | its own `order_final.json` | `"lab"` (whitespace-insensitive, otherwise strict) | `agents/requester/src/plan-call.ts:350`, `transport-requester-executor.ts:634` (`final_order_digest_mismatch`) |
| S, at registration (5.1 step 10) and at the attach (G9) | the Router facts' `finalOrderB64`, decoded | `"exact"` | `witness/src/gateway.ts:865`, compared at `:813` and `:1329` (`final_order_mismatch`) |
| W, at the hand-over (7.2 step 8) | `ExecuteCallInput.finalOrderB64`, decoded | `"exact"` | — (new; the same call) |

R puts into the grant the digest from its call record (`call.finalOrderSha256`, computed at finalize) and sends
W **the canonical bytes** (`canonicalFinalOrder(…, "lab").bytes`, base64) — not its file's bytes. W requires the
decoded bytes to be already canonical (`"exact"` refuses anything else: `order_not_canonical`), requires
`.sha256` to equal `grant.finalOrderSha256` (`order_digest`), and writes **those canonical bytes** as the order
file its binary reads (as the witness's own executor does). No party defines another canonical form: the
"sorted keys" form WX-2a's stand-ins used is not the definition. `handoverSha256` and `parseExecuteCallInput` are
unchanged in shape: the hand-over's digest is over the canonical JSON of its fields, and because R always sends
the canonical order bytes, an identical replay has identical `finalOrderB64`.

```ts
interface ExecutionGrant {
  version: "subetha-execution-grant-v1";
  paymentId: string; orderId: string; intentSha256: string; finalOrderSha256: string;
  grantee: string;          // EIP-55
  nonce: string;            // 32 lowercase hex
  expiresAtMs: number;      // <= now + MAX_GRANT_AHEAD_MS (120,000) at registration
  payerSignature: string;   // EIP-191 over 7.5
}
```

### 3.3 Registration and retrieval [WG-4…WG-6]

*Registration.* `POST /v1/verifier-grants`, `content-type: application/json`, body = the `ExecutionGrant` (at most
2 KiB), headers `x-router-principal`, `authorization: Bearer`, `x-router-owner-key` exactly as `POST
/v1/executions`. *Retrieval.* `GET /v1/verifier-grants/{paymentId}` with the same three headers. Both answer with
the grant view or an error envelope (the RE contract's: `{"error": code}`, `retryAfterMs` on `429`).

```ts
type GrantStatus = "registered" | "lapsed" | "claimed";
type ClaimPath = "grantee" | "payer" | "witness-executor";
interface GrantView {
  version: "subetha-grant-view-v1";
  paymentId: string; grantSha256: string; grantee: string; expiresAtMs: number;   // the registration
  status: GrantStatus; registeredAtMs: number;
  claim?: {                           // present exactly when status is "claimed": what took the purchase's one claim
    path: ClaimPath;
    // path "grantee" only — read from the session record, never copied from the registration:
    grantSha256?: string;             // the grant the admitted grantee request named
    attachedBy?: string;              // EIP-55: the key whose 7.6 signature the front verified
    nonce?: string;                   // of the grantee session request
    // paths "grantee" and "payer" — the session record's state, as in the v1 session view:
    state?: VerifierSessionState;     // attaching | attached | closed | failed
    attachedAtMs?: number;            // B1's field, unchanged: the witness connected this request to the Verifier
    endedAtMs?: number;
    bytes?: { toVerifier: number; fromVerifier: number };
    end?: { reason: SessionEndReason };
  };
  witness: { origin: string; routerRecipient: string };
}
```

The view reports **whichever path won the purchase's one claim**, truthfully [WG-6, WF-3]:

| What exists for the purchase | `status` | `claim` |
|---|---|---|
| The registration only, grant not expired | `registered` | absent |
| The registration only, grant expired | `lapsed` | absent |
| A session record made by a grantee attach | `claimed` | `path: "grantee"` with the record's `grantSha256`, `attachedBy`, `nonce`, and the state members |
| A session record made by the payer's own attach (RE path) | `claimed` | `path: "payer"` with the state members only; **no** `grantSha256`, `attachedBy` or `nonce` |
| An execution record (`POST /v1/executions`) | `claimed` | `path: "witness-executor"` only |

Strict parsing: the members allowed and required per `path` are exactly those of the table; `state` combinations
as RE 3.5 (`closed` ⇔ a closed reason with `attachedAtMs` and `bytes`; `interrupted` never has `bytes`; times
monotonic). A grant that expired after a claim was made stays `claimed`.

**What `attachedAtMs` means — exactly B1's semantics, for the payer and the grantee path alike.** The gateway
writes it, durably, with the state `attached`, **after the TCP connection to the purchase's Verifier succeeded
and before the `101` is written** (`witness/src/gateway.ts:1086`; the front writes the `101` afterwards,
`witness/src/verifier-front.ts:248-257`). It therefore shows: the request was admitted, the purchase's claim was
taken on this path, and the witness connected that request to the Verifier — the Verifier's single accept was
consumed. It does **not** show that a `101` was written or received, that any byte was relayed, that a TLS
session or a request to P took place, or that the client was still there: a client that disappears during the
dial, or a gateway that stops between this write and the `101`, leaves a record with `attachedAtMs` and then a
failed end (`peer_closed` / `interrupted`). It is absent for every failure before the dial succeeded
(`verifier_unreachable`, `lapsed_before_dial`). No field is added for the `101`.
The v1 session view on the old path is unchanged and never shows these members. `201` for a creation, `200` for a
retrieval (an identical replay) and for `GET`.

| Status | Code | When |
|---:|---|---|
| 400 | `grant_invalid` (new) | body or fields malformed; path / body id mismatch |
| 400 | `signature_expired` | the grant's expiry passed or is more than 120 s ahead (creation only) |
| 401 | `unauthorized` | credential headers missing or malformed |
| 403 | `payer_mismatch` | the grant's signer is not the purchase's recorded payer |
| 404 | `purchase_not_found` | unknown or not the caller's purchase |
| 404 | `grant_not_found` (new) | retrieval: the caller owns the purchase and no registration exists (authoritative) |
| 409 | `grant_exists` (new, + `view`) | creation of a **different** grant for a purchase that has one |
| 409 | `session_exists`, `execution_exists` | creation when the purchase already has a claim or an execution and **no** registration of this grant |
| 409 | `purchase_not_executable`, `deadline_too_close`, `order_mismatch`, `final_order_mismatch` | as RE 4.2 |
| 429 | `rate_limited` | limits |
| 503 | `mode_off`, `final_order_unavailable` | stage / pause / allow-list; facts unavailable |

**Creation versus retrieval** [WG-6]: a `POST` whose grant is byte-identical (same `grantSha256`) to the
registration on record is a retrieval — it returns the existing registration with its **current** status in every
later state (claimed by any path, lapsed), renews nothing, consumes nothing and stores nothing (in S1 it does not
re-supply the in-memory credentials of 5.2 either). Only a `POST` for a purchase with no registration is a
creation. Both reads require the owner's Router credentials: **a grantee has no way to read a registration, a
view or a record** — a request to either path without them is `401`, and the grantee's signature is not a
credential for them [WF-4].

### 3.4 The grantee's attach [WF-1]

Text **7.6**, signed by W's identity key:

```
SubEtha witness - grantee session v1
witness: <witness origin>
payment: <paymentId>
grant sha256: <hex>
nonce: <32 hex>
expires: <ms since epoch>
```

`GET /v1/verifier-grants/{paymentId}/session` over HTTP/1.1 with `connection: upgrade`, `upgrade:
subetha-verifier-grant-stream/1` and `x-subetha-grant-session-request` = unpadded base64url of the canonical JSON
of

```ts
interface GranteeSessionRequest {
  version: "subetha-grantee-session-request-v1";
  paymentId: string; grantSha256: string;
  nonce: string;            // 32 lowercase hex, chosen fresh by W per call; NOT persisted (amended 2026-12-06, below)
  expiresAtMs: number;      // <= now + 120,000 and <= the grant's expiry
  granteeSignature: string; // EIP-191 over 7.6
}
```

**Amended 2026-12-06 (coordinator decision, accepted in review; WK3):** the nonce is **not persisted** by W. W
draws it fresh for the call, signs the 7.6 text with it and uses it for that one attach attempt only. The
at-most-one-attach property does not rest on the nonce: it is given by the durable `attach_sent` latch (7.3 step 3,
written before the attempt) together with the rule of one attach attempt and no retry (7.3 step 4). After a crash W
never re-sends: a record found at `attach_sent` or `attached` ends `failed{restart: session_interrupted}`, and later
states follow 7.4's table (a terminal state is kept; `session_done` or `proving` becomes `bundle_ready` when a
complete bundle copy is retained, otherwise `failed{restart: prove_interrupted}`) — none of them attaches again,
so a persisted nonce would have no use. What was presented is evidenced by the witness's session record (`nonce`, 3.3).
Everything else in this section is unchanged.

**No Router credential header is sent**: W holds none [WW-3]. The request's strictness, bounds and rejection
precedence are RE 3.6's with the new names (a sibling `classifyGrantRequest`). Success is the `101` block with
`Upgrade: subetha-verifier-grant-stream/1` and `x-subetha-session-nonce`.

**Answers are in two classes, separated by the grantee's authentication** [WF-2]:

- *Before authentication* — answers that depend only on the request itself or on the caller's address:
  `400 session_request_invalid`, `400 signature_expired` (the request's own expiry against the clock),
  `421 host_not_allowed`, `426 upgrade_required`, `429 rate_limited` (address and global budgets). **Every
  failure that depends on the purchase or the registration is the one answer `404 grant_not_registered`, byte for
  byte the same body**: no registration for the payment id, an unknown purchase, a registration with another
  digest, a signer that is not the registered grantee, a request expiry after the grant's. Nothing else about the
  purchase is read or disclosed before the signature is verified: no Router facts read, no session or execution
  record. The signature recovery is performed in every one of these cases (against the request's own text when
  there is no registration), so the amount of work does not tell them apart.
- *After authentication* (a registration exists, its digest equals the request's, the 7.6 text S builds is signed
  by its grantee): the codes of `SESSION_ERRORS` that describe this purchase's state — `session_exists`,
  `execution_exists`, `purchase_not_executable`, `deadline_too_close`, `claim_lapsed`, `no_capacity`,
  `mode_off`, `final_order_unavailable`, `verifier_unreachable`, `internal` — as **codes only**: the body is
  `{"error": code}` (and `retryAfterMs` on `429`), never a view (sibling builders `grantErrorBody` /
  `parseGrantError`; the session builders require a view for `session_exists` and are not used).

There is no `grantee_mismatch` code.

### 3.5 Worker protocol additions (MCP tools of the worker service, all R-initiated) [WW-2]

```ts
// accept_task v2: AcceptTaskInput gains executor?: { mode: "worker-executor"; witnessOrigin: string }
// tool reserve_execution
interface ReserveExecutionInput  { taskId: string; taskSecret: string; seq: number }
type WorkerRefusal = { ok: false; reason: WorkerRefusalCode; retryAfterMs?: number };   // the one refusal envelope of all three tools
type ReserveExecutionOutput = { ok: true; reservationId: string; expiresAtMs: number } | WorkerRefusal;
// tool execute_call
interface ExecuteCallInput { taskId: string; taskSecret: string; seq: number; reservationId: string;
  grant: ExecutionGrant; finalOrderB64: string;                       // canonical final-order bytes (witness 4.4)
  target: { host: string; port: 443; path: string; method: "GET" };
  deadlines: { credentialExpiresAt: number; sessionBy: number } }
// tool execution_state
interface ExecutionStateInput { taskId: string; taskSecret: string; seq: number }
type WorkerExecutionState = "admitted" | "attached" | "session_done" | "proving" | "bundle_ready" | "failed";
interface ExecutionStateOk { ok: true; state: WorkerExecutionState; handoverSha256: string;
  recordRetainUntilMs: number;
  bundle?: { sha256: string; bytes: number; b64: string };            // exactly when bundle_ready and still retained
  statement?: { text: string; signer: string; signature: string };    // exactly when bundle_ready or failed
  failure?: { stage: "attach" | "session" | "prove" | "restart" | "timeout" | "storage"; reason: string } }  // exactly when failed
type ExecutionStateOutput = ExecutionStateOk | WorkerRefusal;        // also the answer of execute_call
```

`handoverSha256` = sha256 of the canonical JSON of the `ExecuteCallInput` without `taskSecret`: an identical
replay has the same digest. Exact behaviour, frozen with vectors:

| Case | Answer |
|---|---|
| Any of the three tools: unknown task, wrong secret, task not in this mode | The existing tools' answer for an unknown task or a wrong secret — one answer for all three causes |
| `reserve_execution`, first for this (task, seq), a slot free, seq = the brain's published request | `ok` with a new `reservationId`, `expiresAtMs = now + WORKER_RESERVATION_MS` |
| `reserve_execution` repeated for the same (task, seq) while the reservation is live and unconsumed | The **same** `reservationId` and the **same** `expiresAtMs` — never renewed |
| … after it was consumed | `reservation_consumed` |
| … after it expired unconsumed | `reservation_expired` (one reservation per seq, ever: the call is over) |
| … slot taken, storage budget short, record limit reached | `no_capacity` with `retryAfterMs` |
| … executor switched off, paused or in `cleanup_unconfirmed` (7.5) | `executor_off` |
| … seq is not the brain's published request | `seq_not_current` |
| `execute_call`, a retained execution exists for (task, seq) with the same `handoverSha256` | Its current `ExecutionStateOk` — **checked first, before every other rule** (7.2) |
| … with another `handoverSha256` | `handover_conflict` |
| `execute_call`, first admission, a check of 7.2 fails | `WorkerRefusal` with that check's code: `handover_invalid`, `seq_not_current`, `reservation_unknown`, `reservation_expired`, `grant_invalid`, `grant_signer`, `grant_grantee`, `witness_not_allowed`, `deadline_too_close`, `order_not_canonical`, `order_digest`, `order_mismatch`, `target_mismatch`, `binary_pin`, `executor_off`. **No execution record is created and no statement is signed**: nothing was launched, and R records `handover_refused:<code>` |
| `execution_state`, no execution for (task, seq), or the clock is past its `recordRetainUntilMs` | `execution_not_found` |
| `execution_state`, between `bundleRetainUntilMs` and `recordRetainUntilMs` | The state and statement, without `bundle` |
| `execute_call`, the clock is past the execution's `recordRetainUntilMs` (whether or not the file is still on disk), or no execution exists and the task is no longer live | `execution_not_found` — it never falls through to a first admission |
| `reserve_execution` for a seq whose record has expired | As for any task that is no longer live (a record expires only 24 h after the task's deadline): the unknown-task answer, or `seq_not_current` if the task is still stored |

**Expiry is logical.** "Retained" in this table always means "the clock is before `recordRetainUntilMs`",
evaluated at the request; physical deletion follows within a bounded grace (7.1) and changes no answer.
Authentication after the task has left the task store uses the secret's digest in the execution record, and
therefore ends with the record: after `recordRetainUntilMs` a request for a task the store no longer has gets the
unknown-task answer, and one for a task the store still has gets `execution_not_found`. A reservation is a
record of its own (task, seq, id, expiry, consumed or not; 1 KiB, counted in 7.1's accounting), which is what
makes "one reservation per seq, ever" hold across restarts.

A 7.7 statement exists exactly for admitted executions: `outcome: bundle` at `bundle_ready`, `outcome: failed`
with the failure's `stage:reason` as its reason at `failed`.

**Amended 2026-12-06 (coordinator decision, accepted in review): two readers of a state answer.** The worker's
contract stays strict: `parseExecutionStateOutput` requires the statement exactly at `bundle_ready` and `failed`,
and is what a worker must emit. The requester reads an answer with `parseExecutionStateAnswer`, which differs in
one case only: a `bundle_ready` answer whose `bundle` passed every bundle rule (presence, shape, canonical
base64, at most 256 KiB, length and sha256 equal to the bytes) and whose `statement` is absent, or present and
not a statement by shape, is read as **the bundle without a statement**, with `statementDefect`
(`ExecutionStatementDefect`) `statement_missing` or `statement_malformed`; nothing of a malformed statement is
returned and an absent one is never returned as present. Every other rule still refuses the whole answer — the
envelope's exact keys, the state, the hand-over digest, every bundle rule, the failure rules, and the statement
rule of every answer that carries no bundle. **Exception, accepted in review:** the rules on the document as a
whole refuse the answer even when the defect lies inside the statement — the raw reader's size limit and its
refusal of a key twice at any depth (`parseWorkerExecutionJson`), and the JSON bounds (nesting depth; a
forbidden key `__proto__`, `constructor`, `prototype`). They are read before any member is; verification is
independent of the statement once a bounded, unambiguous answer has yielded an accepted bundle — not before.

**Response size.** Both `execute_call` and `execution_state` may carry the bundle (≤ 256 KiB raw, ≈ 350 KiB as
base64). For **these two tools only**, the worker's response limit and the requester's client parser limit are
`MAX_WORKER_EXECUTION_RESPONSE_BYTES` = 512 KiB; every other tool, and every request, keeps
`MAX_WORKER_PAYLOAD_BYTES` (256 KiB, `packages/protocol/src/witness.ts:45`).
**Amended 2026-12-06 (coordinator decision, accepted in review): what each 512 KiB bounds.** On the worker the
limit bounds the **tool text** (the JSON of the answer; over it, the tool answers the error `response_too_large`,
`agents/worker-service/src/mcp.ts`). On the requester it bounds the **HTTP body** of the two tools' answers — a
second worker client whose pinned fetch has `maxBytes` = 512 KiB carries `execute_call` and `execution_state`
only (`reserve_execution` and every other tool keep the 256 KiB client) — and the bounded reader then bounds the
tool text to 512 KiB as well; since the body carries the MCP framing around the text, the effective tool text on
the requester side is a little smaller than 512 KiB. The largest bundle answer (a 256 KiB bundle with its
statement) fits: WR3 records 350,370 bytes, and its adapter test asserts between 350,000 and 352,000 through the
real MCP client and the pinned fetch. That it also passes the reverse proxy of the deployment is for WE2 to show
(WET-16); it has not been shown yet.

**`responseSha256`** is the sha256 of the **exact response body bytes**, with no sanitising: on R the bytes of
`response.bin` as `payer-decrypt` wrote them; on W the payload bytes of its own session output, decoded but
otherwise unchanged. `suppliedTextOf` is applied only afterwards, to make the text W's brain sees. That the two
sides hold byte-identical bodies is recorded by WX-1 and asserted in WET-16.

**Acceptance v2** (text 7.1 with a new first line and three more lines; the v1 text is unchanged for the two
existing modes) [WW-1, WDD-10]:

```
SubEtha Proof of Call - task acceptance v2
…the ten lines of 7.1, in the same order; its "task sha256" line is the digest of the v2 task body (3.6)…
mode: worker-executor
executor: delivery sha256 <64 hex of the binary W will run>; witness <witness origin>
targets sha256: <64 hex: the digest of the accepted API targets, 3.6>
```

R requires: the first line, `mode: worker-executor`, the witness origin equal to its own, the binary digest
equal to a published pin (`packages/toolkit/src/pins.ts`), **and the `task sha256` and `targets sha256` lines
equal to the digests R computes from the task body it sent**; anything else — a v1 acceptance, a parse error, a
generic tool error from an old worker — is classified **locally** as "cannot execute" [WC-3].

**Execution statement** (text 7.7, signed by W's identity key) [WW-6]:

```
SubEtha Proof of Call - execution statement v1
acceptance sha256: <sha256 of the v2 acceptance text>
task: <taskId>
seq: <decimal>
payment: <paymentId>
grant sha256: <hex>
outcome: <bundle | failed>
bundle sha256: <hex, or - when failed>
reason: <fixed code, or - when bundle>
```

**Final answer v2** (text 7.2 with first line `… task answer v2`): its `supplied sha256` is over rows `[seq,
outcome, callNumber|null, responseSha256|null]` — outcomes and the digest of the response R decrypted, no text
[WR-5, WDD-11]. `supply_result` v2 carries `responseSha256` in place of `text` / `textSha256`.

**Published worker bounds** [WW-10]. The bounds of 7.1 are fixed constants of the protocol version in S1
(`WORKER_EXECUTOR_BOUNDS_V1` in `execution-grant.ts`: reservation lifetime, execution maximum, bundle and record
retention, storage budget, one call at a time), stated in the worker's description (11.3). They are not part of
the signed acceptance; a worker that needs different bounds needs a new bounds version.

Vectors frozen with the protocol file: each text; the grant, the grantee request and the grant view in canonical
JSON and base64url; every refused encoding of RE's RT-1 applied to the two new requests; a deterministic EIP-191
vector for 7.5, 7.6 and 7.7; cross-domain refusals (a 7.3 or session-request signature presented as a grant and
the reverse; a grant as a grantee request); **one mutation vector per bound field** of 7.5, 7.6 and 7.7 (each
line changed alone → another signer recovered), including the witness origin (**cross-origin replay**: a grant or
grantee request signed for one origin, presented at another); every row of the grant-view table allowed and, per
`path`, one view with a member of another path refused; every row of the worker-tool table; `responseSha256` over
a body containing control characters, invalid UTF-8 and a trailing newline (raw bytes, not the sanitised text);
the two response-size limits at their maximum and one byte over.

### 3.6 Task body v2: the accepted targets (added in revision 5) [WW-4, WT-4]

**Why.** In the two existing modes the worker never needs a Provider address: the task body it accepts
(`TaskBody`, `packages/protocol/src/witness.ts:459`) holds API ids and descriptions only, its parser rejects
any other field, and the requester strips the targets before sending it (`agents/requester/src/hire.ts:76-80`).
In this mode **the worker calls the Provider itself**, and its validation before launch (7.2) must compare the
order with a target it accepted when it took the task — not with a target that arrives in the same hand-over as
the order, which a hostile requester could substitute together. So for worker-executor hires, and for them
only, the accepted task binds each API's target. `TaskBody` v1, its parser, the v1 acceptance and both other
modes are untouched.

```ts
interface AcceptedApiTarget { scheme: "https"; host: string; port: 443; path: string; method: "GET" }
interface TaskBodyV2 {
  version: "subetha-task-body-v2";
  taskId: string; instruction: string;                 // as v1
  apis: { id: string; description: string; target: AcceptedApiTarget }[];   // v1's entries plus the target
  maxCalls: number;                                    // as v1
}
```

- **The target is exactly what the order check compares.** `host` and `path` are the strings a final order
  carries for its target (the fields `canonicalFinalOrder(…, "exact")` validates and returns,
  `packages/protocol/src/witness.ts:1242`), under that function's own grammar; `scheme`, `port` and `method` are
  the constants the mode supports. Comparison is **byte equality** of `host` and `path` and equality of the
  three constants — no normalisation, no case folding, no default path, no query rewriting at comparison time.
- **Strict parser** `parseTaskBodyV2`: exactly these keys at each level; every v1 rule for `taskId`,
  `instruction`, `apis[].id`, `apis[].description`, `maxCalls` and the list's bounds, unchanged; `apis[].id`
  unique; each `target` with exactly its five keys, the three constants exact, `host` and `path` passing the
  order's target grammar and its length limits; a v1 body (no `version`, no `target`) is refused by this parser
  and a v2 body is refused by `parseTaskBody` — neither is ever read as the other.
- **Canonical text and digests.** `task sha256` (the existing line of the acceptance) = sha256 of the canonical
  JSON of the parsed `TaskBodyV2` — the same rule as v1, over the v2 body, so the instruction, the ids, the
  descriptions and the targets are all under W's signature. `targets sha256` = sha256 of the canonical JSON of
  the array `[[id, scheme, host, port, path, method], …]` **sorted by `id`** — a digest of the targets alone,
  on its own line, so that a verdict, a report or an audit can show which targets W accepted without the
  instruction text.
- **`accept_task` in this mode**: `{ hire, task: TaskBodyV2, taskSecret, executor: { mode: "worker-executor";
  witnessOrigin } }`. A worker without the capability, or an old worker, rejects the input or answers with a v1
  acceptance — both end in `mode_unavailable` at R (12).
- **W persists the accepted v2 body with the task** (the task store's `task` member), for the task's life and
  in the same durability as the acceptance. The model is given what it is given today — ids and descriptions
  [WW-3's model-input rule is unchanged]; the targets are used by the executor's validation only.
- **R produces it in the hire flow**, from the same `HireApi.target` values it will later plan each call with
  (`agents/requester/src/hire.ts:76-80`), so the accepted target and the target of the order R builds for that
  API id cannot differ for an honest R; R checks both digests in the acceptance before any quote.
- **What this discloses, and to whom.** The worker learns, at acceptance, the Provider host and path of every
  API the task may use — before any call and whether or not a call is made. It must: it is the party that
  connects. (In the other modes it learns none of them.) Stated in the texts (11.1 line 5, 11.3).
- Vectors (with the protocol module): the canonical JSON and both digests of a two-API body; `targets sha256`
  independent of the order of `apis`; each strict-parser refusal (extra key at each level, wrong constant,
  duplicate id, a host or path the order grammar refuses, a v1 body); the acceptance v2 text with the three
  added lines; a body differing in one target byte → another `task sha256` and another `targets sha256`.

## 4. Execution grant: R's side [WG-1, WG-6, WR-2]

- Built only from R's own records: `call.json` (payment id, order id, intent digest, final-order digest),
  `execution.json` (`idempotencyKey` → nonce), `hire.json` (the worker's pinned address) and the configured witness
  origin. Never from anything W or S sent.
- Signed by the same signer module as the session request (`signText`, key read at signing time only).
- Persisted in `calls/<n>/execution.json` as `reservation: { reservationId, expiresAtMs }` (from `reserve`,
  before the quote), then `grant: { text, signature, grantee, expiresAtMs, sha256 }` (fsync)
  **before** the registration is sent; then `grantRegistration: { sentAtMs, lastView?, lastState }`; then — after
  the "before handing over" recheck of section 2 — `handover: { sentAtMs, handoverSha256, lastState }` (fsync)
  **before** `execute_call` is sent: the R latch.
- One grant per purchase: `execution.json` holds at most one; a second build for the same call returns the
  persisted one. R's transport has no code path that attaches a session itself [WM-5].

## 5. The witness

### 5.1 Registration admission [WG-4, WG-5, WF-5, WF-7]

`WitnessGateway.registerGrant`, under the same per-`paymentId` mutex as executions and sessions:

1. Strict body; credential headers (`400` / `401`). Bounds as RE 3.5.
2. Pre-authentication bounds as RE 4.2 step 2 (rate per address and per claimed principal; pending
   authentications; the 15 s budget), counted in the same pools as session attaches (5.4).
3. Ownership: the facts read with the caller's principal, token and `ownerKey` (`404 purchase_not_found`).
4. **Existing registration** for the purchase: same `grantSha256` → retrieval (`200`, current status); another →
   `409 grant_exists` with the view. No registration but a session or execution record → `409 session_exists` /
   `execution_exists`.
4a. Per-key budgets, now that the payer is known from trusted facts and (after step 9) the grant is authentic:
   the payer's and the grantee key's registration rate and open-registration count (5.4); over → `429
   rate_limited` with `retryAfterMs`, nothing registered. Steps 5–10 run before the counters are charged; the
   charge and step 11 are one step under the mutex.
5. Grant expiry in the future and at most 120 s ahead (`400 signature_expired`).
6. Stage: worker-executor `on`, or `restricted` with the purchase's **payer** on the allow-list; not paused (5.5);
   gateway ready (`503 mode_off`).
7. Purchase `awaiting_session`, TLS mode `proxy`; `sessionBy` and `credentialExpiresAt` at least `MIN_ATTACH_MS`
   away; the grant's expiry not after either.
8. `orderId`, `intentSha256` equal the purchase's; the witness line is this origin.
9. Signer of the 7.5 text S builds = the purchase's recorded payer (`403 payer_mismatch`).
10. `finalOrderSha256` equals the digest of S's own final order (fail closed, as RE 4.2 step 10).
11. Publish the **registration record** (`<data>/grants/<sha256(paymentId)>.json`, temp + fsync + rename + fsync
    directory): the grant's bound fields, `grantSha256`, the grantee, the expiry, the payer, the validation result,
    `registeredAtMs`. **Not** the signature, not the credentials [WT-10, F-7]. Storage failures follow RE 4.3's
    table (uncertain durability is fatal; an unreadable record is never answered as `grant_not_found`).
12. Keep the caller's credentials **in memory only**, keyed by payment id and usable for that purchase's facts
    reads only, until the first of: the grant's expiry, a claim of the purchase by any path reaching its end, a
    refused grantee attach that is terminal (5.2). Answer `201` with the view.

Registration takes no session capacity, no claim and dials nothing [WG-5].

### 5.2 How the front gets purchase facts at the grantee's attach

The facts read is authorized by the purchase owner's principal, token and `ownerKey` (`witness/src/router-facts.ts`),
which W does not have and must not get [WM-2]. The gateway already holds owners' credentials in memory only for
queued executions (`witness/src/gateway.ts:155`, `:488-495`); the same is done here: the credentials R presented at
registration are kept in memory (never written) and used for the facts reads of that purchase's grantee attach
(status, deadlines, the Verifier address, the final-order digest — re-read at attach, never trusted from
registration time). They are scoped to that one purchase, never written, never logged, and dropped on every
terminal path (5.1 step 12) and at shutdown.

**A gateway restart between registration and attach is not survived in S1** (coordinator decision). The memory is
gone; the registration record survives with status `registered`; the authenticated grantee's attach is answered
`503 final_order_unavailable`; W, which makes one attach attempt (7.3), ends `failed`; the call is paid and not
verified. R does **not** re-register after that: W's execution is already irreversibly failed, so a refreshed
credential store could serve nothing. The loss is bounded by the call's price and is part of disclosure line 6
(11.1). Surviving it — R re-supplying credentials before the first hand-over, or a bounded retry by W — is a
later improvement, not built here.

### 5.3 Grantee admission [WF-1…WF-3]

`WitnessGateway.attachGrantee`. **The grantee is authenticated before anything about the purchase is read or
disclosed** (review 1, finding 1). Steps G5–G12 run under the purchase's mutex.

| Step | Check | Failure |
|---|---|---|
| G1 | Request validation: the grant path's precedence (3.4); no credential headers | the request-only answers of 3.4 |
| G2 | Pre-authentication bounds: the global and per-address rate, pending-authentication and 15 s budgets of RE 4.2 step 2 (shared pools) | `429 rate_limited` |
| G3 | The request's own expiry: in the future and at most 120 s ahead | `400 signature_expired` |
| G4 | **Authentication**, from the local registration store only (no Router read, no session or execution record): a registration exists for the path's payment id; its `grantSha256` equals the request's; the request's expiry is not after the grant's; the signer of the 7.6 text S builds is the registration's grantee. The recovery runs in every case | **`404 grant_not_registered`, the same body for every cause, also for an unknown purchase** |
| — | *From here the caller is the registered grantee of this grant. Answers are codes only (3.4).* | |
| G4a | The grantee key's attach rate (5.4), charged now that the key is authenticated | `429 rate_limited` |
| G5 | Existing claim: a session or an execution record exists | `409 session_exists` / `execution_exists`, no view |
| G6 | The grant not expired; worker-executor stage and pause (5.5); gateway ready | `409 claim_lapsed` / `503 mode_off` |
| G7 | The facts read with the in-memory owner credentials (5.2) | `503 final_order_unavailable` when they are gone or the read fails |
| G8 | Restricted membership by the facts' **payer**; purchase `awaiting_session`, TLS mode `proxy`, deadlines at least `MIN_ATTACH_MS` away (RE steps 6–8); the registration's payer, order and intent equal the facts' | `503 mode_off` / RE's codes |
| G9 | The registration's `finalOrderSha256` equals the digest S derives now (RE step 10) | `409 final_order_mismatch` |
| G10 | RE steps 11, 11a; capacity (RE 11b): one unit each of total, the attaching address, the **payer**, and the **grantee key** (5.4) | RE's codes; `429 no_capacity` |
| G11 | The claim (RE 12a): the **same session record** as a payer attach (`sessions/<sha256(paymentId)>.json`) with three more internal fields: `path: "grantee"`, `attachedBy`, `grantSha256`. The payer path's writer is not changed: a record without `path` is a payer attach | RE 4.3's storage rules |
| G12 | RE 12b, 12c exactly as B1 implements them: the re-check (the client still there, the margins on the facts already read against the current clock — no second facts read), the dial, **the durable `attached` record with `attachedAtMs`**, and only then the `101` | RE's codes |

The payer's authority at G4 is the registration itself, whose grant signature S verified at 5.1 step 9 against
the purchase's recorded payer. One record per purchase is what makes payer attach, grantee attach and execution
mutually exclusive [WF-3, WM-5]: `POST /v1/executions` step 4 and the payer's `attachSession` step 4 are
unchanged — a session record, however it was made, already answers `session_exists`. A payer who registered a
grant can still attach itself or start a witness execution; whichever publishes its record first wins, and the
grant view says which (3.3) [WT-3]. **S starts no executor and no prover on the grantee path** [WO-1].

**Built on the committed B1 code** (`28b8280`: `witness/src/gateway.ts`, `verifier-front.ts`, `session-store.ts`,
`store.ts`, read for this revision). The "Wave 2 carry-overs" of `requester-executor-tasks.md` are authoritative
here too, and the shared front tests keep asserting them on the grant path:

- **Any byte from the client between the end of the header block and the `101` cancels the attach** (answered
  `400 session_request_invalid`), and a close or FIN there cancels the admission. W sends nothing after the
  request head until it has read the `101`.
- **Stores fail closed: an error is never "absent".** The grant store follows `SessionStore.read`'s rule ("absent"
  only on `ENOENT` with the directory listable). At G4 an unreadable registration store is `503 mode_off` for
  every caller — never `grant_not_registered`; it is a fault of the store, and says nothing about whether a
  readable registration exists; after G4 store errors are as B1's.
- **Retained buffering is 256 KiB per direction** (`MAX_SESSION_RETAINED_BYTES`), not the 64 KiB of the protocol
  constant; the grant stream uses the same `relaySession`.
- The session record's strict parser (`parseSessionRecord`, `RECORD_KEYS`) is **extended** to validate and
  preserve the three grantee fields (all three or none; `path` only `"grantee"`), through recovery as well;
  `sessionViewOf` projects only the old fields, so the v1 view cannot gain a key. `SESSION_RECORD_VERSION` is
  not changed: a record without the fields is a payer record.
- The payer serializers (`sessionErrorBody`, `sessionWireAnswer`) are not used for grantee answers; the sibling
  classifier and codes-only serializer of 3.4 are.

The stream, limits, destroy-on-end, failure table and recovery are B1's, unchanged.

### 5.4 Limits: values, where each is charged, when it is released [WF-5]

| Limit | Value (S1) | Charged | Released |
|---|---|---|---|
| Rate, pending-authentication count and the 15 s budget, per address and total | RE 4.2 step 2's values, **shared** with payer attaches | before authentication, for every registration and every grantee attach (5.1 step 2, G2) | as RE |
| Registrations per minute, per claimed principal | RE's per-principal value, shared | before authentication (5.1 step 2) | window |
| Registrations per minute, **per payer** | 6 | 5.1 step 4a: after the facts read named the payer and the grant signature recovered to it | window |
| Registrations per minute, **per grantee key** | 6 | 5.1 step 4a: only for a grant whose payer signature verified — nobody but a real payer can spend a grantee's budget, and each spend costs that payer one of its own | window |
| Open registrations (`registered`, not claimed, not lapsed), per payer / per grantee key | 2 / 2 | 5.1 step 4a, with the record's publication | at the claim (any path), at the grant's expiry |
| Grantee attaches per minute, per grantee key | 6 | G4a: after the 7.6 signature verified | window |
| Concurrent sessions per grantee key | 1 | G10, with the capacity unit | as RE's `releaseCapacity` |
| Concurrent sessions per payer, per address, total | RE's values, shared with payer attaches | G10 | as RE |

A request refused before authentication is charged to its address only. `GET /v1/witness` publishes exactly
these numbers next to `verifierSessions`: `verifierGrants: { registerPath, sessionPath, upgrade, grantMaxAheadMs,
registrationsPerMinute: { perAddress, perPrincipal, perPayer, perGranteeKey }, openRegistrations: { perPayer,
perGranteeKey }, attachesPerMinute: { perAddress, perGranteeKey }, concurrent: { perGranteeKey, perPayer,
perAddress, total } }`; the enforced values are read from the same constants the description prints.

### 5.5 Stages, restricted acceptance and the pause file [WO-2, WO-4, WF-7]

- `WITNESS_WORKER_EXECUTOR=0|restricted|1` (default 0). Published as RE design 7: `"worker-executor"` in `modes`
  only at `1`; in `modesRestricted` and `restricted.modes` at `restricted`; the one allow-list
  (`restricted.payers`) is the payers' [WDD-9]. A registration or grantee attach for a purchase whose payer is not
  listed gets `503 mode_off`, after authentication, on trusted facts, for new work only (RE 4.2 step 6's rule).
- **The pause file** of the requester-executor tasks (B2: path from `WITNESS_SESSION_PAUSE_FILE`, checked at
  every admission, surviving restarts; content `withdraw` or `pause`, anything else = `pause`) governs this mode
  too, with the same two steps: `withdraw` — the description stops offering `worker-executor` (so no new hire
  buys for it), but **registrations and grantee attaches of purchases already made are still admitted**; `pause` —
  as `withdraw`, and new registrations and new grantee attaches are refused (`503 mode_off`); retrieval, state
  reads and streams already admitted, including an attach in progress, continue. The **drain-complete** condition
  on the loopback listener counts grantee admissions in progress and grantee sessions with the payer ones. An
  operator withdraws, waits out the session deadline (180 s) so that every registered grant has attached or
  lapsed, then pauses.
- The public stage additionally requires WM-7's state "demonstrated" (WX-4).

## 6. Hand-over R → W [WW-2, WW-4, WW-8]

**Transport: the existing worker-service channel.** The three new tools are served by the worker's MCP server
(`agents/worker-service/src/mcp.ts`), reached by R exactly as `accept_task` is: Streamable HTTP over TLS to the
ENS-resolved endpoint, through the pinned-address transport (`packages/identity/src/safe-fetch.ts`), R-initiated,
each call carrying the task secret (K-5). No new listener, no new channel.

- **Authentication.** The task secret authenticates R to W as today. In addition W validates what it is asked to
  execute (7.2): the grant's signature recovers to the hire's `requester` (R's payer address, part of the signed
  acceptance), so a party that only stole the task secret cannot make W run an order R did not grant.
- **Idempotency.** `handoverSha256` identifies a hand-over. The first valid one consumes the reservation and is
  admitted. **An identical replay is recognised before anything else is checked** (7.2): after bounded parsing
  and the task secret, W looks up the retained execution of (task, seq) and compares the digest; a match returns
  that execution's current state and launches nothing — whatever has happened since to the reservation, the
  grant's expiry, the brain's seq, the task (completed, ended, restarted) — until `recordRetainUntilMs`. A
  different hand-over for a seq that has one is `handover_conflict`; a malformed one `handover_invalid`.
- **No logs.** The MCP handler never logs arguments (it does not today); `finalOrderB64` and the grant's signature
  are not written to the task store or the execution record. Requests stay within `MAX_WORKER_PAYLOAD_BYTES`
  (the largest order is 40 KiB); the two answers that can carry a bundle have their own limit (3.5).
- **Where the order lives on W.** The binary needs the order as a file, so "memory only" is not possible. The
  order is decoded in memory, checked, and written **only** into the call's run directory (directory `0700`, the
  order file `0600`; on a tmpfs when `WORKER_RUN_DIR` points to one), never into the task store or a log, and
  removed with the directory at the end of the call on every path, with the removal itself recovered after a
  crash (7.4). The model never receives it: the brain's `callApi` returns only after step 12 and only the
  response text [WW-3, WS-1, WS-2].
- **Where W connects** [WW-2]. The executor makes exactly one kind of outbound connection: TLS to the witness
  origin named in the grant, which must be in `WORKER_WITNESS_ORIGINS` and equal the acceptance's, at that
  origin's host and port 443, with certificate verification and **no redirect followed** (any `3xx` is a failed
  attach). The `delivery` binary itself is given only the loopback forwarder's address. Nothing in a hand-over
  can name another host to connect to: `target` is data for the binary's request, checked against the order.
- **No funding or Router credential on W** [WW-3]. The service still refuses to start when any of the forbidden
  credential variables is present (`agents/worker-service/src/config.ts:63-67`, `:89`), in this mode as in the
  others; the executor adds none.

## 7. The worker-side executor (`agents/worker-service/src/executor.ts`, new)

### 7.1 Reservation → admitted → done [WW-8]

```
 (none) --reserve_execution--> reserved --valid execute_call--> admitted --> attached --> session_done --> proving --> bundle_ready
    ^            |                 |                               |            |              |             |
    |            +--expiry / task end: freed (unconsumed)          +------------+--------------+-------------+--> failed
    +-- no capacity: refused (no_capacity, retryAfterMs)
```

- **Capacity** is one executor slot for the whole service. A reservation holds it from `reserve_execution` until
  it expires unconsumed, is released (task end), or — once consumed — until the admitted call reaches
  `bundle_ready` or `failed`. So there is at most one reservation-or-admitted call at a time: a second hire's
  `reserve_execution` answers `no_capacity` with `retryAfterMs` until then. (One in total, fixed in S1.)
- A reservation is bound to (task, seq); it is granted only for the seq the brain currently has published and
  only once per seq.
- **Configuration** (environment of the worker service): `WORKER_EXECUTOR=0|1` (default 0: the service does not
  commit to the capability); `WORKER_EXECUTOR_PAUSE_FILE` (7.5); `WORKER_WITNESS_ORIGINS` (the allow-list);
  `SUBETHA_ZKTLS_DELIVERY_BIN`, `SUBETHA_ZKTLS_SRS_DAT`, `WORKER_DELIVERY_SHA256` (the pin it commits to in the
  acceptance); `WORKER_RUN_DIR`; `WORKER_EXECUTION_DIR` (records and retained bundles).

**Bounds** (`WORKER_EXECUTOR_BOUNDS_V1`, fixed in S1, published in the worker's description) [WW-10, WD-4]:

| Bound | Value | Enforced by |
|---|---|---|
| Calls at once | 1 reservation-or-admitted call | the slot |
| Reservation lifetime | 120,000 ms | expiry timer and check at hand-over |
| Execution time | 240,000 ms from admission, cumulative, never reset (also across a restart: a restart ends the call) | timer; the groups are stopped |
| **Files the executor's processes write** (run root: the run directory, the session output, the proof's output) | `RUN_FS_BYTES_MAX` = 32 MiB | **the filesystem**: the run root is a size-capped filesystem of its own (required, below) |
| Any single file written by those processes | 32 MiB | per-file limit set by the supervisor wrapper (defence in depth) |
| Bundle | 256 KiB | size check by the service before it copies the bundle out of the run root |
| Execution record | 8 KiB | size check before every publication |
| **Files the service itself writes** (`WORKER_EXECUTION_DIR`: records, retained bundles, their temporary files, quarantine records) | `EXEC_DIR_BYTES_MAX` = 16 MiB | admission accounting with headroom (below); every write is size-checked first |
| **Published storage maximum** | 48 MiB = the two rows above | — |
| Access to a bundle | ends at `bundleRetainUntilMs` = the task's `deadlineAtMs` + 600,000 | clock comparison at each request |
| Access to a record | ends at `recordRetainUntilMs` = the task's `deadlineAtMs` + 86,400,000 (24 h); written into the record at admission, returned in every state answer | clock comparison at each request |
| Physical deletion after access ended | within `DELETION_GRACE_MS` = 120,000 while the service runs; otherwise at its next start | collector (60 s period); never for unresolved cleanup (below) |

*Observed (WX-1, WX-2a; revision 6):* one call's run directory was about **90 KB** — 4.1 KB after the session,
88 KB after the proof (the bundle was 83.9 KB), 89.9 KB with the order, supervisor and state files — for a small
GET response. `RUN_FS_BYTES_MAX` stays 32 MiB: the observation shows real calls fit with a wide margin; it is
not what bounds storage.

**The storage maximum is enforced, not estimated** (coordinator decision after review 2). It rests on two
separate mechanisms, one for each kind of writer, and on nothing else — not on the front's network byte limits
(they do not bound what a process writes locally) and not on sizes observed in WX-3:

1. *What the executor's processes write: a capped filesystem, required.* `WORKER_RUN_DIR` must be the root of a
   filesystem of its own whose **total size is at most `RUN_FS_BYTES_MAX`** (Linux: a tmpfs or a dedicated mount
   with a size limit; macOS development: a size-limited disk image). The binary is given only paths inside it
   (`--executor-dir`, `--order`), and the service copies the finished bundle out itself. **At start, and again
   before each reservation, the service checks** (`statfs` / `stat`): the run root exists and is a mount point of
   its own — its device differs from that of `WORKER_EXECUTION_DIR` and from that of its own parent directory;
   its total size (blocks × block size) is at most `RUN_FS_BYTES_MAX`; it can be listed and written. **These
   are checks of the filesystem's identity, cap and accessibility only. They say nothing about its contents**:
   what a previous instance left in the run root is not a reason to fail them — it is inspected and dealt with by
   the reconciliation of 7.4, which runs afterwards whatever these checks answered. If a check fails **the
   executor is not enabled**: no v2 acceptance (the mode is not offered), `executor_off` for reservations, and
   the startup report names the reason (`run_root_missing`, `run_root_inaccessible`,
   `run_root_same_filesystem`, `run_root_not_capped`). Contents enter readiness only **after** reconciliation,
   and only as its result: a directory that could not be cleaned or attributed leaves an `"unconfirmed"`
   quarantine, which keeps the executor off (7.4) — *amended 2026-12-06:* except an entry whose name the store
   cannot record, which is handled by 7.4's fail-closed exception (no quarantine, no key; the executor stays off). In normal operation the run root holds at most the one
   running call's directory; before each reservation the service requires that no other directory is there. A
   full filesystem makes the binary's write fail; the call ends `failed{storage: run_fs_full}`.
   **Amended 2026-12-06 (coordinator decision, accepted in review; WK3):** `run_fs_full` is reported **only when
   the runner itself observes ENOSPC or EDQUOT** on a write of its own in the call's run directory, which it owns —
   when it creates that directory and the order file, or in the one probe block it writes there right after the
   binary failed. Low free space alone is not that observation, and neither is a binary failure without it: then
   the call keeps the session's or the proof's own failure (`session_failed`, `prove_failed`). `run_fs_full`
   records an observed storage refusal; it is not proof that storage caused the binary's failure.
2. *Defence in depth: a per-file limit.* The supervisor wrapper sets the file-size resource limit of the group
   (`ulimit -f`) to `RUN_FS_BYTES_MAX`, so that a process writing outside the run root is also stopped at that
   size per file. This is an **additive option** of the requester-executor increment's
   `packages/runtime/src/gated-supervise.mjs`: a new optional argument `--fsize-kib <n>` (and the matching
   optional field `fileSizeLimitKiB` in `startGated`'s options); when it is absent the wrapper's command line and
   behaviour are byte for byte what C1 specified, so the payer path does not change. The edit is made by C1's
   owner or after C1's merge (section 16).
3. *Early termination only: polling.* The service measures the run directory every 250 ms and stops the group at
   90% of `RUN_FS_BYTES_MAX` (`failed{storage: run_bytes}`), so that a runaway call ends with a clear reason
   before the filesystem fills. It is not what guarantees the bound.
4. *What the service writes: accounting with headroom.* Only the service writes into `WORKER_EXECUTION_DIR`, and
   every write there has a size known and checked beforehand. A reservation is granted only if
   `used + CALL_DATA_RESERVE ≤ EXEC_DIR_BYTES_MAX`, where `used` is the sum of the block-rounded sizes of every
   file in the directory (temporary files and quarantine records included) and `CALL_DATA_RESERVE` = 640 KiB =
   bundle 256 KiB + its temporary copy 256 KiB + record 8 KiB + its temporary copy during each update 8 KiB +
   quarantine record 4 KiB + **108 KiB headroom** for block rounding and directory entries. The reserve is held
   until the call's cleanup is `done` (or for as long as it is quarantined). At most
   `MAX_EXECUTION_RECORDS` = 256 records are kept; reservations are refused at the limit.

*Local-development override.* `WORKER_EXECUTOR_STORAGE=unbounded-local` skips check 1. With it the service
**publishes no storage maximum** (its description says "storage: no maximum (local development)"), and it
refuses to start unless its listener is bound to a loopback address and every origin in
`WORKER_WITNESS_ORIGINS` is a loopback origin — so it cannot serve any stage beyond local testing. The rollout
checklist and WX-3 require the override to be absent.

**Containment and cleanup come before collection** (coordinator decision after review 2).

- *Logical expiry is separate from physical deletion.* Whether a bundle or a record may be returned is decided
  by comparing the clock with `bundleRetainUntilMs` / `recordRetainUntilMs` **at the request** — never by whether
  the collector has run. After `bundleRetainUntilMs` the state is answered without `bundle`; after
  `recordRetainUntilMs` the execution does not exist for any requester (3.5).
- *The collector* (after startup reconciliation, 7.4; then every 60 s) deletes physically, within
  `DELETION_GRACE_MS` of the expiry: an expired bundle; an expired record. **It acts only on executions whose
  `cleanup` is `"done"`.** For an execution with `cleanup: "pending"` or `"unconfirmed"`, expiry ends requester
  access and nothing else: the record is not deleted, its run directory and files are not touched, and its
  supervisor identities stay on disk. At `recordRetainUntilMs` such a record is rewritten as a **quarantine
  record** (task, seq, the run directory's token, every supervisor identity, the cleanup status, the times; no
  secret digest, no statement) and its expired bundle is removed only if the bundle file is outside the run root
  and complete (it was written by the service, not by the group). A quarantine record is kept, and counted in
  `used`, until an operator resolves it (`worker-service executor-resolve <key>`: the containment check
  again; on confirmation the cleanup of 7.3 step 8, then deletion). While any execution is `"unconfirmed"` the
  executor stays off (7.4).
- *Temporary files.* Only the service creates temporary files in `WORKER_EXECUTION_DIR`; they are removed at
  start, after the single-instance lock is held and after reconciliation. Nothing under the run root is removed
  by the collector — only by the cleanup routine, after containment is confirmed.
- *The slot.* The executor slot is released when the call's cleanup is `"done"` — its groups confirmed gone and
  its run directory removed — **never by the publication of `bundle_ready` or `failed` alone**. Until then a
  reservation for another call is refused `no_capacity`; with `"unconfirmed"` it is `executor_off`.
- *One reservation per seq, also after collection.* A reservation is granted only while the task is live, which
  ends at its deadline at the latest; a record lives at least 24 h beyond that deadline. So for as long as a
  seq could be reserved, the record of its earlier reservation or execution still exists, and the rule cannot be
  reopened by collection.

Retention does not depend on the task store, which has no expiry of its own
(`agents/worker-service/src/store.ts`): the execution record carries the task's deadline and the secret's digest
it needs to authenticate a replay after the task is gone.

**As built (WK1, 2026-12-05):** the store grants a reservation only if `used + CALL_DATA_RESERVE +
LOCK_MAINTENANCE ≤ EXEC_DIR_BYTES_MAX`, where `used` includes the single-instance lock and its two permanent
acquisition entries (three 4 KiB blocks) and `LOCK_MAINTENANCE` = 4 KiB is the block a restart's lock acquisition
writes; it is never given to ordinary data, so taking the lock after a crash cannot exceed the maximum.

### 7.2 Validation before launch [WW-4]

In this order; each failure is its fixed refusal of 3.5; nothing is launched or connected before all pass.

1. Bounded parsing (size, depth, strict keys) → `handover_invalid`.
2. Authentication: the task secret, against the task store or — when the task is gone — against the secret's
   digest kept in the execution record.
3. **Replay lookup**: an execution for (task, seq)? Past its `recordRetainUntilMs` → `execution_not_found`.
   Otherwise: same `handoverSha256` → answer its current state and stop; another digest → `handover_conflict`.
   No execution and the task not live → `execution_not_found`. *Steps 4–10 apply to a first admission only.*
4. The executor is on and not in `cleanup_unconfirmed`; the task is live and in this mode; `seq` is the brain's
   currently published request for an API of the task.
5. The reservation is this (task, seq)'s, live and unconsumed.
6. The grant parses; its 7.5 text, rebuilt by W with a witness origin that is in `WORKER_WITNESS_ORIGINS` and
   equals the acceptance's, is signed by the hire's `requester`; `grant.grantee` is W's own address.
7. The grant's expiry and `deadlines.credentialExpiresAt` are at least `T_admit` away (section 2).
8. `finalOrderB64` is canonical (`canonicalFinalOrder(…, "exact")`, `packages/protocol/src/witness.ts:1242`); its
   sha256 equals `grant.finalOrderSha256`; the order's `order_id` equals `grant.orderId`.
9. **Target** [WT-4] (corrected in revision 5): W looks up, in **the task body it accepted and persisted**
   (3.6), the target of the API id the brain asked for at this seq. The order's host and path must be byte-equal
   to that accepted target's, and its scheme, port and method the constants (https, 443, GET). The hand-over's
   `target` must equal the same accepted target as well, but it is **never the basis of the check**: an order
   and a `target` that agree with each other and not with the accepted target are `target_mismatch`. A requester
   cannot use a hire to make W call something W did not accept for that API id.
10. The binary's sha256 equals the committed pin (hashed now, not at start) → `binary_pin`.

Then the reservation is consumed and the execution record published (7.3 step 1), as one step. W cannot check the
target against the mandate (it never sees one). **What protects against a substituted target is not the
Verifier** (corrected in revision 6: WX-1's negative control did not show the Verifier refusing an order for
another path — the visible failure was the provider's own non-200 answer, relayed). It is two checks that do not
depend on it: **W's comparison of the order with the target it accepted** (step 9, design 3.6), before anything
is launched; and **R's verification of the bundle against the purchase** — the Router's attestation of the
bundle's digest for that payment id and R's own `payer-decrypt` with its intent and release (8.2) — after
[WM-3]. A session for an order that is not the purchase's can at most produce a bundle R does not accept.

### 7.3 Running the call [WW-5, WW-9]

Reused **unchanged** from the requester-executor increment (task C1's files): `packages/runtime/src/gated-supervise.mjs`
and `gated-exec.ts` (`startGated`, `confirmGroupGone`, the environment allow-list, discarded output, the core-dump
wrapper) and `agents/requester/src/forwarder.ts` (`startForwarder`). Only the upstream connection differs: the
grantee attach of 3.4 instead of the payer's.

The execution record (`<WORKER_EXECUTION_DIR>/<taskId>-<seq>.json`, `0600`; temp + fsync + rename + fsync
directory for every change) holds: task, seq, the task secret's digest, the task's deadline, `handoverSha256`,
payment id, grant digest, the state, the run directory's token, every supervisor identity, the failure, the
bundle's digest and size, the statement, the two retention times, and **`cleanup: "pending" | "done" |
"unconfirmed"`**. It never holds the order, the grant's signature or the response.

1. Publish the record: `admitted`, `cleanup: "pending"` (the cleanup obligation exists from the first moment a
   run directory can); then create the run directory `<WORKER_RUN_DIR>/<token>/` (`0700`) with the order (`0600`).
2. Start the forwarder, **then** a gated supervisor (the binary's arguments contain the forwarder's port; WX-2a
   ran them in this order); persist the supervisor's identity.
3. Sign the 7.6 text; persist `attach_sent` — W's latch: from here the session is never started again.
4. **One attach attempt** (S1 policy, below). `101` → `attached`; anything else → `failed{attach: <code>}`; no
   answer or a broken connection → `failed{attach: outcome_unknown}`.
5. Persist `attached` (step 4's state, durably); check `T_gate` (`K_gate`); persist the gate state
   (`gateOpenedAtMs`); open the gate: `executor-session … --verifier-addr 127.0.0.1:<port> --trust mozilla
   --tls-mode proxy` (the arguments of `witness/src/executor.ts:127`). Success = exit 0, complete output, group
   empty (RE 5.2 step 9) → `session_done`.
6. **One proof attempt**: a fresh gated supervisor for `executor-prove` (identity persisted before its gate) →
   state `proving`. Success → the service reads the bundle from the run root, checks it (≤ 256 KiB, parses) and
   publishes its own copy to `<WORKER_EXECUTION_DIR>/<taskId>-<seq>.bundle` (temp, fsync, rename, fsync
   directory) — the executor's processes never write outside the run root. A failed proof → `failed{prove: <code>}`; it is not repeated.
7. Sign the 7.7 statement → publish the record `bundle_ready` (still `cleanup: "pending"`).
8. **Cleanup** (the same routine for `bundle_ready` and for every `failed`): confirm each recorded group is gone
   (`confirmGroupGone`); only then remove the run directory — **which removes the response plaintext: the
   binary keeps it in `executor/private/secret.json` (field `payload_hex`), with `executor/private/oracle.json`,
   `executor/session.json` and the order file (the payment header) beside it** (WX-1); publish `cleanup: "done"`; **only then release the
   executor slot**. Only the bundle, the statement and the record remain. If a group cannot be confirmed gone,
   nothing is removed, the record becomes `cleanup: "unconfirmed"`, the slot is not released and the executor is
   off (7.4, last row) — the terminal result is still returned to R.
9. Keep the response text (`suppliedTextOf` of the session's payload — the bytes decoded from `payload_hex` of
   `executor/private/secret.json`, read by the runner before cleanup; WX-1 showed their sha256 equals that of
   R's decrypted body, and that no other file under `executor/` holds the body — ≤ 2,000 characters) and the raw
   body's sha256 **in memory** for the brain until `supply_result` arrives or the supply timeout passes.

`WORKER_EXECUTION_MAX_MS` bounds steps 1–7 together, once; on expiry the groups are stopped and the call is
`failed{timeout}`. Every `failed` signs a 7.7 statement with `outcome: failed`.

*One attach attempt is a conservative S1 policy, not a necessity.* After a definite attempt-neutral refusal with
no earlier uncertain attempt, a bounded second attempt could be made safe; it is not built in S1 because it
lengthens the path that has to fit in the credential's lifetime and adds states to recover. A lost `101` or a
restart after `attach_sent` could not be retried in any design: W cannot learn whether the claim was consumed.

### 7.4 Crash and restart [WW-9, WS-3]

**S1 has no proof restart and no resumption of any step** (coordinator decision; WU-2: R's retry rules do not
carry over). **Startup order, fixed**: (i) take the single-instance lock on `WORKER_EXECUTION_DIR` (a second
instance does not start); (ii) the **filesystem checks** of 7.1 — identity, cap and accessibility of the run
root, never its contents; their result is only noted here; (iii) load every record, quarantine records included;
(iv) reconciliation and containment, steps 1–3 below — **run whatever (ii) answered and whatever
`WORKER_EXECUTOR` is set to**, as long as the run root can be listed; (v) cleanup of what was confirmed: an
owned directory whose groups are confirmed gone is removed, on a capped filesystem and on one that failed its
cap or identity check alike (leaving the order and the session plaintext in place is never the safe choice);
(vi) removal of the service's own temporary files; (vii) the collector's first pass, which by 7.1 touches only
executions with `cleanup: "done"`; (viii) **readiness is evaluated now, after reconciliation**: the executor is
enabled only if the filesystem checks of (ii) passed, no execution is `"unconfirmed"`, and the run root is
empty — which it is exactly when every directory found was owned and cleaned; then the tools are served. If the
run root is missing or cannot be listed, steps (iv)–(v) cannot inspect it: records with cleanup outstanding keep
it outstanding, nothing is marked done, the executor stays off (`run_root_inaccessible`), and the next start
tries again. Steps (iv)–(v), for **every** execution record — terminal and expired ones included — and for
every entry under `WORKER_RUN_DIR`:

1. *Reconciliation.* Each entry in the run root is compared with the records: a directory named by exactly one
   record's token is **owned** — this is the ordinary residue of an interrupted or just-finished call (a record
   with `cleanup: "pending"`), and it is recoverable; an entry no record names, or named by more than one, or
   not a directory, is **unexpected** and is treated as ambiguous (step 3, last row). Each record with `cleanup`
   other than `"done"` has cleanup outstanding, whatever its state, whether or not its directory still exists.
2. *Containment.* The recovery check of each recorded supervisor identity (RE 5.3) before anything is deleted.
3. *By what is found:*

| Found | Result |
|---|---|
| State `bundle_ready` (the crash was between publication and cleanup, or later) | Stays `bundle_ready`; cleanup is completed; the bundle is returned until its retention bound |
| State `session_done` or `proving`, and the bundle file **is durably complete** (the renamed file exists, parses, is ≤ 256 KiB) | The statement is signed for that file's digest → `bundle_ready`; cleanup completed |
| State `session_done` or `proving`, no complete bundle file | `failed{restart: prove_interrupted}`; **no proof is started**; cleanup completed; temporary bundle file removed |
| State `admitted`, no `attach_sent` | `failed{restart: not_started}`; cleanup completed |
| State `attach_sent` or `attached` | `failed{restart: session_interrupted}`; never run again; cleanup completed |
| State `failed`, `cleanup: "pending"` | Stays `failed`; cleanup completed |
| A supervisor identity that cannot be confirmed gone, or a run directory no record names | `cleanup: "unconfirmed"`: **nothing is deleted**, the directory is left in place with mode `0700` and listed in the service's startup report; the executor is unavailable (`executor_off` for reservations and first admissions; no v2 acceptance) until an operator resolves it; retained results are still returned while their access has not expired; **expiry never deletes this record, its identities or its files** — it becomes a quarantine record (7.1) and stays accounted |

**Amended 2026-12-06 (coordinator decision, accepted in review; WK3) — a fail-closed exception to the last row:**
a run-root entry whose name the execution store cannot record (`validEntryName()` false) is not quarantined. It
gets the reason `run_root_unexpected_entry`, **no quarantine record and no resolution key**; the entry is left in
place and nothing deletes it automatically; readiness fails, so the executor stays off; `executor-resolve` cannot
resolve it (it has no key), and it is escalated to the owner. Every other unexpected entry is quarantined as the
last row says.

"Cleanup completed" = step 8 of 7.3, ending with `cleanup: "done"`. After a restart the record's
`WORKER_EXECUTION_MAX_MS` is not extended: every non-terminal call ends in this pass. The response text of step 9
is lost with the process; the task then follows the existing restart rule (a signed restart answer), and R's
records still hold the verified call.

### 7.5 Switching the worker's executor off, and draining it [WO-4]

- **Pause file** (`WORKER_EXECUTOR_PAUSE_FILE`, checked at every acceptance, reservation and first admission;
  survives restarts): while it exists the service gives no v2 acceptance (a hire in this mode is refused as from
  a worker without the capability) and no new reservation (`executor_off`). **A reservation already granted is
  still honoured**: its hand-over is admitted and runs to its end; retained results are returned. Drain is
  complete when no reservation is live and no call is before `cleanup: "done"`; the service logs that line once
  and reports it in its health answer (`executor: "drained"`).
- **Hard switch**: `WORKER_EXECUTOR=0` and a restart. The startup of 7.4 runs in full with the switch off —
  records loaded, the run root reconciled, the interrupted call's directory removed once its groups are
  confirmed gone — so a restart during an execution leaves no order and no session plaintext behind. In-flight
  calls end by the table of 7.4 (failed, cleaned up); live reservations are dropped; `reserve_execution` and first admissions answer `executor_off`; identical
  replays and `execution_state` keep answering from retained records until their retention ends. The collector
  keeps running. The intended order is: pause, wait for the drain line, then switch.

## 8. Bundle return, verification, the two predicates

### 8.1 Collection [WR-2, WR-6]

R polls `execution_state` (backoff 1 s → 5 s) until `bundle_ready`, `failed`, or `returnBundleBy`. A kept bundle
must decode canonically, be ≤ 256 KiB and hash to `bundle.sha256`. R stores it as `calls/<n>/bundle.json` and the
statement in `execution.json`. A lost answer is only ever followed by another `execution_state` or the identical
`execute_call` — never a new grant, a new purchase or an attach by R.

**Amended 2026-12-06 (coordinator decision, accepted in review): the bundle does not wait for the statement.**
R reads each answer with `parseExecutionStateAnswer` (3.5). A bundle that passes the checks above is collected
when its statement is missing, is not a statement, or fails R's checks. `execution.json` then holds **either**
`statement` (the statement verified against R's own values and the pinned key) **or** `statementRejected` (the
fixed code of why none is kept: `statement_missing`, `statement_malformed`, `statement_other_call`,
`statement_acceptance`, `statement_digest`, `statement_signer`, `statement_signature`, `statement_unchecked`).
The two are alternatives, settled together by the answer whose bundle R stores: until a bundle is stored, every
`bundle_ready` answer carrying a bundle replaces both with what that answer itself gives (an earlier valid
statement does not survive a later answer without one); once the bundle is on disk, no answer adds, replaces or
removes either. An answer refused as a whole (3.5) yields no bundle: R keeps polling, and if no accepted bundle
arrives by `returnBundleBy` the call ends without a bundle as below (`no_bundle`).

**What R concludes about the claim comes from the witness, not from W.** Whenever the call ends without a
bundle, R reads the grant view (authenticated) before it records the reason: `claimed` by the grantee path →
`session_interrupted` or `no_bundle` (a claim was consumed); `registered` or `lapsed` → `no_session` (none was);
`claimed` by another path → `claimed_by_other_path` (an anomaly for an honest R, reported). If the view cannot be
read, the reason is `attach_outcome_unknown` — W's `failed{attach: …}` alone never establishes that no claim was
consumed. In every one of these the call is paid, not verified, and never repeated.

### 8.2 Call verified [WR-3, WR-4] — the existing path, unchanged in substance

`verify.ts` with this transport: the bundle from `collect`; attest with R's `ownerKey`
(`privateAttest`); the authenticated status must be `delivered_private` with `private.attest.bundleSha256` = the
sha256 of the bytes R holds (the binding rule of RE 5.6, with W's bytes in place of R's own); `privateRecord`;
`payer-decrypt --intent --release` with R's keys and R's own `order_final.json` → `response.bin`;
`proofCheck: { by: "requester", verifiedBundleBeforeDecrypt: true }`. Nothing W said is an input. **Whether the
Router accepts this attestation when another party ran the session is experiment WX-1.**

### 8.3 Worker attributed [WM-6]

Computed by R after the call is verified, from three pieces of evidence, each recorded with its result:

| Evidence | Check | Source |
|---|---|---|
| (a) grant | The persisted grant's `grantee` equals the address pinned in `hire.json`, and its payment id, order id and digests equal `call.json`'s | R's own records |
| (b) session record | `GET /v1/verifier-grants/{paymentId}` with R's credentials returns a view that parses strictly, comes from the configured witness origin, names this payment id, and has **all of**: `status: "claimed"`; `claim.path = "grantee"`; `claim.grantSha256` = the digest of R's persisted grant (the session's own binding, not the registration's); `claim.attachedBy` = that address; **`claim.attachedAtMs` present**. Together these are the **grantee attachment predicate**: *the witness authenticated the grantee's request under this grant and connected it to the purchase's Verifier — the single accept was consumed on the grantee path.* It is satisfied by B1's `attachedAtMs` as it is (3.3); it does not say that a `101` reached W or that W's client then spoke (that the session produced the proof is shown by the verified bundle and W's statement, not by this record). A claim that failed before the dial does not satisfy it | The witness, authenticated read; the view is saved in `calls/<n>/grant-view.json` |
| (c) statement | W's 7.7 text, rebuilt by R from its own values (acceptance digest, task, seq, payment id, grant digest) and the sha256 of **the bundle bytes R verified**, with `outcome: bundle`, is signed by that address | W's answer |

`attribution: { attributed: boolean; grant: boolean; sessionRecord: boolean; statement: boolean; reason?: string }`
— `attributed` only when the call is verified and all three are true. Unreadable, missing or mismatching evidence
is `false` with the reason (`grant_view_unavailable`, `claim_path_payer`, `claim_path_witness_executor`,
`claim_grant_digest`, `attached_by_other`, `not_attached`, `statement_missing`, `statement_signer`,
`statement_digest`, …); it never changes `verified`. A call that is not verified is never attributed.

**Amended 2026-12-06 (coordinator decision, accepted in review): stricter than the table above, and recomputed.**
Every verdict of this mode carries `attribution` (not verified: all false, reason `not_verified`). For a
verified call, two more conditions are required: **the payer's signature on the grant** — it must recover, over
the saved 7.5 text, the address the hire's acceptance names as requester (else (a) fails, `grant_signature`);
and **a v2 acceptance for this call's witness origin, signed by the pinned address** — the hire record's
acceptance judged valid, a canonical v2 text naming this origin, its signature recovering the pinned address
(else (c) fails with `acceptance_missing`, `acceptance_not_valid`, `acceptance_not_v2`,
`acceptance_witness_origin`, `acceptance_signer`, or in the audit `acceptance_text_differs`). The reasons for
(c) include the codes of R's record (8.1): `statement_missing`, `statement_malformed`, `statement_other_call`,
`statement_acceptance`, `statement_digest`, `statement_signer`, `statement_signature`, `statement_unchecked`.
The attribution is computed from the saved files (`workerAttributionOf`, `agents/requester/src/verify.ts`), and
**recomputed from them** whenever a saved verdict is read (a saved member the files do not bear out makes the
saved verdict invalid) and in the audit (a difference is reported).

### 8.4 Where the two results appear [WR-7, WD-3]

| Place | Content |
|---|---|
| `verdict.json` | `verified` as today; a new optional member `attribution` (absent in the other modes); `nonClaims` = this mode's list (11.2) |
| Ledger `call_verdict` | `verified`, and `attributed` |
| `execution.json` | reservation, grant, registration, hand-over, W's states, the statement — or, *amended 2026-12-06 (coordinator decision, accepted in review)*, `statementRejected` in its place (8.1) — the grant view's summary |
| Task verdict and report (placement amended 2026-12-06, below) | Per call: "verified; worker attributed" or "verified; **worker not attributed** (missing: …)" or "not verified (…)"; the report prints no sentence about who ran a call that is not attributed |
| Audit | Recomputes both predicates from the saved files, without the network, and **revalidates rather than trusts** them: rebuilds the 7.5 text from `call.json` and checks its digest and the payer's signature; rebuilds the acceptance digest and the 7.7 text and checks W's signature against the pinned address; checks the saved grant view's origin, payment id, path and session grant binding as in (b); hashes the exact saved bundle bytes against the Router status and the statement. A missing or inconsistent file fails the predicate it belongs to; a disagreement with the saved verdict is reported |

**Amended 2026-12-06 (coordinator decision, accepted in review).**

- **The mode of a call is recorded before anything else.** `call.json` gains `planned: { transport:
  "worker-executor", witnessOrigin }` and the ledger's reservation line `planned: "worker-executor"` — for this
  mode only; records and lines of the three other kinds are unchanged. The mode of a call is read with
  `callKindOf(call)` and its witness origin with `callWitnessOriginOf(call)`, never from `call.execution?.transport`
  (absent until the execution is requested). A reservation line that disagrees with the record, or a record that
  disagrees with its own execution request, gives `call_record_inconsistent` in verification and a finding in the
  audit.
- **When an ending may be recorded (every kind).** A not-verified ending is recorded only for a call with its
  reservation line **and** a purchase-outcome line (`call_purchase`); otherwise `call_not_reserved` or
  `call_still_being_planned`, and nothing is written. Every planner path after the reservation ends with a
  purchase-outcome line, and a resume adds it for an interrupted call; so no new inbound signature or purchase
  request follows a recorded ending (a request already sent may still settle remotely after an unknown outcome).
  The planner takes no decision lock; recorders take the call's decision lock (`tryDecisionLock`).
- **Verification reads the call under the decision lock** (every kind): whatever another process recorded meanwhile
  is what it judges. A worker-executor call whose execution has not been requested yet answers
  `execution_not_requested`: **not an ending** — nothing is recorded, and it may be asked again.
- **Task verdict and report (replaces the row above for the placement):** the attribution sits on the **call
  rows** of the task verdict. A row, or a report line, says "worker attributed" only when the saved verdict's
  member says so, its three flags are exactly `true`, and a ledger verdict line of the call says `attributed:
  true`. Otherwise the two say what is missing differently. **The task-verdict row**
  (`agents/requester/src/task-verdict.ts`, `callAttributionOf`) names each flag the saved member does not state as
  `true`; only when all three are stated `true` and attribution still cannot be established (the member's own
  `attributed` is not `true`, or the ledger line does not say `attributed: true`) does it name all three. **The
  report** (`agents/requester/src/report.ts`) first reconciles the saved verdict with the ledger: a verdict whose
  `verified` the ledger does not bear out is shown as not verified (`verdict_not_in_ledger`); an `attributed` that
  differs from the ledger's discards the whole member (every flag false, `attribution_not_in_ledger`), so the line
  names all three; otherwise the line names the flags not stated `true`. A row not verified is never attributed.

## 9. Requester transport and hire changes

**The transport boundary: an additive extension, frozen here.** The approved interfaces of the requester-executor
increment (section 4A of `requester-executor-tasks.md`; `ExecutionTransport` at `packages/protocol/src/witness.ts:1423`)
are not changed: two **optional** members are added by this increment's protocol task, after A1 is merged. A
transport that ignores the first and never returns the second behaves exactly as today.

```ts
// packages/protocol/src/witness.ts
export type ExecutionTransportKind = "local" | "witness" | "requester-executor" | "worker-executor";
export type TransportReserveResult =
  | { readonly ok: true; readonly slotId?: string; readonly expiresAtMs?: number }      // + expiresAtMs (optional)
  | { readonly ok: false; readonly reason: string; readonly retryAfterMs?: number };    // unchanged
export interface ExecutionTransport<C extends ExecutionCallRef = ExecutionCallRef> {
  reserve(input: { readonly profileId: string; readonly requestId: string;
                   readonly worker?: { readonly seq: number } }): Promise<TransportReserveResult>;   // + worker (optional)
  /* start, collect: unchanged; ctx.slotId carries the reservation id, as it carries the witness slot today */
}
// agents/requester/src/plan-call.ts
export interface PlanCallOptions { /* unchanged members */ readonly workerSeq?: number }
```

- `plan-call.ts` (`:185`) passes `worker: { seq: options.workerSeq }` when `workerSeq` is set; persists
  `slotId` as today (`slot.json`, `:216`) and, when present, `expiresAtMs` beside it; and **before signing**
  refuses the call when `expiresAtMs` is present and less than `MIN_RESERVATION_REMAINING_MS` away
  (`execution_capacity:reservation_expiring`, nothing signed). With `expiresAtMs` absent the check does not exist.
  The `slotId` reaches `start` through `ctx.slotId` as today (`:423`).
- `agents/requester/src/transport-worker-executor.ts` (new): `class WorkerExecutorTransport implements
  RequesterTransport` (`kind = "worker-executor"`), constructed per hire with a `WorkerExecutionPort`
  (`reserve`, `execute`, `state`: the three tools over the hire's existing MCP connection), the worker's pinned
  address and the witness access.
  - `reserve` (before the quote [WR-8]): requires `input.worker` (absent → `{ ok: false, reason:
    "worker_seq_missing" }`); **reads the witness's description** (`GET /v1/witness`, fresh for this call) and
    requires its origin to be the configured one, `worker-executor` in `modes` — or in `modesRestricted` with
    this home's payer in `restricted.payers` — and `verifierGrants` present, else `{ ok: false, reason:
    "mode_unavailable" }` with nothing asked of W; then `reserve_execution` → `{ ok: true, slotId: reservationId,
    expiresAtMs }` or W's refusal. **Network pre-check (revision 6):** it times these two exchanges (each on a
    new connection) and answers `{ ok: false, reason: "network_out_of_scope" }` when either took longer than
    `maxPrecheckRoundTripMs` — before any quote; a reservation W already granted is left to expire.
  - **Credential floor (revision 6), in `plan-call.ts`, for this kind only, after the quote check and before
    signing:** the quote's `private.policy.minCredentialLifetimeMs` must be a number `≥
    minIssuedCredentialLifetimeMs`; otherwise the call is refused `credential_floor_too_low` with nothing signed
    (the same exit as a policy refusal of the quote). The other kinds are not given this check.
  - **Timeouts and the early lifetime check (after the review of revision 6), in `plan-call.ts` and
    `router.ts`, for this kind only** — section 2, "This kind's purchase and finalize timeouts": the optional
    `executeTimeoutMs` of `RouterPort.privatePurchase`; the optional `timeoutMs` of `finalizeOrder`; the check of
    the remaining lifetime between the purchase answer and finalize.
  - `start`: the "before registering" check; the grant (section 4); registration; the "before handing over"
    recheck, which also requires the reservation unexpired; the latch; `execute_call`. A refusal at any of these
    is `{ outcome: "refused", reason }`; a lost answer `"unknown"`, followed only by the identical replays of 8.1.
  - `collect` → 8.1.
- `hire.ts`: the v2 acceptance (required, verified before any quote); the port handed to the transport;
  `workerSeq: entry.seq` in the `planCall` options (`:662`); the seq loop otherwise unchanged; `supply_result` v2
  (outcome and `responseSha256`); the v2 answer check; the per-call attribution on the call rows of the task verdict
  (*amended 2026-12-06 (coordinator decision, accepted in review)*: formerly "the worker section of the task
  verdict"; 8.4). **Mandate, policy, quote check, ledger reservation, per-call and task budgets, the charged-calls
  rule and the non-refund rule are the existing code paths, untouched** [WR-1, WT-7]: the transport is entered
  only after them and cannot change an amount, a recipient or a target.
  **Amended 2026-12-06 (coordinator decision, accepted in review): the hire flow as built.**
  - *The mode of a hire* is fixed at creation: a hire is in this mode exactly when `HireDeps.workerExecutor` is
    given (`hire-input.json` then has `executor`, and `task` is the v2 body as sent). Its transport is built once
    per run, after the hire record is written or loaded, by `HireDeps.transportForHire`, and is the transport of
    every `planCall`, `resumeCall` and `verifyCall` of the hire.
  - *A mode mismatch is refused with `mode_unavailable`, never run another way*, with nothing marked ended: a home
    recorded in this mode run without the mode's dependencies; a home of another mode, or whose mode record is
    unreadable, run with them; a missing factory, a missing 512 KiB client (`HireDeps.workerLarge`) or a client
    without raw tool text (`WorkerClient.callRaw`); no witness origin or no well-formed pin; a transport of the
    wrong kind or origin. Where a per-home selector exists (`EnsSeamDeps.workerExecutorFor(home)`), the mode
    members given globally are removed before its answer applies.
  - *Acceptance before any spending:* R rebuilds the v2 acceptance text for each published pin and requires the
    signature to recover the pinned address before any quote, signature, purchase, reservation or registration.
    An `accept_task` that throws (an old worker's schema error, an unreachable worker) leaves no valid acceptance:
    the hire ends `mode_unavailable` (a new member of `HireEnd`), final. On every later run the saved acceptance
    is rechecked — its text against R's own inputs, the origin, the current pins **and its signature** — before
    any new call; a new call under an acceptance that no longer stands is not planned (its seq is answered
    refused, `failed:mode_unavailable`); calls already reserved still resume.
  - *An ending is claimed only once it is durable* (every mode): when the recording of an ending does not record
    (a busy decision lock, a call not yet reserved or still being planned, an inconsistent or broken record),
    nothing is supplied, the seq stays where it is, the hire is not ended, and the run stops, resumable, with
    `call_ending_not_recorded:<reason>`. `execution_not_requested` likewise stops the run without recording
    anything.
  - *An existing decision is taken over only through the validated reader* (`#savedDecision`): the ledger first;
    a verified decision, and any decision of the two executor modes with deadlines, is asked of `verifyCall`; the
    supplied digest is the validated verdict's, and `response.bin` must hash to it. A failure stops the run,
    resumable, with `call_decision_not_usable:<reason>`. Consequence: a stale decision lock left by a killed
    process keeps the hire pending, with the reason returned, until the crash-recovery tasks land.
  - *The quote binding on the timed purchase path* (section 2, amended): a worker-executor purchase uses a quote
    from the same `RouterPort` instance.
- `plan-call.ts` also selects the disclosure lines of 11.1 for this kind.
- W's brain (`agents/worker/src/agent.ts`, `brains.ts`): unchanged; the `CallPort` implementation of the worker
  service resolves `callApi` at step 12 with W's own response text when the supplied outcome is `verified` and
  `responseSha256` equals the sha256 of the payload W read; a mismatch resolves as a failure
  (`response_digest_mismatch`) and is reported in W's answer.

## 10. Failure matrix

"Money": what R has paid for the call (its total is reserved in the ledger before signing in every row from step 2
on). "R concludes": the recorded outcome.

| Step | What happens | State | Money | R concludes |
|---|---|---|---|---|
| hire | W's acceptance is v1, unsigned for the mode, or names another witness / an unpinned binary | no task in this mode | nothing | hire refused, `mode_unavailable`; an explicit other mode must be chosen [WC-2] |
| 1 | W refuses or does not answer the reservation | no quote | nothing | call refused `execution_capacity:…` |
| 1→2 | R reserves and never buys (dishonest or crashed R) | W's reservation expires unconsumed | nothing | — (W: capacity freed) |
| 1→2 | quote or signing is slow: the reservation would expire before the hand-over | reservation still live at W, unused | nothing | call refused before signing, `execution_capacity:reservation_expiring` |
| 2 | purchase fails or its answer is lost | as today (witness 6.1) | as today | as today; W's reservation expires |
| 3–4 | R crashes before registering | purchase paid, nothing registered | paid | on resume: registers if the margins hold, else not verified `session_deadline_passed` |
| 4 | registration refused (stage, pause, deadline, digest) | no registration | paid | not verified `grant_refused:<code>`; nothing handed over |
| 4 | registration answer lost | maybe registered | paid | replays the identical registration (retrieval) |
| 4→5 | gateway restarts after registration | registration kept, credentials gone | paid | W's attach fails `final_order_unavailable` → not verified (5.2); R does not re-register |
| 4→5 | registration was slow: less than `T_handover` remains, or the reservation expired | registered, **not handed over**; the credential never left R; the grant lapses | paid | not verified `handover_deadline` |
| 4→6 | the payer's own attach or a witness execution takes the claim after registration (not an honest R; or another holder of R's credentials) | grant view `claimed`, path `payer` / `witness-executor` | paid | W's attach gets `session_exists` / `execution_exists`; not verified, or — if that other path produced a bundle R verifies — verified and **not attributed** (`claim_path_…`) |
| 5 | R crashes before `execute_call` is persisted | registered, not handed over | paid | on resume: hands over if the margins hold; else not verified |
| 5 | hand-over lost in transit or its answer lost | W admitted or not | paid | replays the identical `execute_call`; then `execution_state` |
| 5 | W refuses the hand-over (validation) | nothing launched | paid | not verified `handover_refused:<code>` |
| 5 | R sends two different hand-overs, or a forged grant | second refused; forged grant fails W's check | — | — (W: nothing launched) |
| 6 | W never attaches (dishonest, crashed, slow) | grant lapses; Verifier times out | paid | not verified `no_session` (grant view: `lapsed`) |
| 6 | W's attach refused (limits, deadline, restart of S) | per the grant view: no claim, or a claim that failed before the dial | paid | not verified; the reason from the authenticated view (8.1): `no_session`, or `session_interrupted` |
| 6 | W's attach answer is lost, or W reports a failure R cannot check (grant view unreadable) | unknown whether the claim was consumed | paid | not verified `attach_outcome_unknown` until a view resolves it; never repeated |
| 6 | another key, or anyone holding copied grant fields, presents the grant | `404 grant_not_registered` — the same answer as for an unknown purchase; nothing read, nothing connected | — | unaffected |
| 6 | R (payer) attaches itself as well | one of the two wins the record | paid | an honest R never does; the witness admits one [WT-3] |
| 6 | W uses the credential outside the session | provider paid; session fails or never starts | paid | not verified |
| 6 | stream drops; W or S crashes mid-session | claim consumed; session failed / interrupted | paid | not verified `session_interrupted`; never re-run |
| 7 | W crashes during the proof | `failed{restart: prove_interrupted}`; no proof is started again; run directory removed at restart | paid | not verified `execution_failed` |
| 7 | W crashes after the bundle file is durably complete, before or after `bundle_ready` is recorded, before cleanup | `bundle_ready` after restart; cleanup completed then; no plaintext left | paid | collects the bundle as usual |
| 7 | the run directory reaches its bound, or the execution time runs out | group stopped; `failed{storage}` / `failed{timeout}`; cleaned up | paid | not verified `execution_failed` |
| 7 | W's cleanup cannot confirm its processes are gone | `cleanup: "unconfirmed"`; executor off; nothing deleted; reported | — | later reservations refused `executor_off` |
| 8 | a duplicate `execute_call` arrives after the call ended, after `supply_result`, after the task completed or after W restarted | the retained state is returned; nothing launched | — | — |
| 7–8 | W withholds the bundle | session recorded at S, no bundle | paid | not verified `no_bundle`; grant view shows a session ran |
| 8 | W returns a wrong, modified or foreign bundle | — | paid | not verified (`router_bundle_unbound` / `decrypt_failed`) — *amended 2026-12-06 (coordinator decision, accepted in review):* for a bundle that passes the answer's checks; a bundle refused at the answer level (its digest, size, length or base64, or the answer as a whole, 3.5) is never stored: R polls until `returnBundleBy` and the call ends not verified, `no_bundle` (with the grant view's reason, 8.1) |
| 8 | bundle valid, statement missing (*amended 2026-12-06 (coordinator decision, accepted in review)*: formerly "missing / invalid"; an invalid statement has the rows below) | — | paid | **verified; not attributed** (statement) — *amended 2026-12-06:* now so in code; the record keeps `statement_missing` (the answer has no statement member) |
| 8 | *amended 2026-12-06 (coordinator decision, accepted in review):* bundle valid, the statement member not a statement by shape (`null`, a string, another shape, a text over the limit or without the 7.7 first line, a signer not EIP-55, a malformed signature) | — | paid | **verified; not attributed** (`statement_malformed`) |
| 8 | *amended 2026-12-06:* bundle valid, a statement by shape signed by W for another call — another seq, payment or grant, or `outcome: failed` | — | paid | **verified; not attributed** (`statement_other_call`) |
| 8 | *amended 2026-12-06:* bundle valid, the statement names another bundle, or another acceptance | — | paid | **verified; not attributed** (`statement_digest`, `statement_acceptance`) |
| 8 | *amended 2026-12-06:* bundle valid, the right text signed by another key (naming itself, or naming W) | — | paid | **verified; not attributed** (`statement_signer`, `statement_signature`) |
| 8 | *amended 2026-12-06:* bundle valid, the answer breaks a whole-document rule — over 512 KiB, a key twice, too deep, a forbidden key — even inside the statement | no bundle taken from that answer | paid | as a bundle refused at the answer level: not verified, `no_bundle` if no accepted bundle arrives by `returnBundleBy` |
| 9 | grant view unreadable, or names another key | — | paid | **verified; not attributed** (session record) |
| 10 | Router does not attest (WX-1 would show this generally) | — | paid | not verified |
| 10–11 | R crashes after collecting | bundle on disk | paid | resumes at verify |
| 8 | R never collects (dishonest or gone) | W keeps the bundle to its bound, then removes it | (R's) | — (W: one session and one proof of compute spent) |
| 12 | supply lost; W restarts | W's task follows the restart rule | — | call already recorded; hire may end `worker_gone` |

## 11. Disclosure strings [WD-1…WD-7]

`{BODY}` is one of three sentences, chosen by WM-7's state and by nothing else: **demonstrated** — "The execution
protocol does not disclose the response body to SubEtha's Verifier or front."; **inconclusive** — "Whether
SubEtha's Verifier or front can obtain the response body has not been demonstrated."; **contrary** — "SubEtha's
Verifier or front can obtain the response body." The state is a constant of the release
(`BODY_PRIVACY_STATE` in the protocol package), changed only with the recorded evidence of WX-4.

### 11.1 Before signing (`WORKER_EXECUTOR_DISCLOSURES`); lines 1–2 are `DISCLOSURES[0]`, `[1]` unchanged

3. "Proxy TLS mode: SubEtha's Verifier connects to the Provider and relays the encrypted traffic between the
   worker's TLS client and the Provider; the claim trusts SubEtha and its network path to the Provider. The
   Provider sees SubEtha's address."
4. "The worker you hired runs the TLS session and the proof on its own host. SubEtha's executor is not used and
   this machine does not run the call. SubEtha's Verifier sees the request (request line, Host and the payment
   header), the status line and the receipt header. {BODY}"
5. "The worker receives the single-use payment header for this one call and reads the response before this
   requester does. Whoever operates the worker, and its model provider if it uses one, can see the response.
   When it accepts the task, the worker is told the Provider host and path of each API the task may use."
6. "The worker can fail to make the call, use the payment header outside the verified session, or keep the proof.
   Each such call is paid and not verified, costs at most this call's price, and nothing is refunded; over this
   task that can add up to the whole remaining budget. The session cannot be repeated. The mode was measured
   for links of at most 300 ms round trip and at least 1 Mbit/s; on a slower link between the worker and SubEtha
   a call can be paid and not verified, and this requester cannot see that link before paying. Delays on this
   requester or during registration can also leave a call paid and not verified before the worker receives its
   credential; that payment is not refunded."
7. "This requester accepts the call only after it has verified the proof and decrypted the response itself. The
   proof does not identify the worker. Separately, the witness records that it authenticated a request signed by
   the worker's key under your grant and connected it to the purchase's Verifier, and the worker signs a
   statement naming the proof it returned."

### 11.2 Non-claims of every verdict in this mode (`WORKER_EXECUTOR_NON_CLAIMS`)

- "that the worker used the response honestly or completely: only quoted values are checked"
- "that the worker made no other call, with its own or anyone's money, to this or another provider, or used no
  other source"
- "that the response stayed private from the worker, from whoever operates it, or from its model provider"
- "which person or machine ran the session: the witness's record shows that a request signed by the worker's key
  was authenticated under the grant and connected to the purchase's Verifier — not that the connection was then
  used, and not who held the key — and the proof itself does not identify the worker"
- "that the call was made exactly once: one session per purchase is the witness's operational rule"
- the request-visibility non-claim of RE design 8.2, with `{BODY}`'s state in place of its unconditional clause
- `WITNESS_NON_CLAIMS[2]` unchanged (trust in SubEtha; not portable or trustless)

For a call that is verified and not attributed the verdict text is "verified; worker not attributed (missing:
<evidence>)" and no other sentence about the executor is produced [WD-3].

### 11.3 Worker service, witness description, run labels

- Worker MCP instructions when `WORKER_EXECUTOR=1` [WD-4]: "… In worker-executor hires this worker runs the paid
  call itself: it is told the Provider host and path of each API of the task when it accepts, and calls nothing
  else; for each such call it holds one single-use payment header, for that call only. It never holds a
  funding key or a Router credential. It runs one call at a time; an unused reservation lapses after <n> s; a
  finished proof is kept until ten minutes after the task's deadline and its record for one day after it; a
  call that is interrupted is not run again. This worker does not promise a network quality: the mode was
  measured for links of at most 300 ms round trip and at least 1 Mbit/s." (the numbers are those of
  `WORKER_EXECUTOR_BOUNDS_V1` and of `WORKER_EXECUTOR_THRESHOLDS.condition`). With `0`:
  today's text, unchanged.
- `GET /v1/witness` `disclosures.workerExecutor`: "In worker-executor mode the hired worker runs the TLS client
  and the proof on its own host under a grant the requester registered here. For each purchase this witness
  records which key's request it authenticated under the grant and connected to the Verifier. The request, including the payment header this witness's Router issued, is visible to
  the witness. {BODY} Whoever operates the worker sees the response."
- Run label [WD-5]: "SubEtha operated the worker in this run and therefore saw the response as the worker; the
  run shows the mechanism, not that SubEtha did not see the response." — and, only in the demonstrated state,
  "The execution protocol did not disclose the response body to SubEtha's Verifier or front." A run with a worker
  not operated by SubEtha is labelled with its operator.
- Stage lines as RE design 8.4, for this mode by name [WO-2, D-5]. Forbidden phrases (RE 8.5) gain: "the proof
  identifies the worker", "the worker could not cheat", "the worker did not see".

## 12. Mode selection and publication [WC-1…WC-3, WW-1, WDD-4]

- `ExecutionMode` gains `"worker-executor"`; `ExecutionTransportKind` gains `"worker-executor"` (additive, as the
  earlier widening). `mode.json` per task as RE design 7.
- **Witness**: `modes` / `modesRestricted` / `restricted` carry the mode by the stage of 5.5; `verifierGrants` as
  5.4; `disclosures.workerExecutor`.
- **Worker**: the capability is in the signed v2 acceptance, per hire (3.5), and nowhere else: S1 adds no
  capability endpoint and no ENS record for it.
- **Setup** (`poc setup`): `--mode worker-executor` selects it. Before the public stage only with `--acceptance`
  and a listed payer (RE design 7's exception, unchanged). At the public stage **setup proposes it** when the
  witness lists it in `modes`, after printing 11.1 and requiring the acknowledgement flag
  `--acknowledge-worker-executor` (interactive: typed) [WDD-4]. An existing configuration is never rewritten.
- **Per hire**: a home in this mode requires the worker's v2 acceptance. If the worker does not commit, the
  witness does not offer the mode, or no reservation is granted, the hire or call is refused before any quote;
  `hire_worker` then reports `mode_unavailable` with the modes that are available, and **a new hire with an
  explicitly named other mode** (`mode: "requester-executor"` in the tool input, or the CLI flag) is the only way
  to proceed [WC-2]. No code path goes from a worker-executor home to an attach by R or to `POST /v1/executions`.
  *Amended 2026-12-06 (coordinator decision, accepted in review):* the acceptance is checked before any spending
  and its signature is rechecked on every later run before any new call; a mode mismatch (a home and the given
  dependencies disagreeing, a missing 512 KiB client, a transport of the wrong kind or origin) is refused
  `mode_unavailable` and never run another way; an ending is claimed only once durable, and an existing decision
  is taken over only through the validated reader — section 9, "the hire flow as built".
- **Old workers** [WC-3]: an old worker's MCP schema does not know the `executor` member of `accept_task`; whatever
  it returns (a schema error, or a v1 acceptance), R's check of the acceptance text fails → `mode_unavailable`.
  The old worker is then usable in the other modes unchanged. Tested against a worker built from `deac26f`.

## 13. Tests

Ids `WET-…` are this design's; "counters outside" as RE design 10. Where a row says "kill", the kill is a real
SIGKILL placed by a test hook **between two named durable steps**, not at an arbitrary time.

| Id | Test | Requirements | Kind |
|---|---|---|---|
| WET-1 | Protocol vectors of 3.2–3.5 (texts, encodings, views, cross-domain refusals, acceptance v2, statement, answer v2); one mutation vector per bound field and the cross-origin replay vectors; the worker-tool table of 3.5 row by row (reservation replay, each refusal code, `execution_not_found`, statement present exactly for admitted executions); `responseSha256` over raw bytes; both response-size limits; **the task body v2 vectors of 3.6** (both digests, order independence of `targets sha256`, each strict refusal, v1 and v2 never read as each other); the committed session vectors unchanged | WG-1…WG-3, WF-6, WW-1, WW-6, WR-5 | double |
| WET-2 | Registration: every refusal of 3.3 with zero accepts, zero capacity, no claim; creation then identical replay before attach, while attached, after the end, after expiry → the same registration, current status, nothing renewed; a different grant → `grant_exists`; **the view for every winner**: grantee attach, payer attach after registration, witness execution after registration, a grantee claim that failed before the dial (no `attachedAtMs`), a grant expiring after a claim; **the post-dial / pre-`101` boundary, for a grantee winner and for a payer winner each**: (i) the gateway process killed after the durable `attached` record and before the `101` is written, (ii) the client closing its socket while the dial is in progress, (iii) the client sending a byte before the `101` — the view then shows `claimed` on the right path, `attachedAtMs` present exactly when the dial had succeeded (i, and ii when the dial completed), a failed end, and never claims a `101`; an unreadable registration or session store → `503`/`500` as B1, never `grant_not_found` — each exactly the row of 3.3, and the v1 view on the old path unchanged in each; a retrieval never re-arms anything; **a grantee cannot read**: both paths without Router credentials, and with a grantee signature in their place → `401`; markers of the grant signature, the token and the owner key in no registration record, session record, error body or gateway log, across registration, attach, every refusal and a restart | WG-4…WG-6, WF-4, WT-2, WT-10, WA-3 | double |
| WET-3 | Grantee admission: valid grant by another key; grantee key without registration; expired grant; a grantee of another purchase; a second attach; payer attach racing grantee attach; payer registers two grants; payer attaches after granting; execution racing either → at most one accept in total per purchase. The carry-over behaviours of B1 on the grant path (shared front tests): an early byte cancels the attach; a close during the dial cancels it; retained buffering ends the session above 256 KiB per direction; the session record with the three grantee fields survives recovery and a record with one or two of them is unreadable (fail closed). **Indistinguishability**: the complete responses (status, headers, body) are compared byte for byte across — unknown purchase; purchase without registration; registration with another digest; right digest signed by another key; request expiry after the grant's — each of them for a fresh purchase, a purchase with a session in progress, a completed purchase, and after a gateway restart: all identical `404 grant_not_registered`, with zero Router facts reads and zero record reads (counters). Only the registered grantee's signature gets a state-dependent code, and never a view. **S's executor and prover are never started on the grantee path** (spawn counter zero) | WF-1…WF-4, WO-1, WT-1, WT-3, WA-3 | double |
| WET-4 | Gateway restart between registration and attach → the authenticated grantee gets `final_order_unavailable`, W ends `failed`, R records not verified and sends **no** second registration; the in-memory credentials are gone after each terminal path of 5.1 step 12 (heap marker check) and are never used for another purchase; storage failures of the registration record as RE RT-29 | WG-4, WM-2, 5.1, 5.2 | double, kill |
| WET-5 | Limits: registrations and grantee sessions held to their deadlines never exceed the pools (address, grantee key, payer, total); **each row of 5.4 by its published number**: the value read from `GET /v1/witness` is the value at which the next request is refused; several principals and addresses registering for one grantee key hit that key's rate and open-registration limits; unauthenticated requests naming a grantee or a payer charge only their address (the key's and the payer's budgets untouched); open registrations released at claim and at expiry; capacity back to full after every exit | WF-5, WT-8, WA-6 | double |
| WET-6 | Stages and pause: `0` / `restricted` (payer listed or not) / `1`; `withdraw` (purchases already made still register and attach; description withdrawn) and `pause` (new refused; attach in progress continues; drain-complete counts grantee work). **Worker side (7.5)**: with the pause file — no v2 acceptance, no new reservation, an already granted reservation's hand-over still runs to its end, the drain line appears exactly when nothing is live; hard switch — in-flight call failed and cleaned, replays and state reads still answered, `executor_off` for new work | WO-2, WO-4, WF-7 | double |
| WET-7 | Worker validation: each check of 7.2 violated → its refusal, the binary never started (counter), no connection opened, no record and no statement made. **Hostile target substitution** by a requester holding a valid hire: an order for another host; for another path on the task's host; `target` differing from the order; an order for an API the brain did not ask for at this seq; **an order and a hand-over `target` that agree with each other and name a host or path other than the one accepted for that API id** (the substitution of both together) → `target_mismatch` in every case, decided against the accepted task body the worker persisted, also after a worker restart. **Outbound restriction**: a grant naming a witness origin outside the allow-list or other than the acceptance's; a witness double answering the attach with a `3xx` to another host → no second connection (socket counter). **Startup**: the service with a forbidden credential variable set and `WORKER_EXECUTOR=1` refuses to start | WW-2, WW-3, WW-4, WT-4, WS-4 | double |
| WET-8 | Reservation and replay boundaries (WA-5's list): two hires competing; hand-over accepted just before expiry and replayed after it during the proof; first hand-over after expiry; replay after the record-retention period; replay after restart; never collected → bundle removed at its bound. **Replay after progress**: identical `execute_call` after `supply_result` moved the brain to the next seq; after the task completed; after the task ended; after a worker restart; with the grant long expired → the retained state each time, nothing launched; a different hand-over → `handover_conflict`. **Reservation**: repeated `reserve_execution` returns the same id and expiry; after expiry `reservation_expired`; **requester side**: a delayed quote leaves less than `MIN_RESERVATION_REMAINING_MS` → refused before signing; a delayed registration leaves less than `T_handover` → nothing handed over (W receives no `execute_call`). **Storage** (on a real size-capped filesystem: a tmpfs on Linux, a size-limited disk image on macOS): startup with the run root on the data directory's filesystem, on an uncapped one, on one larger than the bound, missing, unlistable → the executor not enabled, no v2 acceptance, the named reason. **Contents are judged by reconciliation, not by the filesystem check**: (a) *recoverable crash residue* — the directory of a record with `cleanup: "pending"`, its group gone — on a correctly capped run root → removed, readiness reached, the executor enabled; (b) the same residue on a run root that fails its cap check → still removed, the executor off for the cap reason only; (c) *unexpected contents* — a directory no record names, a stray file, a directory named by two records → nothing deleted, quarantine, the executor off until resolved; (d) residue with the run root unlistable → cleanup stays outstanding, retried at the next start; a fake executor that writes without pause, faster than the poll → its write fails at the filesystem's size and the call ends `failed{storage}`, **the filesystem's usage never above its size** (the claim tested is the filesystem's cap, not the poll); a slower writer is stopped by the poll at 90%; a fake executor writing one large file outside the run root is stopped by the per-file limit; `gated-supervise.mjs` without `--fsize-kib` produces the command line and behaviour of C1's tests unchanged; the data directory: a reservation refused when `used + CALL_DATA_RESERVE` would exceed the budget, with temporary files and quarantine records counted, usage sampled during bundle publication and record updates never above `EXEC_DIR_BYTES_MAX`; an oversized bundle refused before any write. The override: no storage maximum in the description; start refused with a non-loopback listener or a non-loopback witness origin. **Retention** (fake clock): at `bundleRetainUntilMs` + 1 ms the state is answered without `bundle` and at `recordRetainUntilMs` + 1 ms every tool answers as 3.5's expiry rows say — **before the collector has run** (collector paused) and after; the files are gone within `DELETION_GRACE_MS`; an expiry that passes while the service is down; `execute_call` after expiry never reaches first admission; a seq cannot be reserved again after its record was collected; the record limit | WW-8, WW-9, WW-10, WR-6, WA-5 | double, real processes |
| WET-9 | Worker crash at each state of 7.4 (real SIGKILL of the worker service): the table's outcome; no second session; **no proof started after a restart** (prover spawn counter); no process of the dead instance alive; run directory gone. Kill points, each its own case: after the record `admitted` and before the run directory; after `attach_sent`; during the session; after `session_done`; during the proof; **after the bundle's rename and before `bundle_ready`**; **after `bundle_ready` and before the run directory's removal**; **after a `failed` record and before removal**; after removal and before `cleanup: "done"`. **All kill points are run on the required size-capped run root** (tmpfs on Linux, a size-limited disk image on macOS), with the filesystem checks passing: the restart must clean the residue and reach readiness — the executor enabled again and a new reservation granted — not merely avoid harm. The same kill points with `WORKER_EXECUTOR=0` set for the restart (the hard switch during an execution): the residue is cleaned all the same, the executor stays off. After each restart: no order file and no session plaintext anywhere under the worker's directories — **by name: no `executor/private/secret.json` (the file whose `payload_hex` is the response plaintext), no `executor/private/oracle.json`, no `executor/session.json`, no order file** — and by marker search (the marker also searched hex-encoded, as `payload_hex` stores it); only bundle, statement and record retained. Ambiguous identity and an unowned run directory → `cleanup: "unconfirmed"`, nothing deleted, `executor_off`. **Containment before collection**: an `"unconfirmed"` execution taken past `bundleRetainUntilMs` and `recordRetainUntilMs` (fake clock), with collector passes and a restart in between → requester access ended, but the run directory, its files, the supervisor identities and a quarantine record are all still there and counted in `used`; the executor still off; `executor-resolve` with the group really gone completes cleanup and re-enables; with it still alive changes nothing. **The slot**: a fake executor whose group outlives the terminal publication → `bundle_ready` / `failed` is answered, yet a reservation for another call is refused until the group is confirmed gone and the directory removed. **Startup order**: a second instance does not start; no tool is served and no file is collected before reconciliation has finished (hook between the steps) | WW-5, WW-7, WW-9, WS-3 | kill |
| WET-10 | Markers: the credential's marker in no model input, no log, no file left on the worker; the payload's marker — plain and hex-encoded — in no log and no retained artifact (it may be in the model input), and `executor/private/secret.json` absent after cleanup on every path; the same searches after each kill point of WET-9; run directory `0700`, order file and records `0600` | WW-3, WW-7, WS-1, WS-2, WA-1 | double + real binary |
| WET-11 | The case table of WA-2: both predicates per case, including statement cases, grant-view cases, a grant naming an unpinned key, and collusion (no text says more than "the key"). Grant-view cases, each "verified; not attributed" with its reason: path `payer`; path `witness-executor`; path `grantee` with another `grantSha256`; another `attachedBy`; no `attachedAtMs` (failed before the dial); and the positive boundary — a grantee claim with `attachedAtMs` and a failed end (`interrupted`, `peer_closed`) **satisfies the attachment predicate**, so a call with a verified bundle and a valid statement is attributed, and the report's wording says "authenticated and connected", never "opened the session" or "received"; a view from another origin; unreadable. Not-verified cases (wrong, missing, foreign bundle; wrong Router digest or status; failed proof; failed decryption) are never attributed. **Audit**: each saved file removed or altered in turn (grant text, signature, view, statement, bundle byte) fails the predicate it belongs to | WM-6, WR-3, WR-4, WR-7, WD-3, WT-5, WT-6, WA-2 | double |
| WET-12 | R crash at each boundary (before the grant; after it; after registration; after the hand-over latch; while collecting; before verify): resume as section 10; no second purchase, grant, or attach by R; an unknown attach outcome is recorded `attach_outcome_unknown` until a view resolves it. **Timeouts of this kind (section 2's boundary case)**: a purchase answering after 29.9 s then a finalize of 9.9 s — with a long-lived credential the hand-over reaches W while the reservation is live; with an answer whose `credentialExpiresAt` is set to the injected clock at delivery + 10,000 (the arrangement of section 2, not a floor-lifetime credential alone) R stops before finalize; a purchase answering after 30.1 s — with a 600 s credential that could still have been used — is `unknown` and never repeated; a finalize over 10 s is paid, not verified; the same slow purchase in another mode still waits the shared 180 s (the shared timeouts unchanged). **Money, with the mode on** (the existing budget and policy tests re-run through this transport): a quote over the per-call maximum, another recipient, another asset, a target outside the mandate → refused before signing exactly as in the other modes; the ledger reserves before signing; every paid-not-verified outcome of section 10 charges that call once; **a worker that fails every call** exhausts at most the mandate's budget and the task ends there — the sum of charges never exceeds it, no call is repeated, nothing is refunded | WR-1, WR-2, WM-4, WT-7 | kill + double |
| WET-13 | No downgrade and old workers: a new worker with `WORKER_EXECUTOR=0`; **a worker service built from `deac26f`**; a witness without the mode; no reservation → refused before any quote; nothing run in another mode; the old worker then completes a hire in an existing mode; the old worker given a v2 task body (it rejects the input, or answers v1: both `mode_unavailable`); an acceptance whose `task sha256` or `targets sha256` differs from R's own → refused before any quote; the witness's description withdrawn between hire and call → `mode_unavailable` from `reserve`, nothing asked of W, nothing quoted | WC-2, WC-3, WW-1, WR-8, WT-9, WA-4 | double + the real old worker |
| WET-14 | Disclosures: the lines of 11.1 before signing; `{BODY}` in each of the three states in **every** text that speaks of body privacy — this mode's lines, non-claims and witness description, the worker's description, **the requester-executor mode's revised texts** (its pre-signing lines, non-claims and witness description), the README and toolkit README, and the label of every cited run (evidence files are scanned); "verified; worker not attributed" wording; forbidden phrases; the worker's instructions by `WORKER_EXECUTOR`, with the published bounds | WD-1…WD-7 | double |
| WET-15 | With the mode off: the whole existing suite; requester-executor clients parse every session view, including one of a grantee-attached purchase read on the old path | WF-6, WA-7 | double |
| WET-16 | Local end to end with the real binary on the worker side, the real front, the real worker service and a real local Router: verified and attributed; W's raw response bytes equal R's `response.bin` (`responseSha256`); **maximum-size bundle** (padded to 256 KiB by a fixture response) returned through `execution_state` **and** through a replayed `execute_call`, through the real MCP framing, the client parser and the reverse proxy configuration of the deployment (Caddy with the worker's route); the timestamps of WX-2b | WA-1, WR-5, WX-2b | local real |
| WET-17 | The paid run WA-8, labelled per WD-5 | WA-8 | real |
| WET-18 | **Default and setup** (public stage simulated by a witness double): setup proposes the mode only when the witness lists it in `modes`; refuses to write it without the acknowledgement; an existing configuration in another mode is byte-identical after setup is run without a mode choice and after an upgrade; before the public stage the mode needs the acceptance option and a listed payer | WC-1, WDD-4 | double |
| WET-19 | **Sub-hire refused in S1**: in a root home in this mode the worker's `hire` action is answered `hire_not_allowed` before any ENS resolution, quote or payment (resolver, Router and ledger counters zero) | WN-4 | double |
| WET-20 | **Inherited properties, with the mode on.** The requester-executor and witness tests listed in the table below are re-run with `WorkerExecutorTransport` in place of their transport, not only with the mode off | WU-1…WU-3, WA-12 | double |
| WET-21 | **Independent-operator run** (WA-9's operator part): a run of WET-17's kind with a worker operated by someone other than SubEtha; evidence `evidence/worker-executor-independent-operator.md`, naming the operator and WM-7's state at the time. Until it exists, every cited run carries WD-5's label | WA-9 | real |

**Inherited tests re-run in this mode (WET-20)** [WU-1…WU-3]. An inherited property counts as shown for this
mode only by a row here, or by the WET row named:

| Inherited property | Source tests | In this mode |
|---|---|---|
| Mandate, policy, quote check, budgets, ledger order, charged calls | the existing plan-call and hire budget tests | re-run through this transport (WET-12, WET-20) |
| One session per purchase; claim durable before the dial; lapse; restart recovery of the session store | RE RT-tests of the front (B1, B2) | re-run with a grantee attach as the admitted request (WET-3, WET-20) |
| Stream limits, destroy-on-end, idle and byte caps | RE front stream tests | re-run on the grant stream path (WET-20) |
| Supervisor containment, gate, environment allow-list, discarded output | RE supervisor tests (C1) | re-run from the worker service's executor (WET-9, WET-20) |
| R's independent verification, bundle binding, payer-decrypt before acceptance | existing verify tests | re-run with a bundle returned by a worker (WET-11, WET-20) |
| Worker answer signature, transcript binding, supply timeout, restart answer | existing worker-service tests | re-run with acceptance, supply and answer v2 (WET-1, WET-20) |
| No downgrade, mode recorded per task | RE mode tests (C3) | for every pair of the three modes (WET-13) |

WA-12 (every requirement has a test or a recorded experiment) is checked against the table of section 18a.

## 14. S2 and S3

### 14.1 S2: zUSDC inbound in this mode [WC-4, WA-10a, WA-10b]

**Changes: none in the grant, the witness, the worker or the hand-over.** The inbound asset is decided before the
purchase (RE design 14.3–14.4) and nothing after the purchase depends on it: the grant binds the payment id and
the final order, whatever paid for them; the payer the witness checks is the recorded EIP-3009 `from` on either
rail. **Reused as is:** the pins, the lifetime bound, the `inboundPayment` record, the optional recipient check
(RE design 14.9), the texts by asset. **To verify, not to build:** the combination table — three modes × two
assets — in the integration tests (WA-10a); that the Coordinator recipient check, when configured, still runs
between signing and purchase and before the reservation at W is wasted (it adds one round trip **before** the
purchase, so it does not touch the 40 s budget of section 2, which starts at the purchase answer). The paid zUSDC
run in this mode (WA-10b) comes after WA-8.

### 14.2 S3: nested hires [WN-1…WN-4, WA-11]

**Reused:** the child runner's flow (`agents/requester/src/child-runner.ts`): R hires W2 by ENS under a child
mandate and runs W2's calls through `planCall` with the child home's transport. **Changes:** the child home's
transport is a `WorkerExecutorTransport` bound to **W2's** MCP connection and W2's pinned address, so
reservation, grant, hand-over and collection all go to W2; `mode.json` is inherited (already so); the child's task body is v2 with the child APIs' targets (3.6); W2's acceptance
must be v2 — a child whose acceptance is not is ended `child_unresolved`-like with a new reason
`child_mode_unavailable`, before anything is paid, and supplied to W1 as today's child result; W1's deadline
extension while a child runs is unchanged; the delegated terms gain nothing. W1 receives only the child result
(as today), never W2's order, grant or bundle — asserted on W1's received payloads. **Until S3 is built** [WN-4]:
a root home in this mode answers a `hire` action with the refusal `hire_not_allowed` (existing code) before
resolving anything.

**Amended 2026-12-06 (coordinator decision, accepted in review): the refusal path.** Not the existing code: the
delegated path's `checkHire` is unreachable here, because the v2 acceptance input has no `delegated` member. The
refusal is an **explicit branch of the worker-executor hire** (`agents/requester/src/hire.ts`): a `hire` action
is recorded at its seq and answered as a refused outcome (`hire_not_allowed`) in the v2 supply, before any name
is resolved, any child home or tree created, the Router asked or the ledger written; the hire continues. A hire
created with the delegated option in this mode is refused `hire_not_allowed` before anything is written or sent.

## 15. Experiments WX-1…WX-4

Evidence files are committed under `evidence/` (no secrets, no absolute paths). Each records: date, commits of
both repositories, binary sha256, platform, the commands run, the numbers, and **PASS / FAIL / INCONCLUSIVE**.
WX-1 and WX-2a are runnable locally now: real binaries, a local Router, loopback, no funds.

### Recorded results (revision 6)

| Gate | Result | Evidence | Run |
|---|---|---|---|
| **WX-1** | **PASS** | [`evidence/worker-executor-wx1.md`](../evidence/worker-executor-wx1.md) | 2026-12-05, 13:11:21Z–13:11:35Z (final run; two earlier runs also passed); Router `8c7b0fa`; harness `tests/wire/wx-worker-executor.local.test.ts`, sha256 `03c5d655…79bee4` (one file holding WX-1 and WX-2a, one writer); `delivery` sha256 `fb330265…c976c92e` |
| **WX-2a** | **PASS for condition C** (and A, B) | [`evidence/worker-executor-wx2a.md`](../evidence/worker-executor-wx2a.md) | 2026-12-05, 13:11Z–13:20Z; 10 runs per condition, 30 of 30 verified; the same Router commit, harness file and sha256, and binary |
| WX-2b | **not run — still required before restricted acceptance**, on the implemented path (the real front, worker service and requester transport) | — | — |
| WX-3 | not run — the gate for each worker host | — | — |
| WX-4 | not run | — | — |

*What WX-1 established:* a process given only the final order (and `PATH`, the SRS) ran the session and the
proof against the purchase's Verifier; the Router attested R's submission of that bundle (`delivered_private`,
the bundle's digest) and R's `payer-decrypt` verified and decrypted it; W's payload bytes
(`executor/private/secret.json`, `payload_hex`) have the sha256 of R's decrypted body; the run directory was
about 90 KB; `executor-prove` reported about **1.07 GiB** of memory for the proving key (WX-3 remains the gate
for a worker host's memory). *What WX-2a established:* the thresholds of section 2 (condition C: `T_gate` 23,
`R_dial` 24, `R_att` 25, `T_admit` 27, `T_handover` 29, `T_register` 32 s; conditions A and B: `T_register`
18 s), `T_register + max(D_fin)` = 32.3 s ≤ 40 s, every session finished at least 153 s before `sessionBy`, and
the stream's volume (≈ 0.59 MB W→S, ≈ 1.58 MB S→W). **How far these go:** each threshold comes from the largest
value seen in **ten runs** — an observed maximum, not a worst-case guarantee; the reservation step was performed
but **not timed**; and three published numbers are **unmeasured policy bounds**, not results of this experiment:
the 35,000 credential floor, the 2,000 pre-check limit and the 60,000 reservation margin (with the 30,000 /
10,000 timeouts it rests on). The harness measured from the purchase answer with an effective expiry of answer +
40,000; in production the time available is the actual expiry minus the actual clock (section 2).

*Deviations the evidence lists, which limit what the passes mean:*

- **The signed texts were stand-ins** (JSON with the fields of a grant, a grantee request and a statement,
  signed and recovered with the real EIP-191 primitives) — not the 7.5 / 7.6 / 7.7 texts.
- **The supervisor was the lane-C working copy** of `gated-supervise.mjs` (sha256 `72799bd6…abc7a77f`), not the
  version integrated at `539272e` (`381ee303…`).
- **The forwarder was started before the supervisor** (the supervisor's arguments contain its port); design 7.3
  step 2 names them together, and the runner follows the order that works: forwarder, then supervisor.
- The front, the registration and the worker service were stand-ins in one process on one machine with the
  Router and the Verifier; `K_att` was taken after the first facts read and `K_dial` after a second, extra one;
  the stand-in front did no capacity accounting; the final-order digest was compared over a sorted-keys form
  (the design's definition is 3.2's); the credential lifetime was set by wrapping the fixture's offer (42 s),
  with the effective expiry `t0 + 40,000` used for every check; the reservation round trip was not timed.
- WX-1 copied only the helpers it needed, used the production 180 s session window, and the binary came from
  another checkout of the same source.

*Not shown by either:* isolation between R and W; that the Verifier refuses a session for another order; a POST,
a larger response, MPC mode, a public-PKI provider, a real payment; a real network (loss, jitter), two or three
machines, a reverse proxy; any condition worse than C (at 0.5 Mbit/s the larger direction alone would need about
25 s); a loaded or slow worker host or disk; more than one call at a time; worst cases beyond 10 runs. **WX-2b,
on the implemented path, remains required before restricted acceptance**, and the paid run records the same
intervals on a real network.

**Common prerequisites.** A checkout of the Router repository at `ec61dc6` or later (its path in
`SUBETHA_ROUTER_CHECKOUT`), `npm ci` done there; the `delivery` binary and the SRS as the Router's wire tests need
them (`tests/fixtures/private/lab.ts` `labPaths` reads the environment the same way; with them missing the Router's
`tests/wire/private-x402.test.ts` reports itself skipped — run it first, with `npx vitest run
tests/wire/private-x402.test.ts -t proxy`, and continue only if its proxy cases ran and passed). The experiments
are written as **one extra, uncommitted test file in the Router checkout**, `tests/wire/wx-worker-executor.local.test.ts`,
because the world they need (the real Router child `tests/fixtures/private/router-private-process.ts`, the x402
provider fixture, the verifying facilitator, the fixture CA) is set up by helpers that live inside
`tests/wire/private-x402.test.ts` and are not exported: copy that file's world set-up and helpers (`newWorld`,
`startRouter`, `http`, `ownerHeaders`, `statusOf`, `payerDirs`, `keygen`, `envelopeOf`, `credentialFor`,
`quoteAndPurchase`, `finalize`, `session`, `prove`, `decrypt`, `routerTexts`: everything before its first
`describe` at line 525, plus that block's fixture start and stop hooks) and add the cases below. For WX-2a add
`ROUTER_PRIVATE_FACTS_PORT: "<a free loopback port>"` to the copied `routerEnv` (the listener itself is covered by
the Router's `tests/wire/witness-facts-listener.test.ts`). The copied `session` helper passes `--trust
lab-fixture-ca` and, with `proxy = true`, `--tls-mode proxy`; `runDelivery` already runs the binary with an
environment of only `PATH`, `DELIVERY_SRS_DAT` and `RUST_LOG`. The file is never committed to the Router
repository.

### WX-1: Router attestation across parties [WX-1]

Procedure (world started with `newWorld({ proxy: true })`, as that file's proxy cases do):

1. **Role R**, in directory `R/` (= `payerDirs(world, "r")`): `keygen` (GET), build the intent (`envelopeOf`),
   `quoteAndPurchase` → the purchase answer with the header file, the release, the Verifier address and the
   deadlines; `finalize` → `R/order_final.json`. Record `t_purchase`.
2. **Hand-over by copy**: create a new empty directory `W/` outside `R/`; copy **only** `order_final.json` into
   it. **What this shows is which secrets were supplied to W, not process isolation**: R and W run as the same
   user on one machine, and nothing here prevents a process from reading `R/`. The evidence therefore (a) lists
   everything given to W — the files in `W/` before step 3, the full argument lists and the environment of both
   commands — and (b) shows the commands need nothing else: every path in their arguments is inside `W/`, the
   Verifier address or the fixture CA name; and the run is repeated once with `R/` moved away for the duration
   of step 3 (renamed, then renamed back for step 5), which must also pass.
3. **Role W**, a separate OS process started with an environment of exactly `PATH` and `DELIVERY_SRS_DAT` and
   with `cwd = W/`: `delivery executor-session --executor-dir W/executor --order W/order_final.json
   --verifier-addr <address from the purchase answer> --host <HOST> --port 443 --path <path> --trust
   lab-fixture-ca --timeout-secs 120 --tls-mode proxy`; then `delivery executor-prove --executor-dir W/executor
   --order W/order_final.json`. Record both exit codes and durations.
4. **Return by copy**: copy **only** `W/executor/bundle.json` to `R/bundle.json`; record its sha256.
5. **Role R**: `POST /v1/private/purchases/{id}/attest` with R's owner key and the bundle; `GET
   /v1/purchases/{id}`; `GET /v1/private/purchases/{id}/record`; `decrypt` (= `payer-decrypt` with `--intent` and
   `--release`) in `R/`.
6. Negative controls in the same file: (i) W runs the session with an order whose path differs by one character
   → the session must fail and no bundle be attested; (ii) R attests a bundle from another purchase → refused.
   *(Revision 6: as run, control (i) failed because the provider fixture answered the altered path with a
   non-200, relayed through the Verifier. It does not show that the Verifier refuses an order for another
   target, and no sentence of this design relies on that — see 7.2.)*

Recorded: exit codes; the status projection (`status`, `private.attest`); the decrypted body's sha256 against
the provider fixture's body **and against the sha256 of the payload bytes in W's own session output** (the
`responseSha256` definition of 3.5: equal, or the difference described); the supplied-secrets list of step 2;
the size of `W/executor` after the session and after the proof. The evidence claims no isolation between the two
processes. **PASS** when step 5 gives `status: "delivered_private"`,
`private.attest.result: "delivered_private"`, `private.attest.bundleSha256` = the sha256 of step 4, decryption
succeeds with `verified_bundle_before_decrypt: true` and the body matches; and both negative controls refuse.
**FAIL** otherwise → the fallback of the requirements (the mode is not designed further; scope revision).
Evidence: `evidence/worker-executor-wx1.md`.

### WX-2: timing against real credential expiry [WX-2] — in two parts

**WX-2a** (required before this design is approved) measures a **conservative harness**: the front and the
worker service do not exist yet, so each is replaced by a stand-in that performs **the same relevant operations
as the real path, with the real primitives** — nothing below may be replaced by a sleep or omitted. **WX-2b**
(required before restricted acceptance) repeats the same measurement on the real path. A result obtained under
this document's revision 1 procedure (plain HTTP stand-ins, no signatures, no pin hash, no supervisor) is
preliminary and is not WX-2a.

#### WX-2a: the harness

**Added in revision 3 — operations a run must perform that the revision 2 procedure did not have** (a run
without any one of them is not WX-2a):

1. Timestamps are taken **at the six check points** `K_reg`, `K_ho`, `K_admit`, `K_att`, `K_dial`, `K_gate` and
   at `t_req`, so that the intervals `a`–`f` of section 2 are contiguous; the revision 2 intervals (`D_reg`,
   `D_ho`, `D_att`, `D_req`) are no longer used.
2. R, after the registration answer and before `K_ho`: a durable note of the answer in its execution record
   (temp + fsync + rename + fsync directory).
3. S stand-in, after the TCP connection to the Verifier succeeded and **before it writes the `101`**: the durable
   `attached` publication (temp + fsync + rename + fsync directory) — B1 writes this record there
   (`witness/src/gateway.ts:1086`).
4. W stand-in, after reading the `101` and before `K_gate`: a durable `attached` state write of its execution
   record (temp + fsync + rename + fsync directory).
5. W stand-in, after `K_gate` and before the gate is opened: a durable gate-state write of its execution record
   (temp + fsync + rename + fsync directory) — a full publication, not a bare fsync.
6. W sends nothing between its request head and the `101` (B1 cancels an attach on any early byte); the S
   stand-in reads the client socket in that window and fails the run if a byte arrives.
7. The thresholds are derived by the **recursive** formulas of section 2 (each check's requirement includes the
   next check's), not from sums of intervals alone.

Unchanged from revision 2, and still required: the real signatures and recoveries, the real pin hash, the real
supervisor start, the claim record's publication before the dial, real HTTPS per hop through the shaping relay,
the real facts reads. (The stand-in's second facts read before the dial is extra work that B1 does not do — B1
re-checks on the facts already read; it is kept as conservative.)

Same world as WX-1 (`newWorld({ proxy: true })`), with `ROUTER_PRIVATE_FACTS_PORT` set. **If the Router's facts
listener cannot be started in this world, or a facts read does not return the purchase's facts, the result is
INCONCLUSIVE** — a generic HTTP round trip is not a substitute.

*Network.* Three links — R↔S, R↔W, W↔S — each through a shaping relay in the test file (a TCP proxy that delays
every chunk by `rtt/2` per direction and paces bytes to the bandwidth). Every hop is **HTTPS** (TLS 1.3, Node's
`https` with the wire test's fixture CA material, `TLS.dir`; a new connection per request, so each hop pays its
TCP and TLS handshakes through the relay). Conditions, 10 runs each, all three links shaped alike:

| Condition | RTT | Bandwidth | Role |
|---|---|---|---|
| A | 0 | unshaped | reference |
| B | 150 ms | unshaped | ordinary long-distance link |
| C | 300 ms | 1 Mbit/s | **spike B0's worst condition**; the condition the pass criterion names |

*Credential lifetime.* The provider fixture's offer has a constant validity
(`tests/fixtures/private/zktls-provider.ts:54`, `maxTimeoutSeconds: 600`), so the purchase's real
`credentialExpiresAt` is normally far away. The harness uses the **effective expiry `E = min(credentialExpiresAt,
t0 + 40,000 ms)`** — the Router's minimum lifetime counted from the purchase answer — for every check and every
margin, and enforces it: each stand-in applies section 2's checks against `E`, and a run whose request reaches P
after `E` is a failed run. Both the real `credentialExpiresAt` and `E` are recorded. (If a copied fixture can be
set to offer exactly the minimum the Router accepts, that is done as well and recorded; it is not required.)

*Steps of one run, each with the real operation named.* Timestamps from a monotonic clock; `t0` = the purchase
answer is received.

| # | Who | Real operations performed | Interval |
|---|---|---|---|
| 0 | R | `keygen`, quote, sign, purchase (as WX-1 step 1) | — |
| 1 | R | `finalize` with the real binary; sha256 of the final order; build the 7.5 text; **EIP-191 signature** with the account library the wire test already uses for `credentialFor`; write the grant record: temp + fsync + rename + fsync directory | `D_fin` |
| 2 | R → S | **`K_reg`.** HTTPS `POST` of the grant body (as 3.3) through R↔S. S stand-in: strict JSON parse; **a real facts read** (`GET /internal/v1/private/purchases/{id}/facts` on the facts listener, R's principal, token and owner key); **signature recovery** over the 7.5 text it rebuilds; sha256 over the 40 KiB final-order bytes; the registration record: temp + fsync + rename + fsync directory; answer. R: the durable note of the answer | `a` = `K_reg` → `K_ho` |
| 3 | R → W | **`K_ho`.** R writes the hand-over latch (temp + fsync + rename + fsync directory); HTTPS `POST` through R↔W of a JSON-RPC envelope the size of a real `execute_call` (the base64 final order, the grant, the target, the deadlines). W stand-in: strict parse; task-secret comparison; the replay lookup (one file read); **signature recovery** of the grant | `b` = `K_ho` → `K_admit` |
| 4 | W | **`K_admit`.** Canonical check and sha256 of the order; **sha256 of the real `delivery` binary file** (the pin); the execution record: temp + fsync + rename + fsync directory; create the run directory and write the order (fsync); answer R. **Start a supervisor process that will run the real binary**: the requester-executor increment's `gated-supervise.mjs` if a checkout that has it is given in `SUBETHA_POC_CHECKOUT`; otherwise a minimal stand-in (a Node child that reports ready on a pipe and, on a gate message, spawns `delivery` in its own process group) — which one was used is recorded; write its identity (durable publication); start a loopback forwarder; **sign the 7.6 text**; write `attach_sent` (durable publication). HTTPS request with `Upgrade` through W↔S. S stand-in: **signature recovery** of the 7.6 text; **a real facts read** | `c` = `K_admit` → `K_att` |
| 5 | S | **`K_att`.** The claim record: temp + fsync + rename + fsync directory; **a second real facts read** (conservative) | `d` = `K_att` → `K_dial` |
| 6 | S → W | **`K_dial`.** TCP connect to the purchase's Verifier address; **the durable `attached` publication**; then the `101`, through W↔S; from then on S pipes the upgraded TLS connection to the Verifier. W: reads the `101`; **durable `attached` state write** | `e` = `K_dial` → `K_gate` |
| 7 | W → P | **`K_gate`.** **Durable gate-state write**; open the gate: the supervisor runs the **real** `delivery executor-session … --tls-mode proxy` with `--verifier-addr` = the loopback forwarder, whose upstream is the upgraded connection of step 6 (so every session byte crosses the shaped W↔S link inside TLS); the provider fixture **receives the paid request**: `t_req` (from a timestamp added to the copied fixture's request handler) | `f` = `K_gate` → `t_req` |
| 8 | W | session exit: `t_done`; then `executor-prove` (timed; outside the credential budget) | `D_sess`, `D_prove` |

The harness evaluates section 2's checks at each check point against `E` with the provisional thresholds and
records the outcome, but does not abort on them: the purpose is to measure the intervals.

*Recorded*, per condition (min / median / max over the runs): `D_fin`, `a`, `b`, `c`, `d`, `e`, `f`, `D_sess`,
`D_prove`; `t_req - t0`; `E - t_req`; **`sessionBy - t_done`**; the bytes each way on W↔S; which supervisor was
used; the filesystem the durable writes went to; the machine and its load. Each run also ends with WX-1's step 5
(attest, decrypt), so a timing run that does not verify is not counted.

*Thresholds derived* (replacing the provisional column of section 2 as a whole, **for the condition measured
and no other**), by section 2's recursion with `M(x)` = 1.5 × the worst observed `x`, each result rounded up to
a second: `T_gate = max(10,000, M(f))`; `R_dial = max(10,000, M(e) + T_gate)`; `R_att = max(15,000, M(d) +
R_dial)`; `T_admit = M(c) + R_att`; `T_handover = M(b) + T_admit`; `T_register = M(a) + T_handover`;
`MIN_RESERVATION_REMAINING_MS` = the purchase and finalize timeouts + `M(a) + M(b)`. The evidence prints the
six numbers and checks `T_register ≥ T_handover ≥ T_admit ≥ R_att ≥ R_dial ≥ T_gate`. The inherited front
constants (15,000 at the attach, 10,000 before the dial) are kept as they are.

*Result.* **PASS for a condition** when, in all its runs: the request reached P before `E`; the session
completed before `sessionBy`; the call verified; and `T_register + max(D_fin) ≤ 40,000` (an admissible call
exists under the derived thresholds). The gate **WX-2a passes when condition C passes**. If C fails and B
passes: **PASS, scoped to condition B** — the evidence and section 2 then state "measured up to 150 ms round
trip, unshaped; not shown to fit at 300 ms and 1 Mbit/s", and the restricted acceptance is limited to
deployments within B. If B fails: **FAIL** → the fallback of the requirements. **INCONCLUSIVE** when a real
operation of the table could not be performed (the facts listener, the signatures, the pin hash, the supervisor
start, the fsyncs, HTTPS through the relay) — it is then never reported as a pass. Evidence:
`evidence/worker-executor-wx2a.md`, with the stand-ins named as stand-ins.

#### WX-2b: the real path

The same timestamps, conditions, derived thresholds and result rule, measured in WET-16: the real front
(`grant-front.ts` behind the deployment's reverse-proxy configuration), the real worker service and its real
supervisor, the real requester transport, the three hops through the same shaping relay, the worker's and the
front's own log timestamps for the interval boundaries. Where a threshold derived here is larger than WX-2a's,
the larger one is the constant that ships; a condition that passed in WX-2a and fails here is withdrawn from the
supported scope. Required before restricted acceptance (with WX-3). The paid run (WET-17) records the same
intervals on the real network as a third data point, without changing constants downward. Evidence:
`evidence/worker-executor-wx2b.md`.

### WX-3: worker host [WX-3] — before a host advertises the capability

*Known before it is run (WX-1, on an Apple M4 Pro with 48 GB):* `executor-prove` reports about 1.07 GiB for the
proving key, takes 2.2–2.5 s, and the session about 0.2 s unshaped. A worker host needs that memory free beside
its other services; this experiment, on the host itself, is what decides — the number above is not a pass.

On the host, with its services running as in production, five times each, under `/usr/bin/time -v` (peak RSS,
wall time, CPU time), while sampling the other services' response time on their health endpoints:

1. **the session**: `delivery executor-session … --tls-mode proxy` against a local Verifier and the fixture
   provider (the WX-1 world on that host, or a recorded lab pair), with a response of near-maximum size;
2. **the proof**: `delivery executor-prove` on that session's output;
3. session followed by proof under the worker service's supervisor, as one call.

The run root is the host's **real size-capped filesystem** of 7.1 (the override absent; the service's startup
report showing the storage checks passed, and the memory a tmpfs run root can take counted in the peak). Also
recorded: the largest usage of the run root during 1–3 (sampled every 100 ms) and the bundle's size — to show
that real calls **fit** in `RUN_FS_BYTES_MAX`; these sizes are not what bounds storage, the filesystem is. Then
the supervisor's containment, the per-file limit, and the cleanup and storage cases of WET-8 and WET-9 on that
platform. **PASS**: peak memory of session and of proof each within the host's free memory with a stated margin;
no health check slower than a stated bound during either; every call completing with the run root's usage below
its size with a stated margin; containment, storage and cleanup cases green. Recorded with the capacity "one call
at a time". On the demo host this is a rollout step that needs the owner's go-ahead. Evidence:
`evidence/worker-executor-wx3-<host>.md`.

### WX-4: body privacy [WX-4, WM-7]

In the WX-1 world, with a marker string as the provider fixture's response body: after a verified proxy-mode
session, search **everything the Verifier and the Router received or wrote** for the marker and for its hex and
base64 forms — the Router's work directory for the purchase (record, verifier outputs), its journal, ledger,
diagnostics and child-process outputs (the Router test's `routerTexts(world)` surfaces), and the bytes the
Verifier exchanged with the provider and with the executor as captured by taps on both sides (the test file's
`startTap` on the provider side; a second tap between executor and Verifier). The provider-side bytes are TLS
ciphertext; the question is whether the Verifier's side ever holds the plaintext body or the keys to it.
Outcomes: **demonstrated** — the marker is absent from every surface, and the protocol's own description of what
the Verifier holds in proxy mode (from the published zkTLS source in the Router repository, cited by file and
line in the evidence) says it never has the session keys for the response body; **contrary** — the marker, or
key material sufficient to decrypt the body, is found on a Verifier-side surface; **inconclusive** — neither can
be established (for example the source analysis cannot be completed). Absence of the marker in files alone is
**inconclusive**, not demonstrated. The state is then set per WM-7. Evidence: `evidence/body-privacy-wx4.md`.

## 16. Files, for task splitting

**Superseded where they differ by [`worker-executor-tasks.md`](worker-executor-tasks.md)** (revision 5): that
document is the authority on which task owns which file and when it may start. In particular the blanket
sentence below ("start after … are merged") is replaced there by per-file ordering with an early first wave on
files no requester-executor task owns, and the new protocol pieces live in `execution-grant.ts` rather than in
`witness.ts` / `types.ts`. What follows is kept as the design's own map of parts to files.

Worker-executor tasks start after the requester-executor tasks **A1, B1, B2, B4, C1, C2 and C3** are merged (A1:
the protocol file this increment adds to; B1/B2: the front and stores it extends; B4: the deployment files; C1:
the supervisor and forwarder it reuses; C2/C3: the requester files it edits). The files below that those tasks,
and the later CZ1–CZ3, D1, E1–E3 and S, also own are marked ⚠: a worker-executor task touches such a file only
after the listed owner's merge, and where the owner is still in flight (CZ*, D1, E*, S) the edit is ordered
after it or handed to it. **Single owners inside this increment**: `packages/protocol/src/index.ts`,
`witness.ts` and `types.ts` (the protocol task — it also makes the additive transport extension of section 9 and
freezes `execution-grant.ts`, the internal store shapes of 5.1/5.3/7.3 and the vectors **before** any other task
starts); the toolkit's shared exports (`packages/toolkit/src/index.ts`, `pins.ts`) (one toolkit task); README,
`docs/**` and the toolkit README (one documentation task, last). No defect found in review requires a change to
the committed payer wire format or to the specified `startGated` / `startForwarder` interfaces.

| Part | Files |
|---|---|
| Protocol | new `packages/protocol/src/execution-grant.ts`; `packages/protocol/src/witness.ts` (the transport-kind union; acceptance / answer v2 builders next to v1) ; `packages/protocol/src/types.ts` ⚠ (non-claims, `BODY_PRIVACY_STATE`; after A2, CZ*); `packages/protocol/src/index.ts`; new `tests/execution-grant-protocol.test.ts`. *Amended 2026-12-06 (coordinator decision, accepted in review):* `types.ts` imports nothing from `execution-grant.ts` at run time (that import made a module-initialization cycle); `callNonClaims` / `taskNonClaims` take this mode's lines from the caller (`modeNonClaims`, `verdictNonClaims` in `agents/requester/src/verdict.ts`); the state, the three sentences and the witness line live in the leaf module `packages/protocol/src/body-privacy.ts` (no imports), which `types.ts` and `execution-grant.ts` both load; `execution-grant.ts` re-exports the state and its type and keeps `bodyPrivacySentence` (tasks 4A) |
| Witness | new `witness/src/grant-front.ts`, `witness/src/grant-store.ts`; `witness/src/gateway.ts` ⚠, `witness/src/verifier-front.ts` ⚠ (shared pipe code), `witness/src/session-store.ts` ⚠ (two internal fields), `witness/src/http.ts` ⚠, `witness/src/main.ts` ⚠ (all after B1, B2); `live/deploy/witness.Caddyfile` ⚠, env example ⚠, `live/DEPLOY.md` ⚠ (after B4); new `tests/witness/grant-*.test.ts` |
| Worker service | new `agents/worker-service/src/executor.ts`, `agents/worker-service/src/execution-store.ts`; `agents/worker-service/src/{service,mcp,config,main,store}.ts` (no requester-executor task owns these); `live/deploy/proof-of-call-worker*.env.example`; new `tests/worker-service/executor-*.test.ts` |
| Requester | new `agents/requester/src/transport-worker-executor.ts`; `agents/requester/src/hire.ts` ⚠, `plan-call.ts` ⚠, `verify.ts` ⚠, `verdict.ts` ⚠, `audit.ts` ⚠, `task-verdict.ts` ⚠, `transport-local.ts` ⚠ (after C1, C2, CZ1, CZ3); `agents/requester/src/child-runner.ts` ⚠ (S3; after C3); new `tests/requester-remote/worker-executor-*.test.ts` |
| Supervisor: one additive option | `packages/runtime/src/gated-supervise.mjs` ⚠ and `gated-exec.ts` ⚠ (C1's files): the optional `--fsize-kib` argument and `fileSizeLimitKiB` option of 7.1, with a test that the wrapper without them is unchanged — made by C1's owner, or by one worker-executor task after C1's merge; no other edit to these files |
| Reused, not edited | `agents/requester/src/forwarder.ts`, `packages/protocol/src/verifier-session.ts`, `agents/worker/src/**` |
| Toolkit, texts | `packages/toolkit/src/**` ⚠ (after C3, CZ1, CZ3), `agents/requester-mcp/src/core.ts` ⚠; `README.md` ⚠, `docs/**` ⚠, `packages/toolkit/README.md` ⚠ (after D1, S) |
| Tests, evidence | new `tests/integration/worker-executor-*.test.ts`; new `evidence/worker-executor-*.md`, `evidence/body-privacy-wx4.md` |

## 17. Decisions taken here, open questions, not verified

**Decisions where the requirements left room** (each can be overruled in review):

| # | Decision | Why |
|---|---|---|
| 1 | A new path family and versions for grants; the committed session contract untouched | WF-6; strict parsers |
| 2 | The front gets facts at the grantee's attach from the owner's credentials kept in memory since registration; a gateway restart in between costs the call | No Router change; the pattern exists (`gateway.ts:155`) |
| 3 | The worker makes exactly one attach attempt; no retry on attempt-neutral refusals | A conservative S1 policy (7.3): a bounded retry after a definite non-consuming refusal would be possible and is not built |
| 4 | Hand-over over the existing worker MCP channel, three new tools; the order goes only to the run directory | No new listener; the binary needs a file |
| 5 | One executor slot per worker service, held from reservation to the end of the admitted call | WW-8's one session and one proof |
| 6 | The supplied transcript carries `responseSha256`; the brain gets W's own copy only when it matches | WR-5; lets W detect that R verified a different response |
| 7 | The capability commitment names the binary's sha256 and the witness origin in the signed acceptance | WE-7; lets R refuse an unpinned binary before paying |
| 8 | `BODY_PRIVACY_STATE` is a release constant chosen by recorded evidence | WM-7, WD-7: one switch for every text |
| 9 | Restricted membership is the payer's; the grantee key has its own concurrency pool of 1 and its own rate and open-registration budgets, charged only after authentication (5.4) | WDD-9, WF-5 |
| 10 | Until S3, a root in this mode refuses sub-hires with the existing `hire_not_allowed` — *amended 2026-12-06 (coordinator decision, accepted in review):* the code `hire_not_allowed` is the existing one, the path is a new explicit branch of the worker-executor hire (14.2) | WN-4 |

**Questions of revision 1, as decided by the coordinator after review 1.**

1. *Gateway restart between registration and attach:* not survived in S1; the bounded paid loss is disclosed; R
   sends no re-registration after W has failed (5.2).
2. *One attach attempt:* kept, as a conservative S1 policy (7.3).
3. *Inline bundle:* kept; maximum-size tests through both returning tools, the client parser, the MCP framing and
   the reverse proxy (WET-1, WET-16).
4. *Worker bounds:* published as fixed, versioned constants (3.5, 7.1); not part of the acceptance.

**Cut from S1** (review 1): proof restart or resumption; re-registration after a failure; nested execution (S3);
any capability endpoint beyond the signed acceptance. **Not cut**: R's independent verification, the attribution
evidence, crash cleanup, the resource bounds, the experiment gates.

**Open.** One point for the requirements, see section 18: the split of gate WX-2 into WX-2a and WX-2b.

**Not verified.** WX-1…WX-4. That the Router's wire-test fixture process starts the facts listener when its
environment carries `ROUTER_PRIVATE_FACTS_PORT` (the wire test's `routerEnv` does not set it today; if it does
not, WX-2a is inconclusive). How the Router derives `credentialExpiresAt` from the provider's offer (hence the
effective expiry `E` in WX-2a). **Whether a real call fits in a 32 MiB run root**: the cap is enforced whatever
the answer, but if the binary needs more, calls fail `failed{storage}` — WX-1 and WX-3 record the sizes, and the
constant is raised (with the published maximum) if they require it; no measured size is used as a bound. That
`ulimit -f` is honoured for the binary on each platform, and how a size-limited disk image reports its total
size to `statfs` on macOS (WET-8 on each platform). That W's session payload bytes equal R's `response.bin`
(WX-1 records it). The MCP framing's and the reverse proxy's behaviour at 512 KiB responses (WET-16). **Read
for this revision** (`28b8280`): `witness/src/gateway.ts`, `verifier-front.ts`, `session-store.ts`, `store.ts` —
sections 3.3, 5.3 and 8.3 describe that code. **Still not committed in this worktree**, and therefore relied on
through their specified interfaces only (RE design and tasks, section 4A, task C1): `gated-supervise.mjs`,
`gated-exec.ts`, `forwarder.ts`. That an old worker's MCP schema rejects or ignores the `executor` member (either is handled; WET-13
shows which). The provider's behaviour for a credential presented outside the session. Everything listed as not
verified in the requirements and in the RE design.

## 18. Revisions 2 and 3: what changed, the requirement sentences affected, coverage

### 18.8 Amendments of 2026-12-06, second set (coordinator decisions, accepted in review; built in WR2, the statement fix, the body-privacy leaf module and WR3)

Each is marked in place "amended 2026-12-06 (coordinator decision, accepted in review)". Sources: the carry-overs
"From WR2", "From the statement fix", "From WD1", "The last body-privacy release blocker closed" and "From WR3" in
section 10 of the tasks document, checked against the code at the commit that holds them.

| Place | Change |
|---|---|
| **2**, "Where the purchase timeout is passed" | The timed path keeps the quote binding: the port refuses a changed quote, another request id, and a quote it did not issue or no longer remembers (`quote_not_issued_by_client`) before anything is sent; a worker-executor purchase uses a quote from the same port instance |
| **2**, "Where the purchase timeout is passed", line references | Refreshed to the code of 2026-12-06 (`router.ts:49`, `:194-213`, `:284-304`; `plan-call.ts:520`) |
| **2**, "Check right after the purchase answer" | The stop is the terminal purchase outcome `not_finalized`; a resume never finalizes |
| **3.5**, after the statement sentence | Two readers: the worker's strict `parseExecutionStateOutput`; the requester's `parseExecutionStateAnswer`, which reads a `bundle_ready` answer with an accepted bundle and an absent or malformed statement as the bundle without a statement (`ExecutionStatementDefect`); whole-document rules still refuse the answer |
| **3.5**, "Response size" | 512 KiB bounds the tool text on the worker and the HTTP body (then the tool text) on the requester; the largest bundle answer fits; the reverse proxy is WE2's to show |
| **8.1** | The bundle does not wait for the statement; the record holds the verified statement or the code of why none is kept, settled together by the answer whose bundle R stores, unchanged after the bundle is stored |
| **8.3** | Attribution also requires the payer's signature on the grant and a v2 acceptance for this witness origin signed by the pinned address; the reasons including `statement_malformed`; recomputed from the files on every saved verdict and in the audit |
| **8.4**, table and a new list | `planned` in `call.json` and on the reservation line, `callKindOf`; when an ending may be recorded; verification under the decision lock, `execution_not_requested` not an ending; attribution on the call rows of the task verdict, attributed only when the saved member, its three flags and the ledger agree, with the task row and the report naming the missing evidence differently; `statementRejected` in `execution.json` |
| **9**, the `hire.ts` bullet | Attribution placement; the hire flow as built: the mode fixed at creation, `mode_unavailable` for a mismatch, acceptance before spending and rechecked with its signature on every run, an ending claimed only once durable, an existing decision taken only through the validated reader |
| **10**, the rows of step 8 | A bundle refused at the answer level ends `no_bundle`; the row renamed "bundle valid, statement missing", now so in code; new rows for a malformed statement, a statement for another call, another bundle or acceptance, another signer, and a whole-document rule broken inside the statement |
| **12**, "Per hire" | A pointer to section 9's hire flow |
| **14.2** | Sub-hires are refused by an explicit branch of the worker-executor hire; `checkHire` is unreachable in this mode |
| **16**, the Protocol row | `types.ts` imports nothing from `execution-grant.ts`; the caller passes the mode's non-claim lines; the body-privacy state lives in the leaf module `body-privacy.ts` |
| **17**, decision 10 | The refusal code is the existing one, the path is new |

### 18.7 Amendments of 2026-12-06 (coordinator decisions, accepted in review; built in WK3)

| Place | Change |
|---|---|
| **3.4**, the `nonce` comment of `GranteeSessionRequest` and a new paragraph after it | The attach nonce is no longer "persisted before sending": W does not persist it. The durable `attach_sent` latch with the one-attempt, no-retry rule gives the at-most-one-attach property; after a crash W never re-sends |
| **7.1**, mechanism 1, the `run_fs_full` sentence | `run_fs_full` only when the runner itself observes ENOSPC or EDQUOT (its own write, or its probe block, in the owned call directory); low free space alone, or a binary failure without that observation, keeps the session's or proof's failure; it records an observed refusal, not the cause of the binary's failure |
| **7.4**, a new paragraph after the table (and a pointer to it in 7.1, mechanism 1) | Fail-closed exception: a run-root entry whose name the store cannot record (`validEntryName()` false) gets `run_root_unexpected_entry`, no quarantine record and no resolution key; it stays in place, readiness fails, `executor-resolve` cannot resolve it, and it is escalated to the owner |

### 18.6 After the review of revision 6 ([record](reviews/worker-executor-design-review6.md)): corrections

WX-1 and WX-2a are accepted there as PASS for the recorded scope. One MUST and three SHOULD, applied:

| Place | Change |
|---|---|
| **2, check table and constants table** | The reservation row refers to this kind's timeouts; two new constants `purchaseTimeoutMs` 30,000 and `finalizeTimeoutMs` 10,000; 35,000, 2,000 and 60,000 labelled "unmeasured policy bounds" |
| **2, new paragraphs** "Measured versus chosen" and "This kind's purchase and finalize timeouts, and the reservation arithmetic" | The shared 180,000 / 60,000 timeouts named; per-kind timeouts and exactly where they are passed (`RouterPort.privatePurchase`'s optional `executeTimeoutMs`, `finalizeOrder`'s optional `timeoutMs`; `packages/router-client` not edited); the check right after the purchase answer; the money outcome of each timeout; the arithmetic (43,998 ms needed, 60,000 kept); the boundary case |
| **2**, the scope paragraph and the 40 s paragraph | The pre-check is a coarse refusal heuristic, not certification; the time available is actual expiry minus current time, a floor at issue is not 40 s at R |
| **2**, the money table | Three rows: purchase timeout (`unknown`), too little lifetime at the purchase answer, finalize timeout |
| **9** | The per-kind timeouts and the early check, by reference to section 2 |
| **11.1 line 6** | The reviewer's sentence on requester-side and registration delays |
| **15**, "Recorded results" | Ten runs = observed maximum; the reservation step not timed; the three policy bounds named as unmeasured |

### 18.5 Revision 6: the complete list of changes since the approved revision 5

Forced by the recorded results of WX-1 and WX-2a (`evidence/worker-executor-wx1.md`,
`evidence/worker-executor-wx2a.md`). Nothing else was changed.

| Place | Change |
|---|---|
| Status line | Revision 6 awaits review; the WX-1 / WX-2a condition of approval is met by recorded evidence |
| **2, the check table** | The "provisional" column is the published one: `T_register` 32,000, `T_handover` 29,000, `T_admit` 27,000, `T_gate` 23,000 (were 30,000 / 25,000 / 20,000 / 10,000). **Two new checks before any payment**: the network pre-check in `reserve` (round trips ≤ 2,000 ms) and the credential floor on the quote (`private.policy.minCredentialLifetimeMs ≥ 35,000`) |
| **2, after the table** (replaces the paragraph about the provisional column) | "The published threshold set": one set, condition C's, with `R_dial` 24,000 and `R_att` 25,000 carried upstream, and the `condition` string. "The supported network scope, and who can know it": RTT ≤ 300 ms, ≥ 1 Mbit/s per direction, a small GET; what R, W and the time checks can and cannot know. "The 40 s minimum credential lifetime": workable; the mode requires a floor of 35,000 and refuses before signing below it; R cannot see the offer's lifetime before paying. "What each miss costs": the money table |
| **3.2** | `finalOrderSha256` defined exactly: `canonicalFinalOrder(input, mode).sha256` — the committed definition and function; who computes it from which input in which mode; R sends W the canonical bytes; W checks with `"exact"` and writes the canonical bytes as its order file; `handoverSha256` and `parseExecuteCallInput` unchanged in shape |
| **7.1** | The observed run-directory size (about 90 KB); 32 MiB stays |
| **7.2, last paragraph** | The sentence relying on the Verifier to bind a substituted target is replaced: the protection is W's acceptance-bound target check and R's verification of the bundle against the purchase |
| **7.3 steps 2, 8, 9** | Forwarder before supervisor; cleanup names `executor/private/secret.json` (`payload_hex`: the response plaintext) and the files beside it; the response text comes from that field, read before cleanup |
| **9** | The transport's network pre-check in `reserve`; the credential-floor check in `plan-call.ts` for this kind only |
| **11.1 line 6; 11.3 worker instructions** | The measured network scope and what follows outside it; the worker promises no network quality |
| **13, WET-9, WET-10** | "No plaintext left" names the files and searches the marker hex-encoded too |
| **15** | New subsection "Recorded results": WX-1 PASS and WX-2a PASS (dates, harness sha256, binary), what each established, the deviations the evidence lists, what was not shown, WX-2b still required. WX-1's negative control (i) annotated. WX-3: the proof's 1.07 GiB noted; WX-3 stays the host gate |

Not changed: the wire shapes of 3.1–3.6, the recursion of section 2 and its check points, the inherited front
constants (15,000 / 10,000), storage, recovery, the experiments' procedures.

### 18.4 Revision 5: the complete list of changes since the approved revision 4 (`5014229`)

One correction — the accepted task binds each API's target — and one cross-reference. Nothing else was changed.

| Place | Change |
|---|---|
| Status line | States that revision 4 is the approved one and revision 5 awaits re-confirmation |
| 3.5, "Acceptance v2" | The acceptance has three added lines, not two: `targets sha256` is new; its `task sha256` line is the digest of the v2 task body; R additionally requires both digests to equal its own |
| **3.6 (new)** | Task body v2 for worker-executor hires only: shape, strict parser, canonical text, the two digests, `accept_task`'s input, persistence by W, production by R, the disclosure consequence, vectors |
| 7.2 step 9 | The order is compared with the **accepted** target of the brain's requested API id; the hand-over's `target` is never the basis of the check |
| 11.1 line 5; 11.3 worker instructions | One sentence each: the worker is told the Provider host and path of each API of the task at acceptance |
| 13, WET-1, WET-7, WET-13 | Vectors of 3.6; substitution of order and `target` together; an old worker given a v2 body |
| 14.2 | A sub-worker's task body is v2 as well (S3) |
| 16, first paragraph | The tasks document supersedes this section's ordering where they differ |
| 3.6, the type's name (after tasks review 2) | **A naming edit only**: the target type is called `AcceptedApiTarget`, because `ApiTarget` already exists in `packages/protocol/src/types.ts`. No field, rule or text changed |

Not changed: v1 `TaskBody`, the v1 acceptance, the other two modes, the grant, the witness, the wire contract of
3.1–3.4, the tool shapes of 3.5 (`ExecuteCallInput.target` stays), storage, recovery, thresholds, experiments.

### 18.0 Review 2, finding by finding (revision 3)

| # | Finding | Where it is applied |
|---|---|---|
| 1 MUST | Storage maximum not enforced | 7.1: a size-capped run-root filesystem is **required** and checked at start and before each reservation (else the executor is not enabled); per-file limit as an additive supervisor option; polling as early termination only; the data directory by accounting with stated headroom; the local override publishes no maximum and runs only on loopback; no network limit or measured size is called a bound. 7.3 step 6 (the service copies the bundle out). WET-8. Section 16 (the supervisor option) |
| 2 MUST | `attachedAtMs` claims more than B1 records | 3.3 (B1's semantics stated exactly, and what it does not show), 5.3 G12, 8.3 (the grantee attachment predicate, satisfied by that evidence; no new field), 11 (texts say "authenticated and connected"), WET-2, WET-3, WET-11 (post-dial / pre-`101`, client gone during the dial, both winners) |
| 3 MUST | Collection can override containment | 7.1 (collector acts only on `cleanup: "done"`; expiry ends access only; quarantine record kept and accounted; `executor-resolve`), 7.3 step 8 (slot released only after confirmed termination and removal), 7.4 (fixed startup order), WET-9 |
| 4 MUST | Thresholds do not preserve downstream minimums; harness omits writes | Section 2 (six check points, contiguous intervals `a`–`f`, recursive definition with the inherited floors), 7.3 step 5 (W's durable `attached` and gate-state writes), 15 WX-2a (the added-operations list; the steps re-cut at the check points; recursive derivation) |
| 5 SHOULD | Retention deadlines and expiry answers | 3.5 (expiry rows; "expiry is logical"; reservation records), 7.1 (access by clock at the request; deletion within `DELETION_GRACE_MS`; one reservation per seq after collection), 7.2 step 3, WET-8 |
| Review 3, MUST | Startup storage check rejected the directories recovery must clean ([review 3](reviews/worker-executor-design-review3.md)) | 7.1 (filesystem checks cover identity, cap and accessibility only, never contents), 7.4 (reconciliation runs whatever those checks answered; owned residue cleaned; unexpected entries quarantined; readiness evaluated after reconciliation), 7.5 (hard switch), WET-8 (unexpected contents versus recoverable residue), WET-9 (recovery to readiness on the capped filesystem, and with the switch off) |
| B1 | Compatibility with the committed front | 5.3 ("Built on the committed B1 code": the Wave 2 carry-overs adopted; record parser extension; no second facts read before the dial), section 17 (stale statements removed) |
| 18.2 | Requirements amendment | recorded as accepted |

### 18.1 Review 1, finding by finding

| # | Finding | Where it is applied |
|---|---|---|
| 1 MUST | Grantee authentication after purchase-state disclosure | 3.4 (two answer classes; one `404` for every registration-dependent failure; `grantee_mismatch` removed), 5.3 (G4 before any facts or record read), WET-3 (byte-for-byte comparison, completed purchases, restart) |
| 2 MUST | Grant view cannot represent every winner | 3.3 (`claim.path`, the session's own grant binding, `attachedAtMs` only after the dial), 5.3 (G11 fields), 8.3 (b), WET-2, WET-11 |
| 3 MUST | Identical replay checked too late | 6, 7.2 (replay lookup is step 3, before every admission check), 3.5 table, WET-8 |
| 4 MUST | Terminal-state crash windows leave plaintext | 7.3 (`cleanup` obligation from the first record; steps 7–8), 7.4 (every record and every run directory reconciled; quarantine), WET-9, WET-10 |
| 5 MUST | Proof restart contradicts WW-9 / WU-2 | 7.3 (one proof attempt), 7.4 (a durably complete bundle is recovered; otherwise failed; the time bound is never reset), section 10, WET-9 |
| 6 MUST | Storage and retention bounds not enforceable | 7.1 (bounds table, reservation of the budget, run-directory stop, finite `recordRetainUntilMs`, collector, temporary files), 3.5 (`recordRetainUntilMs`), WET-8 |
| 7 MUST | WX-2 can pass without the margin | Section 2 (thresholds = sums of downstream work), 15 (WX-2a harness with the real operations, effective minimum expiry, INCONCLUSIVE rule, scoped result; WX-2b on the real path) |
| 8 SHOULD | R's reservation and deadline rechecks | Section 2 (three R-side rows), 4, 9 (`reserve` reads the witness description; recheck before the latch), WET-8, WET-13 |
| 9 SHOULD | Per-key / per-payer limits | 5.1 step 4a, 5.3 G4a/G10, 5.4 (values, charge and release points), WET-5 |
| 10 SHOULD | Worker wire contract | 3.5 (refusal envelope, case table, statement rule, response limit for both tools, raw-byte `responseSha256`, published bounds), WET-1, WET-16 |
| 11 SHOULD | WX-1 / WX-3 claims | 15: WX-1 reports supplied secrets and shows the commands need no others, claims no isolation; WX-3 measures session and proof on the host |
| 12 SHOULD | Policy versus impossibility | 5.2, 7.3, section 17 |
| 13 NIT | Modes; test id prefix | 6, 7.3 (`0700` / `0600`), 13 |
| Coverage | Weak or missing items | WF-4 (3.3, WET-2); WW-2, WW-3 (6, WET-7); WW-6 (3.5); WR-1, WM-4, WT-7 (9, WET-12); WR-5 (3.5 vectors); WD (WET-14 extended); WC-1 (WET-18); WT-4 (7.2 step 9, WET-7); WT-10 (WET-2); WA-9 (WET-21); WA-12 (18.3); WO-1 (5.3, WET-3); WO-4 (7.5, WET-6); WU (WET-20 and its table); WN-4 (WET-19); audit revalidation (8.4); uncertain attach (8.1, section 10) |
| Ownership | Dependency sentence, single owners, transport boundary | 16, 9 |

### 18.2 The WX-2 split in the requirements — accepted

**Accepted, not pending**: the coordinator has made this amendment in `worker-executor-requirements.md`
(sections 7 and 8), and review 2 judged it consistent. The sentences it concerned, for the record:

1. Section 7, the sentence "Design drafting may proceed alongside these experiments; approval requires recorded
   passes for WX-1 and WX-2 for the intended deployment scope." → "… for WX-1 and **WX-2a** …; **WX-2b is
   required before restricted acceptance**."
2. Section 7, row WX-2, the experiment cell beginning "End to end with realistic network distance between R, W
   and the witness" → two parts: WX-2a, a conservative harness performing the real path's operations with the
   real primitives, against the minimum credential lifetime; WX-2b, the same measurement end to end on the real
   path. Its pass cell gains "each threshold covers the measured sum of the work after it, and holds only for
   the measured network condition".
3. Section 8, row S1, "Locally accepted: WA-1…WA-7 and WA-12 for S1, gates WX-1 and WX-2" → "gates WX-1, WX-2a
   and WX-2b".
4. Section 8, the never-cut list, "the gates WX-1 and WX-2 before design approval" → "the gates WX-1 and WX-2a
   before design approval, WX-2b before restricted acceptance".

WO-2 ("restricted acceptance needs WX-1…WX-3") stays true if WX-2 there means both parts. One further point,
not a contradiction but a narrowing the coordinator decided: WW-9 is implemented without any proof resumption;
no sentence needs to change for that.

### 18.3 Coverage [WA-12]

| Requirements | Design | Tests / experiments |
|---|---|---|
| WU-1…WU-3 | reuse stated per section; 7.4 (no carried-over retry) | WET-20 and its table, WET-15 |
| WM-1…WM-7 | 1, 3–5, 8, 11, 12 | WET-3, WET-10…WET-14; WM-4: WET-12; WM-7: WX-4 |
| WG-1…WG-6 | 3.2, 3.3, 4, 5.1 | WET-1, WET-2, WET-4 |
| WF-1…WF-7 | 3.1, 3.3, 3.4, 5.3–5.5 | WET-1…WET-6, WET-15 |
| WW-1…WW-11 | 3.5, 6, 7 | WET-1, WET-7…WET-10, WET-13; WW-11: WX-3 |
| WR-1…WR-8 | 2, 4, 8, 9 | WET-8, WET-11…WET-13, WET-16; WR-6: WX-2a, WX-2b |
| WN-4 (S1); WN-1…WN-3 (S3) | 14.2 | WET-19; S3's tests with S3 |
| WC-1…WC-3; WC-4 (S2) | 12; 14.1 | WET-13, WET-18; S2's combination table |
| WO-1…WO-4 | 5.3, 5.5, 7.5, 12 | WET-3, WET-6, WET-16, WET-17; WO-3: WX-3 |
| WD-1…WD-7 | 11 | WET-14, WET-17, WET-21 |
| WT-1…WT-10 | 3–8, 10 | WET-2…WET-5, WET-7, WET-10…WET-13 |
| WS-1…WS-5; WS-6 (later stage) | 4, 6–8 | WET-7…WET-10, WET-12 |
| WA-1…WA-9, WA-12 | 13 | WET-1…WET-21; this table |
| WX-1…WX-4 | 15 | the evidence files; none has a recorded pass yet |
