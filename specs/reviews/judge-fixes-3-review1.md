REQUEST_CHANGES

- **MUST** — [live/src/hire.ts:2092](live/src/hire.ts:2092): `WHOLE_HIRE_NOTE` unconditionally says “each sub-worker call paid for and verified.” It also appears for running and failed hires with unverified reservations. Use the conditional wording of `TREE_TOTALS_NOTE`: a call counts as verified only when the requester verified it.
- **SHOULD** — [specs/ens-registration.md:133](specs/ens-registration.md:133): Specify the registration date’s timezone. “2026-12-05” appears inconsistent with the documented successful hire on December 4 at 21:43 UTC; if this is JST, label it.
- **NIT** — None.

Reviewed all 16 changed files. The four protected functions are byte-for-byte unchanged; requester implementation is untouched. The numbered rule preserves its conditions. Notes are escaped, explicitly unverified, and covered by the response output guard. Whole-hire list counts are consistent across consumers. No added secret or local path found.

TypeScript, JavaScript syntax, and diff checks passed. Tests could not start because the read-only sandbox blocks Vitest’s temporary files. Explorer access failed, so new transaction details remain independently unconfirmed.
