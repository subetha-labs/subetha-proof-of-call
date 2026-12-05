REQUEST_CHANGES

- **MUST — `tests/hire-page/disclosure-texts.test.ts:219–227`, `markdownLines`:** `rest.indexOf("<!--")` treats a comment opener inside an inline code span as an actual HTML comment. This can hide contradictory evidence and incorrectly authorize a higher stage. Reproduced: `evidencePassed(..., "A-2-ACTIVATED")` returns `true` for:

  ```markdown
  Recorded outcome: A-2-ACTIVATED: PASSED

  The comment opener is `<!--`.

  Recorded outcome: A-2-ACTIVATED: FAILED
  ```

  Both outcome lines are visible Markdown; the parser must reject this. Respect inline code spans when detecting comments and add a regression fixture.

Reviewed the updated test file against the supplied tracked diff. All 30 targeted tests and `tsc --noEmit` pass. The reported fence cases are addressed.

Not verified: full test suite, deployed witness behavior, or release/acceptance evidence beyond the local records.
