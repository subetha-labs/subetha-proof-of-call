REQUEST_CHANGES

- **MUST — `live/src/hire.ts:1689`: Unclean root endings still receive VERIFIED.** `state: "done"` means the desk finished; the requester can return `ok: true, ended: "worker_gone"`, `"idle_timeout"` or `"mandate_expired"`. These become `hire.ended`, without `hire.refused`. Reproduced VERIFIED for all three after one verified reservation. Require a clean requester ending, including when upgrading saved views.

- **MUST — `live/src/hire.ts:1645`: Nested totals ignore root ledger/count disagreement.** A root summary showing one reserved/verified call with a ledger showing two reservations produces `complete: true` and VERIFIED. Reproduced in memory. Apply the plain-hire consistency check to nested roots; cover saved-view upgrades too.

- **SHOULD — `README.md:270`: Reconcile installation claims with the shipped toolkit.** The README promises npm installation and bundled prebuilt binaries, but `packages/toolkit/package.json` remains private with no binary package dependency, and `src/delivery.ts` requires a user-supplied binary. Link the actual published distribution or restore accurate build instructions; external availability could not be verified.

Reviewed the supplied changed files and surrounding requester code. Running hires and paid `no_answer` children correctly fail verification; clean plain hires retain VERIFIED. Child problem codes now make totals incomplete. The intentional public admission token is not flagged; no other secret found in the supplied diff.

Checks: TypeScript and diff whitespace passed; in-memory reproductions passed. Vitest startup was blocked by read-only filesystem permissions. No files changed.
