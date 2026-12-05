REQUEST_CHANGES

Round-1 disposition:

| Finding | Status |
|---|---|
| 1. Refusal outside ownership lock | **Resolved.** Matching-call mismatches become durable terminal stops; existing latches survive. |
| 2. Reconstruction after timing checks | **Resolved.** Both paths reconstruct before checking margins. |
| 3. Worker-controlled credential echoes | **Partly resolved.** Free-text statements and failure reasons are removed, but unchecked structured evidence remains an echo channel. |
| 4. Reservation expiry before signing/registration | **Resolved.** Both checks are present. |
| 5. Independent attribution evidence validation | **Resolved.** Malformed statement evidence no longer hides intact grant/session evidence. |
| 6. Double’s tombstones and retention | **Partly resolved.** Re-admission is prevented; retention uses the wrong time origin. |

1. **MUST — `agents/requester/src/worker-execution-port.ts:341`: shape-only statement evidence still persists recoverable credentials.**

   Concrete reproduction against the current helper: encode the fixture credential `CREDENTIAL-MARKER-7c1e-1` as hex, pad to 64 characters, and use it as `acceptanceSha256` in an otherwise correctly bound statement. `statementEvidenceOf` accepts it. The same bytes also pass `isSignatureHex` as the signature’s `r`, with `s = 1` and `v = 27`. `#noteState` then saves these values before attribution rejects them.

   This is not limited to encoding: the final-order parser accepts arbitrary printable header values, so a 64-character lowercase-hex credential can be copied directly into either statement digest. A long base64 x402 credential does not fit verbatim in those fields, but shape checks alone do not establish credential exclusion.

   **Fix:** validate semantic evidence before persistence: compare acceptance against R’s trusted acceptance digest, compare the bundle digest against the collected bytes, require the pinned signer, and verify the signature over R’s reconstructed text. Keep only fixed rejection codes otherwise, while still collecting the bundle. Add encoded-credential and hex-credential tests. This addresses unchecked evidence; eliminating every covert channel from a malicious worker’s valid signatures or arbitrary bundle bytes is a different, stronger requirement.

2. **SHOULD — `tests/requester-remote/worker-executor-doubles.ts:223`: retention starts at admission instead of the task deadline.**

   The double calculates both retention deadlines from `clock.now()` at admission. Design §7.1 specifies **task `deadlineAtMs` plus** the published retention intervals. With a task deadline an hour after admission, the default double drops bundles after ten minutes, while the specified worker must retain them until seventy minutes after admission.

   **Fix:** supply the task deadline to the double and calculate default retention from it. Keep explicit short-duration overrides for boundary tests.

3. **SHOULD — `agents/requester/src/worker-execution-port.ts:495`: reservation-note conflict protection is not atomic across processes.**

   Two processes reserving the same worker-chosen ID can both observe no file, then each rename its different note over the destination and return success. This contradicts the new “never replaced by other content” guarantee and can strand the first caller after purchase.

   **Fix:** serialize note creation per reservation ID or publish atomically without replacement, then compare the existing content on conflict.

Other requested checks:

- **Attribution reconstruction:** all nine 7.7 fields are bound correctly, including fixed `outcome: bundle` and `reason: -`. I found no new false-attribution path.
- **Durable wrong-byte refusal:** intentionally sacrifices availability under the requested conservative policy. A buggy R caller can permanently stop its paid call before hand-over. The inspected `start` interface is local; W’s response fields cannot supply `ctx.finalOrder`. Existing latches remain usable.
- **`vi.mock("node:fs")`:** the hoisted hook reaches `fsutil.readBounded` through its named import, delegates actual reads, and resets after each test. No concrete defect found.

Reviewed all six supplied files, including the complete transport diff. No files changed. TypeScript checking passed; the standalone evidence-acceptance reproduction succeeded.

**Could not verify:** Vitest execution was blocked before tests ran by Vite’s configuration-cache write (`EPERM`). Real process-kill recovery, cross-process races, production credential variants, and WR2/WR3 integration remain unverified.
