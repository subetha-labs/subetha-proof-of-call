# Video material review 9: fourth draft (ENS-named worker, SubEtha's witness), round 1

- Date: 2026-12-05
- Reviewer: Codex CLI, `codex exec --sandbox read-only -m gpt-6-astra`
- Input: `demo/VIDEO-SCRIPT-ens-witness.draft.md`, `demo/video/NARRATION-v3.md`; facts read by the reviewer from
  `origin/task/witness-integration` (evidence T7 and `/hire`, `docs/SUBMISSION.md`, `packages/toolkit/README.md`,
  `specs/ens-registration.md`, the audit code)
- Verdict: **CHANGES REQUESTED**

## Findings (reviewer's words, condensed)

1. **P2 — Cut A still instructs reopening Claude Code.** E3's on-screen column said "Claude Code reopened" while the
   cut-A instructions changed only the narration; that implies the unbuilt session-survival feature. Make E3's shot
   cut-specific: cut A keeps the original session open through completion.
2. **P2 — H1 needs an explicit framing restriction.** On the source branch `live/public/hire.html` places the
   disclosures right below the comparison, including the word "trustless" (in a negation). Require a crop or a scroll
   boundary that excludes that section.

Also noted: all 11 narration blocks match the table, the cut-A replacement matches, the counts (372 and 318 words,
about 3:31 and 2:59 with pauses) are right, D1/D2 are gated placeholders; the home-path rule must cover
`get_result.reportFileAbsolute`.

## Disposition

All three fixed in the draft (E3 cut-specific and the cut-A paragraph; H1 scroll boundary or crop; clip C never
expands `reportFileAbsolute`). Round 2: [video-material-review10.md](video-material-review10.md).
