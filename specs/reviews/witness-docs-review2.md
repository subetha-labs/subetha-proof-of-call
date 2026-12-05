<!-- Submission docs (T9), independent review round 2: Codex CLI, `codex exec --sandbox read-only -m gpt-6-astra`,
2026-12-05, on the docs diff against d144566 after the round-1 fixes (prompt: witness-docs-review2-prompt.md; the
diff also carried the unrelated CSS commit ac86094). Verbatim output. Disposition (author): the must is applied — the
README's first way in now says /hire is being deployed and points to the recorded run until a public /hire run is
recorded; both should applied — ARCHITECTURE calls the toolkit README's statement shorter and partial (README too), and
the "only its own identity key" parentheticals are removed. Not re-reviewed (one re-review was the budget). -->

VERDICT: REVISE

| Round-1 finding | Status |
|---|---|
| 1. Incomplete non-claims | Resolved: substantive limits added to SUBMISSION and ARCHITECTURE, with README references. |
| 2. Identical `nonClaims` claim | Partially resolved: verdict wording corrected; toolkit disclosure coverage still overstated. |
| 3. ENS trust and wrong-key claims | Resolved: attribution scope and acceptance versus answer timing distinguished. |
| 4. Worker holds no key | Substantially resolved; “only” introduces a smaller inconsistency below. |
| 5. Unsupported `/hire` availability | Partially resolved: status/checklist corrected, but README’s primary entry remains unconditional. |
| 6. Vendored client disclosure | Resolved in all three documents. |
| 7. Review index table | Resolved. |
| 8. README entry-point length | Resolved: concise entries, prerequisites moved down. |

1. **must** — `README.md:16`: The primary call to action still tells judges to hire in their browser and watch a completed flow, while line 135 says deployment is underway with no recorded `/hire` run. The later caveat does not fix the first-30-seconds claim. **Fix:** qualify this first entry as pending deployment verification and lead with the recorded run or established demo until an actual public `/hire` completion is recorded.

2. **should** — `docs/ARCHITECTURE.md:143`: “The witness-specific disclosures are printed … in the toolkit’s README” remains inaccurate. Its trust statement covers executor plaintext, local custody, common witness/Router operation and failed-call refunds; it omits the Verifier’s view, proxy-path trust, ENS attribution scope and common demonstration-worker operator. **Fix:** describe it as a *partial trust statement* and link to the full README disclosures, or add the missing disclosures there.

3. **should** — `README.md:50`; `docs/ARCHITECTURE.md:51`: “It holds only its own identity key” conflicts with ARCHITECTURE’s worker row at line 48, which also lists a per-task secret and model credential. The worker implementation uses `ANTHROPIC_API_KEY` (`agents/worker-service/src/brain.ts:15`). **Fix:** remove the parenthetical; the preceding statement that W receives none of R’s funding/decryption keys is sufficient.

Reviewed all eight changed files against the requirements, relevant code and recorded T7 evidence. `git diff --check` passed; no exposed secrets or personal absolute paths found in the added documentation. No files modified; runtime tests not run. The supplied diff also includes a CSS change.

ENS integration fits the repository’s recorded criteria substantively; live-demo completion remains unverified. The official prize page could not be retrieved, so current external criteria were not independently confirmed.
