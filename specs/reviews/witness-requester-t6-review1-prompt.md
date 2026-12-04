# Independent review: witness lane R, T6 (hire orchestrator, audit, requester MCP changes)

You are reviewing a diff in the public repository `subetha-proof-of-call` (TypeScript, Node 22). Read-only. The diff
follows this prompt and is against the commit that completed T4a–T4c (reviewed separately). Specifications in the
repository: `specs/witness-design.md` v1.3 (sections 3, 6.1, 6.2 seq state machine and resume rules, 6.4, 6.5, 7.1,
7.2, 9), `specs/witness-requirements.md`, `specs/witness-tasks.md` (T6). Frozen formats:
`packages/protocol/src/witness.ts` (unchanged).

Scope:
- `agents/requester/src/hire.ts`: `Hire` / `hireWorker` (design 6.2) driving a remote worker through a `WorkerClient`
  port (`mcpWorkerClient` adapts the worker service's MCP tools; the pinned fetch and the ENS resolver come from lane
  W's `packages/identity`, which is on another branch and is not merged here — the hire takes a resolved snapshot).
  Lane W's tool semantics: results JSON in `content[0].text`, errors `{error}`; `get_result` returns
  `{kind:"waiting", retryAfterMs}` until done; `task_closed` on `supply_result` is a supply refusal.
- `agents/requester/src/audit.ts`: the read-only evidence audit (6.5).
- `agents/requester/src/verify.ts`: saves the Router projection as `status.json` (for the audit).
- `agents/requester-mcp/src/{core,server}.ts`: `hire_worker` (alias of `hire_subagent`), `audit_task`.
  `resolve_worker` and the ENS worker kind of `hire_worker` are not wired yet (need lane W's modules).
- `package.json`: a `worker-service` script requested by lane W.
- Tests: `tests/requester-remote/hire.test.ts`, `tests/requester-mcp.test.ts` (tool list, audit).

Priorities:
1. Spending safety: can any seq path (known seq, conflicting apiId, out-of-order, resume from any persisted state,
   W failure, `task_closed`) cause a second purchase for one seq, a purchase without `planning` persisted first, or a
   call number mismatch that is not caught before signing? Are refusals before reservation correctly "nothing
   reserved"?
2. Persistence order: `received` before anything, `planning` before `planCall`, `supplying` with the whole payload
   before `supply_result`, resend byte for byte.
3. Signature checks: acceptance and answer verified against the RESOLVED address from R's own texts; supplied digests
   recomputed from R's record; the worker section changes no per-call verdict or `summary.quotes`.
4. Audit: really read-only (no ledger append, no network), bypasses saved verdicts, reports disagreements; temporary
   copies of key material are private and removed.
5. Conformance with 6.2/6.4/6.5 and lane ownership; test adequacy.

Output: a verdict line (`APPROVE` or `REVISE`), then **must**, **should**, **nit** findings with file and line, the
problem and a concrete fix. Say explicitly where you found no issue.
