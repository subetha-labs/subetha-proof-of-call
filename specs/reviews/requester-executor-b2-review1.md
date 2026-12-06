REQUEST_CHANGES

- **MUST — `witness/src/verifier-front.ts:333`: drain accounting starts after the complete HTTP headers, not the first byte.** Node emits `upgrade` only after parsing the headers. A client can send part of a valid upgrade request, then the operator writes `pause`; status reports `drainComplete: true` while that request remains in flight. Completing its headers also refuses a request that began before the pause. Track admission from the required ingress boundary, with bounded cleanup for incomplete requests. Add a partial-header barrier test.

- **MUST — `witness/src/gateway.ts:1106`, `:1175`: authentication can outlive its admission count.** When the authentication budget wins `Promise.race`, `admission.end()` runs although `#authenticateSession()` remains pending. With the facts promise held, writing `pause` and letting the budget expire produces `drainComplete: true` before authentication settles. Cancellation checks prevent a later claim, but do not satisfy the specified “zero work in flight” condition. Keep outstanding work counted until settled, or abort it and confirm completion. Test this with the existing facts gate and shortened budget.

- **MUST — `witness/src/gateway.ts:1481`, `:1495`: catalogue restrictions and enforced restrictions can disagree.** Configure the example catalogue, stage `on`, and omit `WITNESS_RESTRICTED_PROFILES`: its zUSDC entries still say `restricted: true`, but an unlisted payer owning such a purchase passes both membership gates. The description also violates design 7’s consistency contract. Validate catalogue profile markings against the configured restriction set at startup and reject disagreements. Current description tests actually exercise inconsistent configurations without rejecting them.

- **MUST — `witness/src/gateway.ts:146`: pause parsing permits content excluded by the binding brief.** `.trim()` makes `"  withdraw "` select withdrawal and admit sessions, although the stated rule requires anything other than exact `withdraw` to pause. Compare the bytes exactly; if a trailing newline is intended for operational convenience, obtain an explicit contract amendment rather than accepting arbitrary surrounding whitespace. Replace the tests that currently bless this behavior.

- **SHOULD — `witness/src/gateway.ts:1497`: stage `off` omits the two required disclosures.** Switching off while an admitted session continues removes its privacy and single-session disclosures from the description. Publish both keys at every stage and update the old exact-key assertion; the old parser’s acceptance of additional keys is already covered.

- **SHOULD — `witness/src/main.ts:175`: the status listener has no shutdown owner.** `startShared()` discards its handle, so `gateway.stop()` leaves the port occupied and serving the old gateway. Starting a replacement in the same process fails, or monitoring continues reading stale state. Retain the handle in the shared service lifecycle and close it during shutdown and startup rollback. Add a stop/rebind test.

Deviation decisions:

| # | Decision |
|---|---|
| 1 | **Accept:** `503 mode_off` uses the committed session protocol. |
| 2 | **Accept:** a separate loopback listener satisfies the isolation requirement. |
| 3 | **Reject:** publish both disclosures at stage 0 too. |
| 4 | **Accept:** `modesRestricted` accompanies and equals `restricted.modes`. |
| 5 | **Accept:** boolean compatibility maps unambiguously; environment parsing remains strict. |
| 6 | **Accept:** a real-time lifetime timer complements `sessionBy`. |
| 7 | **Accept:** the optional byte cap only lowers the protocol ceiling. |
| 8 | **Accept:** a fixed production idle timeout satisfies the requirement. |
| 9 | **Accept:** uniform early pause refusal reveals no purchase facts; membership ordering remains separate. |
| 10 | **Reject as implemented:** whitespace normalization violates exact-content semantics. ENOENT-only absence and other read errors pausing are appropriate. |
| 11 | **Accept:** withdrawal must remove the mode from both advertised locations while retaining profile restrictions. |
| 12 | **Accept:** aggregate reason/code counts disclose no caller identifiers. |
| 13 | **Accept:** documented comma-separated lists, checksum validation, duplicate rejection, and empty-list semantics are reasonable. |

The six changed files match B2’s ownership row. Restricted membership is checked on authenticated facts after existing-record handling, and retrieval remains unaffected. RT-28’s server matrix matches design 7. Tests predominantly use observable barriers; relay tests exercise actual TCP behavior, although several description assertions encode the deviations above.

`npm run types` passed. `npx vitest run tests/witness` failed before running tests because the read-only sandbox denied Vite’s temporary config write. I could not verify runtime test results, measured forwarding/close timings, timer cleanup experimentally, or deployment behavior through Linux/Caddy.
