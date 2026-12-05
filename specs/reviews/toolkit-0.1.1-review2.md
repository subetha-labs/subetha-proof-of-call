APPROVE

- MUST: None. Round 1 blocker resolved: no length pre-check remains; startup failures include the error code and optional length hint.
- SHOULD: [delegated-serve.test.ts:371](tests/integration/delegated-serve.test.ts:371): Add startup-path regression coverage. The helper-only test cannot verify its claim that paths are never refused beforehand.
- NIT: None.

Reviewed all seven changed files. `npm run types` and `git diff --check` passed. Integration tests were not run under the read-only constraint.
