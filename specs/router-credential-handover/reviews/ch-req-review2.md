REVISE

Draft references below are to `docs/credential-handover-requirements.md`.

1. **fixed — Standard-client compatibility and binding.** Lines 72–80 require durable order binding without simply removing nonce isolation; lines 149–154 add delayed signing and cross-order substitution cases. This resolves the requirements-level conflict. U-1 needs the qualification below.

2. **fixed — Dual issuance uniqueness.** Lines 91–93 independently constrain issuance per order and per inbound payment, including cross-entry reuse and missing event identity. Lines 153–154 cover acceptance. This preserves the two independent checks in `src/core/store.ts:892–904`.

3. **fixed — Second upstream revalidation.** Lines 89–90 require revalidation immediately before issuance, including deadline and configuration; line 155 tests changes during settlement. This matches `src/core/private.ts:598–609`.

4. **partly fixed — Failure outcomes.** Lines 95–103 cover most boundaries, and lines 119–120 disclose payment without credential delivery. **[must-fix] Persistence failure still lacks an explicit fail-closed outcome.** “All written to journal” cannot cover an unavailable journal, including an uncertain reservation write. Existing code stops execution and explicitly avoids claiming durability when persistence fails (`src/core/private.ts:580–587,620–626,655–659`). Require that behavior and recovery from available durable evidence, with write/fsync-failure acceptance cases. Also distinguish line 102’s “interruption before response” from line 103’s already-recorded issuance so the expected outcome is unambiguous.

5. **fixed — Retrieval authorization.** Lines 109–114 establish pre-payment ownership proof, principal checks, restart persistence, bounded private storage, deletion and corrupt-storage refusal. Line 157 covers response loss before learning the purchase identifier. The new permitted bearer-storage location is explicit.

6. **fixed — Retry and replay.** Lines 81–85 require durable first-credential binding, idempotency, conflicting-authorization rejection and challenge-free responses for both headers. Lines 121, 153–154, 159 and 182 address execution limits, acceptance and client hooks.

7. **fixed — Unpaid-probe protection.** Lines 125–127 explicitly cover purchase attempts, source/global/destination limits, aliases, guarded networking and bounded retained orders; line 160 tests these.

8. **fixed — Factual corrections.** Lines 51–52, 122 and 180–181 correct signed fields/domain, payer versus network origin, and lifetime ordering. Lines 65–66 now describe the route count as a dated observation rather than deployment-record proof. I have not independently verified that historical observation.

9. **fixed — Scope and acceptance.** Lines 22, 75–76 and 147 make GET-only scope, asset pairs, fee units and client assumptions explicit. Lines 158–164 add the requested acceptance checks and separate live payment approval.

New findings:

- **[must-fix] Refusal before settlement is overstated as proof that funds do not move.** Lines 88, 113 and 155 promise this without qualification, despite recommending `subetha-exact`. Existing standard-entry requirements explicitly recognize that a valid authorization can be broadcast independently and that pre-settlement rejection does not prove nonpayment (`docs/x402-standard-entry-requirements.md:49–53,108–121,127–130`). Require “Router does not forward this credential or initiate settlement,” preserve possible-payment disclosure and durable uncertainty, and test that narrower guarantee.

- **[should-fix] U-1’s rationale is correct for this checkout, but not an inherent currency distinction.** Line 139 is supported: the facilitator supplies order-specific `payTo` (`docs/x402-standard-entry-requirements.md:46–50`), the adapter returns it (`src/adapters/inbound/subetha-exact.ts:425`), and HTTP exposes it (`src/http/x402-entry.ts:100–108,148`). However, binding also depends on durable principal/route/order lookup and signature checks—not `payTo` alone. Random authorization nonces are accepted only for marked standard offers (`subetha-exact.ts:499–515`); expiry checks remain. Current conventional x402 uses configured `options.payTo` (`src/adapters/inbound/x402.ts:266`), but fixed recipients are not intrinsic to Base Sepolia USDC. Qualify the recommendation accordingly; existing static-entry support does not establish dynamic handover support.

- **[should-fix] AC-12 contradicts permitted bearer locations.** Line 162’s “no value outside storage” excludes the issuing memory and owner response explicitly permitted at line 112, including the required `200`. Limit that assertion to unauthorized persistence/output locations.

Read-only review; no files changed or tests run.
