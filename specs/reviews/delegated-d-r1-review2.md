VERDICT: REVISE

**MUST**

- `agents/requester/src/hire.ts:319` — **M1 remains open for completed children.** Reconciliation checks only the home whose `Hire` runs. Already-supplied children are skipped; persisted child results and ended child hires also bypass child `Hire` execution (`child-runner.ts:535,565`). Removing a completed child’s `tree_reserved` line therefore leaves its ledger reservation unchecked and ancestor usage understated, allowing subsequent spending beyond the authorized budget. **Fix:** reconcile all existing child homes, including completed children, before any root recovery or network activity. Add a restart test removing a completed child’s reservation while the parent still has work.

**SHOULD**

- `agents/requester/src/child-runner.ts:303` — Payload validation is not fully rebuilt-equal: a different valid-format `taskSecret`, or an added `callNumber` on a refusal, passes. The persisted payload is then sent verbatim. **Fix:** compare against the complete expected payload using the saved parent secret and outcome-specific fields.

- `agents/requester/src/hire.ts:524` — The acknowledged DH-4 discrepancy remains: conflicts terminate with `seq_conflict` instead of supplying `hire_seq_conflict`. **Fix:** obtain the spec change or implement the specified response, covering both call→hire and hire→call conflicts.

**NIT**

None.

Disposition (R1 author, 2026-12-05): MUST applied (`reconcileNode` over the root's home and every child home at the
root's open; test "a finished child's per-home reservation without its tree line…"). SHOULD 1 applied (refusal payloads
rebuilt exactly; every persisted payload must carry the task's own secret). SHOULD 2 (DH-4 `hire_seq_conflict`) left
open for the spec owner (lane A): the implementation ends the parent hire `seq_conflict` with nothing journaled. No
third review round was run (the brief allows one re-review).

Reviewed the six changed files, supporting protocol/tree/hire code, prior review, and specification. No files changed by this review. `npm run types` passed; targeted integration tests could not start because the read-only sandbox blocked Vite’s temporary config write.
