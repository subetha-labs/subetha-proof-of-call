REQUEST_CHANGES

- **MUST — [disclosure-texts.test.ts:602](tests/hire-page/disclosure-texts.test.ts#L602), `rowsOf`: hidden/example rows count as recorded evidence.** Within section 10, wrapping `| E2 | b | c | 1 | APPROVE | `RT-14: passed` |` in an HTML comment still makes `recordedResult` return `RT-14: passed`. Fenced examples are likewise scanned. This can advance the stage without a visible execution record. Strip comments and fenced blocks before locating the section and parsing its table; add regression fixtures.

- **MUST — [disclosure-texts.test.ts:636](tests/hire-page/disclosure-texts.test.ts#L636), fence removal:** the regex treats three backticks as closing a four-backtick fence. Confirmed that this entirely fenced example makes `evidencePassed(..., "A-2-ACTIVATED")` return `true`:
  `````text
  ````markdown
  ```
  Recorded outcome: A-2-ACTIVATED: PASSED
  ````
  `````
  Track the opening fence’s character and length, and require a valid closing fence. Add a fixture proving this cannot advance the stage.

Reviewed the supplied tracked diff and the untracked test file. The disclosure suite passes **27/27** using `--configLoader runner --no-cache`; `tsc --noEmit` passes. Both findings were reproduced in memory without editing files.

Not verified: the full hire integration suite, deployment/release state, or the coordinator’s promised tasks-document updates.
