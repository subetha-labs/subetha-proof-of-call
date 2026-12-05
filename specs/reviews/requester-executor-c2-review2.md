REQUEST_CHANGES

1. **MUST — `agents/requester/src/plan-call.ts:565–569`: cleanup remains conditional on a later resume, and decided calls retain output unnecessarily.**  
   Concrete scenario: `session_done` output exists, another call holds the prove lock beyond `returnBundleBy`, and verification records its final verdict. The lock later becomes free, but nothing invokes cleanup unless this call is resumed again. Plaintext can remain indefinitely. Durable session state records work to do; it does not schedule its execution.

   Separately, after `recordUnverified(..., "worker_gone")`, a resume before the deadline deliberately retains the output. Design 5.5 explicitly says **`call_verdict` present → removed if present**, after the recovery check. No further proof is permitted for this decided call.

   **Fix:** add a cleanup-only C1 transport operation that takes the session lock, confirms recorded groups are gone, preserves quarantine, and removes decided or expired output **without acquiring the unrelated home prove lock**. Invoke it when finalizing and resuming decided calls. If the session lock prevents cleanup, arrange an actual retry/recovery mechanism; merely awaiting an optional future resume is insufficient. Update the tests that currently bless retention.

2. **MUST — `agents/requester/src/verify.ts:135–147`: saved-verdict validation can return verified while the ledger says unverified, and orphan recovery can manufacture a verified ledger entry.**  
   Concrete scenario: take a legitimate unverified verdict and change only `verified` to `true`, leaving its string `unverifiedReason`. Line 138 computes the local `verified` variable as **false**, so the unchanged unverified ledger entry passes comparison. Line 147 nevertheless returns the saved object with **`verified: true`**.

   Also, without a verdict ledger entry, a JSON object containing the matching four identifiers, `verified: true`, and `unverifiedReason: null` is sufficient to append a verified entry—without any Router, bundle, or decryption evidence. This newly promotes an unsupported file into the decision ledger.

   **Fix:** validate the complete verdict and enforce the exact boolean/reason invariant before returning or appending. Recover an orphan only through a validated decision commit or sufficient saved evidence; fail closed otherwise. This need not authenticate against someone rewriting all local evidence. Add regressions for both scenarios. Propagate broken-record errors through `recordUnverified`, rather than treating every `found` result as `already_decided`.

Round-1 disposition:

| Finding | Round-2 result |
|---|---|
| 1. Premature pending finalization | **Resolved** for the identified phase/transition scenarios |
| 2. Unverified verdicts not final | **Partly resolved**: normal repeated/concurrent decisions are preserved; validation remains defective |
| 3. Stranded plaintext | **Partly resolved**: later resume can clean it, but the retention contract remains unmet |
| 4. Local-worker non-claims | **Resolved** in code, with a regression test added |

The pending loop retains exits for every phase:

| Phase | Exit for a persistently pending result |
|---|---|
| Not started | `min(credentialExpiresAt, sessionBy)` |
| Running | `sessionBy + 90s` |
| Finished | `returnBundleBy` |
| Published | `returnBundleBy + 60s` |
| Ended | Immediate final collection, then its saved ending |

After the final collection, a later phase deadline continues waiting; otherwise the explicit `break` remains. Nonpending results also exit. The Router-status wait separately ends after `sessionBy + 60s`. These bounds assume calls settle and the clock advances.

The running allowance does **not** extend the supervisor’s committed `sessionBy + 60s` execution limit; it allows another 30 seconds for stopping/reporting. I found no concrete new defect from that allowance.

A published bundle **can** be attested after `returnBundleBy` if the Router’s actual attestation deadline remains open. However, `returnBundleBy + 60s` is not evidence that attestation can succeed at that instant: the configured margin is consumed, and the Router’s actual deadline governs. The new tests demonstrate bounded waiting, not successful late attestation against the real Router.

For decided-call cleanup, the current phase gates and committed transport branches prevent attach/prove under consistent clocks and normal state progression; `collect` itself neither purchases nor attests. It can perform a session-view GET for ambiguous states. A dedicated cleanup operation would make the required restriction explicit.

**C2 is not approved as the basis for CZ1, D1, E1, or WR2 until these MUST findings are resolved.**

Reviewed all changed production files and both added tests, plus the relevant committed transport and specification paths. Type checking and `git diff --check` passed; no files changed.

**Could not verify:** runtime tests—Vitest failed before execution because the read-only sandbox denied its config-cache write—real Router late-attestation behavior, real process-kill recovery, or mutation results.
