APPROVE

Findings:
- Arithmetic matches `service.ts`: acceptance sets expiry + taskWallMs (approximately 20 minutes); publication preserves the larger deadline. The new assertion explicitly ensures it exceeds `atMs + 120_001`.
- Correct late restart schedules `max(0, (atMs + 60_000) − (atMs + 60_001)) = 0`. A fresh wait schedules 60,000 ms, so the 10,000 ms polling window fails rather than passing through the wall deadline.
- No other material weakening found in `delegated-service.test.ts`: early restart checks both result and closing remain absent; late restart retains the answer check and adds the closing reason. Plain-call polling still ends before the incorrect 4-second child wait.
- Reviewed all three test-file diffs and relevant `service.ts` paths. Previously approved changes match the supplied diff. `git diff --check` passed.

Could not verify: runtime or mutation-test results; tests create filesystem data and were not run in this read-only review. Wrong-behaviour rejection was verified by code inspection.
