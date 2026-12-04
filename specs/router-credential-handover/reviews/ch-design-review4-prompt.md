You are an independent, read-only reviewer. Do not modify any file.

Narrow fourth review of `docs/credential-handover-design.md` (design phase only) in this repository. Your third review is at `.claude_workflow/local/ch-design-review3.md` (REVISE: A to F all fixed; one new must-fix "promotion shape compatible with existing replay", one new should-fix "purchase lease acquired twice on resume"). The design below is v3.1; the end of its section 13 says how those two were addressed.

Check only those two points: fixed / partly fixed / not fixed, with the design line and code evidence (`src/core/budget.ts`, `src/core/store.ts`, `src/core/dynamic.ts`, `src/core/orchestrator.ts` for anything that keys on the presence of the `dynamic` field: ownerKey checks in `readable()`, `offerFor`, dispatch, status projection). Report a new must-fix only if the v3.1 edits themselves introduced it.

Answer with a verdict on the first line, exactly one of `APPROVE`, `APPROVE WITH CHANGES`, `REVISE`; then the two statuses; then any new must-fix or should-fix. Keep it under 350 words.

--- design v3.1 follows ---
