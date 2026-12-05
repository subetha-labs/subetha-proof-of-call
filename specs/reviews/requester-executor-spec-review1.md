**REQUEST_CHANGES**

Core claims check out: R already receives the header and finalizes the order; facts include the Verifier address; the binary enforces loopback and one accept; proxy mode has the Verifier dial P. The proposed signature binding, Router ownership check, facts-only target and shared purchase latch are sound in principle.

**MUST**

- **§§2, 6.1–6.4 — Narrow privacy claims.** “R, P only” omits W, which receives verified response text (`agents/requester/src/hire.ts:704`); a SubEtha-operated worker therefore learns it. “No plaintext of the call is written on the witness host” is false: Router writes the final order containing the header (`Router: src/core/private.ts:697–701`). Replace with: **“The execution protocol does not disclose the response body to SubEtha’s Verifier/front. R subsequently supplies response data to W; SubEtha learns that data if it operates W or P. Request plaintext, including the payment header, remains available on the witness host.”**

- **§5.5, E-4, RT-8 — Fix process containment.** Persisting the child’s PID *before spawning it* is impossible. Recording it afterward leaves an orphan window; checking only a live leader misses descendants. Specify a supervisor/handshake that durably records process identity before permitting executor work, with parent-death termination and descendant cleanup. Test crashes between spawn, identity persistence and release, including during prove. Never delete a directory while an orphan can recreate its contents.

- **§5.5, E-5, T12 — Resolve contradictory recovery rules.** “Remove on resume before anything else” destroys the secret needed by the `session_done` re-prove row. Choose: **retain complete, durably committed session output solely for bounded local re-proving; otherwise terminate children and delete it.** Define recovery for `failed`, `refused`, `unknown`, partial publication and prepared directories. State explicitly that `payment_header.json` and `order_final.json` remain retained bearer-containing records; deleting `executor-run/` does not remove those copies.

- **§5.4 — Make limits transactional and deadlines coherent.** Step 2’s capacity check precedes asynchronous authentication; per-payment locks cannot prevent different purchases exceeding global/IP caps. Require atomic capacity acquisition after authentication, before latching/dialing, and release on every exit. Recheck credential/session deadlines immediately before dial and child release: the requester’s five-second credential margin can expire during its fifteen-second Upgrade wait. End forwarding at `sessionBy`; distinguish any teardown grace. Add cross-purchase concurrency, delayed-auth and pre-101-byte tests.

- **§§10.2–10.4 — Gate implementation on the actual transport spike.** C1 currently does not depend on B0. Require the pinned binary through **forwarder → matching-version Caddy → front → Verifier**, including half-close, idle gaps, both byte volumes and successful proof/decryption. Measure laptop proving before rollout, not first in F1. Do not cut byte measurements while claiming validated caps. The 37.5-hour sum is correct; 24–27 elapsed hours is an optimistic, contingency-free target, not demonstrated freeze feasibility.

**SHOULD**

- **§§5.7, 9–10:** Assign root/child mode persistence explicitly, including `agents/requester-mcp/src/core.ts` and `child-runner.ts`. Capability-off must still permit recovery/audit of existing tasks. Removing the sole session matcher contradicts retaining session-view access.
- **§11:** Lane Z is correctly separate and follows the Router note. Clarify “no Coordinator change” means no protocol/code change; tenant registration is required. “One payment” bounds each loss, not cumulative mandate exposure.
- **§12:** Replace “neither SubEtha nor R … needs to be online” with **“R may be offline after delegation; SubEtha’s front/Verifier must remain online.”**

**NIT**

- **E-3:** Say “no stdout/stderr persisted”; session/prove files necessarily persist.

Reviewed the requested spec, supporting specs and listed code paths in both repositories. No files changed; no tests or live experiments run.
