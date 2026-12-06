APPROVE

- **Round-2 MUST — resolved.** Traced `startServe → resumeTasks → #runEns → seam.run → hireEns → hireWorker → planCall → transport.reserve`. Roots use `transportForHome`; delegated children return through `childPortsOf → seam.run` with their own home. Witness-executor checks the gate before requesting a slot; requester-executor checks it first in preflight. Both precede quotes, payment signatures and purchases. No production bypass found through alternative transport construction, toolkit tools or the serve socket. Already-paid recovery can still sign session requests, as intended.
- **Round-2 SHOULD — resolved.** Failed reads back off 2/4/8/16/30 seconds; overlapping gate requests share one read; successful answers expire after 30 seconds.
- **Final refusal is acceptable.** C-2 requires refusal before quoting/signing and preservation of existing-call recovery, not automatic retry of unpaid sequences. The worker receives a failure, no reservation is consumed, and the mode remains unchanged. Ungated child binding is also acceptable: it spends nothing, and every child payment remains gated.
- **No new MUST defects found.** Requester-executor still reads mode availability afresh. The 30-second witness-executor cache introduces bounded staleness, but strengthens its previous startup-only description check rather than weakening it.
- **Nonblocking test gap:** the new restart tests resume `hireWorker` directly; they do not exercise a populated `resumeTasks()` through the production seam. Child coverage likewise constructs homes directly.

Reviewed the changed toolkit, core, child-runner and tests, plus ENS, planning and transport recovery paths. `npm run types` and `git diff --check` passed. No files changed.

I could not verify filesystem-writing suites, the bundle build, live endpoints, or an executed end-to-end restart in this read-only workspace.
