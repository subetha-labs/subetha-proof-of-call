REQUEST_CHANGES

**MUST findings**

- **Stage exceeds recorded acceptance** — `README.md:280`, `docs/ARCHITECTURE.md:75`, `packages/toolkit/README.md:32`: “built and locally tested” is O-5 stage 2, which requires A-1 with real binaries, either fully met or missing **only** the paid Router/provider portion. E2 is unrecorded; test doubles alone do not qualify. The parenthetical honestly describes the gap but does not satisfy O-5. Record an explicit interim wording amendment such as “implemented; automated tests passed; A-1 pending; not enabled on the public witness,” or complete and record A-1.

- **Scanner exemptions hide affirmative claims** — `tests/hire-page/disclosure-texts.test.ts`, `quoted`, `sentencePrefix`, `inNonClaimList`, `scan`. These examples escape detection:
  - `Our guarantee is "SubEtha sees nothing".`
  - `No setup is required and this is a trustless proof.`
  - `It does not prove:` followed by `- Refunds. This is a trustless proof.`
  - `This is a portable` followed on the next line by `proof.`

  Quotes must not automatically exempt claims; negation must apply to the claim itself; list exemptions must not cover subsequent affirmative sentences. Normalize wrapped prose and add adversarial regression cases.

- **Stage tests do not validate recorded outcomes** — `tests/hire-page/disclosure-texts.test.ts:225–261`. Existing test files or evidence filenames do not establish successful acceptance. An empty or failed F1/F2/ZF evidence file can satisfy the corresponding existence check. The local-stage test explicitly accepts absent A-1 evidence with an “incomplete” substring. Validate recorded outcomes and prerequisites, with negative cases for missing, incomplete and failed evidence.

- **Contradictory privacy claim remains on the same page** — `live/src/hire.ts:282`, `HIRE_DISCLOSURES.verifierSees`, and `live/public/hire.html`, “The Verifier sees the request, not the response body.” These contradict the current inconclusive state and the newly added mode disclosure. Correct both now through a coordinator-recorded ownership extension or the assigned owner’s companion change. Extend body-privacy tests to the exported disclosures and page text; currently that check covers documentation only.

**SHOULD findings**

- **Additional unreported exact-string difference** — `live/src/hire.ts:292`: design 8.4 says “On this page **that would** change nothing”; implementation says “On this page **that mode would** change nothing.” Restore the exact sentence or include this third difference in the coordinator’s design amendment. The new test repeats the implementation’s altered sentence, so it cannot detect this design drift.

- **Stale topology statement** — `docs/ARCHITECTURE.md:204`: “a verifiable call always runs on the Verifier’s host” contradicts the requester-executor description immediately around it. Scope this statement to the original flow.

**Verdicts on the five deviations**

1. **Both substantive changes are correct.** Inconclusive privacy wording and explicit unreleased/unavailable status follow the supplied facts. Amend design 8.4 and corresponding stale requirements; do not restore unsupported claims. Also resolve the third wording difference above.
2. **Honest qualification, but inconsistent with O-5.** Automated local testing is not its defined acceptance stage.
3. **Correct.** “Not built” reflects the CZ records and supplied facts; the brief’s assumed scheduling cannot establish completion.
4. **Correct.** `executionMode` avoids colliding with the existing `mode: "nested"` and is exposed in JSON, rendered hires and the no-JavaScript view.
5. **Documentation corrections are correct.** WR2-owned protocol/requester strings can remain assigned to WR2 during coordinated integration, with their completion tracked before release. The page’s contradictory `verifierSees` claim needs a companion correction now. Ownership boundaries explain deferral; they do not make the claim acceptable.

**Checks and limitations**

Reviewed all changed files, including the untracked test, against the requested specifications and records. No unrelated ownership changes, introduced hire “delegate” wording, secrets or machine-specific paths were found. Cost figures match the specification and exported `MODE_LINES`: approximately 4.2 seconds, 1.5 GiB, 2 GiB free memory, and the warning around 1 Mbit/s.

The hire assertions compare against exports, and privacy/cost checks use exports. However, exact disclosure wording is also retyped, and the stage/scanner tests have the gaps above.

`git diff --check` passed. All **14 disclosure tests passed** using `--configLoader runner`; their passing does not resolve these findings. The default test invocation was blocked by a read-only cache write. I did not verify browser rendering, the hire end-to-end suite, real-binary acceptance, external deployment/npm state, or reproduce the measurements; external status was assessed against the supplied facts and repository records.
