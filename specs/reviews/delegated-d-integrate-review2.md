REVISE

**MUST**

- `agents/requester/src/audit-children.ts:562` — The delegated audit never verifies the root’s acceptance signature. Replacing `hire.json.acceptance.signature` while retaining `valid: true` leaves the final-answer check unchanged and can produce zero disagreements. Routing delegated tasks here therefore loses a check performed by `auditTask`. **Fix:** independently rebuild and verify root acceptance against the pinned address, compare its recorded validity, and report missing or inconsistent evidence even without a final result. Add a signature-tampering test.

**SHOULD**

- `agents/requester/src/audit-children.ts:497` — Refusal payloads are not checked against the journaled reason. Changing only `supplying.payload.reason` preserves the text digest and worker signature and escapes detection, although `validateHireSeqs` rejects it. **Fix:** rebuild the expected refusal payload from the journaled reason and saved task secret and compare all fields.

- `tests/integration/delegated-e2e.test.ts:305` — The predicate test does not establish daemon recovery after `worker_gone`. **Fix:** add the socket-level restart after child supply, asserting completion and unchanged purchase/child counts; retain the outstanding subprocess-kill recovery test.

**NIT**

None.

The four previous MUST fixes are present. Reviewed the supplied diff, specification, prior review, and supporting audit/signature/recovery code. No files changed. `npm run types` passed; targeted integration tests could not start because the read-only sandbox blocked Vite’s temporary configuration write.
