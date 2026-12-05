VERDICT: APPROVE

No must / should / nit findings.

Both fixes are correct: connection uses the persisted endpoint and pin under `hire.lock`; ENS validation precedes `HireBudget.open`. Identity-before-payment, fixed snapshots, SSRF protections, and verification against rebuilt signature texts remain intact. No new hard-coded identity or endpoint values.

Reviewed both changed source files, the race regression, and supporting hire/identity code. Type check passed on Node 22.23.4. Integration tests were reviewed but not run because the environment is read-only.
