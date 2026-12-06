**REQUEST_CHANGES.** PHASE 3 should wait for two contract corrections.

**MUST**

1. **The 150 s bound mixes units (§14.3, line 933).** It specifies “`extra.expiresAt - now ≤ MAX_ZUSDC_AUTHORIZATION_LIFETIME_MS` (150 s)”. The Router emits `extra.expiresAt` in Unix **seconds** (`subetha-exact.ts:427`), and `x402-payer.ts` signs that value unchanged; requester clocks use milliseconds. Literally implemented, this comparison accepts excessively long authorizations. Specify `extra.expiresAt * 1000 - nowMs ≤ 150_000`, safe numeric validation, and real-format boundary vectors at both checks. Round-1 MUST **(3) remains open**. §14.9’s ordering otherwise correctly puts pins before signing and verification before Router release.

2. **Restricted-profile membership lacks a complete publication contract.** §7 publishes “`restrictedPayers … at restricted`”, but §§7/14.4 require that list when the mode is generally available and a profile remains restricted. An implementation following §7 can omit it at `1`, preventing even authorized acceptance payers from proceeding. Require publication whenever either restriction applies, including restricted profiles used through `witness-executor` at mode `0`. Server-side OR enforcement closes round-1 MUST **(1)**; this client/server stage mismatch still needs resolution.

Round-1 MUSTs **(2), (4), (5) are closed**: §14.9 states holder submission, truthful-Coordinator/setup-identity trust, unknown payment outcomes, extended ZR0 and ZT-9a; §4.3 preserves uncertainty and forbids false authoritative absence; §5.3 specifies the environment allow-list and discarded output with RT-30.

**SHOULD — named lanes**

- **A/B:** Make §4.2 step 1 explicitly defer to §3.6. “No `Upgrade` header → the view read” conflicts with §3.6’s `426` when the session-request header remains. The fixed precedence supplies the intended answer.
- **B/E:** Correct §4.3’s restart column: a failed post-rename write can leave the *new* state surviving, including a terminal state. Recovery must inspect what survived. This does not contradict §5.5’s retry safety: initial-publication uncertainty permits absence only before any dial. Specify recovery byte counts for surviving `attached` records, whose views omit counts.

**Code checks:** `store.ts:98–113` and gateway fatal handling support PublishUncertain; `executor.ts:104–106` confirms exactly PATH/SRS. Router `tools/evm-facilitator.ts:1501,2346–2350` submits `transferWithAuthorization`; this does not establish the deployed Coordinator/token behavior, so ZR0 remains appropriate.

Reviewed the design, task lane definitions, and cited store/gateway/executor, requester signing/policy, Router adapter/facilitator code. Read-only review; no tests run or files changed.
