REQUEST_CHANGES

- **MUST — [live/src/hire.ts:1060](live/src/hire.ts#L1060):** Losing the entire requester home restores VERIFIED from the saved view, even after cache expiry. All required evidence files are then missing. The test at `tests/hire-page/delegated-hire.test.ts:516–520` explicitly expects this behavior. Return `unreadableRecordsView(saved)` when the home is missing.
- **MUST — [live/src/hire.ts:1120](live/src/hire.ts#L1120):** `hire-input.json` receives only a JSON-object check. After a clean plain hire, replacing it with `{}`, or changing its `ended` to `"worker_gone"`, still leaves VERIFIED: the root ending comes exclusively from the published view. Validate its required shape and cross-check its ending against the published ending.

The declared saved-verdict boundary is reasonable; neither finding requires proof re-verification or forged mutually consistent records.

SHOULD / NIT: None.

Reviewed the changed badge paths and requester readers. TypeScript check passed. Runtime tests were not run because they write fixtures; no files changed.
