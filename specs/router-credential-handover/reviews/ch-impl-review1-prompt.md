You are an independent, read-only reviewer. Do not modify any file.

Implementation review, part 1, of the credential-handover work in this repository (SubEtha Router, TypeScript). Inputs: requirements `docs/credential-handover-requirements.md` v2.4, design `docs/credential-handover-design.md` v3.1, tasks `docs/credential-handover-tasks.md` v1.1 (all in the working tree). Tasks T-1 to T-5 are implemented and committed; the core, HTTP entry and composition (T-6, T-7, T-8) are NOT implemented yet, so do not report their absence.

The diff of T-1..T-5 against the commit before them is appended (source and tests). Review it against the design and the code it changes:

1. Correctness and safety of each piece: `src/config.ts` handover section; `src/core/store.ts` / `intent.ts` / `budget.ts` (handover rows, the issuance reservation sharing `#consumedInbound` with private purchases, restart outcomes, budget replay, that existing dynamic/static replay and validation are untouched); `src/core/handover-vault.ts` (permissions, atomic write, capacity, no value in errors); `src/adapters/inbound/x402.ts` and `subetha-exact.ts` (marked offers, local checks, `checkSignature`); `src/adapters/outbound/x402-issue.ts` (extraction, operator-address set).
2. One deliberate change to existing behaviour was made and the design was corrected while implementing (design section 5.3, requirement SR-H2): every EVM x402 inbound instance now refuses in `preflight`, before any external call, a credential that carries `payload.authorization` as an object whose `to` is missing/unreadable/different from `offer.payTo`; payloads without `payload.authorization` (e.g. Permit2 through a standard facilitator) pass as before. Check: is this implemented exactly so; does any legitimate credential accepted before now get refused; does the stated purpose hold (a handover authorization repackaged onto an existing entry is refused locally, including static routes with nonce binding off); is the reasoning in the design text correct?
3. Anything that changes existing behaviour beyond item 2, or weakens an existing check.
4. Test gaps for what is implemented so far (not for unimplemented tasks).
5. Things the next tasks (core T-6, composition T-7) must not get wrong given what these pieces expose (brief notes only).

Answer with a verdict on the first line, exactly one of `APPROVE`, `APPROVE WITH CHANGES`, `REVISE`; then findings tagged must-fix / should-fix / note with file and line evidence. Keep it under 900 words.

--- diff follows ---
