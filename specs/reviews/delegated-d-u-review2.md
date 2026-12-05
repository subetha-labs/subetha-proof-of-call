APPROVE — no remaining MUST found. Both previous MUST fixes match the R1/R2 branch interfaces.

- **SHOULD — `live/src/hire.ts:95`**: The instruction requests only the child call count, not its configured monetary target, although `childBudgetNote` (`:532`) says the task requests that budget. Include the monetary target in the instruction or describe it as display-only. Root spending caps remain enforced.

Reviewed the supplied code, tests, and documentation diff, plus R1/R2 adapter interfaces. `tsc --noEmit` and `git diff --check` passed. Runtime tests were not run under read-only constraints; merged integration remains unverified.
