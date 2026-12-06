REQUEST_CHANGES

1. **MUST 1 — partially resolved.** The three-part pattern catches new plain sentences such as “The front might have received the plaintext” and “SubEtha has learned the result of the call.” However, ordinary Markdown emphasis bypasses it:
   - `The Verifier can read the _response_.`
   - `The Verifier is _reading_ the response.`

   Both passed the complete check with zero problems. [normalizeBlock](scripts/sync-body-privacy-texts.mjs:244) removes asterisks but leaves underscores, defeating word boundaries. Normalize underscore emphasis and add complete-path fixtures. “The witness encrypts the answer” also passes, contrary to the stated any-tense coverage.

2. **MUST 2 — partially resolved; valid historical citations fail the complete check.** I supplied an inconclusive run record and a README citation containing its exact SubEtha run label. `runRecordProblems` returned no problems, but `syncTree(..., {check: true, labels})` rejected that label as an outside-region privacy sentence. The two checks conflict at [line 451](scripts/sync-body-privacy-texts.mjs:451). Exempt validated historical labels narrowly, preserving checks on surrounding prose. Test valid citations through the complete path, including a historical state different from the release state.

3. **SHOULD — partially resolved.** [The qualification check](scripts/sync-body-privacy-texts.mjs:399) uses `.some()`: one qualified paragraph permits additional unqualified claims elsewhere in the run record. A demonstrated, independently operated record containing one qualified claim followed by a separate paragraph saying “SubEtha does not see the response” passed the complete check. Require D-2 in **every** paragraph containing such a claim.

I reviewed all 20 allow-list entries individually. Their exclusions are substantively genuine: five executor disclosures, six worker/provider statements, four requester receipt/decryption statements, and five coincidental matches. None conceals a claim about Verifier/front response access. One explanatory correction: the shared worker reason says “after verification,” but some entries concern worker-executor access before verification or the local-flow executor.

**Saved-verdict ruling:** the writer is right that changing `WITNESS_NON_CLAIMS` would not trigger the exact comparison in `parseSavedVerdict`; my earlier rejection concern was incorrect. That comparison is restricted to requester-executor and worker-executor.

However, “witness calls are decided again rather than read back” is incorrect. Already-verified witness calls return their saved verdict through [verify.ts:658](agents/requester/src/verify.ts:658) and [savedVerifiedVerdict](agents/requester/src/verify.ts:560), which does not compare `nonClaims`. The follow-up needs no compatibility migration to prevent that rejection, but existing verified witness verdicts will retain their historical wording.

**Verification and limits:** the repository’s `--check` passed. Additional reproductions used in-memory filesystem overrides through the complete check path; no files changed. I read both untracked files, the supplied tracked changes, relevant requirements, protocol labels, and verification paths. I did not run the Vitest suites because their fixtures write temporary files, incompatible with this read-only session.
