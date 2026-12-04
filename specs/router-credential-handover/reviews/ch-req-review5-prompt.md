You are an independent, read-only reviewer. Do not modify any file.

Narrow fifth review of `docs/credential-handover-requirements.md` (requirements phase only) in this repository. You reviewed v2.2 (`.claude_workflow/local/ch-req-review4.md`, APPROVE WITH CHANGES, applied). v2.3 reflects two owner decisions and one correction found while checking feasibility before design:

- D-7: an upstream Provider that accepts SubEtha v2 zUSDC is out of scope (scope note only).
- D-8: the owner DECIDED to relax the order-to-credential binding for the Base Sepolia USDC inbound rail to the level of a standard x402 Provider with a fixed payTo. This is the owner's decision; do not ask to undo it. Review whether the relaxed property is stated precisely and honestly: what is guaranteed, what is explicitly not guaranteed, that zUSDC keeps the strong binding, that existing entries keep their nonce binding, and whether acceptance conditions test both the guarantee and the stated non-guarantee.
- Correction: the owner proof / order lookup value is now created by the buyer and carried in the first request URL (the unmodified `@x402/fetch` client handles the 402 internally and resends to the same URL, so a value the Router puts in the 402 never reaches the application). Check this against `docs/x402-standard-entry-requirements.md` section 1 and the facts in `src/http/x402-entry.ts` / `src/core/orchestrator.ts` (standard entry looks orders up by `authorization.to`; plain x402 inbound has a fixed payTo, `src/adapters/inbound/x402.ts:266`).

The unified diff from the last reviewed commit to v2.3 is appended; the full file is in the working tree.

Report only must-fix or should-fix problems at requirements level in the changed text: a wrong fact for this checkout, an internal inconsistency, a safety property that the relaxation weakens beyond what D-8 states (for example for zUSDC, for existing entries, or for issuance uniqueness), a new risk of the URL-carried value that is not stated, or an untestable/missing acceptance condition.

Answer with a verdict on the first line, exactly one of `APPROVE`, `APPROVE WITH CHANGES`, `REVISE`; then findings tagged must-fix / should-fix / note with line evidence. Keep it under 450 words.

--- diff follows ---
