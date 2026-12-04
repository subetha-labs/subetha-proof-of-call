REVISE

**must**

1. **Resume pending seqs before polling W.** `agents/requester/src/hire.ts:299–321`  
   Recovery depends on `next_action` returning the unfinished seq. If W accepted a supply but R crashed before persisting `supplied`, W can return the next seq or `done`; R then omits the accepted supply from its signed transcript. A paid call left in `planning` can likewise escape recovery if W returns `done` or disappears.  
   **Fix:** reconcile unfinished persisted seqs on startup before accepting new work; resume reserved calls independently of W’s availability, and resend persisted `supplying` payloads through W’s idempotency semantics. Test an acknowledgement lost **after W persists the supply**, followed by `done` and by another seq.

2. **Audit must re-derive call validity independently of saved verdicts.** `agents/requester/src/audit.ts:59–60,104–109`  
   The saved `verified` flag controls whether failed checks become disagreements. Changing it to false suppresses those disagreements; deleting `verdict.json` also returns no disagreement. The audit never computes and compares a fresh per-call verdict.  
   **Fix:** derive validity from available evidence first, compare it against the saved verdict and ledger, and explicitly report missing or malformed expected evidence. Preserve legitimate incomplete-call outcomes without treating every missing artifact as corruption.

3. **Re-check the full Router predicate.** `agents/requester/src/audit.ts:71–77`  
   Changing saved Router `status` away from `delivered_private`, changing target/TLS/proof fields, or deleting `private.attest` can escape detection. The latter simply omits the digest check. These fields participate in normal verification but not this audit.  
   **Fix:** rebuild the expectation and reuse `routerChecksOf`/the verdict predicate, require witness attest bindings, and compare purchase identifiers against the reservation. Parse release fields rather than using substring membership.

4. **Recompute quotes from fresh plaintext.** `agents/requester/src/audit.ts:154`  
   `recordedCalls()` reads saved verdicts and `response.bin`; it does not use the fresh decryption. Consequently `quotesRecomputed` can still report `all_matched` from altered saved responses even when the audit detects a decryption mismatch.  
   **Fix:** retain the freshly decrypted bytes and independently derived verification result, and pass those into `decideTaskVerdict`.

5. **Recompute supplied text digests for signature verification.** `agents/requester/src/hire.ts:491`; `agents/requester/src/audit.ts:135–143`  
   `suppliedEntryOf()` copies `textSha256`; it does not hash `text`. Thus hire verification trusts persisted digest fields, and audit can simultaneously report altered supplied text and a valid answer signature against the old digest. Missing text also passes `suppliedDigestsMatch`.  
   **Fix:** reconstruct supplied entries from stored texts, validate required text presence, report stored-digest discrepancies, and verify the answer against the reconstructed transcript. Rebuild its acceptance text from `hire-input.json` as well.

6. **Assert the planned call number inside the planner lock, before signing.** `agents/requester/src/hire.ts:414–424`  
   The precheck occurs outside `plan.lock`; the returned-number check occurs after `planCall` can sign and purchase. This does not implement section 6.2’s explicit before-signing assertion. The single-owner convention limits exposure, but does not make the assertion exist.  
   **Fix:** pass an expected call number into `planCall` and compare it under its lock before reservation/signing. Test a mismatch and assert zero signatures and purchases.

**should**

- **Report damaged evidence instead of aborting the audit.** `agents/requester/src/audit.ts:85–87,139–148,154`  
  Missing keys can throw during copying; malformed answer data is cast into `decideTaskVerdict`; a missing answer skips the comparison against a saved valid result. Validate records, convert per-call failures into report entries, and always compare recomputed signature validity with saved validity.

- **Expand adversarial coverage.** `tests/requester-remote/hire.test.ts:241–316`  
  Existing resume tests retain a worker that republishes the pending request. Add the lost-ack cases above, recovery from `received`/`refused`/`call_ended`, mismatched call numbers, and audits with altered verdict flags, missing attest/answer records, malformed evidence, and changed response bytes.

**nit**

- None.

**No issue found:** normal known-seq retries do not repurchase; conflicting API IDs leave the recorded seq intact; out-of-order requests consume the counter without reservation. Pre-reservation planner failures correctly have no reserved call number. `planning` and complete `supplying` payloads are durably written before their guarded operations. Acceptance verification uses the resolved address, and worker signature results do not alter per-call verdicts or quote rules. `task_closed` correctly avoids recording a refused supply as acknowledged.

The audit has no Router/worker network calls or ledger appends. Temporary key copies sit beneath a private directory and are removed in `finally`. MCP aliasing, status persistence, and the requested script introduce no additional issue identified here; deferred lane-W wiring is understood.

Reviewed all eight changed files and supporting protocol/planner/verdict code. No files changed. `npm run types` passed. Targeted tests could not start: the read-only sandbox rejected Vitest’s temporary config write (`EPERM`).
