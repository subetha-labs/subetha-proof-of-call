REQUEST_CHANGES

Round-1 findings:

- **MUST, mode-read failures — resolved.** `readTaskMode` catches filesystem failures after discovery and returns `unreadable`; only the initial `ENOENT` returns `absent`.
- **MUST, startup blocks recovery — resolved.** An unavailable or unusable description now permits startup and locally recoverable proof work. However, this introduces the purchase bypass below.
- **SHOULD, deleted mode record — resolved within the stated limitation.** Recognizable requester-executor traces prevent fallback. Deletion before any trace exists remains undetectable.

New findings:

- **MUST — `packages/toolkit/src/mcp.ts:133`: recovery bypasses the new-work gate and can make new purchases.**  
  Concrete scenario: an unfinished witness-executor task has an unexpired mandate and a sequence in `planning`, with no `call_reserved` entry. Restart while `/v1/witness` returns HTTP 500 but the execution-slot and Router endpoints remain operational. Startup now succeeds with `providers = []`. `resumeTasks()` reconstructs the task using saved APIs (`core.ts:744`); `#runEns` invokes the seam without the gate; `hire.ts:662` calls `planCall()`. `WitnessTransport.reserve()` checks execution capacity only, so quoting, signing and purchasing can proceed while new work is supposedly refused.

  Requester-executor also bypasses this gate when the description parses and advertises the mode but its catalogue is unusable: its preflight checks the mode, not catalogue usability or the trusted Router recipient. After startup with an unavailable description, a later recipient mismatch therefore does not reliably prevent recovery from reaching a new quote or purchase. Recipient pinning still prevents signing an offer to a different recipient; it does not enforce the description gate.

  **Fix:** enforce the gate at the shared boundary before new spending, including resumed sequences and delegated children, while allowing already-paid calls to recover, prove and verify. Gate creation of new child mandates as appropriate. Add a restart test containing an actual unfinished task and assert external quote/sign/purchase counters remain zero. The added recovery test calls `resumeTasks()` on an empty task directory, so it misses this path.

- **SHOULD — `packages/toolkit/src/mcp.ts:113`: failed reads have no retry cooldown.**  
  Sequential `list_providers` requests produce one witness request each while unavailable; `pending` only coalesces overlapping requests. A rapidly failing endpoint can therefore be hammered by a polling client. **Fix:** cache refusals briefly or apply bounded backoff, retaining recovery without restart.

Other requested checks:

- I found no direct MCP-tool or socket-operation bypass: all exposed mandate/hire operations, including `submit`, pass through the gate.
- The empty provider array does **not** constrain existing tasks: they use persisted APIs and mandates. Thus remaining calls can run while catalogue membership is unknown. The former startup exit prevented this during description failures. Conversely, checking an existing task’s providers against a subsequently usable catalogue was not enforced by the old startup gate either.
- Once `loaded` becomes true, description reads stop at this gate. A subsequent recipient mismatch goes unnoticed here. This retains the previous startup-snapshot behavior rather than introducing a separate regression; the newly reachable recovery case is covered above.
- Trace scanning is synchronous and linear in call-directory entries and bounded record contents. I found no normal witness-executor artifact matching these markers. Unreadable legacy directories/records can conservatively refuse the whole home; the broad `executor-run-` prefix also accepts unrelated names. These are compatibility/cost concerns, not demonstrated MUST defects.
- `afterFound` is exported and callable by importing code, but no production caller supplies it, and no tool/socket input reaches it.

Reviewed the changed mode, startup, gate and test code plus core, hire, transport and filesystem recovery paths. `npm run types` and `git diff --check` passed; no files changed.

I could not execute the filesystem-writing suites or build in this read-only workspace. The purchase bypass is established by code-path inspection, not an executed end-to-end reproduction; live endpoint behavior and trace-scan performance remain unverified.
