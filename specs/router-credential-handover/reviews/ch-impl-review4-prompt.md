# Independent review 4 (narrow): fix for review 3

You are in the SubEtha Router repository root, read-only. Review 3 (`.claude_workflow/local/ch-impl-review3.md`) found two should-fix issues in the in-flight promotion counter of `src/core/handover.ts` (leak when `vault.reserve` throws; transient double counting once the `created` row is in the store). The diff below replaces the counter with a set of payment ids, counts only ids not yet in the store, and moves the vault reservation inside the try/finally. Check only: is the fix correct and complete, any leak or miscount on any exit path, any regression (vault slot released only when reserved; resume paths not counted). Output in English: first line `VERDICT: APPROVE`, `VERDICT: APPROVE WITH CHANGES` or `VERDICT: REVISE`, then findings with file, line, scenario and smallest fix. No padding.

---

