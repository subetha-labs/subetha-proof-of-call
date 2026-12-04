REVISE

**MUST**

- `agents/requester/src/audit-children.ts:584` — Missing acceptance still escapes detection before a hire supply is acknowledged. If W2 finishes but supplying its result to W1 fails, the root has no call seqs, no final result, and `hireSupplied` is empty. Removing root acceptance then triggers neither new disagreement, despite completed child activity. **Fix:** derive progress from persisted hire decisions/history and tree reservations as well as acknowledged supplies. Add a test that fails child-result supply, removes root acceptance, and expects `acceptance_missing` and `progress_without_valid_acceptance`.

**SHOULD**

- `tests/integration/delegated-serve.test.ts:351` — The socket restart test addresses the round-2 recovery case, but graceful `stop()` still leaves subprocess-crash recovery untested. **Fix:** add a process-kill/restart test at a persisted child boundary, following the stale-lock procedure and asserting unchanged purchase, reservation, and child counts.

**NIT**

None.

The signature-replacement and refusal-payload fixes look correct. Reviewed the staged files, specification, prior reviews, and supporting recovery code; changed no files. `npm run types` passed. Targeted tests could not start because the read-only sandbox blocked Vite’s temporary configuration write.
