# Independent review 3 (narrow): requester-side MCP server, last round (branch `requester-agent`)

You are in the repository root of `subetha-proof-of-call` on branch `requester-agent` at the fixed commit (read-only). Review 2 is `.claude_workflow/local/requester-review2.md` (REVISE: 1 must — stale-lock takeover race; 2 should — a remaining isolation over-claim in the `create_mandate` description; no test of decoded payment-header components). The diff of this round follows; read `agents/requester-mcp/src/{budget,server,core}.ts`, the README/spec and `tests/requester-mcp.test.ts` where needed.

For each of the 3 findings: fixed / partially / not fixed. Check: exclusive-create lock with no automatic takeover (any remaining window between lock acquisition and budget load/write; `close()` removing only its own lock; behaviour when the lock file is unreadable or the directory is unwritable; the operator instruction is safe); wording; the new header test.

Scope: local owner machine, testnet key, demo recording; code public in the submission repository. Say explicitly whether anything remaining should block merging to `main` and using it in the recording (`must`) versus follow-up (`should`).

Output in English. First line: `VERDICT: APPROVE`, `VERDICT: APPROVE WITH CHANGES` or `VERDICT: REVISE`. Then the 3-row table and any new findings with file, line, scenario and smallest fix. No padding.

---

## Diff of this round

