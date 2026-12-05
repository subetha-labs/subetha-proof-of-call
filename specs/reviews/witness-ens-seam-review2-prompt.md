# Re-review: fixes for the ENS hire seam review

The first review of this change (ENS hire path wired into the requester toolkit's MCP server, repository
subetha-proof-of-call) found:

- MUST: running ENS hires ignored shutdown (`RequesterCore.shutdown` stopped only local workers).
- MUST: `resolve_worker` results bypassed the core's secret guard (ENS records are written by whoever controls the
  name and could echo a task secret or the Router token).
- SHOULD: ENS hires bypassed the shared quote pacing (`quotesPerMinute`).

The fix commit is below. `HireDeps` gains `shouldStop` (checked before the worker is first contacted, at the top of
each request-loop iteration, and while polling for the signed answer; the hire then returns
`{ ok: false, reason: "requester_stopping" }` without marking itself ended, so it can be resumed from its record; a
call already reserved is finished first) and `beforeCall` (awaited before a new call is planned, never for a resumed
one). The core passes its stopping flag and `#paceQuote` through `ensHireSeam.run`. `resolve_worker` goes through
`RequesterCore.guarded` in both servers. Tests in `tests/requester-remote/toolkit-ens.test.ts`.

Check that each finding is actually fixed, that the fix introduces no new problem (in particular in
`agents/requester/src/hire.ts`: a stop never leaves a reserved or paid call unfinished, never marks the hire ended,
and the hire lock is released), and that the tests prove it. You may read the working tree (read-only).

Output: findings as `MUST` / `SHOULD` / `NIT` with file:line, problem, fix; then one line `APPROVE`,
`APPROVE WITH CHANGES` or `REQUEST CHANGES`.

## Fix diff
