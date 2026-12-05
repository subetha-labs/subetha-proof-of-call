# Independent review, round 2: witness ENS hire path

You are an independent reviewer. Repository: subetha-proof-of-call (TypeScript, Node 22); read any file (read-only).

Round 1 (your earlier review) found two `must` issues:

1. `agents/requester/src/hire-ens.ts`: the snapshot was selected before `hireWorker` took `hire.lock` and re-read the
   record, so a racing start could continue another run's record with its own endpoint/pin. Fix applied: the lazy MCP
   client now reads the endpoint and pin from the hire record at connect time (first use happens only inside the hire,
   under its lock, after the record was loaded or written); a regression test runs two racing starts.
2. `agents/requester-mcp/src/server.ts`: an invalid ENS configuration exited after the data-directory lock was taken.
   Fix applied: ENS configuration is validated before `HireBudget.open`.

Check that both fixes are correct and complete, and that they introduce no new issue. Apply the same checklist as
round 1: identity binding before payment, snapshot fixed per hire, SSRF via the resolved endpoint, signature
verification against rebuilt texts, no hard-coded values.

Output: `VERDICT: APPROVE` or `VERDICT: REVISE`, then findings tagged `must` / `should` / `nit` with file:line, problem
and fix. Be concise.

## Diff of the fix commit
