# Variant D final wiring: independent review (Codex CLI, `gpt-6-astra`, `codex exec --sandbox read-only`)

Date: 2026-12-05. Branch `task/delegated-d`, diff against a5bbb03 (static R1/R2 imports in `live/src/hire.ts`,
`/hire` nested e2e test on doubles with the real requester code, worker-01 deploy material, Variant D rollout runbook).
Prompt: `delegated-d-final-wire-review-prompt.md`. Full log: `.claude_workflow/local/d-final-wire-review.log` (local).

## Reviewer output (verbatim)

- **MUST:** None found. The typed adapter preserves the gated Router for child hires; the new Caddy matcher and worker identity isolation match the existing deployment pattern.

- **SHOULD:**
  - `tests/hire-page/delegated-hire-e2e.test.ts:289`: Successful quote/sign/purchase counts do not prove the child respects the paid gate; this test would pass with an ungated Router. Add cases that close the gate before the child's quote and between quote and signing, asserting that the underlying Router receives no forbidden quote/sign/purchase.
  - `live/src/hire.ts:1717`: The retained fallback still permits inconsistent readers: with `worker-answer.json` missing or invalid, the adapter can show backed claims from `delegated-answer.json`, while `partView` and delegated audit read only `worker-answer.json`. Use one shared answer-selection policy across those readers, or treat fallback records as unavailable for verified display. Cover missing and malformed primary files.

- **NIT:** None.

- **VERDICT:** **ok with fixes**. Reviewed the changed files and requester/worker verification paths. `tsc --noEmit` passed. Runtime tests were not run under the read-only sandbox.

## Disposition

- SHOULD 1, applied: two new cases in `tests/hire-page/delegated-hire-e2e.test.ts` with a closable paid gate around the
  live service's real gate: closed when the sub-worker is first contacted (Router sees quote 0, sign 0, purchase 0;
  nothing committed; books settle to 0) and closed right after the Router's first quote (quote 1, sign 0, purchase 0;
  books settle to what the ledgers committed). Both pass with the real adapter.
- SHOULD 2, applied: `delegatedAnswerOf` reads `worker-answer.json` only (no `delegated-answer.json` fallback), the
  same file as `partView`, the task verdict and the delegated audit; `DELEGATED_ANSWER_VERSION` removed. Unit test
  covers a missing primary file (copy present: still no answer) and a malformed one (R2's parser refuses it).
- After the fixes: `npm run types` clean; full `npm test` 1115 passed, 1 skipped. No second review round was run.
