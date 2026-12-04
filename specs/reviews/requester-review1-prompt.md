# Independent review: requester-side MCP server (branch `requester-agent`)

You are in the repository root of `subetha-proof-of-call` on branch `requester-agent` (read-only). Read `specs/requester-agent.md` and `agents/requester-mcp/README.md`, then the code `agents/requester-mcp/src/{core,server,workers,cheating-worker}.ts` and `tests/requester-mcp.test.ts`; it builds on the reviewed requester/worker tools in `agents/requester`, `agents/worker` (agent mode). The diff against `main` follows.

What it is: a stdio MCP server that runs on the OWNER'S machine next to their Router and lets the owner's own agent (e.g. Claude Code) act as the requester: `list_providers`, `create_mandate` (allowed APIs, per-call cap, total cap, max calls, expiry — chosen by the model, bounded by env ceilings), `hire_subagent` (spawns a worker as a separate process: a model subagent through Claude Code headless, a scripted worker, or a deliberately cheating worker), `task_status`, `get_result` (answer, per-call zkTLS verdicts, ledger-derived paid-call history, quote matching, spend vs caps, report path), `work_order` (explanation only). The requester process holds a funded key (testnet in the demo; conceptually real funds).

Review priorities:
1. Spending authority: the calling model is semi-trusted at best (prompt injection through provider descriptions, worker answers or API responses returned in tool results). Can any tool input, or text returned to the model, cause spending beyond the env ceilings (per-call, total across ALL hires, per mandate), payment to an API outside the provider list, reuse of an expired mandate, or unbounded concurrent hires/processes? Is the "all hires together never exceed REQUESTER_MAX_TOTAL_ATOMIC" bound durable across restarts of the MCP server (or can a restart reset it)? Races between concurrent `hire_subagent` calls.
2. Process separation: the worker child's environment (allowlist — no requester key, Router principal/token, facilitator secrets), its working directory and file access (can it read the requester's home, ledger, mandate with secrets, or key files via paths passed to it?), command construction (argv vs shell; task text and provider ids as arguments), what the model subagent can do (tools disabled?), timeouts and cleanup of child processes, zombie/orphan handling.
3. Tool results: nothing secret (key, token, payment header/bearer, order values); worker answers and API responses are framed as untrusted; the local absolute report path is returned — acceptable for a local tool? any path traversal via ids; the result guard.
4. Honesty: tool descriptions, the README and the spec — does anything claim more than the fact table states (who runs the TLS session, what a verdict says, same-host constraint, the cheating worker making no call and paying nothing; that requester and subagent share one Claude login in the demo)?
5. Robustness for a live recording: behaviour on Router down, provider down, model subagent failing to start, task_status waiting, repeated get_result, a second hire while the first runs.
6. Tests that cannot fail or miss the above.

Scope of the verdict: this runs locally on the owner's machine with a testnet key for a demo recording, and the code will be public in the submission repository. Say explicitly what should block merging to `main` and using it in the recording (`must`) versus follow-up (`should`).

Output in English. First line: `VERDICT: APPROVE`, `VERDICT: APPROVE WITH CHANGES` or `VERDICT: REVISE`. Findings as `must` / `should` / `nit` with file, line, concrete scenario and the smallest fix. One line per area found clean. No padding.

---

## Diff against main

