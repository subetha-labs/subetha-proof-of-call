REQUEST_CHANGES

- **MUST — `witness/src/gateway.ts:2619`: Switching to stage 0 removes a disclosure while the disclosed work can still be running.** Attach a grantee, then call `setWorkerExecutor("off")`: the stream continues, but `disclosures.workerExecutor` disappears. The new rollback test explicitly exercises this situation and incorrectly requires the disclosure’s absence. Stage 0 therefore does not imply “nothing of this mode can run.” Publish the disclosure at every stage, as B2 does, and update the expectations. Obtain coordinator authorization for any affected tests outside WS2 ownership. This preserves WD-6/design 11.3’s explanation of visibility and attribution during rollback.

- **SHOULD — `tests/witness/grant-stages.test.ts:396`: The compatibility assertion misses capability-parser failure.** `parseWitnessDescription()` returns outer `ok: true` even when `value.executionModes.ok` is false. Consequently these tests pass while the committed toolkit considers requester-executor unavailable. Assert successful capability parsing at worker stage 0, and explicitly assert/document the current incompatibility at nonzero stages until the reader is widened.

The remaining implementation decisions are acceptable:

- Membership uses the trusted payer after authentication and existing-record checks. Retrieval/replay remains available; rejected membership is nonterminal for grantee attaches.
- `verifierGrants` uses `GrantLimits.published()` and the shared session-limit source. Tests exercise published thresholds with alternative values, rather than only comparing copied constants.
- Effective-state advertising, ordering, shared restriction fields, and withdrawal/pause handling match the contract.
- The public-stage privacy gate is expressly required by WO-2/design 5.5. Keeping it in the production environment builder while allowing programmatic test configurations is reasonable.
- Publishing limits at every stage is appropriate.
- Keeping drain JSON unchanged is acceptable: its counters cover both modes, and only `drainComplete` establishes drainage. The coordinator’s runbook update should explicitly state that `stage` remains requester-executor’s stage.
- The sibling test file changes only the authorized disclosure assertion and its supporting imports/assertion; other tests remain untouched. All six changed files otherwise match ownership.

The toolkit deployment consequence is confirmed at `packages/toolkit/src/witness-client.ts:131,144`: public worker advertising yields `modes_malformed`; restricted advertising yields `restricted_malformed`. **Widen and release the toolkit reader, and update affected clients, before deploying any nonzero worker stage.** The witness should retain truthful advertising; hiding the mode to accommodate the old reader would violate its publication contract.

Checks: TypeScript and `git diff --check` passed.

Could not verify: witness tests could not start because read-only permissions blocked Vite’s temporary file. I also could not locate a separate 0.1.2 description reader in `packages/protocol`; the committed toolkit reader is statically compatible at stage 0. No live deployment, Caddy, Linux, or real restart execution was verified.
