# Independent review round 2: witness lane R (T4a, T4b, T4c D2-A)

Input to the reviewer, in this order: the round-1 prompt (`witness-requester-review1-prompt.md`), this section, the
round-1 output (`witness-requester-review1.md`), and the full diff against the base branch. Codex CLI,
`gpt-6-astra`, `--sandbox read-only`.

## Round 2

This is the re-review after round 1 (its output follows this section, then the new full diff against the same base;
the base branch gained one unrelated docs commit, `specs/ens-registration.md`, which is now in the base and not in
the diff). For each round-1 finding say whether it is resolved, partly resolved or open, then list any new findings
in the same must/should/nit format. Changes made for round 1:

- must 1: `verify.ts` now requires `routerBundleBound` and on-disk byte equality before every witness decryption,
  whatever the Router status; tests for a failed attest (`unknown`) and a projection without `private.attest`.
- must 2: `verify.ts` refuses (`execution_transport_mismatch`) when the transport differs from the call's recorded
  `execution.transport` / `witnessOrigin` (legacy calls without metadata are local); tests for local substitution
  and another witness origin.
- must 3: the deletion came from a stale base; the branch now contains the base's docs commit.
- should 1: terminal refusals are persisted (`lastState: refused:<code>`) and never re-sent by `start` or `collect`;
  transient ones (`no_capacity`, `rate_limited`, `admission_off`, `final_order_unavailable`) may be re-sent; tests
  through verification for both.
- should 2: `recordUnverified` takes the same `verify.lock` and re-checks the ledger under it; test.
- should 3: `start` GETs first whenever a request was built before (`text` present) or marked sent; test for the
  "signed, not marked sent" state.
- should 4: crash tests at the durable reservation (process dies after it, before signing), at each hand-over
  artifact write, and at the `sent` mark; repeated resume asserted idempotent; view binding tests for idempotency
  key, final-order digest and origin.
- should 5: response bodies are read with a byte limit and the stream is cancelled on overflow.

Round 1 output:

