REQUEST_CHANGES

- **P2 — Historical citations still fail repository-wide tests.** In [worker-executor-texts.test.ts:156](tests/worker-executor-texts.test.ts:156), `bodyPrivacyFindings` receives no validated runs. A valid SubEtha citation therefore produces findings in all three states (reproduced: 5/2/2; with validated runs: 0/0/0). The blanket other-state scan at line 165 also rejects valid historical demonstrated labels. Apply the exact validated-label exemption to these assertions and test that same validation path with historical citations.

The `VISIBILITY` regex is intact; the checked normalization and verb cases behave correctly. The paragraph-specific D-2 check and corrected allowance reasons address those round-2 findings.

D1’s strong-underscore gap **should be fixed by the D1 owner in a separate follow-up**, with regression fixtures. It is pre-existing and is not independently a WD1 blocker.

Reviewed the supplied tracked changes and both untracked files. Generator `--check`, `git diff --check`, and TypeScript checking passed. **Could not verify Vitest execution:** startup failed because the read-only sandbox prohibited its `.vite-temp` config-cache write. No files were changed.
