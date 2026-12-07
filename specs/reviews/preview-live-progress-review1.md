# Review 1: preview page shows progress step by step

Reviewer: Codex CLI, model `gpt-6-astra`, read-only sandbox, 2026-12-07. Reviewed the diff of
`live/preview/server.ts` and `tests/preview/preview.test.ts` against the repository.

## Answer (verbatim)

No blockers found. Two should-fix findings and one nit:

1. **Should-fix — `live/preview/server.ts:963`: skipping saves also skips clock checkpoints.**
   `#save()` persists `lastSeenWall`, not just run data. During unchanged status responses, its disk value can now
   remain stale indefinitely. A crash followed by a backward clock adjustment may therefore evade the restart clock
   guard that previously had a recent checkpoint. **Fix:** retain a bounded periodic checkpoint alongside
   change-triggered saves, and test unchanged polling followed by rollback/restart.

2. **Should-fix — `tests/preview/preview.test.ts:427`: the new persistence condition lacks direct coverage.**
   The existing save-failure test still exercises a changed status, so its coverage remains intact. Nothing verifies
   skipped writes or independent event-only/state-only updates. **Fix:** add a sequence covering identical statuses,
   changed events, changed task state with identical events, and terminal status; assert save counts, persisted data,
   and result/audit calls. Also assert the default status wait is `1`—the fixture currently overrides it with `0`.

3. **Nit — `live/preview/server.ts:1215`: the half-minute estimate is unsupported by this change.**
   Faster polling improves visibility; it does not shorten execution. **Fix:** use "Waiting for the next step…" alone,
   or retain the estimate only with measured run timings.

Otherwise, events and valid `taskState` changes remain preserved; invalid/missing state retains the previous value.
Terminal detection remains outside the save condition, and result/audit plus final persistence are unchanged. Socket
polling remains sequential and independent of viewer count; GETs read memory. Admission limits, generated CSP hashes,
and stored-state validation remain intact.

The reviewer could not run the tests (the read-only sandbox refused Vitest's temporary file).

## What was done

- Finding 1 and the first part of finding 2: the "write only when changed" condition was removed. The state file is
  written after every status answer, as before this change, so the clock checkpoint is as fresh as it was (now about
  once a second during a run instead of once per 25 s).
- Finding 3: the line now reads "Waiting for the next step...".
- Not done: a test that pins the default status wait of 1 second. The test fixture passes its own value (0).

Tests after the fixes: `tests/preview` 55 passing. The full suite ran before the fixes: 3631 passing.
