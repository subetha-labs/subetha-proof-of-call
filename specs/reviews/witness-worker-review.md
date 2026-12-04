**REVISE**

Priority assessment:

1. **SSRF / rebinding — finding.** Address classification, mixed-answer refusal, pinning, TLS validation, redirects and body limits look correct. Tests assert actual socket destinations for initialization and later MCP calls. However, a malicious response can crash the requester.
2. **ENS pinning — ok.** Reads use one block number, followed by hash verification and one restart; CCIP-Read is disabled, with no endpoint/key fallback. The required real Sepolia smoke check is not evidenced here.
3. **Signatures / replay — ok.** Builders bind the requested fields and transcript; verification uses the resolved address, rejects expiry and noncanonical signatures, and covers stored-text mutation. Constant protocol/chain rejection is covered by frozen parser tests rather than signature mutations.
4. **Worker cannot spend — finding.** Existing spending credential names are guarded and no payment operation is introduced, but the CLI brain ignores the configured token limit.
5. **Idempotency / persistence — finding.** Normal single-process operations and transcript closure look sound; stale-lock takeover and recovered-task deadlines are defective.
6. **Conformance — finding.** Frozen protocol is untouched and local agent behavior is preserved. There is an unrelated document deletion, and error paths lose the no-call label.

Findings:

- **must — `packages/identity/src/safe-fetch.ts:375–385`: remotely triggered uncaught exception.** Node can deliver an HTTP status such as `600`, but `new Response(..., {status: 600})` throws. This happens inside an event callback, outside the Promise executor’s exception handling, after `settled = true`; it can terminate the sponsored requester. **Fix:** validate status and wrap response/header construction in `try/catch`, rejecting with a fixed error before marking success. Add a real TLS response test for an invalid Fetch status.

- **must — `agents/worker-service/src/store.ts:104–105`: stale-lock takeover is not exclusive.** Two starters can both read the same dead owner and then replace its lock; both may become owners. Concurrent task writes can lose supplied records or overwrite signed results. **Fix:** use a process-held OS lock, or refuse stale locks until exclusive recovery is performed. Add a multiprocess stale-lock contention test.

- **must — `agents/worker-service/src/service.ts:118–126`: recovered pending tasks never time out.** `start()` marks them restarted but installs neither a supply timer nor a wall timer. Four abandoned recovered requests can occupy all task slots indefinitely, including after `deadlineAtMs`. **Fix:** restore bounded recovery timers from persisted timestamps; close and sign when the deadline expires, while preserving the full transcript if supply arrives first.

- **must — `agents/worker-service/src/service.ts:278–289`: wall timeout does not stop the brain.** `Promise.race` publishes a result and releases capacity while the losing model loop continues. It can make further model requests after task closure, allowing active model work to exceed the task limit. **Fix:** propagate cancellation through the loop and model provider, stop outstanding waiters, and retain capacity until execution has stopped. Test that no additional completion starts after timeout or shutdown.

- **must — `agents/worker-service/src/brain.ts:18`: CLI token bound is ignored.** `WORKER_MAX_TOKENS` is passed only to the API provider; `claudeCliComplete(model)` has no configured token budget. Its output-buffer limit does not bound model token consumption. **Fix:** enforce a supported provider token budget or disallow `claude-cli` in the service until bounded.

- **should — `agents/worker/src/brains.ts:251`: no-call failures lose their label.** A rejected completion escapes to `runBrainWithPort`, which returns an unlabelled generic answer. Service timeout/restart answers are also unlabelled for this brain. **Fix:** preserve the no-call label on every terminal path and test provider failure, timeout and restart.

- **should — `specs/ens-registration.md:1` (deleted): unrelated, out-of-lane deletion.** This removes operational registration evidence outside W’s ownership. **Fix:** restore the document.

Reviewed the listed implementation/tests, authoritative spec sections, frozen protocol, and installed viem implementation. `npm run types` **passed**. Runtime suites were not executed because they create files and this session is read-only. No files changed; no embedded credential was found.
