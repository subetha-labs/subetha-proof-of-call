APPROVE

- **MUST — resolved**, `agents/requester/src/verify.ts:243`: recorded verified verdicts now require this call’s `bundle_ready` session, matching bundle digest, and the saved Router attest for that digest. Replacing all three local bundle references still fails against the original attest. A missing published file remains acceptable; a differing file fails. Orphan recovery retains its additional audit.
- **SHOULD — resolved**, `agents/requester/src/verify.ts:196`: payment metadata must match the validated record in `call.json`, and `nonClaims` must exactly match `callNonClaims`. Adding payment metadata only to a verdict, changing its recipient check, or adding/removing disclosure lines is rejected.

One clarification: the missing TypeScript member does **not** categorically prohibit payment metadata today. The runtime reader preserves it, and matching valid payment records in both files are accepted—as the added test demonstrates. That is consistent with the requested rule and provides a suitable CZ1 seam.

No new MUST/SHOULD defect found in the round-5 changes. **C2 can now serve as the basis for CZ1, D1, E1 and WR2**, subject to those tasks’ other dependencies.

Reviewed the supplied changed files, focusing on `verify.ts`, `audit.ts`, the new regression tests, and surrounding record readers and protocol validators. No files changed. `tsc --noEmit --incremental false` passed.

Could not verify runtime test outcomes under the read-only restriction: the suites create files and start processes. Real process-kill recovery, live Router/Verifier behavior, and downstream integrations remain unverified.
