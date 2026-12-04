You are an independent, read-only reviewer. Do not modify any file.

Narrow fourth review of `docs/credential-handover-requirements.md` (requirements phase only) in this repository. You approved v2.1 (`.claude_workflow/local/ch-req-review3.md`). The owner then decided that the buyer must be able to pay the Router with BOTH assets: zUSDC over the `subetha-exact` inbound rail and Base Sepolia USDC over the plain x402 inbound rail. v2.2 reflects that decision. The unified diff from v2.1 to v2.2 is appended; the full v2.2 file is in the working tree.

Check only the changed text:
1. Does v2.2 keep every safety property v2.1 had, now for both assets? In particular FR-H4 (a signature made for one order must not be usable for another order) for the plain x402 USDC rail, where today the inbound adapter uses a configured fixed payTo and relies on quote-bound nonces (`src/adapters/inbound/x402.ts:115-119, 287-289, 329-350`) that a standard client cannot produce. Is the requirement stated so that the design cannot quietly weaken it?
2. Is anything now inconsistent inside the document (scope table, FR-H1 to FR-H4, FR-H9, U-1, acceptance conditions), or is an acceptance condition for the two-asset case missing or untestable?
3. Is any new statement marked as fact wrong for this checkout?

Answer with a verdict on the first line, exactly one of `APPROVE`, `APPROVE WITH CHANGES`, `REVISE`; then findings tagged must-fix / should-fix / note with line evidence. Keep it under 400 words.

--- diff v2.1 -> v2.2 follows ---
