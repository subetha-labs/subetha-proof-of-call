- **Verdict: REQUEST_CHANGES**

- **Findings**
  1. **P2 — `packages/toolkit/src/resolve.ts:251`: decision lock leaks when takeover reporting throws.** After acquiring a dead owner’s decision lock, `reportTakeover()` invokes the supplied `print` callback before returning the release callback. If printing throws, the transport catches that exception as unsuccessful acquisition; it never registers this lock for release. The command can return exit 3 while its still-live process retains the decision lock, blocking subsequent runs. Smallest fix: release the acquired lock if reporting throws, then rethrow. Add a regression test with a printer that throws on the decision takeover line and assert all acquired locks are released.

- **Carry-overs to record**
  - Canonical plaintext scanning, exact expected-set comparisons, and positive retained-output assertions address the original vacuity finding.
  - Snapshot exclusions are restricted to named files and locations. The 180-second hook timeout bounds waiting only.
  - Normal takeover reporting has the required wording, ordering and multiplicity; session locks remain silent. Fixed labels, validated call numbers and the result object’s numeric PID introduce no path or secret exposure.
  - The network guard covers DNS exports and Resolver methods. Its probe verifies recorded attempts for the listed entry points; remaining DNS functions are checked by function name, not individually invoked. Exhaustive recording coverage remains a minor follow-up.
  - Reviewed all five changed files; changes stay within extended ownership. Read-only review; tests were not run.
