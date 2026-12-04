# Independent review 3 (narrow): agent mode after the second round of fixes (branch `agent-mode`)

You are in the repository root of `subetha-proof-of-call` on branch `agent-mode` at the fixed commit (read-only). Review 2 is `.claude_workflow/local/agent-review2.md` (REVISE: 2 must — operation keys overwriting accepted calls; readable reservations clearing payment ambiguity — 3 should, 1 nit). The diff of this round follows; read the full files where needed (`live/src/agent-tasks.ts`, `live/src/service.ts`, `live/src/limits.ts`, `agents/requester/src/task-verdict.ts`, `tests/live-mcp.test.ts`, `tests/agent-mode.test.ts`).

For each of the 6 findings: fixed / partially / not fixed, one line each. Then check what the fixes changed around them:
1. Operation tracking by immutable sequence with a separate client-key lookup: collisions, replays of the same key with different arguments, a key reused across tasks, drain/finalisation waiting for every accepted operation, memory growth.
2. Payment certainty separate from consumption: the `paid-steps` note written before a paid step (what if it cannot be written; what if it is written and the step never starts), `unknown` surviving closure and crash recovery, feeding the shared pause; the new behaviour "recovery counts nothing for a task that never started a paid step even if its ledger cannot be read" — is that sound, or can a paid step exist without the note (ordering, fsync, crash between payment and note)?
3. Retention pruning never removing anything needed for open tasks or held reservations; the orphan-reservation record; `nonClaims`/`notChecked` on every projection; the exact leaf limit.

Scope of the verdict as before: dedicated small host, testnet-only requester key with about 2 test USDC, co-hosted Router with a small lifetime budget, `/mcp` public and unauthenticated. Say explicitly whether anything remaining should block merging to `main` and exposing `/mcp` publicly in that setting (`must`) versus follow-up hardening (`should`).

Output in English. First line: `VERDICT: APPROVE`, `VERDICT: APPROVE WITH CHANGES` or `VERDICT: REVISE`. Then the 6-row table, then new findings (`must` / `should` / `nit`) with file, line, concrete scenario and smallest fix. No padding.

---

## Diff of this round

