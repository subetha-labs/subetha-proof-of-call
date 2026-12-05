# Re-review: lane U of variant D, after review 1

Independent reviewer, read-only. Same repository and branch (task/delegated-d-u). Review 1 (REVISE) found:
- MUST: R1 keeps child-citing claims only in `delegated-answer.json`; the verdict adapter read `worker-answer.json`.
- MUST: nested views showed `signedTextsOf`'s non-delegated answer text as what W1 signed.
- SHOULD: the configured child budget was presented as enforced.

Applied: `delegatedAnswerOf` (reads `delegated-answer.json` version `subetha-delegated-answer-v1`, re-enveloped as the
AgentAnswer version for R2's `parseDelegatedAgentAnswer`, fallback `worker-answer.json`); `withoutNestedAnswerText`
withholds the rebuilt answer text on nested views (signature and the requester's check kept, with a detail line);
child budget labelled as a target with the enforced limits (root caps) stated (`childBudgetNote`, page text, env docs).
Tests added for both MUSTs.

Check that the fixes are correct and complete, and look again for any remaining MUST in the full diff below
(spending safety, adapter vs R1/R2 signatures, escaping, docs claims). Answer APPROVE or REVISE, findings tagged
MUST / SHOULD / NIT with file:line. Concise.

## Full diff (against origin/task/delegated-d)
