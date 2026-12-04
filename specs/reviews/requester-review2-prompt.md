# Independent re-review: requester-side MCP server after fixes (branch `requester-agent`)

You are in the repository root of `subetha-proof-of-call` on branch `requester-agent` at the fixed commit (read-only). Review 1 is `.claude_workflow/local/requester-review1.md` (REVISE: 5 must — aggregate budget reset on restart; invalid env ceilings widening authority; result guard missing per-call payment credentials; filesystem-isolation claims exceeding the implementation; process cleanup — and 3 should). The diff of the fix round follows; read files where needed (`agents/requester-mcp/src/{budget,core,server,workers}.ts`, `agents/requester/src/serve-task.ts`, `agents/requester-mcp/README.md`, `specs/requester-agent.md`, `tests/requester-mcp.test.ts`).

For each of the 8 findings: fixed / partially / not fixed. Then check what the fixes changed: the durable budget record and owner lock (stale-lock takeover safety, two servers, crash between reservation and worker start, a hire committed with no task); `0` meaning hiring off; the guard now registering per-call secrets — and the reported first-attempt bug where public values were registered as secrets (is the narrowed set still sufficient: payment header whole and its signature/nonce, owner key, private order value, requester key?) and whether replacing worker text can hide a paid call or change accounting; the isolation wording in README/spec/tool descriptions (accurate, no over-claim, no under-claim that would confuse); supervisor-run workers and awaited cleanup; the new `worker_gone` seam in `serve-task.ts` not changing the reviewed agent-mode behaviour for the live service; relative vs absolute report path.

Scope: runs locally on the owner machine with a testnet key for a demo recording; the code is public in the submission repository. Say explicitly whether anything remaining should block merging to `main` and using it in the recording (`must`) versus follow-up (`should`).

Output in English. First line: `VERDICT: APPROVE`, `VERDICT: APPROVE WITH CHANGES` or `VERDICT: REVISE`. Then the 8-row table and new findings (`must` / `should` / `nit`) with file, line, scenario and smallest fix. No padding.

---

## Diff of the fix round

