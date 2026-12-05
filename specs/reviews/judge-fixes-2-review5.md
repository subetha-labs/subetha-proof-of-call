REQUEST_CHANGES

- **MUST — [live/src/hire.ts:1113](live/src/hire.ts:1113):** Restarting with nested hires disabled leaves `delegatedRequester` undefined, so recomputation retains the saved clean `delegated` fields. A missing or corrupt child ledger then still produces **VERIFIED**, even after cache expiry. Load the verification adapter for historical nested hires regardless of admission settings; if rebuilding is unavailable, return `unreadableRecordsView`. Add a restart-with-nested-disabled regression test.

**SHOULD / NIT:** None.

Reviewed the supplied diff and supporting record readers. `npm run types` passed. Runtime tests were not run under the read-only constraint. No files changed.
