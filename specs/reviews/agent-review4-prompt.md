# Independent review 4 (narrow): agent mode, third round of fixes (branch `agent-mode`)

You are in the repository root of `subetha-proof-of-call` on branch `agent-mode` at the fixed commit (read-only). Review 3 is `.claude_workflow/local/agent-review3.md` (REVISE: 1 must — guarded publication erasing payment ambiguity before crash recovery; 2 should — recovery without working files treating unknown as known; failed settlement permitting pruning of recovery artefacts). The diff of this round follows; read `live/src/agent-tasks.ts`, `live/src/limits.ts`, `live/src/service.ts` and `tests/live-mcp.test.ts` where needed.

For each of the 3 findings: fixed / partially / not fixed. Then check only what this round changed: the guarded record keeping `summary.payment`, recovery reconciling a stored record with the private paid-steps note before settling, payment decided apart from `spent` when working files are absent (including the new `none` case not resetting a streak), `Budget.settle` reporting persistence and finalisation/recovery keeping working files and pruning protection until a settlement is on disk, and that recovery no longer wiping the whole work area cannot leave stale private files of settled tasks behind indefinitely.

Scope of the verdict: dedicated small host, testnet-only requester key with about 2 test USDC, co-hosted Router with a small lifetime budget, `/mcp` public and unauthenticated. Say explicitly whether anything remaining should block merging to `main` and exposing `/mcp` publicly in that setting (`must`) versus follow-up hardening (`should`). Do not re-raise items already marked fixed in earlier reviews unless this round broke them.

Output in English. First line: `VERDICT: APPROVE`, `VERDICT: APPROVE WITH CHANGES` or `VERDICT: REVISE`. Then the 3-row table and any new findings (`must` / `should` / `nit`) with file, line, concrete scenario and smallest fix. No padding.

---

## Diff of this round

