REQUEST_CHANGES

Revision 3 resolves five round-2 findings. The privacy gates now support the intended design, but one mandatory disclosure still contradicts the distinction between inconclusive and contrary evidence.

| Round-2 finding | Status | IDs checked and conclusion |
|---|---|---|
| 1. Cut order versus S2 prerequisites | **Resolved** | WC-4, WA-8, WA-10a/b, WDD-12, §8 distinguish local implementation from paid acceptance. Deferring WA-8 also defers WA-10b and availability. |
| 2. Hand-over replay versus reservation expiry | **Resolved** | WW-4, WW-8/9, WA-5 distinguish unconsumed reservations from admitted work. Expiry cannot release running capacity; authenticated identical replay retrieves existing state within the retention period. |
| 3. Privacy claim withdrawal versus mandatory property | **Partly resolved** | WM-7, WX-4, WO-2, WA-9, WDD-2, §8 establish meaningful states and prohibit public availability without demonstration. WD-1 still contradicts WD-7 for contrary evidence; see R3-1. |
| 4. Registration replay after terminal states | **Resolved** | WG-4…WG-6, WA-3 distinguish creation from authenticated retrieval, return current status, and renew no authority. |
| 5. Enforcement-table scope and signature retention | **Resolved** | WT-1 preserves payer admission; WG-6 and WT-10 specify transient signature validation and permitted stored fields. WA-3 and WA-12 cover those obligations. |
| 6. Payload markers versus legitimate model input | **Resolved** | WA-1, WS-1, WW-7, WD-2 distinguish credential isolation from permitted response use. |

The following contradictions concern revision 3’s new privacy-state wording:

1. **MUST — R3-1 — WD-1 versus WD-7: contrary evidence receives incompatible mandatory disclosures.**  
   **Problem:** WD-1 requires, “otherwise exactly,” the statement that response-body visibility “has not been demonstrated.” WD-7 instead requires acknowledging that the Verifier or front can obtain the body in the contrary state.  
   **Scenario:** WX-4 demonstrates body visibility. A restricted diagnostic run following WD-1 tells the requester that visibility is unresolved, despite evidence establishing it. Closing public availability does not resolve the conflicting pre-signing requirements.  
   **Proposed change:** Give WD-1 three branches matching WM-7 and WD-7: demonstrated non-disclosure; inconclusive evidence; demonstrated visibility. Reserve its current “has not been demonstrated” sentence for the inconclusive branch. This is a requirements correction, not a request for design-level strings.

2. **SHOULD — R3-2 — WM-7 versus WA-9/WDD-2: “requirement met” has inconsistent scope.**  
   **Problem:** WM-7 says the owner’s requirement is met in the demonstrated state, while WA-9 requires both protocol demonstration and an independently operated worker before recording WDD-2 as met by a demonstrated run. WX-4 already uses the more precise “met for the protocol.”  
   **Scenario:** WX-4 passes using a SubEtha-operated worker. A status summary derived from WM-7 reports the owner’s requirement met, while that run exposed the body to SubEtha as worker.  
   **Proposed change:** Say “the protocol part is met” in WM-7’s demonstrated branch; retain WA-9 as the rule for a run satisfying both parts. The specific acceptance and labelling rules already establish the intended behavior, so this is nonblocking terminology cleanup.

On the writer’s decisions:

- **(a) Accept.** Protocol non-disclosure and worker operation are separate conditions. Public availability may depend on the protocol demonstration without requiring every worker to be independently operated. WA-9 and WD-5 appropriately restrict claims about particular runs. Public availability alone does not establish that SubEtha saw no response in a given run.
- **(b) Accept.** Labelled, restricted acceptance under inconclusive evidence permits investigation without claiming the requirement satisfied. Contrary evidence blocks public availability and requires correction followed by demonstration, or an explicit owner scope revision.

**This is not yet an approved requirements baseline.** Correct R3-1 before approval. No further design-level detail is needed; design drafting may proceed, with WX-1 and WX-2 still required before design approval.

Reviewed: `specs/worker-executor-requirements.md`, both earlier review files, and relevant inherited clauses of `specs/requester-executor-requirements.md`. No files changed; no runtime tests executed.

Could not verify: WX-1…WX-4’s experimental outcomes, credential consumption/expiry behavior, deployment and proxy behavior, worker-host containment, or implementation compliance. The earlier revision bodies were not available as tracked versions; revision-specific comparisons rely on the saved reviews and revision 3’s change record.
