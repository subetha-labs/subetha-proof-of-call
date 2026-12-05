**REQUEST_CHANGES**

- **MUST — [live/public/hire.js:73](live/public/hire.js:73):** `verified > 0` still awards VERIFIED to the entire hire. One verified call plus a failed/unverified call, refused child, or unreadable child records passes this condition. Expose explicit badge eligibility through `/api/hires`, accounting for those failures and completeness; preserve the actual verified-call count separately. Add negative-case tests.

- **MUST — [live/src/hire.ts:1613](live/src/hire.ts:1613):** `delegated.available` means a verdict section exists, not that its records are complete. A section containing `child_ledger_unreadable` or a failed tree-journal read still produces `complete: true`, potentially reporting missing spending/reservations as zero. Propagate record-read failures into completeness and badge eligibility, including when reconstructing old saved views.

**Other checks:** Traced child verification counts to requester records, and response hashes to SHA-256 of the requester-decrypted bytes. No new secret exposure found. Remaining `routerOutcome` references are compatibility fallback, negative assertions, and historical evidence.

The Caddy root matcher is disjoint from existing routes and appears valid under documented [matcher](https://caddyserver.com/docs/caddyfile/matchers) and [handle](https://caddyserver.com/docs/caddyfile/directives/handle) semantics; Caddy was unavailable for executable validation. Public deployment claims could not be independently reconfirmed.

Reviewed all changed files and supporting requester verification code. `tsc --noEmit` and JavaScript syntax checking passed. Runtime tests were not run because their fixtures write files and this review is read-only.
