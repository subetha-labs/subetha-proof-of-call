<!-- Re-review of the fix commit ec29635 (task/witness-ens-seam), Codex CLI `codex exec --sandbox read-only -m gpt-6-astra`.
Prompt: specs/reviews/witness-ens-seam-review2-prompt.md (followed by `git diff 4502e11..ec29635`).
Disposition: the MUST is fixed in 3089e70 (Hire.#plan checks shouldStop before and after beforeCall and returns
`stopping` without reserving; the seq stays in `planning` with no ledger line). The SHOULD is addressed in 3089e70 by
tests for a stop during pacing and a stop once a call is reserved (paid, verified and supplied first; no second
purchase on resume; no `ended` persisted; lock released). Not covered by a test: a stop while polling for the signed
answer (the check is there; no double makes that window deterministic). 3089e70 itself was not reviewed again (the
task allowed one re-review). -->

- **MUST — agents/requester/src/hire.ts:444:** Shutdown during `beforeCall()` still proceeds to `planCall()`, reserving and potentially paying for a new call after stopping was requested. Nothing is reserved yet, so this is a safe stopping point. Check `shouldStop` before and after pacing in the unreserved branch, and propagate a distinct stopping outcome through `#continueSeq` without calling `#end`. Preserve completion of already-reserved calls.

- **SHOULD — tests/requester-remote/toolkit-ens.test.ts:276:** The shutdown test covers only stopping after acceptance, before any call. It does not prove reserved/paid calls finish, answer polling stops safely, or resumed reservations bypass pacing. Also, successful resume does **not** prove `ended` was absent: `#run` only short-circuits when both `ended` and `record.result` exist. Add deterministic tests for these boundaries, explicitly asserting no persisted `ended`, lock removal, completed verification, and no duplicate purchase.

Reviewed all six changed files. Secret guarding is correctly wired into both servers; ENS calls now use shared pacing. Existing stop returns release the lock through `finally`. `npm run types` passed; runtime tests were not run under the read-only constraint.

REQUEST CHANGES
