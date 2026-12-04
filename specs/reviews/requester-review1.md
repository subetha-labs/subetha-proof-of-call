VERDICT: REVISE

`must` blocks merging and recording; `should` is follow-up for this local testnet demo.

- **must — `agents/requester-mcp/src/core.ts:144,263`: aggregate budget resets on restart.** Spend under one server, restart using the same data directory, then create another mandate: `#committed` starts at zero despite existing ledgers. Two server instances also have independent allowances. Persist reservations before starting workers, restore them on startup, and enforce exclusive ownership of the budget store. The README accurately says “one server process,” but this does **not** provide the requested durable all-hires ceiling.

- **must — `agents/requester-mcp/src/server.ts:86`: invalid ceilings silently increase authority.** Setting `REQUESTER_MAX_TOTAL_ATOMIC=0`, an empty value, or a malformed number activates the default 60000 allowance; the per-call setting behaves similarly. Default only when absent; reject invalid explicit values at startup, or support zero as a disabled budget.

- **must — `agents/requester-mcp/src/core.ts:156,380,393`; `server.ts:109`: the result guard misses payment credentials.** It knows only the funding key and Router token. A provider response echoing its payment header can reach the model and be repeated in an answer or quote; a worker can also copy its handed-over credential into `answer.json`. Named-field projection preserves that text. Register per-call bearer/header and private order values with the guard before exposing results, and test injected credentials in answers, claims and quotes. Apply equivalent protection to report content.

- **must — `agents/requester-mcp/README.md:45`; `specs/requester-agent.md:30`; `agents/requester-mcp/src/workers.ts:45,50`: filesystem-isolation claims exceed the implementation.** Workers run as the owner’s UID; changing cwd or HOME does not prevent reading `../requester-home/mandate.json`, modifying its ledger, or reading owner-accessible key files. The model worker explicitly retains the owner’s HOME. Smallest demo fix: state that executable worker code is trusted, filesystem access is not isolated, and only the model’s action interface is restricted; remove “cannot change the requester’s ledger” and universal “own home” claims. Actual hostile-worker protection requires OS-enforced isolation and can follow separately.

- **must — `agents/requester-mcp/src/workers.ts:50,58`; `core.ts:295,318`; `server.ts:123`: cleanup does not bound surviving processes.** Terminating the Node worker leaves its Claude/lab descendants potentially running; SIGTERM is neither escalated nor awaited, and server shutdown has no worker cleanup. Subsequent hires can start while descendants survive. Track a worker process group, terminate the group, escalate after a grace period, await exit before advancing the queue, and invoke cleanup on transport close and signals.

- **should — `agents/requester-mcp/src/core.ts:295`: worker startup/exit failures are ignored.** `WorkerHandle.done` is never observed. A failed executable can leave the task “running” until the 180-second idle timeout, then produce a completed no-answer verdict. Preserve exit/error information and stop serving promptly when the worker exits without an answer, while retaining any paid-call accounting.

- **should — `agents/requester-mcp/src/workers.ts:36,39`: external data directories can break startup.** Bare `--import tsx` resolves from the child’s cwd. With `REQUESTER_DATA_DIR` outside the repository’s dependency tree, workers cannot find `tsx`. Resolve the loader to an absolute module URL in the parent.

- **should — `tests/requester-mcp.test.ts:38,142,250,282`: boundary tests miss the failures above.** Workers execute in-process with no-op `kill`; launcher tests inspect arguments without spawning anything; budget tests never reconstruct the core; secret tests exercise benign answers. Add restart/dual-instance reservations, malformed environment ceilings, actual child startup and descendant cleanup, credential-echo results, fifth-hire rejection, queued expiry, and Router/provider failure cases. These tests are meaningful for their current assertions, but do not establish process isolation or durable authority.

Clean — Within one server, synchronous hire admission prevents concurrent budget races; four queued/running tasks are allowed and serving is serialized.

Clean — Per-task policy checks bind API, profile, recipient, amounts and call count; expiry is rechecked immediately before signing. Reusing mandate terms creates a fresh task allowance, charged again against the process ceiling.

Clean — Worker launch uses argv without a shell; task text and provider IDs do not become executable commands. Requester credentials are excluded from the child environment; the Claude invocation disables built-in tools and MCP configuration inheritance.

Clean — Caller-supplied task IDs are map lookups, not filesystem paths. The generated absolute report path is acceptable for a local tool.

Clean — Answers are marked untrusted; API responses are framed as data. Verdict limitations, same-host execution, shared Claude login, and the cheating worker’s zero-call behavior are described accurately, apart from the isolation claims above.

Clean — Status waiting is bounded and repeated result reads initiate no payments.

Reviewed: both requested documents, all four MCP source files, the test file, and supporting requester/worker/runtime paths. `npm run types` passed. Runtime tests were not run because they require filesystem writes in this read-only environment. No files changed.
