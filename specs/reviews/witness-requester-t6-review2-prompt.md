# Independent review round 2: witness lane R, T6

Input to the reviewer, in this order: the round-1 prompt (`witness-requester-t6-review1-prompt.md`), this section,
the round-1 output (`witness-requester-t6-review1.md`), and the full diff against the T4 commit. Codex CLI,
`gpt-6-astra`, `--sandbox read-only`. Round 2's findings (4 must, 2 should) were applied after it and not
re-reviewed (one re-review per the task instructions): missing supplied text makes the transcript unverifiable;
an acceptance received after the binding's expiry is invalid; a missing stored proof check and a verdict or ledger
line of another order are reported; malformed call and hire records are reported without stopping the audit; tests
for each.

## Round 2

Re-review after round 1 (its output follows, then the new full diff against the same base). For each round-1 finding
say resolved, partly resolved or open; then list new findings in the same format. Changes made:

- must 1: `Hire` reconciles every recorded seq not yet `supplied` (from its persisted state, including resending a
  persisted payload) BEFORE asking W for anything new; tests for an acknowledgement lost after W persisted the supply,
  with W then answering `done` or another seq.
- must 2, 3, 4: `audit.ts` rewritten: per call it derives validity from the evidence first (reservation and call
  record agree; intent digest; full Router predicate via `routerChecksOf`/`failedRouterCheck` on the saved projection
  of this purchase; witness: `routerBundleBound` with the gateway digest; release parsed (`intent_sha256`); fresh
  decryption with the binary's proof verification) and only then compares with `verdict.json` and the ledger line,
  reporting flips either way and missing verdict files. Quotes are re-matched with `decideTaskVerdict` on the FRESH
  plaintext and derived validity. Damaged evidence is reported, not thrown; the answer is parsed strictly.
- must 5: both `hire.ts` and `audit.ts` rebuild the supplied transcript from the stored texts (digests recomputed;
  a missing text or stored-digest mismatch is `supplied_results_differ` / `supplied_digest_mismatch`), and the audit
  rebuilds the acceptance text from `hire-input.json`.
- must 6: `planCall` takes `expectCallNumber` and asserts it under the plan lock before any reservation
  (`stage: "internal"`, `call_number_mismatch`); test asserts zero quotes, signatures and purchases.
- shoulds: audit robustness as above; tests for flipped verdict, removed attest record, changed status, changed
  response bytes, missing worker answer.

Round 1 output:

