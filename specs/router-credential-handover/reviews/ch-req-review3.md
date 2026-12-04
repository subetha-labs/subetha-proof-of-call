APPROVE

References are to `docs/credential-handover-requirements.md` v2.1.

1. **fixed — Finding 4: persistence-failure outcomes.** Lines 96–105 explicitly stop execution on journal/write/fsync failure, prohibit claiming unconfirmed durability, and recover from remaining durable evidence. They distinguish interruption before the issuance record from interruption after durable issuance. AC-6, line 158, requires write/fsync failure injection and restart checks.

2. **fixed — Pre-settlement refusal is not proof of nonpayment.** FR-H7, lines 88–89, narrows the guarantee to no credential forwarding or settlement initiation and requires durable possible-payment disclosure. FR-H15, line 115, applies this to storage-capacity refusal; AC-5, line 157, tests the narrower guarantee.

3. **fixed — U-1 rationale overstated.** Line 141 includes durable principal/route/order binding and signature/expiry checks, identifies fixed recipients as an implementation choice, and explicitly states that static-entry support does not establish dynamic handover support.

4. **fixed — AC-12 contradicts permitted bearer locations.** Line 164 expressly permits issuing memory, owner responses, and private retrieval storage, consistent with FR-H15, lines 114–116.

**New must-fix:** None introduced by the v2.1 edits.

Read-only requirements review; no files modified or tests run.
