REQUEST_CHANGES

**(a) CR1/CR2 are ready for implementation**, subject to their stated test gates and integration dependencies. **(b) CR3 is not ready.** Splitting the document is appropriate.

Disposition of round-2 findings:

| Finding | Disposition |
|---|---|
| MUST 1 — acquisition durability | **Resolved.** §3.1 requires each acquiring process to establish durability; L-10 covers concurrent initialization and failed parent sync. |
| MUST 2 — interrupted resolution | **Substantially resolved.** §3.6 distinguishes fresh, interrupted and done; Q-5 requires real-process kills. The unreadable-bundle case still needs clarification below. |
| MUST 3 — exclude quarantine writers | **All-locks design accepted for the existing product call graph**, but the unconditional writer invariant needs qualification/enforcement below. |
| MUST 4 — truthful exit semantics | **Not resolved.** The requirements and failure algorithm still disagree. |
| MUST 5 — preserve recoverable progress | **Progress preservation resolved; E-6 retention unresolved.** Leaving every held-back file untouched is too broad. |
| SHOULD — closing outcomes | **Resolved.** The closing paragraph distinguishes the three outcomes. |
| SHOULD — clock-step evidence | **Resolved as an implementation gate.** L-9 explicitly disables pid-reuse decisions without sufficient evidence. |

**MUST — §3.6 Classification, C4, “Never changed”; E-6: containment alone does not justify retaining all held-back plaintext.**

Scenario: a verifier writes the marker for an `attached` call, then dies before writing `failed:cleanup_unconfirmed`. The resolver confirms every group empty, leaves the call and its run directory untouched, removes the marker, and exits successfully. If that call is never resumed, its plaintext remains indefinitely. The sweep only visits decided calls; starting another call does not necessarily clean this one.

This does not lose an outstanding *process-containment* quarantine once all groups are confirmed gone. It does, however, discard the quarantine’s cleanup obligation without satisfying E-6: outside eligible committed `session_done` output, plaintext must be removed once containment passes. The same issue affects expired/exhausted `session_done` output.

Revise the blanket “nothing changes” rule: preserve states, counters and recoverable output, but specify state-appropriate cleanup before marker removal, or another durable, enforced cleanup obligation consistent with E-6. Q-3/Q-10 must check retention immediately after resolution, without relying on a later resume.

**MUST — §2.2 CR-11, §3.6 Failures/C4, Q-1/Q-5: exit codes and “marker stands” remain false on concrete failures.**

- C1 can fail before publishing any resolution record. “Any error from C1 … → exit 5” then contradicts “this run changed at least one protected record.”
- C4 can unlink the marker and then fail its directory fsync. Exit 5 cannot truthfully promise that the marker stands.
- A quarantine represented only by `failed:cleanup_unconfirmed` may have no marker initially. After the last C3, a failure before C4 can leave neither a marker nor an unconfirmed state.

Choose exits from actual protected mutations, including partial operations. Specify how a durable block persists through incomplete commits, including initially absent markers and C4 failures. Add these exact failure injections. A failed operation is not itself evidence that a protected record changed.

**MUST — §3.6 writer invariant, Q-9: `reserve()` has an external locking precondition, not an enforced invariant.**

The checked product path calls `reserve()` under `plan.lock`. However, `RequesterExecutorTransport.reserve()` itself takes no lock and can recreate the marker through `#quarantined()`; tests already invoke it directly. A direct invocation paused after finding an unconfirmed state can publish a stale marker after resolution.

Either explicitly restrict the supported API and enforce its lock precondition, or put marker reconciliation behind an enforced ownership boundary. Q-9 must exercise this entry point; merely asserting that all writes hold a lock does not establish it.

The rest of the all-locks argument checks out:

- `cleanupDecided` takes `session.lock`; the sweep delegates to it.
- The abandoned-prover callback holds the **collecting call’s** session lock, even when writing a marker naming another call. Locking all K covers that.
- New calls cannot appear through `planCall`/`resumeCall` after enumeration: both hold `plan.lock` through creation of `execution.json` and awaited execution startup.
- `transport-worker-executor.ts` does **not** write this marker or quarantine state.

A separate home baton is therefore unnecessary for these product paths; it would not replace the session locks needed for safe preflight signalling.

**MUST — §3.6 C1/C3 and validity definition: specify unreadable-bundle recovery.**

C3 explicitly allows an unreadable `bundle.local.json`, but C1 requires its SHA-256, and retry validation requires the recorded digest to match. Those instructions cannot all be fulfilled for an unreadable file. Either reject this case before protected writes, or define an explicit representation and retry/retention validation rule. Test it.

Reviewed the specification, requester and worker transports, planning/sweep paths, and the referenced E-5/E-6/resume requirements. No files changed; no tests run. CR1–CR4 are unimplemented, so runtime durability, platform clock stability, and the proposed kill/failure tests remain unverified.
