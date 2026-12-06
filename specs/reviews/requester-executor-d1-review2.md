REQUEST_CHANGES

Round-1 dispositions:

- **MUST 1 — resolved.** The three stage lines agree. The dated O-5/D-5/design 8.4 amendment accurately distinguishes implemented code from recorded A-1 acceptance and grants no additional rollout permission.
- **MUST 2 — partially resolved.** The original cases are covered, but new affirmative claims still evade the scanner.
- **MUST 3 — unresolved.** The checker accepts stale stages and template notes, and incorrectly gates restricted acceptance on completion of the acceptance run.
- **MUST 4 — resolved for the changed disclosure paragraphs.** `verifierSees` and the static page use the release-state sentence. Coverage still excludes exported `HIRE_NON_CLAIMS`; see the integration qualification below.
- **SHOULD 5 — resolved.** The exact “On this page that would change nothing” sentence is restored; design 8.4 explicitly assigns the F2 update.
- **SHOULD 6 — resolved.** Architecture’s loopback/co-location statements are scoped to the appropriate flows.

Remaining findings:

1. **MUST — scanner still exempts affirmative quoted claims.**  
   `tests/hire-page/disclosure-texts.test.ts`, `GOVERNED_QUOTE` and `scan`: `\w+` accepts any word, including an adverb, rather than establishing a negated verb governing the quotation. This input returns **zero hits**:
   ```text
   This is not merely "SubEtha sees nothing"; it is stronger.
   ```
   That affirms—and strengthens—the forbidden claim. Restrict the exemption to explicit supported negated-claim constructions; add this regression.

2. **MUST — wrapping still bypasses scanning on covered surfaces.**  
   Same file, `unitsOf`: blockquote lines become independent units, and HTML is scanned line by line. Both return **zero hits**:
   ```text
   > This is a portable
   > proof.
   ```
   ```html
   <p>This is a portable
   proof.</p>
   ```
   These render as ordinary affirmative claims. Join blockquote paragraphs and HTML text across source line breaks before scanning. Apply the normalization to body-privacy checks too.

3. **MUST — stage checks are not bidirectional.**  
   Same file, `stageProblems`, lines 338–365: with approved code, passed E2/F1, and passed F2 evidence, both these stale lines return **no problems**:
   - `built and locally tested; not enabled on the public witness. No released toolkit has it.`
   - `in restricted acceptance on the public witness; not generally available.`

   Only the unbuilt→implemented and interim→local transitions have stale-stage checks. Require the stage corresponding to the recorded rollout, including rejecting the obsolete no-release assertion after F2. Cover zUSDC transitions similarly.

4. **MUST — approved template notes count as acceptance.**  
   Same file, `approved`, lines 324–326: substring matching accepts an E2 row with outcome `APPROVE` and notes:
   ```text
   Template: RT-14: passed / partly met (no Router); not yet run
   ```
   The local stage returns **no problems**. Parse an unambiguous recorded result, reject unresolved alternatives/conflicts, and test an approved row whose template was never replaced. The existing template fixture only tests an empty outcome.

5. **MUST — restricted-stage prerequisites contradict O-5.**  
   Same file, lines 355 and 365, requires A-2/A-7 success for restricted acceptance. Requirements O-5 and A-2/A-7 explicitly place those runs **inside** restricted acceptance; design section 11 likewise orders `restricted → A-2 → general availability`. Record and check authorization/proxy/restricted activation separately from paid-run success. A correctly authorized restricted deployment awaiting its first paid run must be representable.

6. **SHOULD — reconcile stage-update ownership after E2.**  
   Design 8.4 now says the interim wording lasts until E2 records A-1, but `specs/requester-executor-tasks.md` assigns stage updates to S only after F1/F2/ZF, and E2 owns only integration-test files. Assign an S update after E2, or explicitly extend E2’s ownership, so recording A-1 does not leave mandatory stage tests failing.

The proposed WR2/WD1 deferral is **acceptable for integration of D1 after these D1 fixes**, provided the four named statements are explicitly tracked with owners as release blockers. It is not evidence that `/hire` is already consistent: `HIRE_NON_CLAIMS` includes the unconditional `WITNESS_NON_CLAIMS` statement and is omitted from `hireTexts()`. The follow-up should correct and test that exported surface as well as `llms.txt` and the requester-executor strings.

Reviewed the supplied tracked diff, the untracked test, and relevant requirements/design/task/protocol passages. The adversarial results above were reproduced by executing the actual checker functions in memory. Vitest could not start because Vite attempted to write its temporary config under the read-only filesystem. I did not verify browser behavior, deployment, npm publication, or real acceptance runs. No files changed.
