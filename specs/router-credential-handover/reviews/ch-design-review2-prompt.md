You are an independent, read-only reviewer. Do not modify any file.

Second review of the design draft `docs/credential-handover-design.md` (design phase only) in this repository. Your first review is at `.claude_workflow/local/ch-design-review1.md` (REVISE: must-fix 9, should-fix 1). The design below is v2; its section 12 maps each finding to a change. The requirements `docs/credential-handover-requirements.md` moved to v2.4 with two small edits that came out of your review: the lifetime of the buyer-created order value (FR-H1b) and an explicit exception in SR-H2 for the added `to` check in the existing x402 inbound preflight. Owner decisions D-1..D-8 are settled.

Do this:
1. For each of your ten earlier findings, say fixed / partly fixed / not fixed, with the design line and the code evidence where it matters.
2. Report new must-fix or should-fix problems introduced by v2: a wrong fact for this checkout, an ordering or atomicity gap (a window where money moves without a correctly labelled durable record, a second forwarding of a credential, a second issuance, a bearer value outside the vault), or a requirement that v2 drops or weakens. In particular check: the order of section 5.1 (local checks, leases, re-read, balance, promotion with budget, `source_credential_bound`, `source_pending`, verify, settle) against how `src/core/orchestrator.ts` and `src/core/dynamic.ts` actually persist and resume; the added `to` check in `src/adapters/inbound/x402.ts` preflight for all instances (does any legitimate existing credential lack `payload.authorization.to`, e.g. SVM or non-EIP-3009 payloads handled by the same adapter?); section 6.4 plus the restart reconciliation table in section 8; and the reuse of an order value after an unpaid order expired.
3. Say whether the two requirement edits (FR-H1b lifetime, SR-H2 exception) are stated correctly and consistently with the design.

Do not repeat a whole-plan review for points already fixed. Do not redesign.

Answer with: a verdict on the first line, exactly one of `APPROVE`, `APPROVE WITH CHANGES`, `REVISE`; then the numbered status of the ten findings; then new findings tagged must-fix / should-fix / note with evidence. Keep it under 900 words.

--- design v2 follows ---
