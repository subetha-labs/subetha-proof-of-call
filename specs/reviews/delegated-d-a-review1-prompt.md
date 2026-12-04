You are an independent reviewer (read-only). Review lane A of "variant D" for the SubEtha Proof of Call repository
(current directory). Lane A froze formats and a spec so that parallel lanes (R1 child runner/budget tree/`poc serve`,
R2 audit, W worker hire action, U live page) can start now. Hackathon timeline: formats must be frozen within hours.

Owner decisions already taken (do not argue them): one child level; the worker-generated key + sealed envelope +
holder-scoped read are CUT (recorded only as "Future (not built)"); sub-worker names `worker-01.subetha-agents.eth`
etc. are configuration; the demo requester is `poc serve` on the owner's Mac.

Files under review (new or changed): `specs/delegated-d.md`, `packages/protocol/src/delegated.ts`,
`packages/protocol/src/index.ts`, `tests/delegated-protocol.test.ts`. Context you may read: `specs/witness-requirements.md`,
`specs/witness-design.md`, `packages/protocol/src/witness.ts`, `agents/requester/src/{ledger,plan-call,policy,hire,hire-ens}.ts`,
`agents/requester-mcp/src/core.ts`, `agents/worker-service/src/service.ts`.

Never cut (check the design keeps them): ancestor accounting before signing, payment uniqueness, evidence binding,
no regression of the default path, the disclosures.

Check in particular:
1. Correctness and completeness of the budget-tree rule (`treeStateOf`, `checkTreeReservation`, `checkHire`): can a
   child, a sibling or the parent exceed any ancestor? Are races excluded given the stated single-writer section? Is
   resume/idempotency of hire seqs sound? Any arithmetic/BigInt or parsing hole?
2. Strictness and fail-closed behaviour of the parsers; canonical digests stable and unambiguous; anything a later
   lane will need that is missing from the frozen formats (would force a format change later).
3. Child task id derivation and its interplay with today's `deriveOrderId`/`checkQuote`/per-home ledger.
4. Child-result payload: does it bind enough (evidence refs, child identity, acceptance, mandate) and does it avoid
   labelling a child answer as verified? Is W1's commitment via `delegatedSuppliedSha256` sound?
5. Spec: requirements testable, lanes non-overlapping with clear file ownership, deadlock and default-path risks,
   claims/non-claims honest.

Output: a verdict (APPROVE / REVISE), then findings grouped as MUST (blocks freeze), SHOULD, NIT, each with file:line
and a concrete fix. Be concise.

The diff follows.
