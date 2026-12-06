- **Verdict: REQUEST_CHANGES**

Findings, most severe first:

1. **P1 — The signer can check one offer and sign another through inherited properties.**  
   `agents/requester/src/router.ts:80–87,267–275`

   `sameJsonValue` compares enumerable own keys, while the pin checker and signer read inherited properties too. Two objects with no own keys compare equal despite different inherited payment terms.

   **Reproduced:** using `Object.create(validOffer)` for the quote’s offer and `Object.create({...validOffer, amount: "999999"})` for the signing argument, the zUSDC signer signed **999,999 units**, although it checked **11,000**, exceeding the 20,000 cap. The key was read.

   This requires an in-process object, rather than an ordinary JSON response, but violates the signer boundary explicitly under review.

   **Smallest fix:** validate and snapshot plain data objects before checking; reject inherited required members and accessors, and sign the same validated snapshot. Add this regression with zero key reads on refusal.

2. **P1 — The legacy pin form bypasses all zUSDC-specific checks.**  
   `agents/requester/src/router.ts:221,256–269`

   Every legacy `{payTo, network, asset}` triple is labelled `"usdc"`, even when its token address is zUSDC. The discriminated USDC form likewise permits an arbitrary `assetAddress`.

   **Reproduced:** the legacy triple containing the fixture’s zUSDC address signed its offer **without any quote context**. It therefore bypasses the rail, nonce binding, lifetime and rail-cap checks. A correctly configured production toolkit avoids this, but the exported signer does not enforce its stated guarantee.

   **Smallest fix:** reject zUSDC addresses in legacy/USDC pins and require the zUSDC pin for zUSDC offers, before reading the key. Include the unpinned constructor case in that decision. Preserve ordinary USDC triple behaviour. Test both legacy and discriminated mislabelled pins, including an over-cap offer.

3. **P2 — Malformed payment metadata is silently discarded during recovery.**  
   `agents/requester/src/plan-call.ts:206–208,981–994`

   `purchasePayment` converts a failed parse into `{}`. Unlike verification, `resumeCall` never refuses the malformed member before using this helper.

   **Failing scenario:** a signed zUSDC call has no purchase outcome after a crash, and its saved `inboundPayment` is malformed. Resume reads Router status and writes an `uncertain` purchase line **without payment metadata**, then reports a normal terminal outcome. Later recovery paths can likewise append metadata-free lines.

   **Smallest fix:** validate the payment record immediately after loading the call and return `call_record_inconsistent` on failure. Pass the validated value to subsequent writes; do not collapse malformed into absent. Add a recovery test, not only the existing verification tests.

4. **P2 — The claimed complete USDC compatibility is false for restricted profiles.**  
   `packages/toolkit/src/mode.ts:204–209`; `packages/toolkit/src/setup.ts:176`

   The new gate refuses restricted **USDC** profiles before quoting. Previously this transport proceeded to the witness. That changes the refusal stage, reason and persisted ledger. The new test at `tests/requester-remote/zusdc-toolkit.test.ts:532–534` expressly asserts this changed behaviour.

   Additionally, setup still rejects `--acceptance --mode witness-executor --inbound usdc`, so a listed payer cannot select that combination through setup to use a restricted USDC profile.

   **Smallest fix:** reconcile the compatibility contract with RT-28 explicitly. RT-28 requires profile enforcement, so silently removing that enforcement is not a sound fix. Record its USDC compatibility exception, support the corresponding setup selection, and add base-versus-current regression coverage for these refusal paths. As submitted, this cannot satisfy the prompt’s unconditional byte/refusal identity requirement.

Separately, acceptable decisions and required carry-overs:

- **Recipient / CZ3:** Having no pinned zUSDC recipient matches design 14.3 and Z-7. Comparing the offer against both `private.inbound.payTo` and `source.payTo` is appropriate. It does not authenticate the recipient’s provenance. The Coordinator finding concludes **“rely on it”**, but confirms **an order and its amount**, not an *open* or *unexpired* order. CZ3 must preserve that distinction, release only after the required positive response, and disclose authorization exposure even after refusal or timeout. The finding was absent from this worktree; I read the adjacent Router worktree’s copy.

- **Pin details:** Seconds-to-milliseconds conversion, integer validation, unchanged signed validity, and the fresh clock checks are correct on ordinary data. Checking lifetime before deadline consistency is acceptable; document precedence where both fail. The additional scheme and decimals checks are reasonable restrictions, but their new refusal codes and additional source-field requirements should be recorded as contract additions.

- **Amounts / rollout:** Six decimal places alone do **not** establish exchange equivalence. The subtraction is consistent with this increment’s explicitly par-priced zUSDC→USDC pair; the adjacent Router implementation expressly declares 1:1 pricing. Record that assumption rather than attributing it solely to decimals. Aggregate budgets summing both assets remain conservative shared numerical ceilings, not balances or market valuations. Do not generalize either calculation to arbitrary assets without explicit conversion rules.

- **Records:** Omitting metadata from `not_signed` lines is reasonable when the reservation’s call record retains it and the reservation stays charged. Deriving task non-claims from the mandate centrally is preferable to trusting an optional caller-supplied asset. Normal purchase and verdict plumbing preserves the record. CZ3 must cover crashes around updating the recipient-check result and its subsequent ledger write.

- **Toolkit:** One pin per process, refusal of opposite-asset tasks, and stopping setup on an existing zUSDC configuration without an explicit asset flag are acceptable conservative choices. Document that changing configuration can prevent new purchases for older tasks. Recovery of already-paid work must remain available.

- **CZ2:** Asset-specific reports, MCP wording and `create_mandate` refusal remain explicitly assigned work. Current body-privacy state is `inconclusive`; the added payment disclosures correctly do not claim payer or amount anonymity.

- **Tests / E3:** Every conceptual design-14.3 pin row has a negative vector; the suite is not wholly tautological. However, the individual `pricing.total` and `private.inbound.total` comparisons inside `checkInboundPin` lack isolated mutation coverage—the earlier policy checks can mask their removal. Prototype inputs and mislabelled legacy pins are missing. Worker-executor inbound wiring needs its own transport test; E3 still owes actual client/server matrix agreement.

- **USDC golden provenance:** The hard-coded hashes are meaningful byte snapshots, and their named base `82b476b` is this worktree’s HEAD. I could not independently regenerate their claimed base outputs here. The per-transport comparison using current `verdictNonClaims(kind)` is not independent evidence that those strings stayed unchanged. Preserve a reproducible base-generation procedure and expand coverage beyond the local scenarios.

Reviewed all 20 changed files and the relevant supporting paths; **no ownership violations found**. No files were modified. `npm run types` and `git diff --check` passed. Both signer bypasses were reproduced with a fixed test key and no network. The focused Vitest suite was blocked at startup by the read-only sandbox’s refusal of Vite’s temporary config write.
