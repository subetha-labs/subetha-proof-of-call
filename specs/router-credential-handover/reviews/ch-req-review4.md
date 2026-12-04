APPROVE WITH CHANGES

- **note — FR-H4 preserves the safety requirement.** Requirements lines 81–87 explicitly require order binding for both assets, prohibit merely removing nonce binding, and require returning to the owner if USDC cannot satisfy it. Together with AC-4 (lines 162–164), this excludes accepting a signature for another equal-amount order through unsigned metadata or first-use registration alone. FR-H9’s independent payment-level uniqueness remains intact (lines 99–101).

- **should-fix — Qualify U-1’s new factual statement.** Line 148 says there is currently no mechanism preserving FR-H4 for USDC. This is too broad: the existing adapter implements signed quote binding through `authorization.nonce` (`src/adapters/inbound/x402.ts:113–119, 329–350`). What is absent is a mechanism **compatible with the unmodified standard client’s random nonce**. Likewise, “設定なしで払える” should describe USDC passing the client’s default asset policy, not successful payment through today’s Router adapter, whose preflight still requires `payload.challengeNonce` (lines 287–289). State both qualifications explicitly.

- **should-fix — Include AC-2 in the two-asset acceptance matrix.** The new heading (line 156) requires AC-1 and AC-4–AC-9 for each asset, but excludes AC-2 (line 160). Consequently, both rails could return credentials while only one rail’s returned credential is demonstrated usable at the upstream fixture. Require AC-2 for credentials purchased through **each inbound rail**, confirming upstream success and Router payer identity.

- **note — Other changed requirements are consistent.** FR-H1’s explicit asset selection and single `accepts` entry (lines 74–75) preserve S-8. FR-H2 durably binds the selected asset (line 77); AC-4 covers cross-asset substitution. AC-3 already covers every purchase path (line 161). No new weakening of the prior durability, ownership, or settlement requirements was found.

Reviewed the requirements, prior review, and relevant inbound implementations/documentation. No files modified; no tests run for this requirements-only review.
