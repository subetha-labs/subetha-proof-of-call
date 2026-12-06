REQUEST_CHANGES

The immediate-cutoff MUST is resolved, but two wording fixes remain in `live/DEPLOY.md`:

- **Lines 875–877:** explicitly require confirming the live instance’s admin endpoint. `localhost:2019` is an unconfirmed default.
- **Lines 1067–1069:** other work does not guarantee the session finishes before exit. If that work finishes first, the process exits and cuts the session. Describe both outcomes regardless of whether other work was initially present.

The scheduled outage, two operator-controlled payers from different client addresses, and “survived the tested reloads” correction are resolved. The real-binary deferral is recorded.

B3’s result and template support the F1 gate; step 3a correctly blocks acceptance until its checks pass. Final runbook approval awaits those two fixes.

Read-only review covered the runbook, template, B3 evidence, task brief, shutdown/recovery code and service timeout. No tests run.
