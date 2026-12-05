**APPROVE** — no MUST findings for A1/A2.

All §4A exports are present with compatible signatures. The transport widening is type-only, exported regexes retain their existing patterns, and existing non-claim outputs remain unchanged for existing inputs.

- **SHOULD — `packages/protocol/src/verifier-session.ts:480`:** Accept the optional `allowedHosts` parameter, but record it in §4A before handing the interface to B1. B1 must either supply it or perform the host check **before** classification; omitting it intentionally skips precedence step 1. Keeping the check here is reasonable and avoids duplicating classification logic.

- **SHOULD — `packages/protocol/src/verifier-session.ts:686`:** Clarify the response-size boundary for C1. This checks serialized header fields, excluding the status line and terminating blank line; §3.5 describes an 8-KiB response **head**. Document that C1 must enforce the complete incoming-head limit, and add a wire-boundary test there. Likewise, C1 must cap body accumulation before calling `parseSessionJson`; already-parsed-value validators bound depth, not total input breadth.

- **SHOULD — `tests/inbound-asset.test.ts:250`:** The synthetic offer is sufficient for A2’s arithmetic vectors, but label it explicitly as synthetic. CZ1 must add the recorded ZR1 quote, freeze the actual nonce encoding, and exercise lifetime checks both at policy validation and immediately before signing.

The additional helpers compose the same validators rather than introducing competing rules. Rejecting a `session_exists` view for another payment or origin is appropriate; accepting a different nonce/digest there is also appropriate because an existing claim may belong to another attempt. Such an answer remains terminal.

The header decisions are reasonable, including canonical output bodies, exact upgrade spelling, strict `101` connection handling, and expiry equal to now being expired. The header actually lists **nine** decisions, including rejection of `-0`.

No JSON-derived parser throw was found. Exact keys, prototype-key rejection, depth, integer ranges, state combinations, and units match the contract. `zusdcAuthorizationLifetimeOk` performs the complete validated **10–150-second remaining-lifetime check**; the raw-difference helper is not sufficient alone.

No exported classification authorizes an immediate retry. Attempt-neutral means “read first”; only an authoritative view-read `404 session_not_found` permits retry. C1 must preserve that context—the exports do not enforce a state machine.

Reviewed all six supplied files. `npm run types` passed. Focused execution: **150 passed; five ledger tests blocked by read-only filesystem permissions**. The author’s full-suite result was not independently reproduced.
