REQUEST_CHANGES

- **MUST — [live/src/hire.ts:1096](live/src/hire.ts:1096):** Missing root records still permit VERIFIED. After a clean plain hire, delete only `hire.json` or `mandate.json`, then read after the cache expires. Both existence-gated checks skip the missing file; ledger and per-call counts still agree, and the saved `ended: "done"` survives. The result remains `VERIFIED`, `recordsComplete: true`. Require these records for completed hires with reserved calls and route absence to `unreadableRecordsView`; add deletion regressions.

**SHOULD / NIT:** None.

Reviewed the supplied diff and supporting record readers. `npm run types` passed. Runtime tests were not run because they write fixtures; workspace unchanged.
