**APPROVE — PHASE 3 may rely on revision 6. Both round-2 MUSTs are closed.**

- **Authorization lifetime:** §14.3 now validates Unix seconds before converting to milliseconds, enforces the 10–150-second remaining window, and repeats the check immediately before signing. The cited code agrees: Router `private.ts` produces millisecond deadlines; `subetha-exact.ts` uses `floor(now()/1000)` and emits second-based expiry; `x402-payer.ts` copies expiry unchanged into `validBefore` and sets `validAfter = 0`. `policy.ts` compares millisecond deadlines.
- **Restricted membership:** §7 explicitly publishes `restricted: { modes, profiles, payers }` whenever either restriction applies, including restricted profiles with requester-executor disabled. Its six-row matrix defines both execution paths and pre-quote client checks; inconsistent publication fails closed.

**MUST: none.** I found no remaining design-level path to double consumption, silent downgrade, authorization release before the required pins, unbounded remaining authorization lifetime, or automatic repurchase. Shared locking, durable claims, fatal handling of uncertain writes, recovery from surviving records, and authoritative view reads preserve the single-accept rule.

**SHOULD — integration lane:** Align RT-26/RT-28’s prose with §7’s authoritative schema and matrix. RT-26 still says the description shows `modesRestricted` and `restrictedPayers` “only”; RT-28 loosely says mode restriction refuses executions too. The matrix correctly allows ordinary-profile witness executions during requester-mode restriction. Generate assertions directly from that matrix.

**NIT:** §3.7’s `returnBundleBy` description omits the existing 60,000-ms attest margin: `plan-call.ts:288–289` adds the reduced window, or zero. Units are correct; make the formula precise.

Reviewed: `specs/requester-executor-design.md`, the three requested requester/client source files, and both requested Router source files. No files changed; static design/code review only, no tests run. Real Caddy validation and ZR0’s Coordinator investigation remain explicit implementation/acceptance gates.
