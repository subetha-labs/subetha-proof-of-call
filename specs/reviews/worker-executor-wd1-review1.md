REQUEST_CHANGES

The reasons are gaps in WD1’s regression guards, **not** the explicitly deferred `WITNESS_NON_CLAIMS` blocker.

- **MUST — `scripts/sync-body-privacy-texts.mjs:157`, `BODY_PATTERNS`: ordinary body-privacy claims evade `--check`.** I injected “The Verifier cannot read the response.” into README content in memory and ran `syncTree(..., {check:true})`: it returned `changed: []`, `problems: []`. “The response is hidden from SubEtha”, “SubEtha’s Verifier can read the response”, and “Whether the Verifier can read the response remains unproven” also escape detection. These cover affirmative privacy, contrary evidence and uncertainty. Expand the patterns and add negative fixtures exercising the complete check path. A heuristic need not understand arbitrary English, but these are ordinary edits within the required guard’s scope.

- **MUST — `tests/worker-executor-texts.test.ts:350`, `MUST_RECORD` / `labelProblems`: WD-5 is not enforced for every cited run.** Only two filename patterns require a state and label independently of their contents. Both an unlabelled `worker-executor-extra-run.md` and an evidence summary linking to `worker-executor-wf3-wa8.md` returned no problems in my probes. Recognize worker-executor run records and citations explicitly, requiring the appropriate historical label wherever cited. Add fixtures for missing labels on both runs and citations.

- **SHOULD — `tests/worker-executor-texts.test.ts:374`: check WD-5’s trust qualification.** A demonstrated, independent-operator label followed by “SubEtha did not see the response body” passes without D-2’s trust statement. WD-5 requires that qualification even when the operator and state conditions hold.

The delivered document text otherwise looks consistent with the supplied facts:

- All **15 generated regions** match the current protocol/witness functions. In-memory regeneration was idempotent in all three states. Marker validation rejects unknown, unclosed, nested and loosely formatted markers; the CLI rejects state arguments.
- I found no demonstrated or contrary protocol-privacy wording in the owned static documents outside the acknowledged blocker’s separate surface.
- Status, toolkit availability, public-stage gating and manual crash recovery are accurately qualified. The requester-executor and zUSDC stage lines are unchanged.
- Credential wording is correctly scoped: W receives the **final order containing the single-use upstream payment header and the signed execution grant**, not the payer’s funding key or inbound credential. The architecture passage describes that hand-over.
- D1’s scanner retains the generated text through the HTML-comment markers; its allow-list, stage checks and blocker tracking remain meaningful. Requester tasks section 10 contains **no HTML comment**, and this change does not modify it.
- The `/llms.txt` fix uses the state function and its new test passes. No newly introduced misuse of “delegate”, secret or local filesystem path was found.

I prefer **option (1)** once ownership permits it. `types.ts` must **not import `execution-grant.ts`**: WR2 already demonstrated the initialization-cycle failure. The proposed leaf must have no runtime dependency path back to `types.ts`, `execution-grant.ts`, or the package barrel. Pay particular attention to preserving `WitnessFormatError` behavior without recreating a cycle through `witness.ts` / `validate.ts`. Prove unchanged public exports, all three state outputs, byte-identical demonstrated witness wording, invalid-state behavior, and successful fresh-process imports through each relevant entry point. Update WB’s documented constant location and remove D1’s blocker entry only with the fix.

Option (2) spreads responsibility across callers and retains an unsafe unconditional fallback. I would not choose it as described.

**The saved-verdict assurance needs correction.** `agents/requester/src/verify.ts:390` compares saved non-claims exactly against `verdictNonClaims`; witness calls obtain `WITNESS_CALL_NON_CLAIMS`. Changing its line in today’s inconclusive state therefore rejects saved witness verdicts containing the old line. Demonstrated-state byte identity does not prevent that. Require an explicit compatibility test and decision before the follow-up; unchanged showcase data alone cannot establish compatibility.

Validation: D1 **30/30 passed**; read-only WD1 selection **16 passed, 5 skipped**; TypeScript and `git diff --check` passed. I reviewed all changed files, both untracked files, the requested specifications and relevant protocol/validation code. I did not run scratch-file-writing tests, the full suite, deployments or real experiments, and could not establish compatibility against private saved verdicts. No files were changed.
