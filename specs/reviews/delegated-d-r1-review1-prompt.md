# Independent review: lane R1 of variant D (delegated task budgets), subetha-proof-of-call

You are reviewing a diff (below, against `origin/task/delegated-d`) in the repository at the current working
directory. Read the spec `specs/delegated-d.md` (all of it) and the frozen formats `packages/protocol/src/delegated.ts`
(must not change; it did not). Read whatever other files you need (`agents/requester/src/*.ts`,
`agents/requester-mcp/src/*.ts`, `packages/toolkit/src/*.ts`, tests). Review the actual code, not this summary.

Lane R1 scope (spec section 5): budget-tree journal I/O (`budget-tree.ts`), the child runner (`child-runner.ts`), the
tree check hook in `plan-call.ts`, delegated mode in `hire.ts` / `hire-ens.ts`, the requester core and MCP tools
(`agents/requester-mcp/**`), `poc serve` and its local socket (`packages/toolkit/**`), tests
`tests/integration/delegated-*.test.ts` (plus a helper module there).

Never-cut properties (spec section 7) to check hardest:
1. Ancestor accounting before signing: every payment of every node is checked against the node and every ancestor
   (`checkTreeReservation`) and journaled (`tree_reserved`, fsync) in one synchronous step with no await between
   check and append, BEFORE the per-home `call_reserved` and before signing (DB-2, DB-5).
2. Payment uniqueness: no second purchase, reservation or child on any resume/restart path (DB-7, DS-2, DH-4);
   DB-7 (a)/(b)/(c) handled exactly; corruption stops R.
3. Evidence binding: the child result is persisted whole before `child_ended`, supplied idempotently, and W1's
   delegated 7.2 signature is checked over R's own transcript (`delegatedSuppliedSha256`, `delegatedClaimsSha256`).
4. No regression of the default path (DS-6): with the option off, `accept_task`, `next_action` parsing, planning and
   verdicts are byte-for-byte today's.
5. Disclosures and secrets: logs bounded and without secrets (DS-4); socket local only (DS-3); stale lock reported,
   never removed (DS-5); graceful stop (DS-1).

Also check: DH-4 (decision persisted before any network call incl. ENS), DH-5 refusal rules, DH-6 one level, DH-8
(`child_unresolved` with null identity), DH-10 (no deadlock: the child runs inline, never queued behind its parent in
the core's promise chain), DB-6, and the DB-7 (b) design choice: the per-home ledger is completed with the journaled
reservation (`call_reserved` reconstructed from the call record written before the tree line, then
`call_purchase not_signed reservation_interrupted`) so the call number is never reused — is that sound?

Known, deliberate decisions to judge (not just accept):
- A conflicting action at a used seq (hire vs call, or a different hire action) ends the parent hire `seq_conflict`
  with nothing journaled (the existing behaviour for call seqs), rather than supplying a refusal to an already-used seq.
- `worker-answer.json` keeps only W1's own claims (today's verdict rules); the whole delegated answer is in
  `delegated-answer.json` for lane R2's task verdict.
- A child's hire is resumed from its own records; a throw from the child run propagates (R stops for the tree).
- `poc mcp` becomes a front end when a `poc serve` socket answers in the data directory.

Output format: a verdict line `VERDICT: APPROVE` or `VERDICT: REVISE`, then findings grouped as MUST (correctness,
money, binding, regression or security defects), SHOULD, NIT. For each: file:line, what is wrong, a concrete fix.
Be specific and terse. Do not restate the diff.

---- DIFF ----
