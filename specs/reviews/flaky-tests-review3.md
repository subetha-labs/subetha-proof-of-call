APPROVE

- `tests/identity/sign.test.ts`: Preserves the invalid-address rejection and adds successful verification with the same signer’s checksum spelling. No assertion weakened.
- `tests/witness/grant-view.test.ts`: Ensures lowercasing actually corrupts the record; all existing 500 assertions remain intact. Optional worker injection preserves other callers.
- `tests/witness/verifier-front-stages.test.ts`: Preserves the refusal checks and adds a positive case. Verified the fixed address’s checksum and lowercase mismatch using installed `viem`.

Both loops correctly bound generation to 64 attempts and throw on exhaustion. Returned fixtures always satisfy the required condition. The original data-dependent failures are removed; theoretically, random generation can still exhaust all 64 attempts.

Not verified: test-suite execution, because these suites write files in this read-only environment; third-file compatibility with the newer work-branch sources. No files changed.
