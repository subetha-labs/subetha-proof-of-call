**REQUEST_CHANGES — EXECUTION may not start.**

Two MUSTs remain:

1. **C1 still cannot pass its standalone type check.** `TransportCall` extends `ExecutionCallRef`, whose `execution.transport` remains `"local" | "witness"` in `packages/protocol/src/witness.ts:1405`. C1 does not own that file; A1’s permitted edits there exclude this union. An in-memory TypeScript check applying C1’s specified union widenings produced **three TS2379 errors**: `plan-call.ts:423`, `verify.ts:201`, and `tests/requester-remote/plan-call-resume.test.ts:132`. Baseline `npm run types` passes. Assign this protocol widening to **A1**, or explicitly give **C1** ownership after A1. C2 is not the missing dependency.

2. **A2/CZ1 specify incompatible non-claims contracts.** A2 declares `callNonClaims(..., inbound?: { kind: "usdc" | "zusdc"; ... })`, but `InboundRecord` contains `asset: "zusdc"`, without `kind`. CZ1 explicitly requires `callNonClaims(transport, inbound)` with that record. This cannot compile as specified. Align A2’s signature with the record, or explicitly assign CZ1 the conversion to `{ kind: inbound.asset, recipientCheck: ... }`. The file ownership gap is closed, but the replacement contract still requires correction.

Round-one status:

- **(1) Not closed:** the protocol-side union was missed.
- **(2) Ownership closed; contract issue remains:** the configuration → call → ledger → verification/verdict → report path now has owners.
- **(3) Closed:** ZT-4a/CZ1 and ZT-4b/CZ2 separate the acceptance responsibilities.
- **(4) Closed:** S serializes stage-line changes; rollout evidence files are distinct.

The requested pairwise spot-checks agree with the ownership lists and local tree: **A1/A2; B1/C1/ZR; C2/C3; CZ1/D1/B3; E1/E2** have no file intersections. ZR’s separation follows its explicitly separate repository scope.

**SHOULD — D1:** replace “later stages are changed by the rollout tasks” with “by S” to match the authoritative ownership rule.

No files changed. Full tests were not run for this specification review.
