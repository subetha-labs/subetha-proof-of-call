You are an independent, read-only reviewer. Do not modify any file.

This is the second review of the requirements draft `docs/credential-handover-requirements.md` in this repository (SubEtha Router, TypeScript). It is a requirements-phase artifact only (no design, no implementation). Your first review is at `.claude_workflow/local/ch-req-review1.md` (verdict REVISE, must-fix 7, should-fix 2). The draft below is v2; its section 8 maps each finding to a change.

Do this:
1. For each of your nine earlier findings, say fixed / partly fixed / not fixed, with the draft line and, where it matters, the code or doc evidence.
2. Report new problems introduced by v2 only if they are must-fix or should-fix at requirements level: a fact that is wrong for this checkout, a requirement that weakens an existing safety rule, or an acceptance condition that cannot be tested.
3. Check the recommendation in U-1 (prefer the `subetha-exact` inbound because each order has its own payTo) against `src/http/x402-entry.ts`, `src/adapters/inbound/subetha-exact.ts` and `docs/x402-standard-entry-requirements.md`: is the stated reason correct, and is anything about it overstated?

Do not review writing style. Do not repeat a whole-plan review for points already fixed. Do not propose a design unless a requirement cannot be stated without it.

Answer with: a verdict on the first line, exactly one of `APPROVE`, `APPROVE WITH CHANGES`, `REVISE`; then the numbered status of the nine findings; then new findings tagged must-fix / should-fix / note with evidence. Keep it under 800 words.

--- draft v2 follows ---
