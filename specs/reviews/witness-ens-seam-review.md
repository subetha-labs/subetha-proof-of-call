<!-- Independent review of commit 4502e11 (task/witness-ens-seam), Codex CLI `codex exec --sandbox read-only -m gpt-6-astra`.
Prompt: specs/reviews/witness-ens-seam-review-prompt.md (followed by `git diff origin/task/witness-integration..4502e11`).
Disposition: both MUST and the SHOULD fixed in ec29635 (shutdown via HireDeps.shouldStop, resolve_worker through
RequesterCore.guarded, quote pacing via HireDeps.beforeCall). -->

- **MUST — `agents/requester-mcp/src/core.ts:540`: Running ENS hires ignore shutdown.** `shutdown()` stops only `#current`, which ENS hires never set. Once `seam.run()` starts, it can continue accepting requests and making purchases after shutdown begins. `exitWith()` then forcibly exits after 20 seconds, potentially interrupting a paid call. **Fix:** propagate cancellation through the seam and orchestrator; stop new calls on shutdown while preserving/reconciling any purchase already underway. Test shutdown during worker polling and during payment.

- **MUST — `agents/requester-mcp/src/tools.ts:150`, `agents/requester-mcp/src/ens-tools.ts:28`: `resolve_worker` bypasses secret filtering.** Its result goes directly from `resolveWorkerView()` to serialization, without the core’s `#guard`. A worker that receives a hire’s `taskSecret` can publish it in its ENS context; a subsequent lookup returns it verbatim. Marking that text untrusted does not redact credentials. **Fix:** route resolution results through the same process/task secret guard as other tools. Test a resolver returning a previously issued task secret in context and endpoint fields. The current secret test only checks that an ordinary result happens not to contain the secret.

- **SHOULD — `agents/requester-mcp/src/core.ts:540`: ENS hires bypass shared quote pacing.** Local hires invoke `#paceQuote()` through `beforeCall`; the ENS seam receives no equivalent hook. Consequently, `quotesPerMinute` does not constrain ENS calls, including mixed local/ENS workloads. Serial execution alone does not enforce that limit. **Fix:** pass a shared pacing hook through the seam and invoke it before planning each new call, without charging resumed calls twice. Add a clock-controlled test spanning both paths.

Reviewed the supplied changes and surrounding hire, persistence, resolver, shutdown, and design code. TypeScript checking passed (`tsc --noEmit --incremental false`). Runtime tests were not run because their fixtures require writes in this read-only environment. No files changed.

REQUEST CHANGES
