# Requester-executor mode and zUSDC inbound: requirements

Status: **Phase 1: requirements. Gate: independent review; no owner confirmation required for this increment (owner
instruction, 2026-12-05).** Revision 2: applies the phase 1 review (REQUEST_CHANGES: no downgrade without consent
C-1/C-2; bounded authentication F-6; stages of availability O-5/D-5; acceptance of combinations and rollback
A-8…A-11; fuller zUSDC and visibility disclosures D-6/D-7, section 2; verifiable wording in E-6, F-5, F-9).
**Phase 1 approved at revision 3** (commit `e2cf17c`); since then only Z-16, A-12 and ZD-5 were added (owner
direction; reviewed with the design) and one reference corrected (section 10).
Revision 3 applies round 2: the acceptance exception stated in C-1; a partly met A-1 and the stages (O-5, A-1);
restricted execution versus the unrestricted zUSDC purchase (Z-15); the session-state read not cut-able (F-1);
a measurable F-5; E-1…E-3 as behaviour, with the intentional constraint named. The
phases stay separate documents and stay ordered:
[`requester-executor-design.md`](requester-executor-design.md) (Phase 2, opens when this document has passed its
review), [`requester-executor-tasks.md`](requester-executor-tasks.md) (Phase 3, opens after Phase 2). Index and
review history: [`requester-executor.md`](requester-executor.md). 2026-12-05. Nothing here is built, deployed or
enabled. The increment has two parts that compose on the same private purchase: **who runs the call** (sections
1–3.5) and **what the requester pays with** (zUSDC inbound, section 3.6; owner instruction 2026-12-05: in scope).

Everything in [`witness-requirements.md`](witness-requirements.md) and [`delegated-d.md`](delegated-d.md) stays in
force; this document only adds. Ids such as G-1, X-2, K-7, Q-4 refer to `witness-requirements.md`; DB-, DH-, DS- to
`delegated-d.md`. This document says **what must hold**. How (routes, formats, processes, files) is the design's.

## 0. Summary for the owner

- **What changes for the user.** In the new mode the user's own machine, not SubEtha's executor, makes the paid API
  call and produces the proof. Hiring, budgets, workers and the record look the same.
- **What SubEtha stops seeing.** The API's response body during the call. SubEtha's executor is not used at all.
- **What SubEtha still sees.** The request (address, path and the payment header, which SubEtha's own Router issued
  and keeps on its host), the status line and receipt header, who paid and how much, sizes and timing, and the
  network address the user's machine connects from. The provider still sees SubEtha's address, not the user's.
- **Not hidden afterwards.** The requester hands the verified response to the worker it hired. If SubEtha runs that
  worker (as it does for the demonstration names) or the API itself, SubEtha learns the response that way.
- **What it costs.** The proof runs on the user's machine: about 4.2 s and about 1.5 GiB of memory per call on an
  Apple-silicon Mac (measured, appendix A); about 18 s and under 1 GB on the demo host. Plus one connection to
  SubEtha held open for the session (under half a second on a good link; tens of seconds on a very slow one, where
  the call can fail).
- **New failure.** A purchase allows one session. If the connection drops, or the machine stops, after the session
  was requested, the call is **paid but not verified**. It is never repeated and nothing is refunded.
- **Trust.** Still a statement to someone who trusts SubEtha's Verifier and Router; not a trustless proof.
- **The public `/hire` page stays in the old mode and on USDC** (default taken, section 9.2). There SubEtha is the requester and runs
  the demonstration workers, so the new mode would hide nothing.
- **No new public port, no change to the published binary; the new mode itself needs no Router change.** One
  switch turns the mode off.
- **Paying with zUSDC (opt-in).** A user may choose to pay the witness Router in test zUSDC on Base Sepolia instead
  of test USDC. Each order then has its own receiving address, prepared by the SubEtha v2 Coordinator, so the
  Router's receipts do not collect at one public address. The payer's address, the amount, the token and the time
  stay public on chain, and the requester can no longer check the receiving address against a pinned value: it
  trusts the witness Router's quote for it, bounded by the mandate. This part needs a Router change and two things
  only the owner can do (section 9.3). USDC stays the default.

## 1. What changes, in one paragraph

In witness design (c) the requester R pays the witness Router, and **SubEtha's executor** on the witness host runs
the TLS session and the proof, so SubEtha sees the request and the response in plaintext. In **requester-executor
mode** R runs the TLS session and the proof **on its own machine**, with the published `delivery` binary. The
session's counterpart is still the purchase's Verifier on the witness host, which listens on loopback only; R reaches
it through a new **authenticated relay on the witness host** (the "Verifier front") and a loopback-only forwarder on
its own machine. The binary, the Router, the worker protocol and the trust rules G-1…G-5 do not change. **The
execution protocol does not disclose the response body to SubEtha's Verifier or front. R subsequently supplies
response data to W; SubEtha learns that data if it operates W or P. Request plaintext, including the payment header,
remains available on the witness host.**

Starting point, verified in the code: R already receives the purchase answer (released header, release, Verifier
address, deadlines), keeps the header and builds the final order itself (`agents/requester/src/plan-call.ts:260-344`);
the gateway takes the final order and the Verifier address from the Router's own purchase facts
(`witness/src/gateway.ts:396`, `witness/src/router-facts.ts:78`). So only two steps move to R — the session and the
proof — and no Router change is needed.

## 2. Roles and data

Roles are those of witness-requirements section 2, plus the front. Changed cells in **bold**.

| Role | Holds — witness-executor (today) | Holds — requester-executor (new) |
|---|---|---|
| R | Funding key; per-order delivery secret; `ownerKey`; the released header and final order of its call; ledger | The same, **plus the TLS client state, the session's plaintext and the proof witness, for the duration of session and proof** |
| S-Router | Outbound key; purchase state; the final order with the issued header, on the witness host | Unchanged: **request plaintext, header included, stays on the witness host** |
| S-Executor | Released header, TLS client state, proof witness | **Not used. No executor process runs on S for the call** |
| S-Verifier | Its session view | Unchanged |
| S-Front (new) | — | **Retains a session record only (ids, digests, byte counts, times). Has transient access to the relayed executor↔Verifier stream — the same bytes the Verifier receives — and retains none of them** |
| Coordinator / facilitator (zUSDC only; SubEtha v2) | — (USDC: the x402 facilitator the Router uses sees the payment authorization, as today) | With zUSDC: the payment authorization (payer, recipient, amount, nonce, validity), and the order and payment metadata; it prepares the per-order address |
| W | The response text R supplies after verification | Unchanged (W still only names an API id; G-3, K-7) |
| P | As today | Unchanged |

| Data, per call | witness-executor | requester-executor |
|---|---|---|
| Request line, `Host`, payment header | R, S-Router (issued it), S-Executor, S-Verifier, P | R, S-Router, S-Verifier (and S-Front, same bytes), P |
| Status line, receipt header | R, S-Executor, S-Verifier, P | R, S-Verifier, P; S-Front relays what discloses them to the Verifier (transient, not retained) |
| **Response body (plaintext) during the call** | R, **S-Executor**, P | R, P; **not disclosed to S-Verifier or S-Front by the execution protocol** |
| Response text after verification (cut to 2,000 characters) | R, and W once R supplies it | The same. **SubEtha learns it if it operates W** (it operates the demonstration workers) **or P** |
| Response ciphertext and its length | S | S |
| Bundle (ciphertext to R's key + proof) | S-Executor produces it; S-Router at attest | R produces it; S-Router at attest |
| Payer address, amount, payment ids, timing | S | S |
| Inbound payment on chain: payer, recipient, amount, token, transaction, time | Public (USDC: one pinned Router recipient) | Public in both assets (zUSDC: a recipient per order; the Coordinator also sees the authorization and the order) |
| Retained on the witness host after the call | Router journal and work directory (request with the header until the Router's own retention removes it), Verifier record, execution record, ciphertext bundle | Router journal and work directory, Verifier record, **session record; no bundle and no executor directory** |
| R's network address | S | S (**plus one connection held for the session**) |
| Who the provider sees connecting | SubEtha's address | Unchanged: **SubEtha's address, not R's** |

That the Verifier does not see the response body in proxy mode is the lab's documented property
(witness-requirements section 2); it is relied on, not re-derived here.

## 3. Requirements

"Must" unless marked *(cut-able)*.

### 3.1 Mode and trust (M)

| Id | Requirement |
|---|---|
| M-1 | G-1…G-5, K-1…K-8 and DB-1…DB-7 hold unchanged. W receives no payment credential, no Verifier or front address and no final order. No payment credential is handed to any third party. |
| M-2 | G-5 is read as: R opens no listener reachable from another host, and every exchange with S is initiated by R. A loopback-only listener on R that serves R's own child process for one session is allowed. *(Default taken, RE-2.)* |
| M-3 | A purchase has **at most one** of: a witness execution (X-4) or a requester session. Whichever is durably claimed first wins; the other is refused and starts nothing. The claim is never released or reset. |
| M-4 | A paid call whose session is lost (dropped connection, crash on either side, deadline) ends **not verified**, is not refunded, and is **never run again against the provider**. Disclosed before signing (D-1). |
| M-5 | With the mode off, or R using witness-executor, every existing path, record and test is unchanged. Existing hires and evidence stay readable and auditable. |
| M-6 | The published `delivery` binary and its pinned packages are used unchanged. The worker protocol is unchanged. The requester-executor mode needs no Router change; the only Router change of this increment is Z-1…Z-5. |

### 3.2 Verifier front on the witness host (F)

| Id | Requirement |
|---|---|
| F-1 | S offers, on the existing HTTPS origin, one way for the purchase's payer to attach an opaque byte stream to that purchase's Verifier, and one authenticated read of a session's state. The read is **not cut-able**: retries (E-4), rollback (O-2, A-9) and recovery depend on it. No other route changes its meaning. |
| F-2 | **No byte reaches the Verifier and the Verifier's single accept is not consumed before the caller is fully authenticated** by the X-2 rule set: the Router principal and the purchase's `ownerKey`, validated by the Router's own purchase read (unknown and unauthorized indistinguishable), and a signature **by the purchase's recorded inbound payer** over a session request that binds the witness origin, payment id, order id, intent digest, final-order digest, a nonce and an expiry. The final-order digest must equal the one S derives from its own purchase state; if S cannot derive it, S fails closed. A signature made for an execution cannot attach a session, and the reverse. |
| F-3 | The Verifier address comes **only** from S's own purchase state (X-3) and must be a loopback address. Nothing the caller sends can select a host or a port. |
| F-4 | **One attach per purchase.** The claim is durable before anything connects to the Verifier. A second attach, a replay of the same request, or an attach after an execution exists is refused and connects nothing. After the claim is durable and immediately before connecting, S checks again that the request is still valid, the deadlines still hold and the caller is still there; if not, the claim is kept, nothing connects, and the session ends with a recorded reason. |
| F-5 | The stream is opaque and bidirectional, without reframing, with backpressure end to end and **bounded buffering: at most 256 KiB retained by the front per direction per session (read buffer plus pending writes), shown by measurement** (amended 2026-12-05 after B1's review: a 64 KiB bound cannot be guaranteed on a server-accepted Node socket; measured 128 KiB; a direction found over 256 KiB ends the session) (a slow reader stops the sender; memory per session does not grow with the stream). Bytes received on one side are written to the other within 100 ms when the receiver is not applying backpressure. When either side ends or fails, the other side is fully closed (not only half-closed) within 1 s. No byte is forwarded before the caller has been told the attach succeeded. |
| F-6 | **Finite, published limits** (stated in the witness's public description) bound, globally and per principal and per address: pending connections that have not finished authenticating; the time and the work one authentication may take; attach rate; and concurrent sessions (also per payer). There is no queue: an excess request is refused at once and **consumes no Verifier accept** and no session capacity. Session capacity is **taken atomically after authentication and returned on every exit**. No forwarding after the purchase's session deadline; an idle timeout of at least 30 s; at most 8 MiB forwarded in each direction. Exceeding a limit closes both sides with a recorded reason. A switch stops new attaches while attached sessions finish. |
| F-7 | Logs and records carry ids, digests, byte counts, times and fixed reason codes only; never a header value, a payload byte, an `ownerKey`, a token or a signature. |
| F-8 | The witness's public description advertises which modes it offers, the front's limits and the new mode's disclosures. A toolkit released before this increment keeps reading it. |
| F-9 | The wire contract is enumerated once in the design — every field, status, limit and allowed combination — with byte-exact test vectors; a front and a reader are conformant when they pass those vectors, and inputs are bounded before they are parsed. |

### 3.3 Requester (E)

| Id | Requirement |
|---|---|
| E-1 | Choosing the mode changes only who runs the session and the proof: the policy check, the ledger reservation before signing, the "no automatic repurchase" rule, verification, the hire protocol and the delegated budget tree behave identically in both modes (Q-1, Q-2), and the two existing modes of execution are not altered by adding the third. *(How the code is layered is the design's.)* |
| E-2 | **Intentional constraint: the published binary is used unchanged, and it connects only to a loopback address; therefore** R provides a local endpoint for it. That endpoint listens on loopback only, on an ephemeral port, accepts exactly one connection, and connects to nothing but the configured witness origin. |
| E-3 | The binary runs only while its sha256 still equals the one recorded at setup (re-checked before every call, before any quote). No value of a call can be interpreted as code or as a command when it is started; it gets no secret of R's environment; it works in a fresh private directory; it cannot leave a core dump; its standard output and error are not persisted. *(The launch mechanics are the design's.)* |
| E-4 | **R-side latch.** That an attach was sent is durable before it leaves R. After a crash, a call at or past that point is not attached again unless S states authoritatively that no claim exists for the purchase; a call whose session may have started is never re-run. A retry is allowed only after such an authoritative statement — an early refusal of one attempt does not by itself show that no claim exists — and retries are bounded (3 attaches per call, across restarts). |
| E-5 | **Process containment.** The binary (session and each proof attempt) runs only under a supervisor whose identity is durably recorded **before** the binary can do any work, that stops everything it started when R dies, and that ends only when nothing of it is left. After a restart R first establishes that nothing of the recorded run is alive; it signals a process only when its identity is unambiguous. If that cannot be established, R deletes nothing of that run and starts no further paid call in that data directory, and says so. **Added 2026-12-05 after C1's review:** the quarantine of a data directory (an unconfirmed group) also blocks sessions of purchases already paid for in that directory and further proof attempts; their deadlines keep running, so such a call can end paid, not verified and not refunded without any attach; unaffected calls keep their recovery state, and lifting the quarantine permits only the retries and deadlines design 5.5 already allows. Lifting it needs the unconfirmed call's durable `failed:cleanup_unconfirmed` state resolved by a person — removing the marker file alone is not enough, it is recreated. D-1's text names this consequence. |
| E-6 | **Plaintext retention.** This rule covers the plaintext artifacts the application controls (the files the session and the proof write); core dumps are disabled for the binary's processes; deletion is unlinking, not secure erasure, and memory and swap are outside the rule. The session's plaintext is written on R only in the call's private run directory. It survives a restart **only** as the complete, durably committed output of a finished session, solely for a bounded local proof (at most 2 attempts, before the attest deadline); in every other state it is removed once E-5's check has passed. The decrypted response R keeps as its record is unchanged. The files in the call directory that contain the payment header are retained exactly as today; this mode neither adds nor removes such copies beyond the run directory's own. |
| E-7 | Verification is unchanged in substance (Q-4, Q-5): R attests exactly the bundle bytes it produced; requires the Router's authenticated status to name that digest as delivered; verifies the proof and decrypts with the binary. The verdict records that the requester checked the proof. |
| E-8 | The read-only audit (Q-9) re-checks a call of this mode from R's records alone. |
| E-9 | The mode is fixed per task when the task is created and recorded with it; a sub-worker's task inherits its root's mode; a configuration change affects new tasks only. A call is always verified through the mode it was started in. |
| E-10 | A session succeeds only if the binary exited successfully, its output is complete and nothing of it is left running. The stream closing at the end of a good session is not a failure. |
| E-11 | The existing witness-executor client treats "this purchase already has a requester session" as final: it never asks again. |

### 3.4 Compatibility and mode selection (C)

| Id | Requirement |
|---|---|
| C-1 | **Default mode, and no downgrade without consent.** Setup selects requester-executor when the witness advertises it as generally available. **When requester-executor is unavailable** (the advertisement is omitted, malformed, withdrawn, or marks the mode restricted), **setup stops unless the user explicitly selects witness-executor after acknowledging that SubEtha's executor sees the response plaintext. Non-interactive setup fails without that explicit selection. Capability failures never change an existing selection.** **The one exception** is restricted acceptance (O-5 stage 3): when the witness marks requester-executor restricted and lists the allowed payer addresses, a user **whose own paying address is on that list** may select requester-executor with the explicit acceptance option; setup refuses that option for any other address, and it is never a default. Whatever a toolkit selects, the front refuses a payer who is not on the list. Setup shows both modes' disclosures and the cost (C-4). A configuration written before this increment keeps witness-executor (the mode its user set up under, with that mode's disclosures); it changes only by running setup again. |
| C-2 | **Run time: never the other mode.** A task's mode is fixed (E-9). When a task set to requester-executor meets a witness that does not advertise the mode (omitted, malformed, withdrawn, unreachable description), **the call is refused before anything is quoted or signed** and R says why; it is never executed through the witness's executor, and the task's and the configuration's selection are not altered. R still recovers, verifies and audits existing calls of that mode. The same holds in the other direction. |
| C-3 | The `/hire` sponsored requester stays on witness-executor *(default taken, RE-4)*; the page names the mode of each hire and says why the other mode would hide nothing there. |
| C-4 | Setup states the machine requirement (2 GiB free memory; supported platforms: those with a pinned binary) and that the mode is not recommended on links around 1 Mbit/s or below, where a call can fail after it was paid. |
| C-5 | Delegated hires (delegated-d) work unchanged in the new mode: a sub-worker's calls use the same transport; the budget-tree order and checks are untouched; a lost session stays charged at every ancestor. |

### 3.5 Operations and rollback (O)

| Id | Requirement |
|---|---|
| O-1 | No new public port and no firewall change. The witness host runs no executor and no proof for a call in this mode. |
| O-2 | Rollout is reversible by one switch on the witness: new attaches are refused, attached sessions finish, and the session-state read and every existing route stay reachable. No journal is restored on rollback; session records are kept. |
| O-3 | Session records are never removed while a session is open and are kept at least 90 days after it ends *(default taken, RE-9)*. (Amended 2026-12-06 (coordinator decision): 90 days is a minimum only. No maximum is promised, and the witness does not evict session, execution or grant records today; its description states this as `retention.recordMinDays: 90` and `retention.recordsEvicted: false`, witness design 4.7.) |
| O-4 | Monitoring exposes counts by outcome and refusal reason, concurrent sessions and bytes per session, with no payload, header or address. |
| O-5 | **Stages of availability**, in order. (1) *Unbuilt.* (1a) *Implemented, acceptance pending* (amended 2026-12-06 (coordinator decision): an interim stage between the code landing and A-1 being recorded by task E2 (for zUSDC: A-6 (a), task E3); the code is merged and its automated tests pass, A-1 has not been recorded; it permits nothing that stage 1 does not). (2) *Locally tested*: A-1 met, or **partly met in the one permitted way** — the part not shown locally is exactly the part only a paid run can show (a real Router, provider and payment header in the path), and that incompleteness is written in the acceptance record; A-6 (a) for zUSDC. (3) *Restricted acceptance access*: after stage 2, the reverse proxy on the witness host shown to carry the stream, and the owner's authorization of each host change. **Restricted execution access is enforced**: the Verifier front and the gateway give a session, or an execution of a purchase on a restricted profile, only to a payer on an allow-list; everyone else is refused as if the capability were off. The public description marks the mode (or the asset) as restricted, not as available, and lists the allowed payer addresses, so a toolkit can refuse before anything is bought (C-1). The purchase at the Router is a different matter for zUSDC: Z-15. A-2 and A-7 run in this stage. (4) *Public availability* and the release that makes requester-executor the default: after A-2 (A-7 for zUSDC) succeeded **and, where A-1 was only partly met, after those paid runs have shown its remaining part**. Until then a partly met A-1 is stated as incomplete wherever stage 2 or 3 is claimed (D-5). |
| O-6 | Testnets only (O-3 of the witness requirements). |

### 3.6 zUSDC inbound for the private purchase (Z)

The same private purchase, paid with **zUSDC on Base Sepolia** (`eip155:84532`, asset
`0x32c83780bc6Ac14e8A2938d4Fd192d3721ef3D9f`, 6 decimals) through the Router's existing `subetha-exact` rail and the
SubEtha v2 Coordinator, with the standard EIP-3009 signature. It composes with both execution modes: it changes how
the inbound leg is paid, not who runs the session. Two repositories. Source for the Router part: the design note
`docs/private-subetha-exact-design.md` in the Router worktree (branch `task/private-subetha-exact`, `ec61dc6`); its
claims named here were checked against that code (design section 14).

*Router repository (subetha-labs/subetha-router)*

| Id | Requirement |
|---|---|
| Z-1 | A private profile may declare `subetha-exact` as its source rail (zUSDC on Base Sepolia only). **Default off**: no behaviour changes unless such a profile is configured. Non-private use of such a profile is refused. No Coordinator protocol or code change. |
| Z-2 | **One payment, one order, one issuance.** For this rail the private leg requires the settled payment's identity (the authorization nonce = the Coordinator's order id = the quote id) before it issues the upstream credential, and reserves issuance on it, so a credential signed for one quote cannot be used for another quote, profile or principal, and a payment is never issued against twice (also across restarts and across the Router's other entry). |
| Z-3 | The private leg **records the inbound payer** (the EIP-3009 `from`) for this rail, so F-2's payer check and X-2 work unchanged. A purchase without a recorded payer is refused by the witness, as today. |
| Z-4 | The private leg reports to the Coordinator as the rail's other entries do: release before issuance, completion after a known terminal outcome. A refused or unknown release ends as paid, not delivered, nothing issued. An unknown settlement outcome stays unknown and is never retried or refunded. A failure to create the order at quote time is a clean quote refusal, not a crash. |
| Z-5 | Router tests for the new path: the happy path; replay of a credential on a second quote; wrong asset, wrong recipient, wrong amount; an expired order; the Coordinator failing at quote, at verification and at settlement (unknown, never "not sent"); release refused or unknown; a missing payment identity; the same payment across the two entries. The Router's local payer tool learns the rail, for local runs. The whole existing Router suite passes unchanged. |

*This repository*

| Id | Requirement |
|---|---|
| Z-6 | **What the requester pins for zUSDC**, independently of the quote: network `eip155:84532`; the zUSDC asset address; the EIP-712 domain (`zERC20 USD Coin`, version `1`); the rail; nonce = the quote id; `validBefore` ≤ the quote's expiry; the amount within the mandate's per-call cap **and** within the rail's cap of 20,000 base units (0.02 zUSDC). Any mismatch is refused before anything is signed. |
| Z-7 | **The recipient is not pinned.** For zUSDC the receiving address is the order's own, differs per order, and is taken from the witness Router's quote; the requester cannot check it against a pinned value and **trusts the witness Router's quote for the recipient, bounded by the mandate** (a wrong address loses at most that call's payment; over a task the exposure is cumulative up to the mandate's total, subject to all existing aggregate ceilings). The pins of Z-6 bound the spending; they do not authenticate the destination. The offer that gets signed must still name the same recipient as the quote. For USDC the pinned recipient check is unchanged. |
| Z-8 | The quote-to-purchase window is the order's lifetime (about 120 s). A quote that has lapsed is not signed; the existing "re-read the deadlines immediately before signing" rule applies. |
| Z-9 | The inbound asset is chosen per mandate and recorded in it; a task never changes asset. Setup and configuration select the inbound asset: **USDC stays the default; zUSDC is opt-in** (`--inbound zusdc`), offered only when the witness advertises it for the chosen APIs. A configuration written before this increment reads as USDC. |
| Z-10 | The witness's public description advertises, per catalogue profile, the inbound assets it accepts (network, asset, rail and the Router profile to quote). A toolkit released before this increment keeps reading it and keeps paying USDC. |
| Z-11 | Ledger, verdict, report and toolkit texts name the asset that was actually paid ("test zUSDC" where that is what was paid) with the right decimals and explorer link; nothing says "USDC" for a zUSDC payment or the reverse. |
| Z-12 | The public `/hire` page and its sponsored requester stay on USDC (and witness-executor); the live demo's own paid runs stay on USDC. |
| Z-13 | **Operations.** The witness Router is configured for the rail with a **dedicated, separately revocable Provider registration of its own** (for example `router-witness`) and that registration's own token. **The main facilitator token is never placed on the public demo host** (owner rule). Rollout of the rail on the witness Router follows the Router's drain rule (no purchase in flight). |
| Z-15 | **Restricted stage: execution is restricted, the zUSDC purchase is not.** The Router has no per-profile restriction by principal or payer (its principals are one static map and every principal may quote every enabled profile), so during restricted acceptance a zUSDC profile that is merely unlisted can be bought by anyone who holds the published witness principal and guesses the profile id. **Such a buyer pays and then cannot execute: paid, not verified, nothing refunded.** This residual exposure is stated in the runbook and in the acceptance record. It is bounded by limits that exist in the Router today and **must be set for the witness's zUSDC profiles**: the rail's per-payment cap (0.02 zUSDC), its per-source request rate and unresolved-order limits and its settle budget, and the Router's concurrent-session limit. A toolkit never creates the exposure: it buys in zUSDC during this stage only when its own payer is on the published allow-list (C-1). An enforced purchase restriction in the Router is not required by this increment. |
| Z-16 | *(Added after phase 1 approval at the owner's direction; reviewed with the design. Recommended; cut-able; on by default when configured.)* **Buyer-side recipient check through the Coordinator.** When the requester is configured with the Coordinator's origin and the witness Router's Provider id (pinned at setup), then for every zUSDC payment, after signing and **before the authorization is released to the Router**, it asks the Coordinator whether the recipient is an open order of that Provider, and releases the authorization only on an explicit yes. Anything else — no, an error, a timeout, an unreadable answer — is a refusal before release: the Router receives nothing; the call is recorded as signed and not released, its reservation stays charged like every signed call's, and it is never bought again automatically. The result is recorded per call and shown in the verdict (verified by the Coordinator / not configured / refused / unavailable). With the check, Z-7's trust becomes "trust the Coordinator's statement that this recipient is an open order of the pinned Provider" — a statement, not a cryptographic proof: the requester relies on the Coordinator's truthful statement and on the Provider identity recorded at setup. **The check has a cost that must be disclosed before signing:** the signed authorization is sent to the Coordinator first, and whoever holds a signed authorization may be able to submit it; so a refused, failed or timed-out check cannot establish that nothing was paid, and such a call is counted as spent with the payment outcome unknown. The requester bounds the remaining lifetime of any zUSDC authorization it signs (design: 150 s). The Coordinator learns the requester's address and the authorization before the Router does. The payer never learns the Provider's withdrawal address. If the Coordinator's endpoint cannot be relied on (design: to be established first), Z-16 is dropped and D-6 applies unchanged. |
| Z-14 | Funds are test funds on Base Sepolia only. The paying key holds test zUSDC obtained by mint → approve → wrap of test USDC; that key needs a little test ETH for those three transactions (paying with the EIP-3009 signature itself needs none). |

### 3.7 Disclosures (D)

Exact strings are the design's; they must say the following and are shown before signing, in every verdict of the
mode, in the witness's public description, on `/hire` (D-4) and in the README.

| Id | Requirement |
|---|---|
| D-1 | **Must be said, new mode:** the requester runs the TLS session and the proof on its own machine and SubEtha's executor is not used; the execution protocol does not disclose the response body to SubEtha's Verifier or front; the Verifier sees the request including the payment header, the status line and the receipt header; SubEtha's Router issued that header and the request stays on the witness host; the provider sees SubEtha's address, not the user's; the requester later supplies the response to the worker, and whoever operates that worker or the provider — SubEtha, if it does — learns it; the session cannot be repeated, so a dropped connection, a stopped machine or a very slow link after the attach means paid, not verified, not refunded; the claim trusts SubEtha and its network path to the provider. |
| D-2 | **Must be said, both modes, unchanged:** no refund; the outcome can be unknown; the verification is a statement to someone who trusts SubEtha, not a portable or trustless proof. |
| D-3 | **Must not be claimed, anywhere:** "private from SubEtha" or "SubEtha sees nothing" without the request caveat; "SubEtha never sees the response" or "only you and the provider see the response"; "no plaintext on the witness host"; "trustless", "portable proof", "zero-trust"; "the payment header never leaves your machine"; "anonymous"; "end-to-end encrypted from SubEtha" for the request; "exactly once" beyond the operational statement; anything about the next increment (section 11) as if it existed. A quoted negation or a non-claim that names such a phrase is allowed. |
| D-4 | `/hire` says that its sponsored requester uses witness-executor mode, that the toolkit offers the other mode, and that on the page it would change nothing because SubEtha is the requester and operates the demonstration workers. |
| D-5 | Every description states the stage of O-5 that is true, separately for the mode and for zUSDC, in these words: "not built"; "implemented; automated tests passed; acceptance A-1 pending; not enabled on the public witness" (amended 2026-12-06 (coordinator decision): the interim stage 1a of O-5, used until A-1 is recorded by task E2; for zUSDC the same stage reads "implemented; automated tests passed; acceptance A-6 (a) pending; not enabled on the public witness", used until A-6 (a) is recorded by task E3); "built and locally tested; not enabled on the public witness" (adding "local acceptance incomplete: no Router in the local run" while A-1 is only partly met); "in restricted acceptance on the public witness; not generally available"; "available on the public witness". |
| D-6 | **Must be said when zUSDC is chosen** (at setup and before signing): "For zUSDC the receiving address differs per order and the requester cannot check it against a pinned value; it trusts the witness Router's quote for the recipient, bounded by the mandate." **And the consequence, plainly:** a malicious or compromised Router can direct signed zUSDC payments to an attacker-controlled recipient; the requester cannot establish that an address was prepared by the Coordinator; the per-payment pins bound the spending but do not authenticate the destination; the loss can accumulate to the mandate's total, subject to all existing aggregate ceilings. USDC retains recipient pinning. Neither asset guarantees delivery. Also: at most 0.02 zUSDC per payment; about 120 s from quote to purchase. |
| D-7 | **May be claimed with zUSDC inbound:** each order has its own receiving address prepared by the SubEtha v2 Coordinator, so the Router's receipts do not collect at one public address. **Must be said with it:** the payer address, the recipient address, the amount, the token, the transaction and the time remain public on chain; the Coordinator sees the payment authorization and the order; the Router knows the destination and the price. **Must not be claimed:** "anonymous", "untraceable", or "private payment" without that qualification. |

## 4. Threats: what must not be possible

| Id | Must not be possible | Covered by |
|---|---|---|
| T-1 | A stranger, or a caller with a wrong token, owner key or signature, causes any byte to reach a Verifier or consumes its accept | F-2 |
| T-2 | A valid principal attaches to another payer's purchase | F-2 |
| T-3 | A captured session request is used again, at another witness, for another purchase or after its expiry, to any effect | F-2, F-4 |
| T-4 | Two attaches, or an attach and a witness execution, both reach the Verifier or the provider | M-3, F-4 |
| T-5 | Idle, slow or half-open connections, slow unauthenticated clients, many purchases attaching at once, or a valid principal attaching from many addresses hold more than the published limits, leak capacity, or consume a Verifier accept without a valid claim | F-6 |
| T-5a | A witness (or anyone on the path) that omits, garbles or withdraws the mode's advertisement gets a call executed by SubEtha's executor without the user's explicit, acknowledged choice of that mode | C-1, C-2 |
| T-6 | A stream larger or longer than the limits is forwarded | F-6 |
| T-7 | The front is made to connect to anything but the purchase's loopback Verifier | F-3 |
| T-8 | A session lost after the provider may have been paid is run again, or is reported as verified | M-4, E-4 |
| T-9 | The front (or anyone on the path) makes R record a call as verified that the Router did not attest for R's own bundle, or that R's own proof check and decryption did not accept. *(It can drop, delay or corrupt the stream — the call then fails, paid — observe what the Verifier observes, and learn R's address. It adds no power SubEtha's Verifier does not already have.)* | E-7 |
| T-10 | R's forwarder is reachable from another host. *(Another local process of R's machine can make a call fail; it cannot complete a session. Local users of R's machine are inside R's trust boundary.)* | E-2 |
| T-11 | A changed `delivery` binary is run | E-3 |
| T-12 | Response plaintext remains on R outside E-6's rule, or an executor or prover outlives R unnoticed, or R signals or deletes on an ambiguous identity | E-5, E-6 |
| T-13 | R's keys, tokens or signatures are sent anywhere but the configured witness origin, or R's funding key signs a text R did not build from its own record | E-2, F-2 |
| T-14 | R attaches again after the purchase's claim was consumed, or retries without bound | E-4 |
| T-15 | A slow authentication or a slow record write lets a session start past its deadlines | F-4 |
| T-16 | A value of a header, key, token, signature or payload appears in a log, a record of the front, or an error | F-7 |
| T-17 | A zUSDC credential signed for one quote is accepted for another quote, profile, principal or amount, or a payment is issued against twice | Z-2 |
| T-18 | The requester signs a zUSDC payment for another network, asset, domain, nonce or validity than it pinned, above the mandate or the rail cap, or after the quote lapsed; or a USDC payment to a recipient other than the pinned one | Z-6, Z-8 |
| T-19 | The main facilitator token, or any facilitator token's value, reaches the demo host's public surface, a log, the repository or a report | Z-13, F-7 |
| T-20 | A zUSDC payment is reported as USDC (or the reverse), or with wrong decimals | Z-11 |

## 5. Acceptance criteria

| Id | Criterion |
|---|---|
| A-1 | **Local end to end** with the real binary on both ends and no funds: one call goes through quote, purchase, final order, attach, session, proof, attest, record and decryption and is recorded verified; the audit finds no disagreement; marker strings placed in the payload and the header appear in no file or log of the front or the gateway. With a real local Router where that can be composed from the Router's own test fixtures; otherwise the closest run (real Verifier, facts supplied by a double) is recorded as **partly met**, and says so: that is permitted only when the missing part is exactly what a paid run alone can show (a real Router, provider and payment header in the path); it allows restricted acceptance but not public availability, which then needs A-2 (and A-7) to show that part (O-5). Evidence is synthetic (fixture CA). |
| A-2 | **First paid testnet run** — the real acceptance, **paid in USDC**, in restricted acceptance access (O-5 stage 3): from a user machine through the public witness origin, one hire with at least one call in the new mode: the call verified, the audit clean, both payment legs visible, the witness host showing a session record and **no** execution for that purchase; and the named refusals shown for real: a wrong payer signature and a wrong owner key connect nothing. |
| A-3 | Every threat of section 4 has a test that fails if the property is broken; the counters those tests assert on (payments, purchases, Verifier accepts, bytes delivered to the Verifier, binary starts) are kept outside the code under test. Crash tests kill real processes. A skipped test is not a passed test. |
| A-4 | With the mode off, the whole existing test suite passes unchanged, and the pre-increment toolkit completes a hire against the changed witness. |
| A-12 | **Recipient check (Z-16, when it ships).** Against a stand-in Coordinator: a recipient that is not an open order of the pinned Provider, another Provider's order, an error, a timeout and an unreadable answer each refuse the call before the authorization reaches the Router (the Router double receives no purchase), with the reservation kept and no repurchase. The zUSDC paid run A-7 records the check as verified by the Coordinator. |
| A-8 | **Combinations.** Local integration demonstrates a verified call in each of the four combinations: both modes × both assets (on doubles; with real binaries where A-1 and A-6 provide them). |
| A-9 | **Rollback.** Switching the capability off during an active session lets that session finish, rejects new attaches, preserves authenticated retrieval of session state and every claim, and permits no second execution or session for a claimed purchase after a restart or after the capability is enabled again. Shown by test, and once on the witness host during A-2. |
| A-10 | **No downgrade.** Setup with an omitted, a malformed and a withdrawn advertisement: stops (interactive: until the explicit, acknowledged selection; non-interactive: fails); an existing selection is unchanged in each case; a run-time call of a requester-executor task is refused before anything is signed (C-2). |
| A-11 | **Limits.** Slow unauthenticated clients, and a valid principal using many addresses, stay within F-6's published limits and consume no Verifier accept. |
| A-5 | The measured costs are stated where the user decides (C-4), and the limits of F-6 are the ones in force. |
| A-6 | **zUSDC, local.** (a) Without any secret: the Router's tests of Z-5 against its fixture Coordinator, and this repository's tests of Z-6…Z-11 against doubles. (b) With the owner's prerequisites of section 9.3 (a Provider token and a funded payer on this machine): a local Router with the rail enabled against the real testnet Coordinator, one private purchase paid in zUSDC, through quote (showing the per-order address), purchase, session, attest and decryption, with the order shown released and completed. (b) waits for the owner; until then A-6 is recorded as (a) only. |
| A-7 | **zUSDC, first paid run on the witness** — the real acceptance of section 3.6: one hire from a user machine through the public witness, paid in zUSDC, in requester-executor mode: verified, audit clean, the inbound payment visible on chain to the order's own address, the record and the report saying "test zUSDC". Waits for the owner's actions of section 9.3. |

## 6. Non-goals

The hired worker as executor (section 11). MPC TLS mode through the front (proxy only, as the gateway today). Any
change to the `delivery` binary, its packages or its pins. Any Router change other than Z-1…Z-5. Reconnecting or
resuming a dropped session. A portable or trustless proof. Hiding the request or the payment header from SubEtha.
Hiding R's address from SubEtha. Estimating the link speed. POST bodies; response bodies over 704 bytes; TLS 1.3
(unchanged limits). Windows and x86-64 (no pinned binary). Mainnet. Switching `/hire` to the new mode or to zUSDC.
For zUSDC: any Coordinator change; a buyer-side check of the per-order address; ordinary (non-private) purchases
over the rail; payments above 0.02 zUSDC; other networks or assets; hiding the payer, the amount or the time.

## 7. Not verified (carried into the design and the tasks)

- That the witness host's reverse proxy (Caddy v2.11.9) carries the stream: passes the upgrade, flushes at once,
  applies no timeout under 180 s to it and keeps live streams across a reload. The spike used a stand-in proxy.
- The whole path with a real Router, a real provider and a real payment header (A-2).
- Proof cost on Linux arm64 as a requester platform and on machines with 8 GB of memory.
- That the Router refuses a purchase for lack of session capacity before settling the inbound payment (one line read).
- That the Verifier cannot see the response body in proxy mode (taken from the existing requirements).
- That core dumps can be disabled for the binary's processes on every supported requester platform without a
  change to the binary (the design's method is to be shown on macOS and Linux).
- For zUSDC: that the Coordinator rejects an unknown recipient at its public verification endpoint (the note marks
  it inferred; not relied on); where the existing `router-local` Provider token is kept on this machine (by file
  name only; not looked up); that the two demo APIs' zUSDC profiles price within 0.02 zUSDC including the fee (the
  USDC prices are 0.011 and 0.002).

## 8. Cut order (an ordering of value, not a schedule)

If scope must shrink, least valuable first: the cross-check of the session's own plaintext against the decrypted response (design) →
Linux arm64 as a verified requester platform → enabling on the public witness (ship switched off, described per D-5).
zUSDC inbound (3.6) is in scope, not optional; if something more must go after all of the above, it goes last, and
within it A-7 (the witness rollout, which waits for the owner anyway) before A-6 (b) before the code.
**Never cut:** F-2, F-3, F-4, M-3, M-4, F-6, E-2, E-3, E-4, E-5, E-6, the disclosures (D-1…D-7), M-5, the
reverse-proxy check of O-5, and — whenever zUSDC ships at all — Z-2, Z-3, Z-6, Z-7's disclosure and Z-13.

## 9. Owner decisions

The owner does not confirm between phases for this increment (2026-12-05). Decisions below are either the owner's,
or **defaults taken that the owner may overrule** at any time; nothing waits for an answer except section 9.3.

### 9.1 Decided by the owner

| Id | Decision |
|---|---|
| RD-1 | The small form: **R = payer = executor**. The hired worker as executor is a later increment (section 11). |
| RD-2 | **Default mode = requester-executor**, with witness-executor kept, not removed (C-1). The toolkit release that makes it the default is published only after A-2 is recorded. |
| RD-3 | The published binary is unchanged (M-6). |
| RD-4 | **The schedule constraint is removed**: the work proceeds in order and no "never cut" item is dropped for a date. |
| RD-5 | **zUSDC inbound is in scope** (section 3.6). |
| RD-6 | Gates are independent reviews of each phase and of each implementation section; no owner confirmation between phases. |
| RD-7 | The main facilitator token is never placed on the public demo host (Z-13). |

### 9.2 Defaults taken (owner may overrule)

| Id | Question | Default taken |
|---|---|---|
| RE-1 | Does the front ride on the existing HTTPS port, or get a port of its own? | The existing port (O-1); the design's fallback wire format if the reverse proxy cannot carry the first choice |
| RE-2 | Is a loopback-only, one-connection, short-lived listener on R compatible with G-5? | Yes (M-2), and the README says so |
| RE-12 | What happens when requester-executor is unavailable? *(Default taken after the phase 1 review; replaces the earlier "falls back automatically, and visibly".)* | **No silent fallback** (C-1, C-2): setup stops unless witness-executor is explicitly selected with the plaintext acknowledgement; at run time the call is refused before anything is signed |
| RE-13 | How are A-2 and A-7 run before general availability? | Restricted acceptance access: execution enforced for an allow-list of payer addresses, published with the "restricted" mark (O-5, C-1). A partly met A-1 permits this stage in the one way O-5 states; public availability then needs the paid runs to show the rest. For zUSDC the purchase itself cannot be restricted in the Router as it is; the exposure is disclosed and bounded by the profile's existing limits (Z-15) rather than by a new Router restriction |
| RE-4 | Does the public `/hire` page change? | No: it stays on witness-executor and on USDC (C-3, Z-12) |
| RE-7 | Toolkit release: version and npm publication? | `0.2.0`; published only after A-2 (publication itself is the owner's action, 9.3); the binary packages stay `0.1.0` |
| RE-8 | The plaintext cross-check (section 8): required, or cut-able? | Cut-able; the digest is recorded even if the verdict does not require it |
| RE-9 | Retention of session records on the witness? | At least 90 days after the end; never while open (O-3). (Amended 2026-12-06 (coordinator decision): no maximum is promised; records are not evicted today.) |
| RE-11 | Slow links: document only, or refuse the mode below a measured speed? | Document only (C-4, D-1) |
| ZD-1 | zUSDC recipient trust | Trust the witness Router's quote for the recipient within the mandate cap (Z-7, D-6); no buyer-side check is asked of the Coordinator team |
| ZD-2 | Which facilitator credential the witness Router uses | A dedicated witness Provider (`router-witness`) with its own token (Z-13) |
| ZD-3 | Cap and window | Keep 0.02 zUSDC per payment and about 120 s (the demo APIs cost 0.011 and 0.002) |
| ZD-4 | Default inbound asset | USDC; zUSDC is opt-in per setup (Z-9) |
| ZD-5 | Recipient check through the Coordinator (owner direction, 2026-12-05: the payer should not learn the Provider's withdrawal address, so a Coordinator-side statement is preferred) | Z-16: on by default when configured, cut-able. With it, D-6's sentence becomes "the receiving address was confirmed by SubEtha's Coordinator as an open order of the witness Router's Provider registration; the requester cannot verify it cryptographically"; without it D-6 as written. Stronger forms later, in the owner's order of preference: a Coordinator-signed order statement, then (not preferred) disclosing the per-order salt |

### 9.3 Owner actions that work waits for (the implementers cannot do these)

| Id | Action | What waits for it |
|---|---|---|
| OA-1 | Approve each change to the demo host for the requester-executor rollout: the reverse-proxy route, the switch, the service restart | A-2 |
| OA-2 | Register a dedicated Provider for the witness Router on the Coordinator (`router-witness`: registration, activation, settle-caller registration) and place its token file (mode 0600) on the demo host; never the main token | A-7 |
| OA-3 | Approve the Router build with Z-1…Z-5 on the witness Router (merge in the Router repository, drain, the profile and the two environment settings, restart) | A-7 |
| OA-4 | For the local run A-6 (b): say which Provider token file on this machine may be used (the existing `router-local` registration, or a new one), by file name only | A-6 (b) |
| OA-5 | Fund the paying key(s) with test zUSDC on Base Sepolia: test ETH for three transactions, then mint → approve → wrap of test USDC (at least 0.05 zUSDC for a hire of a few calls) — for the local payer and for the user machine of A-7 | A-6 (b), A-7 |
| OA-6 | npm publication of the toolkit release; merges in both repositories | release |

## 10. (Moved.) zUSDC inbound

Formerly "optional, not included". It is in scope: requirements Z-1…Z-16 (section 3.6), disclosures D-6 and D-7,
threats T-17…T-20, acceptance A-6 and A-7, decisions ZD-1…ZD-4, owner actions OA-2…OA-5.

## 11. Next increment (not included): the hired worker as executor

The worker W would run the session and the proof and attach to the front itself. R may be offline after delegation;
SubEtha's front and Verifier must remain online. W could keep the response from R until it chooses. It would add a
holder-scoped attach, W-side key or envelope handling (delegated-d section 9), a bundle return path from W to R and
W-side crash rules. It relaxes **G-1** (W receives the final order, which contains the payment header, and learns a
front address), **K-7** (the worker service then holds a payment credential for one call) and **G-3 in spirit** (W
cannot choose the target, but controls whether and when the paid call runs and sees the plaintext before R). R
could no longer detect W keeping or sharing the plaintext. None of this exists; no claim may refer to it (D-3).

## Appendix A. Evidence: transport spike B0 (2026-12-05), facts only

Result: **pass with conditions.** One Mac (macOS arm64), loopback only, the pinned npm binary (sha256 verified),
proxy mode with the Router's Verifier settings, the binary's fixture provider, hand-made inputs. **No Router, no real
provider, no payment, and not the real reverse proxy** (a Node HTTPS proxy stood in).

- Session, proof, verification and decryption completed (body hash equal) on every path tried, 26 of 26 repeats:
  direct; a raw relay; an HTTP/1.1 upgrade with authentication before the Verifier is dialled; TLS + reverse proxy
  + upgrade; TLS + reverse proxy + WebSocket.
- Session time: 0.20 s direct; 0.39–0.41 s through TLS + proxy; 6.9 s at 300 ms round trip; 18.6 s at 1 Mbit/s;
  23.1 s with both. About 20 round trips. Longest idle gap 25 ms on loopback, 3.8 s in the worst case.
- Bytes per session: about 631 KB to the Verifier and 1.64 MB from it; 1.22 MB and 2.38 MB at near-maximum sizes.
- Proof: 4.1–4.3 s, 1.48 GiB peak memory; verification and decryption 1.9 s at about 1.25 GiB. Executor and
  Verifier about 190 MiB each during the session (about 730 / 560 MiB at near-maximum sizes).
- Half-close is not needed. A drop early in the session ends both ends within 250 ms. A drop late in the session
  left the Verifier waiting until its timeout when only a half-close was passed on, and ended it in 0.4 s when the
  relay closed its side fully. A second attach after a drop is refused and the Verifier no longer accepts. Clients
  that never authenticate cause zero Verifier connections. A bare connection to the Verifier's port, bypassing the
  relay, ends the session.
- Consequences taken into the requirements: F-2, F-4 (connect only after authentication and the claim; never
  release the claim), F-5 (close fully; nothing forwarded early), F-6 (8 MiB, 30 s), C-4 and D-1 (below about
  1 Mbit/s the session can outlast the payment credential's 40 s minimum lifetime), O-5 (the real reverse proxy is
  still to be checked).
