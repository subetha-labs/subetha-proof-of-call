APPROVE

No MUST findings. The round-6 race is closed for **initiating an inbound payment after recording an ending**. The claimed invariants need the qualifications below.

**(a) Exits after reservation**

All references below are in `agents/requester/src/plan-call.ts` unless stated otherwise.

| Path | Purchase-line guarantee |
|---|---|
| Last pre-sign expiry check fails | Appends `not_signed` before returning: **502–504**. |
| Inbound signer throws | Appends `not_signed` before returning: **508–511**. |
| Purchase returns a non-handover outcome | Appends that outcome before returning: **521–524**. |
| Purchase throws | Appends `response_lost` before returning: **527–530**. |
| Purchase returns a handover | Persists artifacts and deadlines, then appends `awaiting_session`: **535–545**. |
| Early credential-lifetime check fails | Already has `awaiting_session`; additionally appends `not_finalized`: **551–554**. |
| Finalize returns failure | Already has `awaiting_session`; additionally appends `finalize_failed`: **558–561**. |
| Execution mismatch, refusal, success, or ambiguous transport exception | All occur after `awaiting_session`: **565**, **683–729**. |
| Uncaught exception before the first purchase append | **Does not necessarily append one.** This includes reservation/signing-ledger failures and handover-artifact writes. Recovery depends on resume. |
| Uncaught exception during finalize/execution or unlocking | The purchase line already exists, unless its own append failed. |

Resume’s exits:

- Lock unavailable: **838–839** writes nothing.
- Existing verdict: **844–846** returns `decided`.
- Missing reservation: **848** is outside the reserved-call premise.
- Unsigned reservation: **852–854** adds `not_signed` if needed.
- Signed call fails `loadCall`: **856–857** writes nothing.
- Signed call without purchase outcome: **861–871** reads status, catches status errors, appends `uncertain`, and ends.
- Existing non-`awaiting_session` outcome: **873** ends without purchasing.
- `not_finalized`, failed finalize, missing artifacts: **875–881** end with an existing purchase line.
- Resume lifetime refusal/finalize failure: **888–895** append an additional outcome.
- Invalid published order, expired session, execution success/refusal/error: **899–913** all retain the existing purchase line.
- Thrown filesystem/ledger errors can interrupt resume itself; there is no unconditional recovery guarantee.

Thus, **ordinary interruption with intact durable records has a recovery path**. A killed process requires manual stale-`plan.lock` removal before resume, as explicitly specified in `specs/witness-design.md:528`. Corrupt ledgers or missing/modified signed-call evidence can require manual repair; “always recoverable automatically” would be false.

The delegated repair appends `not_signed` before recording at `agents/requester/src/hire.ts:374–375`.

**(b) No later inbound signing or purchase**

The only planner inbound-signing and purchase calls are at **508** and **520**, before any purchase outcome is appended. Every outcome branch either returns or proceeds exclusively to finalization/execution.

Resume never invokes either operation. For signed-but-unanswered purchases, **865** is a status read only; **870** records `uncertain`. Subsequent resume ends at **873**, or **846** after a verdict.

A second `planCall` cannot reuse the reserved number: under `plan.lock`, it derives `before.calls + 1` and checks `expectCallNumber` at **368–377**. Reservations remain counted (`agents/requester/src/ledger.ts:86` onward).

This guarantee concerns **inbound payment signatures**. Execution-grant signing legitimately occurs later (`agents/requester/src/transport-worker-executor.ts:483`).

**(c) Deadlines precede the ledger outcome**

The ordering is:

`await privatePurchase` (**520**) → successful handover → artifacts → `call.json` with deadlines (**544**) → purchase ledger line (**545**).

`verifyCall` checks deadlines both initially and under its decision lock (`agents/requester/src/verify.ts:591,619`). Therefore verification can encounter deadlines before the purchase ledger append, but only **after the purchase answered**. That interval cannot produce an ending followed by a new purchase initiation.

**SHOULD — qualify the safety comment**, `agents/requester/src/verify.ts:235–241`: “the money question is settled either way” overstates what `unknown`, `response_lost`, and `uncertain` establish. A previously submitted request may settle remotely after the verdict. The established guarantee is that **no new inbound signing/purchase request follows the ending**, not that remote settlement cannot occur later.

Reviewed all three new `worker-executor-{plan,verify,audit}.test.ts` files and the supporting paths above. TypeScript checking passed (`tsc --noEmit --incremental false`). I did not run the write-producing test suites in this read-only environment, independently reproduce the four-test mutation result, or verify live settlement timing.
