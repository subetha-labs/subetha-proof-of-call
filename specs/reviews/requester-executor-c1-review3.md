REQUEST_CHANGES

| Round-2 finding | Status |
|---|---|
| 1. Abandoned prove ownership | **Partly resolved.** Recorded runs are checked before takeover, but waiting collectors can bypass a newly written quarantine. |
| 2. Failed lock initialization | **Resolved.** Write/fsync failures remove the exclusively created file, with inode/device checks. |
| 3. Prove deadline | **Resolved.** Wall-clock monitoring, the monotonic duration cap, and the transport’s output-acceptance check address the reported scenario. |

**MUST — `agents/requester/src/transport-requester-executor.ts:462`: recheck quarantine after acquiring `prove.lock`.**

**Scenario:** Requester A is proving call 1. Requester B collects call 2, checks quarantine at line 447 while no marker exists, then waits for A’s lock. A’s supervisor dies while its prover and a tokenless descendant remain alive. A’s recovery check returns `ambiguous`; A writes the quarantine marker and releases `prove.lock`. B acquires the now-absent lock through exclusive creation and immediately enters `#prove`, without checking quarantine again. B checks only call 2’s identities and starts another prover while A’s unconfirmed processes remain alive.

The abandoned-owner callback cannot protect this path: A explicitly removed its lock, so B encounters no recorded previous run.

**Fix:** Inside the acquired lock’s `try/finally`, recheck `#quarantined()` before invoking `#prove`, returning `prove_blocked:cleanup_unconfirmed` when blocked. Add a cross-process regression where B is already waiting when A quarantines and releases ownership.

Other requested checks found no additional concrete defect:

- Before `run` is recorded, the gate remains closed; takeover of a lock without `run` cannot overlap an already-started prover under this implementation.
- The production transport passes neither variable required to enable the test clock seam.
- Child exit/error clears the monitor; shutdown explicitly exits or kills the supervisor.
- Already-published bundles bypass the new quarantine check, including bundles recovered from the committed rename.

Reviewed the affected transport, supervisor, filesystem helper, and regression tests. `npm run types` and `git diff --check` passed. No files changed.

I could not verify runtime regressions, actual clock changes, or macOS/Linux process containment in this read-only environment; the quarantine race above was established by control-flow inspection, not execution.
