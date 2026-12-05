REQUEST_CHANGES

1. **MUST — Normalization misses ordinary rendered claims.** In `tests/hire-page/disclosure-texts.test.ts`, `markdownUnits`, `htmlUnits` (lines 171–179), and `jsStringUnits` (182–219), I reproduced **zero hits** for:
   - Markdown: `This is a **portable** proof.`
   - Body privacy: `SubEtha does **not** see the response body.`
   - HTML: `<p>A portable&#32;proof.</p>`
   - Attributes: `<img alt='A trustless proof'>` and `<img alt="A portable&nbsp;proof">`
   - JS: `"portable " + /* translation */ "proof"` and `"portable\tproof"`

   Normalize inline Markdown formatting, decode entities in both text and attributes, accept valid attribute quoting, and decode JS escapes and comment-separated concatenations. Add these regression fixtures.

2. **MUST — A context-dependent allow-list fragment permits an affirmative claim.** At lines 291 and 325, `that the upstream executed exactly once` is globally exempt. Consequently:
   ```markdown
   We guarantee:

   - that the upstream executed exactly once
   ```
   passes. All ten entries are genuine non-claims **in their current locations**, but this entry is not intrinsically a negation. Scope fragment exemptions to their specific non-claim sources/fields, or make their wording self-contained. Appending clauses to the same unit does not test this failure.

3. **MUST — Record parsing still accepts disallowed or malformed records.** At `rowsOf` / `noteToken` (lines 440–459), both these Notes inputs returned `RT-14: passed`:
   - `` `RT-14: passed` RT-14: partly met (no Router) `` — the second result is rejected only when backticked.
   - `` `RT-14: passed` | Template: not run `` — extra cells are accepted and their contents discarded.

   These can incorrectly advance the stage or omit its incomplete-acceptance qualifier. Reject additional result identifiers regardless of backticks, and require the exact table-row shape.

4. **SHOULD — Distinguish evidence records from commented examples.** `evidencePassed` (lines 471–474) accepts:
   ```html
   <!--
   Recorded outcome: A-2-ACTIVATED: PASSED
   -->
   ```
   I reproduced `true`. This satisfies the literal line contract but can promote a commented-out example into restricted activation. Either exclude comments/templates or explicitly prohibit them in evidence files.

5. **SHOULD — Finish synchronizing the amendments.** O-5, D-5 and design 8.4 consistently distinguish the mode’s A-1 interim stage from zUSDC’s A-6(a) stage. However, `specs/requester-executor-tasks.md` still lists S only after F1/F2/ZF and D1’s initial stage as locally tested. The promised coordinator update should include **E3 as well as E2**, and design 8.4’s “task that records” wording should agree with S’s ownership.

Reviewed the supplied tracked diff, the untracked test, and relevant specification/task passages. No files changed. Counterexamples were executed against the actual helper functions through in-memory TypeScript transpilation; the full Vitest suite and type check were not run. The coordinator’s promised task-document updates and release-blocker ownership records are not yet present here, so I could not verify their completion.
