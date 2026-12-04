# Lane R2 (variant D) review 1

Reviewer: Codex CLI, model `gpt-6-astra`, `codex exec --sandbox read-only`, 2026-12-05. Input: prompt
`.claude_workflow/local/delegated-d-r2-review-prompt.md` + staged diff. Outcome: REVISE (5 MUST, 1 SHOULD), all applied
(see review 2).

VERDICT: REVISE

- **MUST — `agents/requester/src/audit-children.ts:353`**: The supplied child payload is never hashed; only `childTaskId` is read before hashing `child-result.json`. Changing `supplying.payload.child.answer` leaves the audit clean and W1’s signature valid. Parse and hash the actual persisted payload, then compare it with its declared digest, acknowledgment, journal, and child file. Add a payload-only tampering test.

- **MUST — `agents/requester/src/audit-children.ts:211`**: Malformed hire records can abort the audit. `readHire` only checks the version; `supplied: [null]` throws inside `suppliedFromTexts`, while `acceptance: null` throws at line 207. Validate nested records and contain read/validation failures per child so remaining evidence is audited. Add malformed-record tests asserting reported disagreements rather than rejection.

- **MUST — `agents/requester/src/audit-children.ts:460`**: Saved child sections are checked only for expected calls’ `verified` flags. Altered attribution, ENS snapshots, payment references, budgets, child claims, and extra fabricated children/calls go unnoticed. Reconstruct and compare these fields, including both directions of membership; recompute child claims using fresh decrypted bytes. Add tampering tests for these report fields.

- **MUST — `agents/requester/src/audit-children.ts:310`**: Invalid actions silently disable digest comparisons; refused actions are never compared with the journal’s action digest. Changing a refused action and its `received.actionSha256` together therefore passes. Report invalid actions, compare action digests for both terminal decisions, and validate history states instead of silently filtering/ignoring them. Add refused-action and malformed-history tests.

- **MUST — `agents/requester/src/audit-children.ts:113`**: Reconciliation uses `find`/`some`, allowing duplicate ledger reservations to match one journal reservation. Later, the derived-call map collapses those duplicates. Require a one-to-one reservation match and explicitly report duplicate call numbers/orders. Add a DB-7 duplicate-reservation test.

- **SHOULD — `agents/requester/src/audit-children.ts:188`**: W2 signature checks occur only when a child result exists. A running child’s persisted acceptance is never reverified, and child `hire.result` digest/validity fields are not reconciled with the completed result. Audit available hire evidence independently of completion and compare all saved signature metadata.

Type checking passed (`tsc --noEmit`). Runtime tests were not run under the read-only constraint. No files changed.
