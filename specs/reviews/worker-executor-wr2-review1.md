REQUEST_CHANGES

Two WR2 gaps need fixing: calls stopped before execution lose their mode for later validation/audit, and malformed v2 hire evidence can abort the audit.

**Findings**

- **MUST — Persist the mode before execution and use it in verdict recovery and audit.** [verify.ts:222](agents/requester/src/verify.ts:222), [audit.ts:257](agents/requester/src/audit.ts:257).  
  Concrete scenario: the early lifetime check stops a paid worker-executor call before `execution.json` exists. `recordUnverifiedThenCleanUp` writes the correct verdict using `plannedKind`, but `call.execution` remains absent. Consequently:
  - `verifyCall` does not recognize its existing verdict and rejects the worker transport as a mismatch.
  - A crash between verdict-file and ledger writes lets `recordUnverified` overwrite the orphan verdict instead of validating it.
  - The audit omits attribution entirely; editing this unverified verdict’s attribution to `true` is not reported.
  
  Persist a worker-only planned-mode discriminator before these exits, and consult it consistently. Add tests for ordinary rereading, orphan recovery, and forged attribution on an early-stop verdict.

- **MUST — Validate v2 supplied rows before dereferencing them.** [audit.ts:329](agents/requester/src/audit.ts:329).  
  Editing `hire.json` to contain `supplied: [null]` passes `hireWellFormed` but throws at `item.outcome`; `auditTask` never returns its evidence report. Validate row shapes and report malformed/unreconstructible evidence. Include invalid rows both with and without a saved result.

- **SHOULD — Preserve quote-binding checks across the timed client.** [router.ts:154](agents/requester/src/router.ts:154).  
  A quote issued by the normal client, then changed before purchase—or purchased with another request ID—is checked against its snapshot on the ordinary path but bypasses that check on the timed path. Both factories implement the specified design, but that design removes a defense. Preserve the binding in the port or share the issuing client’s validation context; test rejection before any purchase request.

**Decisions**

| # | Judgment | Reason |
|---|---|---|
| 1 | **Accept** | Caller-supplied mode lines avoid the runtime dependency cycle. Record the interface deviation and update consumers explicitly. |
| 2 | **Accept** | Demonstrated wording is preserved; the other states replace the body-privacy clause appropriately. |
| 3 | **Accept** | Common call non-claims followed by the seven mode lines is appropriate. |
| 4 | **Accept** | The checks precede ledger reservation and signing and consume no budget. This does not guarantee the reservation remains usable after slow logging, writes, or signing; the disclosed delay risk remains. |
| 5 | **Accept** | `not_finalized` is terminal on resume and retains the consumed budget. The separate mode-recording defect must be fixed. |
| 6 | **Accept** | Avoiding subsequent requester writes preserves the transport’s durable progress. |
| 7 | **Reject as complete** | The retry policy is reasonable, but the one-verdict rule misses pre-execution worker calls described above. |
| 8 | **Accept the predicate rule** | The all-false unverified result and conjunction are correct. Universal validation/audit coverage still needs the first finding fixed. |
| 9 | **Accept** | These checks strengthen attribution; payer-signature and rebuilt-acceptance checks are expressly required by the audit contract and WR1 carry-over. |
| 10 | **Accept** | Recomputing attribution is correct. Current-state wording validation intentionally invalidates older requester-executor verdicts; this is the explicitly accepted compatibility exception. |
| 11 | **Reject as sufficient** | `plannedKind` fixes initial output only; it does not survive as authoritative mode metadata. |
| 12 | **Accept temporarily** | The widened type preserves the runtime ledger field. The shared ledger schema still needs an assigned owner. |
| 13 | **Accept within WR2 ownership** | The hire override fixes this output path. The unconditional local-worker task-verdict path remains a required WR3 follow-up. |
| 14 | **Reject as complete** | Reconstruction and signature checks are sound in principle, but malformed supplied evidence must produce findings rather than terminate the audit. |

**Reported contradictions**

1. **Missing statement versus verified bundle — change code through the protocol/transport owners.**  
   `parseExecutionStateOutput` rejects a missing or structurally invalid statement before the valid bundle can reach verification. This conflicts with the requirement that verification not require attribution. Separate bundle acceptance from statement eligibility while retaining envelope, size, digest, and call-binding checks. **Material semantic issue**, although inherited from WP1 rather than introduced by WR2. Merely narrowing the failure-matrix wording would not resolve the stronger requirement.

2. **Second client loses quote snapshot — change the design and implementation.**  
   The second-client prescription should preserve the first client’s binding checks. `allowUnissuedQuotes: true` explains why purchasing works; it does not preserve those checks. **Medium-severity defense regression**; I did not find a demonstrated second-purchase path arising from it.

3. **`LedgerEvent` lacks `attributed` — change the shared code schema/ownership assignment.**  
   Add the optional member centrally and remove local casts afterward. Serialization currently retains it, and existing modes omit it. **Low-severity typing debt**, not a demonstrated runtime loss.

**Verification and limits**

- Reviewed all tracked changes, the three new test files, and the requested specification sections and carry-overs.
- `npm run types`: **passed**.
- Focused Vitest run: **blocked before collection** by read-only filesystem `EPERM` when Vite attempted to create its temporary configuration file. Full suite was not run.
- The new tests contain useful external purchase/signing/admission counters and explicit negative assertions. They miss the pre-execution verdict-recovery/audit cases and malformed v2 supplied rows above.
- I could not independently reproduce or establish the causes of the two reported resume-test failures near lines 842 and 1024. Their wording updates do not constitute evidence that those failures are resolved.
- Static tracing found no new repurchase path, no credential-floor or timeout change for ordinary existing-mode calls, and no unconditional body-privacy output in the WR2-updated call/hire paths. Real timing, process kills, and production Router-checkout timeout behavior were not verified.

No files were changed.
