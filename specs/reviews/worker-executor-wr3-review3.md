APPROVE

No remaining MUST for the saved-decision validation issue.

- The inline fallback is sufficient for its restricted outcome: it requires matching call identity and a ledger-backed not-verified reason. Any verified ledger line prevents that fallback from downgrading the call. Forging the verdict alone cannot override a verified ledger decision.
- For local/witness verified calls, `verifyCall` returns through `savedVerifiedVerdict` before collection, attestation, or network access (`verify.ts:658`). It does acquire/release the decision lock and validate prerequisite files. Its saved-verdict validation is weaker than the executor modes’ validation, but the hire now uses that existing contract.
- Newly constructed verified supplies use the returned verdict’s digest and check the response against it. The `supplying` state still replays its persisted payload unchanged (`hire.ts:973`); it does not re-read the verdict.

**SHOULD — `agents/requester/src/hire.ts:1192`:** Document or harden the remaining legacy missing-response behavior. For a local/witness verified decision, missing or oversized `response.bin` passes the saved-verdict check, then falls through to `not_verified` with `response_missing` at line 1213. Thus the writer’s blanket “on any failure nothing is supplied” statement is too broad. This behavior predates this change; it does not reopen the reviewed validation bypass.

Reviewed the supplied tracked changes, all three named untracked files, and the relevant verification/resume helpers. No files changed.

Validation: `npm run types -- --incremental false` passed. I did not run tests because their fixtures require filesystem writes under this read-only review. The reported green tests, verified `already_decided` recording-site case, and interrupted-repair recovery after fixing corruption remain dynamically unverified.
