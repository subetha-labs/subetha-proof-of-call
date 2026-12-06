APPROVE

- Round-3 MUST resolved: all three executor tools preserve absent/present-authenticated/present-unauthenticated distinctions. `supply_result` rejects failed authentication before parser selection. Malformed envelopes cannot reach retained-record authentication.
- No new MUST found. Tool input cannot supply the internal marker; it is passed separately by the service and only denies access. Refusing recreated IDs is not required by this fix or the established digest-precedence contract.
- Read the service-level regression test: it covers all four old-secret refusals, new-secret authentication, absent-task replay, and exactly one run.
- With the prior dispositions retained, WK2 is approved as the basis for WK3, WR3, WT1 and WE1.

Reviewed `executor.ts`, `service.ts`, `mcp.ts`, `store.ts`, and `executor-tools.test.ts`. No files changed. `npx tsc --noEmit` passed.

Could not verify runtime suites: Vitest’s configuration-cache write was denied. Measured timing, real-runner compatibility, process containment, and filesystem/power-loss recovery remain unverified.
