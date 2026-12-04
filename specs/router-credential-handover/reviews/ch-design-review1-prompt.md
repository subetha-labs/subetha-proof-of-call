You are an independent, read-only reviewer. Do not modify any file.

Review the design draft `docs/credential-handover-design.md` in this repository (SubEtha Router, TypeScript). It is a design-phase artifact only (no implementation yet). Its input is the approved requirements `docs/credential-handover-requirements.md` v2.3 (read it in the working tree; owner decisions D-1..D-8 there are settled, do not ask to undo them). The design is appended below; the repository at the current working directory is the base it refers to.

Check against the actual code:
1. Facts: every statement marked 【事実】 and every claim about how existing code behaves (standard entry in `src/http/x402-entry.ts` and `src/core/orchestrator.ts` `quoteStandard` / `purchaseStandardLocked`; private x402 rail in `src/adapters/outbound/private-x402.ts`; issuance reservation in `src/core/store.ts`; inbound adapters `src/adapters/inbound/x402.ts` and `subetha-exact.ts`; composition in `src/main.ts`; the dynamic promotion from the quote ledger to the journal in `src/core/dynamic.ts`; `src/core/dynamic-gate.ts`). Report what is wrong or would not work as described.
2. Requirements coverage: does the design satisfy each FR-H*/SR-H*/AC-* of the requirements, or silently drop or weaken one? Pay particular attention to: the dedicated USDC payTo as the cross-entry separation (section 2, 5.3) — does it really make existing-entry authorizations fail before any external call and handover authorizations fail at existing entries, including static x402 routes whose preflight does not check `to`; the order of ledger -> journal promotion -> `source_credential_bound` -> verify; the two upstream re-reads; the reservation sharing `#consumedInbound` with private purchases; the vault-then-journal ordering and the restart table; no challenge on credential-bearing responses; the buyer-created order value never being persisted or logged.
3. Ordering and atomicity gaps: any crash or concurrency window where money moves and the outcome is neither a delivered credential nor a durable, correctly labelled record; any window where two credentials could be issued for one inbound payment or one order; any place a bearer value could persist outside the vault.
4. Is anything in the "existing code touch points" (section 9) larger or riskier than stated, or does it change existing behaviour (golden) despite the claim that it does not?
5. Is the test plan sufficient for the acceptance conditions?

Do not review writing style. Do not redesign; say what is wrong and what the design must state.

Answer with: a verdict on the first line, exactly one of `APPROVE`, `APPROVE WITH CHANGES`, `REVISE`; then findings as a numbered list, each tagged must-fix / should-fix / note with file and line evidence. Keep it under 1000 words.

--- design draft follows ---
