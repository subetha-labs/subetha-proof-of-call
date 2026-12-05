REQUEST_CHANGES

- **MUST — [live/src/hire.ts:1279](live/src/hire.ts#L1279)**: `currentCallCounts()` trusts `recordedCalls()`, which checks response readability but never compares its bytes with `verdict.json`’s `local.responseSha256` / `responseBytes` ([task-verdict.ts:374](agents/requester/src/task-verdict.ts#L374)). Truncating a clean plain hire’s `response.bin` to zero bytes leaves its verified count unchanged, so VERIFIED survives cache expiry despite inconsistent evidence. Check the response digest and length; mismatches must yield incomplete records. This fits your boundary without re-verifying proofs.

SHOULD / NIT: None.

The declared boundary is reasonable. Read-only reader reproduction confirmed an empty response still counts as verified; `npm run types` passed. Full integration tests were not run. No files changed.
