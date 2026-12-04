You are an independent, read-only reviewer. Do not modify any file.

Review the requirements draft `docs/credential-handover-requirements.md` in this repository (SubEtha Router, TypeScript). It is a requirements-phase artifact only (no design, no implementation). The draft is appended below; the repository at the current working directory is the base it refers to.

Check, against the actual code and the existing docs it cites:
1. Are the statements marked as facts (the section "前提の事実") correct for this checkout? Open the cited files and lines. Report any that are wrong, stale or overstated.
2. Are the proposed requirements (FR-H*, SR-H*) internally consistent, and consistent with the existing safety rules (exact offer binding, verify-before-settle, at-most-once issuance, durable unknown, no bearer values in journal or logs)? Name any requirement that silently weakens an existing rule.
3. What is missing at requirements level for this slice to be safe: failure and restart outcomes, money that moves without a credential being delivered, replay or reuse of the handed-over credential, abuse of the unpaid price probe, the standard x402 client's behaviour (random nonce, validBefore, retries), and the inbound x402 adapter's nonce binding (`src/adapters/inbound/x402.ts`).
4. Are the acceptance conditions (AC-*) testable and sufficient? Which important behaviour has no acceptance condition?
5. Is anything in scope that should be out, or out that must be in, for a first slice limited to x402 EVM upstreams?

Do not review writing style. Do not propose a design unless a requirement cannot be stated without it.

Answer with: a verdict on the first line, exactly one of `APPROVE`, `APPROVE WITH CHANGES`, `REVISE`; then findings as a numbered list, each tagged must-fix / should-fix / note, each with the file and line evidence you read. Keep it under 900 words.

--- draft follows ---
