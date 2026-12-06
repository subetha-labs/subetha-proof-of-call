# Review 1 of `specs/worker-executor-requirements.md` (revision 1)

Independent review (Codex CLI, read-only), 2026-12-05. Copied verbatim; applied in revision 2 of the requirements.

REQUEST_CHANGES

The mechanism can support the owner’s goal with qualified attribution. A verified call establishes—subject to trust in SubEtha’s Router, Verifier and provider-facing network path—that the designated request received the proved response under this purchase, and that R verified and decrypted it. **The proof itself does not identify the worker.** Attribution additionally requires the execution grant, the witness’s record of the attaching key, and the worker’s signature over the exact bundle digest.

Even together, these do not prove which person or machine executed the call, exclude collusion or outsourcing, prove honest use of the response, or guarantee delivery. The document mostly recognizes these limits, but several normative claims and acceptance criteria contradict them.

1. **MUST — WD-3, WM-6, WW-6, WA-2: attribution is claimed without requiring attribution evidence.**  
   **Scenario:** W returns a valid bundle with an invalid execution statement. WM-6 correctly permits call verification with attribution failure; WD-3 nevertheless permits saying that W’s key signed the returned proof. WA-2 simultaneously requires “no verified verdict” and verification for this case.  
   **Change:** Define separate predicates for call verification and worker attribution. Permit WD-3’s worker-specific claim only when the matching grant, authenticated session record and bundle statement all validate. Split WA-2’s expectations accordingly, including missing/mismatched session records and colluding workers.

2. **MUST — WW-1, WW-8, WR-8, §4: worker capacity admission and dishonest-requester losses are underspecified.**  
   **Scenario:** Two hires receive capability acceptances while W is idle; both later buy credentials. One-proof-at-a-time does not ensure either can finish before its deadline. A malicious requester can also reserve work and disappear, replay execution submissions, or submit malformed orders repeatedly. Existing `worker-service/src/service.ts` bounds task admissions, but that does not define the new executor’s resource limits.  
   **Change:** Require an atomic, expiring reservation before each purchase—or serialize the entire worker execution lifecycle with an equivalent bounded reservation. Specify binding to hire/call/order, idempotent submission, expiry and release, maximum sessions/proofs, execution time, retained bytes and bundle retention when R disappears. Require W to validate the grant, final-order digest, accepted call and allowed witness origin before launching. State the worker operator’s unpaid compute/availability exposure and its configured bounds; add adversarial-requester tests.

3. **MUST — WF-5, WT-8, WM-4, §0: resource isolation and loss bounds are overstated.**  
   **Scenario:** A worker holds valid granted sessions open until their deadlines, occupying the payer’s permitted slots. Multiple permitted principals can fill the witness’s global capacity. Counting against both payer and worker limits bounds consumption; it does not prevent exhaustion or guarantee availability to others. Repeated distinct approved calls can also lose the entire remaining mandate budget, not merely one call’s price overall.  
   **Change:** Replace “cannot exhaust” with explicit bounded-consumption claims. State per-call financial loss, aggregate loss under task/ancestor ceilings, and possible availability loss up to configured capacities and deadlines. Clarify that the financial bound excludes confidentiality loss from sharing plaintext. Test saturation and capacity release without claiming starvation freedom.

4. **MUST — §7, WR-6, WO-3, WA-1/WA-8: critical feasibility assumptions lack complete early gates and fallbacks.**  
   **Scenario:** Cross-party sessions cannot be attested through the unchanged Router; registration and hand-over consume the credential margin; or the intended worker host cannot prove within its resources. Implementation could proceed substantially before discovering that the promised deployment cannot work.  
   **Change:** Make these explicit design-exit experiments with recorded pass/fail evidence:
   - Real Router acceptance of R’s attestation after W executes the exact order.
   - End-to-end registration, hand-over, attach and session timing against actual credential expiry; existing 30-second pre-attach and 10-second gate margins are not a hand-over measurement.
   - Worker-host proof time, peak memory and containment under representative concurrent services, before paid use on that host.

   State fallbacks: keep the mode disabled/restricted, select a measured supported worker host, or return for a scope revision. Do not silently change executor or relax verification. The inherited uncertainty about Verifier body visibility also needs an explicit evidence gate for the owner’s privacy claim.

5. **MUST — WC-3, WA-4: an unchanged old worker cannot promise a new explicit refusal.**  
   **Scenario:** A pre-increment worker receives a new mode field or protocol version. Its MCP schema/parser may reject it generically or ignore an unrecognized outer field; it cannot be required retroactively to return `mode_unavailable`. Current MCP acceptance forwarding only knows the existing fields.  
   **Change:** Put the compatibility obligation on the new requester: absent or invalid signed capability is locally classified as unavailable before quoting. Test against an actual old worker. Preserve its existing-mode behavior without requiring new responses from old code.

6. **MUST — WT-3, WT-6, WT-7, WT-11/12, WA-9: the threat table mixes enforceable guarantees with honest-client behavior.**  
   **Scenario:** A malicious worker deliberately logs or leaks its credential, runs a modified binary, or signs cooperation with another worker. A malicious payer signs two grants. The protocol cannot prevent these actions merely because the supplied applications prohibit them. Section 4 elsewhere explicitly allows credential leakage and off-session misuse.  
   **Change:** Separate protocol enforcement, supplied-client safeguards and admitted adversary capabilities. For example, WT-3 should forbid **acceptance of a substituted request**, not any off-session target change; WT-12 should distinguish the honest requester’s durable latch from the witness’s enforceable one-claim rule. Scope retention tests to application-controlled artifacts, with unlinking/memory/swap limitations. WA-9 should test enforceable outcomes rather than impossible universal prohibitions.

7. **SHOULD — WE-3, WG/WF/WR: requester registration belongs in the normative requirements.**  
   **Scenario:** An implementation satisfies WF-1’s checks conceptually but has no authorized way to obtain Router purchase facts because W has neither `ownerKey` nor Router credentials. Registration currently appears only in the recommendation.  
   **Change:** Require R-authenticated registration before hand-over, binding immutable purchase facts and the grantee; specify restart, duplicate-registration and expiry behavior. Registration must not accidentally consume the session claim. Treat giving W `ownerKey` as a requirements revision, not an implementation fallback under WM-2/WW-3.

8. **SHOULD — §10: the contradiction/update inventory is incomplete.**  
   **Scenario:** Updating only the listed clauses leaves old text governing the new flow inconsistently.  
   **Change:** Add at least:
   - Witness G-5: W now initiates witness connections.
   - Witness K-2/K-3 and K-6: signed capability/version and outcome-only supplied transcript.
   - RE E-4/E-6 and design §5: different retry/restart and plaintext-retention rules on W.
   - RE E-7: R attests bytes W produced.
   - RE T-2: a valid grantee intentionally attaches to another payer’s purchase.
   - RE RD-2 if WE-1 changes the default.

   Also flag strict wire compatibility: `verifier-session.ts` rejects extra view keys. Adding an attaching-key field requires an explicit version/compatibility strategy, not simply extending every existing response.

9. **SHOULD — WDD-2, WO-3, WA-8: distinguish protocol privacy from demonstration operator privacy.**  
   **Scenario:** The demonstration worker runs on a SubEtha-operated host. SubEtha then sees plaintext as W, despite not receiving it through the Verifier/front. Section 2 acknowledges this, but WA-8 only requires “another host.”  
   **Change:** Require an independently operated worker for evidence claiming that SubEtha does not see the body; otherwise label the run as demonstrating only Verifier/front non-disclosure.

10. **SHOULD — §8: reduce scope before weakening evidence.**  
    **Scenario:** Nested hires and both inbound assets expand protocol and recovery combinations before the basic cross-host path is demonstrated.  
    **Change:** Start with one worker, one call at a time, USDC, restricted testnet acceptance. Cut nested hires and zUSDC first. Keeping WA-8 cuttable is honest only with the existing “switched off, locally tested” limitation.

**Positions on the open decisions**

- **WE-1 — Disagree:** once validated and public, propose worker-executor for new hires when supported, with WD-1 acknowledged; it delivers the owner’s product property. Preserve existing configurations and require explicit choice when unavailable.
- **WE-2 — Agree:** “execution grant” accurately describes the authority without conflicting product terminology.
- **WE-3 — Agree:** keep `ownerKey` with R; make authenticated registration normative and remove the casual fallback.
- **WE-4 — Agree:** one grant and no execution retry minimize ambiguity; distinguish this from idempotent record/bundle retrieval.
- **WE-5 — Agree:** keep `/hire` unchanged; demonstrate the property through an independently operated worker.
- **WE-6 — Agree:** payer-only restricted admission is sufficient, provided both payer and attaching-key resource limits apply.
- **WE-7 — Agree:** sign capability and mode into acceptance; capability is a commitment, not proof of capacity or a reservation.
- **WE-8 — Agree:** outcome-only feedback avoids redundant plaintext transfer; explicitly version the supplied transcript and retain R-side quote matching.

Could not verify: live Router attestation behavior, provider credential consumption semantics, deployment timing, worker-host memory/containment, reverse-proxy behavior, or actual Verifier non-visibility of response bodies. This was a read-only review of the requirements, referenced specifications, committed session contract and relevant worker/requester code; no files changed and no runtime tests were executed.
