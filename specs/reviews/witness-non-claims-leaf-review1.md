APPROVE

No MUST findings. The release blocker is closed.

- **SHOULD — `tests/protocol-body-privacy-leaf.test.ts:124`:** Resolve on the child’s `close` event instead of `exit`. `exit` can precede stdout/stderr draining, potentially causing intermittent truncated-JSON failures. This is non-blocking test hardening.

Verified:

- The leaf has zero imports. Emitted JavaScript confirms `types.ts` imports only the leaf; its witness import is erased. No runtime path from `types.ts` reaches `execution-grant.ts`.
- Demonstrated wording is byte-identical to `git show HEAD:packages/protocol/src/types.ts`. Other states use the corresponding sentence clauses. Public invalid-state behavior still throws `WitnessFormatError`.
- The barrel remains unchanged, with 312 runtime exports and no leaf-only exports.
- `WITNESS_CALL_NON_CLAIMS`, `taskNonClaims`, `/hire`, report detection, generator loading and list assertions are consistent.
- Fresh-process coverage is meaningful and bounded: all nine modules are loaded first independently, with a 60-second child timeout.
- D1’s exemption is removed while its mechanism remains. The scanner removes strong-emphasis underscores and preserves `snake_case`.

Ignoring the explicit state argument for witness mode in `agents/requester/src/verdict.ts:69` is **acceptable for this task**: the documented, tested contract uses the fixed release-state list. Production callers receive the correct release wording, and saved witness verdicts do not compare non-claims. No immediate fix is needed.

There is one additional observable text change beyond `/hire` and newly written verdicts: **rendered witness reports use the current list**, including reports generated from older saved verdicts (`agents/requester/src/report.ts:60`, `:514`). Stored verdicts remain unchanged. I found no execution, verification, payment or transport behavior change.

Checks: type checking, generator `--check`, and `git diff --check` passed; 79 tests passed across the selected suites.

Limitations: the saved-verdict regression and one report fixture test could not execute because the read-only sandbox denied temporary-directory creation. I reviewed their paths statically. I did not reproduce the writer’s scratch-copy negative control or run the full suite.

Reviewed all seven changed/new files, plus the relevant protocol, requester, report, hire and generator consumers. No files modified.
