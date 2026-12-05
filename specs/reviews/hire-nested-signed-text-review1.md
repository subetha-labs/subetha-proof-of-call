REQUEST_CHANGES

- **MUST — `live/src/hire.ts:1507–1508`:** Missing `hire-seqs.json` becomes an empty transcript through `readHireSeqs`. After a completed child hire, losing this file produces a different supplied digest while retaining `validByRequester: true`. Likewise, well-formed edits to answer/claims are not checked against the recorded result. Verify the reconstructed text against the recorded signature before publishing it; withhold on mismatch.

- **MUST — `live/src/hire.ts:1506–1508`:** Publication ignores `record.result.valid`. The requester persists answers even after `answer_signature_invalid` or `claim_child_unknown`; this code can publish them as texts the worker signed, including cases where verification was skipped. Withhold signed text when the requester check failed, or explicitly present it as an unverified candidate.

- **SHOULD — `tests/hire-page/delegated-hire.test.ts:374`:** Add regression cases for missing hire-seqs after a successful delegation, changed answer/claims, inconsistent payload digests, failed requester checks, and running/no-result children. Current recovery assertions establish only the happy path.

For intact records, acceptance bytes match the requester’s generated acceptance, and delegated claims/supplied entries use the same builders. No new task-secret, raw-payload, or filesystem-path exposure found in normal generated texts; child acceptance additionally exposes its signed endpoint and binding metadata.

Reviewed all three changed files and supporting verification/readers. Typecheck passed. Runtime tests were not run because their fixtures require filesystem writes in this read-only environment.
