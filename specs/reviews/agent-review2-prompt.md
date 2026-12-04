# Independent re-review: agent mode and the public MCP endpoint after fixes (branch `agent-mode`)

You are in the repository root of `subetha-proof-of-call` on branch `agent-mode` at the fixed commit (read-only). Review 1 is `.claude_workflow/local/agent-review1.md` (REVISE: 8 must, 4 should). The branch has since been rebased onto `main`'s hardened `live/` (durable budget with explicit initialisation, one execution gate, supervisor-run tools, clean public projection, pause after ambiguous outcomes) and the fixes were applied. The diff of the fix work follows (it is large; read the files where needed: `agents/requester/src/{task-verdict,task-report,serve-task,report}.ts`, `agents/worker/src/{agent,brains}.ts`, `live/src/{agent-tasks,mcp,service,server,limits,runner,guide}.ts`, `live/public/*`, tests `tests/{agent-mode,live-mcp,live-judge-items,live-timing}.test.ts`).

For each of the 12 findings of review 1: fixed / partially / not fixed, one line each. Then look for new problems, with priority on:
1. Payment and budget: do MCP agent tasks now go through exactly the same gate, queue, pacing, durable reservation/settlement, ledger-decided payment status, stop and pause paths as scenario runs? Any path where a task call can pay outside them, double-pay on retry (idempotency keys, `pending` + `task_status`), or leave a reservation uncounted or stuck? Task slots, per-address caps, expiry timer, crash recovery of tasks.
2. Finalisation and history: `finish` closing, draining accepted calls, concurrent finishes, calls after finish; the record for every terminal outcome is ledger-derived and published only when clean.
3. Grounding: whole-JSON-value rule with fail-closed limits, weak-quote rejection, no text fallback; wording of headlines and the "Not checked" notice; `nonClaims` everywhere.
4. The MCP surface: Host/Origin validation, DNS rebinding, tool results framing untrusted API data, nothing secret in results, long-running calls returning `pending`.
5. New public data: published proven response bodies for single-call runs (`/runs/<id>/response`: size cap, hash check, content type, sandboxing, per-API switch, what if an API response contains sensitive or active content), named party addresses, separate rate-limit bucket for free `refused` runs (abuse: can free runs be used to exhaust anything — queue slots, disk, CPU, the Router?), server-rendered `<noscript>` result (escaping), progress notes.
6. The `claude-cli` provider's environment allowlist.
7. Anything in this branch that weakens what review 3 of `main` approved for public paid runs.

Scope of the verdict: the service runs on a dedicated small host with a testnet-only requester key holding about 2 test USDC and a co-hosted Router with a small lifetime budget; `/mcp` would be public and unauthenticated. Say explicitly whether anything remaining should block merging to `main` and exposing `/mcp` publicly in that setting (`must`) versus follow-up hardening (`should`).

Output in English. First line: `VERDICT: APPROVE`, `VERDICT: APPROVE WITH CHANGES` or `VERDICT: REVISE`. Then the 12-row table, then new findings (`must` / `should` / `nit`) with file, line, concrete scenario and smallest fix. No padding.

---

## Diff of the fix work

