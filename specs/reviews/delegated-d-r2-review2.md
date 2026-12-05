# Lane R2 (variant D) review 2 (the one re-review)

Reviewer: Codex CLI, model `gpt-6-astra`, `codex exec --sandbox read-only`, 2026-12-05. Input: prompt
`.claude_workflow/local/delegated-d-r2-review2-prompt.md` + staged diff after the review-1 fixes. Outcome: REVISE
(2 MUST, 1 SHOULD). All three were applied afterwards (unique saved child ids and equal count; per-state field
validation and legal transitions of `hire-seqs.json` histories plus a `resolved`/result consistency check; tests for
duplicated child rows, four malformed histories, child `hire.result` digest/validity and a running child's acceptance).
Per the lane brief only one re-review was run, so these last fixes are not independently reviewed.

VERDICT: REVISE

- **MUST — `agents/requester/src/audit-children.ts:568`:** Saved-child comparison ignores duplicate IDs. Append a second child with the same `childTaskId` but altered claims or attribution: `find()` checks only the first, and the reverse membership check accepts both. Fix: enforce unique IDs and equal cardinality, then compare every row. Add a regression test.

- **MUST — `agents/requester/src/audit-children.ts:329`:** History validation checks only state names and nondecreasing ranks. Removing `child_started`/`child_ended`, changing `resolved` to a string, or appending a contradictory second `bound` can pass unnoticed because downstream checks inspect only the first occurrence. Fix: validate frozen state-specific fields and legal transitions, allowing legitimate interrupted prefixes and resends. Add regression tests.

- **SHOULD — `tests/requester-remote/delegated-audit.test.ts:426`:** Add direct coverage for running-child signature verification and altered `hire.result` digests/validity; the supplied suite does not exercise the previous SHOULD fix.

Reviewed the supplied diff and frozen spec/protocol. `npm run types` passed. Tests were not run because fixtures require filesystem writes unavailable in this read-only session.
