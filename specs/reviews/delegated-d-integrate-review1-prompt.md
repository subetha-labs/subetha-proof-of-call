You are an independent reviewer (read-only). Repository: subetha-proof-of-call, branch task/delegated-d (variant D:
nested hire, budget tree, `poc serve`). Spec: specs/delegated-d.md (read it, especially DH-4, DH-8..DH-11, DB-1..DB-7,
DS-1..DS-6). Read any file in the repository you need.

What is under review (the diff below is the staged tree against a1102e3, the commit before the merge):

Step 1. Merge of lane R1 (origin/task/delegated-d-r1: budget-tree.ts, child-runner.ts, delegated mode in hire.ts,
`poc serve`) into task/delegated-d, which already had lanes W and R2 and the witness-integration rule "an ended hire
stays ended, except `worker_gone` without a worker result (resumable)". The only textual conflict was in
agents/requester/src/hire.ts `#run`: resolved by keeping R1's delegated-mode check and `#openTree` (tree open and
DB-7 reconciliation of every home, ended hires included) FIRST, then the ended-hire rule.

Step 2. Integration (uncommitted part, also in the diff):
(a) hire.ts `#collectDelegatedResult` now verifies W1's final signature with `verifyDelegatedAnswer`
    (packages/identity/src/delegated-sign.ts) instead of a hand-built text; R writes the WHOLE answer (claims citing a
    child keep `childTaskId`) to worker-answer.json (before: own claims only) and delegated-answer.json.
(b) hire.ts `#finish` uses `decideDelegatedTaskVerdict({...input, rootHome})` (agents/requester/src/child-verdict.ts)
    for a delegated root (depth 0); children and the default path keep `decideTaskVerdict`.
(c) requester-mcp core `auditTask` and toolkit `poc audit` route through new `auditAnyTask`
    (agents/requester/src/audit-children.ts): `auditDelegated` when `tree.jsonl` exists in the home, else `auditTask`.
(d) DH-4 decision: a conflicting action at a used hire seq is NOT supplied to W as a `hire_seq_conflict` refusal;
    R writes nothing, logs `hire_seq_conflict` and ends the parent's hire `seq_conflict`. Rationale recorded in the spec.
(e) New end-to-end test tests/integration/delegated-e2e.test.ts: `poc serve` + real WorkerService (WORKER_BRAIN=sub-hire)
    over loopback TLS with the pinned MCP transport, child runner, gateway double, delegated verdict, auditDelegated.

Review for: correctness of the conflict resolution (does the order openTree → ended rule break anything, e.g. a
resumed `worker_gone` delegated hire, or an ended hire whose tree is now corrupt); any spending / binding / evidence
defect (double purchase, missing ancestor charge, a claim credited to a call R did not verify, a signature check that
can be bypassed); whether worker-answer.json with child claims breaks any reader (live/src/hire.ts, audit.ts, report
code, core get_result) for delegated or default tasks; whether the DH-4 decision is safe and consistent with the audit
(audit-children UNJOURNALED_REFUSALS) and validateHireSeqs; whether `isDelegatedRoot` via tree.jsonl is a sound
routing signal; regressions of the default (non-delegated) path; test adequacy of the e2e test.

Output: a verdict line (APPROVE or REVISE), then findings grouped MUST / SHOULD / NIT, each with file:line, the problem,
and a concrete fix. Be specific; do not pad.

---- DIFF (staged tree vs a1102e3) ----
