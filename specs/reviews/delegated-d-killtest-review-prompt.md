You are an independent reviewer (read-only). Repository: subetha-proof-of-call, branch task/delegated-d-killtest
(on top of task/delegated-d). Spec: specs/delegated-d.md (DS-1/DS-2/DS-5, DB-7, acceptance test 4).

Goal of this change: close the open SHOULD of reviews/delegated-d-integrate-review3.md ("a real process-kill restart
test, beyond the exception-based crash tests of delegated-recovery.test.ts").

What was added:
- packages/runtime/src/test-pause.ts: `testPausePoint(name)` blocks the process (Atomics.wait loop) after writing a
  marker file, only when NODE_ENV=test AND POC_TEST_PAUSE_AT equals the point AND POC_TEST_PAUSE_DIR is an existing
  absolute directory. Seven points, called from agents/requester/src/plan-call.ts and child-runner.ts.
- tests/integration/kill-daemon.ts: the `poc serve` process of the test (real startServe + RequesterCore + pinned-MCP
  ensHireSeam), with Router double, clock and ENS reached over loopback HTTP in the test process; lab double local.
- tests/integration/delegated-kill.test.ts: per point, start the daemon (node --import tsx) with the point selected,
  submit a delegated hire, wait for the marker, SIGKILL, check the records at the kill, restart as an operator would
  (stale owner.lock refuses; after removal, per-home stale locks reported and task not resumed; after removal, resume),
  then assert done, purchases, one child, journal vs ledgers, documented call end, W1 signature, auditDelegated clean.
- specs/delegated-d.md: the open-item note updated.
Results: all 7 kill points pass; full `npm test` 1123 passed / 1 skipped; `npm run types` clean. No product defect was
found (one test-harness race fixed: SIGTERM handler registered before printing "ready").

Review for: (1) can the hook ever be enabled or cost anything in production; is its placement exactly where the point
name says (in particular relative to fsync'd journal/ledger writes); (2) does the test really prove what it claims
(no second purchase, no second child, books consistent, documented end states), or are there assertions that pass
vacuously; (3) missing kill points that matter for spending safety (e.g. between privatePurchase returning and the
hand-over artifacts being written; root-node calls); (4) flakiness (timing, process cleanup, port/socket leaks);
(5) the spec text. Output a verdict line (APPROVE or REVISE), then MUST / SHOULD / NIT with file:line and a concrete fix.

---- DIFF (staged vs HEAD) ----
