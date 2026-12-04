# Witness T4d (requester toolkit) and lane U small items: independent review, round 2 (readback)

- Date: 2026-12-05. Reviewer: Codex CLI, model `gpt-6-astra`, `codex exec --sandbox read-only`.
- Input: [`witness-toolkit-review2-prompt.md`](witness-toolkit-review2-prompt.md) plus the staged diff after the round-1
  fixes. Copied from the reviewer's output unchanged. Dispositions are at the end.

---

The round-1 MUST fixes address the reported cases. Recipient/network/asset checks precede key access; both audit and MCP use `trustedLab`; unknown options no longer echo tokens. Streaming limits, runtime platform checks, and audit answer-path selection are correctly wired. Four SHOULD items remain.

- **SHOULD — Binary validation still has a check/use race.** `packages/toolkit/src/delivery.ts:107–108`: hashing opens the configured path, then execution opens it again. Replacement between those operations can execute unchecked bytes; the “never executed” claim is stronger than the implementation. **Fix:** execute a verified private snapshot, or explicitly narrow the guarantee and document concurrent filesystem mutation as outside its protection. Add a replacement-during-validation regression test.

- **SHOULD — A FIFO can hang secret-file validation indefinitely.** `packages/toolkit/src/config.ts:107`: blocking `openSync(O_RDONLY)` occurs before `fstat` rejects non-regular files. A named pipe with no writer blocks setup or MCP startup. **Fix:** include `O_NONBLOCK`, then retain the descriptor-based regular-file check. Test prompt rejection of a FIFO.

- **SHOULD — MCP startup now unnecessarily reads the funding key.** `packages/toolkit/src/config.ts:93–95`: `privateFileTrouble()` delegates to the content-reading helper, so `runMcp()` loads the key before any signing operation. This contradicts the documented signing-time-only read policy. **Fix:** share descriptor validation separately from content reading; startup should validate metadata and close the descriptor without reading its contents.

- **SHOULD — Audit-path fixes lack wrapper-level regression coverage.** `packages/toolkit/src/audit.ts:45–46` and `agents/requester-mcp/src/core.ts:581–583`: selection matches the existing evidence layouts, but the added tests do not exercise either wrapper with both layouts. **Fix:** test ENS evidence using `worker-answer.json` and local evidence using `handoff/answer.json`, including a conflicting answer at the other location.

Review coverage: read both round-1 files and reviewed the staged toolkit, Router client, requester/MCP, protocol, packaging, documentation, and test changes. Package whitelist, pinned external dependencies, install hooks, MIT notices, and attribution look consistent. Local MCP tools and default local transport behavior remain preserved. Upstream byte-for-byte provenance was not independently verified.

Validation:

- `npm run types` and staged whitespace checks passed.
- In-memory esbuild bundling passed; no worker modules, Anthropic SDK, or absolute home paths appeared.
- Vitest could not start because its configuration loader requires a filesystem write. Pack enumeration likewise failed on a cache write. Regression execution and actual package enumeration remain unverified.
- No files changed.

**APPROVE WITH CHANGES**

---

## Dispositions (author)

No MUST, so not re-reviewed. All four SHOULDs applied:

| Item | Change |
|---|---|
| check/use race | The guarantee is narrowed in `trustedLab`'s comment: a binary replaced after setup or between runs is not executed; a same-user process swapping the file in the instant between the hash and the start is not stopped (same-user isolation is one of the verdict's non-claims). No snapshot copy (a 48 MB copy per data directory was judged not worth it for that case); no race test |
| FIFO | Secret files are opened with `O_NONBLOCK` as well; test: a FIFO is refused at once |
| key read at startup | `privateFileTrouble` checks the descriptor's metadata and closes it without reading; only `readFundingKey` (at signing) and `fundingKeyAddress` (setup) read the content |
| audit-path coverage | The selection is one function, `answerOptionFor` (agents/requester/src/audit.ts), used by both wrappers; tested for both layouts |

Author's checks the reviewer could not run: `npm run types`, `npm test`, `npm pack --dry-run` (5 files: LICENSE, README.md,
THIRD_PARTY_NOTICES.md, dist/poc.mjs, package.json). Vendored-file provenance checked by the author against
`subetha-router` at `9f111c3d2c604d39d72916421ae51752154847a3`: `src/private.ts` and `src/x402-payer.ts` equal the source
files byte for byte below their two-line header.
