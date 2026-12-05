# Witness T4d (requester toolkit) and lane U small items: independent review, round 1

- Date: 2026-12-05. Reviewer: Codex CLI, model `gpt-6-astra`, `codex exec --sandbox read-only`.
- Input: [`witness-toolkit-review-prompt.md`](witness-toolkit-review-prompt.md) plus the staged diff of the change.
- Copied from the reviewer's output; only the file links were shortened to repository-relative `path:line` (they held
  the reviewer machine's absolute paths). Dispositions are at the end.

---

Found three MUST and four SHOULD issues. No files changed.

1. **MUST — Unknown-option errors disclose non-hex tokens.**
   `packages/toolkit/src/cli.ts:62`
   Reproduced with `poc mcp --router-token=witness-shared-token-value-0123`: the complete token appears on stderr. The hex-only secret detector does not protect ordinary Router tokens. **Fix:** never interpolate unknown arguments into diagnostics; return a fixed “unknown option” message. Add regression cases for `--token=value` and arbitrary non-hex secrets.

2. **MUST — Audit executes a binary without checking its recorded hash.**
   `packages/toolkit/src/audit.ts:32`
   MCP rejects a delivery binary changed since setup, but audit only checks existence through `labFromEnv`. A replacement binary therefore runs with access to the task’s decryption keys and evidence. **Fix:** share the binary validation between MCP and audit, requiring the configured sha256 before invoking any binary operation. Test that a changed binary is never executed.

3. **MUST — The trusted Router recipient is not enforced when signing.**
   `packages/toolkit/src/mcp.ts:49`, `agents/requester/src/router.ts:154`
   Startup checks the description’s recipient, but passes no trusted recipient to the signer. `checkQuote` compares `offer.payTo` only with another Router-supplied field; the adapter then signs that recipient. A description naming address A and an otherwise valid quote naming B passes these checks. The disabled ENS seam currently prevents toolkit hires, but the signing adapter does not implement the advertised trust binding. **Fix:** pass the pinned recipient into the toolkit signer and reject mismatching offers before reading the funding key. Test A/B disagreement.

4. **SHOULD — Catalogue response size is checked after unbounded buffering.**
   `packages/toolkit/src/witness-client.ts:55`
   `arrayBuffer()` consumes the entire response before enforcing 256 KiB. A large response can exhaust memory during setup or MCP startup. **Fix:** stream with a cumulative byte limit and cancel immediately on overflow, as the witness transport already does. Test chunked responses without `Content-Length`.

5. **SHOULD — Audit always selects the local-worker answer path.**
   `packages/toolkit/src/audit.ts:37`
   Passing `handoff/answer.json` overrides the auditor’s ENS default, `requester-home/worker-answer.json`. Valid ENS evidence will consequently report a missing answer and cannot reverify its signature correctly. **Fix:** select the answer location from the stored hire kind, retaining the existing default for ENS hires. Test both evidence layouts.

6. **SHOULD — Unsupported-platform enforcement exists only in setup.**
   `packages/toolkit/src/mcp.ts:22`, `packages/toolkit/src/audit.ts:16`
   With existing configuration, direct execution of the bundle bypasses setup and npm’s platform metadata. MCP and audit attempt operation on unsupported platforms. **Fix:** apply a shared runtime platform check before network access or binary execution in both commands.

7. **SHOULD — Secret-file validation and reading use different filesystem operations.**
   `packages/toolkit/src/config.ts:107`
   The initial `lstat` correctly rejects a symlink, wrong owner and permissive mode, but subsequent path-based reads can open a replacement file or symlink. **Fix:** open with `O_NOFOLLOW`, validate owner/type/mode/size using `fstat`, and perform a bounded read from that same descriptor for both secret files.

Validation and review coverage:

- `npm run types` passed. An in-memory esbuild build passed, with the declared runtime dependencies external and no worker modules, Anthropic SDK or absolute home paths.
- Package metadata has the intended whitelist, bin mapping and pinned dependencies; no install/postinstall hook. Actual pack enumeration was blocked by sandbox cache-write restrictions.
- Targeted tests: 16 passed; 103 failed under filesystem restrictions, so regression coverage remains unverified.
- Static review found local MCP tool names/order preserved and the default local `serveTask` branch unchanged.
- Reviewed toolkit, vendored client, requester/MCP/protocol changes and their runtime dependencies. Attribution and MIT notices are present; upstream retrieval failed, so byte-for-byte provenance remains unverified.

**REVISE**

---

## Dispositions (author)

All seven applied; none declined. Re-reviewed in round 2 ([`witness-toolkit-review2.md`](witness-toolkit-review2.md)).

| # | Change |
|---|---|
| 1 | Unknown options are never echoed (fixed message); tests with `--router-token=<token>` and a bare non-hex token |
| 2 | `trustedLab` checks the binary's sha256 against setup's at start and before every run, for `poc mcp` and `poc audit`; test replaces the binary after start and checks it did not run |
| 3 | `routerFromAccess(…, expectInbound)` refuses an offer whose payTo, network or asset differ from the trusted Router recipient, Base Sepolia, test USDC, before the key is read; `poc mcp` passes the recipient trusted at setup; A/B test with zero key reads |
| 4 | `boundedBody` streams with a byte limit and cancels; chunked test without a length header |
| 5 | `answerOptionFor` (agents/requester/src/audit.ts) used by `poc audit` and `RequesterCore.auditTask` |
| 6 | `platformRefusal()` in `poc mcp` and `poc audit` |
| 7 | Secret files opened once with `O_NOFOLLOW`, checked with `fstat`, read bounded from the same descriptor; symlink test |

The tests the reviewer could not run in its sandbox were run by the author: `npm run types` and `npm test` pass.
