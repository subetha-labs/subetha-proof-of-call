# Worker-executor mode: requirements

Status: **Phase 1: requirements. Revision 3, for its independent re-review. Gate: independent review; no owner
confirmation between phases (owner instruction, 2026-12-05).** Revision 2 applied review 1
([`reviews/worker-executor-requirements-review1.md`](reviews/worker-executor-requirements-review1.md):
REQUEST_CHANGES, 6 MUST and 4 SHOULD) and the coordinator's decisions on WE-1…WE-8; revision 3 applies review 2
([`reviews/worker-executor-requirements-review2.md`](reviews/worker-executor-requirements-review2.md):
REQUEST_CHANGES, 3 MUST and 3 SHOULD) — section 12.
Design and tasks do not exist yet and are not part of this document. 2026-12-05. Nothing here is built, deployed or
enabled.

This increment builds on the requester-executor increment and only adds to it:
[`requester-executor-requirements.md`](requester-executor-requirements.md) ("RE requirements"; its ids M-, F-, E-,
C-, O-, D-, T-, A-, Z- are cited as written there), [`requester-executor-design.md`](requester-executor-design.md)
("RE design"). Ids G-, K-, X-, Q-, N- refer to [`witness-requirements.md`](witness-requirements.md); DB-, DH- to
[`delegated-d.md`](delegated-d.md). New ids in this document start with **W**. This document says **what must
hold**; routes, formats, processes and files are the design's.

Owner decision (2026-12-05): the form in which **the hired worker itself runs the zkTLS session and produces the
proof** is in scope, so that a requester who does not trust the worker can verify that the designated provider was
really called under the purchase it paid. It is what the RE requirements call the next increment (their RD-1,
sections 6 and 11).

## 0. Summary for the owner

- **What changes for the user.** A third mode. The requester still pays every call with its own key under its own
  budget. But the worker it hired makes the paid API call itself and produces the proof; the requester checks the
  proof before it accepts anything the worker says about that call.
- **What the requester can then verify.** That a response came from the designated provider, for the designated
  request, under the purchase the requester paid. Separately, and only when three further records agree, that the
  session was opened with the key the worker's name resolved to. **The proof itself does not identify the worker**,
  and nothing shows which person or machine held that key, or how the worker used the response beyond the existing
  quote matching.
- **What SubEtha sees.** As in requester-executor mode: the request, including the payment header, the status line
  and the receipt header, payer, amounts, sizes, timing — and the worker's network address for the session. By
  design, not the response body through the execution protocol — **but that has not been demonstrated yet, and
  until it is, the owner's requirement "SubEtha must not see the response body" is not marked met and no product
  text states it, for this mode or for requester-executor.** If SubEtha operates the worker, SubEtha sees the
  response as the worker; showing that it does not needs a worker someone else operates.
- **What the worker now holds.** For one call: the single-use payment credential for the provider, and the response
  in plaintext before the requester has it. Until now a worker could never hold a payment credential.
- **What a dishonest worker can do, and the limits.** Not make the call, use the credential elsewhere at the same
  provider, leak it, or keep the proof. Each such call costs the requester at most that call's price, which its
  budget had already counted as spent; over a task the worker can waste up to the whole remaining budget of the
  mandate, one approved call at a time, as it already can today by asking for useless calls. Sharing the response
  is a loss the price does not measure.
- **What it costs the worker's host.** The proof: about 4.2 s and 1.5 GiB on an Apple-silicon Mac (measured); the
  demo host's capacity is not measured and must be before the mode is offered there.
- **No silent fallback.** A worker that cannot run the proof is recognized before anything is paid; nothing
  switches mode on its own.
- **Order of work.** First one worker, one call at a time, paid in USDC, in restricted testnet acceptance; then
  zUSDC in this mode; then nested hires (the first to go if something must be cut).
- **Default once public** (decided, section 9): setup proposes this mode for new hires when the worker supports it,
  with its disclosures acknowledged; existing configurations are kept.

## 1. What changes, in one paragraph

Today, in both existing modes, the worker only names an API id; the requester R buys the call and either SubEtha's
executor (witness-executor) or R's own machine (requester-executor) runs the TLS session and the proof. In
**worker-executor mode** R first obtains from the worker W a short reservation of W's executor for the call; then R
quotes, checks its mandate, reserves, signs and purchases exactly as today, and builds the final order itself.
Then, instead of running the session, R does two things for that one purchase: it **registers** with the witness an
**execution grant** — a statement signed by the purchase's payer that names the purchase, W's signing key (the
address W's ENS name resolved to at hire) and an expiry — and it hands W the final order (which contains the
single-use upstream payment credential) and the grant. W runs the unchanged `delivery` binary on its own host,
attaches to the purchase's Verifier through the existing Verifier front, authenticated by the registered grant and
its own signature, makes the call, produces the proof bundle and returns it to R with a signed statement. R
verifies exactly as in requester-executor mode — the Router's attestation of those bundle bytes, the proof, and
decryption with R's own per-order key — before it treats the call as verified and before it accepts W's answer
about it. **W reads the response in plaintext. R obtains the response by decrypting the bundle. Request plaintext,
including the payment header, remains available on the witness host.**

**Body privacy** is this document's name for the property "SubEtha's Verifier and front do not obtain the response
body through the execution protocol". It is what the owner requires (WDD-2) and what the design intends, in this
mode as in requester-executor. **Its status is: intended, not demonstrated** (gate WX-4). Wherever this document
describes who sees the response, it describes the intended design; what may be *stated* to a user, and when the
requirement counts as met, is WM-7.

What exists and is relied on (read in the code at `deac26f`): the hire flow is R-initiated MCP — `accept_task`,
`next_action`, `supply_result`, `get_result` (`agents/worker-service/src/mcp.ts:66-121`); W names only an API id; the
worker service refuses to start with anything that looks like a Router, payment or funding credential in its
environment and tells clients it "never pays and holds no payment credential"
(`agents/worker-service/src/config.ts:5-7`, `:63-67`, `:89`; `mcp.ts:21`); it bounds open tasks, not executor work
(`agents/worker-service/src/service.ts`); a worker-side routine that runs `executor-session` and `executor-prove`
from a handed-over final order exists for the local flow and removes the order afterwards
(`agents/worker/src/work.ts:150-224`); child hires run through the same planning and verification under a child
task id (`agents/requester/src/child-runner.ts`); the session view's parser accepts exactly its known keys
(`packages/protocol/src/verifier-session.ts`).

## 2. Roles and data

Roles as the RE requirements' section 2. Changed cells, against requester-executor mode, in **bold**.

| Role | Holds — requester-executor | Holds — worker-executor |
|---|---|---|
| R | Funding key; per-order delivery secret; `ownerKey`; the released header and final order; ledger; TLS client state and session plaintext during the call | Funding key; per-order delivery secret; `ownerKey`; the released header and final order; ledger. **No TLS client state; no session plaintext; the response only after it decrypts the returned bundle** |
| W | Its identity key; the response text R supplies after verification | Its identity key; **for one call: the final order with the upstream payment credential, the execution grant, the TLS client state, the response in plaintext, the proof witness; it produces the bundle** |
| S-Router, S-Verifier | As RE | Unchanged |
| S-Executor | Not used | Not used |
| S-Front | A session record; transient access to the relayed stream | The same; **plus the registered grant, and in the record the key that attached** |
| P | As today | Unchanged |

| Data, per call | witness-executor | requester-executor | worker-executor |
|---|---|---|---|
| Request line, `Host`, payment header | R, S-Router, S-Executor, S-Verifier, P | R, S-Router, S-Verifier (S-Front relays), P | R, **W**, S-Router, S-Verifier (S-Front relays), P |
| Status line, receipt header | R, S-Executor, S-Verifier, P | R, S-Verifier, P | **W**, R (from the bundle), S-Verifier, P |
| Response body in plaintext, during the call | R, S-Executor, P | R, P | **W** (and whoever operates W, and W's model provider if the model is given it), P; not R until it decrypts; S-Verifier and S-Front: not by design (body privacy: intended, not demonstrated, WX-4) |
| Response after the call | R; W once R supplies it | The same | W already has it; R by decrypting the bundle with its own key. **SubEtha learns it if it operates W or P** |
| Bundle (ciphertext to R's key + proof) | S-Executor produces it | R produces it | **W produces it; W can withhold it** |
| Who connects to the witness for the session | — (same host) | R | **W** (SubEtha sees W's network address for the session; R's for the registration) |
| Who the provider sees connecting | SubEtha | SubEtha | SubEtha |
| Payer, amounts, payment ids, on-chain payment | S; public on chain | The same | The same |

## 3. Requirements

"Must" unless marked *(cut-able)*. Section 8 gives the order in which the parts are built.

### 3.1 What is reused unchanged, and what must change (WU)

| Id | Requirement |
|---|---|
| WU-1 | **Reused unchanged from the requester-executor increment:** the purchase flow up to and including the final order (quote, mandate check, ledger reservation before signing, signing by R, no automatic repurchase); one claim per purchase and its exclusion with witness executions (M-3); the front's stream, limits, records, failure and recovery rules (F-3…F-7, F-9, T-5…T-7, T-15, T-16); the facts-only Verifier address (F-3); the retention rule for what R holds (E-6 as far as it applies to R); the audit (E-8); the stages of availability and their wording (O-5, D-5); no downgrade without consent (C-1, C-2); the inbound asset choice and everything of Z-1…Z-16; testnets only (O-6); the published `delivery` binary, unchanged (M-6). |
| WU-2 | **Reused on another machine, with its own rules where they differ:** what binds whoever runs the binary — the binary check, the launch rules, no kept output (E-3); process containment (E-5); the loopback-only endpoint (E-2); what a successful session is (E-10) — applies to **the worker service on W's host** (WW-5). The requester's retry and restart rules (E-4) and its plaintext-retention rule (E-6) do **not** carry over as written: W's are WW-9 and WW-7. |
| WU-3 | **Must change:** who may attach to a purchase's Verifier (F-2: today only the payer's own signature; now also a worker under a registered execution grant, WG-, WF-); R's verification input (E-7: R now attests bundle bytes that W produced, WR-3); the worker protocol (K-1: new exchanges; K-2 / K-3: a signed capability; K-6: an outcome-only supplied transcript; K-7: one payment credential, WW-); G-1 and RE M-1 (they keep holding in the two existing modes, WM-1); G-5 as far as the worker is concerned (W now opens a connection to the witness, WW-2; R still opens none it did not before); X-5's property that the worker cannot withhold the bundle (lost in this mode, WM-4); the session record's content, under a compatibility rule (WF-6); the texts the worker service and the product state (WD-). The Router does not change. |

### 3.2 Mode and trust (WM)

| Id | Requirement |
|---|---|
| WM-1 | The mode is named **`worker-executor`**. The two existing modes keep their names, their rules and their records. G-1, K-7 and RE M-1 hold unchanged in those two modes; in `worker-executor` they are replaced exactly by WM-2…WM-5 and nothing wider. |
| WM-2 | **R remains the payer and the budget authority.** Every purchase is quoted, checked against the mandate (and every ancestor's budget, DB-2), reserved and signed by R's policy signer with R's funding key, as today (G-2). W never holds a funding key, a Router access credential, the purchase's `ownerKey` or a per-order delivery secret. Nothing an LLM produces is ever a signature: W's identity key is used by the worker service's code, for the fixed texts of this protocol only. *(Giving W the `ownerKey` would be a revision of this requirement, not an implementation choice.)* |
| WM-3 | **No substituted request is ever accepted.** The final order is built by R alone, from the API the mandate allows. A session for another host, path or method is not accepted by the Verifier for that purchase, and a bundle that does not prove the order R built is not verified by R (G-3: W supplies no target, amount, header or deadline that R or the witness acts on). What W does with the credential outside the session is not preventable and is section 4.3's subject. |
| WM-4 | **Loss bounds, stated exactly.** *Per call:* when W does not run the session, withholds the bundle, uses the credential outside the session or passes it on, R loses **at most that call's total (upstream price plus fee), already reserved in R's ledger before signing**; the call ends paid and not verified, is never bought again automatically (Q-1) and is never executed in another mode (C-2). *In aggregate:* a worker can cause this for every call R approves, so the loss over a task is bounded by the task's mandate and, in a nested hire, by every ancestor's remaining budget (DB-3) — the same ceiling that already bounds useless calls today. *Not bounded by the price:* the confidentiality of a response W shares (WD-2). The Router loses nothing beyond the credential it issued against R's settled payment. All of this is disclosed before signing (WD-1). |
| WM-5 | **One claim per purchase, one executor per purchase.** The witness enforces that a purchase is executed by at most one of: a witness execution, a session attached by the payer, or a session attached under its registered grant (extends M-3). An honest requester additionally issues **at most one execution grant per purchase**, to exactly one key, and never runs the session itself for a purchase it has granted (WR-2); the witness does not rely on that honesty (WF-3). |
| WM-6 | **Two predicates, never merged** (extends G-4). **Call verified** := the Router attests exactly the returned bundle bytes for this purchase as delivered; R's own binary verifies the proof against the order R built; R decrypts the response with its own key (WR-3). **Worker attributed** := the call is verified **and all three** of: (a) the grant R recorded names the address pinned for this hire and this purchase; (b) the witness's session record for this purchase, read by R with its own authentication, states that the session was attached under that grant by that address; (c) W's execution statement (WW-6) verifies against that address and names the sha256 of exactly the bundle bytes R verified. Attribution requires verification; verification never requires attribution. Each is recorded with the evidence it rests on; a missing or mismatching (a), (b) or (c) is recorded as "not attributed" with which one failed. |

| WM-7 | **Body privacy is a required property with a status, not a wording choice.** The protocol part of the owner's requirement (WDD-2) is met only when gate WX-4 has a recorded pass. Three states: **demonstrated** — the protocol part of the requirement is met (a given run satisfies WDD-2 as a whole only under WA-9, with a worker SubEtha does not operate) and the body-privacy statement of WD-1 may be made; **inconclusive** — the requirement is **not marked met**, no text states body privacy for this mode or for requester-executor, and the increment is not released or described as satisfying WDD-2 (it may still be built, tested and run in restricted acceptance, labelled so); **contrary evidence** (the Verifier or the front is shown to obtain the response body) — a failure of a mandatory property: nothing of this mode becomes publicly available, and it requires either a correction that is then demonstrated or an explicit scope revision by the owner. Withdrawing the claim is required in the last two states and is never sufficient to satisfy WDD-2. |

### 3.3 The execution grant and its registration (WG)

"Execution grant" is the name of the signed object. The word "delegate" is not used for it or for anything in the
product; the verb for what the user does stays "hire".

| Id | Requirement |
|---|---|
| WG-1 | An execution grant is a statement **signed by the purchase's recorded inbound payer** (R's funding key — the key X-2 already relies on) that binds: the witness origin; the payment id; the order id; the intent digest; the final-order digest; **the grantee: one address — the signing address W's ENS name resolved to in this hire's pinned snapshot (N-3)**; a nonce; and an expiry. R builds it from its own records only. It cannot be confused with a payment authorization, an execution request (7.3) or a payer's own session request, and none of those can serve as a grant. |
| WG-2 | A grant authorizes **exactly one thing**: attaching one session to that one purchase's Verifier, by a caller that proves control of the grantee key, before the expiry. It conveys no ability to pay, quote, purchase, read or change R's records, read the purchase at the Router, or act on any other purchase. A grant presented with any other key attaches nothing. |
| WG-3 | The expiry is short and bounded by the purchase: never later than the purchase's session deadline, and never later than what the payment credential's remaining lifetime allows. An expired grant attaches nothing. |
| WG-4 | **Registration by R, before hand-over.** R registers the grant with the witness itself, authenticated as the purchase's owner exactly as X-2 requires of an execution request (the Router principal and the purchase's `ownerKey`, validated by the Router's own purchase read; the payer's signature — here the grant's). The witness checks, at registration, every bound field of the grant against the purchase's own state as it knows it (payment id, order id, intent digest, the final-order digest it derives itself; fail closed) and that the purchase is executable. Only a registered grant can be attached under. W is never given, and never needs, any credential of R's. |
| WG-5 | **Registration is not the claim.** Registering consumes nothing: no Verifier accept, no session capacity, and not the purchase's one claim — a purchase with a registered grant that is never attached under can still not be executed twice, and until an attach its state is "registered", not "claimed". The claim is made only by the attach (WF-3). |
| WG-6 | **At most one registered grant per purchase; creation and retrieval are different things.** *Creation* — the first registration of a grant for a purchase — is refused when the purchase already has a different registered grant, a claim or an execution, or when the grant has expired. *Retrieval* — an authenticated replay of the **identical** grant for a purchase that has that registration — always returns the existing registration's identity and its **current status** (registered; attached, with how the session ended; lapsed), in every later state of the purchase, including after an attach and after the grant's expiry. Retrieval renews no authority, extends no expiry, consumes no capacity, and never turns a lapsed registration back into a usable one. So R may retry after a lost answer or a restart and always learns the truth. A registration lapses with the grant's expiry and is then unusable; it is kept as a record. **What the witness keeps** for a registration is the grant's bound fields, its digest, the grantee address and the validation result; the grant's signature is checked when presented and is not stored (F-7). R keeps its own signed grant (text, signature, grantee, expiry), recorded durably **before** registering, and records each answer. |

### 3.4 Verifier front (WF)

| Id | Requirement |
|---|---|
| WF-1 | The front admits a grantee attach only when **all** of these hold, before any byte reaches the Verifier and before its accept is consumed (extends F-2): a grant is registered for the purchase and has not expired; the attach presents that same grant; the attach is signed by the grantee key over a request that names the same purchase and a fresh expiry; the purchase is still executable and its deadlines hold. Possession of the grant without the grantee key attaches nothing; the grantee key without a registered grant attaches nothing. |
| WF-2 | Unknown and unauthorized purchases stay indistinguishable to a grantee as they are to anyone (X-2). **A valid grantee of one purchase attaching to another payer's purchase, or to another purchase of the same payer, is refused like a stranger** (extends T-2) and learns nothing about it. |
| WF-3 | A grantee attach consumes the purchase's one claim exactly as a payer attach does (F-4, M-3): durable before the dial, re-checked after it is durable, never released. Of a payer attach, a grantee attach and a witness execution for the same purchase at most one succeeds, whatever R or W send — including a payer who signs two grants or attaches after granting. |
| WF-4 | **The session record names what attached**: the payer, or the grant and the grantee address. **R, as the purchase's owner, can read that record** (the existing authenticated read, F-1) whether or not W ever reports back — it is evidence (b) of WM-6 and it is how R learns how a session ended when W is silent. A grantee cannot read any record with its grant. |
| WF-5 | **Bounded consumption, not isolation.** Every limit of F-6 applies to registrations and grantee attaches, counted against the attaching address, the grantee key **and** the purchase's payer. This bounds what each party can consume: a requester's concurrent sessions are bounded by its payer limit however many workers it hires; one worker key's by its own limit. It does **not** guarantee availability: a worker can hold a granted session open until the purchase's session deadline, occupying one of its payer's places and one of the witness's total; several permitted payers can fill the total. That availability loss is bounded by the published capacities and deadlines, and capacity is returned on every exit (F-6). |
| WF-6 | **Compatibility of the record and the description.** The requester-executor increment's clients read the session view strictly and reject keys they do not know. So the attaching-key information is not added to the view those clients receive for payer-attached sessions; it is carried under an explicit version that only a client asking for it receives. A requester-executor client and a worker-executor client each keep getting exactly the contract they were built against. The witness's public description says whether it accepts registrations and grantee attaches (the mode's availability and stage), in the scheme of F-8 and O-5; a toolkit released before this increment keeps reading it. |
| WF-7 | Restricted acceptance (O-5) is decided by the **payer** of the purchase, as today; a grantee needs no listing of its own. |

### 3.5 Worker (WW)

| Id | Requirement |
|---|---|
| WW-1 | **Capability is a signed commitment made before anything is paid.** In a hire in this mode, W's signed acceptance states the mode and that W can execute. It is a commitment, not a proof of capacity and not a reservation (WW-8). R classifies a worker as unable **locally**: an acceptance that lacks the signed capability, carries an unknown version, or does not verify means "cannot execute" — R ends the hire with nothing quoted or paid, and neither side switches mode (C-1, C-2). A new worker that cannot execute also refuses explicitly (`mode_unavailable`). |
| WW-2 | **K-1 extended, R-initiated as before:** per call R asks W for an executor reservation, hands W the final order and the grant, and later collects the bundle and W's signed statement. W never calls R. **W opens connections only to witness origins on its operator's configured allow-list** (and to its model provider, as today), and only to attach under a grant it has validated. This is the one change to G-5: W, not R, initiates the connection to the witness for the session. |
| WW-3 | **K-7 replaced in this mode by:** W holds its identity key and, per call, one final order (with one single-use upstream payment credential) and one grant. It holds no Router credential, no funding key, no `ownerKey` and no delivery-decryption secret; the service keeps refusing to start when its environment contains anything that looks like one of those. As safeguards of the supplied worker service (section 4.2): the credential is never logged, never put in a model's context, never passed anywhere but into the binary; the order is removed from W's host when the call ends, on success, failure and restart. |
| WW-4 | **Validation before launch.** W starts the binary only after it has checked, itself: the hand-over belongs to a task it accepted in this mode, to the call (seq and API) it asked for, and to a live, unconsumed reservation (WW-8; an identical replay of an already admitted hand-over launches nothing and is answered from the record); the grant's signer is the requester named in the hire, its grantee is W's own key, and it has not expired; the final order's digest equals the grant's; the order's target is the API of that call as the task described it to W as far as W can tell; the witness origin is on the allow-list. Anything else is refused with a fixed reason and nothing is launched or connected. |
| WW-5 | **The supplied worker service runs the binary under the rules of E-2, E-3, E-5, E-10:** the binary's sha256 checked against the published pin before every call; started with an argument vector, a minimal environment, no kept output, core dumps off; under a supervisor that cannot outlive the service unnoticed; a loopback-only endpoint; success only on a clean exit with complete output. |
| WW-6 | **W's signed execution statement.** For each call W returns, signed by its identity key, a statement binding the hire, the call, the payment id, the grant, and the sha256 of the exact bundle bytes it returns — or a signed refusal or failure with a fixed reason. It is evidence (c) of WM-6 and nothing else: it never makes a call verified. |
| WW-7 | **Plaintext on W's host** (W's own rule; not E-6). W reads the response by design. The supplied worker service keeps the application-controlled plaintext artifacts of a session only as long as the proof needs them, removes them when the bundle has been handed to R or the call fails or the retention bound of WW-8 is reached, disables core dumps, and writes neither the response nor the credential to a log. Removal is unlinking, not secure erasure; memory and swap are outside the rule. What W's operator or model does with a response it has legitimately read is not enforceable by this protocol and is disclosed (WD-2). |
| WW-8 | **Executor reservation and the worker's own limits.** Before each purchase R obtains from W an **atomic, expiring reservation** of W's executor, bound to the hire and the call (seq and API); R buys only with a live reservation, and the **first** hand-over must arrive within it and name it. W grants a reservation only if it can run that session and its proof within the purchase's windows given what it has already reserved or is running. Bounds, each configured by W's operator, enforced, and stated by W: at most **one session and one proof at a time**; a maximum number of outstanding reservations (one per task, a small total); a reservation lifetime; a maximum execution time per call; a maximum of retained bytes (orders, session output, bundles); and how long a finished bundle, and the record of a call, are kept for a requester that does not collect (the **record-retention period**: at least until the task's expiry, then removed). **Reserved → admitted.** A reservation is *unconsumed* until W accepts a valid hand-over under it (WW-4); that acceptance *consumes* it and turns it into **admitted work**. An **unconsumed** reservation that expires or is released frees its capacity; **admitted work holds the executor's capacity until it completes or is terminated** (success, failure, the execution-time bound, a restart), whatever the original reservation's expiry — so no competing work is admitted while a session or a proof of an admitted call is still running. **Replay.** A first hand-over needs a live, unconsumed reservation, else it is refused. An **authenticated identical replay** of a hand-over that was already admitted returns that call's existing state or result and never starts work — **regardless of whether the original reservation has since expired** — for as long as the record-retention period lasts; after it, the replay is refused as unknown. A different hand-over for the same call, or a malformed one, is refused and changes nothing. |
| WW-9 | **Restart and retry on W** (W's own rule; not E-4). A session that may have started is never run again. A worker that restarts mid-call does not resume the session; it reports the call as failed (a signed failure where it can); a bundle already complete is still returned. There is no retry of a granted session. Retrieval is different from retry: R may ask for the state or the bundle of a call, or replay the identical hand-over (WW-8), any number of times within the record-retention period, and each returns the existing state — after a restart, the failed state — without starting work. The existing restart rule for a task (a signed restart answer covering everything R supplied) is kept. |
| WW-10 | **The worker operator's exposure is stated and bounded.** A requester can reserve and not buy, buy and not hand over, hand over and never collect, or send malformed or repeated hand-overs. Each costs the worker at most what WW-8's bounds allow — a reservation until it expires, one session and one proof of compute per paid call, the retained bytes until their bound — and the worker is never paid for it (paying workers is out of scope). W's description states these bounds. |
| WW-11 | **Resources.** Per call a worker host needs the proof's resources (spike B0 on an Apple-silicon Mac: 4.1–4.3 s and 1.48 GiB peak for the proof; about 190 MiB for the session). The demo host's capacity is not measured; it is gate WX-3. |

### 3.6 Requester (WR)

| Id | Requirement |
|---|---|
| WR-1 | The mode is one more way of executing a purchase behind the same planning and verification (E-1): the policy check, the ledger reservation before signing, the "no automatic repurchase" rule, verification, the hire protocol's seq discipline (K-4) and the delegated budget tree behave identically. |
| WR-2 | **R-side latch (the honest requester's safeguard).** That the grant was registered, and that the order and the grant were sent to W, are each durable before they leave R. From the first of them on R never runs that purchase's session itself, never issues another grant for it, and never buys it again; after a crash R repeats the identical registration if its answer is unknown (WG-6), and otherwise resumes only by asking W for the state or the bundle and by reading the session record (WF-4). |
| WR-3 | **R verifies before it accepts** (E-7, with bytes W produced). R treats a call as verified only when: the bundle W returned is attested by the Router **for this purchase** with the digest of exactly those bytes; R's own binary verifies the proof against the order R built (host, path, method, order id, intent, release); and R decrypts the response with its own per-order key (Q-4, Q-5). Until then nothing W says about the call — its answer, its claims, its statement — is used as a result. A bundle of another purchase, a modified or re-serialized bundle, or none, is not verified. |
| WR-4 | **Quote matching uses R's decryption, not W's report.** A quoted value backs a claim only if it is a value of the response R itself decrypted from the verified bundle. What W says the response was is never an input. |
| WR-5 | **The supplied transcript in this mode carries outcomes, not response text**, under its own version: R supplies W the outcome of each call (verified / not verified, with the call number), and W's signed final answer commits to those outcomes (K-6). The two existing modes' transcript is unchanged. |
| WR-6 | **Deadlines.** R registers and hands over only while enough of the payment credential's lifetime and of the session window remains for registration, hand-over, W's attach and the session, by thresholds the design sets **from the measurement of gate WX-2** (the requester-executor thresholds measure one hop from R and are not a hand-over measurement); otherwise the call ends paid, not verified, with nothing registered or handed over. R bounds how long it waits for the bundle by the attest deadline. |
| WR-7 | **Records.** For each call of this mode R's record states the mode, W's reservation, the grant and its registration, whether the hand-over was sent, the witness's session record as R read it, W's execution statement, and **both results of WM-6 with their evidence**. The audit (E-8) re-checks all of it from R's records alone. |
| WR-8 | **Mode per task, fixed** (E-9): a task in `worker-executor` stays in it; a call of such a task is never executed by R or by the witness's executor instead (C-2). If the witness stops offering the mode, W cannot execute, or W grants no reservation, the call is refused before anything is quoted or signed. |

### 3.7 Nested hires (WN) — section S3 of the build order; the first to cut

| Id | Requirement |
|---|---|
| WN-1 | **The worker that asks for a call executes it.** When a sub-worker W2, hired by R at W1's request (DH-7), asks for a call, R — the root requester, which pays — reserves at W2, registers a grant to **W2's** key and hands the order to W2. W1 never receives W2's order, grant, credential or bundle. |
| WN-2 | The mode is the root task's and is inherited by the child (E-9). W2 must have committed to the capability in its own acceptance (WW-1); a sub-worker that has not is refused at hire, with nothing paid for it, and W1 is told so through the existing child result. No level falls back to another mode. |
| WN-3 | Budget and accounting are unchanged: the root's key signs, every ancestor is charged before signing (DB-2), a lost or withheld child call stays charged at every ancestor (DB-4). The one-child-level limit (DH-6) is unchanged. |
| WN-4 | Until S3 is built, a root task in this mode refuses a sub-hire explicitly, before anything is resolved or paid. |

### 3.8 Compatibility, availability, operations (WC, WO)

| Id | Requirement |
|---|---|
| WC-1 | **Default, once the mode is public** (decided, WDD-4). Setup proposes `worker-executor` for new hires — and a hire uses it — when the witness advertises the mode as public **and** the hired worker's signed acceptance commits to it, after the user has been shown and has acknowledged WD-1. **Existing configurations and tasks are preserved**: a configuration from before this increment, or one where the user chose another mode, changes only by running setup again. Before the public stage the mode is selectable only by the explicit acceptance option (O-5). |
| WC-2 | **No downgrade, in every direction** (C-1, C-2 extended). When `worker-executor` is the selected mode and the worker does not commit to it, the witness does not offer it, or no reservation is granted, **the hire or the call is refused before anything is quoted or signed; an explicit choice by the user of another mode for that hire is required to proceed**, with that mode's disclosures. Nothing is run in requester-executor mode (which would move the plaintext to R's machine and the proof cost to R) or in witness-executor mode (which would show the response to SubEtha's executor) on its own. |
| WC-3 | **Compatibility is the new requester's obligation.** A worker service from before this increment is not changed and cannot be required to answer anything new: whatever it returns to a hire in this mode — an acceptance without the signed capability, a generic parse error, an ignored field — the new requester classifies as "cannot execute" before any quote (WW-1). Such a worker keeps working, unchanged, for hires in the two existing modes. A requester from before this increment never receives a reservation, hand-over or grant exchange. |
| WC-4 | *(Section S2.)* Both inbound assets work in this mode: what the requester pays with does not change who executes. zUSDC in this mode is built after S1's local acceptance; **its paid acceptance and its availability always come after S1's paid run (WA-8)** — if WA-8 is deferred, S2 may be implemented and locally tested, and its paid acceptance and availability stay pending (section 8). |
| WO-1 | No new public port; no Router change; the witness host runs no executor and no proof for a call in this mode. |
| WO-2 | **Stages** exactly as O-5, separately for this mode: unbuilt → locally tested → restricted acceptance (execution only for allow-listed payers; marked restricted) → public. D-5's stage wording applies to this mode by name. Nothing moves a stage without the gates of section 7 that it names: restricted acceptance needs WX-1…WX-3; **the public stage additionally needs WM-7's state "demonstrated" (WX-4)** and is closed while it is inconclusive or contrary. |
| WO-3 | A worker advertises the capability on a host only after gate WX-3 has passed for that host; the demonstration worker on the demo host does not advertise it before. |
| WO-4 | Rollback is the RE increment's (O-2): the witness's switch for registrations and grantee attaches off → new ones refused, attached sessions finish, records and reads kept. A worker's own switch off → it stops committing to the capability and refuses new reservations explicitly; calls already handed over finish or fail by WW-9. |

### 3.9 Disclosures (WD)

Exact strings are the design's. They differ by mode; in `worker-executor` the following replace D-1's mode-specific
statements, and D-2, D-3, D-5, D-6, D-7 apply unchanged.

| Id | Requirement |
|---|---|
| WD-1 | **Must be said before signing, in this mode, and acknowledged at setup:** the worker you hired runs the TLS session and the proof on its own host; SubEtha's executor is not used and this requester's machine does not run the call; the worker receives the single-use payment credential for this one call and reads the response before this requester does; the worker can fail to make the call, use the credential outside the verified session, or keep the proof — each such call is paid and not verified, costs at most that call's price, and nothing is refunded; over a task this can add up to the mandate's whole remaining budget; the session cannot be repeated; SubEtha's Verifier sees the request including the payment header, the status line and the receipt header; **the body-privacy statement, by WM-7's state** — demonstrated: "the execution protocol does not disclose the response body to SubEtha's Verifier or front"; inconclusive: exactly "whether SubEtha's Verifier or front can obtain the response body has not been demonstrated"; contrary evidence: "SubEtha's Verifier or front can obtain the response body" — never the first wording without a recorded pass of WX-4, and never the second once contrary evidence is recorded; whoever operates the worker sees the response; the provider sees SubEtha's address; the claim trusts SubEtha and its network path to the provider. |
| WD-2 | **Non-claims of every verdict in this mode** must include: that the worker used the response honestly or completely (only quoted values are checked, as today); that the worker made no other call, paid with its own or anyone's money, to this or another provider, or used no other source; that the response stayed private from the worker, from whoever operates it, or from its model provider; that the hired worker, rather than someone it cooperated with, operated the executor (the records show which key attached and signed, not who held it); that the call was made exactly once (the witness's one-session rule is operational); and the request-visibility and trust non-claims of the RE increment. |
| WD-3 | **Claims, by predicate (WM-6).** For a *verified* call: the response came from the designated provider's host and path, for the request R ordered, in a session SubEtha's Verifier witnessed under the purchase R paid; R verified the proof and decrypted the response itself. **Only for a call that is also *worker attributed*:** the session was attached under a grant R issued to the key the worker's name resolved to at hire, and that key signed a statement naming this proof. For a verified call that is not attributed, the record and every text say "verified; worker not attributed" with the missing evidence, and make no statement about who ran it. **Never:** that the worker "could not cheat", that the result is "trustless", that the proof "identifies the worker", that the worker "did not see" anything, or that the answer is correct. |
| WD-4 | **The worker service's own statements change by mode.** Its instructions and description today say it never holds a payment credential; in this mode they must say that it holds one single-use payment credential per call it executes, for that call only, and never a funding key or a Router credential, and state the bounds of WW-10. The statement for the two existing modes stays true for them. |
| WD-5 | **Operator labelling of evidence.** A run whose worker is operated by SubEtha (as the demonstration worker on the demo host is) is labelled, wherever it is shown or cited: "SubEtha operated the worker in this run and therefore saw the response as the worker; the run shows the mechanism, not that SubEtha did not see the response" — adding, only in WM-7's demonstrated state, "the execution protocol did not disclose the response body to SubEtha's Verifier or front". "SubEtha did not see the response body" may be said of a run **only** when both hold: the worker was operated by someone other than SubEtha, **and** WM-7's state is demonstrated; and then with the trust statement of D-2. |
| WD-7 | **Every text about body privacy is conditional on WM-7, consistently**: the pre-signing lines, the verdict non-claims, the witness's public description, the worker service's description, the README and any run's label use the demonstrated wording only in the demonstrated state, the "has not been demonstrated" wording in the inconclusive state, and in the contrary state say that the Verifier or front can obtain the response body. The same rule is applied to the requester-executor mode's texts (RE D-1 and its design strings), which today state the property unconditionally (section 10). |
| WD-6 | The witness's public description and the README state, for this mode, who sees what (section 2's table, with the body-privacy cell worded by WD-7), and that the witness records which key attached each session. |

## 4. Threats

Three kinds, kept apart. Only 4.1 are guarantees of the protocol; tests of 4.2 show that the supplied programs
behave, not that a modified one would.

### 4.1 Enforced by the protocol — by the witness, or by R's own verification — whatever the other party runs

| Id | Must not be possible | Enforced by |
|---|---|---|
| WT-1 | **On the grantee admission path**, a caller without both a registered, unexpired grant and the grantee key causes any byte to reach a Verifier or consumes its accept. (The payer's own attach keeps its own rule, F-2, unchanged.) | The witness: WG-4, WF-1 |
| WT-2 | A grant is registered or used for another purchase, at another witness, by another key, after its expiry; a second, different grant is registered for a purchase; a valid grantee attaches to a purchase it holds no grant for | The witness: WG-1…WG-6, WF-2 |
| WT-3 | More than one of {witness execution, payer attach, grantee attach} succeeds for a purchase — including when the payer signs two grants, or attaches after granting | The witness: WF-3, WM-5 |
| WT-4 | **A substituted request is accepted**: a session for another target is accepted by the Verifier for the purchase, or a bundle not proving R's order is recorded as verified | The Verifier; R: WM-3, WR-3 |
| WT-5 | R records a call as verified on the worker's word — without the Router's attestation of those bytes for that purchase, R's own proof check and R's own decryption | R: WR-3, WR-4 |
| WT-6 | A call is recorded or described as worker attributed without all three pieces of evidence of WM-6 | R: WM-6, WD-3 |
| WT-7 | A worker causes R to sign a payment R's policy did not approve, to pay more than the reserved amount of an approved call, or to pay a call twice | R: WM-2, WM-4, Q-1 |
| WT-8 | Registrations or grantee attaches consume more than the published limits per address, per grantee key or per payer, or leak capacity | The witness: WF-5 |
| WT-9 | A hire or a call in this mode is executed in another mode without the user's explicit choice, at any level | R: WC-2, WN-2 |
| WT-10 | A value of a credential, key, signature or payload appears in a log or record of the witness. Registration and session records hold the permitted fields, digests, addresses and validation results only; a grant's and an attach's signatures are verified transiently and not kept | The witness: F-7, WG-6 |

### 4.2 Safeguards of the supplied programs — true of the honest requester and the honest worker service as shipped

| Id | Safeguard | Requirement | Limit |
|---|---|---|---|
| WS-1 | The worker service never logs the credential or the response, never gives the credential to the model (the response it may give, WD-2), removes the order and the session's application-controlled plaintext artifacts when the call ends | WW-3, WW-7 | A modified worker can do otherwise; removal is unlinking; memory and swap are outside |
| WS-2 | The worker's model, or text injected into it through a response, cannot obtain the credential or cause a signature | WW-3, WM-2 | Holds for the supplied service's code paths |
| WS-3 | The worker service runs the pinned binary, contained, and never runs a session twice | WW-5, WW-9 | A modified worker can run anything; the Verifier and R's verification do not depend on it |
| WS-4 | The worker service launches nothing before validating the hand-over and holds to its configured bounds against a misbehaving requester | WW-4, WW-8, WW-10 | — |
| WS-5 | The honest requester's latch: one grant per purchase, no own attach after granting, no repurchase | WR-2 | A dishonest payer can sign anything; WT-3 holds regardless |
| WS-6 | A sub-worker's order, grant and bundle never pass through its parent worker | WN-1 | Holds for what R sends |

### 4.3 Admitted: what a dishonest party can do, and its bound

**A dishonest worker, with the bearer credential** (per call: R loses at most that call's total, already reserved;
recorded paid, not verified; in aggregate up to the mandate's and every ancestor's remaining budget, WM-4):

| Worker behaviour | Effect | R loses |
|---|---|---|
| Does not make the call | The credential expires unused; the Verifier times out | The call's total (paid to the Router) |
| Calls the provider with the credential outside the verified session | The provider is paid and answers the worker; no proof exists; the credential is spent, so the verified session can no longer succeed | The call's total; the worker has obtained one response R paid for |
| Uses the credential for something else at the same provider | Possible only where the provider accepts that credential (it pays a fixed recipient a fixed amount, once); it cannot be redirected to another recipient or amount | The call's total |
| Replays the credential | Fails once it has settled; a provider that serves twice before settling bears that itself | Nothing more |
| Runs the session and withholds the bundle | R sees from the witness's record that a session ran; no bundle, no verification | The call's total |
| Leaks or logs the credential or the order | Whoever gets it can do one of the above once, before it expires | The call's total |
| Returns a wrong, modified or foreign bundle | Refused by WR-3 | The call's total |
| Runs a modified binary | Either the Verifier and R's verification accept the result — then it is a verified call — or they do not | At most the call's total |
| Lets another party run the executor and lends its signatures (collusion, outsourcing) | Indistinguishable from the worker running it: verified, and attributed to the key | Nothing; attribution is to the key, not to a person or machine (WD-2) |
| Shares the response | Not detectable | Not measured by the price (WM-4) |
| Holds its granted session open until the deadline | Occupies one of the payer's and one of the witness's session places until the deadline | Availability, bounded (WF-5) |

**A dishonest requester, against a worker** (WW-10): reserves and never buys; buys and never hands over; hands over
and never collects; replays or malforms hand-overs. Bound: W's configured reservation lifetime, one session and one
proof per paid call, its retention bounds. **Against the witness:** signs two grants, registers and attaches itself,
floods registrations — bounded by WG-6, WF-3, WF-5.

**What a verified call shows** — to a requester who trusts SubEtha's Router, Verifier and its network path to the
provider: a TLS session with the designated provider (host, path, method of the order R built), carrying the
payment credential issued for this purchase, was witnessed and answered 200; the response in the bundle is that
session's; R decrypted it with its own key. **The proof does not identify the worker.** **What attribution adds**,
when WM-6's three pieces agree: the session was attached under R's grant with the key W's name resolved to, and
that key signed a statement naming this bundle.

**What neither shows:** which person or machine executed the call; that there was no collusion or outsourcing;
that the worker used the response honestly beyond the quoted values that match; that the worker made no other
calls on its own money or used no other source; that the response was not shared; that the bundle would be
delivered; that the worker's answer is correct; anything to someone who does not trust SubEtha's Router and
Verifier.

Who sees the bearer header in this mode: R (it received it from the Router), W, S-Router (issued it), S-Verifier
(and the front, relaying), P. Not W's model in the supplied service; not W1 for W2's call.

## 5. Acceptance criteria

Each names the section of the build order (section 8) it belongs to.

| Id | Sect. | Criterion |
|---|---|---|
| WA-1 | S1 | **Local end to end, no funds**, with the real binary on the worker's side: one hire in this mode — signed capability, reservation, purchase, registration, hand-over, the worker attaches and executes, returns the bundle and its statement; R records the call **verified and worker attributed**; the audit clean. Markers: **the credential's marker never appears in any model input**, nor in any log, nor in any application-controlled file left on the worker's host after the call; **the payload's marker** appears in no log and in no retained application-controlled artifact after the call — it may appear in the model's input, because the worker is allowed to give its model the response it read (WD-2). With a real local Router where that composes; otherwise recorded as partly met in the one permitted way (O-5). |
| WA-2 | S1 | **Verification and attribution, case by case**, on doubles with counters outside the code under test; in every row no second purchase, no second grant, no session by R, the ledger and the audit agree, and the loss equals that call's reserved total where the call is not verified: |

| Case | Call verified | Worker attributed |
|---|---|---|
| Honest worker | yes | yes |
| Never executes; executes and withholds the bundle; restarts mid-session | no | no |
| Returns another purchase's bundle; a modified bundle; a re-serialized bundle | no | no |
| Valid bundle, execution statement missing, invalid, signed by another key, or naming another digest | **yes** | **no** (evidence (c)) |
| Valid bundle and statement, but the witness's session record is unreadable, missing, names another key, or says the payer attached | **yes** | **no** (evidence (b)) |
| Valid bundle and statement, but the grant on record names a key other than the one pinned for the hire | **yes** | **no** (evidence (a)) |
| Colluding workers: W lends its signatures to another executor | yes | yes — and the non-claim of WD-2 is present; the test asserts that no text says more than "the key" |

| Id | Sect. | Criterion |
|---|---|---|
| WA-3 | S1 | **Grant misuse at the witness:** registration with a wrong signer, for another purchase, for another witness, expired, without the owner's authentication, a second different grant; attach with a valid grant by another key, by the grantee key without a registration, after expiry, by a valid grantee of another purchase; a second attach; a payer attach racing a grantee attach; a payer who registers two grants or attaches after granting — each refused with zero Verifier accepts, or exactly one in total for the races. Registration alone consumes no accept, no capacity and no claim. **Retrieval versus creation:** the identical grant replayed before any attach, after the worker attached, after the session ended and after the grant expired returns the same registration identity with its current status each time, renews nothing and consumes nothing; a new, different registration after a claim or an execution is refused. The witness's records contain no signature. |
| WA-4 | S1 | **No downgrade and old workers:** a new worker that does not commit to the capability; **an actual worker service built from the commit before this increment** receiving a hire in this mode (whatever it answers); a witness that does not offer the mode; a worker that grants no reservation: the hire or the call is refused before anything is quoted or signed and nothing is executed in another mode; the old worker then completes a hire in an existing mode unchanged. |
| WA-5 | S1 | **Adversarial requester against a worker:** reserve and vanish; two hires competing for the executor (the second gets no reservation until the first is released or expires, and buys nothing); hand-over without a reservation, after its expiry, for another call, with a grant for another key, with an order whose digest differs, replayed, malformed; never collecting the bundle. **Boundary cases of reservation and replay:** a hand-over accepted just before the reservation's expiry whose acknowledgement is lost, then replayed identically after the expiry while the proof is still running → the existing state, no second session; a second requester asking for a reservation after the first one's reservation time has passed but while its admitted call is still running → none granted until that call completes or is terminated; an unconsumed reservation expiring → capacity freed; a first hand-over arriving after its reservation expired → refused; an identical replay after the record-retention period → refused as unknown; a replay after a worker restart → the failed state. In each the worker launches at most one session per admitted hand-over, stays within every configured bound, and removes retained bytes at their bound. |
| WA-6 | S1 | **Saturation at the witness:** grantees holding sessions open to their deadlines and registrations in bulk never exceed the published limits per address, per grantee key and per payer; capacity is back to full after every exit. The test claims bounded consumption, not that other parties were served. |
| WA-7 | S1 | With the mode off, the whole existing suite passes unchanged, and pre-increment toolkits complete hires in the existing modes; a requester-executor client still parses every session view it receives (WF-6). |
| WA-8 | S1 | **First paid testnet run** — the real acceptance of S1: in restricted acceptance, paid in USDC, a requester on a user machine hires a named worker running on **another host**, one call at a time; at least one call is recorded verified and worker attributed; the audit is clean; and the named refusals are shown for real (a grant presented by another key; an expired grant) with nothing connected. Gates WX-1…WX-3 passed first. **The run is labelled by who operated the worker (WD-5), and says nothing about body privacy unless WM-7's state is demonstrated.** |
| WA-9 | S1 | **The owner's privacy requirement (WDD-2), in two parts.** *Protocol part:* gate WX-4 demonstrated (WM-7). Without it the requirement is recorded as **not met**, no text states body privacy in either mode (WD-7), and **the mode does not enter the public stage**. *Operator part:* a run of WA-8's kind with a worker **operated by someone other than SubEtha**. Without it every citation of this increment's runs carries WD-5's label and nothing says that SubEtha did not see a response; with the protocol part alone the mode may become public, described as "the execution protocol does not disclose the response body to SubEtha's Verifier or front; whoever operates the worker sees it". Only with both parts is WDD-2 recorded as met by a demonstrated run. |
| WA-10a | S2 | zUSDC in this mode, **local**: the three modes × both assets each end verified (extends A-8). This completes S2's implementation and local acceptance, and can be met whether or not WA-8 has been run. |
| WA-10b | S2 | zUSDC in this mode, **paid**: one paid zUSDC call in this mode in restricted acceptance. **Requires WA-8 first.** Until it is recorded, zUSDC in this mode is "built and locally tested; paid acceptance pending" and is not available. |
| WA-11 | S3 | Nested: a root in this mode whose top worker hires a sub-worker: the sub-worker's call is reserved at, granted to and executed by the sub-worker; the top worker never receives the child's order or bundle (asserted on what it was sent); budgets charged as today; a sub-worker without the capability is refused at hire. Before S3: WN-4's refusal. |
| WA-12 | all | **Tests assert enforceable outcomes.** Every row of 4.1 has a test that fails if the property breaks, with the hostile party simulated at the protocol level (not by trusting the supplied client). Every row of 4.2 has a test of the supplied program, named as such, scoped to application-controlled artifacts. Every row of 4.3 has a test that the stated bound holds. Counters are outside the code under test; worker-side crash cases kill real processes; a skipped test is not a passed test. |

## 6. Out of scope

A worker that pays, holds a funding key, or signs purchases (the requester remains the payer). Giving the worker
the purchase's `ownerKey` or any Router credential. A worker-generated delivery key, a sealed envelope to the
requester, or any way for the worker to keep the response from the requester (delegated-d section 9): the bundle
stays encrypted to the requester's own per-order key. Any way for the requester to prevent the worker from reading
or sharing the response. Proving which person or machine ran the executor, or excluding collusion. Paying or
rewarding the worker, including for wasted compute. The witness calling the worker, or a worker listener for the
witness. Passing a grant on, sub-grants, grants covering more than one purchase or session. Retrying a granted
session, or re-granting a purchase. More than one session or proof at a time on a worker. Changing the `delivery`
binary, the Router, the Coordinator. MPC TLS mode; POST bodies; bodies over 704 bytes; TLS 1.3. More than one child
level. Worker platforms without a pinned binary. Guaranteeing availability of the witness or of a worker.
Reputation. Switching the public `/hire` page to this mode. Mainnet.

## 7. Design-exit gates

Each is an experiment with recorded pass / fail evidence, run **before the design is approved**
(WX-1, WX-2a) or before the stage it names. **Design drafting may proceed alongside these experiments; approval
requires recorded passes for WX-1 and WX-2a for the measured conditions; WX-2b is required before restricted acceptance.** None may be resolved by silently changing who executes or by relaxing
verification. On a fail, the stated fallback applies and is recorded.

| Id | Experiment | Pass | Fallback on fail |
|---|---|---|---|
| WX-1 | **Router attestation across parties.** With a real Router (local, fixture provider, no funds), R purchases and builds the order; **another process with none of R's secrets** runs `executor-session` and `executor-prove` for that exact order against the purchase's Verifier; R submits the returned bundle with its own `ownerKey` | The Router records the purchase delivered with that bundle's digest; R's binary verifies and decrypts | The mode is not designed further; return for a scope revision (a Router change is out of this increment's scope and would be a new requirement) |
| WX-2 | **Timing against real credential expiry, in two parts (amended 2026-12-05 after the design review).** **WX-2a**, before design approval: a conservative harness that contains the same relevant operations as the real path (real signatures and verifications, the real binary's pin check and supervised start, the same durable writes, a real Router facts read — without it the result is inconclusive — and a real round trip per hop with stated injected delay), with the credential at its minimum lifetime. **WX-2b**, before restricted acceptance: the same measurement on the implemented path. Thresholds cover the measured **sum of downstream work** plus margin and hold only for the measured condition. Originally: End to end with realistic network distance between R, W and the witness: reservation → purchase → registration → hand-over → W's validation → attach → session, measured against the actual `credentialExpiresAt` and session deadline of the purchase, repeated enough to state a worst case | The whole path fits within the credential's minimum lifetime with a stated margin; the design's thresholds (WR-6) are taken from these numbers | Keep the mode restricted to deployments where it was measured to fit; or return for a scope revision. The 30 s and 10 s requester-executor thresholds are not evidence here |
| WX-3 | **Worker host.** On each host that is to advertise the capability, with its other services running as in production: proof time, peak memory, the session's footprint, and the containment and retention behaviour of WW-5 and WW-7 on that platform | Within the host's resources with a stated capacity (calls at once = 1) and no effect on the other services beyond a stated bound | That host does not advertise the capability (WO-3); a measured, supported worker host is used instead; the mode stays disabled or restricted where none exists |
| WX-4 | **Body privacy: the Verifier and the front do not obtain the response body.** Evidence for the property the owner requires (WDD-2), so far taken from the earlier requirements and not shown: from the Verifier's and the front's own inputs and records in a proxy-mode session — everything they receive and store — that the response body is not available to them | **Demonstrated**: the evidence is recorded; WM-7's state becomes "demonstrated"; WDD-2 is marked met for the protocol (operator privacy is still WA-9's) | Two different outcomes, neither of which satisfies WDD-2. **Inconclusive** (the experiment could not show it either way): WM-7's inconclusive state — the requirement stays unmet, no text states body privacy in either mode, the increment is not released as satisfying it, and the experiment is repeated or redesigned. **Contrary** (the Verifier or front is shown to obtain the body): WM-7's contrary state — a failure of a mandatory property; correction then a new demonstration, or an explicit owner scope revision; no public availability meanwhile |

## 8. Build order and cut order

The increment is built in sections, each shippable. A section **starts** when the one before it is locally accepted;
a section's **paid acceptance and availability** require the paid acceptance of the one before it.

| Section | Content | Done when |
|---|---|---|
| **S1** | One worker, **one call at a time**, paid in **USDC**, up to **restricted testnet acceptance**: WU, WM, WG, WF, WW, WR, WC-1…WC-3, WO, WD; root tasks refuse sub-hires (WN-4) | Locally accepted: WA-1…WA-7 and WA-12 for S1, gates WX-1, WX-2a and WX-2b. Accepted: WA-8, with WX-3 for the worker's host |
| **S2** | **zUSDC inbound in this mode** (WC-4). The owner wants zUSDC in the product form: it keeps its product priority and its implementation is not cut. It starts after S1's local acceptance (WA-1…WA-7) | Implemented and locally accepted: WA-10a. Accepted and available: WA-10b, which requires WA-8 |
| **S3** | **Nested hires** in this mode (WN-1…WN-3); starts after S2's local acceptance | WA-11 locally; any paid nested run requires WA-8 |
| Public stage | Per O-5, after S1's paid run; the default of WC-1 takes effect only then | WA-8 **and** WM-7's state "demonstrated" (WX-4 passed). WA-9's operator part decides what may be said of a run, not the stage |

**Cut order (an ordering of value, not a schedule).** If scope must shrink, least valuable first: **S3, nested
hires** (WN-4's explicit refusal stays) → the public stage (stay in restricted acceptance, worded per D-5) → the
paid runs: WA-8 deferred (the mode ships switched off; the only honest description is then "built and locally
tested; not enabled", and nothing about cross-host behaviour is claimed), and with it WA-10b, which depends on it.
**S2's implementation and local acceptance (WA-10a) are not cut and do not depend on WA-8**: this development
sequence is explicitly permitted — S1 built and locally accepted, S2 built and locally accepted, both awaiting
their paid acceptance, WA-8 first and WA-10b after it. What is never permitted is the reverse: a paid or available
zUSDC path in this mode before WA-8. Scope is reduced before evidence is weakened: no acceptance criterion of
something that is described as accepted or available is dropped.

**Never cut:** WM-2…WM-6, WG-1…WG-6, WF-1, WF-3, WR-2…WR-4, WW-1, WW-3, WW-4, WW-8, WC-2, WC-3, the disclosures
WD-1…WD-5 and WD-7, the body-privacy rule WM-7 (WX-4 demonstrated before any public availability and before any
text states body privacy), the gates WX-1 and WX-2a before design approval, WX-2b before restricted acceptance, WX-3 before any host advertises the
capability, and WA-8 before any paid or available zUSDC path in this mode.

## 9. Decisions

### 9.1 Decided

| Id | Decision | By |
|---|---|---|
| WDD-1 | The worker-as-executor form is in scope for this hackathon. | Owner, 2026-12-05 |
| WDD-2 | The request may be visible to SubEtha's Verifier; **SubEtha must not see the response body** — a mandatory property (WM-7). Status today: **not yet demonstrated**; its protocol part is met only by WX-4 demonstrated, its operator part only by a worker SubEtha does not operate (WA-9); not satisfiable by wording. | Owner |
| WDD-3 | Standing: testnets only; the verb is "hire" and "delegate" is not used in product naming; gates are independent reviews. | Owner |
| WDD-4 | **Default (WE-1):** once the mode is validated and public, setup proposes worker-executor for new hires when the worker supports it, with WD-1 acknowledged; existing configurations are preserved; an explicit choice is required when it is unavailable (WC-1, WC-2). *This document's first revision recommended the opposite; the reviewer and the coordinator decided this way because it delivers the owner's product property. The owner may overrule.* | Coordinator, after review 1 |
| WDD-5 | **Name (WE-2):** "execution grant". | Coordinator |
| WDD-6 | **`ownerKey` (WE-3):** stays with R; R-authenticated registration is normative (WG-4…WG-6). Giving W the `ownerKey` would be a revision of WM-2 and WW-3. | Coordinator |
| WDD-7 | **One grant, no retry (WE-4):** WM-5, WW-9. Idempotent retrieval and identical re-registration are not retries. | Coordinator |
| WDD-8 | **`/hire` (WE-5):** unchanged in this increment; the property is demonstrated with an independently operated worker (WA-9). | Coordinator |
| WDD-9 | **Restricted acceptance (WE-6):** the payer only is listed; limits apply to payer and attaching key (WF-5, WF-7). | Coordinator |
| WDD-10 | **Capability (WE-7):** signed into the acceptance, with the mode; a commitment, not a reservation (WW-1, WW-8). | Coordinator |
| WDD-11 | **Supplied transcript (WE-8):** outcomes only, under its own version; quote matching stays on R's decryption (WR-4, WR-5). | Coordinator |
| WDD-12 | **Build order:** S1, then S2 (zUSDC), then S3 (nested; first to cut) — section 8. zUSDC keeps its product priority: S2 may be implemented and locally tested while WA-8 is deferred; its paid acceptance and availability always require WA-8 first. | Coordinator |

### 9.2 Open

None blocks the design. For the owner, if they wish to overrule: WDD-4 (the default) and WDD-8 (`/hire`).

## 10. What this forces to change in the existing documents (to be done when this phase is approved)

| Document | Place | Change |
|---|---|---|
| RE requirements | M-1 | Scope "W receives no payment credential, no Verifier or front address and no final order. No payment credential is handed to any third party" to the two existing modes; point to WM-1 |
| RE requirements | RD-1, section 6 (non-goals), section 11 (next increment), D-3's last clause | The hired worker as executor is no longer "later" or "not included"; section 11 becomes a pointer here; D-3 keeps forbidding claims about anything not built |
| RE requirements | RD-2, C-1 | **The default changes once this mode is public** (WDD-4): requester-executor stays the proposal until then and remains the mode of existing configurations; afterwards setup proposes worker-executor when the worker supports it. "Two modes" becomes three in C-1, C-2, E-9, and the no-downgrade rule is restated for every pair (WC-2) |
| RE requirements and RE design | D-1 and the design's disclosure strings (pre-signing lines, verdict non-claims, the witness's description), the summary and section 1 | They state unconditionally that the execution protocol does not disclose the response body to SubEtha's Verifier or front. Under WM-7 and WD-7 each becomes conditional on gate WX-4: the demonstrated wording only after a recorded pass; until then "has not been demonstrated" |
| RE requirements | F-2 | A second admission path exists (registered grant plus the grantee's signature, WF-1), under the same "nothing before authentication" rule |
| RE requirements | T-2 | Extended: a valid grantee attaching to another payer's purchase, or to another purchase, is refused like a stranger (WF-2) |
| RE requirements | E-4, E-6 | State that they bind the requester; the worker's retry / restart and plaintext-retention rules are this document's WW-9 and WW-7 and differ |
| RE requirements | E-7 | "The bundle bytes it produced" becomes "the bundle bytes it produced or, in worker-executor mode, received from the worker" (WR-3) |
| RE design | 3 (wire contract), 4.2 (admission), 5 (requester transport), 6 (records), 7 (modes, `ExecutionMode`, the description's `modes`) | Additive: registration, the grantee form of the attach, the mode's value, the attaching key. **Wire compatibility:** `packages/protocol/src/verifier-session.ts` rejects view keys it does not know, so the attaching-key information needs an explicit version or a separate read (WF-6); the existing payer path and its frozen vectors do not change. Section 5's rules are the requester's; the worker's are new |
| Witness requirements | G-1, K-7 | Replaced in this mode by WM-2…WM-5 and WW-3 |
| Witness requirements | G-5 | In this mode W initiates a connection to the witness for the session (WW-2); R's part of G-5 is unchanged |
| Witness requirements | K-1, K-2, K-3, K-6 | K-1: new R-initiated exchanges (reservation, hand-over, collection); K-2 / K-3: the acceptance carries a signed mode and capability under a new version, verified before any quote; K-6: the supplied transcript carries outcomes only, under its own version |
| Witness requirements | X-5, the claims and non-claims of sections 5–6 | X-5's "W is not on this path and cannot withhold the bundle" does not hold in this mode (WM-4); claims and non-claims per WD-2, WD-3 |
| Delegated-d | section 9 ("Future: worker-generated keys, sealed envelope") | Stays future; its note that G-1 would need an exception is realised here only in the narrower form of WM-1 |
| Worker service | its stated rule and instructions (`agents/worker-service/src/config.ts:5-7`, `mcp.ts:21`) | True for the two existing modes; mode-specific in this one (WD-4) |
| Index | `specs/requester-executor.md` | One line pointing here (done) |

## 11. Not verified

- Gates WX-1…WX-4 (section 7): the Router's attestation across parties; timing against real credential expiry;
  worker-host capacity; the Verifier's view of the response body.
- Whether the provider accepts the issued credential for another resource of the same price (4.3); the per-call
  bound does not depend on it.
- The provider's handling of a credential presented twice before settlement (4.3).
- Everything listed as not verified in the RE requirements (the reverse proxy on the witness host among them).

## 12. Review record

Review 1 (Codex CLI, read-only) on revision 1: **REQUEST_CHANGES**, 6 MUST and 4 SHOULD; the review is kept at
[`reviews/worker-executor-requirements-review1.md`](reviews/worker-executor-requirements-review1.md). All applied
in revision 2, none declined.

| Finding | Where applied |
|---|---|
| 1 MUST: attribution claimed without requiring its evidence | WM-6 (two predicates, three pieces of evidence), WD-3, WW-6, WR-7, WT-6, WA-2 (case table, including record and collusion cases) |
| 2 MUST: worker capacity admission; dishonest-requester losses | WW-4, WW-8 (atomic expiring reservation, bounds, idempotent hand-over, retention), WW-10, WR-8, 4.3, WA-5 |
| 3 MUST: resource isolation and loss bounds overstated | WF-5 (bounded consumption, not isolation), WM-4 (per call, aggregate, confidentiality), section 0, 4.3, WA-6 |
| 4 MUST: feasibility assumptions without early gates | Section 7 (WX-1…WX-4 with pass criteria and fallbacks), WR-6, WO-3, WA-8, WA-9 |
| 5 MUST: an old worker cannot promise a new refusal | WC-3, WW-1 (local classification by the new requester), WA-4 (an actual old worker) |
| 6 MUST: threat table mixed guarantees with honest-client behaviour | Section 4 split into 4.1 enforced, 4.2 safeguards with limits, 4.3 admitted; WM-3, WM-5, WW-7, WA-12 |
| 7 SHOULD: registration normative | WG-4…WG-6, WF-1, WR-2, WM-2, WDD-6 |
| 8 SHOULD: contradiction inventory incomplete | Section 10 (G-5, K-2 / K-3, K-6, E-4 / E-6, E-7, T-2, RD-2, wire compatibility), WF-6, WU-2, WU-3 |
| 9 SHOULD: protocol privacy versus operator privacy | WD-5, WA-8, WA-9, WDD-8, sections 0 and 2 |
| 10 SHOULD: reduce scope before weakening evidence | Section 8 (S1, S2, S3; cut order), WN-4, WC-4, the "Sect." column of section 5 |

Review 2 (same reviewer) on revision 2: **REQUEST_CHANGES**, 3 MUST and 3 SHOULD; of round 1's ten findings six
resolved and four partly; kept at
[`reviews/worker-executor-requirements-review2.md`](reviews/worker-executor-requirements-review2.md). All applied
in revision 3, none declined.

| Finding (round 2) | Where applied (revision 3) |
|---|---|
| 1 MUST: cut order versus S2's prerequisites and acceptance | Section 8 (start on local acceptance; paid acceptance in order; the permitted sequence stated), WC-4, WA-10a / WA-10b, WDD-12, the never-cut list |
| 2 MUST: idempotent hand-over versus reservation expiry | WW-8 (reserved → admitted; expiry frees only unconsumed reservations; admitted work holds capacity; identical replay within the record-retention period), WW-4, WW-9, WA-5 (boundary cases) |
| 3 MUST: withdrawing a claim does not satisfy the privacy requirement | "Body privacy" defined in section 1; WM-7 (demonstrated / inconclusive / contrary); WX-4; WA-9 (protocol part, operator part); WD-1, WD-5, WD-7; WDD-2; the public stage's condition; section 0; section 10 (RE texts become conditional) |
| 4 SHOULD: identical registration replay | WG-6 (creation versus retrieval; current status; nothing renewed), WA-3 |
| 5 SHOULD: scope of the enforcement table | WT-1 (the grantee admission path), WT-10 and WG-6 (fields, digests and validation results kept; signatures checked transiently) |
| 6 SHOULD: payload marker versus model input | WA-1, WS-1 |
| The reviewer's sentence on drafting alongside the experiments | Section 7 |
