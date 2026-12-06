- Verdict: **REQUEST_CHANGES**

- Findings, most severe first:

  1. **[P1] `agents/requester/src/router.ts:268` — token classification still reads a changing original object outside the zUSDC-pin branch.**  
     With no pin, an `asset` getter can return USDC for this guard, then zUSDC when `credentialFor` builds its signing domain. An otherwise signable offer for `"999999"` units then produces a zUSDC authorization without the cap check. A USDC-pinned port can similarly be bypassed by returning USDC for both preliminary reads. The new tests cover static token addresses only.

     Smallest fix: reject accessor/inherited payment terms before token classification on these branches, while retaining the original object for ordinary plain-data USDC offers. Add a flipping-asset regression asserting rejection and zero key reads.

     **This can authorize a wrong asset and an over-cap payment, rather than merely refuse.** It requires a programmatically constructed offer; ordinary JSON Router responses cannot contain getters, and the corrected zUSDC-pinned path is unaffected.

  2. **[P2] `agents/requester/src/hire.ts:504` — another recovery path reads a saved call without validating `inboundPayment`.**  
     Delegated reservation recovery in `#interrupted` accepts a malformed payment member, writes its recovery marker, and appends `call_purchase:not_signed` at line 520. Only the later `recordUnverified` call rejects the malformed record, leaving recovery partially journaled.

     Smallest fix: call `inboundPaymentOf(call)` immediately after validating the loaded call, before writing the marker or ledger. Add a malformed-record test asserting unchanged files. **This affects recovery consistency; it cannot make a payment.**

- Carry-overs to record:

  - Round-one finding 1 is corrected for the **zUSDC-pinned signer and planner**: nested arrays/objects are copied, holes and unsupported members are rejected, primitive types are preserved without coercion, bigint is rejected, and downstream signing uses the copy. Later caller mutations do not alter it.
  - Static pin-form/token mismatches, including address-case variations and no-pin zUSDC offers, are rejected before key access; finding 1 above identifies the remaining dynamic-value gap.
  - `resumeCall` validates immediately after `loadCall`; its subsequent purchase writes use the validated record.
  - Restricted-profile refusal is explicitly documented and meaningfully tested against the prior transport path. Setup requires a listed payer for witness-executor acceptance.
  - Ordinary USDC planning retains the port’s object and one-argument signer call. Golden-byte tests provide meaningful local-flow coverage; they do not establish byte identity for every transport.
  - Unchanged `routerFromEnv` is acceptable **when reached through `planCall`**, which supplies the checked zUSDC snapshot and performs the late pin check. It is not independently protected for arbitrary direct signer calls.
  - zUSDC recipient authentication remains intentionally absent until CZ3: a compromised Router can choose the recipient within the spending limits.
  - Reviewed the supplied diff plus downstream signing and recovery code. No files changed; no tests run, as requested.
