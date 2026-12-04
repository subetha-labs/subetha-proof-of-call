# Independent re-review (lane W, round 2): fixes for round 1 of `task/witness-worker`

Same repository, branch, scope and checklist as round 1 (below). Round 1 returned REVISE with these findings; the
author states how each was applied. Verify each fix in the diff (it is the full lane diff against
`origin/task/witness-c`, which now includes `specs/ens-registration.md`, so that file is no longer deleted), then
re-check the whole checklist for anything new the fixes introduced.

Round 1 findings and what was done:

1. must, safe-fetch invalid HTTP status crashing the requester: statuses outside 200..599 are refused
   (`safe_fetch_bad_status`) before any Response is built; Response construction is in try/catch
   (`safe_fetch_bad_response`), `settled` is set only after a successful build; the peer's status text is not passed
   on. Real TLS test with status 600 and a non-ASCII reason phrase.
2. must, stale-lock takeover not exclusive: takeover now happens only under a second exclusive lock
   (`owner.lock.takeover`, `wx`), re-reading the owner lock inside it; a leftover takeover lock is a refusal for the
   operator. Test: dead-pid lock taken over, takeover-in-progress refused, live owner refused.
3. must, recovered pending tasks never time out: `start()` arms a timer at min(request time + supply timeout, task
   deadline); on expiry the task closes (`supply_timeout`) and signs the restart answer; a supply before that cancels
   the timer and signs over the full transcript. Test added.
4. must, wall timeout does not stop the brain: an AbortController per task; `BrainContext.signal` (optional, local
   flow unaffected); `actionLoopBrain` starts no turn once aborted; `runBrainWithPort` refuses calls once aborted; at
   wall time the task is closed (`wall_time`), the outstanding waiter released and the brain aborted; the open-task
   unit is held until the brain promise itself settles (`running` is cleared in its `finally`). Test: turns stop,
   capacity held while the last turn runs.
5. must, CLI token bound ignored: `claude-cli` is no longer offered by the worker service (config refuses it); the
   local agent-mode worker keeps it.
6. should, no-call label lost on failures: `memoryOnlyBrain` catches model failures into its labelled line; the
   service prefixes its fixed answers (restart, timeout, could-not-finish) with the label when the brain is
   `memory-only`. Tests added.
7. should, deletion of `specs/ens-registration.md`: not a change of this branch; the base moved. The branch was
   fast-forwarded to the new base, so the diff no longer touches it.

Also: one live read of `research.subetha-agents.eth` through `resolve-cli` on Sepolia with CCIP-Read off succeeded
(snapshot recorded in the task report; not part of the diff).

Report: verdict (APPROVE / REVISE), then for each of 1–7: resolved / partly / not, and any new findings as must /
should / nit with file, line and a concrete fix. Be brief.

---

