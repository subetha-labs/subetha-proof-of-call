<!-- `/hire` evidence, owner-decision corrections and witness-mode verdict nonClaims, independent review round 1:
Codex CLI, `codex exec --sandbox read-only -m gpt-6-astra`, 2026-12-05, on the code and docs diff against 64fb3ee
(prompt: witness-docs3-review-prompt.md; the diff itself is not kept here). Verbatim output below. Disposition: 1
(must) applied — `verifyTask` derives the witness context from the requester's own call records (`usedWitness`), so
serve-task and `requester verify-task` verdicts of witness calls carry the witness lines; regression test in
tests/requester-remote/witness-transport.test.ts, local list asserted unchanged in tests/agent-mode.test.ts. 2
(should) applied — the evidence record names its sources: the end times, timing breakdown, transaction statuses and
refusal checks come from the operator's deployment log on the demo host (not committed: it holds host paths). 3
(should) applied — specs/witness-tasks.md owner decisions corrected and pointed to docs/AI-USAGE.md. Not re-reviewed. -->

VERDICT: REVISE

1. **must — agents/requester/src/task-verdict.ts:362:** `verifyTask()` still omits witness context. `serveTask()` supports witness transport but finishes through this function, producing a task verdict with only local non-claims. Pass transport context from `serveTask`, and derive it from saved execution metadata for CLI recomputation. Add a witness task-verdict regression test.

2. **should — evidence/witness-hire-20261204T1801Z.md:32,51:** The detailed timing breakdown and claimed deployed refusal checks are unsupported by the supplied JSON or operator facts. Likewise, line 41’s explicit transaction `success` statuses are absent from the JSON. Attach sanitized supporting observations or remove those assertions; retain the supported overall timings and payment links.

3. **should — specs/witness-tasks.md:115:** The owner-decision summary still describes D4 as “no npm publication for now,” obscuring the approval now recorded in AI-USAGE. Update it to “publication approved, pending end-to-end validation,” and align D1–D3 attribution or link the corrected decision record.

`npm run types` passed; runtime tests were not run in the read-only sandbox. Local constants remain unchanged; audit comparisons and saved-verdict returns show no new compatibility break. No secrets or local paths were found in the new JSON files.
