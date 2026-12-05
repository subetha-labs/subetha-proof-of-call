REQUEST_CHANGES

- **MUST — [live/src/hire.ts:1101](live/src/hire.ts:1101):** A nested hire with zero root calls and one verified child call still returns VERIFIED if the **root `ledger.jsonl` is deleted**. `partView` treats `readLedger`’s missing-file result (`[]`) as readable; zero matches the saved task verdict, so records remain “complete.” Require the root ledger to exist when rebuilding an existing home; otherwise serve FINISHED with `recordsComplete: false`. Add this case beside the missing-child-ledger regression.
- **SHOULD / NIT:** None.

Reviewed the supplied changes and underlying record readers. TypeScript check passed; runtime tests weren’t run because they write fixtures and this review is read-only.
