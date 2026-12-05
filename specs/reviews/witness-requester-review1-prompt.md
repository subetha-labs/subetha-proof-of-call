# Independent review: witness lane R (T4a, T4b, T4c D2-A)

You are reviewing a diff in the public repository `subetha-proof-of-call` (TypeScript, Node 22). Read-only. The diff
follows this prompt; the specifications are in the repository at `specs/witness-design.md` (v1.3: sections 3, 4.1,
4.2, 5.2, 6.1 including the resume table, 6.3, 7.3, 13, 14.1, 14.2), `specs/witness-requirements.md` and
`specs/witness-tasks.md` (T4a, T4b, T4c). The frozen protocol module is `packages/protocol/src/witness.ts` (not
changed by this diff; this lane must not change it).

Scope of the diff (lane R of design section 13):
- T4a: `ExecutionTransport` usage; `LocalHandoffTransport` (today's hand-off behind the interface, all existing tests
  green); plan-call's changed artifact-write order; finalize through a staging file with atomic publication and
  `finalOrderSha256` over the canonical bytes (4.4); `call_execution` ledger events; durable `execution.json`; the
  resume procedure of the 6.1 table (`resumeCall`) and `recordUnverified`.
- T4b: `WitnessTransport` (HTTP client of the gateway, 4.1/4.2/5.2): 7.3 text built from R's own call record and
  signed with the funding key (EIP-191, viem), `reserve` (slots), `start`, `collect` with digest checks; ambiguity →
  GET only; re-POST of the same request only after an authoritative `404 execution_not_found`.
- T4c (D2-A only): `ProofCheck` in `verdict.ts` with both predicate branches; the requester-mode path in `verify.ts`;
  a seam (`proofMode: "router"`, refused) for D2-B; the Router-bound digest check of 6.3 for the witness transport.
- Tests: `tests/requester-remote/**` (gateway HTTP double, resume rows and crash points, transport, proof check),
  and `tests/fakes.ts` (the lab double now writes a complete, pretty-printed final order and refuses to overwrite, as
  the real binary does).

Review with priority on:

1. **Spending safety.** Can any path (crash, lost answer, timeout, refusal, resume, concurrent call, error thrown
   from a transport) lead to a second purchase, a second inbound signature for the same call, or a purchase without a
   prior durable ledger reservation? Is every ambiguous gateway answer handled by reading only? Is the policy
   (`policy.ts`, `checkQuote`, `precheck`, `expiryRefusal`) unchanged and still applied before signing? Does the
   funding key sign only (a) payment authorizations and (b) the 7.3 text built by R from its own records, never text
   received from S or W?
2. **Durability and the resume table.** Write order (artifacts, `local-handoff.json`, `call.json` with deadlines,
   then `call_purchase awaiting_session`); staging finalize and atomic rename with fsync; `execution.json` persisted
   before sending; each row of the 6.1 table implemented as specified (and any row missing or mis-mapped).
3. **Verification correctness.** The collected bytes are exactly the bytes attested and decrypted; gateway digest,
   Router attested digest (`private.attest.bundleSha256`, `result`, status) and view binding (payment id,
   idempotency key, final-order digest, witness origin) are all enforced before decrypt in the witness flow; the
   `ProofCheck` predicate accepts exactly the two forms and cannot be satisfied cross-mode; the local flow's verdicts
   are unchanged.
4. **Conformance** to the frozen formats and design (request shape, headers, error codes, signature expiry ≤ 5 min,
   128-bit request ids for the witness transport), and lane ownership (no edits outside lane R files except the test
   double `tests/fakes.ts`).
5. Test adequacy: does each resume-table row and crash point have a test that would fail if the behaviour regressed?

Output format: a verdict line (`APPROVE` or `REVISE`), then findings grouped as **must**, **should**, **nit**, each
with file and line, the problem, and a concrete fix. Say explicitly if you found no issue in an area.
