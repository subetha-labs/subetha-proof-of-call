# Independent implementation review 2: credential handover (T-6 to T-8)

You are reviewing an implementation in the SubEtha Router repository (TypeScript). You are in the repository root with read-only access. Review the actual code, not this summary.

## What it is

A new entry "credential handover": the Router acts as a standard x402 Provider toward a buyer. The buyer pays the Router (Base Sepolia USDC through x402 `exact`, or zUSDC through `subetha-exact`), and the Router returns a payment signature (an x402 payment header) that the buyer uses itself at the upstream x402 Provider. The Router never sends the paid upstream request.

Authoritative documents (read them):
- `docs/credential-handover-requirements.md` (v2.4)
- `docs/credential-handover-design.md` (v3.1)
- `docs/credential-handover-tasks.md` (v1.1)

Review 1 (`.claude_workflow/local/ch-impl-review1.md`) covered T-1 to T-5 (config, store, vault, inbound adapters, outbound rail). This review covers T-6a to T-8:
- `src/core/handover-types.ts`, `src/core/handover.ts` (order creation, purchase, issuance, reconcile, expiry, retrieval)
- `src/http/handover-entry.ts`, `src/http/app.ts`, `src/http/projection.ts`
- `src/core/orchestrator.ts` (attach, `readable()` branch, sweep exclusion)
- `src/main.ts` (`composeHandover`, recipient registration and startup check)
- tests: `tests/unit/handover-core-*.test.ts`, `tests/unit/handover-entry.test.ts`, `tests/unit/handover-compose.test.ts`, `tests/wire/handover-http.test.ts`, `tests/wire/handover-client.test.ts`, `tests/wire/handover-restart.test.ts`

The source diff since review 1 follows this prompt. Read the full files in the repository where the diff is not enough.

## What to check (priority order)

1. Money safety. Can the Router sign an upstream credential without a settled inbound payment bound to that order? Can one inbound payment produce two upstream signatures (same entry, across the private entry, across restart, under concurrency)? Can the Router be made to sign for an upstream amount, recipient, asset or network different from what the order recorded? Is the budget reserved before settle and can it be exceeded?
2. Ordering against the design: lease, digest, local checks, promotion cap and vault capacity, promotion and binding, re-read 1, `source_pending` before verify, verify, budget reservation, settle, release (zUSDC), re-read 2, issuance reservation, sign, vault put, `handover_issued`, complete. Any step out of order or skippable?
3. Restart: every stop point resolves to a safe state; verify and settle are never re-sent; a reserved-but-unrecorded issuance never yields a usable or re-signed credential.
4. Secrets: the payment header value, the buyer's order value and the upstream URL must not reach the journal, logs or error bodies. The header value lives only in the vault file.
5. Cross-entry: a credential signed for one entry kind cannot be used at another. Recipient registration and the startup check.
6. HTTP: responses carrying a payment header never include a new challenge; status mapping; behaviour with no `handover` config is unchanged (404).
7. Regressions to existing entries (static routes, dynamic, private).
8. Tests that assert the wrong thing or cannot fail.

Known and accepted (do not report): USDC order binding is at standard x402 level (EIP-3009 does not bind the URL), mitigated by a dedicated recipient; a Permit2 payload carrying an extra `authorization` object is refused; zUSDC handover orders share the `subetha-exact` unresolved-order limit; POST, MPP, Solana and SubEtha-v2 upstreams are out of scope.

## Output

Write in English. Start with one line: `VERDICT: APPROVE`, `VERDICT: APPROVE WITH CHANGES` or `VERDICT: REVISE`.
Then list findings as `must` (blocks use on testnet with funds), `should`, `nit`. For each: file and line, the concrete scenario (inputs and state leading to the wrong outcome), and the smallest fix. Do not pad: if you verified an area and found nothing, say so in one line.

---

## Diff (src, since review 1)

