# Independent re-review (narrow): landing page / showcase / report style after fixes (branch `demo-polish-2`)

You are in the repository root of `subetha-proof-of-call` on branch `demo-polish-2` at the fixed commit (read-only). Review 1 is `.claude_workflow/local/polish-review1.md` (REVISE: 2 must — highlighting marked partial values as matched; standalone pinned reports lacked the recorded-demonstration banner — and 4 should). This round also changed: MCP and "Connect your agent" are hidden when agent tasks are off; the measured duration uses the last few verified runs; a task with zero claims reports `none_submitted`; client notes for claude.ai and ChatGPT. The diff of this round follows; read files where needed (`agents/requester/src/{task-verdict,task-report}.ts`, `live/src/{server,guide,service,model,agent-tasks}.ts`, `live/public/*`, `showcase/tools/record.ts`, `tests/live-showcase.test.ts`).

For each of the 6 findings: fixed / partially / not fixed. Then check what this round changed: `tokenAt` now shared by the verdict and the highlighter — did the refactor change the VERDICT rule in any case (it must not have weakened it); the `none_submitted` change through verdict, record, MCP result and headline (any consumer still expecting the old value; a record without a verdict now defaulting to `none_submitted` — is that honest?); hiding MCP when agent tasks are off (the `advertiseAgentTasks` seam cannot disagree with reality in production); host echo rules in the guide; the focus/announce behaviour; the banner text on pinned reports and that live reports never show it; honesty of all new or changed strings.

Scope: public, unauthenticated demo on a dedicated small testnet host. Say explicitly whether anything remaining should block putting this on the public host (`must`) versus follow-up (`should`).

Output in English. First line: `VERDICT: APPROVE`, `VERDICT: APPROVE WITH CHANGES` or `VERDICT: REVISE`. Then the 6-row table and new findings (`must` / `should` / `nit`) with file, line, scenario or exact string, and the smallest fix. No padding.

---

## Diff of this round

