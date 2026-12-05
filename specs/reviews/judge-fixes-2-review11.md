REQUEST_CHANGES

- **MUST — [live/src/hire.ts:1126](live/src/hire.ts#L1126):** `hire-input.json` validation checks the ending only for the root. After a clean nested hire, replacing the sub-worker’s input with `{}` still passes the required-object check. `childView` then omits `ended`, and `withTreeTotals` accepts its absence. The delegated verdict does not read this file, so even after cache expiry the hire remains **VERIFIED** despite a damaged, explicitly required evidence record. Validate the sub-worker input’s shape and reject a missing/invalid ending for an answered child that reserved calls; add this damage case to the regression tests.
- **SHOULD / NIT:** None.

The stated saved-verdict boundary is reasonable; this finding requires no proof re-verification or forged mutually consistent records.

Reviewed the supplied diff and supporting requester record readers. `npm run types` passed. Runtime tests were not run because they write fixtures and this review is read-only.
