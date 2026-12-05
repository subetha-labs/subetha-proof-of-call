# Re-review (round 2): lane R1 of variant D, subetha-proof-of-call

Round 1 (your review, `.claude_workflow/local/delegated-d-r1-review1.md` in this working directory; read it) was
REVISE with 7 MUST and 2 SHOULD. The diff below is the fix delta on top of the round-1 code (already committed as
HEAD on branch `task/delegated-d-r1`; read the full files in the working tree as needed, and `specs/delegated-d.md`).

How each finding was handled (verify in the code, do not take this on trust):
- M1 reconcile at open: `Hire.#reconcileNode` (hire.ts) checks every per-home `call_reserved` against its tree line
  (identity fields and the seq's `planning` callNumber) and every tree reservation of the node against its per-home
  line (only a seq still `planning` that callNumber may lack it: DB-7 b), before anything is resumed or sent.
- M2 hire-seqs validation: `validateHireSeqs` (child-runner.ts), run when a task's `HireSeqs` is opened: order,
  exact frozen fields + `at`, transitions, action digest, agreement with the journal (bound/refused/child_ended),
  payloads rebuilt-equal, supplied digests, and every journaled decision of the task present in the record.
- M3 child citing a sub-child: `#collectDelegatedResult` rejects any claim whose `childTaskId` is not a bound child of
  this task (`claim_child_unknown`), so a child's such answer is `answerSignatureValid: false`.
- M4 stale locks: a child hire returning `hire_in_progress` throws (R stops for the tree, child not ended); the core's
  `resumeTasks` scans per-home locks (`homeLocksOf`: hire.lock, plan.lock, calls/*/verify.lock in the root and its
  children), does not resume such a task, reports the paths (task_status, serve log); nothing is deleted.
- M5 DB-7 b crash window: a marker (`calls/<n>/reservation-interrupted.json`) is written before the repair; the repair
  is idempotent and runs again whenever the marker exists.
- M6 expiry: resumed tasks skip the core's pre-start expiry guard; the hire refuses new spending itself.
- M7 missing verdict: a task whose hire has a result but no `task-verdict.json` is re-run (the hire's ended+result path
  regenerates the verdict without contacting anyone).
- S2 log: secret check before truncation; rotation by byte length.
- S1 (seq_conflict vs hire_seq_conflict) is left as is and will be reported to the spec owner.

Answer with `VERDICT: APPROVE` or `VERDICT: REVISE`, then MUST / SHOULD / NIT findings (file:line, problem, fix).
Only report a MUST for a real correctness, money, binding, regression or security defect.

---- DIFF ----
