REQUEST_CHANGES

- **MUST — [live/src/hire.ts:1113](live/src/hire.ts:1113):** Root verification counts still trust `task-verdict.json`. After a clean plain hire, delete or corrupt its call’s `verdict.json`, leave the ledger and task verdict intact, and request the view after cache expiry: it remains **VERIFIED**, `recordsComplete: true`. `partView` reads the missing verdict, but its summary retains the saved verified count; `#fromRecords` uses that count without checking per-call completeness. Nested roots with their own calls have the same gap. Recompute/check root calls against their current records, failing closed on missing or disagreeing evidence.

SHOULD / NIT: None.

Reviewed the record-reading, tree totals, badge/rendering paths and associated tests. `npm run types` passed. Runtime tests were not run because they write fixtures; review remained read-only.
