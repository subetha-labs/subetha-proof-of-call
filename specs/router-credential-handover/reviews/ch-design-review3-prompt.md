You are an independent, read-only reviewer. Do not modify any file.

Third review of the design draft `docs/credential-handover-design.md` (design phase only) in this repository. Your second review is at `.claude_workflow/local/ch-design-review2.md` (REVISE: findings 1, 3, 4, 5, 7, 8 partly fixed; new/residual items A, B, C, E, F must-fix and D should-fix). The design below is v3; its section 13 maps A to F to changes. The requirements file gained one sentence in AC-13 acknowledging the SR-H2 exception.

Do this, and only this:
1. For each of A, B, C, D, E, F say fixed / partly fixed / not fixed, with the design line and code evidence where it matters.
2. Report a new must-fix only if the v3 edits themselves introduced it. Check in particular the new order in section 5.1 (purchase lease, digest check, local checks, unsettled-promotion cap and vault capacity, promotion `created` + `source_credential_bound`, upstream re-read with `source_failed` on mismatch, `source_pending`, verify, budget reservation row, settle): is there any window where a credential is forwarded twice, where settle can start without a durable budget reservation, or where money moves without a durable record; and whether a `created` row without `handover_budget_reserved` breaks the existing budget replay or store recovery (`src/core/budget.ts`, `src/core/store.ts`).
3. Do not re-review points you already marked fixed. Do not redesign.

Answer with a verdict on the first line, exactly one of `APPROVE`, `APPROVE WITH CHANGES`, `REVISE`; then the six statuses; then any new must-fix or should-fix with evidence. Keep it under 600 words.

--- design v3 follows ---
