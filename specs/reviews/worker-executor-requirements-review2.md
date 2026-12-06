# Review 2 of `specs/worker-executor-requirements.md` (revision 2)

Independent review (Codex CLI, read-only), 2026-12-05. Copied verbatim; applied in revision 3 of the requirements.

REQUEST_CHANGES

Revision 2 substantially improves attribution, adversarial-worker limits, compatibility, and admission. Three contradictions still need correction before this is an approved basis for design.

1. **MUST — §8, WC-4, WA-8, WA-10, WDD-12: the cut order conflicts with S2’s prerequisites and acceptance.**  
   **Problem:** S2 starts only after S1 is demonstrated, including WA-8. Yet §8 permits cutting WA-8 before S2, yielding a switched-off, locally tested increment, while WA-10 still requires a paid zUSDC run in restricted acceptance. S2 is also described both as “not cut” and as the last item to cut.  
   **Scenario:** The team cuts the paid USDC run and retains S2. It cannot satisfy both the prescribed sequence and S2’s paid acceptance without violating the stated cut outcome.  
   **Proposed change:** Preserve zUSDC’s product priority, but distinguish retained implementation from completed acceptance. If WA-8 is deferred, S2 may be implemented and locally tested, but its paid acceptance and availability remain pending; explicitly permit that development sequence. Alternatively, retain WA-8 as a prerequisite whenever S2 is completed.

2. **MUST — WW-8, WW-9, WA-5: idempotent hand-over conflicts with reservation expiry.**  
   **Problem:** WW-8 requires an identical hand-over to return the same state/result, but also refuses any hand-over without a live reservation. It does not distinguish reservation capacity from capacity occupied by an admitted execution.  
   **Scenario:** W accepts a hand-over just before expiry; its acknowledgment is lost. The identical request arrives after expiry while proving continues. The requirements simultaneously demand replay success and refusal, and “expiry frees its capacity” can admit competing work before the first execution finishes.  
   **Proposed change:** Define the transition from reserved to admitted/running. Reservation expiry frees only unconsumed reservations; admitted work holds execution capacity until completion or termination. An authenticated identical replay returns existing state without starting work, regardless of the original reservation expiry, within an explicit record-retention period. Add these boundary cases to WA-5.

3. **MUST — WX-4, WDD-2, WD-1, WD-5, WA-9, §1–2: withdrawing a privacy claim does not resolve the mandatory privacy property.**  
   **Problem:** WDD-2 requires that SubEtha not see the response body. WX-4’s fallback merely changes product wording, while §1–2 and the never-cut disclosures still require protocol non-disclosure. Public availability is possible without WA-9. The fallback also treats “not demonstrated” and “demonstrated false” alike.  
   **Scenario:** WX-4 finds that the Verifier receives the response body. The document permits proceeding with “SubEtha’s executor is not used,” although the owner’s required property is false.  
   **Proposed change:** Retain claim withdrawal for both modes, but distinguish inconclusive evidence from contrary evidence. Neither satisfies WDD-2. Until the property is demonstrated, do not mark the owner’s privacy requirement met or release this increment as satisfying it; an actual privacy failure requires correction or an explicit scope revision. Make all disclosure text conditional consistently.

4. **SHOULD — WG-6, WG-4, WA-3: identical registration replay has conflicting terminal-state rules.**  
   **Problem:** Identical registration must return the same answer, but registration after a claim or execution must be refused. Expiry further makes the original answer potentially misleading.  
   **Scenario:** R replays the identical registration after W attached, or after the grant expired. Different implementations can legitimately choose opposite responses.  
   **Proposed change:** Separate retrieval of an existing registration from creation of a new registration. Identical authenticated replay returns the existing identity and current status without renewing authority or consuming capacity; new registration after claim/execution is refused.

5. **SHOULD — WT-1, WT-10, WG-4…WG-6, WU-1, WA-12: the enforcement table needs precise scope.**  
   **Problem:** WT-1 literally forbids every caller without a grant from reaching a Verifier, including the preserved payer-authenticated path. Also, WT-10 and inherited F-7 forbid signatures in witness records, while “registered grant” storage is not distinguished from storage of its signed wire representation.  
   **Scenario:** A legitimate payer attach fails WT-1’s literal acceptance test; an implementer persists signed grants and violates WT-10.  
   **Proposed change:** Scope WT-1 to the grantee admission path. Specify that witness registration records retain permitted fields/digests and validation results, with signatures checked transiently; R may retain its signed grant under WG-6.

6. **SHOULD — WA-1, WW-7, WD-2: the payload-marker test overstates model isolation.**  
   **Problem:** WA-1 requires payload markers in no model input, although the document permits the worker’s model to receive response text. Credential isolation and legitimate response use are different requirements.  
   **Scenario:** The supplied worker passes a verified session response to its model to answer the task; the credential remains isolated, but WA-1 fails.  
   **Proposed change:** Require the credential marker never to enter model input. Scope payload-marker restrictions to prohibited logs and retained artifacts, allowing the response use disclosed by WD-2.

The ten round-1 findings are addressed as follows:

| Round-1 finding | Status | Requirements checked and conclusion |
|---|---|---|
| 1. Attribution evidence | **Resolved** | WM-6, WW-6, WR-3/7, WD-3, WT-6, WA-2 clearly separate verified calls from attributed workers, including missing records and collusion. |
| 2. Worker admission and requester abuse | **Partly** | WW-4/8/9/10, WR-8, WA-5 introduce meaningful validation and bounds. Reservation consumption and replay after expiry remain contradictory: finding 2 above. |
| 3. Resource isolation and loss bounds | **Resolved** | WM-4, WF-5, WT-8, §4.3, WA-6 distinguish bounded consumption from availability guarantees and financial loss from confidentiality loss. |
| 4. Feasibility gates | **Partly** | WX-1…WX-3, WR-6, WO-3, WA-8 provide experiments, pass criteria and fallbacks. WX-4’s operational fallback conflicts with the owner’s privacy requirement. |
| 5. Old-worker refusal | **Resolved** | WW-1, WC-3, WA-4 correctly assign classification to the new requester and require an actual old-worker test. |
| 6. Guarantees versus safeguards | **Resolved** | §4.1–4.3, WM-3/5, WW-7, WA-12 make the intended distinction. The newly written test statements need the narrower corrections in findings 5–6. |
| 7. Normative registration | **Partly** | WG-4…WG-6, WF-1, WR-2, WDD-6 establish owner-authenticated registration without handing over `ownerKey`. Replay precedence still needs clarification. |
| 8. Update inventory | **Resolved** | WU-2/3, WF-6 and §10 cover the requested protocol, retry, transcript, default and wire-compatibility changes. |
| 9. Protocol versus operator privacy | **Resolved** | WD-5, WA-8/9, WDD-8 and §2 explicitly distinguish independently operated workers. This does not itself resolve WX-4. |
| 10. Scope before evidence | **Partly** | S1/S2/S3 and WN-4 establish staged scope, but retaining S2 after cutting its prerequisite demonstration is inconsistent. |

On the writer’s two additions:

- **(a) Accept zUSDC’s higher product priority; reject the cut order as currently specified.** Product priority need not match implementation order, but dependency and acceptance rules must remain executable. Finding 1 supplies the necessary correction.
- **(b) Accept withdrawal of unsupported privacy claims for requester-executor too.** A shared unproven property should not remain advertised in the older mode. **Reject treating that wording change as sufficient fallback for this increment’s mandatory privacy requirement**, as explained in finding 3.

**WDD-4 is expressed consistently.** The summary, WC-1/2, §8’s public stage, WDD-4 and §10 agree: propose worker-executor for new supported hires after public availability and acknowledgment; preserve existing configurations; require an explicit alternative when unavailable. Keeping `/hire` unchanged is an explicit, consistent exception.

**Design may be drafted in parallel with WX-1 and WX-2.** Section 7 places them before submission for design approval, not before drafting; WX-1’s “not designed further” fallback also accommodates ongoing drafting. Add one explicit sentence to remove doubt: “Design drafting may proceed alongside these experiments; approval requires recorded passes for WX-1 and WX-2 for the intended deployment scope.” The MUST findings above prevent approving the requirements unchanged, but do not prevent exploratory design work.

Reviewed files: `specs/worker-executor-requirements.md`, `specs/reviews/worker-executor-requirements-review1.md`, and relevant clauses of `specs/requester-executor-requirements.md` and `specs/witness-requirements.md`. No files changed; no runtime tests executed.

Could not verify: actual Router cross-party attestation, credential consumption and expiry behavior, deployment timing, worker-host resource containment, reverse-proxy behavior, Verifier response-body visibility, or implementation compliance with these requirements.
