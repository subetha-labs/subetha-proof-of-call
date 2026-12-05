# Independent review: ENS hire path wired into the requester toolkit's MCP server

You are reviewing a diff in the repository subetha-proof-of-call (TypeScript, Node 22, vitest). Read the diff below
and, where needed, the surrounding files in the working tree (read-only sandbox). Design reference:
`specs/witness-design.md` sections 6.2 (hire orchestrator), 6.4 (requester MCP tools) and 8 (ENS resolver).

## What the change is meant to do

1. `poc mcp` (`packages/toolkit/src/mcp.ts`, `toolkitServerFor` in `agents/requester-mcp/src/tools.ts`) wires
   `hireEns: ensHireSeam({...})` into `RequesterCore` deps with the witness transport, and registers `resolve_worker`.
   ENS config (`ensRpcUrl`, optional universal resolver) comes from `poc setup` (stored in config.json, new
   `--ens-rpc-url` / `--ens-universal-resolver` flags) or env `ENS_RPC_URL` / `ENS_UNIVERSAL_RESOLVER` (env wins). No
   hard-coded names or RPCs.
2. ENS hires are visible to `task_status` and `get_result`: `RequesterCore.hireEns` checks the mandate and task,
   checks the ceiling and the queue, resolves and pins the name (a refusal commits nothing), re-checks, commits the
   total cap, writes the mandate, registers the task and runs the hire asynchronously on the same one-at-a-time chain
   as local hires, returning a taskId at once. Status is derived from the hire record (`hire.json`); `get_result`
   shows the ENS snapshot (name, block, address, endpoint, pinned address), the acceptance/answer signature checks,
   the paid calls with verdicts and quote matches.
3. `hire_worker` schema: in the toolkit server `worker` is always `{ kind: "ens", name }`; in the local server it is a
   local kind string or `{ kind: "ens", name }`. Toolkit README documents the flow.
4. Tests with the existing doubles (`tests/requester-remote/toolkit-ens.test.ts`, `toolkit.test.ts`).

`ensHireSeam` changed shape: it now returns `{ resolve(name), run(task) }` instead of doing the mandate/budget work
itself (the previous version also skipped the ceiling check).

## What to look for

- Spending safety: can anything be committed, contacted, quoted or paid before the name resolves and pins, or above
  the ceiling (including races across the `await` of the resolution)? Is the cap committed before the worker is
  contacted?
- Secrets: can any result (task_status, get_result, hire_worker, resolve_worker) carry the Router token, the funding
  key, per-call secrets or the hire's `taskSecret`? Is the ENS RPC URL (may carry an API key) printed or returned?
- Untrusted data from the worker (apiId, reasons, answer text) shown to the client: sanitized or marked untrusted?
- Correctness of the state mapping (done/failed, failure codes), of the events derived from the hire record, and of
  reading `hire.json` while the hire writes it.
- Config parsing/backward compatibility of config.json; setup behaviour; CLI flags.
- Shutdown behaviour with a running ENS hire; anything that breaks the local-worker path.
- Test quality: do the tests actually prove the claims above?

## Output format

List findings as `MUST` (bug or safety issue to fix before merge), `SHOULD` (worth fixing now), `NIT`. For each:
file:line, what is wrong, why, and a concrete fix. End with a one-line verdict: `APPROVE`, `APPROVE WITH CHANGES` or
`REQUEST CHANGES`.

## Diff
