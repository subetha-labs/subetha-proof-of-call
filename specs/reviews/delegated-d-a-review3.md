**APPROVE**

No remaining MUST. Both round 2 blockers are fixed in live checks and replay. Remaining-budget validation, the unresolved reason restriction, and the stale reference are fixed.

- **SHOULD — `packages/protocol/src/delegated.ts:548,653`:** `TreeReservation` drops `intentSha256`, although `specs/delegated-d.md:72` now requires comparing it across journals. Preserve it in the interface and projection; test rejection of an intent-only mismatch.
- **SHOULD — `tests/delegated-protocol.test.ts:404`:** The new DB-7 test still only checks lookup, charges, and duplicate rejection. Exercise recovery with no `call_reserved`; assert terminal `failed/reservation_interrupted`, unchanged charges, and zero planning/signing calls.
- **NIT — `tests/delegated-protocol.test.ts:383,389`:** Add isolated coverage for exhausted remaining call count and refused-hire → call reuse in both live checks and replay.

Reviewed all three requested files; no changes. **21 tests pass; TypeScript checking passes.**
