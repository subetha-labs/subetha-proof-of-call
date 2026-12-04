# Independent review: witness ENS hire path (lane W plugged into lane R)

You are an independent reviewer. Repository: subetha-proof-of-call (TypeScript, Node 22). You may read any file in the
working tree (read-only). The diff under review follows this prompt.

## What the change claims to do

- `agents/requester/src/hire.ts`: `mcpWorkerClient(endpoint, pin, fetchOptions)` builds the MCP SDK Streamable HTTP
  transport with `pinnedFetch(pin)` (packages/identity/src/safe-fetch.ts) as its `fetch`. The acceptance (7.1) is
  checked with `verifyAcceptance` and the final answer (7.2) with `verifyAnswer` (packages/identity/src/sign.ts),
  both against the address resolved from ENS and recorded in the hire record; texts are rebuilt from R's own values.
- `agents/requester/src/hire-ens.ts` (new): `hireEns` resolves the ENS name afresh for a new hire through an
  `EnsResolutionPort` (`resolveWorker` over `viemEnsReader`, config `ENS_RPC_URL`, optional `ENS_UNIVERSAL_RESOLVER`),
  checks the snapshot is of the requested name, pins `agent-endpoint[mcp]` with `pinEndpoint`, writes the snapshot and
  pinned address into the hire record (via `hireWorker`) before the worker is contacted (lazy MCP connect), and on
  resume uses only the recorded snapshot and pin (never re-resolves). `ensHireSeam` backs the requester MCP
  `deps.hireEns` seam that lands from another branch (resolve+pin first, then budget commit, mandate, run).
  `resolveWorkerView` backs the read-only `resolve_worker` MCP tool (`agents/requester-mcp/src/ens-tools.ts`).
- `tests/requester-remote/ens-hire.test.ts` (new): real worker service on a loopback TLS server (throwaway cert), fake
  ENS port, gateway double: full hire + audit; wrong ENS address refused before any quote; changed endpoint used by
  the next hire; forbidden address refused before contact; resolve_worker view.

Design references: `specs/witness-design.md` sections 2, 6.2, 6.4, 7.1, 7.2, 8.

## Check in particular

1. **Identity binding before payment**: can anything be quoted, signed or paid before an acceptance signed by the
   resolved address is verified? Can a signer field from W, or an address other than the recorded snapshot's, ever
   be used? Is an expired acceptance refused?
2. **Snapshot fixed per hire**: is the snapshot resolved exactly once per new hire and never changed or re-resolved on
   resume? Can a resumed hire be pointed at another name or endpoint? Is it in the hire record before the worker is
   contacted?
3. **SSRF via the resolved endpoint**: is every request to the worker (MCP initialization and every later exchange,
   including any GET/SSE/DELETE the SDK makes) bound to the pinned, classifier-checked address? Can the recorded pin be
   abused on resume? Are test-only options (`isForbidden`, `port`, `ca`) reachable from production configuration?
4. **Signature verification against rebuilt texts**: are both checks over texts rebuilt from R's own records
   (binding, task, supplied transcript), never texts received from W?
5. **No hard-coded values**: no ENS name, endpoint, address or RPC URL constants in production code.
6. Anything else that is a correctness or safety bug (resource leaks, error paths ending in the wrong state,
   budget/commit ordering in `ensHireSeam`).

## Output

A verdict line `VERDICT: APPROVE` or `VERDICT: REVISE`, then findings, each tagged `must`, `should` or `nit`, with
file:line, the problem, and a concrete fix. Be concise. Do not restate the change.

## Diff
