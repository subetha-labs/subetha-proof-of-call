# CZ1 hand mutations

Worktree: re-cz1 (base 82b476b). Each mutation was applied alone with Edit, the four focused files were run
(`tests/policy.test.ts`, `tests/requester-remote/zusdc-pin.test.ts`, `zusdc-plumbing.test.ts`, `zusdc-toolkit.test.ts`;
330 tests when clean), and the line was restored with Edit. Line numbers are those of the working tree at the time.
After the last one: no mutation marker found by grep in `agents/requester/src` or `packages/toolkit/src`,
`npx tsc --noEmit` clean, focused sets green three times.

One mutation (12) was still applied when the session was interrupted by a usage limit; it was reverted first thing on
resume, before anything else was run.

| # | File:line | Before -> After | Failed |
|---|---|---|---|
| 1 | agents/requester/src/policy.ts:219 | `source["rail"] !== pin.rail \|\| inbound["rail"] !== pin.rail` -> `inbound["rail"] !== pin.rail` | 7: policy "the rail of the quote's source"; pin A/B/C rows `source.rail`, `source.rail removed` |
| 2 | agents/requester/src/router.ts:262 | `pin.asset === "zusdc"` -> `pin.asset === "zusdc" && context === undefined` (signer skips the pin when a quote is given) | 52: all of pin B "signs nothing and reads no key with ... changed", lifetime at the signer, rail cap at the signer, altered offer |
| 3 | agents/requester/src/policy.ts:232 | `extra["challengeNonce"] !== quoteId` -> `typeof extra["challengeNonce"] !== "string"` | 11: nonce rows in policy, pin A, B and C |
| 4 | agents/requester/src/plan-call.ts:621 | `paysZusdc ? checkInboundPin(...)` -> `paysZusdc && false ? ...` (no re-check before signing) | 1: pin C "the lifetime bound is checked again at the signer ... 9.999 s is not" |
| 5 | agents/requester/src/policy.ts:235 | `zusdcAuthorizationLifetimeOk(expiresAtSeconds, nowMs)` -> `(..., nowMs - 1)` | 5: lifetime boundary tests in policy, pin A, B, C (10.000 s) and the 151 s / 150 s test |
| 6 | agents/requester/src/verdict.ts:247 | `verdictNonClaims(kind, input.inboundPayment)` -> `verdictNonClaims(kind)` | 4: plumbing (verified verdict, unverified verdict, every transport kind, saved-verdict seam) |
| 7 | agents/requester/src/policy.ts:238 | `expiresAtSeconds * 1000 > deadlineMs` -> `expiresAtSeconds > deadlineMs` (seconds against milliseconds) | 6: validity rows in policy, pin A (also "deadline given in seconds"), B, C |
| 8 | packages/toolkit/src/mode.ts:193 | `chosen !== input.configured` -> `... && chosen !== "usdc"` (a USDC task allowed under a zUSDC configuration) | 2: toolkit "no fallback between assets", "a task of the other asset is refused ... in both directions" |
| 9 | agents/requester/src/policy.ts:243 | `amount > pin.maxAmount` -> `amount > pin.maxAmount + 1n` | 4: rail cap in policy, pin A, B (signer), C (planner) |
| 10 | packages/toolkit/src/witness-client.ts:369 | `{ ...provider, profileId: entry.profileId }` -> `{ ...provider }` (zUSDC configuration quoted on the USDC profile) | 18: toolkit catalogue tests, mcp wiring, transports |
| 11 | agents/requester/src/policy.ts:246 | removed `!sameRecipient(payTo, inbound["payTo"]) \|\|` (offer not compared with the quote's inbound recipient) | 2: pin A and B row `private.inbound.payTo alone` (the planner's existing check catches it first there) |
| 12 | packages/toolkit/src/setup.ts:487 | `input.inbound === undefined && previousAsset === "zusdc"` -> `... && description === undefined` (a plain setup rewrites a zUSDC configuration as USDC) | 1: toolkit "an existing zUSDC configuration is never changed by a setup without --inbound" |
| 13 | agents/requester/src/policy.ts:246 | added `\|\| !sameAddress(payTo, "0xff4F...7596")` (recipient compared with a pinned address) | 23: policy "compares the recipient with the quote and with nothing else"; pin A "there is no pinned recipient"; plumbing and toolkit calls with per-order addresses |
| 14 | agents/requester/src/plan-call.ts:669 | `outcome: "awaiting_session", ...paid` -> without `...paid` | 6: plumbing (record on the purchase line, two calls, every outcome, three audit tests) |
| 15 | agents/requester/src/policy.ts:322 | `=== "zusdc")` -> `=== "zusdc" && nowMs < 0)` (the mandate check does not apply the pin) | 64: policy zUSDC rows, pin C rows, plumbing |
| 16 | agents/requester/src/plan-call.ts:566 | `if (paysZusdc)` -> `if (paysZusdc \|\| true)` (zUSDC disclosures for USDC calls) | 1: pin C "a USDC call is planned exactly as before" |

## Round 2 (after review round 1)

Same procedure; the four focused files now hold 344 tests. Line numbers are those of the tree after the round 1 fixes.

| # | File:line | Before -> After | Failed |
|---|---|---|---|
| 17 | agents/requester/src/policy.ts:308 | removed `amountOf(pricing["total"]) !== amount \|\|` from the pin | 2: pin A and B row `pricing.total alone` |
| 18 | agents/requester/src/policy.ts:308 | removed `\|\| amountOf(inbound["total"]) !== amount` from the pin | 2: pin A and B row `private.inbound.total alone` |
| 19 | agents/requester/src/router.ts:277-278 | `plainDataSnapshot(context?.quote)` / `plainDataSnapshot(offerIn)` -> the caller's objects | 1: pin B "what is checked is what is signed ..." (the inherited-terms reproduction) |
| 20 | agents/requester/src/plan-call.ts:996 | `if (!recordedPayment.ok) return ...` -> `if (!recordedPayment.ok && now() < 0) ...` (resume no longer refuses; also a type error) | 1: plumbing "recovery never reads a malformed payment member as 'no payment' ..." |
| 21 | agents/requester/src/router.ts:268 | `(pin === undefined \|\| pin.asset !== "zusdc") && same(offer.asset, zUSDC)` -> `pin === undefined && ...` | **0: survived.** Equivalent while line 267 stands: a USDC-form pin naming the zUSDC token is refused there, and an ordinary USDC pin refuses a zUSDC offer in the existing check. The two lines overlap on purpose. |
| 21b | agents/requester/src/router.ts:267-268 | 21 plus line 267's comparison disabled (`same(pin.assetAddress, "0x")`) | 1: pin B "a pin of the USDC form never signs a zUSDC offer ..." |
| 22 | packages/toolkit/src/setup.ts:179 | `acceptance && !profileAcceptance && !profilesRestricted` -> without `&& !profilesRestricted` | 1: toolkit "--acceptance with --mode witness-executor selects restricted profiles in EITHER asset ..." |
| 23 | packages/toolkit/src/mode.ts:522 | `if (this.#inbound !== undefined)` -> `... && this.#log === undefined` (worker-executor reservation skips the check) | 1: toolkit "worker-executor hire: the same check sits in front of its reservation ..." |
| 24 | agents/requester/src/plan-call.ts:525 | `quote = copy` -> `quote = quoted.quote` (planner keeps the port's object) | 1: pin C "a zUSDC quote that is not plain data is refused ...; the signer is handed the planner's own plain copy" |

## Round 3 (after review round 2)

| # | File:line | Before -> After | Failed |
|---|---|---|---|
| 25 | agents/requester/src/hire.ts:510 | `if (!inboundPaymentOf(call).ok) return ...` -> `... && callNumber < 0` | 1: plumbing "delegated reservation recovery ... validates the payment member before it writes anything" |
| 26 | agents/requester/src/router.ts:260 | `let offer = plainDataSnapshot(offerIn)` -> `let offer = offerIn` | 2: pin B "every port signs ONE plain copy of the offer ..." and "what is checked is what is signed ..." |

Both restored; grep for the markers empty.

Not mutated in round 2: the individual rules of `plainDataSnapshot` (accessor, prototype, non-enumerable, symbol keys,
depth), the unpinned-port half of line 268 alone, the comment-only changes.

Not mutated (covered only by the tests named): the audit's individual findings, `inboundPaymentOf` malformed handling,
the worker-executor gate, the decimals and scheme rows, `parseConfig`'s refusal of other values.
